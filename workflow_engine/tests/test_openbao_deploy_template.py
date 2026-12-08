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
