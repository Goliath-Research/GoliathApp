# Platform

GoliathApp is a database-governed application platform. A specialized application stores its workflow as data: action rows, data types, and a graph. The engine activates nodes, leases ACTION nodes to workers, and continues the graph from result codes. Domain meaning stays in the application that extends the platform.

**New to building on GoliathApp?** Read [adopter-guide.md](adopter-guide.md), skim the diagrams in [architecture.md](architecture.md), and use [feature-catalog.md](feature-catalog.md) as a navigation index.

**Operating the signed-in portal?** See [operator-portal-guide.md](operator-portal-guide.md) for the two starting paths (extend in place vs duplicate as your base), Meta class hierarchy, views, and dashboards.

The repository map is [workspace-index.md](workspace-index.md). Apply order is [schema-apply.md](schema-apply.md). The HTTP contract is [`contracts/openapi.yaml`](https://github.com/Goliath-Research/GoliathApp/blob/main/contracts/openapi.yaml).

## Schemas

| Schema | What the SQL in this tree defines |
|--------|-----------------------------------|
| `Meta` | Class model with single inheritance (`Classes.ParentID`), fields, methods, and meta links. Instances are `"Meta"."Objs"`. Values for declared fields live in `"Meta"."ObjValues"` (JSONB per inheritance level), validated against generated class JSON Schemas; legacy per-class typed tables remain when no `Fields` are declared ([Meta model](meta-model.md)). |
| `RBAC` | Users, groups, roles, permissions, scopes, sessions, external identities. Quoted PascalCase identifiers. |
| `portal` | Portal functions (`portal.sp_*`) for workflow definitions, worker enrollment, RBAC administration, studies, and related operator calls. |
| `wf` | Workflow definitions, instances, actions, data types, worker registry, leases, and the event plane. |
| `cfg` | Sites, pipeline profiles, assay procedures, domain programs, studies, credentials, storage, and reference-asset registry tables. |
| `Contract`, `Onboarding` | Contract and onboarding tables and parity APIs. |

`cfg.analyte` is defined in `cfg_analyte_schema.sql`. The portal navigation shell (`portal."NavTree"`, `portal."Role2Node"`, and related tables) is in `portal_shell_schema.sql`. NavTree rows are bridged to Meta `portal/NavNode` tree links ([nav-tree-meta.md](nav-tree-meta.md)). Generic tenancy uses `portal."Organizations"` in `portal_organization_schema.sql`. Clinical and customer domain tables are owned by specialized applications that extend GoliathApp.

There is no separate `obj` schema. Object identity is `"Meta"."Objs"`.

## Processes in this repository

| Piece | Where | What it does |
|-------|--------|----------------|
| REST gateway | `workflow_engine/rest/` | `goliath-gateway`. Worker enroll, claim, submit, heartbeat, fail, and `POST /v1/events`. |
| Local runner | `workflow_engine/local/` | `goliath-workflow-run`. Compiles a DomainProgram and can execute the graph in-process. |
| Compiler | `workflow_engine/domain/` | Lowers DomainProgram JSON to `WorkflowDefinitionSpec`. |
| Config CLI | `workflow_engine/cfg/` | `goliath-cfg`. File-backed registry under `$GOLIATH_CFG_STORE` or `$GOLIATH_WORK_ROOT/goliath/cfg-store` (default `/work/goliath/cfg-store`). |
| Claim client | `goliath_worker/` | HTTP client for the worker routes. No database connection. |
| Shared storage helpers | `goliath_worker/work_share.py`, `scripts/init_work_layout.sh` | Optional `/work` layout and cross-host permissions. |
| Contract check | `workflow_engine/contract/validate_contract.py` | Requires the objects in `db_objects.yaml` to appear in `sql_pg/`. |
| Delphi gateway | `workflow_engine/delphi/` | Frozen Windows reference. The Python gateway is the middle tier that ships here. |

`sync-actions` runs `workflow_engine/sql_pg/seed_action_catalog.py`. `sync-library-presets` imports an application enricher preset registry, which is not in this tree.

## Gateway and database defaults

The gateway connects to PostgreSQL only. Use libpq variables `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD` (or `PGPASSFILE`), and `PGSSLMODE` (default `verify-full`; only `verify-full` and `verify-ca` are accepted, with the CA in `PGSSLROOTCERT` or `sslrootcert`), or the aliases `POSTGRES_HOST` (default `localhost`), `POSTGRES_PORT` (default `5432`), `POSTGRES_DB` (default `goliath`), `POSTGRES_USER` (default `postgres`), and `POSTGRES_PASSWORD`. `GOLIATH_DATABASE_URL` or `WF_DATABASE_URL` replaces the built connection string when set; it is refused unless its `sslmode` is `verify-full` or `verify-ca`, and gets `sslmode=verify-full` when it names none. `WF_USE_MANAGED_IDENTITY=1` omits the password so an Entra token can be supplied at connect time (hosted PostgreSQL with Entra auth). `WF_SCHEMA` defaults to `wf`.

All Python database clients and `apps/platform-host` in this tree require **`sslmode=verify-full`** (or `verify-ca`). Set **`PGSSLROOTCERT`** (or `sslrootcert` in a URL) to a **PEM bundle file**, not only the libpq keyword `system` — on **Debian/Ubuntu** use `/etc/ssl/certs/ca-certificates.crt`; on **RHEL/Fedora** use `/etc/pki/tls/certs/ca-bundle.crt`; on **macOS** use `/etc/ssl/cert.pem` unless you point at an exported bundle. For a private or hosted CA (Neon, etc.), use that provider's CA file. `PGSSLROOTCERT=system` selects the OS trust store only when **`SSL_CERT_FILE`** is also set; **libpq 18.6** in the **`psycopg-binary`** wheel often fails with `system` on Ubuntu without it.

`apps/platform-host` emits baseline security headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, HSTS in production, `Cache-Control: no-store` on `/app`, `/api`, and `/login`) plus a per-request nonce Content-Security-Policy (`Content-Security-Policy-Report-Only` by default, or enforced via `GOLIATH_PLATFORM_HOST_CSP_ENFORCE=1`).

The gateway listens on `WF_GATEWAY_HOST` or `REST_HOST` (default `127.0.0.1`) and `WF_GATEWAY_PORT` or `REST_PORT` (default `8080`). Health is `GET /`, `GET /v1`, and `GET /v1/health`. The health body reports `service` as `goliath-workflow-gateway`.

The gateway does not load an action catalog and does not resolve study configuration when a worker claims a task. `input_json` on the claim is whatever the database function returns.

## Config CLI

`goliath-cfg` subcommands that call code in this tree:

`import-fs`, `upsert`, `materialize`, `publish-program`, `scaffold-action`, `verify-workflow`, `link-site-assets`, `provision-assets`, `expand-endpoint`, `list`, `get`, and the study-group commands (`set-study-group`, `set-study-group-members`, `list-study-groups`, `list-study-group-members`, `materialize-study-lists`).

`import-fs` reads JSON under `workflow_engine/domain/` when that layout is present, or under `domain/` when the checkout is a flattened runtime bundle. This repository's `workflow_engine/domain/` contains the compiler modules and no fixture directory, so an import of this tree records no domain documents.

Kinds accepted by the file store are `site`, `pipeline_profile`, `assay_procedure`, `analyte`, `domain_program`, `study`, `credential`, `storage_endpoint`, `storage_profile`, `reference_asset`, and `enrichment_library_preset`. Credential documents stay in the store. `materialize` does not write them under `/work`.

## Shared storage

`scripts/init_work_layout.sh` creates a layout under `GOLIATH_WORK_ROOT`, or `WORK_ROOT`, or `/work`. The mount must already exist. Writable directories (`0777`, with a default ACL when `setfacl` works): `samples/`, `projects/`, `cache/`. Directories created mode `0755`: `genomes/`, `site/`, `goliath/`. If `site/site.json` is absent, the script copies `scripts/default_site.json`. An existing site file is left in place.

`goliath_worker.work_share` treats `/work` as optional. It also honors `GOLIATH_WORK_ROOT` and an existing `/lambda/nfs/Work`. A workflow that never calls those helpers has no dependency on the mount.

## Local workflow run

```bash
goliath-workflow-run --program path/to/program.json --compile-only
goliath-workflow-run --program path/to/program.json --stub-external
goliath-workflow-run --workflow path/to/spec.json --dry-run
```

`--compile-only` writes `WorkflowDefinitionSpec` JSON and does not execute. Execution without `--stub-external` imports application worker handler packages. Those packages are not in this tree. `--stub-external` sets `WORKER_STUB_EXTERNAL=1` and returns a stub payload per action. A checked-in program used by tests is `workflow_engine/tests/fixtures/sample_prep.program.json`.

`finalize_instance_context` enriches a run from optional application context utilities (project file, site manifest, modality gate). The local engine logs and continues when that import or the project file fails.
