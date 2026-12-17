"""Tests for the generic auto-generated branching guided workflow generator (Phase 3)."""

from __future__ import annotations

import json
from typing import Any, Optional

import pytest

from goliath_app.semantic.guided_workflow import (
    GuidedWorkflowActionBinding,
    GuidedWorkflowAttribute,
    GuidedWorkflowCatalog,
    GuidedWorkflowEntity,
    GuidedWorkflowRelation,
    deploy_guided_workflow_pg,
    generate_guided_workflow,
)


def _synthetic_catalog() -> GuidedWorkflowCatalog:
    """100% generic synthetic catalog (no child-app vocabulary)."""
    site = GuidedWorkflowEntity(
        namespace="acme_ops",
        code="site",
        display_name="Site",
        meta_class_name="acme_ops/Site",
        attributes=(
            GuidedWorkflowAttribute("site_id", "id", "integer", role="key", required=True),
            GuidedWorkflowAttribute("code", "code", "string", role="list", required=True),
            GuidedWorkflowAttribute(
                "vault_secret_ref", "vault_secret_ref", "string", role="detail", sensitivity="restricted"
            ),
        ),
    )
    work_order = GuidedWorkflowEntity(
        namespace="acme_ops",
        code="work_order",
        display_name="Work Order",
        meta_class_name="acme_ops/WorkOrder",
        required_permission="acme_ops.work_order.read",
        attributes=(
            GuidedWorkflowAttribute("order_id", "id", "integer", role="key", required=True),
            GuidedWorkflowAttribute("title", "title", "string", role="list", required=True),
            GuidedWorkflowAttribute("status", "status", "string", role="filter"),
            GuidedWorkflowAttribute(
                "restricted_pin", "restricted_pin", "string", role="detail", sensitivity="restricted"
            ),
        ),
    )
    work_item = GuidedWorkflowEntity(
        namespace="acme_ops",
        code="work_item",
        display_name="Work Item",
        meta_class_name="acme_ops/WorkItem",
        attributes=(
            GuidedWorkflowAttribute("item_id", "id", "integer", role="key", required=True),
            GuidedWorkflowAttribute("label", "label", "string", role="list", required=True),
            GuidedWorkflowAttribute("quantity", "quantity", "integer", role="detail"),
        ),
    )
    stage = GuidedWorkflowEntity(
        namespace="acme_ops",
        code="stage",
        display_name="Review Stage",
        meta_class_name="acme_ops/Stage",
        attributes=(
            GuidedWorkflowAttribute("stage_id", "id", "integer", role="key", required=True),
            GuidedWorkflowAttribute("stage_name", "stage_name", "string", role="list", required=True),
        ),
    )
    folder = GuidedWorkflowEntity(
        namespace="acme_ops",
        code="folder_node",
        display_name="Folder Node",
        meta_class_name="acme_ops/FolderNode",
        attributes=(
            GuidedWorkflowAttribute("folder_id", "id", "integer", role="key", required=True),
            GuidedWorkflowAttribute("name", "name", "string", role="list", required=True),
        ),
    )
    core_org = GuidedWorkflowEntity(
        namespace="core",
        code="organization",
        display_name="Organization",
        meta_class_name="platform/Organization",
        attributes=(
            GuidedWorkflowAttribute("organization_id", "ID", "integer", role="key", required=True),
            GuidedWorkflowAttribute("name", "Name", "string", role="list", required=True),
        ),
    )

    relations = (
        # Required many_to_one parent link
        GuidedWorkflowRelation(
            namespace="acme_ops",
            source_entity="acme_ops.work_order",
            target_entity="acme_ops.site",
            code="site",
            display_name="Site",
            cardinality="many_to_one",
            min_card=1,
            max_card=1,
            source_attribute_code="site_id",
            target_attribute_code="site_id",
            navigation_role="parent",
        ),
        # One-to-many children -> FOREACH
        GuidedWorkflowRelation(
            namespace="acme_ops",
            source_entity="acme_ops.work_order",
            target_entity="acme_ops.work_item",
            code="items",
            display_name="Work Items",
            cardinality="one_to_many",
            min_card=1,
            source_attribute_code="order_id",
            target_attribute_code="order_id",
            navigation_role="child",
        ),
        # Back-edge cycle from work_item -> work_order (must be avoided!)
        GuidedWorkflowRelation(
            namespace="acme_ops",
            source_entity="acme_ops.work_item",
            target_entity="acme_ops.work_order",
            code="parent_order",
            display_name="Parent Order",
            cardinality="many_to_one",
            min_card=1,
            navigation_role="parent",
        ),
        # Multi-transition branch -> SWITCH
        GuidedWorkflowRelation(
            namespace="acme_ops",
            source_entity="acme_ops.work_order",
            target_entity="acme_ops.stage",
            code="stage_routing",
            display_name="Stage Routing",
            cardinality="many_to_one",
            min_card=0,
            navigation_role="workflow_transition",
            allowed_transitions=("approve", "escalate", "archive"),
        ),
        # Hierarchical self-loop (allowed once as bounded FOREACH)
        GuidedWorkflowRelation(
            namespace="acme_ops",
            source_entity="acme_ops.folder_node",
            target_entity="acme_ops.folder_node",
            code="subfolders",
            display_name="Subfolders",
            cardinality="one_to_many",
            min_card=0,
            is_hierarchical=True,
            navigation_role="child",
        ),
        # Non-hierarchical self-loop (must be skipped as cycle)
        GuidedWorkflowRelation(
            namespace="acme_ops",
            source_entity="acme_ops.site",
            target_entity="acme_ops.site",
            code="mirror_site",
            display_name="Mirror Site",
            cardinality="one_to_one",
            min_card=0,
            is_hierarchical=False,
            navigation_role="related",
        ),
    )

    actions = (
        GuidedWorkflowActionBinding(
            action_name="acme_ops.dispatch_order",
            entity_fqn="acme_ops.work_order",
            method_name="dispatch_order",
            class_name="acme_ops/WorkOrder",
            display_name="Dispatch Order",
            required_permission="acme_ops.work_order.dispatch",
            is_async=True,
            params_schema={
                "type": "object",
                "properties": {
                    "priority": {"type": "string", "enum": ["normal", "high"]},
                    "restricted_pin": {"type": "string"},
                },
                "required": ["priority", "restricted_pin"],
            },
        ),
        GuidedWorkflowActionBinding(
            action_name="acme_ops.audit_order",
            entity_fqn="acme_ops.work_order",
            method_name="audit_order",
            class_name="acme_ops/WorkOrder",
            display_name="Audit Order",
            required_permission="acme_ops.work_order.audit",
            is_async=True,
            step_up_required=True,
            params_schema={
                "type": "object",
                "properties": {"reason": {"type": "string"}},
                "required": ["reason"],
            },
        ),
        GuidedWorkflowActionBinding(
            action_name="acme_ops.verify_item",
            entity_fqn="acme_ops.work_item",
            method_name="verify_item",
            class_name="acme_ops/WorkItem",
            display_name="Verify Item",
            required_permission="acme_ops.work_item.verify",
            is_async=True,
        ),
    )

    return GuidedWorkflowCatalog(
        entities=(site, work_order, work_item, stage, folder, core_org),
        relations=relations,
        action_bindings=actions,
    )


def test_generates_branching_foreach_and_wait_event_nodes() -> None:
    catalog = _synthetic_catalog()
    result = generate_guided_workflow(
        catalog,
        "acme_ops",
        "work_order",
        active_permissions={
            "acme_ops.work_order.read",
            "acme_ops.work_order.dispatch",
            "acme_ops.work_order.audit",
            "acme_ops.work_item.verify",
        },
    )

    node_types = {n.node_type for n in result.spec.nodes}
    assert {"SEQUENCE", "IF", "SWITCH", "FOREACH", "WAIT_EVENT", "ACTION"} <= node_types
    assert result.workflow_name == "guided.acme_ops.work_order"
    assert len(result.spec_hash) == 64

    # SWITCH for allowed_transitions has 3 CASE edges + 1 DEFAULT edge.
    transition_switches = [
        n for n in result.spec.nodes if n.node_type == "SWITCH" and "transition" in n.node_key
    ]
    assert len(transition_switches) == 1
    tr_edges = [e for e in result.spec.edges if e.parent_node_key == transition_switches[0].node_key]
    assert [e.switch_case_value for e in tr_edges if e.branch_kind == "CASE"] == [0, 1, 2]
    assert any(e.branch_kind == "DEFAULT" and e.is_default for e in tr_edges)

    # SWITCH for multiple permitted entity actions has 2 CASE edges + DEFAULT.
    action_switches = [
        n for n in result.spec.nodes if n.node_type == "SWITCH" and "action" in n.node_key
    ]
    assert len(action_switches) == 1
    act_edges = [e for e in result.spec.edges if e.parent_node_key == action_switches[0].node_key]
    assert [e.switch_case_value for e in act_edges if e.branch_kind == "CASE"] == [0, 1]

    # FOREACH for one_to_many work_item children with BODY edge.
    foreach_nodes = [n for n in result.spec.nodes if n.node_type == "FOREACH"]
    assert len(foreach_nodes) == 1
    assert any(
        e.parent_node_key == foreach_nodes[0].node_key and e.branch_kind == "BODY"
        for e in result.spec.edges
    )

    # WAIT_EVENT + matching signal_wait event_triggers for async actions.
    wait_nodes = [n for n in result.spec.nodes if n.node_type == "WAIT_EVENT"]
    assert len(wait_nodes) >= 2
    trigger_events = {t.event for t in result.spec.event_triggers}
    for wn in wait_nodes:
        assert wn.wait_event_type in trigger_events
        assert wn.wait_correlation_var == "correlationKey"

    # Cycle from work_item -> work_order was detected and avoided.
    assert result.plan.cycles_avoided >= 1

    # G1 restricted attributes never appear in plan attributes or action schemas.
    assert result.plan.restricted_attributes_omitted >= 2
    serialized = json.dumps(result.to_dict())
    assert "restricted_pin" not in serialized
    assert "vault_secret_ref" not in serialized


def test_permission_filtering_by_active_role() -> None:
    catalog = _synthetic_catalog()
    # Role with read + only dispatch (no audit, no verify).
    result = generate_guided_workflow(
        catalog,
        "acme_ops",
        "work_order",
        record_id="42",
        active_permissions={"acme_ops.work_order.read", "acme_ops.work_order.dispatch"},
    )
    assert result.plan.filtered_actions_count == 2
    action_names = {n.action_name for n in result.spec.nodes if n.action_name}
    assert "acme_ops.dispatch_order" in action_names
    assert "acme_ops.audit_order" not in action_names
    assert "acme_ops.verify_item" not in action_names

    # Single permitted action uses IF (not SWITCH).
    assert any(n.node_type == "IF" and "action" in n.node_key for n in result.spec.nodes)
    assert not any(n.node_type == "SWITCH" and "action" in n.node_key for n in result.spec.nodes)


def test_platform_namespace_requires_god_architect_or_admin() -> None:
    catalog = _synthetic_catalog()
    with pytest.raises(PermissionError, match="GS403"):
        generate_guided_workflow(catalog, "core", "organization", is_god_architect=False)

    ok = generate_guided_workflow(catalog, "core", "organization", is_god_architect=True)
    assert ok.workflow_name == "guided.core.organization"


def test_hierarchical_and_non_hierarchical_self_loops_are_cycle_safe() -> None:
    catalog = _synthetic_catalog()

    # Hierarchical self-loop emits exactly one bounded FOREACH step and terminates cleanly.
    folder_res = generate_guided_workflow(catalog, "acme_ops", "folder_node", max_depth=4)
    foreach_nodes = [n for n in folder_res.spec.nodes if n.node_type == "FOREACH"]
    assert len(foreach_nodes) == 1
    assert folder_res.plan.cycles_avoided == 0

    # Non-hierarchical self-loop on site is skipped and counted as cycle avoided.
    site_res = generate_guided_workflow(catalog, "acme_ops", "site", max_depth=4)
    assert site_res.plan.cycles_avoided >= 1


def test_deterministic_spec_hash_across_reordered_catalog() -> None:
    cat_a = _synthetic_catalog()
    cat_b = GuidedWorkflowCatalog(
        entities=tuple(reversed(cat_a.entities)),
        relations=tuple(reversed(cat_a.relations)),
        action_bindings=tuple(reversed(cat_a.action_bindings)),
    )
    res_a = generate_guided_workflow(
        cat_a, "acme_ops", "work_order", active_permissions={"acme_ops.work_order.read", "acme_ops.work_order.dispatch"}
    )
    res_b = generate_guided_workflow(
        cat_b, "acme_ops", "work_order", active_permissions={"acme_ops.work_order.read", "acme_ops.work_order.dispatch"}
    )
    assert res_a.spec_hash == res_b.spec_hash
    assert res_a.spec.to_db_spec() == res_b.spec.to_db_spec()
    assert res_a.plan.to_dict() == res_b.plan.to_dict()


def test_deploy_guided_workflow_pg_is_idempotent() -> None:
    catalog = _synthetic_catalog()
    result = generate_guided_workflow(
        catalog, "acme_ops", "work_order", active_permissions={"acme_ops.work_order.read"}
    )

    class _FakeCursor:
        def __init__(self, row: Optional[tuple[Any, ...]]) -> None:
            self._row = row

        def fetchone(self) -> Optional[tuple[Any, ...]]:
            return self._row

    class _FakeConn:
        def __init__(self) -> None:
            self.deployed_specs: list[dict[str, Any]] = []
            self.stored_desc: Optional[str] = None
            self.minor = 0

        def execute(self, query: Any, params: Any = None) -> _FakeCursor:
            sql = str(query)
            if "FROM wf.workflow_def" in sql:
                if self.stored_desc is None:
                    return _FakeCursor(None)
                return _FakeCursor((10, 100 + self.minor, 1000, 1, self.minor, self.stored_desc))
            if "wf_repo_deploy_workflow_graph" in sql:
                spec_doc = json.loads(params[0])
                self.deployed_specs.append(spec_doc)
                self.stored_desc = spec_doc["description"]
                self.minor += 1
                return _FakeCursor(
                    (
                        {
                            "workflow_def_id": 10,
                            "workflow_version_id": 100 + self.minor,
                            "root_node_id": 1000,
                            "name": spec_doc["name"],
                            "created_definition": self.minor == 1,
                            "active": True,
                        },
                    )
                )
            raise AssertionError(f"Unexpected SQL: {sql}")

    conn = _FakeConn()
    first = deploy_guided_workflow_pg(conn, result)
    assert first["reused"] is False
    assert len(conn.deployed_specs) == 1

    # Second deploy with identical metadata reuses the active version without creating a duplicate.
    second = deploy_guided_workflow_pg(conn, result)
    assert second["reused"] is True
    assert len(conn.deployed_specs) == 1
