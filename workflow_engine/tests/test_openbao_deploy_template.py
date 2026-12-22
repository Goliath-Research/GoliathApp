"""The OpenBao deployment templates must start on OpenBao 2.7+."""

from __future__ import annotations

from pathlib import Path
import re

DEPLOY = Path(__file__).resolve().parents[2] / "deploy" / "openbao"


def _config_lines() -> list[str]:
    text = (DEPLOY / "openbao.hcl").read_text(encoding="utf-8")
    return [line.split("#", 1)[0].strip() for line in text.splitlines()]


def test_server_template_has_no_disable_mlock() -> None:
    # OpenBao 2.7 refuses to start when disable_mlock is set at all.
    assert not any(re.match(r"disable_mlock\b", line) for line in _config_lines())


def test_server_template_keeps_raft_tls_and_file_audit() -> None:
    text = "\n".join(_config_lines())
    assert re.search(r'storage\s+"raft"', text)
    assert re.search(r'audit\s+"file"', text)
    assert "tls_cert_file" in text and "tls_key_file" in text
    assert not re.search(r"tls_disable\s*=\s*(true|1)", text)
    assert re.search(r"ui\s*=\s*false", text)


def test_systemd_unit_grants_no_mlock_capability() -> None:
    unit = (DEPLOY / "openbao.service").read_text(encoding="utf-8")
    assert "CAP_IPC_LOCK" not in unit
    assert "LimitMEMLOCK" not in unit
    assert re.search(r"^NoNewPrivileges=yes$", unit, re.M)


# --- configure.sh against a fake `bao` CLI (no server needed) ---------------------------

_FAKE_BAO = r"""#!/usr/bin/env bash
# Logs every call; answers listings with large JSON so a reader that stops early
# (grep -q) would hit SIGPIPE under `set -o pipefail`.
echo "$*" >> "$FAKE_BAO_LOG"
pad() { python3 -c 'import json,sys; print(json.dumps({"data": {k + "/": {"type": "t"} for k in sys.argv[1:]}, "pad": [str(i) for i in range(100000)]}, indent=2))' "$@"; }
case "$*" in
  "read -format=json sys/mounts") pad sys cubbyhole identity transit goliath-kv database; exit $? ;;
  "auth list -format=json") pad token approle; exit $? ;;
  "read -format=json sys/audit") echo '{"goliath-file/": {"type": "file"}}' ;;
esac
exit 0
"""


def _run_configure(tmp_path: Path, **env_over: str) -> list[str]:
    import os
    import subprocess

    bindir = tmp_path / "bin"
    bindir.mkdir(exist_ok=True)
    fake = bindir / "bao"
    fake.write_text(_FAKE_BAO, encoding="utf-8")
    fake.chmod(0o755)
    token = tmp_path / "token"
    token.write_text("not-a-real-token", encoding="utf-8")
    pw = tmp_path / "issuer.pw"
    pw.write_text("not-a-real-password", encoding="utf-8")
    log = tmp_path / "bao.log"
    log.write_text("", encoding="utf-8")
    env = {
        "PATH": f"{bindir}:{os.environ.get('PATH', '/usr/bin:/bin')}",
        "BAO_ADDR": "https://vault.example:8200",
        "BAO_TOKEN_FILE": str(token),
        "FAKE_BAO_LOG": str(log),
        "GOLIATH_PG_ISSUER_USER": "goliath_openbao",
        "GOLIATH_PG_ISSUER_PASSWORD_FILE": str(pw),
        "GOLIATH_PG_ISSUER_DB": "GoliathApp",
        **env_over,
    }
    proc = subprocess.run(["bash", str(DEPLOY / "configure.sh")], env=env, capture_output=True, text=True)
    assert proc.returncode == 0, proc.stderr
    return log.read_text(encoding="utf-8").splitlines()


def test_configure_rerun_skips_existing_mounts_and_auth(tmp_path: Path) -> None:
    calls = _run_configure(tmp_path, GOLIATH_PG_ISSUER_HOST="db.internal.example")
    assert not [c for c in calls if c.startswith(("secrets enable", "auth enable"))], calls
    assert any(c.startswith("write database/config/goliath-postgres") for c in calls)


def test_configure_password_authentication_defaults(tmp_path: Path) -> None:
    def pw_auth(calls: list[str]) -> str:
        cfg = next(c for c in calls if c.startswith("write database/config/goliath-postgres"))
        return re.search(r"password_authentication=(\S+)", cfg).group(1)  # type: ignore[union-attr]

    assert pw_auth(_run_configure(tmp_path, GOLIATH_PG_ISSUER_HOST="db.internal.example")) == "scram-sha-256"
    # Neon rejects pre-hashed passwords ("Neon only supports being given plaintext passwords").
    neon = "ep-example-123.us-east-2.aws.neon.tech"
    assert pw_auth(_run_configure(tmp_path, GOLIATH_PG_ISSUER_HOST=neon)) == "password"
    assert pw_auth(_run_configure(tmp_path, GOLIATH_PG_ISSUER_HOST="db.internal.example",
                                  GOLIATH_PG_PASSWORD_AUTHENTICATION="password")) == "password"


def test_configure_rejects_unknown_password_authentication(tmp_path: Path) -> None:
    import pytest

    with pytest.raises(AssertionError, match="must be password or scram-sha-256"):
        _run_configure(tmp_path, GOLIATH_PG_ISSUER_HOST="db.internal.example",
                       GOLIATH_PG_PASSWORD_AUTHENTICATION="md5")


# --- snapshot.sh against fake `bao` and `aws` CLIs (no server needed) -------------------

_FAKE_BAO_SNAP = r"""#!/usr/bin/env bash
if [ "$1 $2 $3 $4" = "operator raft snapshot save" ]; then
  printf 'fake-raft-snapshot' > "$5"
  exit 0
fi
exit 1
"""

_FAKE_AWS = r"""#!/usr/bin/env bash
echo "$*" >> "$FAKE_AWS_LOG"
exit 0
"""


def _run_snapshot(tmp_path: Path, **env_over: str) -> tuple[int, str, Path, list[str]]:
    import os
    import subprocess

    bindir = tmp_path / "bin"
    bindir.mkdir(exist_ok=True)
    fake_bao = bindir / "bao"
    fake_bao.write_text(_FAKE_BAO_SNAP, encoding="utf-8")
    fake_bao.chmod(0o755)
    fake_aws = bindir / "aws"
    fake_aws.write_text(_FAKE_AWS, encoding="utf-8")
    fake_aws.chmod(0o755)

    token = tmp_path / "backup.token"
    token.write_text("not-a-real-token", encoding="utf-8")
    snap_dir = tmp_path / "snaps"
    aws_log = tmp_path / "aws.log"
    aws_log.write_text("", encoding="utf-8")

    env = {
        "PATH": f"{bindir}:{os.environ.get('PATH', '/usr/bin:/bin')}",
        "BAO_ADDR": "https://goliath-openbao-1.internal:8200",
        "BAO_CACERT": str(tmp_path / "ca.crt"),
        "BAO_TOKEN_FILE": str(token),
        "SNAPSHOT_DIR": str(snap_dir),
        "FAKE_AWS_LOG": str(aws_log),
        **env_over,
    }
    proc = subprocess.run(["bash", str(DEPLOY / "snapshot.sh")], env=env, capture_output=True, text=True)
    return proc.returncode, proc.stderr, snap_dir, aws_log.read_text(encoding="utf-8").splitlines()


def test_snapshot_local_only_creates_snap_and_sha256(tmp_path: Path) -> None:
    rc, stderr, snap_dir, aws_calls = _run_snapshot(tmp_path)
    assert rc == 0, stderr
    assert list(snap_dir.glob("raft-*.snap"))
    assert list(snap_dir.glob("raft-*.snap.sha256"))
    assert aws_calls == []


def test_snapshot_ships_offhost_raft_and_audit_via_https_s3(tmp_path: Path) -> None:
    audit_log = tmp_path / "audit.log"
    audit_log.write_text('{"type":"request"}\n', encoding="utf-8")
    rc, stderr, snap_dir, aws_calls = _run_snapshot(
        tmp_path,
        OFFHOST_S3_URI="s3://goliath-openbao-backups/goliath-openbao-1/",
        OFFHOST_AUDIT_S3_URI="s3://goliath-openbao-backups/goliath-openbao-1/audit/",
        OFFHOST_S3_ENDPOINT="https://s3.us-east-1.myqnapcloud.io",
        AUDIT_LOG_PATH=str(audit_log),
    )
    assert rc == 0, stderr
    assert list(snap_dir.glob("audit-*.log.gz"))
    assert list(snap_dir.glob("audit-*.log.gz.sha256"))
    assert len(aws_calls) == 4
    assert all(c.startswith("--endpoint-url https://s3.us-east-1.myqnapcloud.io s3 cp ") for c in aws_calls)
    assert any("s3://goliath-openbao-backups/goliath-openbao-1/raft-" in c for c in aws_calls)
    assert any("s3://goliath-openbao-backups/goliath-openbao-1/audit/audit-" in c for c in aws_calls)


def test_snapshot_refuses_insecure_http_offhost_endpoint(tmp_path: Path) -> None:
    rc, stderr, _snap_dir, aws_calls = _run_snapshot(
        tmp_path,
        OFFHOST_S3_URI="s3://goliath-openbao-backups/goliath-openbao-1",
        OFFHOST_S3_ENDPOINT="http://insecure.example:9000",
    )
    assert rc == 2
    assert "https://" in stderr
    assert aws_calls == []
