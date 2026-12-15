/*
  Operator view tree compiler (phase D).
  Compiles definitionVersion=2 view trees to SQL with N:1 joins and 1:N grouped subqueries.
  Idempotent: DROP before CREATE when changing signatures.
*/

BEGIN;

DROP FUNCTION IF EXISTS portal.sp_session_run_operator_view_tree(text, bigint, jsonb);
DROP FUNCTION IF EXISTS portal.fn_operator_view_tree_detect_cycle(bigint, bigint[], integer);
DROP FUNCTION IF EXISTS portal.fn_operator_view_tree_resolve_default_view(integer, text);
DROP FUNCTION IF EXISTS portal.fn_operator_view_tree_entity_code(integer);
DROP FUNCTION IF EXISTS portal.fn_operator_view_tree_agg_sql(jsonb, text);
DROP FUNCTION IF EXISTS portal.fn_operator_view_tree_agg_expr(text, text, text, text);
DROP FUNCTION IF EXISTS portal.fn_operator_view_tree_resolve_column(integer, text);
DROP FUNCTION IF EXISTS portal.fn_operator_view_tree_regclass_sql(text);
DROP FUNCTION IF EXISTS portal.fn_operator_view_tree_require_relation(integer, text);
DROP FUNCTION IF EXISTS portal.fn_operator_view_tree_compile_row(integer, integer, bigint, jsonb, bigint[]);

CREATE OR REPLACE FUNCTION portal.fn_operator_view_tree_entity_code(p_entity_id integer)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = portal, pg_temp
AS $$
  SELECT e.namespace || '.' || e.code
  FROM portal.semantic_entity e
  WHERE e.id = p_entity_id;
$$;

CREATE OR REPLACE FUNCTION portal.fn_operator_view_tree_resolve_default_view(
  p_scope_id integer,
  p_meta_class_name text
)
RETURNS bigint
LANGUAGE sql
STABLE
SET search_path = portal, pg_temp
AS $$
  SELECT v.id
  FROM portal.operator_view v
  WHERE v.scope_id = p_scope_id
    AND v.meta_class_name = p_meta_class_name
    AND COALESCE((v.params_json->>'isDefaultView')::boolean, false)
  ORDER BY v.updated_at_utc DESC
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION portal.fn_operator_view_tree_detect_cycle(
  p_root_view_id bigint,
  p_view_stack bigint[] DEFAULT '{}'::bigint[],
  p_max_depth integer DEFAULT 32
)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = portal, pg_temp
AS $$
DECLARE
  v_stack bigint[] := COALESCE(p_view_stack, '{}'::bigint[]) || p_root_view_id;
  v_depth integer := COALESCE(array_length(v_stack, 1), 0);
  v_params jsonb;
  v_ref bigint;
  v_edge record;
  v_msg text;
BEGIN
  IF v_depth > p_max_depth THEN
    RETURN format('View reference depth exceeds %s', p_max_depth);
  END IF;

  SELECT v.params_json INTO v_params FROM portal.operator_view v WHERE v.id = p_root_view_id;
  IF v_params IS NULL THEN
    RETURN NULL;
  END IF;
  IF COALESCE((v_params->>'definitionVersion')::integer, 0) <> 2 THEN
    RETURN NULL;
  END IF;

  FOR v_edge IN
    SELECT DISTINCT (n->>'referencedViewId')::bigint AS ref_id
    FROM jsonb_array_elements(COALESCE(v_params->'tree'->'nodes', '[]'::jsonb)) n
    WHERE n->>'kind' = 'relation_1n'
      AND NULLIF(n->>'referencedViewId', '') IS NOT NULL
  LOOP
    v_ref := v_edge.ref_id;
    IF v_ref IS NULL THEN
      CONTINUE;
    END IF;
    IF v_ref = ANY (v_stack) THEN
      RETURN format('View reference cycle detected at view id %s', v_ref);
    END IF;
    v_msg := portal.fn_operator_view_tree_detect_cycle(v_ref, v_stack, p_max_depth);
    IF v_msg IS NOT NULL THEN
      RETURN v_msg;
    END IF;
  END LOOP;

  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION portal.fn_operator_view_tree_regclass_sql(p_storage text)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = portal, pg_temp
AS $$
DECLARE
  v_oid oid;
BEGIN
  IF p_storage IS NULL OR btrim(p_storage) = '' THEN
    PERFORM portal.fn_semantic_raise('GS400', 'missing storage relation');
  END IF;
  v_oid := to_regclass(p_storage);
  IF v_oid IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', format('storage relation %s does not exist', p_storage));
  END IF;
  RETURN v_oid::regclass::text;
END;
$$;

CREATE OR REPLACE FUNCTION portal.fn_operator_view_tree_resolve_column(
  p_entity_id integer,
  p_attribute_code text
)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = portal, pg_temp
AS $$
DECLARE
  v_code text := portal.fn_semantic_ident(p_attribute_code, 'attribute code');
  v_col text;
  v_sens text;
BEGIN
  SELECT a.column_name, a.sensitivity
  INTO v_col, v_sens
  FROM portal.semantic_attribute a
  WHERE a.entity_id = p_entity_id
    AND a.code = v_code;
  IF v_col IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', format('unknown attribute %s', v_code));
  END IF;
  IF v_sens = 'restricted' THEN
    PERFORM portal.fn_semantic_raise('GS403', format('restricted attribute %s not allowed in view tree', v_code));
  END IF;
  RETURN v_col;
END;
$$;

CREATE OR REPLACE FUNCTION portal.fn_operator_view_tree_require_relation(
  p_source_entity_id integer,
  p_relation_code text
)
RETURNS portal.semantic_relation
LANGUAGE plpgsql
STABLE
SET search_path = portal, pg_temp
AS $$
DECLARE
  v_code text := portal.fn_semantic_ident(p_relation_code, 'relation code');
  v_rel portal.semantic_relation%ROWTYPE;
BEGIN
  SELECT * INTO v_rel
  FROM portal.semantic_relation rel
  WHERE rel.source_entity_id = p_source_entity_id
    AND rel.code = v_code
  LIMIT 1;
  IF v_rel.id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', format('unknown relation %s', v_code));
  END IF;
  RETURN v_rel;
END;
$$;

CREATE OR REPLACE FUNCTION portal.fn_operator_view_tree_agg_expr(
  p_fn text,
  p_alias text,
  p_column_name text,
  p_output_key text
)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = portal, pg_temp
AS $$
DECLARE
  v_fn text := lower(COALESCE(p_fn, 'count'));
  v_key text := portal.fn_semantic_ident(p_output_key, 'aggregation key');
BEGIN
  CASE v_fn
    WHEN 'count' THEN
      RETURN format('count(*)::bigint AS %I', v_key);
    WHEN 'count_distinct' THEN
      IF p_column_name IS NULL THEN
        RAISE EXCEPTION 'count_distinct requires field' USING ERRCODE = 'GS400';
      END IF;
      RETURN format('count(DISTINCT %I.%I)::bigint AS %I', p_alias, p_column_name, v_key);
    WHEN 'sum' THEN
      RETURN format('sum(%I.%I)::numeric AS %I', p_alias, p_column_name, v_key);
    WHEN 'avg' THEN
      RETURN format('avg(%I.%I)::numeric AS %I', p_alias, p_column_name, v_key);
    WHEN 'min' THEN
      RETURN format('min(%I.%I) AS %I', p_alias, p_column_name, v_key);
    WHEN 'max' THEN
      RETURN format('max(%I.%I) AS %I', p_alias, p_column_name, v_key);
    ELSE
      RETURN format('count(*)::bigint AS %I', v_key);
  END CASE;
END;
$$;

CREATE OR REPLACE FUNCTION portal.fn_operator_view_tree_compile_row(
  p_user_id integer,
  p_scope_id integer,
  p_view_id bigint,
  p_params jsonb DEFAULT '{}'::jsonb,
  p_view_stack bigint[] DEFAULT '{}'::bigint[]
)
RETURNS TABLE (compiled_sql text, row_count_hint bigint)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, inv, "RBAC", pg_temp
AS $$
DECLARE
  v_view portal.operator_view%ROWTYPE;
  v_params jsonb;
  v_entity_id integer;
  v_anchor_entity_id integer;
  v_entity portal.semantic_entity%ROWTYPE;
  v_req portal.semantic_request%ROWTYPE;
  v_has_req boolean := false;
  v_cycle text;
  v_limit integer;
  v_sql text;
  v_base_from text;
  v_select_parts text[] := ARRAY[]::text[];
  v_joins text[] := ARRAY[]::text[];
  v_node jsonb;
  v_child jsonb;
  v_idx integer := 0;
  v_alias text;
  v_rel portal.semantic_relation%ROWTYPE;
  v_ref_view_id bigint;
  v_ref_params jsonb;
  v_aggs text[];
  v_lateral_sql text;
  v_parent_col text;
  v_child_col text;
  v_storage text;
  v_meta_class_id integer;
  v_meta_class_name text;
  v_agg_row jsonb;
  v_parent_key text;
  v_col text;
  v_out_key text;
  v_field_col text;
  v_fn_target text;
BEGIN
  SELECT * INTO v_view FROM portal.operator_view v WHERE v.id = p_view_id;
  IF NOT FOUND THEN
    PERFORM portal.fn_semantic_raise('GS404', format('operator view %s not found', p_view_id));
  END IF;

  v_params := COALESCE(v_view.params_json, '{}'::jsonb);
  IF COALESCE((v_params->>'definitionVersion')::integer, 0) <> 2 THEN
    PERFORM portal.fn_semantic_raise('GS400', 'view is not a tree definition (definitionVersion 2)');
  END IF;

  v_cycle := portal.fn_operator_view_tree_detect_cycle(p_view_id, p_view_stack, 32);
  IF v_cycle IS NOT NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', v_cycle);
  END IF;

  IF v_view.semantic_request_code IS NOT NULL THEN
    SELECT * INTO v_req
    FROM portal.semantic_request r
    WHERE r.request_code = v_view.semantic_request_code
      AND r.version = COALESCE(NULLIF(btrim(v_view.semantic_request_version), ''), '1');
    v_has_req := FOUND;
    v_entity_id := v_req.entity_id;
  ELSIF v_view.meta_class_name IS NOT NULL THEN
    SELECT e.id INTO v_entity_id
    FROM portal.semantic_entity e
    WHERE e.meta_class_id = (
      SELECT c."ID" FROM "Meta"."Classes" c WHERE c."Name" = v_view.meta_class_name
    )
    LIMIT 1;
  END IF;

  IF v_entity_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', 'view anchor entity could not be resolved');
  END IF;

  v_anchor_entity_id := v_entity_id;
  SELECT * INTO v_entity FROM portal.semantic_entity e WHERE e.id = v_entity_id;

  v_limit := LEAST(
    GREATEST(COALESCE((p_params->>'limit')::integer, (v_params->>'limit')::integer, 50), 1),
    500
  );

  IF v_has_req AND v_req.target_kind = 'function' THEN
    v_fn_target := v_req.target_name;
    IF v_fn_target IS NULL OR position('.' IN v_fn_target) = 0 THEN
      PERFORM portal.fn_semantic_raise('GS400', 'invalid semantic function target');
    END IF;
    IF to_regprocedure(format('%s(integer, jsonb, integer)', v_fn_target)) IS NULL THEN
      PERFORM portal.fn_semantic_raise('GS501', format('semantic function %s not registered', v_fn_target));
    END IF;
    v_base_from := format(
      '(SELECT r.* FROM %s($1::integer, $2::jsonb, %s::integer) r) base',
      v_fn_target,
      v_limit
    );
  ELSIF v_entity.storage_relation IS NOT NULL AND btrim(v_entity.storage_relation) <> '' THEN
    v_base_from := format(
      '(SELECT * FROM %s) base',
      portal.fn_operator_view_tree_regclass_sql(v_entity.storage_relation)
    );
  ELSE
    PERFORM portal.fn_semantic_raise('GS501', 'unsupported anchor storage for view tree compile');
  END IF;

  v_select_parts := array_append(v_select_parts, 'base.*');

  FOR v_node IN
    SELECT n
    FROM jsonb_array_elements(COALESCE(v_params->'tree'->'nodes', '[]'::jsonb)) AS n
    WHERE n->>'kind' = 'field'
      AND n->>'parentKey' = 'root'
      AND NULLIF(n->>'attributeCode', '') IS NOT NULL
  LOOP
    v_col := portal.fn_operator_view_tree_resolve_column(v_anchor_entity_id, v_node->>'attributeCode');
    v_idx := v_idx + 1;
    v_select_parts := array_append(
      v_select_parts,
      format('base.%I AS %I', v_col, format('f_%s', v_idx))
    );
  END LOOP;

  FOR v_node IN
    SELECT n
    FROM jsonb_array_elements(COALESCE(v_params->'tree'->'nodes', '[]'::jsonb)) AS n
    WHERE n->>'kind' = 'relation_n1'
      AND NULLIF(n->>'relationCode', '') IS NOT NULL
  LOOP
    v_rel := portal.fn_operator_view_tree_require_relation(v_anchor_entity_id, v_node->>'relationCode');
    v_col := portal.fn_operator_view_tree_resolve_column(v_rel.source_entity_id, v_rel.source_attribute_code);
    v_field_col := portal.fn_operator_view_tree_resolve_column(v_rel.target_entity_id, v_rel.target_attribute_code);

    SELECT e.storage_relation INTO v_storage
    FROM portal.semantic_entity e
    WHERE e.id = v_rel.target_entity_id;

    v_idx := v_idx + 1;
    v_alias := format('n%s', v_idx);
    v_joins := array_append(
      v_joins,
      format(
        'LEFT JOIN %s %I ON %I.%I = base.%I',
        portal.fn_operator_view_tree_regclass_sql(v_storage),
        v_alias,
        v_alias,
        v_field_col,
        v_col
      )
    );

    v_parent_key := v_node->>'key';
    FOR v_child IN
      SELECT child
      FROM jsonb_array_elements(COALESCE(v_params->'tree'->'nodes', '[]'::jsonb)) child
      WHERE child->>'parentKey' = v_parent_key
        AND child->>'kind' = 'field'
        AND NULLIF(child->>'attributeCode', '') IS NOT NULL
    LOOP
      v_col := portal.fn_operator_view_tree_resolve_column(v_rel.target_entity_id, v_child->>'attributeCode');
      v_out_key := portal.fn_semantic_ident(v_child->>'attributeCode', 'attribute code');
      v_select_parts := array_append(
        v_select_parts,
        format('%I.%I AS %I', v_alias, v_col, format('n%s_%s', v_idx, v_out_key))
      );
    END LOOP;
  END LOOP;

  FOR v_node IN
    SELECT n
    FROM jsonb_array_elements(COALESCE(v_params->'tree'->'nodes', '[]'::jsonb)) AS n
    WHERE n->>'kind' = 'relation_1n'
      AND NULLIF(n->>'relationCode', '') IS NOT NULL
  LOOP
    v_rel := portal.fn_operator_view_tree_require_relation(v_anchor_entity_id, v_node->>'relationCode');

    v_ref_view_id := NULLIF(v_node->>'referencedViewId', '')::bigint;
    IF v_ref_view_id IS NULL THEN
      SELECT e.meta_class_id INTO v_meta_class_id
      FROM portal.semantic_entity e
      WHERE e.id = v_rel.target_entity_id;
      IF v_meta_class_id IS NOT NULL THEN
        SELECT c."Name" INTO v_meta_class_name FROM "Meta"."Classes" c WHERE c."ID" = v_meta_class_id;
        v_ref_view_id := portal.fn_operator_view_tree_resolve_default_view(p_scope_id, v_meta_class_name);
      END IF;
    END IF;

    v_ref_params := '{}'::jsonb;
    IF v_ref_view_id IS NOT NULL THEN
      SELECT v.params_json INTO v_ref_params FROM portal.operator_view v WHERE v.id = v_ref_view_id;
    END IF;

    v_aggs := ARRAY[]::text[];
    FOR v_agg_row IN
      SELECT a FROM jsonb_array_elements(COALESCE(v_ref_params->'outputAggregations', '[]'::jsonb)) a
    LOOP
      v_out_key := portal.fn_semantic_ident(COALESCE(v_agg_row->>'key', 'lot_count'), 'aggregation key');
      v_field_col := NULL;
      IF NULLIF(btrim(COALESCE(v_agg_row->>'field', '')), '') IS NOT NULL THEN
        v_field_col := portal.fn_operator_view_tree_resolve_column(v_rel.target_entity_id, v_agg_row->>'field');
      END IF;
      v_aggs := array_append(
        v_aggs,
        portal.fn_operator_view_tree_agg_expr(v_agg_row->>'fn', 'lat', v_field_col, v_out_key)
      );
    END LOOP;
    IF array_length(v_aggs, 1) IS NULL THEN
      v_aggs := ARRAY[portal.fn_operator_view_tree_agg_expr('count', 'lat', NULL, 'lot_count')];
    END IF;

    SELECT e.storage_relation INTO v_storage
    FROM portal.semantic_entity e
    WHERE e.id = v_rel.target_entity_id;

    v_parent_col := portal.fn_operator_view_tree_resolve_column(v_rel.source_entity_id, v_rel.source_attribute_code);
    v_child_col := portal.fn_operator_view_tree_resolve_column(v_rel.target_entity_id, v_rel.target_attribute_code);
    v_idx := v_idx + 1;
    v_alias := format('lat%s', v_idx);

    v_lateral_sql := format(
      $lat$
      LEFT JOIN LATERAL (
        SELECT %s
        FROM %s lat
        WHERE lat.%I = base.%I
          AND lat.organization_id = base.organization_id
          AND EXISTS (
            SELECT 1
            FROM portal."OrganizationMembers" om
            WHERE om."UserID" = $1::integer
              AND om."OrganizationID" = lat.organization_id
          )
        GROUP BY lat.%I
      ) %I ON true
      $lat$,
      array_to_string(v_aggs, ', '),
      portal.fn_operator_view_tree_regclass_sql(v_storage),
      v_child_col,
      v_parent_col,
      v_child_col,
      v_alias
    );
    v_joins := array_append(v_joins, v_lateral_sql);
    FOR v_agg_row IN
      SELECT a FROM jsonb_array_elements(COALESCE(v_ref_params->'outputAggregations', '[]'::jsonb)) a
    LOOP
      v_out_key := portal.fn_semantic_ident(COALESCE(v_agg_row->>'key', 'lot_count'), 'aggregation key');
      v_select_parts := array_append(v_select_parts, format('%I.%I', v_alias, v_out_key));
    END LOOP;
    IF COALESCE(jsonb_array_length(COALESCE(v_ref_params->'outputAggregations', '[]'::jsonb)), 0) = 0 THEN
      v_select_parts := array_append(v_select_parts, format('%I.%I', v_alias, 'lot_count'));
    END IF;
  END LOOP;

  v_sql := format(
    'SELECT %s FROM %s %s LIMIT %s',
    array_to_string(v_select_parts, ', '),
    v_base_from,
    array_to_string(v_joins, ' '),
    v_limit
  );

  compiled_sql := v_sql;
  row_count_hint := NULL;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_run_operator_view_tree(
  p_session_token text,
  p_view_id bigint,
  p_params jsonb DEFAULT '{}'::jsonb
)
RETURNS SETOF jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, inv, "RBAC", pg_temp
AS $$
DECLARE
  v_sess record;
  v_row record;
  v_org integer;
BEGIN
  SELECT * INTO v_sess FROM portal.fn_session_resolve(p_session_token) LIMIT 1;
  IF v_sess.session_id IS NULL OR v_sess.revoked THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;
  IF v_sess.active_scope_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS403', 'active scope required');
  END IF;

  SELECT * INTO v_row
  FROM portal.fn_operator_view_tree_compile_row(
    v_sess.user_id,
    v_sess.active_scope_id,
    p_view_id,
    COALESCE(p_params, '{}'::jsonb),
    ARRAY[p_view_id]::bigint[]
  )
  LIMIT 1;

  v_org := COALESCE((p_params->>'organization_id')::integer, (p_params->'params'->>'organization_id')::integer);

  RETURN QUERY EXECUTE format('SELECT to_jsonb(r) FROM (%s) r', v_row.compiled_sql)
  USING v_sess.user_id, jsonb_build_object('organization_id', v_org, 'limit', p_params->>'limit');
END;
$$;

GRANT EXECUTE ON FUNCTION portal.sp_session_run_operator_view_tree(text, bigint, jsonb) TO goliath_portal;

COMMIT;