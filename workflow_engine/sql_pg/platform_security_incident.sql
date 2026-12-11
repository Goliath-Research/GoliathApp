/*
  W10 — Security incident and breach log (platform/SecurityIncident).

  Models platform/SecurityIncident in Meta with immutable non-deletable instances,
  computed NotificationDeadlineUtc, attributed workflow transitions (Open, Triage,
  AttachAccessEvidence from portal.access_audit and portal.storage_access_audit,
  RecordNotification, Close), and overdue notification queries.

  Idempotent: safe to re-run with apply_schema.sh. UTC timestamps only.
*/

BEGIN;

INSERT INTO cfg.portal_auth_defaults (key, value_json)
VALUES ('portal_breach_notification_days', '60'::jsonb)
ON CONFLICT (key) DO NOTHING;

DO $incident_meta$
DECLARE
  v_text bigint;
  v_int bigint;
  v_bool bigint;
  v_ts bigint;
  v_list bigint;
  v_entity int;
  v_class int;
BEGIN
  SELECT id INTO v_text FROM wf.data_type WHERE name = 'platform/security/Text' AND version = '1.0';
  SELECT id INTO v_int FROM wf.data_type WHERE name = 'platform/security/Integer' AND version = '1.0';
  SELECT id INTO v_bool FROM wf.data_type WHERE name = 'platform/security/Boolean' AND version = '1.0';
  SELECT id INTO v_ts FROM wf.data_type WHERE name = 'platform/security/Timestamp' AND version = '1.0';
  SELECT id INTO v_list FROM wf.data_type WHERE name = 'platform/security/TextList' AND version = '1.0';
  SELECT c."ID" INTO v_entity FROM "Meta"."Classes" c WHERE c."Name" = 'platform/Entity' LIMIT 1;

  IF v_entity IS NULL OR v_text IS NULL OR v_int IS NULL OR v_bool IS NULL OR v_ts IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO "Meta"."Classes" ("Name", "ParentID")
  SELECT 'platform/SecurityIncident', v_entity
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Classes" c WHERE c."Name" = 'platform/SecurityIncident');

  PERFORM "Meta".sp_backfill_all_class_hierarchies();

  SELECT c."ID" INTO v_class FROM "Meta"."Classes" c WHERE c."Name" = 'platform/SecurityIncident';
  IF v_class IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_class, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('Label', v_text, true, 'Incident title / label'),
      ('DiscoveredAtUtc', v_ts, true, 'When the incident was discovered (UTC)'),
      ('ReportedBy', v_int, true, 'Reporting user id'),
      ('Category', v_text, true, 'unauthorized_access, data_exposure, credential_compromise, availability, or policy_violation'),
      ('Severity', v_text, true, 'low, medium, high, or critical'),
      ('AffectedClasses', v_list, false, 'Meta class names involved'),
      ('AffectedObjectCount', v_int, false, 'Estimated affected record count'),
      ('RiskAssessment', v_text, false, 'Four-factor breach risk assessment'),
      ('IsReportableBreach', v_bool, true, 'Whether breach notification is required'),
      ('NotificationDeadlineUtc', v_ts, true, 'Statutory breach notification deadline (UTC)'),
      ('Status', v_text, true, 'OPEN, TRIAGED, NOTIFIED, or CLOSED'),
      ('AttachedAccessAuditIds', v_list, false, 'Attached portal.access_audit ledger ids'),
      ('AttachedStorageAuditIds', v_list, false, 'Attached portal.storage_access_audit ledger ids'),
      ('NotificationRecordedAtUtc', v_ts, false, 'When breach notification was sent (UTC)'),
      ('NotificationSummary', v_text, false, 'Summary of sent notifications'),
      ('ClosureNotes', v_text, false, 'Post-incident remediation notes')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class AND x."Name" = f.name);

    INSERT INTO "Meta"."Methods" ("ClassID", "Name", "Description", "ImplKind", "ImplRef", "IsAbstract", "RequiresStepUp", "StepUpMaxAgeSeconds")
    SELECT v_class, m.name, m.descr, 'sql', m.impl_ref, false, false, NULL::int
    FROM (VALUES
      ('Open', 'Open a security incident', 'portal.sp_session_incident_open'),
      ('Triage', 'Triage risk assessment and reportability', 'portal.sp_session_incident_triage'),
      ('AttachAccessEvidence', 'Attach matching read and storage audit ledger entries', 'portal.sp_session_incident_attach_evidence'),
      ('RecordNotification', 'Record external/regulator breach notification', 'portal.sp_session_incident_record_notification'),
      ('Close', 'Close security incident with remediation notes', 'portal.sp_session_incident_close')
    ) AS m(name, descr, impl_ref)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Methods" x WHERE x."ClassID" = v_class AND x."Name" = m.name);
  END IF;
END
$incident_meta$;

SELECT portal.sp_platform_god_architect_class_acl_sync();

CREATE OR REPLACE FUNCTION portal.fn_security_incident_class_id()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = "Meta", pg_temp
AS $$
  SELECT c."ID" FROM "Meta"."Classes" c WHERE c."Name" = 'platform/SecurityIncident' LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION portal.fn_security_incident_no_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", pg_temp
AS $$
DECLARE
  v_cls int := portal.fn_security_incident_class_id();
BEGIN
  IF v_cls IS NULL THEN
    RETURN OLD;
  END IF;
  IF TG_TABLE_NAME = 'Objs' AND OLD."ClassID" = v_cls THEN
    RAISE EXCEPTION 'security incident % cannot be deleted', OLD."ID" USING ERRCODE = 'GS409';
  END IF;
  IF TG_TABLE_NAME = 'ObjValues' AND OLD."ClassID" = v_cls THEN
    RAISE EXCEPTION 'security incident % values cannot be deleted', OLD."ObjID" USING ERRCODE = 'GS409';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_security_incident_no_delete_objs ON "Meta"."Objs";
CREATE TRIGGER trg_security_incident_no_delete_objs
  BEFORE DELETE ON "Meta"."Objs"
  FOR EACH ROW EXECUTE FUNCTION portal.fn_security_incident_no_delete();

DROP TRIGGER IF EXISTS trg_security_incident_no_delete_values ON "Meta"."ObjValues";
CREATE TRIGGER trg_security_incident_no_delete_values
  BEFORE DELETE ON "Meta"."ObjValues"
  FOR EACH ROW EXECUTE FUNCTION portal.fn_security_incident_no_delete();

CREATE OR REPLACE FUNCTION portal.sp_session_incident_open(
  p_session_token text,
  p_label text,
  p_category text,
  p_severity text,
  p_discovered_at_utc timestamptz DEFAULT now(),
  p_affected_classes text[] DEFAULT '{}',
  p_affected_object_count integer DEFAULT 0,
  p_risk_assessment text DEFAULT NULL,
  p_is_reportable_breach boolean DEFAULT false
)
RETURNS TABLE (
  incident_obj_id integer,
  notification_deadline_utc timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", cfg, pg_temp
SET "TimeZone" = 'UTC'
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_class_id int := portal.fn_security_incident_class_id();
  v_cat text := lower(btrim(COALESCE(p_category, '')));
  v_sev text := lower(btrim(COALESCE(p_severity, '')));
  v_discovered timestamptz := COALESCE(p_discovered_at_utc, now());
  v_days int := cfg.fn_portal_auth_int('portal_breach_notification_days', 60);
  v_deadline timestamptz;
  v_obj_id int;
  v_doc jsonb;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;

  IF v_class_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'platform/SecurityIncident class missing');
  END IF;
  IF NULLIF(btrim(COALESCE(p_label, '')), '') IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', 'incident label is required');
  END IF;
  IF v_cat NOT IN ('unauthorized_access', 'data_exposure', 'credential_compromise', 'availability', 'policy_violation') THEN
    PERFORM portal.fn_semantic_raise('GS400', 'invalid incident category');
  END IF;
  IF v_sev NOT IN ('low', 'medium', 'high', 'critical') THEN
    PERFORM portal.fn_semantic_raise('GS400', 'invalid incident severity');
  END IF;

  v_deadline := v_discovered + make_interval(days => v_days);
  PERFORM set_config('goliath.actor_user_id', v_ctx.user_id::text, true);
  PERFORM set_config('goliath.actor_session_id', v_ctx.session_id::text, true);

  v_doc := jsonb_strip_nulls(jsonb_build_object(
    'Label', btrim(p_label),
    'DiscoveredAtUtc', to_char(v_discovered, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'ReportedBy', v_ctx.user_id,
    'Category', v_cat,
    'Severity', v_sev,
    'AffectedClasses', to_jsonb(COALESCE(p_affected_classes, '{}'::text[])),
    'AffectedObjectCount', GREATEST(0, COALESCE(p_affected_object_count, 0)),
    'RiskAssessment', NULLIF(btrim(COALESCE(p_risk_assessment, '')), ''),
    'IsReportableBreach', COALESCE(p_is_reportable_breach, false),
    'NotificationDeadlineUtc', to_char(v_deadline, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'Status', 'OPEN'
  ));

  v_obj_id := "Meta".sp_obj_insert(v_class_id, v_doc);
  INSERT INTO portal."ScopedMetaObjects" ("ObjID", "ScopeID")
  VALUES (v_obj_id, v_ctx.active_scope_id);

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'security_incident.open',
    jsonb_build_object('incident_obj_id', v_obj_id, 'category', v_cat, 'severity', v_sev)
  );

  RETURN QUERY SELECT v_obj_id, v_deadline;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_incident_triage(
  p_session_token text,
  p_incident_obj_id integer,
  p_severity text,
  p_risk_assessment text,
  p_is_reportable_breach boolean,
  p_affected_object_count integer DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_doc jsonb;
  v_sev text := lower(btrim(COALESCE(p_severity, '')));
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;

  IF v_sev NOT IN ('low', 'medium', 'high', 'critical') THEN
    PERFORM portal.fn_semantic_raise('GS400', 'invalid incident severity');
  END IF;

  PERFORM portal.fn_session_meta_assert_obj_in_active_scope(p_incident_obj_id, v_ctx.active_scope_id);
  IF NOT EXISTS (
    SELECT 1 FROM "Meta"."Objs" o WHERE o."ID" = p_incident_obj_id AND o."ClassID" = portal.fn_security_incident_class_id()
  ) THEN
    PERFORM portal.fn_semantic_raise('GS404', 'security incident not found');
  END IF;

  PERFORM set_config('goliath.actor_user_id', v_ctx.user_id::text, true);
  PERFORM set_config('goliath.actor_session_id', v_ctx.session_id::text, true);

  v_doc := "Meta".fn_merged_obj_document(p_incident_obj_id) || jsonb_strip_nulls(jsonb_build_object(
    'Severity', v_sev,
    'RiskAssessment', NULLIF(btrim(COALESCE(p_risk_assessment, '')), ''),
    'IsReportableBreach', COALESCE(p_is_reportable_breach, false),
    'AffectedObjectCount', p_affected_object_count,
    'Status', 'TRIAGED'
  ));
  PERFORM "Meta".sp_obj_update(p_incident_obj_id, v_doc);

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'security_incident.triage',
    jsonb_build_object('incident_obj_id', p_incident_obj_id, 'severity', v_sev, 'reportable', COALESCE(p_is_reportable_breach, false))
  );
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_incident_attach_evidence(
  p_session_token text,
  p_incident_obj_id integer,
  p_from_utc timestamptz,
  p_to_utc timestamptz,
  p_obj_id integer DEFAULT NULL,
  p_class_name text DEFAULT NULL,
  p_storage_endpoint_name text DEFAULT NULL
)
RETURNS TABLE (
  attached_access_count integer,
  attached_storage_count integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_access_ids text[];
  v_storage_ids text[];
  v_doc jsonb;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;
  PERFORM portal.fn_session_meta_assert_obj_in_active_scope(p_incident_obj_id, v_ctx.active_scope_id);

  IF NOT EXISTS (
    SELECT 1 FROM "Meta"."Objs" o WHERE o."ID" = p_incident_obj_id AND o."ClassID" = portal.fn_security_incident_class_id()
  ) THEN
    PERFORM portal.fn_semantic_raise('GS404', 'security incident not found');
  END IF;

  SELECT COALESCE(array_agg(a.audit_id::text ORDER BY a.audit_id), '{}')
  INTO v_access_ids
  FROM portal.access_audit a
  WHERE a.scope_id = v_ctx.active_scope_id
    AND (p_from_utc IS NULL OR a.recorded_at_utc >= p_from_utc)
    AND (p_to_utc IS NULL OR a.recorded_at_utc <= p_to_utc)
    AND (p_obj_id IS NULL OR p_obj_id = ANY (a.object_ids))
    AND (p_class_name IS NULL OR a.class_name = p_class_name);

  SELECT COALESCE(array_agg(s.audit_id::text ORDER BY s.audit_id), '{}')
  INTO v_storage_ids
  FROM portal.storage_access_audit s
  WHERE (s.scope_id IS NULL OR s.scope_id = v_ctx.active_scope_id)
    AND (p_from_utc IS NULL OR s.recorded_at_utc >= p_from_utc)
    AND (p_to_utc IS NULL OR s.recorded_at_utc <= p_to_utc)
    AND (p_storage_endpoint_name IS NULL OR s.storage_endpoint_name = p_storage_endpoint_name);

  PERFORM set_config('goliath.actor_user_id', v_ctx.user_id::text, true);
  PERFORM set_config('goliath.actor_session_id', v_ctx.session_id::text, true);

  v_doc := "Meta".fn_merged_obj_document(p_incident_obj_id) || jsonb_build_object(
    'AttachedAccessAuditIds', to_jsonb(v_access_ids),
    'AttachedStorageAuditIds', to_jsonb(v_storage_ids)
  );
  PERFORM "Meta".sp_obj_update(p_incident_obj_id, v_doc);

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'security_incident.attach_evidence',
    jsonb_build_object(
      'incident_obj_id', p_incident_obj_id,
      'access_audit_count', cardinality(v_access_ids),
      'storage_audit_count', cardinality(v_storage_ids)
    )
  );

  RETURN QUERY SELECT cardinality(v_access_ids), cardinality(v_storage_ids);
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_incident_record_notification(
  p_session_token text,
  p_incident_obj_id integer,
  p_notification_summary text,
  p_notified_at_utc timestamptz DEFAULT now()
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
SET "TimeZone" = 'UTC'
AS $$
DECLARE
  v_ctx record;
  v_now timestamptz := COALESCE(p_notified_at_utc, now());
  v_doc jsonb;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;
  PERFORM portal.fn_session_meta_assert_obj_in_active_scope(p_incident_obj_id, v_ctx.active_scope_id);

  IF NOT EXISTS (
    SELECT 1 FROM "Meta"."Objs" o WHERE o."ID" = p_incident_obj_id AND o."ClassID" = portal.fn_security_incident_class_id()
  ) THEN
    PERFORM portal.fn_semantic_raise('GS404', 'security incident not found');
  END IF;

  PERFORM set_config('goliath.actor_user_id', v_ctx.user_id::text, true);
  PERFORM set_config('goliath.actor_session_id', v_ctx.session_id::text, true);

  v_doc := "Meta".fn_merged_obj_document(p_incident_obj_id) || jsonb_build_object(
    'NotificationRecordedAtUtc', to_char(v_now, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'NotificationSummary', btrim(COALESCE(p_notification_summary, '')),
    'Status', 'NOTIFIED'
  );
  PERFORM "Meta".sp_obj_update(p_incident_obj_id, v_doc);

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'security_incident.record_notification',
    jsonb_build_object('incident_obj_id', p_incident_obj_id, 'notified_at_utc', v_now)
  );
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_incident_close(
  p_session_token text,
  p_incident_obj_id integer,
  p_closure_notes text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_doc jsonb;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;
  PERFORM portal.fn_session_meta_assert_obj_in_active_scope(p_incident_obj_id, v_ctx.active_scope_id);

  IF NOT EXISTS (
    SELECT 1 FROM "Meta"."Objs" o WHERE o."ID" = p_incident_obj_id AND o."ClassID" = portal.fn_security_incident_class_id()
  ) THEN
    PERFORM portal.fn_semantic_raise('GS404', 'security incident not found');
  END IF;

  PERFORM set_config('goliath.actor_user_id', v_ctx.user_id::text, true);
  PERFORM set_config('goliath.actor_session_id', v_ctx.session_id::text, true);

  v_doc := "Meta".fn_merged_obj_document(p_incident_obj_id) || jsonb_build_object(
    'ClosureNotes', btrim(COALESCE(p_closure_notes, '')),
    'Status', 'CLOSED'
  );
  PERFORM "Meta".sp_obj_update(p_incident_obj_id, v_doc);

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'security_incident.close',
    jsonb_build_object('incident_obj_id', p_incident_obj_id)
  );
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_incident_overdue_notifications(p_session_token text)
RETURNS TABLE (
  incident_obj_id integer,
  label text,
  severity text,
  discovered_at_utc timestamptz,
  notification_deadline_utc timestamptz,
  status text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_cls int := portal.fn_security_incident_class_id();
  v_now timestamptz := now();
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;
  IF v_cls IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    o."ID"::integer,
    (v."Data" ->> 'Label')::text,
    (v."Data" ->> 'Severity')::text,
    (v."Data" ->> 'DiscoveredAtUtc')::timestamptz,
    (v."Data" ->> 'NotificationDeadlineUtc')::timestamptz,
    (v."Data" ->> 'Status')::text
  FROM portal."ScopedMetaObjects" sm
  JOIN "Meta"."Objs" o ON o."ID" = sm."ObjID"
  JOIN "Meta"."ObjValues" v ON v."ObjID" = o."ID" AND v."ClassID" = v_cls
  WHERE sm."ScopeID" = v_ctx.active_scope_id
    AND o."ClassID" = v_cls
    AND COALESCE((v."Data" ->> 'IsReportableBreach')::boolean, false)
    AND COALESCE(v."Data" ->> 'Status', '') NOT IN ('NOTIFIED', 'CLOSED')
    AND (v."Data" ->> 'NotificationDeadlineUtc')::timestamptz < v_now
  ORDER BY (v."Data" ->> 'NotificationDeadlineUtc')::timestamptz ASC;
END;
$$;

COMMIT;
