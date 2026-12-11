/*
  W19 — Tested backup & restore drill metadata (platform/RestoreDrill).

  Models platform/RestoreDrill and portal.sp_session_restore_drill_record to record
  quarterly/CI backup restore timings against RTO/RPO objectives and ledger/anchor
  verification outcomes.

  Idempotent: safe to re-run with apply_schema.sh. UTC timestamps only.
*/

BEGIN;

DO $restore_drill_meta$
DECLARE
  v_text bigint;
  v_int bigint;
  v_bool bigint;
  v_ts bigint;
  v_entity int;
  v_class int;
BEGIN
  SELECT id INTO v_text FROM wf.data_type WHERE name = 'platform/security/Text' AND version = '1.0';
  SELECT id INTO v_int FROM wf.data_type WHERE name = 'platform/security/Integer' AND version = '1.0';
  SELECT id INTO v_bool FROM wf.data_type WHERE name = 'platform/security/Boolean' AND version = '1.0';
  SELECT id INTO v_ts FROM wf.data_type WHERE name = 'platform/security/Timestamp' AND version = '1.0';
  SELECT c."ID" INTO v_entity FROM "Meta"."Classes" c WHERE c."Name" = 'platform/Entity' LIMIT 1;
  IF v_entity IS NULL OR v_text IS NULL OR v_int IS NULL OR v_bool IS NULL OR v_ts IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO "Meta"."Classes" ("Name", "ParentID")
  SELECT 'platform/RestoreDrill', v_entity
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Classes" c WHERE c."Name" = 'platform/RestoreDrill');

  PERFORM "Meta".sp_backfill_all_class_hierarchies();

  SELECT c."ID" INTO v_class FROM "Meta"."Classes" c WHERE c."Name" = 'platform/RestoreDrill';
  IF v_class IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_class, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('Label', v_text, true, 'Display label'),
      ('PerformedAtUtc', v_ts, true, 'UTC timestamp when restore drill completed'),
      ('BackupTakenAtUtc', v_ts, true, 'UTC timestamp of backup snapshot restored'),
      ('MeasuredRtoSeconds', v_int, true, 'Measured recovery time objective duration (seconds)'),
      ('MeasuredRpoSeconds', v_int, true, 'Measured recovery point objective data age (seconds)'),
      ('TargetRtoSeconds', v_int, false, 'Target RTO (seconds)'),
      ('TargetRpoSeconds', v_int, false, 'Target RPO (seconds)'),
      ('Result', v_text, true, 'PASSED or FAILED'),
      ('ShredKeysReplayed', v_int, false, 'Shredded data keys re-destroyed via sp_replay_shred_ledger'),
      ('LedgerVerifyOk', v_bool, true, 'Whether fn_ledger_verify_all() returned zero problems'),
      ('AnchorCompareOk', v_bool, true, 'Whether ledger checkpoint matched external anchor'),
      ('SecurityMetaVerifyOk', v_bool, true, 'Whether portal.sp_security_meta_verify_production() passed'),
      ('Findings', v_text, false, 'Post-drill summary and corrective actions')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class AND x."Name" = f.name);

    INSERT INTO "Meta"."Methods" ("ClassID", "Name", "Description", "ImplKind", "ImplRef", "IsAbstract", "RequiresStepUp", "StepUpMaxAgeSeconds")
    SELECT v_class, 'Record', 'Record restore drill metrics and verification results', 'sql', 'portal.sp_session_restore_drill_record', false, false, NULL::int
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Methods" x WHERE x."ClassID" = v_class AND x."Name" = 'Record');
  END IF;
END
$restore_drill_meta$;

SELECT portal.sp_platform_god_architect_class_acl_sync();

CREATE OR REPLACE FUNCTION portal.sp_session_restore_drill_record(
  p_session_token text,
  p_label text,
  p_backup_taken_at_utc timestamptz,
  p_measured_rto_seconds integer,
  p_measured_rpo_seconds integer,
  p_result text,
  p_ledger_verify_ok boolean,
  p_anchor_compare_ok boolean,
  p_security_meta_verify_ok boolean,
  p_shred_keys_replayed integer DEFAULT 0,
  p_target_rto_seconds integer DEFAULT NULL,
  p_target_rpo_seconds integer DEFAULT NULL,
  p_findings text DEFAULT NULL
)
RETURNS TABLE (
  drill_obj_id integer,
  performed_at_utc timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
SET "TimeZone" = 'UTC'
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_cls int;
  v_res text := upper(btrim(COALESCE(p_result, '')));
  v_now timestamptz := now();
  v_obj_id int;
  v_doc jsonb;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;

  IF v_res NOT IN ('PASSED', 'FAILED') THEN
    PERFORM portal.fn_semantic_raise('GS400', 'result must be PASSED or FAILED');
  END IF;
  IF NULLIF(btrim(COALESCE(p_label, '')), '') IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', 'label is required');
  END IF;

  SELECT c."ID" INTO v_cls FROM "Meta"."Classes" c WHERE c."Name" = 'platform/RestoreDrill' LIMIT 1;
  IF v_cls IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'platform/RestoreDrill class missing');
  END IF;

  PERFORM set_config('goliath.actor_user_id', v_ctx.user_id::text, true);
  PERFORM set_config('goliath.actor_session_id', v_ctx.session_id::text, true);

  v_doc := jsonb_strip_nulls(jsonb_build_object(
    'Label', btrim(p_label),
    'PerformedAtUtc', to_char(v_now, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'BackupTakenAtUtc', to_char(COALESCE(p_backup_taken_at_utc, v_now), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'MeasuredRtoSeconds', GREATEST(0, COALESCE(p_measured_rto_seconds, 0)),
    'MeasuredRpoSeconds', GREATEST(0, COALESCE(p_measured_rpo_seconds, 0)),
    'TargetRtoSeconds', p_target_rto_seconds,
    'TargetRpoSeconds', p_target_rpo_seconds,
    'Result', v_res,
    'ShredKeysReplayed', GREATEST(0, COALESCE(p_shred_keys_replayed, 0)),
    'LedgerVerifyOk', COALESCE(p_ledger_verify_ok, false),
    'AnchorCompareOk', COALESCE(p_anchor_compare_ok, false),
    'SecurityMetaVerifyOk', COALESCE(p_security_meta_verify_ok, false),
    'Findings', NULLIF(btrim(COALESCE(p_findings, '')), '')
  ));

  v_obj_id := "Meta".sp_obj_insert(v_cls, v_doc);
  INSERT INTO portal."ScopedMetaObjects" ("ObjID", "ScopeID")
  VALUES (v_obj_id, v_ctx.active_scope_id);

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'restore_drill.record',
    jsonb_build_object('drill_obj_id', v_obj_id, 'result', v_res, 'rto_s', p_measured_rto_seconds)
  );

  RETURN QUERY SELECT v_obj_id, v_now;
END;
$$;

COMMIT;
