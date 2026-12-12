"""ASGI entry point for the workflow REST gateway (uvicorn)."""

from __future__ import annotations

import hashlib
import json
import logging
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


def create_app(
    gateway: RestGateway,
    *,
    auth_config: Optional[GatewayAuthConfig] = None,
) -> Callable[..., Any]:
    """Create an ASGI application wrapping RestGateway.dispatch."""
    config = auth_config or GatewayAuthConfig.from_env()

    async def app(scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            return

        method = scope["method"]
        path = scope["path"]
        query_string = scope.get("query_string", b"").decode("utf-8")
        from urllib.parse import parse_qs

        query = parse_qs(query_string)
        headers = scope.get("headers") or []

        body: dict[str, Any] = {}
        if method in ("POST", "DELETE", "PUT", "PATCH"):
            chunks: list[bytes] = []
            while True:
                message = await receive()
                if message["type"] != "http.request":
                    continue
                chunks.append(message.get("body", b""))
                if not message.get("more_body", False):
                    break
            raw = b"".join(chunks)
            if raw:
                body = json.loads(raw.decode("utf-8"))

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
            client_ip = extract_client_ip(scope, headers, config.trusted_proxy_cidrs)
            worker_auth: Optional[WorkerCallAuth] = None
            identity_token: Optional[str] = None
            event_ingest_api_key_hex: Optional[str] = None
            normalized_path = path.rstrip("/")
            if normalized_path == "/v1/events" and method == "POST" and event_ingest_uses_api_key(headers):
                raw_key = ""
                for key, value in headers:
                    if key.decode("latin-1").lower() == EVENT_INGEST_API_KEY_HEADER:
                        raw_key = value.decode("latin-1").strip()
                        break
                if raw_key:
                    event_ingest_api_key_hex = hashlib.sha256(raw_key.encode("utf-8")).hexdigest()
            elif worker_route_requires_session_headers(method, path) or (
                normalized_path == "/v1/events"
                and method == "POST"
            ):
                worker_auth = build_worker_call_auth(headers, body, client_ip)
            elif path.rstrip("/") == "/v1/workers/session":
                for key, value in headers:
                    if key.decode("latin-1").lower() == WORKER_IDENTITY_HEADER:
                        identity_token = value.decode("latin-1")
                        break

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

        if status == 204:
            await send(
                {
                    "type": "http.response.start",
                    "status": 204,
                    "headers": [],
                }
            )
            await send({"type": "http.response.body", "body": b""})
            return

        response_body = json.dumps(payload).encode("utf-8")
        await send(
            {
                "type": "http.response.start",
                "status": status,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(response_body)).encode("ascii")),
                ],
            }
        )
        await send({"type": "http.response.body", "body": response_body})

    return app


def create_app_from_db(db: GatewayDb, *, catalog_path: Optional[Any] = None) -> Callable[..., Any]:
    """Build an ASGI app around ``db``.

    ``catalog_path`` is accepted so older callers keep a stable signature.
    RestGateway does not load a catalog file.
    """
    del catalog_path
    return create_app(RestGateway(db))
