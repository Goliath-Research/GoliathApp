/*
  Dashboard layout node types for the generic tree editor (dashboard/… Meta classes).
  Child rules are hierarchical MetaLinks with cardinality; branch_kind stays NULL.

  Idempotent: portal.sp_dashboard_tree_ensure_catalog().
*/

CREATE OR REPLACE FUNCTION portal.sp_dashboard_tree_ensure_catalog()
RETURNS void
LANGUAGE plpgsql
SET search_path = portal, "Meta", wf, pg_temp
AS $$
DECLARE
  v_base_id int;
  v_class_id int;
  v_text bigint;
  v_long bigint;
  v_int bigint;
  v_bool bigint;
  v_types text[] := ARRAY[
    'Root', 'Filters', 'Filter', 'Section', 'Tabs', 'Tab', 'Row',
    'ViewWidget', 'ChartWidget', 'KpiWidget', 'TextWidget'
  ];
  v_type text;
  v_name text;
BEGIN
  SELECT c."ID" INTO v_base_id FROM "Meta"."Classes" c WHERE c."Name" = 'dashboard/Node';
  IF v_base_id IS NULL THEN
    INSERT INTO "Meta"."Classes" ("Name", "IsAbstract")
    VALUES ('dashboard/Node', true)
    RETURNING "ID" INTO v_base_id;
  ELSE
    UPDATE "Meta"."Classes" SET "IsAbstract" = true WHERE "ID" = v_base_id AND NOT "IsAbstract";
  END IF;

  INSERT INTO "Meta"."MetaLinks" ("ClassID", "Name", "TargetClassID", "MinCard", "MaxCard", "IsHierarchical", branch_kind)
  SELECT v_base_id, 'Parent', v_base_id, 0, NULL, true, NULL
  WHERE NOT EXISTS (
    SELECT 1 FROM "Meta"."MetaLinks" ml
    WHERE ml."ClassID" = v_base_id AND ml."Name" = 'Parent' AND ml."IsHierarchical"
  );

  FOREACH v_type IN ARRAY v_types LOOP
    v_name := 'dashboard/' || v_type;
    SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = v_name;
    IF v_class_id IS NULL THEN
      INSERT INTO "Meta"."Classes" ("Name", "ParentID", "IsAbstract")
      VALUES (v_name, v_base_id, false)
      RETURNING "ID" INTO v_class_id;
    END IF;
  END LOOP;

  INSERT INTO wf.data_type (name, version, status, kind, schema_json, content_hash)
  SELECT v.name, '1.0', 'published', v.kind, v.schema_json, md5(v.schema_json::text)
  FROM (VALUES
    ('dashboard/D/Text', 'string', '{"type":"string","maxLength":2048}'::jsonb),
    ('dashboard/D/LongText', 'string', '{"type":"string","maxLength":16384}'::jsonb),
    ('dashboard/D/Integer', 'int', '{"type":"integer"}'::jsonb),
    ('dashboard/D/Boolean', 'bool', '{"type":"boolean"}'::jsonb)
  ) AS v(name, kind, schema_json)
  WHERE NOT EXISTS (SELECT 1 FROM wf.data_type t WHERE t.name = v.name AND t.version = '1.0');

  SELECT id INTO v_text FROM wf.data_type WHERE name = 'dashboard/D/Text' AND version = '1.0';
  SELECT id INTO v_long FROM wf.data_type WHERE name = 'dashboard/D/LongText' AND version = '1.0';
  SELECT id INTO v_int FROM wf.data_type WHERE name = 'dashboard/D/Integer' AND version = '1.0';
  SELECT id INTO v_bool FROM wf.data_type WHERE name = 'dashboard/D/Boolean' AND version = '1.0';

  /* Also reuse platform/view types when present */
  IF v_text IS NULL THEN
    SELECT id INTO v_text FROM wf.data_type WHERE name = 'platform/view/Text' AND version = '1.0';
  END IF;
  IF v_long IS NULL THEN
    SELECT id INTO v_long FROM wf.data_type WHERE name = 'platform/view/LongText' AND version = '1.0';
  END IF;
  IF v_int IS NULL THEN
    SELECT id INTO v_int FROM wf.data_type WHERE name = 'platform/view/Integer' AND version = '1.0';
  END IF;

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'dashboard/Root';
  IF v_class_id IS NOT NULL AND v_text IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_class_id, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('label', v_text, true, 'Dashboard title'),
      ('description', v_long, false, 'Dashboard description'),
      ('visibility', v_text, true, 'scope | organization | private'),
      ('refresh', v_text, true, 'none | sse | poll')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class_id AND x."Name" = f.name);
  END IF;

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'dashboard/Filter';
  IF v_class_id IS NOT NULL AND v_text IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_class_id, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('field', v_text, true, 'Field from referenced views'),
      ('operator', v_text, true, 'Filter operator'),
      ('value', v_text, false, 'Filter value')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class_id AND x."Name" = f.name);
  END IF;

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'dashboard/Section';
  IF v_class_id IS NOT NULL AND v_text IS NOT NULL AND v_bool IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_class_id, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('title', v_text, true, 'Section title'),
      ('collapsible', v_bool, false, 'Collapsible section'),
      ('collapsedByDefault', v_bool, false, 'Start collapsed')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class_id AND x."Name" = f.name);
  END IF;

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'dashboard/Tab';
  IF v_class_id IS NOT NULL AND v_text IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_class_id, 'title', v_text, true, 'Tab title'
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class_id AND x."Name" = 'title');
  END IF;

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'dashboard/Row';
  IF v_class_id IS NOT NULL AND v_int IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_class_id, 'height', v_int, false, 'Row height in grid units'
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class_id AND x."Name" = 'height');
  END IF;

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'dashboard/ViewWidget';
  IF v_class_id IS NOT NULL AND v_text IS NOT NULL AND v_int IS NOT NULL AND v_bool IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_class_id, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('viewId', v_int, true, 'Referenced saved view id'),
      ('title', v_text, false, 'Widget title'),
      ('width', v_int, true, 'Width 1-12'),
      ('rowLimit', v_int, false, 'Max rows'),
      ('showOpenLink', v_bool, false, 'Show open view link')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class_id AND x."Name" = f.name);
  END IF;

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'dashboard/ChartWidget';
  IF v_class_id IS NOT NULL AND v_text IS NOT NULL AND v_int IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_class_id, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('viewId', v_int, true, 'Referenced saved view id'),
      ('title', v_text, false, 'Widget title'),
      ('width', v_int, true, 'Width 1-12'),
      ('chartType', v_text, true, 'bar | line | pie'),
      ('categoryField', v_text, true, 'Category column'),
      ('valueField', v_text, true, 'Value column'),
      ('seriesField', v_text, false, 'Series column')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class_id AND x."Name" = f.name);
  END IF;

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'dashboard/KpiWidget';
  IF v_class_id IS NOT NULL AND v_text IS NOT NULL AND v_int IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_class_id, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('viewId', v_int, true, 'Referenced saved view id'),
      ('valueField', v_text, true, 'Value column'),
      ('label', v_text, false, 'KPI label'),
      ('format', v_text, false, 'number | currency | percent'),
      ('width', v_int, true, 'Width 1-12')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class_id AND x."Name" = f.name);
  END IF;

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'dashboard/TextWidget';
  IF v_class_id IS NOT NULL AND v_text IS NOT NULL AND v_int IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_class_id, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('title', v_text, true, 'Title'),
      ('width', v_int, true, 'Width 1-12'),
      ('body', v_long, true, 'Plain text or markdown')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class_id AND x."Name" = f.name);
  END IF;

  /* MetaLinks (branch_kind NULL) */
  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'dashboard/Root';
  IF v_class_id IS NOT NULL THEN
  INSERT INTO "Meta"."MetaLinks" ("ClassID", "Name", "TargetClassID", "MinCard", "MaxCard", "IsHierarchical", branch_kind)
  SELECT v_class_id, 'Filters', t."ID", 0, 1, true, NULL
  FROM "Meta"."Classes" t WHERE t."Name" = 'dashboard/Filters'
  AND NOT EXISTS (SELECT 1 FROM "Meta"."MetaLinks" ml WHERE ml."ClassID" = v_class_id AND ml."Name" = 'Filters');

  INSERT INTO "Meta"."MetaLinks" ("ClassID", "Name", "TargetClassID", "MinCard", "MaxCard", "IsHierarchical", branch_kind)
  SELECT v_class_id, 'Section', t."ID", 0, NULL, true, NULL
  FROM "Meta"."Classes" t WHERE t."Name" = 'dashboard/Section'
  AND NOT EXISTS (SELECT 1 FROM "Meta"."MetaLinks" ml WHERE ml."ClassID" = v_class_id AND ml."Name" = 'Section');

  INSERT INTO "Meta"."MetaLinks" ("ClassID", "Name", "TargetClassID", "MinCard", "MaxCard", "IsHierarchical", branch_kind)
  SELECT v_class_id, 'Tabs', t."ID", 0, NULL, true, NULL
  FROM "Meta"."Classes" t WHERE t."Name" = 'dashboard/Tabs'
  AND NOT EXISTS (SELECT 1 FROM "Meta"."MetaLinks" ml WHERE ml."ClassID" = v_class_id AND ml."Name" = 'Tabs');

  INSERT INTO "Meta"."MetaLinks" ("ClassID", "Name", "TargetClassID", "MinCard", "MaxCard", "IsHierarchical", branch_kind)
  SELECT v_class_id, 'Row', t."ID", 0, NULL, true, NULL
  FROM "Meta"."Classes" t WHERE t."Name" = 'dashboard/Row'
  AND NOT EXISTS (SELECT 1 FROM "Meta"."MetaLinks" ml WHERE ml."ClassID" = v_class_id AND ml."Name" = 'Row');
  END IF;

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'dashboard/Filters';
  INSERT INTO "Meta"."MetaLinks" ("ClassID", "Name", "TargetClassID", "MinCard", "MaxCard", "IsHierarchical", branch_kind)
  SELECT v_class_id, 'Filter', t."ID", 0, NULL, true, NULL
  FROM "Meta"."Classes" t WHERE t."Name" = 'dashboard/Filter'
  AND NOT EXISTS (SELECT 1 FROM "Meta"."MetaLinks" ml WHERE ml."ClassID" = v_class_id AND ml."Name" = 'Filter');

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'dashboard/Tabs';
  INSERT INTO "Meta"."MetaLinks" ("ClassID", "Name", "TargetClassID", "MinCard", "MaxCard", "IsHierarchical", branch_kind)
  SELECT v_class_id, 'Tab', t."ID", 0, NULL, true, NULL
  FROM "Meta"."Classes" t WHERE t."Name" = 'dashboard/Tab'
  AND NOT EXISTS (SELECT 1 FROM "Meta"."MetaLinks" ml WHERE ml."ClassID" = v_class_id AND ml."Name" = 'Tab');

  FOREACH v_type IN ARRAY ARRAY['Tab', 'Section'] LOOP
    SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'dashboard/' || v_type;
    INSERT INTO "Meta"."MetaLinks" ("ClassID", "Name", "TargetClassID", "MinCard", "MaxCard", "IsHierarchical", branch_kind)
    SELECT v_class_id, 'Row', t."ID", 0, NULL, true, NULL
    FROM "Meta"."Classes" t WHERE t."Name" = 'dashboard/Row'
    AND NOT EXISTS (SELECT 1 FROM "Meta"."MetaLinks" ml WHERE ml."ClassID" = v_class_id AND ml."Name" = 'Row');
    IF v_type = 'Tab' THEN
      INSERT INTO "Meta"."MetaLinks" ("ClassID", "Name", "TargetClassID", "MinCard", "MaxCard", "IsHierarchical", branch_kind)
      SELECT v_class_id, 'Section', t."ID", 0, NULL, true, NULL
      FROM "Meta"."Classes" t WHERE t."Name" = 'dashboard/Section'
      AND NOT EXISTS (SELECT 1 FROM "Meta"."MetaLinks" ml WHERE ml."ClassID" = v_class_id AND ml."Name" = 'Section');
    END IF;
  END LOOP;

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'dashboard/Row';
  FOREACH v_type IN ARRAY ARRAY['ViewWidget', 'ChartWidget', 'KpiWidget', 'TextWidget'] LOOP
    INSERT INTO "Meta"."MetaLinks" ("ClassID", "Name", "TargetClassID", "MinCard", "MaxCard", "IsHierarchical", branch_kind)
    SELECT v_class_id, v_type, t."ID", 0, NULL, true, NULL
    FROM "Meta"."Classes" t WHERE t."Name" = 'dashboard/' || v_type
    AND NOT EXISTS (SELECT 1 FROM "Meta"."MetaLinks" ml WHERE ml."ClassID" = v_class_id AND ml."Name" = v_type);
  END LOOP;

  PERFORM "Meta".sp_backfill_all_class_hierarchies();
END;
$$;