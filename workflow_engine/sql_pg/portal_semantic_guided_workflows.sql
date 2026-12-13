/*
  Generic Auto-Generated Branching Guided Workflows (Semantic UI Phase 3, Option 2).

  100% child-app agnostic: reads portal.semantic_entity, portal.semantic_attribute
  (excluding G1 'restricted' fields), portal.semantic_relation, portal.semantic_action_binding,
  and Meta.Methods to deterministically synthesize a branching WorkflowDefinitionSpec
  (SEQUENCE / IF / SWITCH / FOREACH / WAIT_EVENT / ACTION) and persist it idempotently
  through wf.wf_repo_deploy_workflow_graph.

  Applied after wf_realtime_notify.sql, platform_action_methods_seed.sql, and
  portal_session_semantic_editors_api.sql.
*/

CREATE TABLE IF NOT EXISTS portal.semantic_guided_workflow (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  namespace text NOT NULL REFERENCES portal.semantic_namespace (code) ON DELETE CASCADE,
  entity_code text NOT NULL,
  role_fingerprint text NOT NULL DEFAULT 'default',
  workflow_def_id bigint NOT NULL REFERENCES wf.workflow_def (id) ON DELETE CASCADE,
  workflow_version_id bigint NOT NULL REFERENCES wf.workflow_version (id) ON DELETE CASCADE,
  spec_hash text NOT NULL,
  plan_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at_utc timestamptz NOT NULL DEFAULT (now()),
  updated_at_utc timestamptz NOT NULL DEFAULT (now()),
  CONSTRAINT uq_semantic_guided_workflow_target UNIQUE (namespace, entity_code, role_fingerprint)
);

CREATE INDEX IF NOT EXISTS ix_semantic_guided_workflow_ns_code
  ON portal.semantic_guided_workflow (namespace, entity_code);

-- Ensure generic engine actions exist so guided workflows can always deploy cleanly.
DO $guided_actions$
BEGIN
  INSERT INTO wf.workflow_action (action_name, capability)
  VALUES
    ('workflow.const_bool', 'workflow.compute'),
    ('workflow.guided.generate', 'workflow.compute'),
    ('workflow.guided.step', 'workflow.compute')
  ON CONFLICT (action_name) DO NOTHING;

  PERFORM "Meta".sp_seed_platform_action_methods();
END
$guided_actions$;

/*
  Generate (and idempotently persist via wf.wf_repo_deploy_workflow_graph) a branching
  guided workflow definition and typed step plan for any registered semantic entity.
*/
CREATE OR REPLACE FUNCTION portal.sp_session_generate_guided_workflow(
  p_session_token text,
  p_namespace text,
  p_entity_code text,
  p_record_id text DEFAULT NULL,
  p_max_depth integer DEFAULT 3
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, wf, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_sess record;
  v_is_god boolean;
  v_role_id integer;
  v_ns text := portal.fn_semantic_ident(p_namespace, 'namespace');
  v_code text := portal.fn_semantic_ident(p_entity_code, 'entity code');
  v_max_depth integer := GREATEST(1, LEAST(COALESCE(p_max_depth, 3), 6));
  v_entity portal.semantic_entity%ROWTYPE;
  v_target portal.semantic_entity%ROWTYPE;
  v_wf_name text;
  v_nodes jsonb := '[]'::jsonb;
  v_edges jsonb := '[]'::jsonb;
  v_output_bindings jsonb := '[]'::jsonb;
  v_input_bindings jsonb := '[]'::jsonb;
  v_scope_defaults jsonb := '[]'::jsonb;
  v_event_triggers jsonb := '[]'::jsonb;
  v_steps jsonb := '[]'::jsonb;
  v_order integer := 0;
  v_rel record;
  v_act record;
  v_attrs jsonb;
  v_target_attrs jsonb;
  v_omitted integer := 0;
  v_cycles_avoided integer := 0;
  v_visited integer[];
  v_rel_key text;
  v_tr text;
  v_tr_idx integer;
  v_branches jsonb;
  v_act_list jsonb := '[]'::jsonb;
  v_act_count integer := 0;
  v_act_item jsonb;
  v_act_idx integer;
  v_wait_event text;
  v_spec jsonb;
  v_spec_hash text;
  v_role_fp text;
  v_existing portal.semantic_guided_workflow%ROWTYPE;
  v_deploy jsonb;
  v_def_id bigint;
  v_ver_id bigint;
  v_reused boolean := false;
  v_plan jsonb;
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
  v_role_id := portal.fn_session_active_role_id(v_sess.session_id);

  IF portal.fn_semantic_namespace_is_platform(v_ns) AND NOT v_is_god THEN
    IF NOT EXISTS (
      SELECT 1
      FROM portal.sp_session_operator_nav_tree(p_session_token) nt
      WHERE nt.node_path = '/app/admin' OR nt.node_path LIKE '/app/admin/%'
    ) THEN
      PERFORM portal.fn_semantic_raise(
        'GS403', 'platform entity guided workflow requires God Architect or authorized admin role'
      );
    END IF;
  END IF;

  SELECT * INTO v_entity
  FROM portal.semantic_entity e
  WHERE e.namespace = v_ns AND e.code = v_code
  LIMIT 1;
  IF NOT FOUND THEN
    PERFORM portal.fn_semantic_raise('GS404', format('semantic entity %s.%s not found', v_ns, v_code));
  END IF;

  v_wf_name := format('guided.%s.%s', v_ns, v_code);
  v_visited := ARRAY[v_entity.id];

  -- Root SEQUENCE + correlationKey scope default.
  v_nodes := v_nodes || jsonb_build_array(
    jsonb_build_object('node_key', 'guided_root', 'node_type', 'SEQUENCE')
  );
  v_scope_defaults := v_scope_defaults || jsonb_build_array(
    jsonb_build_object(
      'node_key', 'guided_root',
      'var_name', 'correlationKey',
      'default_expr', '${var.executionScopeId}'
    )
  );

  -- G1 guard: exclude sensitivity='restricted' attributes.
  SELECT
    COALESCE(jsonb_agg(jsonb_build_object(
      'code', a.code,
      'columnName', a.column_name,
      'jsonType', a.json_type,
      'role', a.role,
      'sensitivity', a.sensitivity,
      'required', (a.role = 'key'),
      'displayName', initcap(replace(a.code, '_', ' '))
    ) ORDER BY (a.role <> 'key'), a.code), '[]'::jsonb),
    (SELECT count(*)::integer FROM portal.semantic_attribute ra
     WHERE ra.entity_id = v_entity.id AND ra.sensitivity = 'restricted')
  INTO v_attrs, v_omitted
  FROM portal.semantic_attribute a
  WHERE a.entity_id = v_entity.id
    AND a.sensitivity <> 'restricted';

  -- Step 1: Root entity form (direct ACTION if record_id supplied, else IF existing vs create).
  IF NULLIF(btrim(COALESCE(p_record_id, '')), '') IS NOT NULL THEN
    v_nodes := v_nodes || jsonb_build_array(jsonb_build_object(
      'node_key', format('step_root_%s', v_code),
      'node_type', 'ACTION',
      'action_name', 'workflow.guided.step',
      'input_template', jsonb_build_object(
        'tool', 'workflow.compute',
        'step_key', format('step_root_%s', v_code),
        'step_kind', 'entity_form',
        'entity_namespace', v_ns,
        'entity_code', v_code,
        'record_id', btrim(p_record_id)
      )
    ));
    v_output_bindings := v_output_bindings || jsonb_build_array(jsonb_build_object(
      'node_key', format('step_root_%s', v_code),
      'var_name', 'root_record_id',
      'source_kind', 'output_path',
      'source_json_path', '$.record_id'
    ));
    v_edges := v_edges || jsonb_build_array(jsonb_build_object(
      'parent_node_key', 'guided_root',
      'child_node_key', format('step_root_%s', v_code),
      'child_order', v_order,
      'branch_kind', 'SEQUENCE'
    ));
    v_order := v_order + 1;
    v_steps := v_steps || jsonb_build_array(jsonb_build_object(
      'stepKey', format('step_root_%s', v_code),
      'nodeKey', format('step_root_%s', v_code),
      'stepKind', 'entity_form',
      'title', format('Review or update %s', v_entity.display_name),
      'description', format('Confirm typed fields for %s.%s record %s.', v_ns, v_code, btrim(p_record_id)),
      'entityNamespace', v_ns,
      'entityCode', v_code,
      'depth', 0,
      'required', true,
      'attributes', v_attrs,
      'branches', '[]'::jsonb
    ));
  ELSE
    v_nodes := v_nodes || jsonb_build_array(
      jsonb_build_object(
        'node_key', format('if_root_%s', v_code),
        'node_type', 'IF',
        'condition_var', 'has_existing_record'
      ),
      jsonb_build_object(
        'node_key', format('step_update_%s', v_code),
        'node_type', 'ACTION',
        'action_name', 'workflow.guided.step',
        'input_template', jsonb_build_object(
          'tool', 'workflow.compute',
          'step_key', format('step_update_%s', v_code),
          'step_kind', 'entity_form',
          'entity_namespace', v_ns,
          'entity_code', v_code,
          'branch_choice', 'existing'
        )
      ),
      jsonb_build_object(
        'node_key', format('step_create_%s', v_code),
        'node_type', 'ACTION',
        'action_name', 'workflow.guided.step',
        'input_template', jsonb_build_object(
          'tool', 'workflow.compute',
          'step_key', format('step_create_%s', v_code),
          'step_kind', 'entity_form',
          'entity_namespace', v_ns,
          'entity_code', v_code,
          'branch_choice', 'create'
        )
      )
    );
    v_scope_defaults := v_scope_defaults || jsonb_build_array(jsonb_build_object(
      'node_key', format('if_root_%s', v_code),
      'var_name', 'has_existing_record',
      'default_expr', 'false'
    ));
    v_output_bindings := v_output_bindings || jsonb_build_array(
      jsonb_build_object('node_key', format('step_update_%s', v_code), 'var_name', 'root_record_id', 'source_kind', 'output_path', 'source_json_path', '$.record_id'),
      jsonb_build_object('node_key', format('step_create_%s', v_code), 'var_name', 'root_record_id', 'source_kind', 'output_path', 'source_json_path', '$.record_id')
    );
    v_edges := v_edges || jsonb_build_array(
      jsonb_build_object('parent_node_key', format('if_root_%s', v_code), 'child_node_key', format('step_update_%s', v_code), 'child_order', 0, 'branch_kind', 'THEN'),
      jsonb_build_object('parent_node_key', format('if_root_%s', v_code), 'child_node_key', format('step_create_%s', v_code), 'child_order', 0, 'branch_kind', 'ELSE'),
      jsonb_build_object('parent_node_key', 'guided_root', 'child_node_key', format('if_root_%s', v_code), 'child_order', v_order, 'branch_kind', 'SEQUENCE')
    );
    v_order := v_order + 1;
    v_steps := v_steps || jsonb_build_array(jsonb_build_object(
      'stepKey', format('step_create_%s', v_code),
      'nodeKey', format('if_root_%s', v_code),
      'stepKind', 'entity_form',
      'title', format('Create or select %s', v_entity.display_name),
      'description', format('Create a new %s or select an existing record.', v_entity.display_name),
      'entityNamespace', v_ns,
      'entityCode', v_code,
      'depth', 0,
      'required', true,
      'attributes', v_attrs,
      'branchVar', 'has_existing_record',
      'branches', jsonb_build_array(
        jsonb_build_object('optionKey', 'create', 'label', format('Create new %s', v_entity.display_name), 'caseValue', 0, 'nodeKey', format('step_create_%s', v_code), 'targetEntity', format('%s.%s', v_ns, v_code)),
        jsonb_build_object('optionKey', 'existing', 'label', format('Use existing %s', v_entity.display_name), 'caseValue', 1, 'nodeKey', format('step_update_%s', v_code), 'targetEntity', format('%s.%s', v_ns, v_code))
      )
    ));
  END IF;

  -- Step 2: Traverse outgoing & incoming child relations (depth <= v_max_depth, cycle-safe).
  IF v_max_depth >= 1 THEN
    FOR v_rel IN
      SELECT
        r.id,
        r.code,
        r.display_name,
        r.description,
        r.cardinality,
        r.min_card,
        r.max_card,
        r.is_hierarchical,
        r.source_attribute_code,
        r.target_attribute_code,
        r.navigation_role,
        r.allowed_transitions,
        r.target_entity_id AS resolved_target_id
      FROM portal.semantic_relation r
      WHERE r.source_entity_id = v_entity.id
      UNION ALL
      SELECT
        r.id,
        COALESCE(NULLIF(btrim(r.inverse_code), ''), se.code || '_items') AS code,
        se.display_name AS display_name,
        r.description,
        'one_to_many'::text AS cardinality,
        0 AS min_card,
        NULL::integer AS max_card,
        r.is_hierarchical,
        r.target_attribute_code AS source_attribute_code,
        r.source_attribute_code AS target_attribute_code,
        'child'::text AS navigation_role,
        r.allowed_transitions,
        r.source_entity_id AS resolved_target_id
      FROM portal.semantic_relation r
      JOIN portal.semantic_entity se ON se.id = r.source_entity_id
      WHERE r.target_entity_id = v_entity.id
        AND r.source_entity_id <> v_entity.id
        AND r.cardinality = 'many_to_one'
        AND NOT EXISTS (
          SELECT 1 FROM portal.semantic_relation ex
          WHERE ex.source_entity_id = v_entity.id
            AND ex.target_entity_id = r.source_entity_id
        )
      ORDER BY 11, 2, 13
    LOOP
      SELECT * INTO v_target FROM portal.semantic_entity e WHERE e.id = v_rel.resolved_target_id;
      CONTINUE WHEN NOT FOUND;

      -- Cycle & hierarchical self-loop guard.
      IF v_target.id = v_entity.id AND NOT COALESCE(v_rel.is_hierarchical, false) THEN
        v_cycles_avoided := v_cycles_avoided + 1;
        CONTINUE;
      END IF;
      IF v_target.id <> v_entity.id AND v_target.id = ANY (v_visited) THEN
        v_cycles_avoided := v_cycles_avoided + 1;
        CONTINUE;
      END IF;
      IF portal.fn_semantic_namespace_is_platform(v_target.namespace) AND NOT v_is_god THEN
        CONTINUE;
      END IF;

      v_visited := array_append(v_visited, v_target.id);
      v_rel_key := regexp_replace(lower(v_rel.code), '[^a-z0-9_]+', '_', 'g');

      SELECT
        COALESCE(jsonb_agg(jsonb_build_object(
          'code', a.code,
          'columnName', a.column_name,
          'jsonType', a.json_type,
          'role', a.role,
          'sensitivity', a.sensitivity,
          'required', (a.role = 'key'),
          'displayName', initcap(replace(a.code, '_', ' '))
        ) ORDER BY (a.role <> 'key'), a.code), '[]'::jsonb),
        v_omitted + (SELECT count(*)::integer FROM portal.semantic_attribute ra
                     WHERE ra.entity_id = v_target.id AND ra.sensitivity = 'restricted')
      INTO v_target_attrs, v_omitted
      FROM portal.semantic_attribute a
      WHERE a.entity_id = v_target.id
        AND a.sensitivity <> 'restricted';

      -- Case A: workflow_transition or allowed_transitions -> SWITCH or IF
      IF v_rel.navigation_role = 'workflow_transition'
         OR COALESCE(array_length(v_rel.allowed_transitions, 1), 0) > 0 THEN
        IF COALESCE(array_length(v_rel.allowed_transitions, 1), 0) >= 2 THEN
          v_nodes := v_nodes || jsonb_build_array(jsonb_build_object(
            'node_key', format('switch_rel_%s', v_rel_key),
            'node_type', 'SWITCH',
            'switch_var', format('transition_%s', v_rel_key)
          ));
          v_scope_defaults := v_scope_defaults || jsonb_build_array(jsonb_build_object(
            'node_key', format('switch_rel_%s', v_rel_key),
            'var_name', format('transition_%s', v_rel_key),
            'default_expr', '0'
          ));
          v_branches := '[]'::jsonb;
          v_tr_idx := 0;
          FOREACH v_tr IN ARRAY v_rel.allowed_transitions
          LOOP
            v_nodes := v_nodes || jsonb_build_array(jsonb_build_object(
              'node_key', format('step_tr_%s_%s', v_rel_key, v_tr_idx),
              'node_type', 'ACTION',
              'action_name', 'workflow.guided.step',
              'input_template', jsonb_build_object(
                'tool', 'workflow.compute',
                'step_key', format('step_tr_%s_%s', v_rel_key, v_tr_idx),
                'step_kind', 'branch_switch',
                'entity_namespace', v_target.namespace,
                'entity_code', v_target.code,
                'relation_code', v_rel.code,
                'branch_choice', v_tr
              )
            ));
            v_edges := v_edges || jsonb_build_array(jsonb_build_object(
              'parent_node_key', format('switch_rel_%s', v_rel_key),
              'child_node_key', format('step_tr_%s_%s', v_rel_key, v_tr_idx),
              'child_order', v_tr_idx,
              'branch_kind', 'CASE',
              'switch_case_value', v_tr_idx
            ));
            v_branches := v_branches || jsonb_build_array(jsonb_build_object(
              'optionKey', v_tr,
              'label', initcap(replace(v_tr, '_', ' ')),
              'caseValue', v_tr_idx,
              'nodeKey', format('step_tr_%s_%s', v_rel_key, v_tr_idx),
              'targetEntity', format('%s.%s', v_target.namespace, v_target.code),
              'transitionCode', v_tr
            ));
            v_tr_idx := v_tr_idx + 1;
          END LOOP;
          v_nodes := v_nodes || jsonb_build_array(jsonb_build_object(
            'node_key', format('skip_tr_%s', v_rel_key),
            'node_type', 'ACTION',
            'action_name', 'workflow.const_bool',
            'input_template', jsonb_build_object('tool', 'workflow.compute', 'value', false)
          ));
          v_edges := v_edges || jsonb_build_array(
            jsonb_build_object(
              'parent_node_key', format('switch_rel_%s', v_rel_key),
              'child_node_key', format('skip_tr_%s', v_rel_key),
              'child_order', v_tr_idx,
              'branch_kind', 'DEFAULT',
              'is_default', true
            ),
            jsonb_build_object(
              'parent_node_key', 'guided_root',
              'child_node_key', format('switch_rel_%s', v_rel_key),
              'child_order', v_order,
              'branch_kind', 'SEQUENCE'
            )
          );
          v_order := v_order + 1;
          v_steps := v_steps || jsonb_build_array(jsonb_build_object(
            'stepKey', format('switch_rel_%s', v_rel_key),
            'nodeKey', format('switch_rel_%s', v_rel_key),
            'stepKind', 'branch_switch',
            'title', format('Choose next path: %s', v_rel.display_name),
            'description', COALESCE(NULLIF(v_rel.description, ''), format('Select a valid transition to %s.', v_target.display_name)),
            'entityNamespace', v_target.namespace,
            'entityCode', v_target.code,
            'depth', 1,
            'required', (v_rel.min_card >= 1),
            'relationCode', v_rel.code,
            'cardinality', v_rel.cardinality,
            'navigationRole', v_rel.navigation_role,
            'targetEntity', format('%s.%s', v_target.namespace, v_target.code),
            'attributes', v_target_attrs,
            'branchVar', format('transition_%s', v_rel_key),
            'branches', v_branches
          ));
        ELSE
          v_tr := COALESCE(v_rel.allowed_transitions[1], v_rel.code);
          v_nodes := v_nodes || jsonb_build_array(
            jsonb_build_object('node_key', format('if_tr_%s', v_rel_key), 'node_type', 'IF', 'condition_var', format('do_%s', v_rel_key)),
            jsonb_build_object(
              'node_key', format('step_tr_%s', v_rel_key),
              'node_type', 'ACTION',
              'action_name', 'workflow.guided.step',
              'input_template', jsonb_build_object(
                'tool', 'workflow.compute',
                'step_key', format('step_tr_%s', v_rel_key),
                'step_kind', 'branch_if',
                'entity_namespace', v_target.namespace,
                'entity_code', v_target.code,
                'relation_code', v_rel.code,
                'branch_choice', v_tr
              )
            ),
            jsonb_build_object(
              'node_key', format('skip_tr_%s', v_rel_key),
              'node_type', 'ACTION',
              'action_name', 'workflow.const_bool',
              'input_template', jsonb_build_object('tool', 'workflow.compute', 'value', false)
            )
          );
          v_scope_defaults := v_scope_defaults || jsonb_build_array(jsonb_build_object(
            'node_key', format('if_tr_%s', v_rel_key),
            'var_name', format('do_%s', v_rel_key),
            'default_expr', CASE WHEN v_rel.min_card >= 1 THEN 'true' ELSE 'false' END
          ));
          v_edges := v_edges || jsonb_build_array(
            jsonb_build_object('parent_node_key', format('if_tr_%s', v_rel_key), 'child_node_key', format('step_tr_%s', v_rel_key), 'child_order', 0, 'branch_kind', 'THEN'),
            jsonb_build_object('parent_node_key', format('if_tr_%s', v_rel_key), 'child_node_key', format('skip_tr_%s', v_rel_key), 'child_order', 0, 'branch_kind', 'ELSE'),
            jsonb_build_object('parent_node_key', 'guided_root', 'child_node_key', format('if_tr_%s', v_rel_key), 'child_order', v_order, 'branch_kind', 'SEQUENCE')
          );
          v_order := v_order + 1;
          v_steps := v_steps || jsonb_build_array(jsonb_build_object(
            'stepKey', format('if_tr_%s', v_rel_key),
            'nodeKey', format('if_tr_%s', v_rel_key),
            'stepKind', 'branch_if',
            'title', format('Transition: %s', v_rel.display_name),
            'description', COALESCE(NULLIF(v_rel.description, ''), format('Optionally apply transition %s.', v_tr)),
            'entityNamespace', v_target.namespace,
            'entityCode', v_target.code,
            'depth', 1,
            'required', (v_rel.min_card >= 1),
            'relationCode', v_rel.code,
            'cardinality', v_rel.cardinality,
            'navigationRole', v_rel.navigation_role,
            'targetEntity', format('%s.%s', v_target.namespace, v_target.code),
            'attributes', v_target_attrs,
            'branchVar', format('do_%s', v_rel_key),
            'branches', jsonb_build_array(
              jsonb_build_object('optionKey', v_tr, 'label', initcap(replace(v_tr, '_', ' ')), 'caseValue', 1, 'nodeKey', format('step_tr_%s', v_rel_key), 'transitionCode', v_tr),
              jsonb_build_object('optionKey', 'skip', 'label', 'Skip transition', 'caseValue', 0, 'nodeKey', format('skip_tr_%s', v_rel_key))
            )
          ));
        END IF;

      -- Case B: one_to_many / many_to_many -> FOREACH
      ELSIF v_rel.cardinality IN ('one_to_many', 'many_to_many') OR COALESCE(v_rel.is_hierarchical, false) THEN
        v_nodes := v_nodes || jsonb_build_array(
          jsonb_build_object(
            'node_key', format('foreach_%s', v_rel_key),
            'node_type', 'FOREACH',
            'foreach_collection_var', format('items_%s', v_rel_key),
            'foreach_item_var', format('item_%s', v_target.code),
            'foreach_index_var', format('idx_%s', v_target.code),
            'foreach_parallel', false
          ),
          jsonb_build_object(
            'node_key', format('step_child_%s', v_rel_key),
            'node_type', 'ACTION',
            'action_name', 'workflow.guided.step',
            'input_template', jsonb_build_object(
              'tool', 'workflow.compute',
              'step_key', format('step_child_%s', v_rel_key),
              'step_kind', 'foreach_children',
              'entity_namespace', v_target.namespace,
              'entity_code', v_target.code,
              'relation_code', v_rel.code
            )
          )
        );
        v_scope_defaults := v_scope_defaults || jsonb_build_array(jsonb_build_object(
          'node_key', format('foreach_%s', v_rel_key),
          'var_name', format('items_%s', v_rel_key),
          'default_expr', '[]'
        ));
        v_input_bindings := v_input_bindings || jsonb_build_array(jsonb_build_object(
          'node_key', format('step_child_%s', v_rel_key),
          'target_json_path', '$.record_id',
          'source_expr', '${var.root_record_id}',
          'is_required', false
        ));
        v_edges := v_edges || jsonb_build_array(
          jsonb_build_object('parent_node_key', format('foreach_%s', v_rel_key), 'child_node_key', format('step_child_%s', v_rel_key), 'child_order', 0, 'branch_kind', 'BODY'),
          jsonb_build_object('parent_node_key', 'guided_root', 'child_node_key', format('foreach_%s', v_rel_key), 'child_order', v_order, 'branch_kind', 'SEQUENCE')
        );
        v_order := v_order + 1;
        v_steps := v_steps || jsonb_build_array(jsonb_build_object(
          'stepKey', format('foreach_%s', v_rel_key),
          'nodeKey', format('foreach_%s', v_rel_key),
          'stepKind', 'foreach_children',
          'title', format('Add %s (%s items)', v_rel.display_name, v_target.display_name),
          'description', COALESCE(NULLIF(v_rel.description, ''), format('Add one or more linked %s child records.', v_target.display_name)),
          'entityNamespace', v_target.namespace,
          'entityCode', v_target.code,
          'depth', 1,
          'required', (v_rel.min_card >= 1),
          'relationCode', v_rel.code,
          'cardinality', v_rel.cardinality,
          'navigationRole', v_rel.navigation_role,
          'isHierarchical', COALESCE(v_rel.is_hierarchical, false),
          'sourceAttributeCode', v_rel.source_attribute_code,
          'targetAttributeCode', v_rel.target_attribute_code,
          'targetEntity', format('%s.%s', v_target.namespace, v_target.code),
          'attributes', v_target_attrs,
          'collectionVar', format('items_%s', v_rel_key),
          'branches', '[]'::jsonb
        ));

      -- Case C: single relation link (many_to_one / one_to_one)
      ELSE
        v_nodes := v_nodes || jsonb_build_array(jsonb_build_object(
          'node_key', format('step_link_%s', v_rel_key),
          'node_type', 'ACTION',
          'action_name', 'workflow.guided.step',
          'input_template', jsonb_build_object(
            'tool', 'workflow.compute',
            'step_key', format('step_link_%s', v_rel_key),
            'step_kind', 'relation_link',
            'entity_namespace', v_target.namespace,
            'entity_code', v_target.code,
            'relation_code', v_rel.code
          )
        ));
        IF v_rel.min_card = 0 THEN
          v_nodes := v_nodes || jsonb_build_array(
            jsonb_build_object('node_key', format('if_link_%s', v_rel_key), 'node_type', 'IF', 'condition_var', format('link_%s', v_rel_key)),
            jsonb_build_object('node_key', format('skip_link_%s', v_rel_key), 'node_type', 'ACTION', 'action_name', 'workflow.const_bool', 'input_template', jsonb_build_object('tool', 'workflow.compute', 'value', false))
          );
          v_scope_defaults := v_scope_defaults || jsonb_build_array(jsonb_build_object(
            'node_key', format('if_link_%s', v_rel_key),
            'var_name', format('link_%s', v_rel_key),
            'default_expr', 'false'
          ));
          v_edges := v_edges || jsonb_build_array(
            jsonb_build_object('parent_node_key', format('if_link_%s', v_rel_key), 'child_node_key', format('step_link_%s', v_rel_key), 'child_order', 0, 'branch_kind', 'THEN'),
            jsonb_build_object('parent_node_key', format('if_link_%s', v_rel_key), 'child_node_key', format('skip_link_%s', v_rel_key), 'child_order', 0, 'branch_kind', 'ELSE'),
            jsonb_build_object('parent_node_key', 'guided_root', 'child_node_key', format('if_link_%s', v_rel_key), 'child_order', v_order, 'branch_kind', 'SEQUENCE')
          );
          v_branches := jsonb_build_array(
            jsonb_build_object('optionKey', 'link', 'label', format('Link %s', v_target.display_name), 'caseValue', 1, 'nodeKey', format('step_link_%s', v_rel_key), 'targetEntity', format('%s.%s', v_target.namespace, v_target.code)),
            jsonb_build_object('optionKey', 'skip', 'label', 'Skip for now', 'caseValue', 0, 'nodeKey', format('skip_link_%s', v_rel_key))
          );
        ELSE
          v_edges := v_edges || jsonb_build_array(jsonb_build_object(
            'parent_node_key', 'guided_root',
            'child_node_key', format('step_link_%s', v_rel_key),
            'child_order', v_order,
            'branch_kind', 'SEQUENCE'
          ));
          v_branches := '[]'::jsonb;
        END IF;
        v_order := v_order + 1;
        v_steps := v_steps || jsonb_build_array(jsonb_build_object(
          'stepKey', format('step_link_%s', v_rel_key),
          'nodeKey', CASE WHEN v_rel.min_card = 0 THEN format('if_link_%s', v_rel_key) ELSE format('step_link_%s', v_rel_key) END,
          'stepKind', 'relation_link',
          'title', format('Link %s (%s)', v_rel.display_name, v_target.display_name),
          'description', COALESCE(NULLIF(v_rel.description, ''), format('Select or create a linked %s.', v_target.display_name)),
          'entityNamespace', v_target.namespace,
          'entityCode', v_target.code,
          'depth', 1,
          'required', (v_rel.min_card >= 1),
          'relationCode', v_rel.code,
          'cardinality', v_rel.cardinality,
          'navigationRole', v_rel.navigation_role,
          'sourceAttributeCode', v_rel.source_attribute_code,
          'targetAttributeCode', v_rel.target_attribute_code,
          'targetEntity', format('%s.%s', v_target.namespace, v_target.code),
          'attributes', v_target_attrs,
          'branchVar', CASE WHEN v_rel.min_card = 0 THEN format('link_%s', v_rel_key) ELSE NULL END,
          'branches', v_branches
        ));
      END IF;
    END LOOP;
  END IF;

  -- Step 3: Permission-filtered entity-bound actions -> IF (1) or SWITCH (>=2) + WAIT_EVENT.
  FOR v_act IN
    SELECT *
    FROM portal.sp_session_list_semantic_action_bindings(p_session_token, v_entity.id)
    ORDER BY action_name
  LOOP
    v_act_list := v_act_list || jsonb_build_array(jsonb_build_object(
      'action_name', v_act.action_name,
      'method_name', v_act.method_name,
      'description', v_act.description,
      'step_up_required', COALESCE(v_act.step_up_required, false),
      'params_schema', COALESCE(v_act.params_schema, '{}'::jsonb)
    ));
  END LOOP;
  v_act_count := jsonb_array_length(v_act_list);

  IF v_act_count = 1 THEN
    v_act_item := v_act_list->0;
    v_wait_event := format('semantic.method.completed.%s', regexp_replace(lower(v_act_item->>'action_name'), '[^a-z0-9_]+', '_', 'g'));
    v_nodes := v_nodes || jsonb_build_array(
      jsonb_build_object('node_key', 'if_entity_action', 'node_type', 'IF', 'condition_var', 'run_entity_action'),
      jsonb_build_object('node_key', 'seq_entity_action', 'node_type', 'SEQUENCE'),
      jsonb_build_object('node_key', 'act_entity_0', 'node_type', 'ACTION', 'action_name', v_act_item->>'action_name', 'input_template', '{}'::jsonb),
      jsonb_build_object('node_key', 'wait_entity_0', 'node_type', 'WAIT_EVENT', 'wait_event_type', v_wait_event, 'wait_correlation_var', 'correlationKey'),
      jsonb_build_object('node_key', 'skip_entity_action', 'node_type', 'ACTION', 'action_name', 'workflow.const_bool', 'input_template', jsonb_build_object('tool', 'workflow.compute', 'value', false))
    );
    v_scope_defaults := v_scope_defaults || jsonb_build_array(jsonb_build_object('node_key', 'if_entity_action', 'var_name', 'run_entity_action', 'default_expr', 'true'));
    v_edges := v_edges || jsonb_build_array(
      jsonb_build_object('parent_node_key', 'seq_entity_action', 'child_node_key', 'act_entity_0', 'child_order', 0, 'branch_kind', 'SEQUENCE'),
      jsonb_build_object('parent_node_key', 'seq_entity_action', 'child_node_key', 'wait_entity_0', 'child_order', 1, 'branch_kind', 'SEQUENCE'),
      jsonb_build_object('parent_node_key', 'if_entity_action', 'child_node_key', 'seq_entity_action', 'child_order', 0, 'branch_kind', 'THEN'),
      jsonb_build_object('parent_node_key', 'if_entity_action', 'child_node_key', 'skip_entity_action', 'child_order', 0, 'branch_kind', 'ELSE'),
      jsonb_build_object('parent_node_key', 'guided_root', 'child_node_key', 'if_entity_action', 'child_order', v_order, 'branch_kind', 'SEQUENCE')
    );
    v_event_triggers := v_event_triggers || jsonb_build_array(jsonb_build_object('event', v_wait_event, 'mode', 'signal_wait', 'enabled', true));
    v_steps := v_steps || jsonb_build_array(
      jsonb_build_object(
        'stepKey', 'if_entity_action',
        'nodeKey', 'if_entity_action',
        'stepKind', 'action_invoke',
        'title', format('Run action: %s', initcap(replace(v_act_item->>'method_name', '_', ' '))),
        'description', COALESCE(NULLIF(v_act_item->>'description', ''), format('Invoke %s.', v_act_item->>'action_name')),
        'entityNamespace', v_ns,
        'entityCode', v_code,
        'depth', 0,
        'required', false,
        'actionName', v_act_item->>'action_name',
        'methodName', v_act_item->>'method_name',
        'paramsSchema', v_act_item->'params_schema',
        'stepUpRequired', (v_act_item->>'step_up_required')::boolean,
        'waitEventType', v_wait_event,
        'branchVar', 'run_entity_action',
        'branches', jsonb_build_array(
          jsonb_build_object('optionKey', v_act_item->>'action_name', 'label', initcap(replace(v_act_item->>'method_name', '_', ' ')), 'caseValue', 1, 'nodeKey', 'seq_entity_action', 'actionName', v_act_item->>'action_name'),
          jsonb_build_object('optionKey', 'skip', 'label', 'Skip action', 'caseValue', 0, 'nodeKey', 'skip_entity_action')
        )
      ),
      jsonb_build_object(
        'stepKey', 'wait_entity_0',
        'nodeKey', 'wait_entity_0',
        'stepKind', 'wait_event',
        'title', format('Await %s completion', initcap(replace(v_act_item->>'method_name', '_', ' '))),
        'description', format('Waiting for asynchronous completion event %s.', v_wait_event),
        'entityNamespace', v_ns,
        'entityCode', v_code,
        'depth', 0,
        'required', true,
        'actionName', v_act_item->>'action_name',
        'methodName', v_act_item->>'method_name',
        'waitEventType', v_wait_event,
        'waitCorrelationVar', 'correlationKey',
        'branches', '[]'::jsonb
      )
    );
  ELSIF v_act_count >= 2 THEN
    v_nodes := v_nodes || jsonb_build_array(jsonb_build_object(
      'node_key', 'switch_entity_action',
      'node_type', 'SWITCH',
      'switch_var', 'action_choice'
    ));
    v_scope_defaults := v_scope_defaults || jsonb_build_array(jsonb_build_object(
      'node_key', 'switch_entity_action',
      'var_name', 'action_choice',
      'default_expr', '0'
    ));
    v_branches := '[]'::jsonb;
    FOR v_act_idx IN 0..(v_act_count - 1)
    LOOP
      v_act_item := v_act_list->v_act_idx;
      v_wait_event := format('semantic.method.completed.%s', regexp_replace(lower(v_act_item->>'action_name'), '[^a-z0-9_]+', '_', 'g'));
      v_nodes := v_nodes || jsonb_build_array(
        jsonb_build_object('node_key', format('seq_act_%s', v_act_idx), 'node_type', 'SEQUENCE'),
        jsonb_build_object('node_key', format('act_entity_%s', v_act_idx), 'node_type', 'ACTION', 'action_name', v_act_item->>'action_name', 'input_template', '{}'::jsonb),
        jsonb_build_object('node_key', format('wait_entity_%s', v_act_idx), 'node_type', 'WAIT_EVENT', 'wait_event_type', v_wait_event, 'wait_correlation_var', 'correlationKey')
      );
      v_edges := v_edges || jsonb_build_array(
        jsonb_build_object('parent_node_key', format('seq_act_%s', v_act_idx), 'child_node_key', format('act_entity_%s', v_act_idx), 'child_order', 0, 'branch_kind', 'SEQUENCE'),
        jsonb_build_object('parent_node_key', format('seq_act_%s', v_act_idx), 'child_node_key', format('wait_entity_%s', v_act_idx), 'child_order', 1, 'branch_kind', 'SEQUENCE'),
        jsonb_build_object('parent_node_key', 'switch_entity_action', 'child_node_key', format('seq_act_%s', v_act_idx), 'child_order', v_act_idx, 'branch_kind', 'CASE', 'switch_case_value', v_act_idx)
      );
      v_event_triggers := v_event_triggers || jsonb_build_array(jsonb_build_object('event', v_wait_event, 'mode', 'signal_wait', 'enabled', true));
      v_branches := v_branches || jsonb_build_array(jsonb_build_object(
        'optionKey', v_act_item->>'action_name',
        'label', initcap(replace(v_act_item->>'method_name', '_', ' ')),
        'caseValue', v_act_idx,
        'nodeKey', format('seq_act_%s', v_act_idx),
        'actionName', v_act_item->>'action_name',
        'description', v_act_item->>'description',
        'stepUpRequired', (v_act_item->>'step_up_required')::boolean
      ));
    END LOOP;
    v_nodes := v_nodes || jsonb_build_array(jsonb_build_object(
      'node_key', 'skip_entity_action_default',
      'node_type', 'ACTION',
      'action_name', 'workflow.const_bool',
      'input_template', jsonb_build_object('tool', 'workflow.compute', 'value', false)
    ));
    v_edges := v_edges || jsonb_build_array(
      jsonb_build_object('parent_node_key', 'switch_entity_action', 'child_node_key', 'skip_entity_action_default', 'child_order', v_act_count, 'branch_kind', 'DEFAULT', 'is_default', true),
      jsonb_build_object('parent_node_key', 'guided_root', 'child_node_key', 'switch_entity_action', 'child_order', v_order, 'branch_kind', 'SEQUENCE')
    );
    v_steps := v_steps || jsonb_build_array(jsonb_build_object(
      'stepKey', 'switch_entity_action',
      'nodeKey', 'switch_entity_action',
      'stepKind', 'branch_switch',
      'title', format('Choose action for %s', v_entity.display_name),
      'description', format('Select one of %s permitted actions bound to %s.', v_act_count, v_entity.display_name),
      'entityNamespace', v_ns,
      'entityCode', v_code,
      'depth', 0,
      'required', false,
      'branchVar', 'action_choice',
      'branches', v_branches
    ));
  END IF;

  v_spec := jsonb_build_object(
    'name', v_wf_name,
    'description', format('Auto-generated guided workflow for %s (%s.%s)', v_entity.display_name, v_ns, v_code),
    'version_major', 1,
    'version_minor', 0,
    'is_active', true,
    'root_node_key', 'guided_root',
    'nodes', v_nodes,
    'edges', v_edges,
    'input_bindings', v_input_bindings,
    'output_bindings', v_output_bindings,
    'scope_defaults', v_scope_defaults,
    'event_triggers', v_event_triggers
  );
  v_spec_hash := encode(wf.wf_sha256_text(v_spec::text), 'hex');
  v_spec := v_spec || jsonb_build_object(
    'description', format('Auto-generated guided workflow for %s (%s.%s) [spec_hash=%s]', v_entity.display_name, v_ns, v_code, left(v_spec_hash, 16))
  );

  v_plan := jsonb_build_object(
    'workflowName', v_wf_name,
    'entityNamespace', v_ns,
    'entityCode', v_code,
    'entityDisplayName', v_entity.display_name,
    'recordId', NULLIF(btrim(COALESCE(p_record_id, '')), ''),
    'maxDepth', v_max_depth,
    'specHash', v_spec_hash,
    'cyclesAvoided', v_cycles_avoided,
    'restrictedAttributesOmitted', v_omitted,
    'filteredActionsCount', 0,
    'steps', v_steps
  );

  v_role_fp := format('role:%s', COALESCE(v_role_id::text, 'none'));

  SELECT * INTO v_existing
  FROM portal.semantic_guided_workflow gw
  WHERE gw.namespace = v_ns
    AND gw.entity_code = v_code
    AND gw.role_fingerprint = v_role_fp
  LIMIT 1;

  IF FOUND AND v_existing.spec_hash = v_spec_hash THEN
    v_def_id := v_existing.workflow_def_id;
    v_ver_id := v_existing.workflow_version_id;
    v_reused := true;
  ELSE
    v_deploy := wf.wf_repo_deploy_workflow_graph(v_spec, true);
    v_def_id := (v_deploy->>'workflow_def_id')::bigint;
    v_ver_id := (v_deploy->>'workflow_version_id')::bigint;
    UPDATE wf.workflow_def SET source = 'portal' WHERE id = v_def_id;

    INSERT INTO portal.semantic_guided_workflow (
      namespace, entity_code, role_fingerprint, workflow_def_id, workflow_version_id, spec_hash, plan_json, updated_at_utc
    ) VALUES (
      v_ns, v_code, v_role_fp, v_def_id, v_ver_id, v_spec_hash, v_plan, v_now
    )
    ON CONFLICT (namespace, entity_code, role_fingerprint) DO UPDATE SET
      workflow_def_id = EXCLUDED.workflow_def_id,
      workflow_version_id = EXCLUDED.workflow_version_id,
      spec_hash = EXCLUDED.spec_hash,
      plan_json = EXCLUDED.plan_json,
      updated_at_utc = EXCLUDED.updated_at_utc;
  END IF;

  PERFORM portal.fn_record_editor_audit(
    v_sess.session_id,
    v_sess.user_id,
    v_sess.active_scope_id,
    'semantic_guided_workflow',
    CASE WHEN v_reused THEN 'reuse' ELSE 'generate' END,
    format('%s.%s', v_ns, v_code),
    jsonb_build_object(
      'workflow_def_id', v_def_id,
      'workflow_version_id', v_ver_id,
      'spec_hash', v_spec_hash,
      'reused', v_reused,
      'generated_at_utc', to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )
  );

  RETURN jsonb_build_object(
    'workflow_def_id', v_def_id,
    'workflow_version_id', v_ver_id,
    'workflow_name', v_wf_name,
    'spec_hash', v_spec_hash,
    'reused', v_reused,
    'spec', v_spec,
    'plan', v_plan
  );
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_start_guided_workflow(
  p_session_token text,
  p_namespace text,
  p_entity_code text,
  p_record_id text DEFAULT NULL,
  p_initial_values jsonb DEFAULT '{}'::jsonb,
  p_max_depth integer DEFAULT 3
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, wf, "RBAC", pg_temp
AS $$
DECLARE
  v_sess record;
  v_gen jsonb;
  v_entity_id integer;
  v_org_id integer;
  v_restricted_key text;
  v_ver_id bigint;
  v_inst_id bigint;
  v_ctx jsonb;
  v_now timestamptz := now();
  v_snapshot jsonb;
BEGIN
  SELECT * INTO v_sess FROM portal.fn_session_resolve(p_session_token) LIMIT 1;
  IF v_sess.session_id IS NULL OR COALESCE(v_sess.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;
  IF NOT portal.fn_session_has_active_role_selected(v_sess.session_id) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'portal active role required');
  END IF;

  v_gen := portal.sp_session_generate_guided_workflow(
    p_session_token, p_namespace, p_entity_code, p_record_id, p_max_depth
  );

  SELECT e.id INTO v_entity_id
  FROM portal.semantic_entity e
  WHERE e.namespace = portal.fn_semantic_ident(p_namespace, 'namespace')
    AND e.code = portal.fn_semantic_ident(p_entity_code, 'entity code')
  LIMIT 1;

  -- G1 guard: block plaintext writes to restricted attributes.
  IF p_initial_values IS NOT NULL AND jsonb_typeof(p_initial_values) = 'object' THEN
    SELECT a.code INTO v_restricted_key
    FROM portal.semantic_attribute a
    WHERE a.entity_id = v_entity_id
      AND a.sensitivity = 'restricted'
      AND (p_initial_values ? a.code OR p_initial_values ? a.column_name)
    LIMIT 1;
    IF v_restricted_key IS NOT NULL THEN
      PERFORM portal.fn_semantic_raise(
        'GS403',
        format('restricted attribute %s cannot be passed to guided workflow in plaintext', v_restricted_key)
      );
    END IF;
  END IF;

  SELECT s."OrganizationID" INTO v_org_id
  FROM "RBAC"."Scopes" s
  WHERE s."ScopeID" = v_sess.active_scope_id
  LIMIT 1;

  v_ver_id := (v_gen->>'workflow_version_id')::bigint;
  v_ctx := jsonb_strip_nulls(jsonb_build_object(
    'entityNamespace', portal.fn_semantic_ident(p_namespace, 'namespace'),
    'entityCode', portal.fn_semantic_ident(p_entity_code, 'entity code'),
    'recordId', NULLIF(btrim(COALESCE(p_record_id, '')), ''),
    'has_existing_record', (NULLIF(btrim(COALESCE(p_record_id, '')), '') IS NOT NULL),
    'scopeId', v_sess.active_scope_id,
    'organizationId', v_org_id,
    'startedByUserId', v_sess.user_id,
    'startedAtUtc', to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  )) || COALESCE(p_initial_values, '{}'::jsonb);

  SELECT created.id INTO v_inst_id
  FROM wf.wf_repo_create_workflow_instance(v_ver_id, v_ctx) AS created;

  CALL wf.wf_repo_upsert_instance_extension(
    v_inst_id,
    'platform.guided_workflow',
    jsonb_strip_nulls(jsonb_build_object(
      'scope_id', v_sess.active_scope_id,
      'organization_id', v_org_id,
      'entity_id', v_entity_id,
      'entity_namespace', portal.fn_semantic_ident(p_namespace, 'namespace'),
      'entity_code', portal.fn_semantic_ident(p_entity_code, 'entity code'),
      'record_id', NULLIF(btrim(COALESCE(p_record_id, '')), ''),
      'started_by_user_id', v_sess.user_id,
      'spec_hash', v_gen->>'spec_hash',
      'plan', v_gen->'plan',
      'started_at_utc', to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    ))
  );

  CALL wf.sp_start_workflow_instance(v_inst_id);

  PERFORM portal.fn_record_editor_audit(
    v_sess.session_id,
    v_sess.user_id,
    v_sess.active_scope_id,
    'semantic_guided_workflow',
    'start',
    v_inst_id::text,
    jsonb_build_object(
      'workflow_version_id', v_ver_id,
      'entity_namespace', portal.fn_semantic_ident(p_namespace, 'namespace'),
      'entity_code', portal.fn_semantic_ident(p_entity_code, 'entity code'),
      'record_id', NULLIF(btrim(COALESCE(p_record_id, '')), '')
    )
  );

  v_snapshot := portal.sp_session_get_workflow_realtime_snapshot(p_session_token, v_inst_id);

  RETURN jsonb_build_object(
    'workflow_def_id', (v_gen->>'workflow_def_id')::bigint,
    'workflow_version_id', v_ver_id,
    'workflow_instance_id', v_inst_id,
    'workflow_name', v_gen->>'workflow_name',
    'spec_hash', v_gen->>'spec_hash',
    'reused', (v_gen->>'reused')::boolean,
    'plan', v_gen->'plan',
    'snapshot', v_snapshot
  );
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_get_guided_workflow_instance(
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
  v_snapshot jsonb;
BEGIN
  SELECT * INTO v_ctx
  FROM portal.fn_guided_instance_assert_scope(p_session_token, p_workflow_instance_id)
  LIMIT 1;

  v_snapshot := portal.sp_session_get_workflow_realtime_snapshot(p_session_token, p_workflow_instance_id);
  RETURN jsonb_build_object(
    'workflow_instance_id', p_workflow_instance_id,
    'plan', v_ctx.extension_json->'plan',
    'snapshot', v_snapshot
  );
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_advance_guided_workflow_step(
  p_session_token text,
  p_workflow_instance_id bigint,
  p_step_key text,
  p_node_key text DEFAULT NULL,
  p_payload jsonb DEFAULT '{}'::jsonb,
  p_branch_var text DEFAULT NULL,
  p_branch_value jsonb DEFAULT NULL,
  p_signal_event_type text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, wf, "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_restricted_key text;
  v_ne_id bigint;
  v_corr_key text;
  v_payload jsonb := COALESCE(p_payload, '{}'::jsonb);
  v_now timestamptz := now();
  v_snapshot jsonb;
BEGIN
  SELECT * INTO v_ctx
  FROM portal.fn_guided_instance_assert_scope(p_session_token, p_workflow_instance_id)
  LIMIT 1;

  -- G1 guard: block plaintext writes to restricted attributes in step payload.
  IF v_ctx.entity_id IS NOT NULL AND jsonb_typeof(v_payload) = 'object' THEN
    SELECT a.code INTO v_restricted_key
    FROM portal.semantic_attribute a
    WHERE a.entity_id = v_ctx.entity_id
      AND a.sensitivity = 'restricted'
      AND (v_payload ? a.code OR v_payload ? a.column_name)
    LIMIT 1;
    IF v_restricted_key IS NOT NULL THEN
      PERFORM portal.fn_semantic_raise(
        'GS403',
        format('restricted attribute %s cannot be submitted in plaintext', v_restricted_key)
      );
    END IF;
  END IF;

  -- Apply branch decision or collection variable to instance root scope before advancing.
  IF NULLIF(btrim(COALESCE(p_branch_var, '')), '') IS NOT NULL AND p_branch_value IS NOT NULL THEN
    CALL wf.wf_set_scope_variable(
      p_workflow_instance_id, 0, btrim(p_branch_var), p_branch_value::text
    );
  END IF;

  IF NULLIF(btrim(COALESCE(v_payload->>'record_id', '')), '') IS NOT NULL THEN
    CALL wf.wf_set_scope_variable(
      p_workflow_instance_id, 0, 'root_record_id', to_jsonb(btrim(v_payload->>'record_id'))::text
    );
  END IF;

  -- Signal a parked WAIT_EVENT node if requested.
  IF NULLIF(btrim(COALESCE(p_signal_event_type, '')), '') IS NOT NULL THEN
    v_corr_key := wf.wf_event_scope_text(p_workflow_instance_id, 0, 'correlationKey');
    CALL wf.sp_signal_wait(
      btrim(p_signal_event_type),
      v_corr_key,
      v_payload,
      p_workflow_instance_id
    );
  ELSE
    -- Complete the matching READY/RUNNING node execution.
    SELECT ne.id INTO v_ne_id
    FROM wf.node_execution ne
    JOIN wf.workflow_node wn ON wn.id = ne.workflow_node_id
    WHERE ne.workflow_instance_id = p_workflow_instance_id
      AND ne.status IN ('READY', 'RUNNING')
      AND (
        wn.node_key = p_step_key
        OR (p_node_key IS NOT NULL AND wn.node_key = p_node_key)
        OR wn.node_type = 'ACTION'
      )
    ORDER BY
      CASE WHEN wn.node_key = p_step_key THEN 0
           WHEN p_node_key IS NOT NULL AND wn.node_key = p_node_key THEN 1
           ELSE 2 END,
      ne.id
    LIMIT 1;

    IF v_ne_id IS NOT NULL THEN
      UPDATE wf.node_execution
      SET status = 'SUCCEEDED',
          result_code = 0,
          output_json = v_payload || jsonb_build_object(
            'step_key', p_step_key,
            'completed_at_utc', to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ),
          ended_at_utc = v_now
      WHERE id = v_ne_id AND status IN ('READY', 'RUNNING');

      IF FOUND THEN
        CALL wf.wf_engine_on_action_complete(v_ne_id, 0, v_payload);
      END IF;
    END IF;
  END IF;

  PERFORM portal.fn_record_editor_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'semantic_guided_workflow',
    'advance_step',
    p_workflow_instance_id::text,
    jsonb_strip_nulls(jsonb_build_object(
      'step_key', p_step_key,
      'node_key', p_node_key,
      'branch_var', p_branch_var,
      'signal_event_type', p_signal_event_type,
      'advanced_at_utc', to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    ))
  );

  v_snapshot := portal.sp_session_get_workflow_realtime_snapshot(p_session_token, p_workflow_instance_id);
  RETURN jsonb_build_object(
    'workflow_instance_id', p_workflow_instance_id,
    'plan', v_ctx.extension_json->'plan',
    'snapshot', v_snapshot
  );
END;
$$;
