# Backup and Restore Runbook (W19)

This runbook defines how to rebuild a clean GoliathApp PostgreSQL database, restore tenant data without losing ledger tamper-evidence or crypto-shredding guarantees, verify checkpoints against external anchors, and record a `platform/RestoreDrill` audit record.

## 1. Backup Architecture and Objectives

- **Primary backup:** Hosting provider point-in-time recovery (PITR) with verified TLS transport (`PGSSLMODE=verify-full`).
- **Secondary backup:** Scheduled logical dump encrypted with a non-production/separate recovery key and stored in immutable retention-locked object storage.
- **Recovery objectives:** Parameterized per environment and recorded on each `platform/RestoreDrill` instance (`TargetRtoSeconds`, `TargetRpoSeconds`).

## 2. Official Rebuild and Restore Sequence

Database population uses only the repository's official scripts; hand-written SQL migrations are never part of the restore path.

```bash
export PGHOST=...
export PGPORT=5432
export PGDATABASE=...
export PGUSER=...
export PGPASSWORD=...
export PGSSLMODE=verify-full
export PGSSLROOTCERT=/etc/ssl/certs/ca-certificates.crt

# 1-4. Platform schema, semantic catalog, action catalog, navigation tree
bash workflow_engine/sql_pg/apply_schema.sh
python3 workflow_engine/sql_pg/seed_semantic_catalog.py
python3 workflow_engine/sql_pg/seed_action_catalog.py --use-db
psql -v ON_ERROR_STOP=1 -f workflow_engine/sql_pg/seed_platform_nav_tree.sql
```

5. **Child application scripts (if deploying an extending application):** run the child application's documented apply and seed scripts in order after step 4.
6. **Restore tenant/operator data:** restore data from PITR or decrypted logical dump; verify organization/RBAC grants or bootstrap via `portal.sp_organization_*`.
7. **Pre-opening integrity & shred replay (mandatory before serving traffic; run steps below as the PostgreSQL schema owner):**
   - `SELECT portal.sp_replay_shred_ledger();` — re-destroys any `portal.data_key` rows present in `portal.shred_ledger` so data restored from backups predating an erasure stays permanently unreadable.
   - `SELECT * FROM portal.fn_ledger_verify_all();` — must return zero rows.
   - Compare `portal.fn_ledger_checkpoint()` against the latest external anchor by running `SELECT * FROM portal.sp_session_ledger_anchor_compare(session_token, anchor_id);` **as the PostgreSQL schema owner** — `portal.sp_session_ledger_anchor_*` is revoked from `goliath_portal` and `PUBLIC` in `database_gateway_roles.sql` and cannot be invoked from the web portal; every ledger must return `MATCH`.
   - `SELECT portal.sp_security_meta_verify_production();` — confirms security Meta classes and ACL sync are intact.

## 3. Recording Quarterly Drills

Security admins record measured timings and verification results (`PASSED` / `FAILED`) into `platform/RestoreDrill` via `portal.sp_session_restore_drill_record` (`platform/RestoreDrill.Record`). CI exercises the rebuild and verification path automatically in `.github/workflows/restore-drill.yml` (`scripts/ci/restore_drill_verify.py`).

## 4. Worker Session Key Rotation

Workers authenticate using short-lived session tokens minted from `POST /v1/workers/session` alongside enrolled `X-Goliath-Worker-Token` identity digests (`wf.worker_token`). Enrollment tokens are single-use and expire after 24 hours by default. To rotate a worker identity credential:

1. Revoke the prior enrollment via `portal.sp_revoke_worker_enrollment`.
2. Insert a fresh `PENDING` enrollment via `portal.sp_upsert_worker_enrollment`.
3. Restart or re-enroll the worker host so the newly generated digest replaces the prior row in `wf.worker_token`.
