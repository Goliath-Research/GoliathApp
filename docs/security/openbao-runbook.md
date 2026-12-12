# OpenBao runbook

GoliathApp's production vault is [OpenBao](https://openbao.org), self-hosted. It holds
the field-encryption key-encryption key (Transit), platform secrets and ledger anchors
(KV v2), and issues short-lived PostgreSQL logins (database secrets engine). The
platform talks to it only through the provider registry
(`goliath_app/security/providers.py`), so a different vault can replace it later
without platform changes; see [Adopter guide](../adopter-guide.md#choosing-or-adding-a-vault).

| Concern | Where |
|---------|-------|
| Server config template | `deploy/openbao/openbao.hcl`, `deploy/openbao/openbao.service` |
| Mounts, policies, AppRoles, database engine | `deploy/openbao/configure.sh` (idempotent) |
| Policies | `deploy/openbao/policies/*.hcl` |
| PostgreSQL issuer role | `deploy/openbao/postgres_issuer_role.sql` |
| Backups | `deploy/openbao/snapshot.sh`, `openbao-snapshot.{service,timer}` |
| Operator CLI | `goliath-vault providers | rotate-kek | anchor | verify-anchors` |
| CI | `scripts/ci/start_openbao.sh` (pinned 2.7.3, sha256-checked, dev TLS) |

## 1. Host

- One small VM dedicated to the vault. No other services.
- Firewall: allow 22/tcp from operator addresses only and 8200/tcp from the gateway,
  portal and worker hosts only. Deny everything else inbound. 8201 (cluster) stays on
  loopback for a single node.
- TLS: a certificate for the public name or IP (`/etc/openbao/tls/server.{crt,key}`,
  key `0600 openbao`). Clients pin the CA with `GOLIATH_OPENBAO_CACERT`. `http://` is
  refused by the platform except on loopback for development, and never in production.
- Install the pinned release binary after checking its sha256, create the `openbao`
  system user, install `openbao.hcl` and `openbao.service`, then
  `systemctl enable --now openbao`.
- Turn swap off so key material never reaches disk: `swapoff -a`, comment out swap in
  `/etc/fstab` and remove any swap file (or use encrypted swap). OpenBao 2.7 dropped
  mlock support and refuses to start if `disable_mlock` appears in its configuration,
  so the template has no such line and the systemd unit grants no capabilities.
- Storage is integrated Raft under `/var/lib/openbao/raft`. The file audit device is
  declared in `openbao.hcl` (OpenBao 2.x does not enable audit devices through the API).

## 2. Initialise and unseal

```bash
bao operator init -key-shares=5 -key-threshold=3 -format=json > /root/vault-init.json
```

- Store the init output only in a `0600` file on a trusted operator machine, then
  split the unseal shares among separate custodians. Never paste them into chat,
  tickets, CI logs or reports.
- Unseal with three shares (`bao operator unseal` three times). After a restart the
  vault is sealed until three custodians unseal it.

## 3. Configure, then revoke root

```bash
export BAO_ADDR=https://<vault>:8200 BAO_CACERT=/etc/openbao/tls/ca.crt
BAO_TOKEN_FILE=/root/root.token GOLIATH_APPROLE_BOUND_CIDRS=<app hosts> \
  bash deploy/openbao/configure.sh
```

`configure.sh` creates:

- `transit/keys/goliath-kek` (aes256-gcm96, not exportable, no plaintext backup);
- `goliath-kv` (KV v2, `cas_required=true`);
- AppRoles `goliath-gateway`, `goliath-portal`, `goliath-key-admin`,
  `goliath-anchor-writer`, `goliath-anchor-verifier` (token TTL 1h, max 4h,
  secret-id TTL 30 days, optional CIDR binding);
- with `GOLIATH_PG_ISSUER_*` set, the `database/` engine and roles `goliath-gateway`
  and `goliath-portal` that create `VALID UNTIL` logins inside the `goliath_gateway`
  / `goliath_portal` group roles and drop them on revocation.

`configure.sh` is safe to re-run: it reads the mount and auth listings into a variable
before matching them, so an existing `approle/`, `transit/`, `goliath-kv/` or `database/`
is never enabled twice.

### Database engine on Neon

- Neon accepts only plaintext passwords from the issuer (`Neon only supports being given
  plaintext passwords`), so `configure.sh` sets `password_authentication=password` for
  `*.neon.tech` hosts and `scram-sha-256` elsewhere. Override with
  `GOLIATH_PG_PASSWORD_AUTHENTICATION=password|scram-sha-256`. With `password` the
  plaintext still travels only inside the `sslmode=verify-full` connection, and Neon stores
  a SCRAM verifier.
- Point `GOLIATH_PG_ISSUER_HOST` at the **direct** endpoint (`ep-...` without `-pooler`).
  Neon roles are branch-wide, so one `database/config` entry on `GoliathApp` issues logins
  that also work on every other application database of the same branch; `CONNECT`
  comes from the `goliath_gateway` / `goliath_portal` group roles.
- Run `postgres_issuer_role.sql` once per branch as the schema owner, then
  `GOLIATH_PG_ROTATE_ROOT=1` so only OpenBao knows the issuer password.

### Issued logins live and die with the AppRole token

An issued database login is a child lease of the token that read
`database/creds/<role>`. Revoking that token, or letting it expire, revokes the lease and
drops the `v-approle-*` role at once, even if the lease TTL says otherwise. So:

- do not `bao token revoke -self` after reading credentials in a smoke test; revoke the
  database lease with `bao write sys/leases/revoke lease_id=...` when you are done;
- the platform client logs in afresh right before each issue and never reports more
  lifetime than the token has left (`OpenBaoSecretProvider.issue_database_credential`);
- keep the AppRole `token_ttl` (1h) at least as long as `GOLIATH_DB_LOGIN_TTL` (1h).

Smoke test for one role (from an address in the AppRole CIDR binding):

```bash
bao write auth/approle/role/goliath-gateway/secret-id ttl=5m num_uses=1   # one-use secret id
# log in with it, read database/creds/goliath-gateway, connect with sslmode=verify-full,
# check pg_has_role(current_user, 'goliath_gateway', 'member') and no SUPERUSER/CREATEROLE,
# then revoke the lease and confirm the role is gone from pg_roles and login fails.
```

Then mint scoped operator tokens and revoke root:

```bash
bao token create -policy=goliath-operator -ttl=768h -orphan   # operator
bao token create -policy=goliath-backup -ttl=768h -orphan -period=768h  # snapshots
bao token revoke -self                                        # with the root token
```

Generate a new root token only for break-glass, with `bao operator generate-root`
and a quorum of unseal custodians, and revoke it immediately afterwards.

## 4. Connect GoliathApp

| Variable | Meaning |
|----------|---------|
| `GOLIATH_KEY_PROVIDER`, `GOLIATH_SECRET_PROVIDER` | `openbao` (the default) |
| `GOLIATH_OPENBAO_ADDR` | `https://<vault>:8200` |
| `GOLIATH_OPENBAO_CACERT` | CA bundle path |
| `GOLIATH_OPENBAO_AUTH` | `approle` (default) or `token` |
| `GOLIATH_OPENBAO_ROLE_ID`, `GOLIATH_OPENBAO_SECRET_ID_FILE` | AppRole login; the secret id is read from a `0600` file |
| `GOLIATH_OPENBAO_TOKEN_FILE` | Token auth (operators and jobs) |
| `GOLIATH_OPENBAO_NAMESPACE`, `..._TRANSIT_MOUNT`, `..._TRANSIT_KEY`, `..._KV_MOUNT`, `..._DATABASE_MOUNT` | Overrides (defaults `transit`, `goliath-kek`, `goliath-kv`, `database`) |
| `GOLIATH_DB_CREDENTIAL_ROLE` | Issued database login role (for example `goliath-gateway`) |
| `GOLIATH_REQUIRE_ISSUED_DB_LOGIN=1` | Production refuses to start without an issued-login role |

In production (`GOLIATH_ENV=production`):

- `local` key and secret providers are refused by the application, and a production
  database refuses `portal.data_key` rows from any kind whose
  `portal.key_provider_kind.production_allowed` is false. A database is in production
  mode when `portal.fn_is_production_database()` is true: the `goliath.environment`
  setting is `production` **or** the database-stored flag is `production`.

### Platform host (TypeScript portal) issued logins

`apps/platform-host` reads the same variables (`GOLIATH_OPENBAO_*`,
`GOLIATH_DB_CREDENTIAL_ROLE=goliath-portal`, `GOLIATH_REQUIRE_ISSUED_DB_LOGIN=1`) through
`src/server/db/`:

- **Startup fails closed.** `src/instrumentation.ts` validates the policy and obtains the
  first login before serving; the process exits if `GOLIATH_REQUIRE_ISSUED_DB_LOGIN=1` has
  no `GOLIATH_DB_CREDENTIAL_ROLE`, OpenBao is misconfigured, or the first login fails. With a
  role set, `GOLIATH_PORTAL_PASSWORD` / `PGPASSWORD` / `GOLIATH_PRODUCT_*_GOLIATH_PORTAL_PASSWORD`
  and any user/password inside `GOLIATH_PORTAL_DB` URLs are ignored.
- **Fresh login per credential.** Each `database/creds/goliath-portal` read follows a fresh
  AppRole login, and the login's lifetime is capped to what that token has left (as in the
  Python client). TLS to OpenBao is always verified against `GOLIATH_OPENBAO_CACERT`.
- **Rotation.** One branch-wide login is shared by every product pool (GoliathApp and child
  product databases on the same branch). At about two thirds of its lifetime (margin
  `max(30s, 0.33 × ttl)`) a new login is issued in the background; the current pools are
  retired (no new checkouts), new requests open pools with the new user and password,
  retired pools end once their in-flight clients are released, and the old login is revoked
  with `auth/token/revoke-self` on its own token (the default policy allows it), which drops
  the role. If OpenBao is briefly unreachable the current login keeps serving until it expires.
- **Shutdown.** SIGTERM/SIGINT drain pools and revoke the current login (best effort; Next.js
  may exit first, in which case OpenBao drops the role when the token expires).
- Local development without `GOLIATH_DB_CREDENTIAL_ROLE` and without
  `GOLIATH_REQUIRE_ISSUED_DB_LOGIN` keeps the static `goliath_portal` password.

### Marking the database as production

On self-managed PostgreSQL you may set the setting for the database:

```sql
ALTER DATABASE "GoliathApp" SET goliath.environment = 'production';
```

Managed hosts such as Neon reject `ALTER DATABASE`, `ALTER ROLE` and compute settings for
custom `goliath.*` settings, so use the database-stored flag instead. It works everywhere,
is written by the schema owner only (`goliath_portal` and `goliath_gateway` cannot read or
write `portal.database_environment`), and is applied once per database:

```sql
SELECT portal.sp_database_environment_set('production');   -- as the schema owner
SELECT portal.fn_is_production_database();                 -- true, from any new session
```

The stored flag cannot be lifted by a session: `SET goliath.environment = 'development'`
does not downgrade it. Leaving production on purpose (for example restoring a copy for
tests) needs `portal.sp_database_environment_set('development', p_allow_downgrade => true)`.
Take a backup branch before changing a live database, and verify with a fresh connection
that omits any `-c goliath.environment=...` option. The flag is re-applied by
`apply_schema.sh` without being reset.
- The gateway and workers refuse to run as a superuser or as an owner of the platform
  schemas. Move them to issued logins (or a non-owner login) **before** deploying this
  release; `GOLIATH_ALLOW_OWNER_DB_LOGIN=1` is a temporary, audited escape hatch.

## 5. Field-key rotation and live `restricted` Meta fields (`G1`)

Meta fields classified with `Sensitivity = 'restricted'` are encrypted automatically on
write (`portalSessionMetaObjInsert` / `portalSessionMetaObjUpdate` in `platform-host`, and
`meta_obj_insert_encrypted` / `meta_obj_update_encrypted` / `PortalClient.meta_obj_*` in
Python) with a fresh 32-byte AES-256-GCM data key wrapped by the configured `KeyProvider`
(`openbao` Transit by default, bound with `data_key_id` as associated data) and registered
in `portal.data_key`. On read (`portalSessionMetaObjGet` / `meta_obj_get_decrypted`),
decryption runs only when `portal.sp_session_can_decrypt_restricted` confirms the session's
active role holds `meta.restricted.read` alongside object read access; readers without
`meta.restricted.read` receive `[REDACTED]` without touching key material, destroyed keys
yield `[SHREDDED]`, every read of a class with `restricted` fields appends a W8 row to
`portal.access_audit`, and key provider errors fail closed (HTTP `503` on the platform
host).

```bash
goliath-vault rotate-kek --session-token-file <file> [--retire-old-versions]
```

Rotation creates a new Transit version, re-wraps every `portal.data_key` row in
batches (the data key id is bound as associated data), records an audit row, and with
`--retire-old-versions` raises `min_decryption_version` so old ciphertexts no longer
decrypt. Rotate at least yearly and after any suspected exposure.

## 6. Ledger anchors

`goliath-vault anchor` writes each ledger checkpoint to
`goliath-kv/anchors/<ledger>/<id>` with `cas=0` under the create-only
`goliath-anchor-writer` policy, so an anchor cannot be overwritten. `goliath-vault
verify-anchors` (read-only `goliath-anchor-verifier`) reports `MATCH`, `TAMPERED`,
`ANCHOR_ROW_MISMATCH` or `ANCHOR_INVALID`. Schedule both daily and alert on anything
other than `MATCH`.

## 7. Storage credentials and `storage_object` data keys (`G2` / `G3`)

A storage credential with `auth_mode = 'vault_ref'` keeps only a `secretRef`
(`kv:<path>` or `<mount>/creds/<role>`). Workers call
`POST /v1/workers/storage/credentials` while they hold a task lease. The gateway
writes a `credential_issue` row to `portal.storage_access_audit` first, then asks the
vault; a vault failure is recorded as `outcome = 'error'`.
`portal.fn_storage_credential_reconciliation(since)` lists accesses without an
issuance, accesses before issuance, and issuances never used.

For client-side encrypted storage objects (`G3`), `portal.data_key` supports
`purpose = 'storage_object'` paired with a scope-binding row in
`portal.storage_object_data_key` (`storage_endpoint_name`, `bucket_or_container`,
`object_key`, and optional `workflow_instance_id` / `study_row_id` / `site_id`).
DEKs are wrapped by the configured `KeyProvider` (OpenBao Transit, using `data_key_id`
as wrapping associated data so `goliath-vault rotate-kek` re-wraps them alongside
`meta_field` keys) and object payloads are encrypted with AES-256-GCM bound to AAD
`storage_object:<storage_endpoint_name>:<object_key>`:

- **Workers** call `POST /v1/workers/storage/data-keys/issue` and
  `POST /v1/workers/storage/data-keys/release` (`wf.sp_worker_storage_data_key_*`).
  The gateway enforces an active, non-expired task lease, G2 endpoint authorization,
  endpoint prefix/object-key validation, workflow/study/site scope binding, and
  non-shredded status before unwrapping via Transit (requiring `transit/{encrypt,decrypt,keys}/goliath-kek`
  in `deploy/openbao/policies/goliath-gateway.hcl`). Denied or expired-lease calls
  fail closed (HTTP `403` / `404` / `410` `DATA_KEY_DESTROYED`) and append
  `data_key_issue` / `data_key_release` rows to `portal.storage_access_audit`.
- **Portal sessions** issue and release `storage_object` keys through
  `portal.sp_session_storage_data_key_{register,release}` (`storage_data_key.{issue,release}`
  in `platform-host` and `storage_object_key_{issue,release}` / `PortalClient.storage_object_key_*`
  in Python); release requires `meta.restricted.read` or `platform.security.admin`
  and fails closed on scope mismatch or shredded keys (`ShredSubject` destroys
  `storage_object` keys for the matching `subject_ref`).

## 8. Backups and restore

`snapshot.sh` (daily timer) saves `bao operator raft snapshot save` output with a
sha256 under `/var/backups/openbao`, keeps 14 days, and must be copied off the host.
Restore onto a fresh node with `bao operator raft snapshot restore -force <file>`,
then unseal with the original shares. Test a restore quarterly alongside the
[backup and restore runbook](backup-and-restore-runbook.md).

## 9. Upgrades

Upgrade OpenBao by replacing the binary after a fresh snapshot, one minor release at a
time. GoliathApp does not pin a vault version; CI pins one only to stay reproducible
(`OPENBAO_VERSION` / `OPENBAO_SHA256` in `scripts/ci/start_openbao.sh`).
