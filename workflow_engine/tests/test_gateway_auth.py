"""Unit tests for gateway worker route-tier authorization."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from typing import cast
from unittest.mock import patch

import httpx

WF_ENGINE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WF_ENGINE))

from rest.asgi import create_app  # noqa: E402
from rest.auth import (  # noqa: E402
    AuthForbidden,
    GatewayAuthConfig,
    GatewayConfigError,
    RouteTier,
    authorize_request,
    classify_route,
    extract_client_ip,
)
from rest.db.base import GatewayDb  # noqa: E402
from rest.gateway import RestGateway  # noqa: E402


def _stub_db() -> GatewayDb:
    return cast(GatewayDb, _StubDb())


class _StubDb:
    backend = "postgres"

    def close(self) -> None:
        pass

    def get_worker_cluster_security(self, worker_id: int) -> dict[str, object] | None:
        if worker_id == 42:
            return {
                "allowed_source_cidrs": ["10.0.0.0/8"],
                "entra_client_id": None,
                "arc_resource_id": "/subscriptions/sub/resourceGroups/rg/providers/Microsoft.HybridCompute/machines/gpu-west-01",
            }
        if worker_id == 43:
            return {
                "allowed_source_cidrs": [],
                "entra_client_id": None,
                "arc_resource_id": "",
            }
        return None


class RouteClassificationTests(unittest.TestCase):
    def test_worker_route(self) -> None:
        self.assertEqual(classify_route("POST", "/v1/workers/tasks/request"), RouteTier.WORKER)

    def test_wake_wait_route_is_worker(self) -> None:
        self.assertEqual(classify_route("POST", "/v1/workers/wakes/wait"), RouteTier.WORKER)

    def test_unknown_is_public(self) -> None:
        self.assertEqual(classify_route("POST", "/v1/admin/catalog/seed"), RouteTier.PUBLIC)

    def test_public_health(self) -> None:
        self.assertEqual(classify_route("GET", "/v1/health"), RouteTier.PUBLIC)


class ClientIpTests(unittest.TestCase):
    def test_trusted_proxy_prefers_x_real_ip(self) -> None:
        scope = {"client": ("127.0.0.1", 0)}
        headers = [
            (b"x-forwarded-for", b"10.1.2.3, 203.0.113.9"),
            (b"x-real-ip", b"203.0.113.9"),
        ]
        ip = extract_client_ip(scope, headers, ("127.0.0.1/32",))
        self.assertEqual(ip, "203.0.113.9")


class AuthorizeRequestTests(unittest.TestCase):
    def test_worker_ip_bind_denies_wrong_cidr(self) -> None:
        config = GatewayAuthConfig(worker_ip_bind=True, trusted_proxy_cidrs=("127.0.0.1/32",))
        scope = {"client": ("127.0.0.1", 0)}
        headers = [
            (b"x-forwarded-for", b"203.0.113.9"),
            (b"authorization", b"Bearer session-token"),
            (b"x-goliath-worker-token", b"identity-token"),
        ]
        with self.assertRaises(AuthForbidden):
            authorize_request(
                _stub_db(),
                config,
                "POST",
                "/v1/workers/tasks/request",
                headers,
                {
                    "worker_id": 42,
                },
                scope,
            )

    def test_enroll_skips_worker_id_ip_bind(self) -> None:
        config = GatewayAuthConfig(worker_ip_bind=True, trusted_proxy_cidrs=("127.0.0.1/32",))
        scope = {"client": ("127.0.0.1", 0)}
        headers = [(b"x-real-ip", b"198.51.100.10")]
        # No worker_id yet — enroll IP check lives in wf.sp_worker_enroll.
        authorize_request(
            _stub_db(),
            config,
            "POST",
            "/v1/workers/enroll",
            headers,
            {"cluster_key": "lambda", "external_worker_key": "vm-1"},
            scope,
        )

    def test_enroll_route_is_worker_tier(self) -> None:
        self.assertEqual(classify_route("POST", "/v1/workers/enroll"), RouteTier.WORKER)

    def test_worker_ip_bind_fails_closed_when_cluster_metadata_missing_or_empty(self) -> None:
        config = GatewayAuthConfig(worker_ip_bind=True, trusted_proxy_cidrs=("127.0.0.1/32",))
        scope = {"client": ("127.0.0.1", 0)}
        headers = [
            (b"x-real-ip", b"10.1.2.3"),
            (b"authorization", b"Bearer session-token"),
            (b"x-goliath-worker-token", b"identity-token"),
        ]
        for worker_id in (999, 43):
            with self.assertRaises(AuthForbidden):
                authorize_request(
                    _stub_db(),
                    config,
                    "POST",
                    "/v1/workers/tasks/request",
                    headers,
                    {"worker_id": worker_id},
                    scope,
                )

    def test_worker_arc_attest_fails_closed_when_cluster_metadata_missing_or_empty(self) -> None:
        config = GatewayAuthConfig(require_arc_attest=True, trusted_proxy_cidrs=("127.0.0.1/32",))
        scope = {"client": ("127.0.0.1", 0)}
        headers = [
            (b"x-real-ip", b"10.1.2.3"),
            (b"authorization", b"Bearer session-token"),
            (b"x-goliath-worker-token", b"identity-token"),
            (b"x-arc-resource-id", b"/subscriptions/sub/resourceGroups/rg/providers/Microsoft.HybridCompute/machines/gpu-west-01"),
        ]
        for worker_id in (999, 43):
            with self.assertRaises(AuthForbidden):
                authorize_request(
                    _stub_db(),
                    config,
                    "POST",
                    "/v1/workers/tasks/request",
                    headers,
                    {"worker_id": worker_id},
                    scope,
                )

    def test_gateway_require_entra_fails_closed_at_startup(self) -> None:
        import os

        with patch.dict(os.environ, {"GATEWAY_REQUIRE_ENTRA": "1"}, clear=True):
            with self.assertRaises(GatewayConfigError):
                GatewayAuthConfig.from_env()

    def test_worker_ip_bind_enabled_by_default_and_supports_audited_opt_out(self) -> None:
        import os

        with patch.dict(os.environ, {}, clear=True):
            cfg = GatewayAuthConfig.from_env()
        self.assertTrue(cfg.worker_ip_bind)

        opt_out_db = type(
            "_OptOutDb",
            (),
            {
                "get_worker_cluster_security": staticmethod(
                    lambda wid: {
                        "allowed_source_cidrs": [],
                        "ip_bind_opt_out": True,
                        "attestation_kind": "none",
                        "arc_resource_id": None,
                    }
                )
            },
        )()
        headers = [
            (b"x-real-ip", b"198.51.100.50"),
            (b"authorization", b"Bearer session-token"),
            (b"x-goliath-worker-token", b"identity-token"),
        ]
        authorize_request(
            cast(GatewayDb, opt_out_db),
            cfg,
            "POST",
            "/v1/workers/tasks/request",
            headers,
            {"worker_id": 7},
            {"client": ("127.0.0.1", 0)},
        )

    def test_cluster_attestation_kind_enforces_arc_automatically(self) -> None:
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
        cfg = GatewayAuthConfig()
        with self.assertRaises(AuthForbidden):
            authorize_request(
                cast(GatewayDb, arc_db),
                cfg,
                "POST",
                "/v1/workers/tasks/request",
                [
                    (b"x-real-ip", b"10.1.2.3"),
                    (b"authorization", b"Bearer session-token"),
                    (b"x-goliath-worker-token", b"identity-token"),
                ],
                {"worker_id": 7},
                {"client": ("127.0.0.1", 0)},
            )


class AsgiEnrollTests(unittest.IsolatedAsyncioTestCase):
    async def test_enroll_success_returns_token(self) -> None:
        gateway = RestGateway(_stub_db())
        captured: dict[str, object] = {}

        def _enroll(*args: object, **kwargs: object) -> int:
            captured.update(kwargs)
            return 99

        with patch("rest.gateway.worker_enroll", side_effect=_enroll):
            app = create_app(
                gateway,
                auth_config=GatewayAuthConfig(trusted_proxy_cidrs=("127.0.0.1/32",)),
            )
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                response = await client.post(
                    "/v1/workers/enroll",
                    json={"cluster_key": "lambda", "external_worker_key": "vm-1"},
                    headers={"X-Real-IP": "203.0.113.9"},
                )
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["worker_id"], 99)
        self.assertEqual(body["cluster_key"], "lambda")
        self.assertEqual(body["external_worker_key"], "vm-1")
        self.assertTrue(body["worker_token"])
        self.assertEqual(captured.get("client_ip"), "203.0.113.9")

    async def test_enroll_ignores_body_client_ip_spoof(self) -> None:
        """Body client_ip must never override proxy-derived extract_client_ip."""
        gateway = RestGateway(_stub_db())
        captured: dict[str, object] = {}

        def _enroll(*args: object, **kwargs: object) -> int:
            captured.update(kwargs)
            return 1

        with patch("rest.gateway.worker_enroll", side_effect=_enroll):
            app = create_app(
                gateway,
                auth_config=GatewayAuthConfig(trusted_proxy_cidrs=("127.0.0.1/32",)),
            )
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                response = await client.post(
                    "/v1/workers/enroll",
                    json={
                        "cluster_key": "lambda",
                        "external_worker_key": "vm-1",
                        "client_ip": "198.51.100.99",
                    },
                    headers={"X-Real-IP": "203.0.113.9"},
                )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(captured.get("client_ip"), "203.0.113.9")

    async def test_enroll_rejects_missing_client_ip_on_dispatch(self) -> None:
        gateway = RestGateway(_stub_db())
        # Call dispatch without client_ip — must not fall back to body.
        status, payload = gateway.dispatch(
            "POST",
            "/v1/workers/enroll",
            {"cluster_key": "lambda", "external_worker_key": "vm-1", "client_ip": "1.2.3.4"},
        )
        self.assertEqual(status, 400)
        self.assertIn("client IP", payload["error"])

    async def test_enroll_forbidden_maps_403(self) -> None:
        from rest.db.base import WorkerEnrollError

        gateway = RestGateway(_stub_db())

        def _boom(*args: object, **kwargs: object) -> int:
            raise WorkerEnrollError("client IP does not match preregistered enrollment IP.")

        with patch("rest.gateway.worker_enroll", side_effect=_boom):
            app = create_app(
                gateway,
                auth_config=GatewayAuthConfig(trusted_proxy_cidrs=("127.0.0.1/32",)),
            )
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                response = await client.post(
                    "/v1/workers/enroll",
                    json={"cluster_key": "lambda", "external_worker_key": "vm-1"},
                    headers={"X-Real-IP": "203.0.113.9"},
                )
        self.assertEqual(response.status_code, 403)
        self.assertIn("does not match", response.json()["error"])


class AsgiWorkerAuthTests(unittest.IsolatedAsyncioTestCase):
    async def test_admin_route_404_without_handler(self) -> None:
        config = GatewayAuthConfig()
        app = create_app(RestGateway(_stub_db()), auth_config=config)
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            response = await client.post("/v1/admin/catalog/seed", json={"catalog": {"actions": []}})
        self.assertEqual(response.status_code, 404)

    async def test_worker_route_requires_session_headers(self) -> None:
        config = GatewayAuthConfig()
        gateway = RestGateway(_stub_db())
        app = create_app(gateway, auth_config=config)
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            response = await client.post(
                "/v1/workers/tasks/request",
                json={"worker_id": 1},
            )
        self.assertEqual(response.status_code, 401)


if __name__ == "__main__":
    unittest.main()
