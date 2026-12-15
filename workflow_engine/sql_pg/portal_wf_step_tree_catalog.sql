/*
  Workflow step node types for the generic tree editor (workflow/… Meta classes, not portal/).
  Each engine node_type maps to workflow/WfStep<node_type>. Child rules are hierarchical MetaLinks
  with branch_kind and cardinality; the same child-types API as NavTree serves the workflow editor.

  Idempotent: portal.sp_wf_step_tree_ensure_catalog().
  Applied via seed_portal_wf_step_tree.sql (population path), not apply_schema.sh DDL-only files.
*/

CREATE OR REPLACE FUNCTION portal.sp_wf_step_tree_ensure_catalog()
RETURNS void
LANGUAGE plpgsql
SET search_path = portal, "Meta", wf, pg_temp
AS $$
DECLARE
  v_base_id int;
  v_class_id int;
  v_target int;
  v_text bigint;
  v_int bigint;
  v_types text[] := ARRAY[
    'ACTION', 'SEQUENCE', 'PARALLEL', 'IF', 'SWITCH', 'REPEAT', 'WHILE', 'FOREACH', 'WAIT_EVENT', 'SCHEDULE'
  ];
  v_type text;
  v_name text;
BEGIN
  SELECT c."ID" INTO v_base_id FROM "Meta"."Classes" c WHERE c."Name" = 'workflow/WfStep';
  IF v_base_id IS NULL THEN
    INSERT INTO "Meta"."Classes" ("Name", "IsAbstract")
    VALUES ('workflow/WfStep', true)
    RETURNING "ID" INTO v_base_id;
  ELSE
    UPDATE "Meta"."Classes" SET "IsAbstract" = true WHERE "ID" = v_base_id AND NOT "IsAbstract";
  END IF;

  FOREACH v_type IN ARRAY v_types LOOP
    v_name := 'workflow/WfStep' || v_type;
    SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = v_name;
    IF v_class_id IS NULL THEN
      INSERT INTO "Meta"."Classes" ("Name", "ParentID", "IsAbstract")
      VALUES (v_name, v_base_id, false)
      RETURNING "ID" INTO v_class_id;
    END IF;
  END LOOP;

  v_target := v_base_id;

  /* SEQUENCE / PARALLEL: any step under SEQUENCE branch */
  FOREACH v_type IN ARRAY ARRAY['SEQUENCE', 'PARALLEL'] LOOP
    SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'workflow/WfStep' || v_type;
    INSERT INTO "Meta"."MetaLinks" ("ClassID", "Name", "TargetClassID", "MinCard", "MaxCard", "IsHierarchical", branch_kind)
    SELECT v_class_id, 'Step', v_target, 0, NULL, true, 'SEQUENCE'
    WHERE NOT EXISTS (
      SELECT 1 FROM "Meta"."MetaLinks" ml
      WHERE ml."ClassID" = v_class_id AND ml."Name" = 'Step' AND ml.branch_kind = 'SEQUENCE'
    );
  END LOOP;

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'workflow/WfStepIF';
  INSERT INTO "Meta"."MetaLinks" ("ClassID", "Name", "TargetClassID", "MinCard", "MaxCard", "IsHierarchical", branch_kind)
  SELECT v_class_id, 'ThenBranch', v_target, 1, 1, true, 'THEN'
  WHERE NOT EXISTS (
    SELECT 1 FROM "Meta"."MetaLinks" ml WHERE ml."ClassID" = v_class_id AND ml.branch_kind = 'THEN'
  );
  INSERT INTO "Meta"."MetaLinks" ("ClassID", "Name", "TargetClassID", "MinCard", "MaxCard", "IsHierarchical", branch_kind)
  SELECT v_class_id, 'ElseBranch', v_target, 0, 1, true, 'ELSE'
  WHERE NOT EXISTS (
    SELECT 1 FROM "Meta"."MetaLinks" ml WHERE ml."ClassID" = v_class_id AND ml.branch_kind = 'ELSE'
  );

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'workflow/WfStepSWITCH';
  INSERT INTO "Meta"."MetaLinks" ("ClassID", "Name", "TargetClassID", "MinCard", "MaxCard", "IsHierarchical", branch_kind)
  SELECT v_class_id, 'CaseBranch', v_target, 0, NULL, true, 'CASE'
  WHERE NOT EXISTS (
    SELECT 1 FROM "Meta"."MetaLinks" ml WHERE ml."ClassID" = v_class_id AND ml.branch_kind = 'CASE'
  );
  INSERT INTO "Meta"."MetaLinks" ("ClassID", "Name", "TargetClassID", "MinCard", "MaxCard", "IsHierarchical", branch_kind)
  SELECT v_class_id, 'DefaultBranch', v_target, 0, 1, true, 'DEFAULT'
  WHERE NOT EXISTS (
    SELECT 1 FROM "Meta"."MetaLinks" ml WHERE ml."ClassID" = v_class_id AND ml.branch_kind = 'DEFAULT'
  );

  FOREACH v_type IN ARRAY ARRAY['REPEAT', 'WHILE', 'FOREACH'] LOOP
    SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'workflow/WfStep' || v_type;
    INSERT INTO "Meta"."MetaLinks" ("ClassID", "Name", "TargetClassID", "MinCard", "MaxCard", "IsHierarchical", branch_kind)
    SELECT v_class_id, 'Body', v_target, 1, 1, true, 'BODY'
    WHERE NOT EXISTS (
      SELECT 1 FROM "Meta"."MetaLinks" ml WHERE ml."ClassID" = v_class_id AND ml.branch_kind = 'BODY'
    );
  END LOOP;

  INSERT INTO wf.data_type (name, version, status, kind, schema_json, content_hash)
  SELECT 'workflow/Wf/Text', '1.0', 'published', 'string', '{"type":"string","maxLength":2048}'::jsonb,
         md5('{"type":"string","maxLength":2048}')
  WHERE NOT EXISTS (SELECT 1 FROM wf.data_type t WHERE t.name = 'workflow/Wf/Text' AND t.version = '1.0');

  INSERT INTO wf.data_type (name, version, status, kind, schema_json, content_hash)
  SELECT 'workflow/Wf/Integer', '1.0', 'published', 'int', '{"type":"integer"}'::jsonb, md5('{"type":"integer"}')
  WHERE NOT EXISTS (SELECT 1 FROM wf.data_type t WHERE t.name = 'workflow/Wf/Integer' AND t.version = '1.0');

  SELECT id INTO v_text FROM wf.data_type WHERE name = 'workflow/Wf/Text' AND version = '1.0';
  SELECT id INTO v_int FROM wf.data_type WHERE name = 'workflow/Wf/Integer' AND version = '1.0';

  IF v_text IS NOT NULL THEN
    SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'workflow/WfStepIF';
    IF v_class_id IS NOT NULL THEN
      INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
      SELECT v_class_id, f.name, f.type_id, f.req, f.descr
      FROM (VALUES
        ('condition_var', v_text, true, 'Condition expression or result variable'),
        ('condition_ref_node_key', v_text, false, 'Upstream node key supplying the condition value')
      ) AS f(name, type_id, req, descr)
      WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class_id AND x."Name" = f.name);
    END IF;

    SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'workflow/WfStepWHILE';
    IF v_class_id IS NOT NULL THEN
      INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
      SELECT v_class_id, f.name, f.type_id, f.req, f.descr
      FROM (VALUES
        ('condition_var', v_text, true, 'Loop condition expression or result variable'),
        ('condition_ref_node_key', v_text, false, 'Upstream node key supplying the condition value')
      ) AS f(name, type_id, req, descr)
      WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class_id AND x."Name" = f.name);
    END IF;

    SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'workflow/WfStepACTION';
    IF v_class_id IS NOT NULL THEN
      INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
      SELECT v_class_id, 'action_name', v_text, true, 'Registered workflow action name'
      WHERE NOT EXISTS (
        SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class_id AND x."Name" = 'action_name'
      );
    END IF;

    SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'workflow/WfStepSWITCH';
    IF v_class_id IS NOT NULL THEN
      INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
      SELECT v_class_id, f.name, f.type_id, f.req, f.descr
      FROM (VALUES
        ('switch_var', v_text, true, 'Switch expression or result variable'),
        ('switch_ref_node_key', v_text, false, 'Upstream node key supplying the switch value')
      ) AS f(name, type_id, req, descr)
      WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class_id AND x."Name" = f.name);
    END IF;

    SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'workflow/WfStepWAIT_EVENT';
    IF v_class_id IS NOT NULL THEN
      INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
      SELECT v_class_id, f.name, f.type_id, f.req, f.descr
      FROM (VALUES
        ('wait_event_type', v_text, true, 'Event type to wait for'),
        ('wait_correlation_var', v_text, false, 'Correlation id expression')
      ) AS f(name, type_id, req, descr)
      WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class_id AND x."Name" = f.name);
    END IF;

    SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'workflow/WfStepFOREACH';
    IF v_class_id IS NOT NULL THEN
      INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
      SELECT v_class_id, f.name, f.type_id, f.req, f.descr
      FROM (VALUES
        ('foreach_collection_var', v_text, true, 'Collection variable to iterate'),
        ('foreach_item_var', v_text, false, 'Per-item binding variable'),
        ('foreach_index_var', v_text, false, 'Per-item index variable')
      ) AS f(name, type_id, req, descr)
      WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class_id AND x."Name" = f.name);
    END IF;
  END IF;

  IF v_int IS NOT NULL THEN
    SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'workflow/WfStepREPEAT';
    IF v_class_id IS NOT NULL THEN
      INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
      SELECT v_class_id, 'repeat_count', v_int, true, 'Number of iterations'
      WHERE NOT EXISTS (
        SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class_id AND x."Name" = 'repeat_count'
      );
    END IF;

    SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'workflow/WfStepSCHEDULE';
    IF v_class_id IS NOT NULL THEN
      INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
      SELECT v_class_id, 'schedule_interval_seconds', v_int, true, 'Interval between scheduled runs (seconds)'
      WHERE NOT EXISTS (
        SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class_id AND x."Name" = 'schedule_interval_seconds'
      );
    END IF;
  END IF;

  PERFORM "Meta".sp_backfill_all_class_hierarchies();
END;
$$;

CREATE OR REPLACE FUNCTION portal.fn_wf_step_meta_class_name(p_node_type text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT 'workflow/WfStep' || upper(trim(COALESCE(p_node_type, '')));
$$;