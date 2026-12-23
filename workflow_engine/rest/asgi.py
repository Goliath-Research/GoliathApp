"""ASGI entry point for the workflow REST gateway (uvicorn)."""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import threading
import time
from typing import Any, Callable, Optional
import uuid

from anyio.to_thread import run_sync

_log = logging.getLogger(__name__)

from .auth import (
    AuthError,
    AuthForbidden,
    EVENT_INGEST_API_KEY_HEADER,
    GatewayAuthConfig,
    WORKER_IDENTITY_HEADER,
    authorize_request,
    build_worker_call_auth,
    event_ingest_uses_api_key,
    extract_client_ip,
    worker_route_requires_session_headers,
)
from .db.base import WorkerCallAuth
from .db.base import (
    EventIngestForbidden,
    GatewayDb,
    StorageKeyAccessError,
    WorkerAuthError,
    WorkerEnrollError,
)
from .gateway import RestGateway


DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024  # 4 MiB
DEFAULT_RATE_LIMIT_RPS = 60.0
DEFAULT_RATE_LIMIT_BURST = 120.0


class _BodyTooLargeError(Exception):
    """Raised when an incoming HTTP body exceeds ``max_body_bytes``."""


class GatewayRateLimiter:
    """In-memory per-IP token-bucket limiter (set burst<=0 to disable)."""

    def __init__(
        self,
        *,
        rate_per_second: float = DEFAULT_RATE_LIMIT_RPS,
        burst: float = DEFAULT_RATE_LIMIT_BURST,
        max_clients: int = 10_000,
    ) -> None:
        self.rate_per_second = float(rate_per_second)
        self.burst = float(burst)
        self.max_clients = int(max_clients)
        self._lock = threading.Lock()
        self._buckets: dict[str, tuple[float, float]] = {}

    @property
    def enabled(self) -> bool:
        return self.rate_per_second > 0 and self.burst > 0

    def allow(self, key: str, now: Optional[float] = None) -> tuple[bool, int]:
        if not self.enabled:
            return True, 0
        ts = time.monotonic() if now is None else now
        with self._lock:
            tokens, last = self._buckets.get(key, (self.burst, ts))
            elapsed = max(0.0, ts - last)
            tokens = min(self.burst, tokens + elapsed * self.rate_per_second)
            if tokens >= 1.0:
                self._buckets[key] = (tokens - 1.0, ts)
                if len(self._buckets) > self.max_clients:
                    # Drop oldest entries opportunistically to bound memory.
                    drop_count = len(self._buckets) - self.max_clients
                    for old_key in list(self._buckets.keys())[:drop_count]:
                        if old_key != key:
                            self._buckets.pop(old_key, None)
                return True, 0
            retry_after = max(1, math.ceil((1.0 - tokens) / self.rate_per_second))
            self._buckets[key] = (tokens, ts)
            return False, retry_after


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError:
        return default


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return float(raw)
    except ValueError:
        return default


def _header_value(headers: list[tuple[bytes, bytes]], name: str) -> Optional[str]:
    target = name.lower()
    for key, value in headers:
        if key.decode("latin-1").lower() == target:
            return value.decode("latin-1").strip()
    return None


async def _send_json(
    send: Any,
    status: int,
    payload: Any,
    *,
    extra_headers: Optional[list[tuple[bytes, bytes]]] = None,
) -> None:
    if status == 204:
        await send(
            {
                "type": "http.response.start",
                "status": 204,
                "headers": [
                    (b"x-content-type-options", b"nosniff"),
                    (b"cache-control", b"no-store"),
                ],
            }
        )
        await send({"type": "http.response.body", "body": b""})
        return

    response_body = json.dumps(payload).encode("utf-8")
    out_headers: list[tuple[bytes, bytes]] = [
        (b"content-type", b"application/json"),
        (b"content-length", str(len(response_body)).encode("ascii")),
        (b"x-content-type-options", b"nosniff"),
        (b"cache-control", b"no-store"),
    ]
    if extra_headers:
        out_headers.extend(extra_headers)
    await send(
        {
            "type": "http.response.start",
            "status": status,
            "headers": out_headers,
        }
    )
    await send({"type": "http.response.body", "body": response_body})


def create_app(
    gateway: RestGateway,
    *,
    auth_config: Optional[GatewayAuthConfig] = None,
    max_body_bytes: Optional[int] = None,
    rate_limiter: Optional[GatewayRateLimiter] = None,
) -> Callable[..., Any]:
    """Create an ASGI application wrapping RestGateway.dispatch."""
    config = auth_config or GatewayAuthConfig.from_env()
    body_limit = (
        DEFAULT_MAX_BODY_BYTES
        if max_body_bytes is None
        else max(1, int(max_body_bytes))
    )
    if max_body_bytes is None:
        env_limit = _env_int("GOLIATH_GATEWAY_MAX_BODY_BYTES", DEFAULT_MAX_BODY_BYTES)
        if env_limit > 0:
            body_limit = env_limit
    limiter = rate_limiter or GatewayRateLimiter(
        rate_per_second=_env_float("GOLIATH_GATEWAY_RATE_LIMIT_RPS", DEFAULT_RATE_LIMIT_RPS),
        burst=_env_float("GOLIATH_GATEWAY_RATE_LIMIT_BURST", DEFAULT_RATE_LIMIT_BURST),
    )

    async def app(scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            return

        method = scope["method"]
        path = scope["path"]
        query_string = scope.get("query_string", b"").decode("utf-8")
        from urllib.parse import parse_qs

        query = parse_qs(query_string)
        headers = scope.get("headers") or []
        client_ip = extract_client_ip(scope, headers, config.trusted_proxy_cidrs)

        allowed, retry_after = limiter.allow(client_ip or "unknown")
        if not allowed:
            await _send_json(
                send,
                429,
                {"error": "rate limit exceeded", "retry_after_seconds": retry_after},
                extra_headers=[(b"retry-after", str(retry_after).encode("ascii"))],
            )
            return

        body: dict[str, Any] = {}
        try:
            if method in ("POST", "DELETE", "PUT", "PATCH"):
                cl_raw = _header_value(headers, "content-length")
                if cl_raw is not None:
                    try:
                        if int(cl_raw) > body_limit:
                            raise _BodyTooLargeError()
                    except ValueError:
                        pass
                chunks: list[bytes] = []
                total_bytes = 0
                while True:
                    message = await receive()
                    if message["type"] != "http.request":
                        continue
                    chunk = message.get("body", b"")
                    total_bytes += len(chunk)
                    if total_bytes > body_limit:
                        raise _BodyTooLargeError()
                    chunks.append(chunk)
                    if not message.get("more_body", False):
                        break
                raw = b"".join(chunks)
                if raw:
                    body = json.loads(raw.decode("utf-8"))
        except _BodyTooLargeError:
            await _send_json(
                send,
                413,
                {"error": "request body too large", "max_body_bytes": body_limit},
            )
            return
        except (UnicodeDecodeError, json.JSONDecodeError):
            await _send_json(send, 400, {"error": "invalid JSON request payload"})
            return

        if method == "DELETE" and "deleteInstances" in query:
            body["delete_instances"] = query["deleteInstances"][0].lower() == "true"

        try:
            await run_sync(
                authorize_request,
                gateway.db,
                config,
                method,
                path,
                headers,
                body,
                scope,
            )
            worker_auth: Optional[WorkerCallAuth] = None
            identity_token: Optional[str] = None
            event_ingest_api_key_hex: Optional[str] = None
            normalized_path = path.rstrip("/")
            if normalized_path == "/v1/events" and method == "POST" and event_ingest_uses_api_key(headers):
                raw_key = _header_value(headers, EVENT_INGEST_API_KEY_HEADER) or ""
                if raw_key:
                    event_ingest_api_key_hex = hashlib.sha256(raw_key.encode("utf-8")).hexdigest()
            elif worker_route_requires_session_headers(method, path) or (
                normalized_path == "/v1/events"
                and method == "POST"
            ):
                worker_auth = build_worker_call_auth(headers, body, client_ip)
            elif path.rstrip("/") == "/v1/workers/session":
                identity_token = _header_value(headers, WORKER_IDENTITY_HEADER)

            def _dispatch() -> tuple[int, Any]:
                return gateway.dispatch(
                    method,
                    path,
                    body,
                    query,
                    client_ip=client_ip,
                    worker_auth=worker_auth,
                    identity_token=identity_token,
                    event_ingest_api_key_hex=event_ingest_api_key_hex,
                )

            status, payload = await run_sync(_dispatch)
        except AuthForbidden as exc:
            correlation_id = uuid.uuid4().hex[:12]
            _log.warning("gateway forbidden [%s]: %s", correlation_id, exc.message)
            status, payload = 403, {"error": exc.message, "correlation_id": correlation_id}
        except AuthError as exc:
            correlation_id = uuid.uuid4().hex[:12]
            _log.warning("gateway auth error [%s]: %s", correlation_id, exc.message)
            status, payload = 401, {"error": exc.message, "correlation_id": correlation_id}
        except WorkerEnrollError as exc:
            correlation_id = uuid.uuid4().hex[:12]
            _log.warning("worker enroll error [%s]: %s", correlation_id, exc.message)
            status = 403 if exc.forbidden else 400
            payload = {"error": exc.message, "correlation_id": correlation_id}
        except WorkerAuthError as exc:
            correlation_id = uuid.uuid4().hex[:12]
            _log.warning("worker auth rejected [%s]: %s", correlation_id, exc)
            status, payload = 401, {"error": "worker authentication failed", "correlation_id": correlation_id}
        except EventIngestForbidden as exc:
            correlation_id = uuid.uuid4().hex[:12]
            _log.warning("event ingest forbidden [%s]: %s", correlation_id, exc.message)
            status, payload = 403, {"error": "event ingest forbidden", "correlation_id": correlation_id}
        except StorageKeyAccessError as exc:
            correlation_id = uuid.uuid4().hex[:12]
            _log.warning(
                "storage data key denied [%s] (%s): %s",
                correlation_id,
                exc.error_code,
                exc.message,
            )
            status = exc.status_code
            payload = {
                "error": exc.message,
                "error_code": exc.error_code,
                "correlation_id": correlation_id,
            }
        except KeyError as exc:
            correlation_id = uuid.uuid4().hex[:12]
            _log.warning("gateway missing field/resource [%s]: %s", correlation_id, exc)
            status = 404 if method == "GET" else 400
            payload = {
                "error": "resource not found" if method == "GET" else f"missing field: {exc}",
                "correlation_id": correlation_id,
            }
        except ValueError as exc:
            correlation_id = uuid.uuid4().hex[:12]
            _log.warning("gateway bad request [%s]: %s", correlation_id, exc)
            status, payload = 400, {"error": "invalid request payload", "correlation_id": correlation_id}
        except Exception:
            correlation_id = uuid.uuid4().hex[:12]
            _log.exception("unhandled gateway error [%s]", correlation_id)
            status, payload = 500, {"error": "internal gateway error", "correlation_id": correlation_id}

        await _send_json(send, status, payload)

    return app


def create_app_from_db(db: GatewayDb, *, catalog_path: Optional[Any] = None) -> Callable[..., Any]:
    """Build an ASGI app around ``db``.

    ``catalog_path`` is accepted so older callers keep a stable signature.
    RestGateway does not load a catalog file.
    """
    del catalog_path
    return create_app(RestGateway(db))
