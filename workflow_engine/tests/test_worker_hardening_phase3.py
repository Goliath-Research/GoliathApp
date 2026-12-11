"""Pure-Python unit tests for Phase 3/4 hardening (W16, W17, W18, W19)."""

from __future__ import annotations

import asyncio
import importlib.util
import json
import os
import sys
import unittest
from pathlib import Path
from typing import Any, cast
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
WF_ENGINE = REPO_ROOT / "workflow_engine"
sys.path.insert(0, str(WF_ENGINE))
sys.path.insert(0, str(REPO_ROOT))

from rest.asgi import create_app  # noqa: E402
from rest.auth import AuthForbidden, GatewayAuthConfig, authorize_request  # noqa: E402
from rest.db.base import GatewayDb, WorkerAuthError, WorkerCallAuth  # noqa: E402
from rest.gateway import RestGateway, sanitize_fail_task_message  # noqa: E402
from scripts.ci.restore_drill_verify import evaluate_restore_checks, run_restore_drill  # noqa: E402


def _load_output_policy_mod() -> Any:
    path = REPO_ROOT / "goliath_app" / "actions" / "output_schema_policy.py"
    spec = importlib.util.spec_from_file_location("output_schema_policy", path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules["output_schema_policy"] = mod
    spec.loader.exec_module(mod)
    return mod


class _AsgiTestDb:
    backend = "postgres"

    def close(self) -> None:
        pass

    def get_worker_cluster_security(self, worker_id: int) -> dict[str, Any]:
        _ = worker_id
        return {
            "allowed_source_cidrs": ["127.0.0.1/32"],
            "ip_bind_opt_out": False,
            "attestation_kind": None,
            "arc_resource_id": None,
        }


async def _call_asgi(
    app: Any,
    method: str,
    path: str,
    body: dict[str, Any],
    headers: list[tuple[bytes, bytes]],
) -> tuple[int, dict[str, Any]]:
    raw_body = json.dumps(body).encode("utf-8")
    sent = False

    async def receive() -> dict[str, Any]:
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": raw_body, "more_body": False}
        return {"type": "http.disconnect"}

    messages: list[dict[str, Any]] = []

    async def send(msg: dict[str, Any]) -> None:
        messages.append(msg)

    scope = {
        "type": "http",
        "method": method,
        "path": path,
        "query_string": b"",
        "headers": headers,
        "client": ("127.0.0.1", 12345),
    }
    await app(scope, receive, send)
    start = next(m for m in messages if m["type"] == "http.response.start")
    chunks = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
    return int(start["status"]), json.loads(chunks.decode("utf-8")) if chunks else {}


class Phase3UnitTests(unittest.TestCase):
    def test_w16_fail_task_message_allowlist(self) -> None:
        self.assertIsNone(sanitize_fail_task_message(None))
        self.assertIsNone(sanitize_fail_task_message("   "))
        self.assertEqual(sanitize_fail_task_message("step=align,code=E01"), "step=align,code=E01")
        with self.assertRaises(ValueError):
            sanitize_fail_task_message("line1\nline2 stack trace")
        with self.assertRaises(ValueError):
            sanitize_fail_task_message('{"secret": "payload"}')
        with self.assertRaises(ValueError):
            sanitize_fail_task_message("x" * 161)

    def test_w16_asgi_hides_internal_exception_details(self) -> None:
        gateway = RestGateway(cast(GatewayDb, _AsgiTestDb()))

        def _boom(*args: object, **kwargs: object) -> dict[str, Any]:
            raise RuntimeError("SECRET_DB_TRACE_DO_NOT_LEAK")

        def _bad_auth(*args: object, **kwargs: object) -> dict[str, Any]:
            raise WorkerAuthError("secret token mismatch")

        app = create_app(gateway, auth_config=GatewayAuthConfig())
        headers = [
            (b"authorization", b"Bearer sess"),
            (b"x-goliath-worker-token", b"idtok"),
        ]
        with mock.patch("rest.gateway.worker_request_task", side_effect=_boom):
            status500, body500 = asyncio.run(
                _call_asgi(app, "POST", "/v1/workers/tasks/request", {"worker_id": 1}, headers)
            )
        self.assertEqual(status500, 500)
        self.assertEqual(body500["error"], "internal gateway error")
        self.assertIn("correlation_id", body500)
        self.assertNotIn("SECRET_DB_TRACE_DO_NOT_LEAK", json.dumps(body500))

        with mock.patch("rest.gateway.worker_request_task", side_effect=_bad_auth):
            status401, body401 = asyncio.run(
                _call_asgi(app, "POST", "/v1/workers/tasks/request", {"worker_id": 1}, headers)
            )
        self.assertEqual(status401, 401)
        self.assertEqual(body401["error"], "worker authentication failed")
        self.assertIn("correlation_id", body401)
        self.assertNotIn("secret token mismatch", json.dumps(body401))

    def test_w17_committed_catalog_satisfies_closed_output_policy(self) -> None:
        mod = _load_output_policy_mod()
        catalog = json.loads((REPO_ROOT / "schemas" / "actions" / "platform_catalog.json").read_text(encoding="utf-8"))
        exemptions = mod.load_exemptions_file(
            REPO_ROOT / "schemas" / "actions" / "output_schema_exemptions.json"
        )
        violations = mod.validate_output_schema_policy(catalog, exemptions)
        self.assertEqual(violations, [])

        bad_catalog = {
            "actions": {
                "example.free_text": {
                    "schemas": {
                        "output": {
                            "schema_json": {
                                "type": "object",
                                "properties": {"notes": {"type": "string"}},
                            }
                        }
                    }
                }
            }
        }
        bad_violations = mod.validate_output_schema_policy(bad_catalog, {})
        self.assertEqual(len(bad_violations), 2)
        self.assertTrue(any("additionalProperties=false" in v for v in bad_violations))
        self.assertTrue(any("example.free_text.notes" in v for v in bad_violations))

    def test_w18_default_ip_bind_and_cluster_attestation_kind(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=True):
            cfg = GatewayAuthConfig.from_env()
        self.assertTrue(cfg.worker_ip_bind)

        arc_db = type(
            "_ArcDb",
            (),
            {
                "get_worker_cluster_security": staticmethod(
                    lambda wid: {
                        "allowed_source_cidrs": ["10.0.0.0/8"],
                        "ip_bind_opt_out": False,
                        "attestation_kind": "azure_arc",
                        "arc_resource_id": "/subscriptions/sub/rg/vm-1",
                    }
                )
            },
        )()
        headers = [
            (b"x-real-ip", b"10.1.2.3"),
            (b"authorization", b"Bearer sess"),
            (b"x-goliath-worker-token", b"id"),
        ]
        with self.assertRaises(AuthForbidden):
            authorize_request(
                cast(GatewayDb, arc_db),
                cfg,
                "POST",
                "/v1/workers/tasks/request",
                headers,
                {"worker_id": 1},
                {"client": ("127.0.0.1", 0)},
            )

    def test_w19_restore_drill_helpers(self) -> None:
        dry = run_restore_drill(dry_run=True)
        self.assertTrue(dry.passed)
        bad = evaluate_restore_checks(
            elapsed_seconds=5.2,
            shred_keys_replayed=1,
            ledger_problems=[{"ledger_name": "portal.access_audit", "problem": "hash_mismatch"}],
            checkpoint_rows=[{"ledger_name": "portal.access_audit", "last_seq": 1}],
            security_meta_verified=True,
        )
        self.assertFalse(bad.passed)
        self.assertEqual(bad.ledger_problems, 1)


if __name__ == "__main__":
    unittest.main()
