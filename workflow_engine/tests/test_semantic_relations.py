"""First-class semantic entity relation graph tests (Python specs + PostgreSQL)."""

from __future__ import annotations

import json
import uuid

import pytest
from pydantic import BaseModel, Field

from goliath_app.semantic.catalog import SEMANTIC_RELATIONS
from goliath_app.semantic.export import (
    export_catalog_document,
    export_catalog_for,
    resolve_catalog_relations,
)
from goliath_app.semantic.spec import (
    SemanticAttributeSpec,
    SemanticEntitySpec,
    SemanticRelationSpec,
    normalize_relation_hint,
    normalize_relation_hints,
)
from workflow_engine.tests.test_portal_record_editors import (  # noqa: F401  (pytest fixtures)
    _lit,
    _psql,
    author_token,
    editor_env,
    reader_token,
)


class _OrgRow(BaseModel):
    id: int


class _WidgetRow(BaseModel):
    model_config = {
        "json_schema_extra": {
            "x-goliath-relations": [
                {
                    "target_entity": "demo_ext.widget",
                    "code": "child_widgets",
                    "inverse_code": "parent_widget",
                    "cardinality": "one_to_many",
                    "is_hierarchical": True,
                    "source_attribute_code": "id",
                    "target_attribute_code": "parent_id",
                    "navigation_role": "child",
                }
            ]
        }
    }

    id: int
    parent_id: int | None = Field(
        default=None,
        json_schema_extra={
            "x-goliath-relation": {
                "target": "demo_ext.widget",
                "code": "parent_widget",
                "cardinality": "many_to_one",
                "is_hierarchical": True,
                "navigation_role": "parent",
            }
        },
    )
    owner_org_id: int | None = Field(
        default=None,
        json_schema_extra={"x-goliath-relation": "core.organization"},
    )
    secret_note: str | None = Field(
        default=None,
        json_schema_extra={"x-goliath-sensitivity": "restricted"},
    )


def _doc(env: dict[str, str], sql: str) -> dict:
    return json.loads(_psql(sql, env))


# ── Pure Python unit tests ──────────────────────────────────────────────────


def test_normalize_relation_hint_string_and_object_forms() -> None:
    short = normalize_relation_hint(
        "demo_ext.order_line",
        "item_id",
        "demo_ext.item",
        namespace="demo_ext",
    )
    assert short.namespace == "demo_ext"
    assert short.source_entity == "demo_ext.order_line"
    assert short.target_entity == "demo_ext.item"
    assert short.code == "item"
    assert short.cardinality == "many_to_one"
    assert short.min_card == 0
    assert short.max_card == 1
    assert short.source_attribute_code == "item_id"
    assert short.target_attribute_code == "item_id"

    detailed = normalize_relation_hint(
        "demo_ext.assembly",
        "id",
        {
            "target_entity": "demo_ext.component",
            "code": "components",
            "display_name": "Components",
            "inverse_code": "assembly",
            "cardinality": "one_to_many",
            "min_card": 1,
            "is_hierarchical": True,
            "source_attribute_code": "id",
            "target_attribute_code": "assembly_id",
            "navigation_role": "child",
            "allowed_transitions": ["draft->released"],
        },
        namespace="demo_ext",
    )
    assert detailed.code == "components"
    assert detailed.inverse_code == "assembly"
    assert detailed.cardinality == "one_to_many"
    assert detailed.min_card == 1
    assert detailed.max_card is None
    assert detailed.is_hierarchical is True
    assert detailed.navigation_role == "child"
    assert detailed.allowed_transitions == ("draft->released",)


def test_normalize_relation_hints_from_json_schema_and_explicit_override() -> None:
    schema = _WidgetRow.model_json_schema(mode="serialization")
    hints = normalize_relation_hints("demo_ext.widget", schema, namespace="demo_ext")
    assert [h.code for h in hints] == ["owner_org", "parent_widget", "child_widgets"]

    # Explicit spec with matching (source_entity, code) takes precedence over schema hint.
    override = SemanticRelationSpec(
        namespace="demo_ext",
        source_entity="demo_ext.widget",
        target_entity="core.organization",
        code="owner_org",
        display_name="Owning Organization (Explicit)",
        cardinality="many_to_one",
        min_card=1,
        max_card=1,
        source_attribute_code="owner_org_id",
        target_attribute_code="id",
    )
    catalog = (
        SemanticEntitySpec(
            namespace="core",
            code="organization",
            display_name="Organization",
            description="Organization",
            schema_version="1.0.0",
            row_model=_OrgRow,
            attributes=(
                SemanticAttributeSpec(code="id", column_name="id", json_type="integer", role="id"),
            ),
        ),
        SemanticEntitySpec(
            namespace="demo_ext",
            code="widget",
            display_name="Widget",
            description="Widget",
            schema_version="1.0.0",
            row_model=_WidgetRow,
            attributes=(
                SemanticAttributeSpec(code="id", column_name="id", json_type="integer", role="id"),
                SemanticAttributeSpec(code="parent_id", column_name="parent_id", json_type="integer", role="filter"),
                SemanticAttributeSpec(code="owner_org_id", column_name="owner_org_id", json_type="integer", role="filter"),
                SemanticAttributeSpec(code="secret_note", column_name="secret_note", json_type="string", role="display"),
            ),
        ),
    )

    exported = export_catalog_for(catalog, (), (override,))
    relations = exported["relations"]
    assert len(relations) == 3
    assert set(relations) == {
        "demo_ext.widget.owner_org",
        "demo_ext.widget.parent_widget",
        "demo_ext.widget.child_widgets",
    }
    assert relations["demo_ext.widget.owner_org"]["display_name"] == "Owning Organization (Explicit)"
    assert relations["demo_ext.widget.owner_org"]["min_card"] == 1

    widget_attrs = {a["code"]: a for a in exported["entities"]["demo_ext.widget"]["attributes"]}
    assert widget_attrs["secret_note"]["sensitivity"] == "restricted"

    resolved = resolve_catalog_relations(exported["entities"], (override,))
    assert len(resolved) == 3


def test_normalize_relation_hint_rejects_invalid_values() -> None:
    with pytest.raises(ValueError, match="cardinality"):
        normalize_relation_hint(
            "demo_ext.a",
            "b_id",
            {"target_entity": "demo_ext.b", "code": "rel", "cardinality": "many_to_zero"},
            namespace="demo_ext",
        )
    with pytest.raises(ValueError, match="navigation_role"):
        normalize_relation_hint(
            "demo_ext.a",
            "b_id",
            {"target_entity": "demo_ext.b", "code": "rel", "navigation_role": "teleport"},
            namespace="demo_ext",
        )
    with pytest.raises(ValueError, match="target entity"):
        normalize_relation_hint(
            "demo_ext.a",
            "target_id",
            "   ",
            namespace="demo_ext",
        )


def test_platform_catalog_exports_relations() -> None:
    doc = export_catalog_document()
    assert len(SEMANTIC_RELATIONS) > 0
    assert len(doc["relations"]) == len(SEMANTIC_RELATIONS)
    entity_keys = set(doc["entities"].keys())
    for rel in doc["relations"].values():
        assert rel["source_entity"] in entity_keys
        assert rel["target_entity"] in entity_keys
        assert rel["cardinality"] in ("one_to_one", "one_to_many", "many_to_one", "many_to_many")
    assert "inv.item.stock_lots" in doc["relations"]


# ── PostgreSQL integration tests ────────────────────────────────────────────


def test_relation_procedure_privileges(editor_env: dict[str, str]) -> None:
    # Migration-time registration procedure must NOT be callable by goliath_portal.
    can_register = _psql(
        """
        SELECT bool_or(has_function_privilege('goliath_portal', p.oid, 'EXECUTE'))
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'portal' AND p.proname = 'sp_semantic_register_relation'
        """,
        editor_env,
    )
    assert can_register == "f"

    # Session-scoped read and editor functions MUST be callable by goliath_portal.
    for fn_name in (
        "sp_list_semantic_relations",
        "sp_session_list_semantic_relations",
        "sp_session_semantic_list_relations_editor",
        "sp_session_semantic_get_relation",
        "sp_session_semantic_save_relation",
        "sp_session_semantic_delete_relation",
    ):
        can_exec = _psql(
            f"""
            SELECT bool_and(has_function_privilege('goliath_portal', p.oid, 'EXECUTE'))
            FROM pg_proc p
            JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'portal' AND p.proname = {_lit(fn_name)}
            """,
            editor_env,
        )
        assert can_exec == "t", f"goliath_portal missing EXECUTE on portal.{fn_name}"


def test_seeded_relations_readable_via_session_api(
    editor_env: dict[str, str], author_token: str
) -> None:
    tok = _lit(author_token)
    count = int(_psql(f"SELECT count(*) FROM portal.sp_session_list_semantic_relations({tok}, NULL)", editor_env))
    assert count >= len(SEMANTIC_RELATIONS)

    item_entity_id = int(
        _psql(
            "SELECT id FROM portal.semantic_entity WHERE namespace = 'inv' AND code = 'item'",
            editor_env,
        )
    )
    filtered = int(
        _psql(
            f"SELECT count(*) FROM portal.sp_session_list_semantic_relations({tok}, {item_entity_id})",
            editor_env,
        )
    )
    assert filtered >= 2
    assert filtered <= count

    with pytest.raises(RuntimeError, match="GS401|session"):
        _psql("SELECT count(*) FROM portal.sp_session_list_semantic_relations('bad-token', NULL)", editor_env)


def test_relation_editor_lifecycle_and_guards(
    editor_env: dict[str, str], author_token: str, reader_token: str
) -> None:
    env = editor_env
    tok = _lit(author_token)
    ns = f"rel_{uuid.uuid4().hex[:6]}"

    _psql(
        f"SELECT portal.sp_session_semantic_save_namespace({tok}, NULL, "
        f"{_lit({'code': ns, 'display_name': 'Relation Ext', 'owner_app': 'demo_ext_app'})}::jsonb)",
        env,
    )
    src_id = int(
        _psql(
            f"SELECT portal.sp_session_semantic_save_entity({tok}, NULL, "
            f"{_lit({'namespace': ns, 'code': 'parent_rec', 'display_name': 'Parent'})}::jsonb)",
            env,
        )
    )
    tgt_id = int(
        _psql(
            f"SELECT portal.sp_session_semantic_save_entity({tok}, NULL, "
            f"{_lit({'namespace': ns, 'code': 'child_rec', 'display_name': 'Child'})}::jsonb)",
            env,
        )
    )

    # Reader cannot create relations.
    with pytest.raises(RuntimeError, match="model author permission denied"):
        _psql(
            f"SELECT portal.sp_session_semantic_save_relation({_lit(reader_token)}, NULL, "
            f"{_lit({'namespace': ns, 'source_entity_id': src_id, 'target_entity_id': tgt_id, 'code': 'children', 'display_name': 'Children'})}::jsonb)",
            env,
        )

    # Non-architect author cannot create relations in core namespace.
    core_org_id = int(
        _psql("SELECT id FROM portal.semantic_entity WHERE namespace = 'core' AND code = 'organization'", env)
    )
    with pytest.raises(RuntimeError, match="GS403|god|architect|denied"):
        _psql(
            f"SELECT portal.sp_session_semantic_save_relation({tok}, NULL, "
            f"{_lit({'namespace': 'core', 'source_entity_id': core_org_id, 'target_entity_id': tgt_id, 'code': 'bad_core_rel', 'display_name': 'Bad'})}::jsonb)",
            env,
        )

    # Author creates, updates, lists, reads, and deletes a relation in custom namespace.
    rel_id = int(
        _psql(
            f"SELECT portal.sp_session_semantic_save_relation({tok}, NULL, {_lit({
                'namespace': ns,
                'source_entity_id': src_id,
                'target_entity_id': tgt_id,
                'code': 'children',
                'display_name': 'Child Records',
                'inverse_code': 'parent',
                'cardinality': 'one_to_many',
                'min_card': 0,
                'is_hierarchical': True,
                'source_attribute_code': 'id',
                'target_attribute_code': 'parent_id',
                'navigation_role': 'child',
                'allowed_transitions': ['draft->active'],
            })}::jsonb)",
            env,
        )
    )
    assert rel_id > 0

    fetched = _doc(env, f"SELECT portal.sp_session_semantic_get_relation({tok}, {rel_id})")
    assert fetched["code"] == "children"
    assert fetched["is_hierarchical"] is True
    assert fetched["navigation_role"] == "child"
    assert fetched["allowed_transitions"] == ["draft->active"]

    _psql(
        f"SELECT portal.sp_session_semantic_save_relation({tok}, {rel_id}, "
        f"{_lit({'display_name': 'Updated Child Records', 'min_card': 1})}::jsonb)",
        env,
    )
    updated = _doc(env, f"SELECT portal.sp_session_semantic_get_relation({tok}, {rel_id})")
    assert updated["display_name"] == "Updated Child Records"
    assert updated["min_card"] == 1

    listed = int(
        _psql(
            f"SELECT count(*) FROM portal.sp_session_semantic_list_relations_editor({tok}) WHERE id = {rel_id}",
            env,
        )
    )
    assert listed == 1

    # Entity cannot be deleted while referenced by a relation.
    with pytest.raises(RuntimeError, match="still has relations"):
        _psql(f"SELECT portal.sp_session_semantic_delete_entity({tok}, {src_id})", env)

    assert _psql(f"SELECT portal.sp_session_semantic_delete_relation({tok}, {rel_id})", env) == "deleted"
    assert _psql(f"SELECT portal.sp_session_semantic_delete_entity({tok}, {src_id})", env) == "deleted"
    assert _psql(f"SELECT portal.sp_session_semantic_delete_entity({tok}, {tgt_id})", env) == "deleted"
    assert _psql(f"SELECT portal.sp_session_semantic_delete_namespace({tok}, {_lit(ns)})", env) == "deleted"


def test_meta_links_sync_into_semantic_relation(editor_env: dict[str, str]) -> None:
    env = editor_env
    suffix = uuid.uuid4().hex[:6]
    ns = f"ml_{suffix}"
    c_src = f"{ns}/ParentCls"
    c_tgt = f"{ns}/ChildCls"
    link_name = f"rel_{suffix}"

    _psql(
        f"""
        DO $$
        DECLARE
          v_src_cls bigint;
          v_tgt_cls bigint;
          v_link_id bigint;
          v_src_ent integer;
          v_tgt_ent integer;
          v_synced integer;
        BEGIN
          INSERT INTO "Meta"."Classes"("Name")
          VALUES ({_lit(c_src)})
          RETURNING "ID" INTO v_src_cls;

          INSERT INTO "Meta"."Classes"("Name")
          VALUES ({_lit(c_tgt)})
          RETURNING "ID" INTO v_tgt_cls;

          INSERT INTO "Meta"."MetaLinks"("Name", "ClassID", "TargetClassID", "MinCard", "MaxCard", "IsHierarchical")
          VALUES ({_lit(link_name)}, v_src_cls, v_tgt_cls, 0, NULL, true)
          RETURNING "ID" INTO v_link_id;

          INSERT INTO portal.semantic_namespace(code, display_name, owner_app)
          VALUES ({_lit(ns)}, 'MetaLink Sync NS', 'demo_ext_app')
          ON CONFLICT (code) DO NOTHING;
          v_src_ent := "Meta".sp_semantic_sync_class_entity(v_src_cls::int, {_lit(ns)}, 'parent_cls', 'Parent Entity', 'src');
          v_tgt_ent := "Meta".sp_semantic_sync_class_entity(v_tgt_cls::int, {_lit(ns)}, 'child_cls', 'Child Entity', 'tgt');

          v_synced := "Meta".sp_semantic_sync_meta_links({_lit(ns)});
          IF v_synced < 1 THEN
            RAISE EXCEPTION 'expected at least 1 synced relation, got %', v_synced;
          END IF;
        END $$;
        """,
        env,
    )

    row = _doc(
        env,
        f"""
        SELECT jsonb_build_object(
          'code', r.code,
          'cardinality', r.cardinality,
          'is_hierarchical', r.is_hierarchical,
          'meta_link_id', r.meta_link_id,
          'navigation_role', r.navigation_role
        )
        FROM portal.semantic_relation r
        WHERE r.namespace = {_lit(ns)} AND r.code = {_lit(link_name)}
        """,
    )
    assert row["code"] == link_name
    assert row["cardinality"] == "one_to_many"
    assert row["is_hierarchical"] is True
    assert row["meta_link_id"] is not None
    assert row["navigation_role"] == "child"

    # Cleanup
    _psql(
        f"""
        DELETE FROM portal.semantic_relation WHERE namespace = {_lit(ns)};
        DELETE FROM portal.semantic_entity WHERE namespace = {_lit(ns)};
        DELETE FROM portal.semantic_namespace WHERE code = {_lit(ns)};
        DELETE FROM "Meta"."MetaLinks" WHERE "Name" = {_lit(link_name)};
        UPDATE "Meta"."Classes" SET "TypeID" = NULL WHERE "Name" IN ({_lit(c_src)}, {_lit(c_tgt)});
        DELETE FROM wf.data_type WHERE class_id IN (
          SELECT "ID" FROM "Meta"."Classes" WHERE "Name" IN ({_lit(c_src)}, {_lit(c_tgt)})
        );
        DELETE FROM "Meta"."Classes" WHERE "Name" IN ({_lit(c_src)}, {_lit(c_tgt)});
        """,
        env,
    )
