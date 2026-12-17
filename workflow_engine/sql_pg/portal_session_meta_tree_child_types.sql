/*
  Allowed child Meta classes for a node in a hierarchical tree.

  For parent class C, unions every non-abstract descendant of each hierarchical MetaLink
  target declared on C (TargetClassID closure). Results are filtered to classes the
  session may create, including God Architect for platform/ and portal/ namespaces when
  the tree anchor class is platform-owned.

  Callable by goliath_portal only (EXECUTE granted by database_gateway_roles.sql).
  Applied after portal_session_meta_tree_api.sql.

  Widening RETURNS TABLE columns (#172 branch_kind / cardinality) requires DROP before CREATE OR REPLACE
  on databases that still have the pre-#172 row type. EXECUTE grants are re-applied later in
  database_gateway_roles.sql.
*/

DROP FUNCTION IF EXISTS portal.sp_session_meta_tree_child_types(text, text, integer);
DROP FUNCTION IF EXISTS portal.fn_meta_tree_allowed_child_classes(integer);

CREATE OR REPLACE FUNCTION portal.fn_meta_tree_allowed_child_classes(p_parent_class_id integer)
RETURNS TABLE (
  class_id integer,
  link_name text,
  branch_kind text,
  min_card integer,
  max_card integer
)
LANGUAGE sql
STABLE
SET search_path = portal, "Meta", pg_temp
AS $$
  SELECT DISTINCT
    cc."DescendantID",
    ml."Name"::text,
    ml.branch_kind::text,
    ml."MinCard",
    ml."MaxCard"
  FROM "Meta"."MetaLinks" ml
  JOIN "Meta"."ClassClosure" cc ON cc."AncestorID" = ml."TargetClassID"
  WHERE ml."ClassID" = p_parent_class_id
    AND ml."IsHierarchical"
    AND (ml."MaxCard" IS NULL OR ml."MaxCard" > 0);
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_meta_tree_child_types(
  p_session_token text,
  p_class_name text,
  p_parent_obj_id integer DEFAULT NULL
)
RETURNS TABLE (
  class_name text,
  link_name text,
  branch_kind text,
  min_card integer,
  max_card integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", wf, "RBAC", public, pg_temp
AS $$
DECLARE
  v record;
  v_parent_class_id integer;
BEGIN
  SELECT * INTO v FROM portal.fn_meta_tree_require(p_session_token, p_class_name, false) LIMIT 1;

  IF p_parent_obj_id IS NULL THEN
    v_parent_class_id := v.class_id;
  ELSE
    IF NOT EXISTS (
      SELECT 1 FROM portal.fn_meta_tree_members(v.class_id, v.active_scope_id) mm
      WHERE mm.obj_id = p_parent_obj_id
    ) THEN
      PERFORM portal.fn_semantic_raise('GS404', format('parent node %s is not in this tree', p_parent_obj_id));
    END IF;
    SELECT o."ClassID" INTO v_parent_class_id FROM "Meta"."Objs" o WHERE o."ID" = p_parent_obj_id;
    IF v_parent_class_id IS NULL THEN
      PERFORM portal.fn_semantic_raise('GS404', format('parent object %s not found', p_parent_obj_id));
    END IF;
  END IF;

  RETURN QUERY
  SELECT
    c."Name"::text,
    ac.link_name,
    ac.branch_kind,
    ac.min_card,
    ac.max_card
  FROM portal.fn_meta_tree_allowed_child_classes(v_parent_class_id) ac
  JOIN "Meta"."Classes" c ON c."ID" = ac.class_id
  WHERE NOT COALESCE(c."IsAbstract", false)
    AND portal.fn_meta_effective_class_action(
      v.user_id, v.active_scope_id, c."ID", 'create', v.session_id
    )
    AND (
      NOT portal.fn_meta_tree_is_platform_class(c."Name")
      OR portal.fn_session_is_god_architect(v.session_id, v.user_id, v.active_scope_id)
    )
  ORDER BY c."Name", ac.link_name, ac.branch_kind NULLS FIRST;
END;
$$;