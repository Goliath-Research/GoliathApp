#!/usr/bin/env bash
# Configure an initialized, unsealed OpenBao for GoliathApp. Idempotent.
#
# Needs: bao CLI, BAO_ADDR (https), BAO_CACERT, and BAO_TOKEN_FILE holding a token
# allowed to manage mounts, policies and auth (the operator token, or the root token
# during first-time setup only).
#
# Optional:
#   GOLIATH_APPROLE_BOUND_CIDRS     comma list; binds AppRole secret ids and tokens
#   GOLIATH_PG_ISSUER_HOST/PORT/DB  PostgreSQL for the database secrets engine
#   GOLIATH_PG_ISSUER_USER          login OpenBao uses to create short-lived roles
#   GOLIATH_PG_ISSUER_PASSWORD_FILE its password (rotated away with GOLIATH_PG_ROTATE_ROOT=1)
#   GOLIATH_PG_ISSUER_SSLROOTCERT   CA file for verify-full
#   GOLIATH_PG_PASSWORD_AUTHENTICATION  how OpenBao sends passwords to PostgreSQL:
#                                   scram-sha-256 (pre-hashed, the default) or password
#                                   (plaintext over TLS). Neon (*.neon.tech) only accepts
#                                   password, so that is the default for Neon hosts.
#   GOLIATH_DB_LOGIN_TTL            default 1h; GOLIATH_DB_LOGIN_MAX_TTL default 4h
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
: "${BAO_ADDR:?BAO_ADDR is required}"
: "${BAO_TOKEN_FILE:?BAO_TOKEN_FILE is required}"
case "$BAO_ADDR" in https://*) ;; *) echo "BAO_ADDR must use https://" >&2; exit 2 ;; esac
BAO_TOKEN="$(cat "$BAO_TOKEN_FILE")"
export BAO_ADDR BAO_TOKEN
[ -n "${BAO_CACERT:-}" ] && export BAO_CACERT

# Capture the JSON before matching: with `set -o pipefail`, `bao ... | grep -q` fails
# with SIGPIPE when grep exits before bao has written a large listing, so an existing
# mount looked missing and re-runs tried to enable it again.
has_key() { grep -F -- "\"$2/\"" <<<"$1" >/dev/null; }
mounted() { local doc; doc="$(bao read -format=json sys/mounts)" && has_key "$doc" "$1"; }
auth_enabled() { local doc; doc="$(bao auth list -format=json)" && has_key "$doc" "$1"; }

# Audit devices are declared in the server configuration (openbao.hcl); OpenBao 2.x
# refuses to enable them through the API.
audit_doc="$(bao read -format=json sys/audit 2>/dev/null || true)"
if ! grep -E '"type": *"file"' <<<"$audit_doc" >/dev/null; then
  echo "warning: no file audit device is configured (see deploy/openbao/openbao.hcl)" >&2
fi

mounted transit || bao secrets enable -path=transit transit >/dev/null
bao read transit/keys/goliath-kek >/dev/null 2>&1 \
  || bao write -f transit/keys/goliath-kek type=aes256-gcm96 exportable=false allow_plaintext_backup=false >/dev/null

mounted goliath-kv || bao secrets enable -path=goliath-kv -version=2 kv >/dev/null
bao write goliath-kv/config cas_required=true max_versions=0 delete_version_after=0s >/dev/null

auth_enabled approle || bao auth enable approle >/dev/null

for f in "$here"/policies/*.hcl; do
  bao policy write "$(basename "$f" .hcl)" "$f" >/dev/null
done

cidrs="${GOLIATH_APPROLE_BOUND_CIDRS:-}"
for role in goliath-gateway goliath-portal goliath-key-admin goliath-anchor-writer goliath-anchor-verifier; do
  args=(token_policies="$role" token_ttl=1h token_max_ttl=4h token_type=service secret_id_ttl=720h)
  if [ -n "$cidrs" ]; then
    args+=(secret_id_bound_cidrs="$cidrs" token_bound_cidrs="$cidrs")
  fi
  bao write "auth/approle/role/$role" "${args[@]}" >/dev/null
done

if [ -n "${GOLIATH_PG_ISSUER_HOST:-}" ]; then
  : "${GOLIATH_PG_ISSUER_USER:?}" "${GOLIATH_PG_ISSUER_PASSWORD_FILE:?}" "${GOLIATH_PG_ISSUER_DB:?}"
  case "$GOLIATH_PG_ISSUER_HOST" in
    *.neon.tech) pw_auth_default=password ;;
    *) pw_auth_default=scram-sha-256 ;;
  esac
  pw_auth="${GOLIATH_PG_PASSWORD_AUTHENTICATION:-$pw_auth_default}"
  case "$pw_auth" in
    password|scram-sha-256) ;;
    *) echo "GOLIATH_PG_PASSWORD_AUTHENTICATION must be password or scram-sha-256" >&2; exit 2 ;;
  esac
  mounted database || bao secrets enable -path=database database >/dev/null
  url="postgresql://{{username}}:{{password}}@${GOLIATH_PG_ISSUER_HOST}:${GOLIATH_PG_ISSUER_PORT:-5432}/${GOLIATH_PG_ISSUER_DB}?sslmode=verify-full"
  if [ -n "${GOLIATH_PG_ISSUER_SSLROOTCERT:-}" ]; then
    url="${url}&sslrootcert=${GOLIATH_PG_ISSUER_SSLROOTCERT}"
  fi
  bao write database/config/goliath-postgres \
    plugin_name=postgresql-database-plugin \
    connection_url="$url" \
    username="$GOLIATH_PG_ISSUER_USER" \
    password=@"$GOLIATH_PG_ISSUER_PASSWORD_FILE" \
    password_authentication="$pw_auth" \
    allowed_roles="goliath-gateway,goliath-portal" >/dev/null
  for app in gateway portal; do
    bao write "database/roles/goliath-$app" \
      db_name=goliath-postgres \
      default_ttl="${GOLIATH_DB_LOGIN_TTL:-1h}" \
      max_ttl="${GOLIATH_DB_LOGIN_MAX_TTL:-4h}" \
      creation_statements="CREATE ROLE \"{{name}}\" WITH LOGIN PASSWORD '{{password}}' VALID UNTIL '{{expiration}}' IN ROLE goliath_$app;" \
      revocation_statements="SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '{{name}}'; DROP ROLE IF EXISTS \"{{name}}\";" \
      >/dev/null
  done
  if [ "${GOLIATH_PG_ROTATE_ROOT:-0}" = "1" ]; then
    bao write -f database/rotate-root/goliath-postgres >/dev/null
  fi
fi

echo "configured: transit/goliath-kek, goliath-kv (cas_required), approle roles, policies$( [ -n "${GOLIATH_PG_ISSUER_HOST:-}" ] && echo ', database/goliath-postgres')"
