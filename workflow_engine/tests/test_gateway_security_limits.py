"""Unit tests for gateway rate limiting, body-size caps, and OpenBao TLS 1.3 / mTLS."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import re
from typing import Any

import pytest

from goliath_app.security.key_providers import KeyProviderSecurityError
from goliath_app.security.openbao import OpenBaoConfig
from workflow_engine.rest.asgi import GatewayRateLimiter, create_app
from workflow_engine.rest.auth import GatewayAuthConfig


class _FakeDb:
    backend = "fake"


class _FakeGateway:
    def __init__(self) -> None:
        self.db = _FakeDb()

    def dispatch(self, method: str, path: str, body: dict[str, Any], query: dict[str, Any], **_kw: Any) -> tuple[int, Any]:
        return 200, {"ok": True, "path": path, "size": len(json.dumps(body))}


def _call_asgi(
    app: Any,
    *,
    method: str = "GET",
    path: str = "/v1/health",
    body: bytes = b"",
    headers: list[tuple[bytes, bytes]] | None = None,
    client_ip: str = "10.0.0.5",
) -> tuple[int, dict[str, str], dict[str, Any]]:
    messages: list[dict[str, Any]] = []
    sent_body = False

    async def receive() -> dict[str, Any]:
        nonlocal sent_body
        if not sent_body:
            sent_body = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(msg: dict[str, Any]) -> None:
        messages.append(msg)

    scope = {
        "type": "http",
        "method": method,
        "path": path,
        "query_string": b"",
        "headers": headers or [],
        "client": (client_ip, 12345),
    }
    asyncio.run(app(scope, receive, send))
    start = next(m for m in messages if m["type"] == "http.response.start")
    resp_headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in start.get("headers", [])}
    raw_body = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
    return int(start["status"]), resp_headers, json.loads(raw_body.decode("utf-8")) if raw_body else {}


def test_gateway_streaming_body_limit_returns_413_and_security_headers() -> None:
    app = create_app(
        _FakeGateway(),  # type: ignore[arg-type]
        auth_config=GatewayAuthConfig(),
        max_body_bytes=64,
        rate_limiter=GatewayRateLimiter(rate_per_second=100, burst=100),
    )
    big = json.dumps({"pad": "A" * 200}).encode("utf-8")
    status, headers, payload = _call_asgi(app, method="POST", path="/v1/workers/heartbeat", body=big)
    assert status == 413
    assert payload["error"] == "request body too large"
    assert headers["x-content-type-options"] == "nosniff"
    assert headers["cache-control"] == "no-store"

    # Also rejected immediately on oversized Content-Length header.
    status_cl, _, _ = _call_asgi(
        app,
        method="POST",
        path="/v1/workers/heartbeat",
        body=b"{}",
        headers=[(b"content-length", b"9999")],
    )
    assert status_cl == 413


def test_gateway_rate_limiter_returns_429_with_retry_after() -> None:
    limiter = GatewayRateLimiter(rate_per_second=0.5, burst=2)
    app = create_app(
        _FakeGateway(),  # type: ignore[arg-type]
        auth_config=GatewayAuthConfig(),
        rate_limiter=limiter,
    )
    s1, _, _ = _call_asgi(app, path="/v1/health", client_ip="203.0.113.10")
    s2, _, _ = _call_asgi(app, path="/v1/health", client_ip="203.0.113.10")
    s3, h3, p3 = _call_asgi(app, path="/v1/health", client_ip="203.0.113.10")
    # Distinct IP is unaffected.
    s_other, _, _ = _call_asgi(app, path="/v1/health", client_ip="203.0.113.11")

    assert (s1, s2) != (429, 429)
    assert s3 == 429
    assert int(h3["retry-after"]) >= 1
    assert p3["error"] == "rate limit exceeded"
    assert s_other != 429


def test_openbao_mtls_requires_both_cert_and_key_and_hcl_enforces_tls13() -> None:
    base = {
        "GOLIATH_OPENBAO_ADDR": "https://bao.example:8200",
        "GOLIATH_OPENBAO_AUTH": "token",
        "GOLIATH_OPENBAO_TOKEN_FILE": "/tmp/tok",
    }
    with pytest.raises(KeyProviderSecurityError, match="mTLS requires both"):
        OpenBaoConfig.from_env({**base, "GOLIATH_OPENBAO_CLIENT_CERT": "/tmp/c.pem"})
    with pytest.raises(KeyProviderSecurityError, match="mTLS requires both"):
        OpenBaoConfig.from_env({**base, "GOLIATH_OPENBAO_CLIENT_KEY": "/tmp/k.pem"})

    ok = OpenBaoConfig.from_env(
        {
            **base,
            "GOLIATH_OPENBAO_CLIENT_CERT": "/tmp/c.pem",
            "GOLIATH_OPENBAO_CLIENT_KEY": "/tmp/k.pem",
        }
    )
    assert ok.client_cert == "/tmp/c.pem"
    assert ok.client_key == "/tmp/k.pem"

    repo_root = Path(__file__).resolve().parents[2]
    hcl = (repo_root / "deploy" / "openbao" / "openbao.hcl").read_text(encoding="utf-8")
    assert re.search(r'tls_min_version\s*=\s*"tls13"', hcl)
    assert re.search(r"tls_require_and_verify_client_cert\s*=\s*true", hcl)
    assert "tls_disable_client_certs" not in hcl
    assert re.search(r"tls_client_ca_file\s*=", hcl)

    gw_policy = (repo_root / "deploy" / "openbao" / "policies" / "goliath-gateway.hcl").read_text(
        encoding="utf-8"
    )
    assert 'path "goliath-kv/data/goliath/shared/storage/myqnapcloud-one"' not in gw_policy
    assert 'path "goliath-kv/data/goliath/shared/storage/myqnapcloud-one/*"' in gw_policy
