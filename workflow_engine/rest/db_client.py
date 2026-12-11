"""Workflow REST gateway database facade (backend-agnostic)."""

from __future__ import annotations

import os
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Generator, Optional, Union

from .connection import resolve_connection_config
from .db import open_gateway_db
from .db.base import GatewayDb, WorkerAuthError, WorkerCallAuth

_REPO_ROOT = Path(__file__).resolve().parents[2]

def pg_dsn() -> str:
    from .connection import build_postgres_conninfo

    return build_postgres_conninfo()


def open_db_from_dsn(dsn: str) -> GatewayDb:
    """Open a PostgreSQL GatewayDb from a libpq-style connection URL."""
    from .db.postgres import PostgresGatewayDb

    return PostgresGatewayDb(dsn, schema_name=resolve_connection_config().schema_name)


@contextmanager
def _use_db(db_or_dsn: Union[GatewayDb, str]) -> Generator[GatewayDb, None, None]:
    """Yield a GatewayDb; close ephemeral pools opened from a DSN string."""
    if isinstance(db_or_dsn, str):
        db = open_db_from_dsn(db_or_dsn)
        try:
            yield db
        finally:
            db.close()
    else:
        yield db_or_dsn


def worker_open_session(
    db_or_dsn: Union[GatewayDb, str],
    identity_token: str,
    client_ip: str,
) -> dict[str, Any]:
    with _use_db(db_or_dsn) as db:
        return db.worker_open_session(identity_token, client_ip)


def worker_enroll(
    db_or_dsn: Union[GatewayDb, str],
    *,
    cluster_key: str,
    external_worker_key: str,
    client_ip: str,
    worker_token: str,
    capabilities: Optional[list[Any]] = None,
    arc_resource_id: Optional[str] = None,
) -> int:
    with _use_db(db_or_dsn) as db:
        return db.worker_enroll(
            cluster_key=cluster_key,
            external_worker_key=external_worker_key,
            client_ip=client_ip,
            worker_token=worker_token,
            capabilities=capabilities,
            arc_resource_id=arc_resource_id,
        )


def worker_request_task(
    db_or_dsn: Union[GatewayDb, str],
    auth: WorkerCallAuth,
    capability: Optional[str],
    max_lease_seconds: int,
) -> dict[str, Any]:
    with _use_db(db_or_dsn) as db:
        return db.worker_request_task(auth, capability, max_lease_seconds)


def worker_submit_result(
    db_or_dsn: Union[GatewayDb, str],
    node_execution_id: int,
    auth: WorkerCallAuth,
    result_code: int,
    output_json: Optional[dict[str, Any]],
) -> dict[str, Any]:
    with _use_db(db_or_dsn) as db:
        return db.worker_submit_result(
            node_execution_id, auth, result_code, output_json
        )


def worker_heartbeat(
    db_or_dsn: Union[GatewayDb, str],
    node_execution_id: int,
    auth: WorkerCallAuth,
    extend_seconds: int,
) -> dict[str, Any]:
    with _use_db(db_or_dsn) as db:
        return db.worker_heartbeat(node_execution_id, auth, extend_seconds)


def worker_fail_task(
    db_or_dsn: Union[GatewayDb, str],
    node_execution_id: int,
    auth: WorkerCallAuth,
    error_code: int,
    error_message: Optional[str],
) -> None:
    with _use_db(db_or_dsn) as db:
        db.worker_fail_task(node_execution_id, auth, error_code, error_message)


def worker_record_storage_access(
    db_or_dsn: Union[GatewayDb, str],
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
    with _use_db(db_or_dsn) as db:
        return db.worker_record_storage_access(
            auth,
            storage_endpoint_name=storage_endpoint_name,
            provider=provider,
            operation=operation,
            bucket_or_container=bucket_or_container,
            object_key=object_key,
            outcome=outcome,
            object_version_id=object_version_id,
            bytes_transferred=bytes_transferred,
            content_sha256=content_sha256,
            error_code=error_code,
            correlation_id=correlation_id,
            workflow_instance_id=workflow_instance_id,
            node_execution_id=node_execution_id,
        )


def ingest_event(
    db_or_dsn: Union[GatewayDb, str],
    *,
    event_type: str,
    source: str,
    idempotency_key: str,
    payload_json: Optional[dict[str, Any]] = None,
    correlation_key: Optional[str] = None,
    occurred_at_utc: Optional[str] = None,
) -> dict[str, Any]:
    with _use_db(db_or_dsn) as db:
        return db.ingest_event(
            event_type=event_type,
            source=source,
            idempotency_key=idempotency_key,
            payload_json=payload_json,
            correlation_key=correlation_key,
            occurred_at_utc=occurred_at_utc,
        )


def ingest_event_worker(
    db_or_dsn: Union[GatewayDb, str],
    auth: WorkerCallAuth,
    *,
    event_type: str,
    source: str,
    idempotency_key: str,
    payload_json: Optional[dict[str, Any]] = None,
    correlation_key: Optional[str] = None,
    occurred_at_utc: Optional[str] = None,
) -> dict[str, Any]:
    with _use_db(db_or_dsn) as db:
        return db.ingest_event_worker(
            auth,
            event_type=event_type,
            source=source,
            idempotency_key=idempotency_key,
            payload_json=payload_json,
            correlation_key=correlation_key,
            occurred_at_utc=occurred_at_utc,
        )


def ingest_event_with_api_key(
    db_or_dsn: Union[GatewayDb, str],
    key_hash_hex: str,
    *,
    event_type: str,
    source: str,
    idempotency_key: str,
    payload_json: Optional[dict[str, Any]] = None,
    correlation_key: Optional[str] = None,
    occurred_at_utc: Optional[str] = None,
) -> dict[str, Any]:
    with _use_db(db_or_dsn) as db:
        return db.ingest_event_with_api_key(
            key_hash_hex,
            event_type=event_type,
            source=source,
            idempotency_key=idempotency_key,
            payload_json=payload_json,
            correlation_key=correlation_key,
            occurred_at_utc=occurred_at_utc,
        )


def create_workflow_instance(
    db_or_dsn: Union[GatewayDb, str],
    workflow_version_id: int,
    context_json: Optional[dict[str, Any]],
) -> int:
    """Create instance after study sync + finalize (bakes executionScopeId).

    Skip a second finalize when context already contains resolvedConfig__* slices.
    """
    from domain.workflow_context import finalize_instance_context

    ctx = dict(context_json or {})
    if not any(str(k).startswith("resolvedConfig") for k in ctx):
        ctx = finalize_instance_context(ctx)
    with _use_db(db_or_dsn) as db:
        return db.create_workflow_instance(workflow_version_id, ctx)


def start_workflow_instance(db_or_dsn: Union[GatewayDb, str], instance_id: int) -> None:
    with _use_db(db_or_dsn) as db:
        db.start_workflow_instance(instance_id)


def get_workflow_instance(db_or_dsn: Union[GatewayDb, str], instance_id: int) -> dict[str, Any]:
    with _use_db(db_or_dsn) as db:
        return db.get_workflow_instance(instance_id)


def delete_workflow_definition(
    db_or_dsn: Union[GatewayDb, str],
    name: str,
    delete_instances: bool,
) -> dict[str, int]:
    with _use_db(db_or_dsn) as db:
        return db.delete_workflow_definition(name, delete_instances)


def apply_validation_plan(
    db_or_dsn: Union[GatewayDb, str],
    workflow_instance_id: int,
    context_json: dict[str, Any],
    *,
    persist_extension: bool = True,
) -> None:
    with _use_db(db_or_dsn) as db:
        db.apply_validation_plan(
            workflow_instance_id, context_json, persist_extension=persist_extension
        )


def apply_execution_scope(
    db_or_dsn: Union[GatewayDb, str],
    workflow_instance_id: int,
    *,
    set_key: str,
    display_name: Optional[str] = None,
    config_json: Optional[dict[str, Any]] = None,
    persist_extension: bool = True,
) -> None:
    with _use_db(db_or_dsn) as db:
        db.apply_execution_scope(
            workflow_instance_id,
            set_key=set_key,
            display_name=display_name,
            config_json=config_json,
            persist_extension=persist_extension,
        )


def list_workflow_actions(db_or_dsn: Union[GatewayDb, str]) -> list[dict[str, Any]]:
    with _use_db(db_or_dsn) as db:
        return db.list_workflow_actions()


def get_action_schema(db_or_dsn: Union[GatewayDb, str], action_name: str, direction: str) -> dict[str, Any]:
    with _use_db(db_or_dsn) as db:
        return db.get_action_schema(action_name, direction)


def upsert_workflow_action(
    db_or_dsn: Union[GatewayDb, str],
    action_name: str,
    capability: Optional[str],
    payload_schema_ref: Optional[str] = None,
    *,
    execution_mode: Optional[str] = None,
    cli_tool: Optional[str] = None,
    in_process_handler: Optional[str] = None,
    argv_map: Optional[dict[str, Any]] = None,
    max_per_worker: Optional[int] = None,
    exclusive_worker: bool = False,
    affinity_key_field: Optional[str] = None,
    prefer_previous_worker: bool = False,
    prefer_continue_group: bool = False,
    require_previous_worker: bool = False,
) -> None:
    with _use_db(db_or_dsn) as db:
        db.upsert_workflow_action(
            action_name,
            capability,
            payload_schema_ref,
            execution_mode=execution_mode,
            cli_tool=cli_tool,
            in_process_handler=in_process_handler,
            argv_map=argv_map,
            max_per_worker=max_per_worker,
            exclusive_worker=exclusive_worker,
            affinity_key_field=affinity_key_field,
            prefer_previous_worker=prefer_previous_worker,
            prefer_continue_group=prefer_continue_group,
            require_previous_worker=require_previous_worker,
        )


def upsert_action_schema(
    db_or_dsn: Union[GatewayDb, str],
    action_name: str,
    direction: str,
    schema_json: dict[str, Any],
    schema_id: Optional[str] = None,
) -> None:
    with _use_db(db_or_dsn) as db:
        db.upsert_action_schema(action_name, direction, schema_json, schema_id)


def create_workflow_definition(db_or_dsn: Union[GatewayDb, str], spec: dict[str, Any]) -> dict[str, Any]:
    with _use_db(db_or_dsn) as db:
        return db.create_workflow_definition(spec)


__all__ = [
    "GatewayDb",
    "WorkerAuthError",
    "WorkerCallAuth",
    "apply_validation_plan",
    "apply_execution_scope",
    "create_workflow_definition",
    "create_workflow_instance",
    "delete_workflow_definition",
    "get_action_schema",
    "get_workflow_instance",
    "ingest_event",
    "ingest_event_worker",
    "ingest_event_with_api_key",
    "list_workflow_actions",
    "open_db_from_dsn",
    "pg_dsn",
    "start_workflow_instance",
    "upsert_action_schema",
    "upsert_workflow_action",
    "worker_enroll",
    "worker_fail_task",
    "worker_heartbeat",
    "worker_open_session",
    "worker_request_task",
    "worker_submit_result",
]
