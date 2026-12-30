# PostgreSQL engine (`sql_pg/`)

**PostgreSQL 19** is the primary target (PostgreSQL 18 supported fallback). PostgreSQL 15+ scripts for the workflow engine (17+ recommended for SQL/JSON). `00_schema.sql` uses `pg_catalog.sha256` and does not require `pgcrypto`.

Apply order, defaults, and which files are re-runnable are documented in [`docs/schema-apply.md`](../../docs/schema-apply.md). The ordered list is the `SCRIPTS` array in [`apply_schema.sh`](apply_schema.sh). Run that script to apply every file. It is safe to run again on a database that already has the objects. One invocation always applies the whole list. There is no skip-if-applied marker.

After DDL, **seeds and bootstrap** are a separate step — see [`docs/database-population.md`](../../docs/database-population.md). Neutral **example** SQL for descendant registration (not applied automatically) lives under [`examples/`](examples/README.md).

```bash
export PGHOST=localhost
export PGPORT=5432
export PGDATABASE=goliath
export PGUSER=postgres
export PGPASSWORD=...
export PGSSLROOTCERT=/path/to/ca.pem   # PGSSLMODE defaults to verify-full

./workflow_engine/sql_pg/apply_schema.sh
```

The Python gateway is a separate process. Connection settings are read from libpq-style variables (`PGHOST`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`, `PGSSLMODE`) or the `POSTGRES_*` aliases documented in [`docs/platform.md`](../../docs/platform.md).

```bash
export PGHOST=localhost
export PGDATABASE=goliath
export PGUSER=postgres
export PGPASSWORD=...
goliath-gateway --host 0.0.0.0 --port 8080
```

`goliath-gateway` is the supported console entry point (legacy alias retained in packaging for one release cycle).

After SQL, actions are rows in `wf.workflow_action` and types are rows in `wf.data_type`. See [`docs/actions.md`](../../docs/actions.md). This tree does not include a catalog seed script.

## Not applied by `apply_schema.sh`

| Path | Role |
|------|------|
| `wf_test_bed_schema.sql`, `wf_test_bed_worker.sql`, `wf_test_bed_run.sql` | Test-bed tables and `wf.sp_test_bed_run_workflow` |
| `deploy_test_bed.sh` | Applies the test-bed scripts plus `wf_two_group_test_seed.sql` and `wf_mc_two_group_test_seed.sql`, which are not in this repository, so the script stops at the first missing file |
| [`migrations/`](migrations/README.md) | Optional operator migrations (NavTree Meta backfill; true read-only preflight/verify `.sql` indexed there). Not in `SCRIPTS` |

## Contract check

```bash
python workflow_engine/contract/validate_contract.py
```

`apply_schema.sh` runs that check at the end when `python3` is available.

## Notes

- Result-returning worker APIs are functions that return `TABLE`. PostgreSQL procedures cannot `RETURN QUERY`.
- In PL/pgSQL, `RETURNS TABLE` columns are variables. `#variable_conflict use_column` on the first line of the body avoids SQLSTATE 42702 when a column has the same name. [`tests/test_pg_plpgsql_variable_conflict.py`](../tests/test_pg_plpgsql_variable_conflict.py) checks this.
- Object names match [`../contract/db_objects.yaml`](../contract/db_objects.yaml).
