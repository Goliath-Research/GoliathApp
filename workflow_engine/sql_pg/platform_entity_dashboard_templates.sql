/*
  Entity-Bound platform/Dashboard Templates (Semantic UI Phase 3).

  Registers platform/EntityDashboardTemplate as a Meta subclass of platform/Dashboard,
  governed by God Architect / authorized admin Role2Node roles, with typed Meta fields
  and a Meta method (generate_entity_dashboard) so every template is Meta-first and
  configured strictly through typed forms (zero raw JSON inputs).

  Applied after platform_operator_view_dashboard_meta.sql, platform_god_architect.sql,
  wf_realtime_notify.sql, and portal_semantic_guided_workflows.sql.
*/

BEGIN;

INSERT INTO wf.data_type (name, version, status, kind, schema_json, content_hash)
SELECT v.name, '1.0', 'published', v.kind, v.schema_json, md5(v.schema_json::text)
FROM (VALUES
  ('platform/view/Boolean', 'bool', '{"type":"boolean"}'::jsonb)
) AS v(name, kind, schema_json)
WHERE NOT EXISTS (
  SELECT 1 FROM wf.data_type t WHERE t.name = v.name AND t.version = '1.0'
);

DO $entity_dash_meta$
DECLARE
  v_text bigint;
  v_long bigint;
  v_int bigint;
  v_bool bigint;
  v_dashboard_cls int;
  v_tpl_cls int;
  v_method_id int;
  v_default_obj int;
BEGIN
  SELECT id INTO v_text FROM wf.data_type WHERE name = 'platform/view/Text' AND version = '1.0';
  SELECT id INTO v_long FROM wf.data_type WHERE name = 'platform/view/LongText' AND version = '1.0';
  SELECT id INTO v_int FROM wf.data_type WHERE name = 'platform/view/Integer' AND version = '1.0';
  SELECT id INTO v_bool FROM wf.data_type WHERE name = 'platform/view/Boolean' AND version = '1.0';
  SELECT c."ID" INTO v_dashboard_cls FROM "Meta"."Classes" c WHERE c."Name" = 'platform/Dashboard';

  IF v_dashboard_cls IS NULL OR v_text IS NULL THEN
    RAISE NOTICE 'platform/EntityDashboardTemplate skipped — platform/Dashboard missing';
    RETURN;
  END IF;

  INSERT INTO "Meta"."Classes" ("Name", "ParentID")
  SELECT 'platform/EntityDashboardTemplate', v_dashboard_cls
  WHERE NOT EXISTS (
    SELECT 1 FROM "Meta"."Classes" c WHERE c."Name" = 'platform/EntityDashboardTemplate'
  );

  PERFORM "Meta".sp_backfill_all_class_hierarchies();

  SELECT c."ID" INTO v_tpl_cls
  FROM "Meta"."Classes" c
  WHERE c."Name" = 'platform/EntityDashboardTemplate';

  IF v_tpl_cls IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_tpl_cls, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('TemplateKey', v_text, true, 'Stable identifier for the entity dashboard template'),
      ('EntityNamespace', v_text, true, 'Bound semantic namespace or * for generic default'),
      ('EntityCode', v_text, true, 'Bound semantic entity code or * for generic default'),
      ('StateAttributeCode', v_text, false, 'Attribute code grouped for Counts by State panel'),
      ('ResultsRelationCode', v_text, false, 'Relation code traversed for Final Results / Analysis panel'),
      ('RefreshMode', v_text, true, 'sse or poll'),
      ('ShowCountsByState', v_bool, false, 'Show counts by state panel'),
      ('ShowRecentRuns', v_bool, false, 'Show recent workflow runs panel'),
      ('ShowLiveMonitor', v_bool, false, 'Show live SSE run monitor panel'),
      ('ShowResultsPanel', v_bool, false, 'Show final results / analysis panel'),
      ('MaxRows', v_int, false, 'Maximum rows per dashboard panel')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (
      SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_tpl_cls AND x."Name" = f.name
    );

    -- Bind Meta method generate_entity_dashboard on platform/Dashboard.
    SELECT m."ID" INTO v_method_id
    FROM "Meta"."Methods" m
    WHERE m."ClassID" = v_dashboard_cls
      AND m."Name" = 'generate_entity_dashboard'
    LIMIT 1;

    IF v_method_id IS NULL THEN
      INSERT INTO "Meta"."Methods" (
        "ClassID", "Name", "Description", "ImplKind", "ImplRef", "IsAbstract"
      ) VALUES (
        v_dashboard_cls,
        'generate_entity_dashboard',
        'Generate live counts, recent workflow runs, SSE run monitor, and related results panels for any semantic entity',
        'sql',
        'portal.sp_session_get_entity_dashboard_data',
        false
      )
      RETURNING "ID" INTO v_method_id;

      INSERT INTO "Meta"."MethodParams" ("MethodID", "Ordinal", "Name", "TypeID", "Required", "DefaultValue")
      VALUES
        (v_method_id, 1, 'namespace', v_text, true, NULL),
        (v_method_id, 2, 'entity_code', v_text, true, NULL),
        (v_method_id, 3, 'state_attribute', v_text, false, NULL),
        (v_method_id, 4, 'results_relation', v_text, false, NULL),
        (v_method_id, 5, 'max_rows', v_int, false, '25'::jsonb);
    END IF;

    -- Seed a 100% generic platform default template (*.*) if none exists yet.
    SELECT o."ID" INTO v_default_obj
    FROM "Meta"."Objs" o
    JOIN "Meta"."ObjValues" ov ON ov."ObjID" = o."ID" AND ov."ClassID" = v_tpl_cls
    WHERE o."ClassID" = v_tpl_cls
      AND ov."Data"->>'TemplateKey' = 'default_entity_operations'
    LIMIT 1;

    IF v_default_obj IS NULL THEN
      PERFORM "Meta".sp_obj_insert(
        v_tpl_cls,
        jsonb_build_object(
          'Label', 'Default Entity Operations Dashboard',
          'Description', 'Generic auto-generated operations dashboard bound to any semantic entity.',
          'Visibility', 'organization',
          'TemplateKey', 'default_entity_operations',
          'EntityNamespace', '*',
          'EntityCode', '*',
          'RefreshMode', 'sse',
          'ShowCountsByState', true,
          'ShowRecentRuns', true,
          'ShowLiveMonitor', true,
          'ShowResultsPanel', true,
          'MaxRows', 25
        )
      );
    END IF;
  END IF;
END
$entity_dash_meta$;

CREATE OR REPLACE FUNCTION portal.sp_session_list_entity_dashboard_templates(
  p_session_token text,
  p_namespace text DEFAULT NULL,
  p_entity_code text DEFAULT NULL
)
RETURNS TABLE (
  obj_id integer,
  template_key text,
  label text,
  description text,
  entity_namespace text,
  entity_code text,
  state_attribute_code text,
  results_relation_code text,
  refresh_mode text,
  show_counts_by_state boolean,
  show_recent_runs boolean,
  show_live_monitor boolean,
  show_results_panel boolean,
  max_rows integer,
  visibility text,
  updated_at_utc timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_sess record;
  v_cls_id integer;
BEGIN
  SELECT * INTO v_sess FROM portal.fn_session_resolve(p_session_token) LIMIT 1;
  IF v_sess.session_id IS NULL OR COALESCE(v_sess.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;
  IF NOT portal.fn_session_has_active_role_selected(v_sess.session_id) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'portal active role required');
  END IF;

  SELECT c."ID" INTO v_cls_id
  FROM "Meta"."Classes" c
  WHERE c."Name" = 'platform/EntityDashboardTemplate'
  LIMIT 1;
  IF v_cls_id IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH docs AS (
    SELECT
      o."ID" AS obj_id,
      "Meta".fn_merged_obj_document(o."ID") AS doc,
      NULL::timestamptz AS updated_at_utc
    FROM "Meta"."Objs" o
    WHERE o."ClassID" = v_cls_id
  )
  SELECT
    d.obj_id,
    COALESCE(d.doc->>'TemplateKey', 'template_' || d.obj_id::text) AS template_key,
    COALESCE(d.doc->>'Label', 'Entity Dashboard') AS label,
    COALESCE(d.doc->>'Description', '') AS description,
    COALESCE(d.doc->>'EntityNamespace', '*') AS entity_namespace,
    COALESCE(d.doc->>'EntityCode', '*') AS entity_code,
    NULLIF(btrim(COALESCE(d.doc->>'StateAttributeCode', '')), '') AS state_attribute_code,
    NULLIF(btrim(COALESCE(d.doc->>'ResultsRelationCode', '')), '') AS results_relation_code,
    COALESCE(NULLIF(btrim(d.doc->>'RefreshMode'), ''), 'sse') AS refresh_mode,
    COALESCE((d.doc->>'ShowCountsByState')::boolean, true) AS show_counts_by_state,
    COALESCE((d.doc->>'ShowRecentRuns')::boolean, true) AS show_recent_runs,
    COALESCE((d.doc->>'ShowLiveMonitor')::boolean, true) AS show_live_monitor,
    COALESCE((d.doc->>'ShowResultsPanel')::boolean, true) AS show_results_panel,
    COALESCE(NULLIF(d.doc->>'MaxRows', '')::integer, 25) AS max_rows,
    COALESCE(NULLIF(btrim(d.doc->>'Visibility'), ''), 'scope') AS visibility,
    d.updated_at_utc
  FROM docs d
  WHERE (
      p_namespace IS NULL
      OR COALESCE(d.doc->>'EntityNamespace', '*') IN ('*', lower(btrim(p_namespace)))
    )
    AND (
      p_entity_code IS NULL
      OR COALESCE(d.doc->>'EntityCode', '*') IN ('*', lower(btrim(p_entity_code)))
    )
  ORDER BY
    CASE WHEN COALESCE(d.doc->>'EntityNamespace', '*') = '*' THEN 1 ELSE 0 END,
    d.obj_id;
END;
$$;

/* God Architect / authorized admin only: save an entity-bound platform/EntityDashboardTemplate via typed params. */
CREATE OR REPLACE FUNCTION portal.sp_session_save_entity_dashboard_template(
  p_session_token text,
  p_obj_id integer DEFAULT NULL,
  p_template_key text DEFAULT NULL,
  p_label text DEFAULT NULL,
  p_description text DEFAULT '',
  p_entity_namespace text DEFAULT '*',
  p_entity_code text DEFAULT '*',
  p_state_attribute_code text DEFAULT NULL,
  p_results_relation_code text DEFAULT NULL,
  p_refresh_mode text DEFAULT 'sse',
  p_show_counts_by_state boolean DEFAULT true,
  p_show_recent_runs boolean DEFAULT true,
  p_show_live_monitor boolean DEFAULT true,
  p_show_results_panel boolean DEFAULT true,
  p_max_rows integer DEFAULT 25,
  p_visibility text DEFAULT 'organization'
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_cls_id integer;
  v_key text;
  v_label text := btrim(COALESCE(p_label, ''));
  v_ns text := lower(btrim(COALESCE(p_entity_namespace, '*')));
  v_code text := lower(btrim(COALESCE(p_entity_code, '*')));
  v_refresh text := lower(btrim(COALESCE(p_refresh_mode, 'sse')));
  v_vis text := lower(btrim(COALESCE(p_visibility, 'organization')));
  v_max integer := GREATEST(5, LEAST(COALESCE(p_max_rows, 25), 200));
  v_doc jsonb;
  v_obj_id integer;
BEGIN
  -- platform/EntityDashboardTemplate is a platform Meta class: require God Architect.
  SELECT * INTO v_ctx FROM portal.fn_session_assert_god_architect(p_session_token) LIMIT 1;

  IF v_label = '' THEN
    PERFORM portal.fn_semantic_raise('GS400', 'dashboard template label is required');
  END IF;
  IF v_refresh NOT IN ('sse', 'poll') THEN
    PERFORM portal.fn_semantic_raise('GS400', 'refresh_mode must be sse or poll');
  END IF;
  IF v_vis NOT IN ('scope', 'organization', 'private') THEN
    PERFORM portal.fn_semantic_raise('GS400', 'visibility must be scope, organization, or private');
  END IF;

  IF v_ns <> '*' THEN
    v_ns := portal.fn_semantic_ident(v_ns, 'entity_namespace');
  END IF;
  IF v_code <> '*' THEN
    v_code := portal.fn_semantic_ident(v_code, 'entity_code');
  END IF;

  -- G1 guard: never allow a 'restricted' attribute to be configured as StateAttributeCode.
  IF NULLIF(btrim(COALESCE(p_state_attribute_code, '')), '') IS NOT NULL AND v_ns <> '*' AND v_code <> '*' THEN
    IF EXISTS (
      SELECT 1
      FROM portal.semantic_entity e
      JOIN portal.semantic_attribute a ON a.entity_id = e.id
      WHERE e.namespace = v_ns
        AND e.code = v_code
        AND a.sensitivity = 'restricted'
        AND (a.code = btrim(p_state_attribute_code) OR a.column_name = btrim(p_state_attribute_code))
    ) THEN
      PERFORM portal.fn_semantic_raise('GS403', 'restricted attribute cannot be used for dashboard aggregation');
    END IF;
  END IF;

  SELECT c."ID" INTO v_cls_id
  FROM "Meta"."Classes" c
  WHERE c."Name" = 'platform/EntityDashboardTemplate'
  LIMIT 1;
  IF v_cls_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'platform/EntityDashboardTemplate class not registered');
  END IF;

  v_key := COALESCE(
    NULLIF(btrim(COALESCE(p_template_key, '')), ''),
    regexp_replace(lower(v_ns || '_' || v_code || '_' || v_label), '[^a-z0-9_]+', '_', 'g')
  );

  v_doc := jsonb_strip_nulls(jsonb_build_object(
    'Label', v_label,
    'Description', COALESCE(p_description, ''),
    'Visibility', v_vis,
    'TemplateKey', v_key,
    'EntityNamespace', v_ns,
    'EntityCode', v_code,
    'StateAttributeCode', NULLIF(btrim(COALESCE(p_state_attribute_code, '')), ''),
    'ResultsRelationCode', NULLIF(btrim(COALESCE(p_results_relation_code, '')), ''),
    'RefreshMode', v_refresh,
    'ShowCountsByState', COALESCE(p_show_counts_by_state, true),
    'ShowRecentRuns', COALESCE(p_show_recent_runs, true),
    'ShowLiveMonitor', COALESCE(p_show_live_monitor, true),
    'ShowResultsPanel', COALESCE(p_show_results_panel, true),
    'MaxRows', v_max
  ));

  IF p_obj_id IS NULL THEN
    v_obj_id := "Meta".sp_obj_insert(v_cls_id, v_doc);
  ELSE
    IF NOT EXISTS (SELECT 1 FROM "Meta"."Objs" o WHERE o."ID" = p_obj_id AND o."ClassID" = v_cls_id) THEN
      PERFORM portal.fn_semantic_raise('GS404', 'entity dashboard template not found');
    END IF;
    PERFORM "Meta".sp_obj_update(p_obj_id, v_doc);
    v_obj_id := p_obj_id;
  END IF;

  PERFORM portal.fn_record_editor_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'entity_dashboard_template',
    CASE WHEN p_obj_id IS NULL THEN 'create' ELSE 'update' END,
    v_obj_id::text,
    jsonb_build_object('template_key', v_key, 'entity_namespace', v_ns, 'entity_code', v_code)
  );

  RETURN v_obj_id;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_delete_entity_dashboard_template(
  p_session_token text,
  p_obj_id integer
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_cls_id integer;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_assert_god_architect(p_session_token) LIMIT 1;

  SELECT c."ID" INTO v_cls_id
  FROM "Meta"."Classes" c
  WHERE c."Name" = 'platform/EntityDashboardTemplate'
  LIMIT 1;

  IF NOT EXISTS (SELECT 1 FROM "Meta"."Objs" o WHERE o."ID" = p_obj_id AND o."ClassID" = v_cls_id) THEN
    PERFORM portal.fn_semantic_raise('GS404', 'entity dashboard template not found');
  END IF;

  DELETE FROM "Meta"."Objs" o WHERE o."ID" = p_obj_id AND o."ClassID" = v_cls_id;

  PERFORM portal.fn_record_editor_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'entity_dashboard_template',
    'delete',
    p_obj_id::text,
    '{}'::jsonb
  );

  RETURN 'deleted';
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_get_entity_dashboard_data(
  p_session_token text,
  p_namespace text,
  p_entity_code text,
  p_state_attribute text DEFAULT NULL,
  p_results_relation text DEFAULT NULL,
  p_max_rows integer DEFAULT 25
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, wf, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_sess record;
  v_is_god boolean;
  v_ns text := portal.fn_semantic_ident(p_namespace, 'namespace');
  v_code text := portal.fn_semantic_ident(p_entity_code, 'entity code');
  v_entity portal.semantic_entity%ROWTYPE;
  v_max integer := GREATEST(5, LEAST(COALESCE(p_max_rows, 25), 200));
  v_runs jsonb;
  v_live jsonb;
  v_templates jsonb;
  v_restricted_count integer := 0;
  v_now timestamptz := now();
BEGIN
  SELECT * INTO v_sess FROM portal.fn_session_resolve(p_session_token) LIMIT 1;
  IF v_sess.session_id IS NULL OR COALESCE(v_sess.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;
  IF NOT portal.fn_session_has_active_role_selected(v_sess.session_id) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'portal active role required');
  END IF;

  v_is_god := portal.fn_session_is_god_architect(
    v_sess.session_id, v_sess.user_id, v_sess.active_scope_id
  );
  IF portal.fn_semantic_namespace_is_platform(v_ns) AND NOT v_is_god THEN
    IF NOT EXISTS (
      SELECT 1
      FROM portal.sp_session_operator_nav_tree(p_session_token) nt
      WHERE nt.node_path = '/app/admin' OR nt.node_path LIKE '/app/admin/%'
    ) THEN
      PERFORM portal.fn_semantic_raise('GS403', 'platform entity dashboard requires God Architect or admin role');
    END IF;
  END IF;

  SELECT * INTO v_entity
  FROM portal.semantic_entity e
  WHERE e.namespace = v_ns AND e.code = v_code
  LIMIT 1;
  IF NOT FOUND THEN
    PERFORM portal.fn_semantic_raise('GS404', format('semantic entity %s.%s not found', v_ns, v_code));
  END IF;

  SELECT count(*)::integer INTO v_restricted_count
  FROM portal.semantic_attribute a
  WHERE a.entity_id = v_entity.id AND a.sensitivity = 'restricted';

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'workflowInstanceId', r.workflow_instance_id,
    'workflowDefName', r.workflow_def_name,
    'version', r.version,
    'status', r.status,
    'recordId', r.record_id,
    'startedAtUtc', r.started_at_utc,
    'completedAtUtc', r.completed_at_utc,
    'totalNodes', r.total_nodes,
    'completedNodes', r.completed_nodes,
    'activeNodeKey', r.active_node_key,
    'activeNodeType', r.active_node_type
  )), '[]'::jsonb)
  INTO v_runs
  FROM portal.sp_session_list_entity_workflow_runs(p_session_token, v_ns, v_code, v_max) r;

  SELECT COALESCE(jsonb_agg(elem), '[]'::jsonb)
  INTO v_live
  FROM jsonb_array_elements(v_runs) elem
  WHERE elem->>'status' IN ('CREATED', 'RUNNING');

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'objId', t.obj_id,
    'templateKey', t.template_key,
    'label', t.label,
    'description', t.description,
    'entityNamespace', t.entity_namespace,
    'entityCode', t.entity_code,
    'stateAttributeCode', t.state_attribute_code,
    'resultsRelationCode', t.results_relation_code,
    'refreshMode', t.refresh_mode,
    'showCountsByState', t.show_counts_by_state,
    'showRecentRuns', t.show_recent_runs,
    'showLiveMonitor', t.show_live_monitor,
    'showResultsPanel', t.show_results_panel,
    'maxRows', t.max_rows,
    'visibility', t.visibility,
    'updatedAtUtc', t.updated_at_utc
  )), '[]'::jsonb)
  INTO v_templates
  FROM portal.sp_session_list_entity_dashboard_templates(p_session_token, v_ns, v_code) t;

  RETURN jsonb_build_object(
    'entityId', v_entity.id,
    'namespace', v_ns,
    'entityCode', v_code,
    'displayName', v_entity.display_name,
    'restrictedCount', v_restricted_count,
    'stateAttributeCode', NULLIF(btrim(COALESCE(p_state_attribute, '')), ''),
    'resultsRelationCode', NULLIF(btrim(COALESCE(p_results_relation, '')), ''),
    'recentRuns', v_runs,
    'liveRuns', v_live,
    'templates', v_templates,
    'activeTemplate', COALESCE(v_templates->0, jsonb_build_object(
      'objId', NULL,
      'templateKey', 'default_entity_operations',
      'label', 'Default Entity Operations Dashboard',
      'description', 'Generic auto-generated operations dashboard bound to any semantic entity.',
      'entityNamespace', '*',
      'entityCode', '*',
      'refreshMode', 'sse',
      'showCountsByState', true,
      'showRecentRuns', true,
      'showLiveMonitor', true,
      'showResultsPanel', true,
      'maxRows', v_max,
      'visibility', 'organization'
    )),
    'generatedAtUtc', to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END;
$$;

COMMIT;
