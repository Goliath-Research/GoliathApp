# Distributed workers

Workers never open the database. They call the REST gateway defined in `contracts/openapi.yaml` and implemented in `workflow_engine/rest/gateway.py`. The client in this repository is `goliath_worker.WorkflowRestClient`.

Clusters and workers live in GoliathApp's `wf` schema (`wf.cluster`, `wf.worker`, enrollment, session, and token tables). Child applications do not own these tables. In the Meta model, the only classes related to `platform/Site` are Cluster and Worker; a child-app class such as a lab or organization must not subclass or relate to Site. Operators edit clusters and workers on the portal **Workers and clusters** grid.


Default base URL is `GOLIATH_API_BASE`, or `https://localhost:8080/v1`. Non-loopback URLs must use `https://`; loopback `http://` is permitted only with `GOLIATH_ALLOW_INSECURE_LOOPBACK_API=1`.

## Enrollment

Enrollment is two steps. The gateway mints credentials. It does not accept a caller-supplied token.

1. A portal caller inserts an allowlist row with `portal.sp_upsert_cluster` and `portal.sp_upsert_worker_enrollment(cluster_key, public_ip, external_worker_key)`. The enrollment status starts at `PENDING`. The cluster's `allowed_source_cidrs` gains `<ip>/32` when that CIDR is missing. `portal.sp_revoke_worker_enrollment` sets `REVOKED`.
2. The worker VM calls `POST /v1/workers/enroll` with `cluster_key`, `external_worker_key`, and optional `capabilities` (a JSON array) and `arc_resource_id`. No `worker_id` or `worker_token` is sent.

The gateway takes the client IP from the connection. When the direct peer is inside `GATEWAY_TRUSTED_PROXY_CIDRS` (default `127.0.0.1/32` and `::1/128`), it uses `X-Real-IP` or the last address in `X-Forwarded-For`. The IP is not read from the JSON body. An empty address is HTTP 400.

`wf.sp_worker_enroll` then:

- Requires an `ACTIVE` cluster and an allowlist row for `external_worker_key`.
- Rejects `REVOKED` and an unknown key.
- Requires the client IP to equal the stored `public_ip` or the host part before `/`.
- Upserts `wf.worker` (`status` `REGISTERED`, capabilities from the request, default `[]`).
- Replaces `wf.worker_token` with the SHA-256 digest of a token the gateway generated (`secrets.token_hex(32)`).
- Sets the enrollment row to `ENROLLED`.

HTTP 200 returns `worker_id`, `worker_token` (plaintext, once), `external_worker_key`, and `cluster_key`. A refused enrollment is HTTP 403. `goliath_worker` raises on 403 and does not fall back to SQL.

`WorkflowRestClient.enroll` is the client call. There is no enroll console script in this repository.

## Dual activation (push wake + claim)

Idle workers use the claim loop below as the **safety net**. **Wakes** are hints that **ready work may exist**: the **gateway** publishes `WorkerWakeMessage` after events or workflow starts (it may use Postgres `NOTIFY` **inside the gateway only** when `WF_WAKE_POSTGRES=1`). Workers receive wakes **only through the gateway**: **`POST /v1/workers/wakes/wait`** (long-poll, same session headers as claim) or `WorkflowRestClient.wait_idle_then_request_task` with **`WORKER_WAKE_HTTP=1`**. They **must not** open Postgres `LISTEN` or hold a wake DSN (**removed**: `WORKER_WAKE_POSTGRES`, `WORKER_WAKE_PG_DSN`). **Claim** remains `POST /v1/workers/tasks/request`. See [dual-activation.md](dual-activation.md). Helpers: `WorkflowRestClient.wait_idle_then_request_task`, `wake_channels_for_enrollment`. With `WORKER_WAKE_HTTP` unset, behavior is **poll-only** as before.

## Claim loop

| Call | Gateway path | Database |
|------|----------------|----------|
| Open session | `POST /v1/workers/session` | `wf.sp_worker_open_session` |
| Long-poll wake (optional) | `POST /v1/workers/wakes/wait` | `wf.fn_worker_resolve_session_for_wake` + in-gateway fan-out |
| Claim | `POST /v1/workers/tasks/request` | `wf.sp_worker_request_task` |
| Submit | `POST /v1/workers/tasks/{id}/submit` | `wf.sp_worker_submit_result` |
| Heartbeat | `POST /v1/workers/tasks/{id}/heartbeat` | `wf.sp_worker_heartbeat` |
| Fail | `POST /v1/workers/tasks/{id}/fail` | `wf.sp_worker_fail_task` (HTTP 204) |
| Storage audit | `POST /v1/workers/storage/audit` | `wf.sp_worker_record_storage_access` (`portal.storage_access_audit`) |

Request JSON always includes `worker_id` and `worker_token`. Claim accepts optional `capability` and `max_lease_seconds` (default 300, or `WORKER_LEASE_SECONDS` on the client). Submit sends `result_code` and optional `output_json`.

`capabilities` on the worker:

| Stored value | Claim behavior (`wf.wf_worker_is_omnibus`) |
|--------------|-----------------------------------------------|
| JSON array containing `"*"` | Any task capability. |
| NULL or `[]` | No capabilities. No task is returned. |
| Concrete names | Only tasks whose `wf.workflow_action.capability` is in the array. |

The request's `capability` field narrows inside that set. It cannot add a capability the worker lacks. A task with a null capability is allowed by `wf.wf_worker_capability_allowed`.

While `desired_state` is `DRAINING` or `STOPPING`, the response has `has_task` false and `command` `DRAIN` or `STOP`. Heartbeat returns the same control fields (`rows_updated`, `desired_state`, `command`). An empty poll may omit `has_task` or send a null `node_execution_id`; the client treats that as idle.

Security defaults and checks on the gateway:

- `GATEWAY_WORKER_IP_BIND` — enabled by default (`true`); client IP must fall in the cluster `allowed_source_cidrs` unless the cluster has an audited `ip_bind_opt_out`, failing closed (`403`) if metadata or CIDRs are missing or empty.
- `GATEWAY_REQUIRE_ARC_ATTEST` — `X-Arc-Resource-Id` must equal the cluster `arc_resource_id`, enabled automatically when `cluster.attestation_kind = 'azure_arc'` and failing closed (`403`) if cluster metadata or `arc_resource_id` is missing or empty. The client sends the header from `ARC_RESOURCE_ID` or from `GOLIATH_ARC_ENV` (default `/etc/goliath/arc.env`).
- Single-use expiring enrollments (`wf.worker_enrollment.expires_at_utc`), catalog error codes (`wf.error_code_catalog`), closed output schema checks on `sp_worker_submit_result`, and sanitized gateway HTTP responses with `correlation_id`. See [backup and restore runbook](security/backup-and-restore-runbook.md) for worker key rotation.

`GATEWAY_REQUIRE_ENTRA` is no longer accepted on the worker-only gateway; setting it raises `GatewayConfigError` at startup. Workers authenticate with `worker_token`.

`WorkflowRestClient` also defines `create_workflow_instance`, `get_workflow_instance`, and `list_actions`. The gateway routes in this tree do not implement those paths.

## Device adapters (event ingest)

Protocol adapters (MQTT, Home Assistant, and similar) use the **same session** as claim to call **`POST /v1/events`**. The JSON body includes `worker_id`, `event_type`, `source`, `idempotency_key`, and optional `payload`. The gateway authenticates the worker and calls `wf.sp_worker_ingest_event` (which invokes `wf.sp_ingest_event` after `wf.wf_worker_authenticate`). Unauthenticated event ingest is not supported on the worker gateway. See [device-adapters.md](device-adapters.md) and `WorkflowRestClient.post_event`.

## Session authentication

Workers use **gateway sessions**, not portal user sessions. After enrollment, `POST /v1/workers/session` exchanges the enrollment identity token (`X-Goliath-Worker-Token`) for a short-lived `session_token`. Subsequent claim, wake wait, heartbeat, submit, and fail calls send that bearer token (header `Authorization: Bearer …` on the client) plus `X-Goliath-Worker-Token`. The gateway hashes tokens at the database boundary (`wf.wf_worker_session_touch`, `wf.sp_worker_request_task`, and related procedures in `wf_worker_session_api.sql`).

| Concern | Portal user | Worker |
|---------|-------------|--------|
| Credential | Portal login → `portal.sp_session_open` | Enroll → `worker_token` |
| Storage | `"RBAC"."SessionTokens"` | `wf.worker_session` |
| DB role | `goliath_portal` (semantic + session procs) | `goliath_gateway` (`wf.sp_*` only) |
| HTTP surface | Application BFF (not in this repo) | `workflow_engine/rest/gateway.py` |

Workers never call `portal.sp_run_semantic_request`. Portal backends never call `wf.sp_worker_request_task` directly; they use the semantic client or future GraphQL façade.

## Fleet

One database leases work to many workers. Each enrolled VM polls with its own token. Capability arrays split the fleet. `max_per_worker`, `exclusive_worker`, and the affinity columns (see [workflow-engine.md](workflow-engine.md)) decide which READY row a given worker may take. `portal.sp_list_clusters` and `portal.sp_list_worker_enrollments` read the allowlist back.

`goliath_worker.work_share` is the optional `/work` permission helper for hosts that share a mount and differ in numeric uid. It is not required to claim a task.

Action execution, CLI tools, and in-process handlers are outside this repository. After a claim, the caller runs its own code and `submit_result`.
