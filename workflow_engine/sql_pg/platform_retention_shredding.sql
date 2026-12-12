/*
  W14 — Object retention purge and per-subject crypto-shredding alongside append-only ledgers.

  Extends platform/RetentionPolicy with AppliesToClass, Basis, PurgeExpiredObjects,
  and ShredSubject; creates append-only registered ledger portal.shred_ledger (zero
  personal data); preserves all ledger hash chains; provides sp_replay_shred_ledger()
  for post-restore key re-destruction.

  Idempotent: safe to re-run with apply_schema.sh. UTC timestamps only.
*/

BEGIN;

DO $retention_ext_meta$
DECLARE
  v_text bigint;
  v_class int;
BEGIN
  SELECT id INTO v_text FROM wf.data_type WHERE name = 'platform/security/Text' AND version = '1.0';
  SELECT c."ID" INTO v_class FROM "Meta"."Classes" c WHERE c."Name" = 'platform/RetentionPolicy' LIMIT 1;
  IF v_class IS NULL OR v_text IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
  SELECT v_class, f.name, v_text, false, f.descr
  FROM (VALUES
    ('AppliesToClass', 'Meta class name governed by this retention policy (for meta.object policies)'),
    ('Basis', 'age_since_creation, age_since_last_change, or end_of_relationship')
  ) AS f(name, descr)
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class AND x."Name" = f.name);

  INSERT INTO "Meta"."Methods" ("ClassID", "Name", "Description", "ImplKind", "ImplRef", "IsAbstract", "RequiresStepUp", "StepUpMaxAgeSeconds")
  SELECT v_class, m.name, m.descr, 'sql', m.impl_ref, false, true, 300
  FROM (VALUES
    ('PurgeExpiredObjects', 'Purge Meta objects past retention while respecting LegalHold and signatures', 'portal.sp_session_purge_expired_objects'),
    ('ShredSubject', 'Destroy per-subject data keys and record shred ledger entry (history remains intact)', 'portal.sp_session_shred_subject')
  ) AS m(name, descr, impl_ref)
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Methods" x WHERE x."ClassID" = v_class AND x."Name" = m.name);

  UPDATE "Meta"."Methods"
  SET "RequiresStepUp" = true,
      "StepUpMaxAgeSeconds" = COALESCE("StepUpMaxAgeSeconds", 300)
  WHERE "ClassID" = v_class
    AND "Name" IN ('PurgeExpiredObjects', 'ShredSubject')
    AND NOT "RequiresStepUp";
END
$retention_ext_meta$;

SELECT portal.sp_platform_god_architect_class_acl_sync();

CREATE TABLE IF NOT EXISTS portal.shred_ledger (
  shred_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  data_key_id text NOT NULL,
  subject_ref_hash text NOT NULL,
  policy_obj_id integer NULL,
  actor_user_id integer NOT NULL,
  session_id integer NULL,
  reason text NOT NULL,
  shredded_at_utc timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "IX_portal_shred_ledger_key"
  ON portal.shred_ledger (data_key_id);
CREATE INDEX IF NOT EXISTS "IX_portal_shred_ledger_time"
  ON portal.shred_ledger (shredded_at_utc DESC);

DO $reg_shred_ledger$
BEGIN
  PERFORM portal.sp_ledger_register(
    'portal.shred_ledger',
    'portal.shred_ledger'::regclass,
    'shred_id',
    'Crypto-shredding destruction ledger (key id, subject hash, policy, actor, UTC time)'
  );
END
$reg_shred_ledger$;

REVOKE ALL ON portal.shred_ledger FROM PUBLIC;

CREATE OR REPLACE FUNCTION portal.sp_session_purge_expired_objects(
  p_session_token text,
  p_policy_obj_id integer,
  p_obj_ids integer[],
  p_reason text DEFAULT NULL
)
RETURNS TABLE (
  obj_id integer,
  purged boolean,
  reason text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", cfg, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_policy_doc jsonb;
  v_ret_days int;
  v_legal_hold boolean := false;
  v_applies_class text;
  v_id int;
  v_cls_name text;
  v_created timestamptz;
  v_last timestamptz;
  v_ref timestamptz;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;
  PERFORM portal.fn_session_assert_step_up(v_ctx.session_id, 300, true);

  IF p_policy_obj_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', 'policy_obj_id is required');
  END IF;

  SELECT "Meta".fn_merged_obj_document(o."ID")
  INTO v_policy_doc
  FROM "Meta"."Objs" o
  JOIN "Meta"."Classes" c ON c."ID" = o."ClassID"
  WHERE o."ID" = p_policy_obj_id AND c."Name" = 'platform/RetentionPolicy';

  IF v_policy_doc IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'retention policy not found');
  END IF;

  v_ret_days := (v_policy_doc ->> 'RetentionDays')::integer;
  v_legal_hold := COALESCE((v_policy_doc ->> 'LegalHold')::boolean, false);
  v_applies_class := NULLIF(btrim(COALESCE(v_policy_doc ->> 'AppliesToClass', '')), '');

  PERFORM set_config('goliath.actor_user_id', v_ctx.user_id::text, true);
  PERFORM set_config('goliath.actor_session_id', v_ctx.session_id::text, true);

  FOREACH v_id IN ARRAY COALESCE(p_obj_ids, ARRAY[]::integer[]) LOOP
    SELECT c."Name", sm."CreatedAtUtc"
    INTO v_cls_name, v_created
    FROM portal."ScopedMetaObjects" sm
    JOIN "Meta"."Objs" o ON o."ID" = sm."ObjID"
    JOIN "Meta"."Classes" c ON c."ID" = o."ClassID"
    WHERE sm."ObjID" = v_id AND sm."ScopeID" = v_ctx.active_scope_id;

    IF v_cls_name IS NULL THEN
      obj_id := v_id; purged := false; reason := 'object not found in active scope';
      RETURN NEXT; CONTINUE;
    END IF;

    IF v_applies_class IS NOT NULL AND v_cls_name <> v_applies_class THEN
      obj_id := v_id; purged := false; reason := format('policy applies to %s, not %s', v_applies_class, v_cls_name);
      RETURN NEXT; CONTINUE;
    END IF;

    IF v_legal_hold THEN
      obj_id := v_id; purged := false; reason := 'legal hold';
      RETURN NEXT; CONTINUE;
    END IF;

    IF portal.fn_signature_exists_for_target('meta.object', v_id::text) THEN
      obj_id := v_id; purged := false; reason := 'electronically signed';
      RETURN NEXT; CONTINUE;
    END IF;

    IF v_cls_name = 'platform/SecurityIncident' THEN
      obj_id := v_id; purged := false; reason := 'security incident records cannot be purged';
      RETURN NEXT; CONTINUE;
    END IF;

    IF v_ret_days IS NULL OR v_ret_days < 0 THEN
      obj_id := v_id; purged := false; reason := 'retention policy missing valid RetentionDays';
      RETURN NEXT; CONTINUE;
    END IF;

    SELECT max(h."ChangedAtUtc") INTO v_last FROM "Meta"."ObjValuesHistory" h WHERE h."ObjID" = v_id;
    v_ref := CASE COALESCE(v_policy_doc ->> 'Basis', 'age_since_last_change')
      WHEN 'age_since_creation' THEN v_created
      ELSE COALESCE(v_last, v_created)
    END;

    IF v_ret_days > 0 AND v_ref IS NOT NULL AND v_ref > now() - make_interval(days => v_ret_days) THEN
      obj_id := v_id; purged := false; reason := format('retention period of %s days has not passed', v_ret_days);
      RETURN NEXT; CONTINUE;
    END IF;

    DELETE FROM portal."ScopedMetaObjects" WHERE "ObjID" = v_id;
    DELETE FROM "Meta"."Objs" WHERE "ID" = v_id;

    PERFORM portal.fn_session_security_admin_audit(
      v_ctx.session_id,
      v_ctx.user_id,
      v_ctx.active_scope_id,
      'retention.purge_object',
      jsonb_build_object('obj_id', v_id, 'policy_obj_id', p_policy_obj_id, 'reason', p_reason)
    );

    obj_id := v_id; purged := true; reason := COALESCE(NULLIF(btrim(p_reason), ''), 'retention purge');
    RETURN NEXT;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_shred_subject(
  p_session_token text,
  p_subject_ref text,
  p_policy_obj_id integer DEFAULT NULL,
  p_reason text DEFAULT 'subject erasure'
)
RETURNS TABLE (
  data_key_id text,
  shred_id bigint,
  shredded_at_utc timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", cfg, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_sub text := NULLIF(btrim(COALESCE(p_subject_ref, '')), '');
  v_legal_hold boolean := false;
  v_now timestamptz := now();
  v_sub_hash text;
  v_dk record;
  v_shred_id bigint;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;
  PERFORM portal.fn_session_assert_step_up(v_ctx.session_id, 300, true);

  IF v_sub IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', 'subject_ref is required');
  END IF;

  IF p_policy_obj_id IS NOT NULL THEN
    SELECT COALESCE(("Meta".fn_merged_obj_document(o."ID") ->> 'LegalHold')::boolean, false)
    INTO v_legal_hold
    FROM "Meta"."Objs" o
    JOIN "Meta"."Classes" c ON c."ID" = o."ClassID"
    WHERE o."ID" = p_policy_obj_id AND c."Name" = 'platform/RetentionPolicy';

    IF v_legal_hold THEN
      PERFORM portal.fn_semantic_raise('GS409', 'cannot shred subject under LegalHold retention policy');
    END IF;
  END IF;

  v_sub_hash := encode(sha256(convert_to(v_sub, 'UTF8')), 'hex');

  FOR v_dk IN
    SELECT dk.data_key_id
    FROM portal.data_key dk
    WHERE (dk.scope_id IS NULL OR dk.scope_id = v_ctx.active_scope_id)
      AND dk.subject_ref = v_sub
      AND dk.status <> 'DESTROYED'
    ORDER BY dk.data_key_id
  LOOP
    UPDATE portal.data_key
    SET wrapped_key_b64 = NULL,
        status = 'DESTROYED',
        destroyed_at_utc = v_now
    WHERE portal.data_key.data_key_id = v_dk.data_key_id;

    DELETE FROM portal.restricted_blind_index WHERE portal.restricted_blind_index.data_key_id = v_dk.data_key_id;

    INSERT INTO portal.shred_ledger (
      data_key_id, subject_ref_hash, policy_obj_id, actor_user_id, session_id, reason, shredded_at_utc
    ) VALUES (
      v_dk.data_key_id, v_sub_hash, p_policy_obj_id, v_ctx.user_id, v_ctx.session_id,
      COALESCE(NULLIF(btrim(p_reason), ''), 'subject erasure'), v_now
    )
    RETURNING portal.shred_ledger.shred_id INTO v_shred_id;

    PERFORM portal.fn_session_security_admin_audit(
      v_ctx.session_id,
      v_ctx.user_id,
      v_ctx.active_scope_id,
      'retention.shred_subject',
      jsonb_build_object(
        'data_key_id', v_dk.data_key_id,
        'subject_ref_hash', v_sub_hash,
        'shred_id', v_shred_id,
        'policy_obj_id', p_policy_obj_id
      )
    );

    data_key_id := v_dk.data_key_id;
    shred_id := v_shred_id;
    shredded_at_utc := v_now;
    RETURN NEXT;
  END LOOP;
END;
$$;

-- Replay portal.shred_ledger after restoring an older database backup (W14 / W19).
CREATE OR REPLACE FUNCTION portal.sp_replay_shred_ledger()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, pg_temp
AS $$
DECLARE
  v_n integer := 0;
BEGIN
  UPDATE portal.data_key dk
  SET wrapped_key_b64 = NULL,
      status = 'DESTROYED',
      destroyed_at_utc = COALESCE(dk.destroyed_at_utc, sl.shredded_at_utc)
  FROM portal.shred_ledger sl
  WHERE dk.data_key_id = sl.data_key_id
    AND (dk.status <> 'DESTROYED' OR dk.wrapped_key_b64 IS NOT NULL);
  GET DIAGNOSTICS v_n = ROW_COUNT;

  DELETE FROM portal.restricted_blind_index bi
  USING portal.shred_ledger sl
  WHERE bi.data_key_id = sl.data_key_id;

  RETURN v_n;
END;
$$;

COMMIT;
