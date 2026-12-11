#!/usr/bin/env bash
# Raft snapshot backup for the GoliathApp vault. Run from a systemd timer as root.
# Needs a scoped backup token (policy goliath-backup) in BAO_TOKEN_FILE; never the root token.
set -euo pipefail
: "${BAO_ADDR:=https://127.0.0.1:8200}"
: "${BAO_CACERT:=/etc/openbao/tls/ca.crt}"
: "${BAO_TOKEN_FILE:=/etc/openbao/backup.token}"
: "${SNAPSHOT_DIR:=/var/backups/openbao}"
: "${KEEP_DAYS:=14}"
export BAO_ADDR BAO_CACERT
BAO_TOKEN="$(cat "$BAO_TOKEN_FILE")"
export BAO_TOKEN
umask 077
mkdir -p "$SNAPSHOT_DIR"
out="$SNAPSHOT_DIR/raft-$(date -u +%Y%m%dT%H%M%SZ).snap"
bao operator raft snapshot save "$out"
sha256sum "$out" > "$out.sha256"
find "$SNAPSHOT_DIR" -name 'raft-*.snap*' -mtime "+$KEEP_DAYS" -delete
# Snapshots are encrypted by the barrier but still need off-host copies (object storage,
# separate account). Restoring requires the unseal keys.
