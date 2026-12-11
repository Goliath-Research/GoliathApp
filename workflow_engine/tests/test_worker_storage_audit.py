"""Unit tests for worker cloud-storage access auditing (REST gateway + worker client)."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from typing import Any, Optional, cast
from unittest import mock

WF_ENGINE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WF_ENGINE))

from goliath_worker.client import WorkflowRestClient  # noqa: E402
from rest.auth import RouteTier, classify_route, worker_route_requires_session_headers  # noqa: E402
from rest.db.base import GatewayDb, WorkerCallAuth  # noqa: E402
from rest.gateway import RestGateway  # noqa: E402


class _FakeStorageAuditDb:
    backend = "fake"

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    def worker_record_storage_access(
        self,
        auth: WorkerCallAuth,
        *,
        storage_endpoint_name: str,
        provider: str,
        operation: str,
        bucket_or_container: str,
        object_key: str,
        outcome: str = "allowed",
        object_version_id: Optional[str] = None,
        bytes_transferred: Optional[int] = None,
        content_sha256: Optional[str] = None,
        error_code: Optional[str] = None,
        correlation_id: Optional[str] = None,
        workflow_instance_id: Optional[int] = None,
        node_execution_id: Optional[int] = None,
    ) -> dict[str, Any]:
        self.calls.append(
            {
                "worker_id": auth.worker_id,
                "storage_endpoint_name": storage_endpoint_name,
                "provider": provider,
                "operation": operation,
                "bucket_or_container": bucket_or_container,
                "object_key": object_key,
                "outcome": outcome,
                "bytes_transferred": bytes_transferred,
                "workflow_instance_id": workflow_instance_id,
                "node_execution_id": node_execution_id,
            }
        )
        return {"audit_id": 101, "recorded_at_utc": "2026-12-07T15:00:00Z"}


class WorkerStorageAuditTests(unittest.TestCase):
    def test_route_requires_worker_session_auth(self) -> None:
        self.assertEqual(classify_route("POST", "/v1/workers/storage/audit"), RouteTier.WORKER)
        self.assertTrue(worker_route_requires_session_headers("POST", "/v1/workers/storage/audit"))

    def test_gateway_dispatches_storage_audit_and_rejects_unauthenticated(self) -> None:
        db = _FakeStorageAuditDb()
        gateway = RestGateway(cast(GatewayDb, db))

        unauth_status, _ = gateway.dispatch(
            "POST",
            "/v1/workers/storage/audit",
            {
                "worker_id": 7,
                "operation": "read",
                "bucket_or_container": "restricted-bucket",
                "object_key": "runs/1/input.parquet",
            },
            worker_auth=None,
        )
        self.assertEqual(unauth_status, 401)

        auth = WorkerCallAuth(
            worker_id=7,
            session_token="sess-tok",
            identity_token="id-tok",
            client_ip="10.0.0.5",
        )
        ok_status, payload = gateway.dispatch(
            "POST",
            "/v1/workers/storage/audit",
            {
                "worker_id": 7,
                "storage_endpoint_name": "primary-s3",
                "provider": "s3",
                "operation": "read",
                "bucket_or_container": "restricted-bucket",
                "object_key": "runs/1/input.parquet",
                "outcome": "allowed",
                "bytes_transferred": 4096,
                "workflow_instance_id": 55,
                "node_execution_id": 89,
            },
            worker_auth=auth,
        )
        self.assertEqual(ok_status, 200)
        self.assertEqual(payload["audit_id"], 101)
        self.assertEqual(len(db.calls), 1)
        self.assertEqual(db.calls[0]["operation"], "read")
        self.assertEqual(db.calls[0]["bucket_or_container"], "restricted-bucket")

    def test_worker_client_record_storage_access(self) -> None:
        client = WorkflowRestClient(base_url="https://gateway.example.org/v1")
        client._worker_id = 7
        client._session_token = "sess-tok"
        client._identity_token = "id-tok"

        with mock.patch.object(
            client,
            "_post_json",
            return_value={"audit_id": 202, "recorded_at_utc": "2026-12-07T15:01:00Z"},
        ) as post_mock:
            res = client.record_storage_access(
                7,
                "id-tok",
                storage_endpoint_name="blob-store",
                provider="azure_blob",
                operation="presign",
                bucket_or_container="phi-staging",
                object_key="subject-42/report.pdf",
                outcome="allowed",
                bytes_transferred=None,
            )

        self.assertEqual(res["audit_id"], 202)
        post_mock.assert_called_once()
        path, body = post_mock.call_args[0]
        self.assertEqual(path, "/workers/storage/audit")
        self.assertEqual(body["operation"], "presign")
        self.assertEqual(body["provider"], "azure_blob")


if __name__ == "__main__":
    unittest.main()
