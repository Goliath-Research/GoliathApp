/*
  Workflow real-time SSE notifications (PostgreSQL LISTEN/NOTIFY) and tenant-scoped
  snapshot APIs for Semantic UI Phase 3.

  Security invariants:
  - PG NOTIFY payloads carry ONLY minimal, non-sensitive identifiers and status fields
    (never context_json, input_json, output_json, credentials, or G1 'restricted' fields).
  - Snapshot reads enforce session token, active role, tenant/scope isolation, secret key
    redaction, and G1 'restricted' semantic attribute redaction.
  - All timestamps are true UTC timestamptz instants.

  Applied after wf_event_plane.sql, portal_session_workflow_editors_api.sql, and
  portal_session_semantic_editors_api.sql.
*/

CREATE OR REPLACE FUNCTION wf.fn_trg_wf_instance_notify()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = wf, pg_temp
AS $$
DECLARE
  v_ext jsonb;
  v_now timestamptz := now();
  v_payload jsonb;
BEGIN
  SELECT ie.data_json
  INTO v_ext
  FROM wf.instance_extension ie
  WHERE ie.workflow_instance_id = NEW.id
    AND ie.extension_key = 'platform.guided_workflow'
  LIMIT 1;

  v_payload := jsonb_strip_nulls(jsonb_build_object(
    'kind', 'workflow_instance',
    'workflow_instance_id', NEW.id,
    'workflow_version_id', NEW.workflow_version_id,
    'status', NEW.status,
    'scope_id', CASE WHEN v_ext ? 'scope_id' THEN (v_ext->>'scope_id')::integer ELSE NULL END,
    'organization_id', CASE WHEN v_ext ? 'organization_id' THEN (v_ext->>'organization_id')::integer ELSE NULL END,
    'entity_namespace', NULLIF(btrim(COALESCE(v_ext->>'entity_namespace', '')), ''),
    'entity_code', NULLIF(btrim(COALESCE(v_ext->>'entity_code', '')), ''),
    'occurred_at_utc', to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  ));

  PERFORM pg_notify('wf_realtime_events', v_payload::text);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_wf_instance_realtime_notify ON wf.workflow_instance;
CREATE TRIGGER trg_wf_instance_realtime_notify
AFTER INSERT OR UPDATE OF status, started_at_utc, completed_at_utc
ON wf.workflow_instance
FOR EACH ROW
EXECUTE FUNCTION wf.fn_trg_wf_instance_notify();

CREATE OR REPLACE FUNCTION wf.fn_trg_node_execution_notify()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = wf, pg_temp
AS $$
DECLARE
  v_node_key text;
  v_node_type text;
  v_ext jsonb;
  v_now timestamptz := now();
  v_payload jsonb;
BEGIN
  SELECT wn.node_key, wn.node_type
  INTO v_node_key, v_node_type
  FROM wf.workflow_node wn
  WHERE wn.id = NEW.workflow_node_id;

  SELECT ie.data_json
  INTO v_ext
  FROM wf.instance_extension ie
  WHERE ie.workflow_instance_id = NEW.workflow_instance_id
    AND ie.extension_key = 'platform.guided_workflow'
  LIMIT 1;

  v_payload := jsonb_strip_nulls(jsonb_build_object(
    'kind', 'node_execution',
    'workflow_instance_id', NEW.workflow_instance_id,
    'node_execution_id', NEW.id,
    'workflow_node_id', NEW.workflow_node_id,
    'node_key', v_node_key,
    'node_type', v_node_type,
    'status', NEW.status,
    'result_code', NEW.result_code,
    'scope_id', CASE WHEN v_ext ? 'scope_id' THEN (v_ext->>'scope_id')::integer ELSE NULL END,
    'organization_id', CASE WHEN v_ext ? 'organization_id' THEN (v_ext->>'organization_id')::integer ELSE NULL END,
    'entity_namespace', NULLIF(btrim(COALESCE(v_ext->>'entity_namespace', '')), ''),
    'entity_code', NULLIF(btrim(COALESCE(v_ext->>'entity_code', '')), ''),
    'occurred_at_utc', to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  ));

  PERFORM pg_notify('wf_realtime_events', v_payload::text);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_wf_node_execution_realtime_notify ON wf.node_execution;
CREATE TRIGGER trg_wf_node_execution_realtime_notify
AFTER INSERT OR UPDATE OF status, result_code, ended_at_utc
ON wf.node_execution
FOR EACH ROW
EXECUTE FUNCTION wf.fn_trg_node_execution_notify();

/* Internal G1 restricted-field + secret-key deep sanitizer for workflow JSONB payloads. */
CREATE OR REPLACE FUNCTION portal.fn_strip_entity_restricted_json(
  p_entity_id integer,
  p_value jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, pg_temp
AS $$
DECLARE
  v_clean jsonb;
  v_restricted text[];
BEGIN
  IF p_value IS NULL THEN
    RETURN NULL;
  END IF;
  v_clean := portal.fn_redact_secrets_deep(p_value);
  IF p_entity_id IS NULL THEN
    RETURN v_clean;
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT k
    FROM portal.semantic_attribute a,
         LATERAL (VALUES (a.code), (a.column_name)) AS v(k)
    WHERE a.entity_id = p_entity_id
      AND a.sensitivity = 'restricted'
      AND k IS NOT NULL
  )
  INTO v_restricted;

  IF v_restricted IS NULL OR array_length(v_restricted, 1) IS NULL THEN
    RETURN v_clean;
  END IF;

  IF jsonb_typeof(v_clean) = 'object' THEN
    RETURN COALESCE((
      SELECT jsonb_object_agg(
        e.key,
        CASE
          WHEN jsonb_typeof(e.value) IN ('object', 'array')
            THEN portal.fn_strip_entity_restricted_json(p_entity_id, e.value)
          ELSE e.value
        END
      )
      FROM jsonb_each(v_clean) e
      WHERE NOT (e.key = ANY (v_restricted))
    ), '{}'::jsonb);
  ELSIF jsonb_typeof(v_clean) = 'array' THEN
    RETURN COALESCE((
      SELECT jsonb_agg(portal.fn_strip_entity_restricted_json(p_entity_id, elem) ORDER BY ord)
      FROM jsonb_array_elements(v_clean) WITH ORDINALITY AS t(elem, ord)
    ), '[]'::jsonb);
  END IF;

  RETURN v_clean;
END;
$$;

/* Internal tenant/scope & role check for reading or mutating a workflow instance. */
CREATE OR REPLACE FUNCTION portal.fn_guided_instance_assert_scope(
  p_session_token text,
  p_workflow_instance_id bigint
)
RETURNS TABLE (
  session_id integer,
  user_id integer,
  active_scope_id integer,
  entity_id integer,
  entity_namespace text,
  entity_code text,
  extension_json jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, wf, "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_sess record;
  v_ext jsonb;
  v_ext_scope integer;
  v_ext_ns text;
  v_ext_code text;
  v_ext_entity_id integer;
  v_is_god boolean;
BEGIN
  SELECT * INTO v_sess FROM portal.fn_session_resolve(p_session_token) LIMIT 1;
  IF v_sess.session_id IS NULL OR COALESCE(v_sess.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;
  IF NOT portal.fn_session_has_active_role_selected(v_sess.session_id) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'portal active role required');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM wf.workflow_instance wi WHERE wi.id = p_workflow_instance_id) THEN
    PERFORM portal.fn_semantic_raise('GS404', format('workflow instance %s not found', p_workflow_instance_id));
  END IF;

  SELECT ie.data_json
  INTO v_ext
  FROM wf.instance_extension ie
  WHERE ie.workflow_instance_id = p_workflow_instance_id
    AND ie.extension_key = 'platform.guided_workflow'
  LIMIT 1;

  v_is_god := portal.fn_session_is_god_architect(
    v_sess.session_id, v_sess.user_id, v_sess.active_scope_id
  );

  IF v_ext IS NOT NULL THEN
    v_ext_scope := NULLIF(v_ext->>'scope_id', '')::integer;
    v_ext_ns := NULLIF(btrim(COALESCE(v_ext->>'entity_namespace', '')), '');
    v_ext_code := NULLIF(btrim(COALESCE(v_ext->>'entity_code', '')), '');
    v_ext_entity_id := NULLIF(v_ext->>'entity_id', '')::integer;

    IF NOT v_is_god AND v_ext_scope IS NOT NULL AND v_sess.active_scope_id IS DISTINCT FROM v_ext_scope THEN
      PERFORM portal.fn_semantic_raise('GS403', 'workflow instance belongs to another tenant scope');
    END IF;
    IF v_ext_ns IS NOT NULL AND portal.fn_semantic_namespace_is_platform(v_ext_ns) AND NOT v_is_god THEN
      IF NOT EXISTS (
        SELECT 1
        FROM portal.sp_session_operator_nav_tree(p_session_token) nt
        WHERE nt.node_path = '/app/admin' OR nt.node_path LIKE '/app/admin/%'
      ) THEN
        PERFORM portal.fn_semantic_raise('GS403', 'platform workflow requires God Architect or admin role');
      END IF;
    END IF;
  END IF;

  RETURN QUERY
  SELECT
    v_sess.session_id,
    v_sess.user_id,
    v_sess.active_scope_id,
    v_ext_entity_id,
    v_ext_ns,
    v_ext_code,
    COALESCE(v_ext, '{}'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_get_workflow_realtime_snapshot(
  p_session_token text,
  p_workflow_instance_id bigint
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, wf, "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_now timestamptz := now();
  v_doc jsonb;
BEGIN
  SELECT * INTO v_ctx
  FROM portal.fn_guided_instance_assert_scope(p_session_token, p_workflow_instance_id)
  LIMIT 1;

  SELECT jsonb_build_object(
    'workflow_instance_id', wi.id,
    'workflow_version_id', wv.id,
    'workflow_def_id', wd.id,
    'workflow_def_name', wd.name,
    'version', format('%s.%s', wv.version_major, wv.version_minor),
    'status', wi.status,
    'started_at_utc', wi.started_at_utc,
    'completed_at_utc', wi.completed_at_utc,
    'scope_id', v_ctx.active_scope_id,
    'entity_namespace', v_ctx.entity_namespace,
    'entity_code', v_ctx.entity_code,
    'record_id', NULLIF(btrim(COALESCE(v_ctx.extension_json->>'record_id', '')), ''),
    'snapshot_at_utc', to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'nodes', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'node_execution_id', ne.id,
        'node_key', wn.node_key,
        'node_type', wn.node_type,
        'action_name', wa.action_name,
        'wait_event_type', wn.wait_event_type,
        'status', ne.status,
        'result_code', ne.result_code,
        'attempt_no', ne.attempt_no,
        'iteration_no', ne.iteration_no,
        'parent_node_execution_id', ne.parent_node_execution_id,
        'started_at_utc', ne.started_at_utc,
        'ended_at_utc', ne.ended_at_utc,
        'error_message', ne.engine_error_message,
        'output_json', portal.fn_strip_entity_restricted_json(v_ctx.entity_id, ne.output_json)
      ) ORDER BY ne.id)
      FROM wf.node_execution ne
      JOIN wf.workflow_node wn ON wn.id = ne.workflow_node_id
      LEFT JOIN wf.workflow_action wa ON wa.id = wn.workflow_action_id
      WHERE ne.workflow_instance_id = wi.id
    ), '[]'::jsonb),
    'variables', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'scope_node_execution_id', sv.scope_node_execution_id,
        'name', sv.var_name,
        'value', CASE
          WHEN portal.fn_is_secret_key(sv.var_name) THEN to_jsonb('[redacted]'::text)
          ELSE portal.fn_strip_entity_restricted_json(v_ctx.entity_id, sv.value_json)
        END,
        'updated_at_utc', sv.updated_at_utc
      ) ORDER BY sv.scope_node_execution_id, sv.var_name)
      FROM wf.scope_variable sv
      WHERE sv.workflow_instance_id = wi.id
        AND NOT EXISTS (
          SELECT 1
          FROM portal.semantic_attribute a
          WHERE a.entity_id = v_ctx.entity_id
            AND a.sensitivity = 'restricted'
            AND (a.code = sv.var_name OR a.column_name = sv.var_name)
        )
    ), '[]'::jsonb)
  )
  INTO v_doc
  FROM wf.workflow_instance wi
  JOIN wf.workflow_version wv ON wv.id = wi.workflow_version_id
  JOIN wf.workflow_def wd ON wd.id = wv.workflow_def_id
  WHERE wi.id = p_workflow_instance_id;

  RETURN v_doc;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_list_entity_workflow_runs(
  p_session_token text,
  p_namespace text,
  p_entity_code text,
  p_limit integer DEFAULT 25
)
RETURNS TABLE (
  workflow_instance_id bigint,
  workflow_def_name text,
  version text,
  status text,
  record_id text,
  started_at_utc timestamptz,
  completed_at_utc timestamptz,
  total_nodes integer,
  completed_nodes integer,
  active_node_key text,
  active_node_type text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, wf, "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_sess record;
  v_ns text := portal.fn_semantic_ident(p_namespace, 'namespace');
  v_code text := portal.fn_semantic_ident(p_entity_code, 'entity code');
  v_def_name text := format('guided.%s.%s', v_ns, v_code);
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 25), 200));
  v_is_god boolean;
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
      PERFORM portal.fn_semantic_raise('GS403', 'platform entity runs require God Architect or admin role');
    END IF;
  END IF;

  RETURN QUERY
  SELECT
    wi.id AS workflow_instance_id,
    wd.name AS workflow_def_name,
    format('%s.%s', wv.version_major, wv.version_minor) AS version,
    wi.status::text AS status,
    NULLIF(btrim(COALESCE(ie.data_json->>'record_id', '')), '') AS record_id,
    wi.started_at_utc,
    wi.completed_at_utc,
    (SELECT count(*)::integer FROM wf.node_execution ne WHERE ne.workflow_instance_id = wi.id) AS total_nodes,
    (
      SELECT count(*)::integer
      FROM wf.node_execution ne
      WHERE ne.workflow_instance_id = wi.id
        AND ne.status IN ('SUCCEEDED', 'SKIPPED')
    ) AS completed_nodes,
    (
      SELECT wn.node_key
      FROM wf.node_execution ne
      JOIN wf.workflow_node wn ON wn.id = ne.workflow_node_id
      WHERE ne.workflow_instance_id = wi.id
        AND ne.status IN ('READY', 'RUNNING')
      ORDER BY ne.id DESC
      LIMIT 1
    ) AS active_node_key,
    (
      SELECT wn.node_type::text
      FROM wf.node_execution ne
      JOIN wf.workflow_node wn ON wn.id = ne.workflow_node_id
      WHERE ne.workflow_instance_id = wi.id
        AND ne.status IN ('READY', 'RUNNING')
      ORDER BY ne.id DESC
      LIMIT 1
    ) AS active_node_type
  FROM wf.workflow_instance wi
  JOIN wf.workflow_version wv ON wv.id = wi.workflow_version_id
  JOIN wf.workflow_def wd ON wd.id = wv.workflow_def_id
  LEFT JOIN wf.instance_extension ie
    ON ie.workflow_instance_id = wi.id
   AND ie.extension_key = 'platform.guided_workflow'
  WHERE (
      wd.name = v_def_name
      OR (ie.data_json->>'entity_namespace' = v_ns AND ie.data_json->>'entity_code' = v_code)
    )
    AND (
      v_is_god
      OR (ie.data_json IS NOT NULL AND NULLIF(ie.data_json->>'scope_id', '')::integer = v_sess.active_scope_id)
    )
  ORDER BY COALESCE(wi.started_at_utc, now()) DESC, wi.id DESC
  LIMIT v_limit;
END;
$$;
