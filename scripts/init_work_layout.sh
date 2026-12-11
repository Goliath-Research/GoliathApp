#!/usr/bin/env bash
# Initialize four-layer /work shared-storage roots and access modes.
#
# Worker-writable (0777 + default ACL when available):
#   samples/   — per-sample scratch shared by every worker (incl. Docker root)
#   projects/  — study outputs
#   cache/     — mapper / enricher caches
#
# Worker-readable (0755, not other-writable):
#   genomes/   — reference asset inventory (ops / provision-assets write)
#   site/      — site.json (default written once; opted-in legacy manifest kept if present)
#   goliath/ — releases, venvs, env, docker data-root (promote host writes)
#
# Creates missing roots only. Does not recurse into existing trees.
#
# Usage:
#   scripts/init_work_layout.sh [--work PATH] [--dry-run] [--skip-acl]
#
# Environment:
#   GOLIATH_WORK_ROOT / WORK_ROOT   Same as --work (default: /work)
#   GOLIATH_LEGACY_ENV_PREFIXES     Opt-in legacy prefixes (PREFIX_WORK_ROOT, site/prefix_site.json)
#   GOLIATH_DEFAULT_SITE_TEMPLATE   Child-app default site manifest (default: scripts/default_site.json)

set -euo pipefail

usage() {
  sed -n '2,22p' "$0"
}

WORK="${GOLIATH_WORK_ROOT:-${WORK_ROOT:-/work}}"
# Opt-in legacy aliases (see goliath_worker/platform_env.py): GOLIATH_LEGACY_ENV_PREFIXES=ACME
# lets ACME_WORK_ROOT stand in for GOLIATH_WORK_ROOT and keeps site/acme_site.json.
LEGACY_PREFIXES=()
IFS=',' read -r -a _legacy_raw <<< "${GOLIATH_LEGACY_ENV_PREFIXES:-}"
for _p in "${_legacy_raw[@]}"; do
  _p="$(echo "$_p" | tr -d '[:space:]' | tr '[:lower:]' '[:upper:]')"
  _p="${_p%_}"
  [[ "$_p" =~ ^[A-Z0-9_]+$ ]] && LEGACY_PREFIXES+=("$_p")
done
if [[ -z "${GOLIATH_WORK_ROOT:-}" ]]; then
  for _p in "${LEGACY_PREFIXES[@]}"; do
    _var="${_p}_WORK_ROOT"
    if [[ -n "${!_var:-}" ]]; then
      WORK="${!_var}"
      echo "[WARN] Deprecated work-root environment variable; use GOLIATH_WORK_ROOT" >&2
      break
    fi
  done
fi
DRY_RUN=0
SKIP_ACL=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --work) WORK="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --skip-acl) SKIP_ACL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

info() { echo "[INFO] $*"; }
warn() { echo "[WARN] $*"; }
die() { echo "[ERROR] $*" >&2; exit 1; }

run() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[DRY-RUN] $*"
  else
    "$@"
  fi
}

# 0777 — any worker uid (and Docker-as-root) can create sample / study / cache dirs.
WRITABLE_MODE=0777
# 0755 — workers read; owner (ops / promote) writes. Not world-writable.
READONLY_MODE=0755

WRITABLE_DIRS=(samples projects cache)
READONLY_DIRS=(genomes site goliath)

ensure_dir() {
  local path="$1"
  local mode="$2"
  if [[ ! -d "$path" ]]; then
    run mkdir -p "$path"
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[DRY-RUN] chmod $mode $path"
    return 0
  fi
  if ! chmod "$mode" "$path" 2>/dev/null; then
    warn "Could not chmod $mode $path (not owner?); current $(stat -c '%a' "$path" 2>/dev/null || echo unknown)"
  fi
}

apply_default_acl() {
  local path="$1"
  if [[ "$SKIP_ACL" -eq 1 ]]; then
    return 0
  fi
  if ! command -v setfacl >/dev/null 2>&1; then
    warn "setfacl not found — Docker-created children under $path may not inherit other-write"
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[DRY-RUN] setfacl -m o::rwx -d -m u::rwx -d -m g::rwx -d -m o::rwx $path"
    return 0
  fi
  # Default ACL so containerized (root) children stay writable by every worker.
  if ! setfacl -m o::rwx -d -m u::rwx -d -m g::rwx -d -m o::rwx "$path" 2>/dev/null; then
    warn "setfacl failed on $path (NFS export may lack ACL); root stays mode $(stat -c '%a' "$path" 2>/dev/null || echo unknown)"
  fi
}

[[ -n "$WORK" ]] || die "--work is empty"
if [[ ! -d "$WORK" ]]; then
  die "Work mount missing: $WORK (ops must mount shared storage before init)"
fi

info "Init work layout"
info "  work: $WORK"

for name in "${WRITABLE_DIRS[@]}"; do
  ensure_dir "$WORK/$name" "$WRITABLE_MODE"
  apply_default_acl "$WORK/$name"
done

for name in "${READONLY_DIRS[@]}"; do
  ensure_dir "$WORK/$name" "$READONLY_MODE"
done

SITE_JSON="$WORK/site/site.json"
LEGACY_SITE=""
for _p in "${LEGACY_PREFIXES[@]}"; do
  _cand="$WORK/site/$(echo "$_p" | tr '[:upper:]' '[:lower:]')_site.json"
  if [[ -f "$_cand" ]]; then LEGACY_SITE="$_cand"; break; fi
done
SCRIPTS_DIR="$(cd "$(dirname "$0")" && pwd)"
DEFAULT_SITE="${GOLIATH_DEFAULT_SITE_TEMPLATE:-$SCRIPTS_DIR/default_site.json}"
if [[ ! -f "$DEFAULT_SITE" ]]; then
  die "Default site manifest missing under $SCRIPTS_DIR"
fi
if [[ -f "$SITE_JSON" ]]; then
  info "Site manifest already present, left unchanged: $SITE_JSON"
elif [[ -n "$LEGACY_SITE" && -f "$LEGACY_SITE" ]]; then
  info "Legacy site manifest present, left unchanged: $LEGACY_SITE"
elif [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[DRY-RUN] write default $SITE_JSON from $DEFAULT_SITE"
else
  sed "s|__WORK__|$WORK|g" "$DEFAULT_SITE" > "$SITE_JSON"
  chmod 0644 "$SITE_JSON"
  info "Wrote default site manifest $SITE_JSON (edit pins before provisioning reference assets)"
fi

if [[ "$DRY_RUN" -eq 0 ]]; then
  for name in "${WRITABLE_DIRS[@]}"; do
    mode="$(stat -c '%a' "$WORK/$name" 2>/dev/null || echo '?')"
    info "  $name/ mode=$mode (worker-writable)"
  done
  for name in "${READONLY_DIRS[@]}"; do
    mode="$(stat -c '%a' "$WORK/$name" 2>/dev/null || echo '?')"
    info "  $name/ mode=$mode (worker-readable)"
  done
fi

info "Work layout initialized"
