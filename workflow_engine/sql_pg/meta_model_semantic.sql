-- Meta model semantic integration (docs/meta-model.md §7)

DO $fk$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_semantic_entity_meta_class') THEN
    ALTER TABLE portal.semantic_entity
      ADD CONSTRAINT fk_semantic_entity_meta_class
      FOREIGN KEY (meta_class_id) REFERENCES "Meta"."Classes" ("ID");
  END IF;
EXCEPTION
  WHEN others THEN
    RAISE NOTICE 'skip fk_semantic_entity_meta_class: %', SQLERRM;
END
$fk$;

DO $fk_rel$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_semantic_relation_meta_link') THEN
    ALTER TABLE portal.semantic_relation
      ADD CONSTRAINT fk_semantic_relation_meta_link
      FOREIGN KEY (meta_link_id) REFERENCES "Meta"."MetaLinks" ("ID") ON DELETE SET NULL;
  END IF;
EXCEPTION
  WHEN others THEN
    RAISE NOTICE 'skip fk_semantic_relation_meta_link: %', SQLERRM;
END
$fk_rel$;

-- Synchronize Meta.MetaLinks between Meta-backed semantic entities into portal.semantic_relation.
CREATE OR REPLACE FUNCTION "Meta".sp_semantic_sync_meta_links(
  p_namespace text DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  v_rec record;
  v_cardinality text;
  v_nav_role text;
  v_synced integer := 0;
BEGIN
  FOR v_rec IN
    SELECT
      ml."ID" AS meta_link_id,
      ml."Name" AS link_name,
      ml."MinCard" AS min_card,
      ml."MaxCard" AS max_card,
      ml."IsHierarchical" AS is_hierarchical,
      inv."Name" AS inverse_name,
      inv."MaxCard" AS inv_max_card,
      src.id AS source_entity_id,
      src.namespace AS source_namespace,
      tgt.id AS target_entity_id
    FROM "Meta"."MetaLinks" ml
    INNER JOIN portal.semantic_entity src ON src.meta_class_id = ml."ClassID"
    INNER JOIN portal.semantic_entity tgt ON tgt.meta_class_id = ml."TargetClassID"
    LEFT JOIN "Meta"."MetaLinks" inv ON inv."ID" = ml."InverseID"
    WHERE p_namespace IS NULL OR src.namespace = p_namespace
    ORDER BY src.namespace, src.code, ml."Name"
  LOOP
    IF v_rec.max_card = 1 AND v_rec.inv_max_card = 1 THEN
      v_cardinality := 'one_to_one';
    ELSIF v_rec.max_card = 1 THEN
      v_cardinality := 'many_to_one';
    ELSIF v_rec.inv_max_card IS NOT NULL AND v_rec.inv_max_card > 1 THEN
      v_cardinality := 'many_to_many';
    ELSE
      v_cardinality := 'one_to_many';
    END IF;

    IF v_rec.is_hierarchical THEN
      v_nav_role := 'child';
    ELSIF v_rec.max_card = 1 THEN
      v_nav_role := 'parent';
    ELSE
      v_nav_role := 'related';
    END IF;

    CALL portal.sp_semantic_register_relation(
      v_rec.source_namespace,
      v_rec.source_entity_id,
      v_rec.target_entity_id,
      lower(regexp_replace(v_rec.link_name, '[^A-Za-z0-9_]+', '_', 'g')),
      v_rec.link_name,
      format('Synced from MetaLink %s', v_rec.link_name),
      CASE
        WHEN v_rec.inverse_name IS NOT NULL
        THEN lower(regexp_replace(v_rec.inverse_name, '[^A-Za-z0-9_]+', '_', 'g'))
        ELSE NULL
      END,
      v_cardinality,
      v_rec.min_card,
      v_rec.max_card,
      v_rec.is_hierarchical,
      NULL,
      NULL,
      v_nav_role,
      '{}'::text[],
      v_rec.meta_link_id,
      md5(concat_ws('|', v_rec.meta_link_id::text, v_rec.link_name, v_cardinality, v_rec.is_hierarchical::text))
    );
    v_synced := v_synced + 1;
  END LOOP;

  RETURN v_synced;
END;
$$;

CREATE OR REPLACE FUNCTION "Meta".sp_semantic_sync_class_entity(
  p_class_id int,
  p_namespace text,
  p_entity_code text,
  p_display_name text DEFAULT NULL,
  p_description text DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  v_class record;
  v_view text;
  v_type record;
  v_entity_id int;
BEGIN
  SELECT c."ID", c."Name", c."TypeID"
  INTO v_class
  FROM "Meta"."Classes" c
  WHERE c."ID" = p_class_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Meta class % not found', p_class_id;
  END IF;

  IF v_class."TypeID" IS NULL THEN
    PERFORM "Meta".sp_meta_publish_class_type(p_class_id, false);
    SELECT c."TypeID" INTO v_class."TypeID"
    FROM "Meta"."Classes" c WHERE c."ID" = p_class_id;
  END IF;

  PERFORM "Meta".sp_class_regenerate_views(p_class_id);
  v_view := format('"Meta".%I', "Meta".fn_class_view_name(p_class_id));

  SELECT t.name, t.version, t.content_hash, t.schema_json
  INTO v_type
  FROM wf.data_type t
  WHERE t.id = v_class."TypeID";

  CALL portal.sp_semantic_register_entity(
    p_namespace,
    p_entity_code,
    COALESCE(p_display_name, v_class."Name"),
    COALESCE(p_description, ''),
    "Meta".fn_class_schema_uri(p_class_id),
    v_type.version,
    v_type.content_hash,
    v_view,
    p_class_id
  );

  SELECT e.id INTO v_entity_id
  FROM portal.semantic_entity e
  WHERE e.namespace = p_namespace AND e.code = p_entity_code;

  PERFORM "Meta".sp_semantic_sync_meta_links(p_namespace);

  RETURN v_entity_id;
END;
$$;

CREATE OR REPLACE PROCEDURE wf.wf_repo_bind_action_data_types(
  IN p_action_name text,
  IN p_input_type_name text DEFAULT NULL,
  IN p_input_type_version text DEFAULT NULL,
  IN p_output_type_name text DEFAULT NULL,
  IN p_output_type_version text DEFAULT NULL
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_in bigint;
  v_out bigint;
BEGIN
  IF p_action_name IS NULL OR btrim(p_action_name) = '' THEN
    RETURN;
  END IF;

  IF p_input_type_name IS NOT NULL AND btrim(p_input_type_name) <> '' THEN
    SELECT t.id INTO v_in
    FROM wf.data_type t
    WHERE t.name = p_input_type_name
      AND (p_input_type_version IS NULL OR t.version = p_input_type_version)
    ORDER BY t.id DESC
    LIMIT 1;
  END IF;

  IF p_output_type_name IS NOT NULL AND btrim(p_output_type_name) <> '' THEN
    SELECT t.id INTO v_out
    FROM wf.data_type t
    WHERE t.name = p_output_type_name
      AND (p_output_type_version IS NULL OR t.version = p_output_type_version)
    ORDER BY t.id DESC
    LIMIT 1;
  END IF;

  UPDATE wf.workflow_action a
  SET input_type_id = COALESCE(v_in, a.input_type_id),
      output_type_id = COALESCE(v_out, a.output_type_id)
  WHERE a.action_name = p_action_name;
END;
$$;
