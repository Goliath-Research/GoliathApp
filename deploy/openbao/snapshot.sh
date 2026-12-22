#!/usr/bin/env bash
# Raft snapshot backup for the GoliathApp vault. Run from a systemd timer as root.
# Needs a scoped backup token (policy goliath-backup) in BAO_TOKEN_FILE; never the root token.
#
# Optional off-host shipping (strictly https:// when OFFHOST_S3_ENDPOINT is set):
#   OFFHOST_S3_URI         e.g. s3://goliath-openbao-backups/goliath-openbao-1
#   OFFHOST_AUDIT_S3_URI   e.g. s3://goliath-openbao-backups/goliath-openbao-1/audit
#   OFFHOST_S3_ENDPOINT    optional S3-compatible endpoint URL (must use https://)
#   OFFHOST_S3_CA_BUNDLE   optional custom CA bundle for verify-full TLS
#   AUDIT_LOG_PATH         default /var/log/openbao/audit.log
set -euo pipefail
: "${BAO_ADDR:=https://127.0.0.1:8200}"
: "${BAO_CACERT:=/etc/openbao/tls/ca.crt}"
: "${BAO_TOKEN_FILE:=/etc/openbao/backup.token}"
: "${SNAPSHOT_DIR:=/var/backups/openbao}"
: "${KEEP_DAYS:=14}"
: "${AUDIT_LOG_PATH:=/var/log/openbao/audit.log}"

if [ -n "${OFFHOST_S3_ENDPOINT:-}" ]; then
  case "$OFFHOST_S3_ENDPOINT" in
    https://*) ;;
    *) echo "OFFHOST_S3_ENDPOINT must use https://" >&2; exit 2 ;;
  esac
fi

export BAO_ADDR BAO_CACERT
BAO_TOKEN="$(cat "$BAO_TOKEN_FILE")"
export BAO_TOKEN
umask 077
mkdir -p "$SNAPSHOT_DIR"
ts="$(date -u +%Y%m%dT%H%M%SZ)"
out="$SNAPSHOT_DIR/raft-$ts.snap"
bao operator raft snapshot save "$out"
sha256sum "$out" > "$out.sha256"

aws_args=()
if [ -n "${OFFHOST_S3_ENDPOINT:-}" ]; then
  aws_args+=(--endpoint-url "$OFFHOST_S3_ENDPOINT")
fi
if [ -n "${OFFHOST_S3_CA_BUNDLE:-}" ]; then
  aws_args+=(--ca-bundle "$OFFHOST_S3_CA_BUNDLE")
fi

if [ -n "${OFFHOST_S3_URI:-}" ]; then
  dest="${OFFHOST_S3_URI%/}"
  aws "${aws_args[@]}" s3 cp "$out" "$dest/$(basename "$out")"
  aws "${aws_args[@]}" s3 cp "$out.sha256" "$dest/$(basename "$out").sha256"
fi

if [ -n "${OFFHOST_AUDIT_S3_URI:-}" ] && [ -s "$AUDIT_LOG_PATH" ]; then
  audit_out="$SNAPSHOT_DIR/audit-$ts.log.gz"
  gzip -c "$AUDIT_LOG_PATH" > "$audit_out"
  sha256sum "$audit_out" > "$audit_out.sha256"
  audit_dest="${OFFHOST_AUDIT_S3_URI%/}"
  aws "${aws_args[@]}" s3 cp "$audit_out" "$audit_dest/$(basename "$audit_out")"
  aws "${aws_args[@]}" s3 cp "$audit_out.sha256" "$audit_dest/$(basename "$audit_out").sha256"
fi

find "$SNAPSHOT_DIR" -name 'raft-*.snap*' -mtime "+$KEEP_DAYS" -delete
find "$SNAPSHOT_DIR" -name 'audit-*.log.gz*' -mtime "+$KEEP_DAYS" -delete
# Snapshots are encrypted by the barrier; restoring requires the unseal keys.
