"""Tests for CI dependency vulnerability and exception validation (W1)."""

from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest

from scripts.ci.security_audit import (
    SecurityAuditError,
    evaluate_npm_audit,
    evaluate_pip_audit,
    load_exceptions,
    main,
)


class SecurityAuditTests(unittest.TestCase):
    def test_repo_exceptions_file_is_valid(self) -> None:
        repo_root = Path(__file__).resolve().parents[2]
        rc = main(
            [
                "--exceptions-file",
                str(repo_root / ".github" / "security-exceptions.json"),
                "--check-exceptions",
            ]
        )
        self.assertEqual(rc, 0)

    def test_expired_exception_fails(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            exc_file = Path(td) / "exceptions.json"
            exc_file.write_text(
                json.dumps(
                    {
                        "exceptions": [
                            {
                                "id": "GHSA-xxxx-yyyy-zzzz",
                                "package": "example-pkg",
                                "ecosystem": "pip",
                                "reason": "Waiting upstream release",
                                "owner": "platform-team",
                                "approved_by": "security-lead",
                                "expires_at_utc": "2026-01-01T00:00:00Z",
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            rc = main(
                [
                    "--exceptions-file",
                    str(exc_file),
                    "--check-exceptions",
                    "--now-utc",
                    "2026-06-01T00:00:00Z",
                ]
            )
            self.assertEqual(rc, 1)

    def test_non_utc_timestamp_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            exc_file = Path(td) / "exceptions.json"
            exc_file.write_text(
                json.dumps(
                    {
                        "exceptions": [
                            {
                                "id": "CVE-2026-0001",
                                "package": "pkg",
                                "ecosystem": "npm",
                                "reason": "temp",
                                "owner": "team",
                                "approved_by": "lead",
                                "expires_at_utc": "2027-01-01T00:00:00-05:00",
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaises(SecurityAuditError):
                load_exceptions(exc_file)

    def test_pip_and_npm_audit_filtering(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            exc_file = root / "exceptions.json"
            exc_file.write_text(
                json.dumps(
                    {
                        "exceptions": [
                            {
                                "id": "GHSA-1111-2222-3333",
                                "package": "pip-allowed",
                                "ecosystem": "pip",
                                "reason": "Mitigated",
                                "owner": "team",
                                "approved_by": "lead",
                                "expires_at_utc": "2028-01-01T00:00:00Z",
                            },
                            {
                                "id": "GHSA-aaaa-bbbb-cccc",
                                "package": "npm-allowed",
                                "ecosystem": "npm",
                                "reason": "Mitigated",
                                "owner": "team",
                                "approved_by": "lead",
                                "expires_at_utc": "2028-01-01T00:00:00Z",
                            },
                        ]
                    }
                ),
                encoding="utf-8",
            )
            pip_report = root / "pip.json"
            pip_report.write_text(
                json.dumps(
                    {
                        "dependencies": [
                            {
                                "name": "pip-allowed",
                                "version": "1.0.0",
                                "vulns": [{"id": "PYSEC-1", "aliases": ["GHSA-1111-2222-3333"]}],
                            },
                            {
                                "name": "pip-blocked",
                                "version": "2.0.0",
                                "vulns": [{"id": "GHSA-9999-8888-7777", "aliases": []}],
                            },
                        ]
                    }
                ),
                encoding="utf-8",
            )
            npm_report = root / "npm.json"
            npm_report.write_text(
                json.dumps(
                    {
                        "vulnerabilities": {
                            "npm-allowed": {
                                "name": "npm-allowed",
                                "severity": "high",
                                "via": [{"url": "https://github.com/advisories/GHSA-aaaa-bbbb-cccc"}],
                            },
                            "npm-moderate": {
                                "name": "npm-moderate",
                                "severity": "moderate",
                                "via": [{"source": 12345}],
                            },
                            "npm-critical": {
                                "name": "npm-critical",
                                "severity": "critical",
                                "via": [{"url": "https://github.com/advisories/GHSA-dddd-eeee-ffff"}],
                            },
                        }
                    }
                ),
                encoding="utf-8",
            )

            now = load_exceptions(
                exc_file,
                now_utc=None,
            )
            pip_failures = evaluate_pip_audit(pip_report, now)
            self.assertEqual(pip_failures, ["pip:pip-blocked==2.0.0 GHSA-9999-8888-7777"])

            npm_failures = evaluate_npm_audit(npm_report, now, fail_on="high")
            self.assertEqual(npm_failures, ["npm:npm-critical (critical) GHSA-dddd-eeee-ffff"])


if __name__ == "__main__":
    unittest.main()
