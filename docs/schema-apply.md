# Schema apply

PostgreSQL schema changes ship as ordered SQL files under `workflow_engine/sql_pg/`. [`apply_schema.sh`](https://github.com/Goliath-Research/GoliathApp/blob/main/workflow_engine/sql_pg/apply_schema.sh) applies that list every time it runs. The files are written so the same ordered run can be repeated on a database that already has the objects: `CREATE … IF NOT EXISTS`, `CREATE OR REPLACE`, and `DROP FUNCTION IF EXISTS` / `DROP VIEW IF EXISTS` before a return row type changes. `CREATE OR REPLACE` cannot change a `RETURNS TABLE` row type (SQLSTATE 42P13) or replace a function with a narrower definition. Each function is defined in one place in the list. A later file drops the earlier overload when it widens an argument list.

An application that ships this engine applies the list once per release, to the existing database. The shell script has no release-version table and no skip-if-applied marker. One invocation applies every file in `SCRIPTS`.

## What the script runs

`apply_schema.sh` requires `psql` (PostgreSQL 15+; 17+ is what `00_schema.sql` recommends for SQL/JSON). CI applies the schema on PostgreSQL 19 (required primary target) and PostgreSQL 18.7 (non-blocking fallback only when a managed host such as an existing Neon PG 18 project cannot yet run PG 19). Set standard libpq variables before running:

| Variable | Role |
|----------|------|
| `PGHOST` | Database host (required) |
| `PGPORT` | Port (default `5432`) |
| `PGDATABASE` | Database name (required) |
| `PGUSER` | Role name (required) |
| `PGPASSWORD` or `PGPASSFILE` | Authentication |
| `PGSSLMODE` | TLS mode: `verify-full` (default) or `verify-ca`; other modes are refused |
| `PGSSLROOTCERT` | PEM path to the CA that signed the server certificate (Debian/Ubuntu: `/etc/ssl/certs/ca-certificates.crt`; RHEL: `/etc/pki/tls/certs/ca-bundle.crt`; macOS: `/etc/ssl/cert.pem`). Prefer a file path over `system` (see TLS note in [platform.md](platform.md)) |

The script checks `current_user` and `version()`, applies each file with `psql -q -v ON_ERROR_STOP=1 -f`, then runs `workflow_engine/contract/validate_contract.py` when `python3` or `.venv/bin/python` is available. It does not set `check_function_bodies`.

For **post-DDL population** (seeds, org/RBAC bootstrap, descendant registrations, and worker-vs-DB boundaries), see [database-population.md](database-population.md).

GoliathApp apply creates the portal navigation shell (`portal_shell_schema.sql`), organization tenancy (`portal_organization_schema.sql`), the optional **`inv`** inventory module (`inv_schema.sql`, `inv_api.sql`, `inv_semantic.sql` after generated row types), and `cfg.analyte` (`cfg_analyte_schema.sql`). Clinical portal tables (`portal."Customers"`, `portal."Samples"`, and related extension-app domain DDL) are owned by descendant applications and are not referenced from this tree.

## Order

The authoritative order is the `SCRIPTS` array in `apply_schema.sh`. Grouped as that array stands:

1. Workflow core: `00_schema.sql`, `wf_instance_extension.sql`, `wf_json_column_alignment.sql`, `03_engine_core.sql`, `05_runtime_parity.sql`, `06_scope_writepath_parity.sql`, `07_scope_encoding_parity.sql`, `08_foreach_support.sql`, `wf_reclaim_expired_leases.sql`, `wf_worker_desired_state.sql`.
2. Actions and repository: `02_repository_api.sql`, `wf_action_schema.sql`, `wf_repo_upsert_workflow_action.sql`, `wf_action_dispatch_metadata.sql`, `wf_action_dispatch_concurrency.sql`, `wf_action_dispatch_affinity.sql`, `wf_data_type.sql`, `wf_semantic_action_catalog.sql`.
3. Workers: `01_worker_api.sql`, `wf_cluster_security_columns.sql`, `wf_worker_enrollment.sql`, `portal_worker_enrollment_api.sql`.
4. Graph and admin: `wf_apply_validation_plan.sql`, `wf_execution_scope.sql`, `04_admin.sql`, `wf_repo_create_workflow_graph.sql`, `wf_sql_collection_bindings.sql`, `portal_workflow_api.sql`, `wf_drop_platform_sample_storage.sql`.
5. Meta, RBAC, contract, onboarding, portal shell: `meta_schema.sql`, `meta_model_phase_a.sql` … `meta_model_phase_d.sql`, `meta_model_phase_e.sql` (after `meta_api_parity.sql`), `meta_model_semantic.sql` (after `portal_semantic_api.sql`), …
6. Config and portal: `cfg_schema.sql`, … `portal_rbac_api.sql`, `portal_session_api.sql`, `portal_session_nav_api.sql` (drops prior overloads via `portal._drop_if_proc` before widening `sp_session_operator_nav_tree`), `portal_session_identity_api.sql`, `portal_nav_meta.sql`, `portal_session_meta_api.sql`, `portal_session_platform_api.sql`, `portal_operator_views_api.sql`, `portal_semantic_schema.sql`, …
7. Enterprise security and resilience (applied before role grants): `platform_mfa_assurance.sql`, `platform_step_up_auth.sql`, `platform_access_audit.sql`, `platform_break_glass.sql`, `platform_security_incident.sql`, `platform_key_management.sql`, `platform_retention_shredding.sql`, `platform_ledger_anchors.sql`, `platform_worker_hardening.sql`, `platform_restore_drill.sql`, `platform_vault_providers.sql` (key and secret provider registry, production provider policy, storage credential issuance), `platform_security_contract.sql` (publishes the [security contract](compatibility-and-inheritance.md#security-contract) version and features).
8. Gateway roles: `database_gateway_roles.sql` creates `goliath_portal`, `goliath_gateway`, and `goliath_inv`, grants execute on `portal.sp_*` to the portal role and on `inv.sp_stock_receive`, `inv.sp_stock_adjust`, and `inv.sp_stock_issue_stub` to the inventory role, and revokes semantic compiler internals from direct callers.

After apply, seed the core semantic catalog once per environment:

```bash
python3 workflow_engine/sql_pg/seed_semantic_catalog.py
```

Row types in `portal_semantic_row_types.sql` are generated by `goliath-semantic-export` from `goliath_app/semantic/catalog.py`; CI checks them against `schemas/semantic/catalog.json`.

## Exograph and MCP (optional)

The `exo/` project is a read-only GraphQL/MCP façade over the same `portal` registry and `portal.sp_run_semantic_request` entry point as `goliath_app.portal.PortalClient`. It is optional for deployments that only call stored procedures from application code.

| Step | Command / setting |
|------|------------------|
| Pin CLI | `third_party/exograph.lock` (Linux x86_64 official release) |
| Offline fetch | `python3 scripts/fetch_third_party.py` (checksum failure aborts the build) |
| Release tree | `scripts/assemble_release.sh --output <dir>` copies vendor Exograph into the bundle |
| Build IR | `(cd exo && <bundle>/third_party/vendor/exograph/0.29.1/linux-x86_64/exo build)` |
| Run server | `exo-server` with `EXO_POSTGRES_URL` for `goliath_portal`, `sslmode=verify-full`, **without** `EXO_POSTGRES_READ_WRITE` |
| MCP | Profile `semantic_read` in `exo/exo.toml` → `execute_query_semantic_read` |

Deploy profile **`goliath-exo`** (not `goliath-test`, which is the extension-app worker stack) is documented in [deployment](deployment.md). JWTs must carry `session_token` for `runSemanticRequest`; RBAC enforcement remains inside PostgreSQL.

Files on disk that the array does not apply:

- `wf_test_bed_schema.sql`, `wf_test_bed_worker.sql`, `wf_test_bed_run.sql` (see `deploy_test_bed.sh` and [workflow-engine.md](workflow-engine.md))
- `migrations/20260822_drop_e_portal.sql`
- `migrations/20260824_data_type_schema_json.sql`
- `migrations/20261105_meta_model_phase_a.sql`
- `workflow_engine/sql_pg/migrations/` — operator index in `workflow_engine/sql_pg/migrations/README.md`; NavTree bridge runbook [deploy-nav-tree-migration.md](deploy-nav-tree-migration.md)

## PL/pgSQL name clashes

`RETURNS TABLE` columns are variables. An unqualified column of the same name fails at call time with SQLSTATE 42702. Functions in this tree put `#variable_conflict use_column` as the first line of the body when that clash would happen. `workflow_engine/tests/test_pg_plpgsql_variable_conflict.py` fails the build if a new function reintroduces it.
