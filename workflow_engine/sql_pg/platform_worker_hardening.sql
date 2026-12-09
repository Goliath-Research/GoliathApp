/*
  W16 — Registered error code catalog and sanitized fail_task messages
  W17 — Closed action output validation (additionalProperties=false + string bounds)
  W18 — Secure worker binding defaults (audited opt-out + single-use expiring enrollments)

  Idempotent: safe to re-run with apply_schema.sh. UTC timestamps only.
*/

BEGIN;

-- ── W16: Registered error code catalog & sanitized fail_task ─────────────────

CREATE TABLE IF NOT EXISTS wf.error_code_catalog (
  error_code integer PRIMARY KEY,
  code_key text NOT NULL UNIQUE,
  severity varchar(16) NOT NULL,
  fixed_message text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at_utc timestamptz NOT NULL DEFAULT now(),
  updated_at_utc timestamptz NULL,
  CONSTRAINT ck_wf_error_code_severity
    CHECK (severity IN ('info', 'warning', 'error', 'critical'))
);

REVOKE ALL ON wf.error_code_catalog FROM PUBLIC;

INSERT INTO wf.error_code_catalog (error_code, code_key, severity, fixed_message, active)
VALUES
  (-1, 'GENERIC_TASK_FAILURE', 'error', 'Task execution failed', true),
  (-2, 'TIMEOUT', 'error', 'Task execution timed out', true),
  (-3, 'INPUT_VALIDATION_FAILED', 'error', 'Task input validation failed', true),
  (-4, 'STORAGE_ACCESS_FAILED', 'error', 'Storage transfer failed', true),
  (-5, 'DEPENDENCY_UNAVAILABLE', 'error', 'Required upstream service unavailable', true),
  (-6, 'CANCELLED', 'warning', 'Task execution cancelled', true),
  (-7, 'OUTPUT_VALIDATION_FAILED', 'error', 'Task output validation failed', true),
  (-8, 'PERMISSION_DENIED', 'error', 'Task authorization failed', true)
ON CONFLICT (error_code) DO NOTHING;

DO $error_code_meta$
DECLARE
  v_text bigint;
  v_int bigint;
  v_bool bigint;
  v_entity int;
  v_class int;
BEGIN
  SELECT id INTO v_text FROM wf.data_type WHERE name = 'platform/security/Text' AND version = '1.0';
  SELECT id INTO v_int FROM wf.data_type WHERE name = 'platform/security/Integer' AND version = '1.0';
  SELECT id INTO v_bool FROM wf.data_type WHERE name = 'platform/security/Boolean' AND version = '1.0';
  SELECT c."ID" INTO v_entity FROM "Meta"."Classes" c WHERE c."Name" = 'platform/Entity' LIMIT 1;
  IF v_entity IS NULL OR v_text IS NULL OR v_int IS NULL OR v_bool IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO "Meta"."Classes" ("Name", "ParentID")
  SELECT 'platform/wf/ErrorCode', v_entity
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Classes" c WHERE c."Name" = 'platform/wf/ErrorCode');

  PERFORM "Meta".sp_backfill_all_class_hierarchies();

  SELECT c."ID" INTO v_class FROM "Meta"."Classes" c WHERE c."Name" = 'platform/wf/ErrorCode';
  IF v_class IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_class, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('Label', v_text, true, 'Display label'),
      ('ErrorCode', v_int, true, 'Numeric negative error code sent by fail_task'),
      ('CodeKey', v_text, true, 'Stable symbolic identifier'),
      ('Severity', v_text, true, 'info, warning, error, or critical'),
      ('FixedMessage', v_text, true, 'Fixed public error description'),
      ('Active', v_bool, true, 'Whether workers may report this code')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class AND x."Name" = f.name);
  END IF;
END
$error_code_meta$;

SELECT portal.sp_platform_god_architect_class_acl_sync();

CREATE OR REPLACE FUNCTION portal.sp_session_upsert_error_code(
  p_session_token text,
  p_error_code integer,
  p_code_key text,
  p_severity text,
  p_fixed_message text,
  p_active boolean DEFAULT true
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, wf, "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_sev text := lower(btrim(COALESCE(p_severity, '')));
  v_key text := upper(btrim(COALESCE(p_code_key, '')));
  v_msg text := btrim(COALESCE(p_fixed_message, ''));
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;

  IF p_error_code IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', 'error_code is required');
  END IF;
  IF v_key = '' OR v_key !~ '^[A-Z0-9_]+$' THEN
    PERFORM portal.fn_semantic_raise('GS400', 'code_key must match ^[A-Z0-9_]+$');
  END IF;
  IF v_sev NOT IN ('info', 'warning', 'error', 'critical') THEN
    PERFORM portal.fn_semantic_raise('GS400', 'invalid severity');
  END IF;
  IF v_msg = '' OR char_length(v_msg) > 200 THEN
    PERFORM portal.fn_semantic_raise('GS400', 'fixed_message must be 1..200 chars');
  END IF;

  INSERT INTO wf.error_code_catalog (error_code, code_key, severity, fixed_message, active)
  VALUES (p_error_code, v_key, v_sev, v_msg, COALESCE(p_active, true))
  ON CONFLICT (error_code) DO UPDATE SET
    code_key = EXCLUDED.code_key,
    severity = EXCLUDED.severity,
    fixed_message = EXCLUDED.fixed_message,
    active = EXCLUDED.active,
    updated_at_utc = now();

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'wf.error_code.upsert',
    jsonb_build_object(
      'error_code', p_error_code,
      'code_key', v_key,
      'severity', v_sev,
      'active', COALESCE(p_active, true)
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION wf.fn_sanitize_worker_error(
  p_error_code integer,
  p_error_message text DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = wf, pg_temp
AS $$
DECLARE
  v_fixed text;
  v_active boolean;
  v_detail text;
BEGIN
  SELECT c.fixed_message, c.active
  INTO v_fixed, v_active
  FROM wf.error_code_catalog c
  WHERE c.error_code = p_error_code;

  IF NOT FOUND OR NOT COALESCE(v_active, false) THEN
    RAISE EXCEPTION 'unregistered or inactive worker error_code %', p_error_code USING ERRCODE = '22023';
  END IF;

  IF p_error_message IS NULL OR btrim(p_error_message) = '' THEN
    RETURN v_fixed;
  END IF;

  v_detail := btrim(p_error_message);
  IF char_length(v_detail) > 160 OR v_detail !~ '^[A-Za-z0-9 _.:/=\-,()#]+$' THEN
    RAISE EXCEPTION 'error_message violates length or character allow-list' USING ERRCODE = '22023';
  END IF;

  RETURN format('%s [%s]', v_fixed, v_detail);
END;
$$;

CREATE OR REPLACE PROCEDURE wf.sp_worker_fail_task(
  IN p_node_execution_id bigint,
  IN p_worker_id bigint,
  IN p_session_token text,
  IN p_identity_token text,
  IN p_client_ip text,
  IN p_error_code int,
  IN p_error_message text DEFAULT NULL
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = wf, pg_temp
AS $$
DECLARE
  v_now timestamptz := now();
  v_sanitized text;
BEGIN
  CALL wf.wf_worker_authenticate(
    p_worker_id, p_session_token, p_identity_token, p_client_ip
  );

  v_sanitized := wf.fn_sanitize_worker_error(p_error_code, p_error_message);

  UPDATE wf.node_execution
  SET status = 'FAILED',
      result_code = p_error_code,
      engine_error_code = p_error_code,
      engine_error_message = v_sanitized,
      ended_at_utc = v_now
  WHERE id = p_node_execution_id;

  UPDATE wf.workflow_instance wi
  SET status = 'FAILED', completed_at_utc = v_now
  FROM wf.node_execution ne
  WHERE ne.id = p_node_execution_id AND wi.id = ne.workflow_instance_id;

  DELETE FROM wf.task_lease WHERE node_execution_id = p_node_execution_id;
END;
$$;

-- ── W17: Enforce closed action output JSON schemas on submit ────────────────

-- G5: recursive check of one output value against its schema node. Nested objects honour
-- additionalProperties=false / required / properties, arrays their items / maxItems, strings their
-- maxLength / pattern, and a declared "type" must match. Paths in errors use $.a.b[3] notation.
CREATE OR REPLACE FUNCTION wf.fn_validate_output_node(
  p_schema jsonb,
  p_value jsonb,
  p_path text,
  p_depth integer
)
RETURNS void
LANGUAGE plpgsql
IMMUTABLE
SET search_path = wf, pg_temp
AS $$
DECLARE
  v_defs jsonb;
  v_ref text;
  v_ref_name text;
  v_target jsonb;
  v_branch jsonb;
  v_kw text;
  v_matches integer;
  v_last_err text;
  v_types jsonb;
  v_kind text;
  v_ok boolean;
  v_props jsonb;
  v_key text;
  v_req text;
  v_sub jsonb;
  v_text text;
  v_max integer;
  v_pattern text;
  v_idx integer;
BEGIN
  IF p_schema IS NULL OR jsonb_typeof(p_schema) <> 'object' OR p_value IS NULL OR jsonb_typeof(p_value) = 'null' THEN
    RETURN;
  END IF;
  IF p_depth > 32 THEN
    RAISE EXCEPTION 'output value at % nests deeper than 32 levels', p_path USING ERRCODE = '22023';
  END IF;

  v_defs := CASE
    WHEN jsonb_typeof(p_schema -> '$defs') = 'object' THEN p_schema -> '$defs'
    WHEN jsonb_typeof(p_schema -> 'definitions') = 'object' THEN p_schema -> 'definitions'
    ELSE NULL
  END;

  IF jsonb_typeof(p_schema -> '$ref') = 'string' THEN
    v_ref := p_schema ->> '$ref';
    IF v_ref LIKE '#/$defs/%' THEN
      v_ref_name := substr(v_ref, 9);
    ELSIF v_ref LIKE '#/definitions/%' THEN
      v_ref_name := substr(v_ref, 15);
    ELSE
      RAISE EXCEPTION 'unsupported output schema $ref % at %', v_ref, p_path USING ERRCODE = '22023';
    END IF;
    v_target := CASE WHEN v_defs IS NOT NULL THEN v_defs -> v_ref_name ELSE NULL END;
    IF v_target IS NULL OR jsonb_typeof(v_target) <> 'object' THEN
      RAISE EXCEPTION 'unresolved output schema $ref % at %', v_ref, p_path USING ERRCODE = '22023';
    END IF;
    IF v_defs IS NOT NULL AND NOT (v_target ? '$defs') THEN
      v_target := v_target || jsonb_build_object('$defs', v_defs);
    END IF;
    PERFORM wf.fn_validate_output_node(v_target, p_value, p_path, p_depth + 1);
    RETURN;
  END IF;

  IF jsonb_typeof(p_schema -> 'allOf') = 'array' THEN
    FOR v_branch IN SELECT jsonb_array_elements(p_schema -> 'allOf') LOOP
      IF jsonb_typeof(v_branch) = 'object' THEN
        IF v_defs IS NOT NULL AND NOT (v_branch ? '$defs') THEN
          v_branch := v_branch || jsonb_build_object('$defs', v_defs);
        END IF;
        PERFORM wf.fn_validate_output_node(v_branch, p_value, p_path, p_depth + 1);
      END IF;
    END LOOP;
  END IF;

  FOREACH v_kw IN ARRAY ARRAY['anyOf', 'oneOf'] LOOP
    IF jsonb_typeof(p_schema -> v_kw) = 'array' THEN
      v_matches := 0;
      v_last_err := NULL;
      FOR v_branch IN SELECT jsonb_array_elements(p_schema -> v_kw) LOOP
        IF jsonb_typeof(v_branch) <> 'object' THEN
          CONTINUE;
        END IF;
        IF v_branch ->> 'type' = 'null' THEN
          CONTINUE;
        END IF;
        IF v_defs IS NOT NULL AND NOT (v_branch ? '$defs') THEN
          v_branch := v_branch || jsonb_build_object('$defs', v_defs);
        END IF;
        BEGIN
          PERFORM wf.fn_validate_output_node(v_branch, p_value, p_path, p_depth + 1);
          v_matches := v_matches + 1;
          IF v_kw = 'anyOf' THEN
            EXIT;
          END IF;
        EXCEPTION
          WHEN SQLSTATE '22023' THEN
            v_last_err := SQLERRM;
        END;
      END LOOP;
      IF v_matches = 0 THEN
        RAISE EXCEPTION '%', COALESCE(v_last_err, format('output field %s does not satisfy %s', p_path, v_kw))
          USING ERRCODE = '22023';
      ELSIF v_kw = 'oneOf' AND v_matches > 1 THEN
        RAISE EXCEPTION 'output field % matched multiple branches in oneOf', p_path USING ERRCODE = '22023';
      END IF;
    END IF;
  END LOOP;

  v_kind := jsonb_typeof(p_value);

  IF p_schema ? 'type' THEN
    v_types := CASE WHEN jsonb_typeof(p_schema -> 'type') = 'array' THEN p_schema -> 'type'
                    ELSE jsonb_build_array(p_schema -> 'type') END;
    SELECT bool_or(
      CASE t
        WHEN 'integer' THEN CASE WHEN v_kind = 'number'
                                 THEN (p_value #>> '{}')::numeric = trunc((p_value #>> '{}')::numeric)
                                 ELSE false END
        WHEN 'number' THEN v_kind = 'number'
        ELSE v_kind = t
      END
    ) INTO v_ok
    FROM jsonb_array_elements_text(v_types) AS t;
    IF NOT COALESCE(v_ok, false) THEN
      RAISE EXCEPTION 'output field % has type % but schema requires %', p_path, v_kind, v_types::text
        USING ERRCODE = '22023';
    END IF;
  END IF;

  IF jsonb_typeof(p_schema -> 'enum') = 'array' THEN
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_schema -> 'enum') e WHERE e = p_value) THEN
      RAISE EXCEPTION 'output field % value not in allowed enum', p_path USING ERRCODE = '22023';
    END IF;
  END IF;

  IF v_kind = 'object' THEN
    v_props := COALESCE(p_schema -> 'properties', '{}'::jsonb);
    IF jsonb_typeof(p_schema -> 'additionalProperties') = 'boolean'
       AND (p_schema ->> 'additionalProperties')::boolean = false THEN
      FOR v_key IN SELECT jsonb_object_keys(p_value) LOOP
        IF jsonb_typeof(v_props) <> 'object' OR NOT (v_props ? v_key) THEN
          RAISE EXCEPTION 'unexpected output field % not declared in closed output schema',
            CASE WHEN p_depth = 0 THEN v_key ELSE p_path || '.' || v_key END
            USING ERRCODE = '22023';
        END IF;
      END LOOP;
    END IF;
    IF jsonb_typeof(p_schema -> 'required') = 'array' THEN
      FOR v_req IN SELECT jsonb_array_elements_text(p_schema -> 'required') LOOP
        IF NOT (p_value ? v_req) THEN
          RAISE EXCEPTION 'missing required output field %',
            CASE WHEN p_depth = 0 THEN v_req ELSE p_path || '.' || v_req END
            USING ERRCODE = '22023';
        END IF;
      END LOOP;
    END IF;
    IF jsonb_typeof(v_props) = 'object' THEN
      FOR v_key, v_sub IN SELECT * FROM jsonb_each(v_props) LOOP
        IF p_value ? v_key THEN
          IF v_defs IS NOT NULL AND jsonb_typeof(v_sub) = 'object' AND NOT (v_sub ? '$defs') THEN
            v_sub := v_sub || jsonb_build_object('$defs', v_defs);
          END IF;
          PERFORM wf.fn_validate_output_node(
            v_sub, p_value -> v_key,
            CASE WHEN p_depth = 0 THEN v_key ELSE p_path || '.' || v_key END,
            p_depth + 1
          );
        END IF;
      END LOOP;
    END IF;
    IF jsonb_typeof(p_schema -> 'additionalProperties') = 'object' THEN
      FOR v_key, v_sub IN SELECT * FROM jsonb_each(p_value) LOOP
        IF jsonb_typeof(v_props) <> 'object' OR NOT (v_props ? v_key) THEN
          PERFORM wf.fn_validate_output_node(
            CASE
              WHEN v_defs IS NOT NULL AND NOT ((p_schema -> 'additionalProperties') ? '$defs')
              THEN (p_schema -> 'additionalProperties') || jsonb_build_object('$defs', v_defs)
              ELSE p_schema -> 'additionalProperties'
            END,
            v_sub,
            CASE WHEN p_depth = 0 THEN v_key ELSE p_path || '.' || v_key END,
            p_depth + 1
          );
        END IF;
      END LOOP;
    END IF;
  ELSIF v_kind = 'array' THEN
    v_max := (p_schema ->> 'maxItems')::integer;
    IF v_max IS NOT NULL AND jsonb_array_length(p_value) > v_max THEN
      RAISE EXCEPTION 'output field % exceeds maxItems %', p_path, v_max USING ERRCODE = '22023';
    END IF;
    IF jsonb_typeof(p_schema -> 'items') = 'object' THEN
      v_sub := p_schema -> 'items';
      IF v_defs IS NOT NULL AND NOT (v_sub ? '$defs') THEN
        v_sub := v_sub || jsonb_build_object('$defs', v_defs);
      END IF;
      v_idx := 0;
      FOR v_branch IN SELECT jsonb_array_elements(p_value) LOOP
        PERFORM wf.fn_validate_output_node(
          v_sub, v_branch, format('%s[%s]', p_path, v_idx), p_depth + 1
        );
        v_idx := v_idx + 1;
      END LOOP;
    END IF;
  ELSIF v_kind = 'string' THEN
    v_text := p_value #>> '{}';
    v_max := (p_schema ->> 'maxLength')::integer;
    IF v_max IS NOT NULL AND char_length(v_text) > v_max THEN
      RAISE EXCEPTION 'output field % exceeds maxLength %', p_path, v_max USING ERRCODE = '22023';
    END IF;
    v_pattern := p_schema ->> 'pattern';
    IF v_pattern IS NOT NULL AND v_text !~ v_pattern THEN
      RAISE EXCEPTION 'output field % does not match pattern', p_path USING ERRCODE = '22023';
    END IF;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION wf.fn_validate_worker_output_json(
  p_node_execution_id bigint,
  p_output_json jsonb
)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = wf, pg_temp
AS $$
DECLARE
  v_schema jsonb;
BEGIN
  IF p_output_json IS NULL THEN
    RETURN;
  END IF;

  SELECT dt.schema_json
  INTO v_schema
  FROM wf.node_execution ne
  JOIN wf.workflow_node wn ON wn.id = ne.workflow_node_id
  JOIN wf.workflow_action wa ON wa.id = wn.workflow_action_id
  LEFT JOIN wf.data_type dt ON dt.id = wa.output_type_id
  WHERE ne.id = p_node_execution_id;

  IF v_schema IS NULL OR jsonb_typeof(v_schema) <> 'object' THEN
    RETURN;
  END IF;

  IF jsonb_typeof(p_output_json) <> 'object' THEN
    RAISE EXCEPTION 'worker output_json must be a JSON object' USING ERRCODE = '22023';
  END IF;

  -- G5: the whole document is checked, not only top-level keys.
  PERFORM wf.fn_validate_output_node(v_schema, p_output_json, '$', 0);
END;
$$;

CREATE OR REPLACE FUNCTION wf.sp_worker_submit_result(
  p_node_execution_id bigint,
  p_worker_id bigint,
  p_session_token text,
  p_identity_token text,
  p_client_ip text,
  p_result_code int,
  p_output_json jsonb DEFAULT NULL
)
RETURNS TABLE (accepted boolean, instance_status text, next_ready_count int)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = wf, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_lease_worker bigint;
  v_cur_status text;
  v_instance_status text;
  v_next_ready int;
  v_accepted boolean := false;
BEGIN
  CALL wf.wf_worker_authenticate(
    p_worker_id, p_session_token, p_identity_token, p_client_ip
  );

  SELECT tl.worker_id INTO v_lease_worker
  FROM wf.task_lease tl
  WHERE tl.node_execution_id = p_node_execution_id
  FOR UPDATE;

  IF v_lease_worker IS NULL OR v_lease_worker <> p_worker_id THEN
    RETURN QUERY SELECT false, NULL::text, 0;
    RETURN;
  END IF;

  SELECT ne.status INTO v_cur_status
  FROM wf.node_execution ne
  WHERE ne.id = p_node_execution_id
  FOR UPDATE;

  IF v_cur_status <> 'RUNNING' THEN
    RETURN QUERY SELECT false, NULL::text, 0;
    RETURN;
  END IF;

  PERFORM wf.fn_validate_worker_output_json(p_node_execution_id, p_output_json);

  CALL wf.wf_engine_on_action_complete(p_node_execution_id, p_result_code, p_output_json);
  v_accepted := true;

  SELECT wi.status INTO v_instance_status
  FROM wf.workflow_instance wi
  WHERE wi.id = (SELECT ne.workflow_instance_id FROM wf.node_execution ne WHERE ne.id = p_node_execution_id);

  SELECT count(*)::int INTO v_next_ready
  FROM wf.node_execution ne
  WHERE ne.workflow_instance_id = (SELECT ne2.workflow_instance_id FROM wf.node_execution ne2 WHERE ne2.id = p_node_execution_id)
    AND ne.status = 'READY';

  RETURN QUERY SELECT v_accepted, v_instance_status, v_next_ready;
END;
$$;

-- ── W18: Secure cluster binding opt-out & single-use expiring enrollments ────

ALTER TABLE wf.cluster
  ADD COLUMN IF NOT EXISTS ip_bind_opt_out boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS ip_bind_opt_out_reason text NULL,
  ADD COLUMN IF NOT EXISTS attestation_kind varchar(32) NULL;

DO $cluster_att_ck$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ck_wf_cluster_attestation_kind'
  ) THEN
    ALTER TABLE wf.cluster
      ADD CONSTRAINT ck_wf_cluster_attestation_kind
      CHECK (attestation_kind IS NULL OR attestation_kind IN ('azure_arc', 'aws_imds', 'tpm', 'none'));
  END IF;
END
$cluster_att_ck$;

ALTER TABLE wf.worker_enrollment
  ADD COLUMN IF NOT EXISTS expires_at_utc timestamptz NULL DEFAULT (now() + interval '24 hours');

-- Enforce single-use non-expired enrollments while preserving existing 6-arg signature.
CREATE OR REPLACE FUNCTION wf.sp_worker_enroll(
  p_cluster_key text,
  p_external_worker_key text,
  p_client_ip text,
  p_token_hash_hex text,
  p_capabilities_json jsonb DEFAULT '[]'::jsonb,
  p_arc_resource_id text DEFAULT NULL
)
RETURNS TABLE(worker_id bigint)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_cluster_id bigint;
  v_enroll_id bigint;
  v_allow_ip text;
  v_enroll_status text;
  v_expires_at timestamptz;
  v_allow_host text;
  v_worker_id bigint;
  v_caps jsonb := COALESCE(p_capabilities_json, '[]'::jsonb);
BEGIN
  IF NULLIF(btrim(p_cluster_key), '') IS NULL THEN
    RAISE EXCEPTION 'cluster_key is required' USING ERRCODE = 'P0001';
  END IF;
  IF NULLIF(btrim(p_external_worker_key), '') IS NULL THEN
    RAISE EXCEPTION 'external_worker_key is required' USING ERRCODE = 'P0001';
  END IF;
  IF NULLIF(btrim(p_client_ip), '') IS NULL THEN
    RAISE EXCEPTION 'client_ip is required' USING ERRCODE = 'P0001';
  END IF;
  IF NULLIF(btrim(p_token_hash_hex), '') IS NULL THEN
    RAISE EXCEPTION 'token_hash_hex is required' USING ERRCODE = 'P0001';
  END IF;

  SELECT c.id INTO v_cluster_id
  FROM wf.cluster c
  WHERE c.cluster_key = p_cluster_key AND c.status = 'ACTIVE';

  IF v_cluster_id IS NULL THEN
    RAISE EXCEPTION 'Unknown or disabled cluster' USING ERRCODE = 'P0001';
  END IF;

  SELECT e.id, e.public_ip, e.status, e.expires_at_utc
  INTO v_enroll_id, v_allow_ip, v_enroll_status, v_expires_at
  FROM wf.worker_enrollment e
  WHERE e.cluster_id = v_cluster_id
    AND e.external_worker_key = p_external_worker_key;

  IF v_enroll_id IS NULL THEN
    RAISE EXCEPTION 'No enrollment allowlist entry for this worker key' USING ERRCODE = 'P0001';
  END IF;
  IF v_enroll_status = 'REVOKED' THEN
    RAISE EXCEPTION 'Enrollment has been revoked' USING ERRCODE = 'P0001';
  END IF;
  IF v_enroll_status = 'ENROLLED' THEN
    RAISE EXCEPTION 'Enrollment is single-use and has already been consumed' USING ERRCODE = 'P0001';
  END IF;
  IF v_expires_at IS NOT NULL AND v_expires_at <= now() THEN
    RAISE EXCEPTION 'Enrollment has expired' USING ERRCODE = 'P0001';
  END IF;

  v_allow_host := split_part(btrim(v_allow_ip), '/', 1);
  IF btrim(p_client_ip) <> btrim(v_allow_ip) AND btrim(p_client_ip) <> v_allow_host THEN
    RAISE EXCEPTION 'client IP does not match preregistered enrollment IP' USING ERRCODE = 'P0001';
  END IF;

  IF NULLIF(btrim(COALESCE(p_arc_resource_id, '')), '') IS NOT NULL THEN
    UPDATE wf.cluster
    SET arc_resource_id = COALESCE(arc_resource_id, btrim(p_arc_resource_id)),
        attestation_kind = COALESCE(attestation_kind, 'azure_arc'),
        updated_at_utc = now()
    WHERE id = v_cluster_id;
  END IF;

  INSERT INTO wf.worker (cluster_id, external_worker_key, display_name, capabilities, status)
  VALUES (v_cluster_id, p_external_worker_key, p_external_worker_key, v_caps, 'REGISTERED')
  ON CONFLICT (external_worker_key) DO UPDATE SET
    cluster_id = EXCLUDED.cluster_id,
    capabilities = EXCLUDED.capabilities,
    status = 'REGISTERED',
    updated_at_utc = now()
  RETURNING id INTO v_worker_id;

  DELETE FROM wf.worker_token WHERE worker_id = v_worker_id;
  INSERT INTO wf.worker_token (worker_id, token_hash, status, bound_client_ip)
  VALUES (v_worker_id, decode(p_token_hash_hex, 'hex'), 'ACTIVE', btrim(p_client_ip));

  UPDATE wf.worker_enrollment
  SET status = 'ENROLLED',
      enrolled_worker_id = v_worker_id,
      enrolled_at_utc = now(),
      updated_at_utc = now()
  WHERE id = v_enroll_id;

  RETURN QUERY SELECT v_worker_id;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_set_cluster_ip_bind_opt_out(
  p_session_token text,
  p_cluster_key text,
  p_opt_out boolean,
  p_reason text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, wf, "RBAC", cfg, pg_temp
AS $$
DECLARE
  v_ctx record;
  v_reason text := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_n int;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;
  PERFORM portal.fn_session_assert_step_up(v_ctx.session_id, 300, true);

  IF COALESCE(p_opt_out, false) AND v_reason IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', 'reason is required when opting a cluster out of IP binding');
  END IF;

  UPDATE wf.cluster
  SET ip_bind_opt_out = COALESCE(p_opt_out, false),
      ip_bind_opt_out_reason = CASE WHEN COALESCE(p_opt_out, false) THEN v_reason ELSE NULL END,
      updated_at_utc = now()
  WHERE cluster_key = btrim(COALESCE(p_cluster_key, ''));
  GET DIAGNOSTICS v_n = ROW_COUNT;

  IF v_n = 0 THEN
    PERFORM portal.fn_semantic_raise('GS404', 'cluster not found');
  END IF;

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'cluster.ip_bind_opt_out',
    jsonb_build_object(
      'cluster_key', p_cluster_key,
      'ip_bind_opt_out', COALESCE(p_opt_out, false),
      'reason', v_reason
    )
  );
END;
$$;

COMMIT;
