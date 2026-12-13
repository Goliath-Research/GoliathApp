"""Generic auto-generated branching guided workflow generator (Semantic UI Phase 3).

100% child-app agnostic: inspects semantic entities, attributes (with G1 'restricted'
exclusions), relations (cardinality, hierarchy, navigation_role, allowed_transitions),
and Meta.Methods / portal.semantic_action_binding rows to synthesize a deterministic,
idempotent, versioned, cycle-safe, permission-filtered ``WorkflowDefinitionSpec`` plus
a typed ``GuidedWorkflowPlan`` for step-by-step operator execution.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from typing import Any, Literal, Mapping, Optional, Protocol, Sequence

from contract.workflow_definition_spec import (
    EventTriggerSpec,
    WorkflowDefinitionSpec,
    WorkflowEdgeSpec,
    WorkflowInputBindingSpec,
    WorkflowNodeSpec,
    WorkflowOutputBindingSpec,
    WorkflowScopeDefaultSpec,
)

PLATFORM_SEMANTIC_NAMESPACES = frozenset({"platform", "portal", "core"})
GUIDED_STEP_ACTION = "workflow.guided.step"
GUIDED_SKIP_ACTION = "workflow.const_bool"

GuidedStepKind = Literal[
    "entity_form",
    "relation_link",
    "branch_if",
    "branch_switch",
    "foreach_children",
    "action_invoke",
    "wait_event",
]

_SAFE_KEY_RE = re.compile(r"[^a-z0-9_]+")
_NAV_ROLE_ORDER: dict[str, int] = {
    "parent": 0,
    "lookup": 1,
    "child": 2,
    "related": 3,
    "workflow_transition": 4,
}


def _safe_key(raw: str) -> str:
    cleaned = _SAFE_KEY_RE.sub("_", raw.strip().lower()).strip("_")
    return cleaned or "step"


def _humanize(code: str) -> str:
    return code.replace(".", " ").replace("_", " ").replace("-", " ").strip().title() or code


@dataclass(frozen=True)
class GuidedWorkflowAttribute:
    code: str
    column_name: str
    json_type: str
    role: str = "detail"
    sensitivity: str = "none"
    required: bool = False
    display_name: Optional[str] = None
    reference_entity: Optional[str] = None
    enum_values: tuple[str, ...] = ()


@dataclass(frozen=True)
class GuidedWorkflowEntity:
    namespace: str
    code: str
    display_name: str
    description: str = ""
    meta_class_name: Optional[str] = None
    required_permission: Optional[str] = None
    attributes: tuple[GuidedWorkflowAttribute, ...] = ()

    @property
    def fqn(self) -> str:
        return f"{self.namespace}.{self.code}"


@dataclass(frozen=True)
class GuidedWorkflowRelation:
    namespace: str
    source_entity: str
    target_entity: str
    code: str
    display_name: str
    description: str = ""
    inverse_code: Optional[str] = None
    cardinality: str = "one_to_many"
    min_card: int = 0
    max_card: Optional[int] = None
    is_hierarchical: bool = False
    source_attribute_code: Optional[str] = None
    target_attribute_code: Optional[str] = None
    navigation_role: str = "related"
    allowed_transitions: tuple[str, ...] = ()
    required_permission: Optional[str] = None


@dataclass(frozen=True)
class GuidedWorkflowActionBinding:
    action_name: str
    entity_fqn: str
    method_name: Optional[str] = None
    class_name: Optional[str] = None
    display_name: Optional[str] = None
    description: str = ""
    required_permission: Optional[str] = None
    step_up_required: bool = False
    is_async: bool = True
    wait_event_type: Optional[str] = None
    params_schema: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class GuidedWorkflowCatalog:
    entities: tuple[GuidedWorkflowEntity, ...]
    relations: tuple[GuidedWorkflowRelation, ...] = ()
    action_bindings: tuple[GuidedWorkflowActionBinding, ...] = ()


@dataclass(frozen=True)
class GuidedWorkflowBranchOption:
    option_key: str
    label: str
    case_value: int
    node_key: str
    action_name: Optional[str] = None
    target_entity: Optional[str] = None
    transition_code: Optional[str] = None
    description: str = ""
    step_up_required: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "optionKey": self.option_key,
            "label": self.label,
            "caseValue": self.case_value,
            "nodeKey": self.node_key,
            "actionName": self.action_name,
            "targetEntity": self.target_entity,
            "transitionCode": self.transition_code,
            "description": self.description,
            "stepUpRequired": self.step_up_required,
        }


@dataclass(frozen=True)
class GuidedWorkflowStep:
    step_key: str
    node_key: str
    step_kind: GuidedStepKind
    title: str
    description: str
    entity_namespace: str
    entity_code: str
    depth: int
    required: bool = True
    relation_code: Optional[str] = None
    cardinality: Optional[str] = None
    navigation_role: Optional[str] = None
    is_hierarchical: bool = False
    source_attribute_code: Optional[str] = None
    target_attribute_code: Optional[str] = None
    target_entity: Optional[str] = None
    attributes: tuple[dict[str, Any], ...] = ()
    branches: tuple[GuidedWorkflowBranchOption, ...] = ()
    branch_var: Optional[str] = None
    collection_var: Optional[str] = None
    action_name: Optional[str] = None
    method_name: Optional[str] = None
    params_schema: Mapping[str, Any] = field(default_factory=dict)
    step_up_required: bool = False
    wait_event_type: Optional[str] = None
    wait_correlation_var: Optional[str] = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "stepKey": self.step_key,
            "nodeKey": self.node_key,
            "stepKind": self.step_kind,
            "title": self.title,
            "description": self.description,
            "entityNamespace": self.entity_namespace,
            "entityCode": self.entity_code,
            "depth": self.depth,
            "required": self.required,
            "relationCode": self.relation_code,
            "cardinality": self.cardinality,
            "navigationRole": self.navigation_role,
            "isHierarchical": self.is_hierarchical,
            "sourceAttributeCode": self.source_attribute_code,
            "targetAttributeCode": self.target_attribute_code,
            "targetEntity": self.target_entity,
            "attributes": list(self.attributes),
            "branches": [b.to_dict() for b in self.branches],
            "branchVar": self.branch_var,
            "collectionVar": self.collection_var,
            "actionName": self.action_name,
            "methodName": self.method_name,
            "paramsSchema": dict(self.params_schema),
            "stepUpRequired": self.step_up_required,
            "waitEventType": self.wait_event_type,
            "waitCorrelationVar": self.wait_correlation_var,
        }


@dataclass(frozen=True)
class GuidedWorkflowPlan:
    workflow_name: str
    entity_namespace: str
    entity_code: str
    entity_display_name: str
    record_id: Optional[str]
    max_depth: int
    spec_hash: str
    cycles_avoided: int
    restricted_attributes_omitted: int
    filtered_actions_count: int
    steps: tuple[GuidedWorkflowStep, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "workflowName": self.workflow_name,
            "entityNamespace": self.entity_namespace,
            "entityCode": self.entity_code,
            "entityDisplayName": self.entity_display_name,
            "recordId": self.record_id,
            "maxDepth": self.max_depth,
            "specHash": self.spec_hash,
            "cyclesAvoided": self.cycles_avoided,
            "restrictedAttributesOmitted": self.restricted_attributes_omitted,
            "filteredActionsCount": self.filtered_actions_count,
            "steps": [s.to_dict() for s in self.steps],
        }


@dataclass(frozen=True)
class GuidedWorkflowGenerationResult:
    workflow_name: str
    spec_hash: str
    spec: WorkflowDefinitionSpec
    plan: GuidedWorkflowPlan

    def to_dict(self) -> dict[str, Any]:
        return {
            "workflowName": self.workflow_name,
            "specHash": self.spec_hash,
            "spec": self.spec.to_db_spec(),
            "plan": self.plan.to_dict(),
        }


class _PgCursorLike(Protocol):
    def fetchone(self) -> Optional[tuple[Any, ...]]: ...


class _PgConnectionLike(Protocol):
    def execute(self, query: Any, params: Any = None) -> _PgCursorLike: ...


def _visible_attribute_dicts(
    entity: GuidedWorkflowEntity,
) -> tuple[tuple[dict[str, Any], ...], int]:
    """Return G1-safe attribute descriptors and count of omitted 'restricted' attributes."""
    visible: list[dict[str, Any]] = []
    omitted = 0
    for attr in sorted(entity.attributes, key=lambda a: (a.role != "key", a.code)):
        if attr.sensitivity.strip().lower() == "restricted":
            omitted += 1
            continue
        visible.append(
            {
                "code": attr.code,
                "columnName": attr.column_name,
                "jsonType": attr.json_type,
                "role": attr.role,
                "sensitivity": attr.sensitivity,
                "required": attr.required,
                "displayName": attr.display_name or _humanize(attr.code),
                "referenceEntity": attr.reference_entity,
                "enumValues": list(attr.enum_values),
            }
        )
    return tuple(visible), omitted


def _permission_allowed(
    required_permission: Optional[str],
    active_permissions: Optional[frozenset[str]],
    is_god_architect: bool,
) -> bool:
    if is_god_architect:
        return True
    if not required_permission or not required_permission.strip():
        return True
    if active_permissions is None:
        return True
    return required_permission.strip() in active_permissions


class _GraphBuilder:
    def __init__(
        self,
        catalog: GuidedWorkflowCatalog,
        *,
        active_permissions: Optional[frozenset[str]],
        is_god_architect: bool,
        allow_platform_admin: bool,
        max_depth: int,
        include_incoming_children: bool,
        include_async_wait: bool,
    ) -> None:
        self._entities: dict[str, GuidedWorkflowEntity] = {
            e.fqn: e for e in sorted(catalog.entities, key=lambda e: (e.namespace, e.code))
        }
        self._relations = sorted(
            catalog.relations,
            key=lambda r: (
                r.source_entity,
                _NAV_ROLE_ORDER.get(r.navigation_role, 99),
                r.code,
                r.target_entity,
            ),
        )
        self._actions_by_entity: dict[str, list[GuidedWorkflowActionBinding]] = {}
        for binding in sorted(
            catalog.action_bindings,
            key=lambda a: (a.entity_fqn, a.action_name, a.method_name or ""),
        ):
            self._actions_by_entity.setdefault(binding.entity_fqn, []).append(binding)

        self._active_permissions = active_permissions
        self._is_god_architect = is_god_architect
        self._allow_platform_admin = allow_platform_admin
        self._max_depth = max_depth
        self._include_incoming_children = include_incoming_children
        self._include_async_wait = include_async_wait

        self.nodes: list[WorkflowNodeSpec] = []
        self.edges: list[WorkflowEdgeSpec] = []
        self.input_bindings: list[WorkflowInputBindingSpec] = []
        self.output_bindings: list[WorkflowOutputBindingSpec] = []
        self.scope_defaults: list[WorkflowScopeDefaultSpec] = []
        self.event_triggers: list[EventTriggerSpec] = []
        self.steps: list[GuidedWorkflowStep] = []
        self.cycles_avoided = 0
        self.restricted_attributes_omitted = 0
        self.filtered_actions_count = 0

        self._used_node_keys: set[str] = set()
        self._seen_events: set[str] = set()

    def _alloc_key(self, prefix: str) -> str:
        base = _safe_key(prefix)[:80]
        candidate = base
        suffix = 2
        while candidate in self._used_node_keys:
            candidate = f"{base}_{suffix}"
            suffix += 1
        self._used_node_keys.add(candidate)
        return candidate

    def _add_node(self, node: WorkflowNodeSpec) -> str:
        self.nodes.append(node)
        return node.node_key

    def _add_edge(
        self,
        parent: str,
        child: str,
        order: int = 0,
        branch_kind: Optional[
            Literal["SEQUENCE", "PARALLEL", "THEN", "ELSE", "CASE", "DEFAULT", "BODY"]
        ] = None,
        switch_case_value: Optional[int] = None,
        is_default: bool = False,
    ) -> None:
        self.edges.append(
            WorkflowEdgeSpec(
                parent_node_key=parent,
                child_node_key=child,
                child_order=order,
                branch_kind=branch_kind,
                switch_case_value=switch_case_value,
                is_default=is_default,
            )
        )

    def _add_skip_node(self, key_hint: str) -> str:
        key = self._alloc_key(f"skip_{key_hint}")
        self._add_node(
            WorkflowNodeSpec(
                node_key=key,
                node_type="ACTION",
                action_name=GUIDED_SKIP_ACTION,
                input_template={"tool": "workflow.compute", "value": False},
            )
        )
        return key

    def _register_event_trigger(self, event_type: str) -> None:
        if event_type in self._seen_events:
            return
        self._seen_events.add(event_type)
        self.event_triggers.append(
            EventTriggerSpec(
                event=event_type,
                mode="signal_wait",
                enabled=True,
            )
        )

    def _entity_accessible(self, entity: GuidedWorkflowEntity) -> bool:
        if entity.namespace.strip().lower() in PLATFORM_SEMANTIC_NAMESPACES:
            if not (self._is_god_architect or self._allow_platform_admin):
                return False
        return _permission_allowed(
            entity.required_permission,
            self._active_permissions,
            self._is_god_architect,
        )

    def _sanitize_params_schema(
        self,
        entity: GuidedWorkflowEntity,
        schema: Mapping[str, Any],
    ) -> dict[str, Any]:
        """Strip any G1 'restricted' entity attribute names from action parameter schemas."""
        restricted = {
            a.code for a in entity.attributes if a.sensitivity.strip().lower() == "restricted"
        } | {
            a.column_name
            for a in entity.attributes
            if a.sensitivity.strip().lower() == "restricted"
        }
        if not schema:
            return {}
        clean = dict(schema)
        raw_props = clean.get("properties")
        if isinstance(raw_props, Mapping) and restricted:
            clean_props = {k: v for k, v in raw_props.items() if k not in restricted}
            clean["properties"] = clean_props
            raw_req = clean.get("required")
            if isinstance(raw_req, list):
                clean["required"] = [r for r in raw_req if r not in restricted]
        return clean

    def build_root(
        self,
        root_entity: GuidedWorkflowEntity,
        record_id: Optional[str],
    ) -> str:
        root_seq_key = self._alloc_key("guided_root")
        self._add_node(WorkflowNodeSpec(node_key=root_seq_key, node_type="SEQUENCE"))
        self.scope_defaults.append(
            WorkflowScopeDefaultSpec(
                node_key=root_seq_key,
                var_name="correlationKey",
                default_expr="${var.executionScopeId}",
            )
        )

        child_order = 0
        visible_attrs, omitted = _visible_attribute_dicts(root_entity)
        self.restricted_attributes_omitted += omitted

        # Step 1: Root entity create/update (IF when no record_id is pre-bound, direct ACTION when bound).
        if record_id is not None and record_id.strip():
            root_step_key = self._alloc_key(f"step_root_{root_entity.namespace}_{root_entity.code}")
            self._add_node(
                WorkflowNodeSpec(
                    node_key=root_step_key,
                    node_type="ACTION",
                    action_name=GUIDED_STEP_ACTION,
                    input_template={
                        "tool": "workflow.compute",
                        "step_key": root_step_key,
                        "step_kind": "entity_form",
                        "entity_namespace": root_entity.namespace,
                        "entity_code": root_entity.code,
                        "record_id": record_id.strip(),
                    },
                )
            )
            self.output_bindings.append(
                WorkflowOutputBindingSpec(
                    node_key=root_step_key,
                    var_name="root_record_id",
                    source_kind="output_path",
                    source_json_path="$.record_id",
                )
            )
            self._add_edge(root_seq_key, root_step_key, order=child_order, branch_kind="SEQUENCE")
            child_order += 1
            self.steps.append(
                GuidedWorkflowStep(
                    step_key=root_step_key,
                    node_key=root_step_key,
                    step_kind="entity_form",
                    title=f"Review or update {root_entity.display_name}",
                    description=f"Confirm typed fields for {root_entity.fqn} record {record_id.strip()}.",
                    entity_namespace=root_entity.namespace,
                    entity_code=root_entity.code,
                    depth=0,
                    required=True,
                    attributes=visible_attrs,
                )
            )
        else:
            if_key = self._alloc_key(f"if_root_exists_{root_entity.code}")
            update_key = self._alloc_key(f"step_update_{root_entity.code}")
            create_key = self._alloc_key(f"step_create_{root_entity.code}")
            self._add_node(
                WorkflowNodeSpec(
                    node_key=if_key,
                    node_type="IF",
                    condition_var="has_existing_record",
                )
            )
            self.scope_defaults.append(
                WorkflowScopeDefaultSpec(
                    node_key=if_key,
                    var_name="has_existing_record",
                    default_expr="false",
                )
            )
            self._add_node(
                WorkflowNodeSpec(
                    node_key=update_key,
                    node_type="ACTION",
                    action_name=GUIDED_STEP_ACTION,
                    input_template={
                        "tool": "workflow.compute",
                        "step_key": update_key,
                        "step_kind": "entity_form",
                        "entity_namespace": root_entity.namespace,
                        "entity_code": root_entity.code,
                        "branch_choice": "existing",
                    },
                )
            )
            self._add_node(
                WorkflowNodeSpec(
                    node_key=create_key,
                    node_type="ACTION",
                    action_name=GUIDED_STEP_ACTION,
                    input_template={
                        "tool": "workflow.compute",
                        "step_key": create_key,
                        "step_kind": "entity_form",
                        "entity_namespace": root_entity.namespace,
                        "entity_code": root_entity.code,
                        "branch_choice": "create",
                    },
                )
            )
            for k in (update_key, create_key):
                self.output_bindings.append(
                    WorkflowOutputBindingSpec(
                        node_key=k,
                        var_name="root_record_id",
                        source_kind="output_path",
                        source_json_path="$.record_id",
                    )
                )
            self._add_edge(if_key, update_key, order=0, branch_kind="THEN")
            self._add_edge(if_key, create_key, order=0, branch_kind="ELSE")
            self._add_edge(root_seq_key, if_key, order=child_order, branch_kind="SEQUENCE")
            child_order += 1

            self.steps.append(
                GuidedWorkflowStep(
                    step_key=create_key,
                    node_key=if_key,
                    step_kind="entity_form",
                    title=f"Create or select {root_entity.display_name}",
                    description=(
                        f"Create a new {root_entity.display_name} record or select an existing record to continue."
                    ),
                    entity_namespace=root_entity.namespace,
                    entity_code=root_entity.code,
                    depth=0,
                    required=True,
                    attributes=visible_attrs,
                    branch_var="has_existing_record",
                    branches=(
                        GuidedWorkflowBranchOption(
                            option_key="create",
                            label=f"Create new {root_entity.display_name}",
                            case_value=0,
                            node_key=create_key,
                            target_entity=root_entity.fqn,
                            description=f"Author a new {root_entity.display_name} with typed fields.",
                        ),
                        GuidedWorkflowBranchOption(
                            option_key="existing",
                            label=f"Use existing {root_entity.display_name}",
                            case_value=1,
                            node_key=update_key,
                            target_entity=root_entity.fqn,
                            description=f"Select and optionally update an existing {root_entity.display_name}.",
                        ),
                    ),
                )
            )

        self._expand_entity(
            entity=root_entity,
            parent_seq_key=root_seq_key,
            start_order=child_order,
            depth=0,
            ancestry=frozenset({root_entity.fqn}),
            path_prefix=_safe_key(root_entity.code),
        )
        return root_seq_key

    def _outgoing_and_incoming_relations(
        self,
        entity: GuidedWorkflowEntity,
    ) -> list[tuple[GuidedWorkflowRelation, bool]]:
        """Return (relation, is_incoming_child) pairs in deterministic order."""
        pairs: list[tuple[GuidedWorkflowRelation, bool]] = []
        seen_signatures: set[tuple[str, str, str]] = set()
        for rel in self._relations:
            if rel.source_entity == entity.fqn:
                sig = (rel.source_entity, rel.target_entity, rel.code)
                if sig not in seen_signatures:
                    seen_signatures.add(sig)
                    pairs.append((rel, False))
        if self._include_incoming_children:
            for rel in self._relations:
                if (
                    rel.target_entity == entity.fqn
                    and rel.source_entity != entity.fqn
                    and rel.cardinality == "many_to_one"
                ):
                    inv_code = rel.inverse_code or f"{_safe_key(rel.source_entity.split('.')[-1])}_items"
                    sig = (entity.fqn, rel.source_entity, inv_code)
                    # Avoid duplicating when an explicit outgoing one_to_many already mirrors it.
                    already_outgoing = any(
                        r.source_entity == entity.fqn and r.target_entity == rel.source_entity
                        for r, incoming in pairs
                        if not incoming
                    )
                    if not already_outgoing and sig not in seen_signatures:
                        seen_signatures.add(sig)
                        synthetic_child = GuidedWorkflowRelation(
                            namespace=rel.namespace,
                            source_entity=entity.fqn,
                            target_entity=rel.source_entity,
                            code=inv_code,
                            display_name=rel.display_name,
                            description=rel.description,
                            inverse_code=rel.code,
                            cardinality="one_to_many",
                            min_card=0,
                            max_card=None,
                            is_hierarchical=rel.is_hierarchical,
                            source_attribute_code=rel.target_attribute_code,
                            target_attribute_code=rel.source_attribute_code,
                            navigation_role="child",
                            allowed_transitions=rel.allowed_transitions,
                            required_permission=rel.required_permission,
                        )
                        pairs.append((synthetic_child, True))
        return pairs

    def _expand_entity(
        self,
        *,
        entity: GuidedWorkflowEntity,
        parent_seq_key: str,
        start_order: int,
        depth: int,
        ancestry: frozenset[str],
        path_prefix: str,
    ) -> int:
        order = start_order

        # 1. Traverse relations if depth allows.
        if depth < self._max_depth:
            for rel, _is_incoming in self._outgoing_and_incoming_relations(entity):
                if not _permission_allowed(
                    rel.required_permission,
                    self._active_permissions,
                    self._is_god_architect,
                ):
                    continue
                target = self._entities.get(rel.target_entity)
                if target is None or not self._entity_accessible(target):
                    continue

                # Cycle safety + is_hierarchical guard.
                is_self_loop = target.fqn == entity.fqn
                if is_self_loop and not rel.is_hierarchical:
                    self.cycles_avoided += 1
                    continue
                if not is_self_loop and target.fqn in ancestry:
                    self.cycles_avoided += 1
                    continue

                rel_path = f"{path_prefix}_{_safe_key(rel.code)}"
                visible_target_attrs, omitted = _visible_attribute_dicts(target)
                self.restricted_attributes_omitted += omitted

                # Case A: Workflow transition / alternative branches (allowed_transitions or navigation_role='workflow_transition')
                if rel.navigation_role == "workflow_transition" or len(rel.allowed_transitions) > 0:
                    order = self._emit_transition_branch(
                        entity=entity,
                        target=target,
                        rel=rel,
                        rel_path=rel_path,
                        target_attrs=visible_target_attrs,
                        parent_seq_key=parent_seq_key,
                        order=order,
                        depth=depth + 1,
                    )
                    continue

                # Case B: One-to-many / many-to-many children -> FOREACH
                if rel.cardinality in ("one_to_many", "many_to_many") or (
                    is_self_loop and rel.is_hierarchical
                ):
                    order = self._emit_foreach_children(
                        entity=entity,
                        target=target,
                        rel=rel,
                        rel_path=rel_path,
                        target_attrs=visible_target_attrs,
                        parent_seq_key=parent_seq_key,
                        order=order,
                        depth=depth + 1,
                        ancestry=ancestry,
                        allow_recurse=not is_self_loop,
                    )
                    continue

                # Case C: One-to-one / many-to-one lookup or parent link
                order = self._emit_single_relation_link(
                    entity=entity,
                    target=target,
                    rel=rel,
                    rel_path=rel_path,
                    target_attrs=visible_target_attrs,
                    parent_seq_key=parent_seq_key,
                    order=order,
                    depth=depth + 1,
                )

        # 2. Emit entity-bound actions / Meta.Methods (permission-filtered).
        order = self._emit_entity_actions(
            entity=entity,
            parent_seq_key=parent_seq_key,
            order=order,
            depth=depth,
            path_prefix=path_prefix,
        )
        return order

    def _emit_transition_branch(
        self,
        *,
        entity: GuidedWorkflowEntity,
        target: GuidedWorkflowEntity,
        rel: GuidedWorkflowRelation,
        rel_path: str,
        target_attrs: tuple[dict[str, Any], ...],
        parent_seq_key: str,
        order: int,
        depth: int,
    ) -> int:
        transitions = tuple(
            dict.fromkeys(t.strip() for t in rel.allowed_transitions if t and t.strip())
        ) or (rel.code,)

        if len(transitions) >= 2:
            switch_key = self._alloc_key(f"switch_transition_{rel_path}")
            switch_var = f"transition_{_safe_key(rel_path)}"
            self._add_node(
                WorkflowNodeSpec(
                    node_key=switch_key,
                    node_type="SWITCH",
                    switch_var=switch_var,
                )
            )
            self.scope_defaults.append(
                WorkflowScopeDefaultSpec(
                    node_key=switch_key,
                    var_name=switch_var,
                    default_expr="0",
                )
            )
            branch_options: list[GuidedWorkflowBranchOption] = []
            for idx, tr_code in enumerate(transitions):
                case_node_key = self._alloc_key(f"step_transition_{rel_path}_{tr_code}")
                self._add_node(
                    WorkflowNodeSpec(
                        node_key=case_node_key,
                        node_type="ACTION",
                        action_name=GUIDED_STEP_ACTION,
                        input_template={
                            "tool": "workflow.compute",
                            "step_key": case_node_key,
                            "step_kind": "branch_switch",
                            "entity_namespace": target.namespace,
                            "entity_code": target.code,
                            "relation_code": rel.code,
                            "branch_choice": tr_code,
                        },
                    )
                )
                self._add_edge(
                    switch_key,
                    case_node_key,
                    order=idx,
                    branch_kind="CASE",
                    switch_case_value=idx,
                )
                branch_options.append(
                    GuidedWorkflowBranchOption(
                        option_key=tr_code,
                        label=_humanize(tr_code),
                        case_value=idx,
                        node_key=case_node_key,
                        target_entity=target.fqn,
                        transition_code=tr_code,
                        description=f"Follow transition '{tr_code}' to {target.display_name}.",
                    )
                )

            default_key = self._add_skip_node(f"default_{rel_path}")
            self._add_edge(
                switch_key,
                default_key,
                order=len(transitions),
                branch_kind="DEFAULT",
                is_default=True,
            )
            self._add_edge(parent_seq_key, switch_key, order=order, branch_kind="SEQUENCE")
            self.steps.append(
                GuidedWorkflowStep(
                    step_key=switch_key,
                    node_key=switch_key,
                    step_kind="branch_switch",
                    title=f"Choose next path: {rel.display_name}",
                    description=(
                        rel.description
                        or f"Select one of {len(transitions)} valid transitions from {entity.display_name} to {target.display_name}."
                    ),
                    entity_namespace=target.namespace,
                    entity_code=target.code,
                    depth=depth,
                    required=rel.min_card >= 1,
                    relation_code=rel.code,
                    cardinality=rel.cardinality,
                    navigation_role=rel.navigation_role,
                    target_entity=target.fqn,
                    attributes=target_attrs,
                    branch_var=switch_var,
                    branches=tuple(branch_options),
                )
            )
            return order + 1

        # Single transition -> IF branch (execute vs skip).
        tr_code = transitions[0]
        if_key = self._alloc_key(f"if_transition_{rel_path}")
        cond_var = f"do_{_safe_key(rel_path)}"
        then_key = self._alloc_key(f"step_transition_{rel_path}_{tr_code}")
        else_key = self._add_skip_node(f"transition_{rel_path}")
        self._add_node(
            WorkflowNodeSpec(
                node_key=if_key,
                node_type="IF",
                condition_var=cond_var,
            )
        )
        self.scope_defaults.append(
            WorkflowScopeDefaultSpec(
                node_key=if_key,
                var_name=cond_var,
                default_expr="true" if rel.min_card >= 1 else "false",
            )
        )
        self._add_node(
            WorkflowNodeSpec(
                node_key=then_key,
                node_type="ACTION",
                action_name=GUIDED_STEP_ACTION,
                input_template={
                    "tool": "workflow.compute",
                    "step_key": then_key,
                    "step_kind": "branch_if",
                    "entity_namespace": target.namespace,
                    "entity_code": target.code,
                    "relation_code": rel.code,
                    "branch_choice": tr_code,
                },
            )
        )
        self._add_edge(if_key, then_key, order=0, branch_kind="THEN")
        self._add_edge(if_key, else_key, order=0, branch_kind="ELSE")
        self._add_edge(parent_seq_key, if_key, order=order, branch_kind="SEQUENCE")
        self.steps.append(
            GuidedWorkflowStep(
                step_key=if_key,
                node_key=if_key,
                step_kind="branch_if",
                title=f"Transition: {rel.display_name}",
                description=rel.description or f"Optionally apply '{tr_code}' to {target.display_name}.",
                entity_namespace=target.namespace,
                entity_code=target.code,
                depth=depth,
                required=rel.min_card >= 1,
                relation_code=rel.code,
                cardinality=rel.cardinality,
                navigation_role=rel.navigation_role,
                target_entity=target.fqn,
                attributes=target_attrs,
                branch_var=cond_var,
                branches=(
                    GuidedWorkflowBranchOption(
                        option_key=tr_code,
                        label=_humanize(tr_code),
                        case_value=1,
                        node_key=then_key,
                        target_entity=target.fqn,
                        transition_code=tr_code,
                        description=f"Run transition '{tr_code}'.",
                    ),
                    GuidedWorkflowBranchOption(
                        option_key="skip",
                        label="Skip transition",
                        case_value=0,
                        node_key=else_key,
                        description="Continue without applying this transition.",
                    ),
                ),
            )
        )
        return order + 1

    def _emit_foreach_children(
        self,
        *,
        entity: GuidedWorkflowEntity,
        target: GuidedWorkflowEntity,
        rel: GuidedWorkflowRelation,
        rel_path: str,
        target_attrs: tuple[dict[str, Any], ...],
        parent_seq_key: str,
        order: int,
        depth: int,
        ancestry: frozenset[str],
        allow_recurse: bool,
    ) -> int:
        foreach_key = self._alloc_key(f"foreach_{rel_path}")
        body_seq_key = self._alloc_key(f"body_{rel_path}")
        item_step_key = self._alloc_key(f"step_child_{rel_path}")
        coll_var = f"items_{_safe_key(rel_path)}"
        item_var = f"item_{_safe_key(target.code)}"
        idx_var = f"idx_{_safe_key(target.code)}"

        self._add_node(
            WorkflowNodeSpec(
                node_key=foreach_key,
                node_type="FOREACH",
                foreach_collection_var=coll_var,
                foreach_item_var=item_var,
                foreach_index_var=idx_var,
                foreach_parallel=False,
            )
        )
        self.scope_defaults.append(
            WorkflowScopeDefaultSpec(
                node_key=foreach_key,
                var_name=coll_var,
                default_expr="[]",
            )
        )
        self._add_node(WorkflowNodeSpec(node_key=body_seq_key, node_type="SEQUENCE"))
        self._add_node(
            WorkflowNodeSpec(
                node_key=item_step_key,
                node_type="ACTION",
                action_name=GUIDED_STEP_ACTION,
                input_template={
                    "tool": "workflow.compute",
                    "step_key": item_step_key,
                    "step_kind": "foreach_children",
                    "entity_namespace": target.namespace,
                    "entity_code": target.code,
                    "relation_code": rel.code,
                },
            )
        )
        self.input_bindings.append(
            WorkflowInputBindingSpec(
                node_key=item_step_key,
                target_json_path="$.record_id",
                source_expr="${var.root_record_id}",
                is_required=False,
            )
        )

        self._add_edge(foreach_key, body_seq_key, order=0, branch_kind="BODY")
        self._add_edge(body_seq_key, item_step_key, order=0, branch_kind="SEQUENCE")
        self._add_edge(parent_seq_key, foreach_key, order=order, branch_kind="SEQUENCE")

        self.steps.append(
            GuidedWorkflowStep(
                step_key=foreach_key,
                node_key=foreach_key,
                step_kind="foreach_children",
                title=f"Add {rel.display_name} ({target.display_name} items)",
                description=(
                    rel.description
                    or f"Add one or more linked {target.display_name} child records for {entity.display_name}."
                ),
                entity_namespace=target.namespace,
                entity_code=target.code,
                depth=depth,
                required=rel.min_card >= 1,
                relation_code=rel.code,
                cardinality=rel.cardinality,
                navigation_role=rel.navigation_role,
                is_hierarchical=rel.is_hierarchical,
                source_attribute_code=rel.source_attribute_code,
                target_attribute_code=rel.target_attribute_code,
                target_entity=target.fqn,
                attributes=target_attrs,
                collection_var=coll_var,
            )
        )

        if allow_recurse and depth < self._max_depth:
            self._expand_entity(
                entity=target,
                parent_seq_key=body_seq_key,
                start_order=1,
                depth=depth,
                ancestry=ancestry | {target.fqn},
                path_prefix=rel_path,
            )
        return order + 1

    def _emit_single_relation_link(
        self,
        *,
        entity: GuidedWorkflowEntity,
        target: GuidedWorkflowEntity,
        rel: GuidedWorkflowRelation,
        rel_path: str,
        target_attrs: tuple[dict[str, Any], ...],
        parent_seq_key: str,
        order: int,
        depth: int,
    ) -> int:
        link_step_key = self._alloc_key(f"step_link_{rel_path}")
        self._add_node(
            WorkflowNodeSpec(
                node_key=link_step_key,
                node_type="ACTION",
                action_name=GUIDED_STEP_ACTION,
                input_template={
                    "tool": "workflow.compute",
                    "step_key": link_step_key,
                    "step_kind": "relation_link",
                    "entity_namespace": target.namespace,
                    "entity_code": target.code,
                    "relation_code": rel.code,
                },
            )
        )

        if rel.min_card == 0:
            if_key = self._alloc_key(f"if_link_{rel_path}")
            cond_var = f"link_{_safe_key(rel_path)}"
            skip_key = self._add_skip_node(f"link_{rel_path}")
            self._add_node(
                WorkflowNodeSpec(
                    node_key=if_key,
                    node_type="IF",
                    condition_var=cond_var,
                )
            )
            self.scope_defaults.append(
                WorkflowScopeDefaultSpec(
                    node_key=if_key,
                    var_name=cond_var,
                    default_expr="false",
                )
            )
            self._add_edge(if_key, link_step_key, order=0, branch_kind="THEN")
            self._add_edge(if_key, skip_key, order=0, branch_kind="ELSE")
            self._add_edge(parent_seq_key, if_key, order=order, branch_kind="SEQUENCE")
            self.steps.append(
                GuidedWorkflowStep(
                    step_key=link_step_key,
                    node_key=if_key,
                    step_kind="relation_link",
                    title=f"Link {rel.display_name} ({target.display_name})",
                    description=(
                        rel.description
                        or f"Optionally link or create a related {target.display_name} for {entity.display_name}."
                    ),
                    entity_namespace=target.namespace,
                    entity_code=target.code,
                    depth=depth,
                    required=False,
                    relation_code=rel.code,
                    cardinality=rel.cardinality,
                    navigation_role=rel.navigation_role,
                    source_attribute_code=rel.source_attribute_code,
                    target_attribute_code=rel.target_attribute_code,
                    target_entity=target.fqn,
                    attributes=target_attrs,
                    branch_var=cond_var,
                    branches=(
                        GuidedWorkflowBranchOption(
                            option_key="link",
                            label=f"Link {target.display_name}",
                            case_value=1,
                            node_key=link_step_key,
                            target_entity=target.fqn,
                            description=f"Select or create a {target.display_name} record.",
                        ),
                        GuidedWorkflowBranchOption(
                            option_key="skip",
                            label="Skip for now",
                            case_value=0,
                            node_key=skip_key,
                            description="Leave this optional link unset.",
                        ),
                    ),
                )
            )
        else:
            self._add_edge(parent_seq_key, link_step_key, order=order, branch_kind="SEQUENCE")
            self.steps.append(
                GuidedWorkflowStep(
                    step_key=link_step_key,
                    node_key=link_step_key,
                    step_kind="relation_link",
                    title=f"Link required {rel.display_name} ({target.display_name})",
                    description=(
                        rel.description
                        or f"Select or create the required {target.display_name} linked to {entity.display_name}."
                    ),
                    entity_namespace=target.namespace,
                    entity_code=target.code,
                    depth=depth,
                    required=True,
                    relation_code=rel.code,
                    cardinality=rel.cardinality,
                    navigation_role=rel.navigation_role,
                    source_attribute_code=rel.source_attribute_code,
                    target_attribute_code=rel.target_attribute_code,
                    target_entity=target.fqn,
                    attributes=target_attrs,
                )
            )
        return order + 1

    def _emit_action_with_optional_wait(
        self,
        *,
        entity: GuidedWorkflowEntity,
        binding: GuidedWorkflowActionBinding,
        action_path: str,
        depth: int,
    ) -> tuple[str, Optional[str], Optional[str]]:
        """Create an ACTION node (plus WAIT_EVENT in a SEQUENCE when async) and return entry node key."""
        action_key = self._alloc_key(f"act_{action_path}")
        self._add_node(
            WorkflowNodeSpec(
                node_key=action_key,
                node_type="ACTION",
                action_name=binding.action_name,
                input_template={},
            )
        )
        self.output_bindings.append(
            WorkflowOutputBindingSpec(
                node_key=action_key,
                var_name=f"result_{_safe_key(action_path)}",
                source_kind="output_path",
                source_json_path="$",
            )
        )

        needs_wait = (
            self._include_async_wait
            and binding.is_async
            and not binding.action_name.startswith("workflow.const_")
        )
        if not needs_wait:
            return action_key, None, None

        wait_event_type = (
            binding.wait_event_type
            or f"semantic.method.completed.{_safe_key(binding.action_name)}"
        )
        wait_key = self._alloc_key(f"wait_{action_path}")
        seq_key = self._alloc_key(f"seq_{action_path}")
        self._add_node(WorkflowNodeSpec(node_key=seq_key, node_type="SEQUENCE"))
        self._add_node(
            WorkflowNodeSpec(
                node_key=wait_key,
                node_type="WAIT_EVENT",
                wait_event_type=wait_event_type,
                wait_correlation_var="correlationKey",
            )
        )
        self._add_edge(seq_key, action_key, order=0, branch_kind="SEQUENCE")
        self._add_edge(seq_key, wait_key, order=1, branch_kind="SEQUENCE")
        self._register_event_trigger(wait_event_type)

        self.steps.append(
            GuidedWorkflowStep(
                step_key=wait_key,
                node_key=wait_key,
                step_kind="wait_event",
                title=f"Await {binding.display_name or _humanize(binding.method_name or binding.action_name)} result",
                description=(
                    f"Waiting for asynchronous completion event '{wait_event_type}' on {entity.display_name}."
                ),
                entity_namespace=entity.namespace,
                entity_code=entity.code,
                depth=depth,
                required=True,
                action_name=binding.action_name,
                method_name=binding.method_name,
                wait_event_type=wait_event_type,
                wait_correlation_var="correlationKey",
            )
        )
        return seq_key, wait_key, wait_event_type

    def _emit_entity_actions(
        self,
        *,
        entity: GuidedWorkflowEntity,
        parent_seq_key: str,
        order: int,
        depth: int,
        path_prefix: str,
    ) -> int:
        raw_actions = self._actions_by_entity.get(entity.fqn, [])
        permitted: list[GuidedWorkflowActionBinding] = []
        for binding in raw_actions:
            if _permission_allowed(
                binding.required_permission,
                self._active_permissions,
                self._is_god_architect,
            ):
                permitted.append(binding)
            else:
                self.filtered_actions_count += 1

        if not permitted:
            return order

        if len(permitted) == 1:
            binding = permitted[0]
            action_path = f"{path_prefix}_{_safe_key(binding.method_name or binding.action_name)}"
            if_key = self._alloc_key(f"if_action_{action_path}")
            cond_var = f"run_{_safe_key(action_path)}"
            self._add_node(
                WorkflowNodeSpec(
                    node_key=if_key,
                    node_type="IF",
                    condition_var=cond_var,
                )
            )
            self.scope_defaults.append(
                WorkflowScopeDefaultSpec(
                    node_key=if_key,
                    var_name=cond_var,
                    default_expr="true",
                )
            )
            clean_schema = self._sanitize_params_schema(entity, binding.params_schema)
            label = binding.display_name or _humanize(binding.method_name or binding.action_name)

            # Record action step BEFORE wait step so plan order matches runtime order.
            action_step_index = len(self.steps)
            entry_key, _wait_key, wait_event_type = self._emit_action_with_optional_wait(
                entity=entity,
                binding=binding,
                action_path=action_path,
                depth=depth,
            )
            skip_key = self._add_skip_node(f"action_{action_path}")
            self._add_edge(if_key, entry_key, order=0, branch_kind="THEN")
            self._add_edge(if_key, skip_key, order=0, branch_kind="ELSE")
            self._add_edge(parent_seq_key, if_key, order=order, branch_kind="SEQUENCE")

            action_step = GuidedWorkflowStep(
                step_key=if_key,
                node_key=if_key,
                step_kind="action_invoke",
                title=f"Run action: {label}",
                description=binding.description or f"Invoke {binding.action_name} on {entity.display_name}.",
                entity_namespace=entity.namespace,
                entity_code=entity.code,
                depth=depth,
                required=False,
                action_name=binding.action_name,
                method_name=binding.method_name or binding.action_name,
                params_schema=clean_schema,
                step_up_required=binding.step_up_required,
                wait_event_type=wait_event_type,
                branch_var=cond_var,
                branches=(
                    GuidedWorkflowBranchOption(
                        option_key=binding.action_name,
                        label=label,
                        case_value=1,
                        node_key=entry_key,
                        action_name=binding.action_name,
                        description=binding.description,
                        step_up_required=binding.step_up_required,
                    ),
                    GuidedWorkflowBranchOption(
                        option_key="skip",
                        label="Skip action",
                        case_value=0,
                        node_key=skip_key,
                        description="Finish without invoking this action.",
                    ),
                ),
            )
            self.steps.insert(action_step_index, action_step)
            return order + 1

        # Multiple actions -> SWITCH with CASE per permitted action + DEFAULT skip.
        switch_key = self._alloc_key(f"switch_action_{path_prefix}")
        switch_var = f"action_choice_{_safe_key(path_prefix)}"
        self._add_node(
            WorkflowNodeSpec(
                node_key=switch_key,
                node_type="SWITCH",
                switch_var=switch_var,
            )
        )
        self.scope_defaults.append(
            WorkflowScopeDefaultSpec(
                node_key=switch_key,
                var_name=switch_var,
                default_expr="0",
            )
        )

        branch_options: list[GuidedWorkflowBranchOption] = []
        switch_step_index = len(self.steps)
        merged_props: dict[str, Any] = {}
        for idx, binding in enumerate(permitted):
            action_path = f"{path_prefix}_{_safe_key(binding.method_name or binding.action_name)}"
            entry_key, _wait_key, _wait_event = self._emit_action_with_optional_wait(
                entity=entity,
                binding=binding,
                action_path=action_path,
                depth=depth,
            )
            self._add_edge(
                switch_key,
                entry_key,
                order=idx,
                branch_kind="CASE",
                switch_case_value=idx,
            )
            label = binding.display_name or _humanize(binding.method_name or binding.action_name)
            branch_options.append(
                GuidedWorkflowBranchOption(
                    option_key=binding.action_name,
                    label=label,
                    case_value=idx,
                    node_key=entry_key,
                    action_name=binding.action_name,
                    description=binding.description,
                    step_up_required=binding.step_up_required,
                )
            )
            clean_schema = self._sanitize_params_schema(entity, binding.params_schema)
            if isinstance(clean_schema.get("properties"), Mapping):
                merged_props[binding.action_name] = clean_schema

        default_key = self._add_skip_node(f"action_default_{path_prefix}")
        self._add_edge(
            switch_key,
            default_key,
            order=len(permitted),
            branch_kind="DEFAULT",
            is_default=True,
        )
        self._add_edge(parent_seq_key, switch_key, order=order, branch_kind="SEQUENCE")

        switch_step = GuidedWorkflowStep(
            step_key=switch_key,
            node_key=switch_key,
            step_kind="branch_switch",
            title=f"Choose action for {entity.display_name}",
            description=(
                f"Select one of {len(permitted)} permitted actions bound to {entity.display_name}."
            ),
            entity_namespace=entity.namespace,
            entity_code=entity.code,
            depth=depth,
            required=False,
            branch_var=switch_var,
            branches=tuple(branch_options),
            params_schema={"byAction": merged_props},
        )
        self.steps.insert(switch_step_index, switch_step)
        return order + 1


def generate_guided_workflow(
    catalog: GuidedWorkflowCatalog,
    namespace: str,
    entity_code: str,
    *,
    record_id: Optional[str] = None,
    active_permissions: Optional[Sequence[str] | frozenset[str] | set[str]] = None,
    is_god_architect: bool = False,
    allow_platform_admin: bool = False,
    max_depth: int = 3,
    include_incoming_children: bool = True,
    include_async_wait: bool = True,
    version_major: int = 1,
) -> GuidedWorkflowGenerationResult:
    """Deterministically generate a branching guided workflow definition + plan for any entity."""
    ns = namespace.strip().lower()
    code = entity_code.strip().lower()
    if not ns or not code:
        raise ValueError("namespace and entity_code are required")

    if ns in PLATFORM_SEMANTIC_NAMESPACES and not (is_god_architect or allow_platform_admin):
        raise PermissionError(
            f"GS403: generating guided workflows for platform namespace '{ns}' requires God Architect or an authorized admin role"
        )

    clamped_depth = max(1, min(max_depth, 6))
    perms_set: Optional[frozenset[str]] = (
        frozenset(p.strip() for p in active_permissions if p and p.strip())
        if active_permissions is not None
        else None
    )

    entity_map = {e.fqn: e for e in catalog.entities}
    fqn = f"{ns}.{code}"
    root_entity = entity_map.get(fqn)
    if root_entity is None:
        raise KeyError(f"GS404: semantic entity {fqn} not found in catalog")

    if not _permission_allowed(root_entity.required_permission, perms_set, is_god_architect):
        raise PermissionError(
            f"GS403: active role lacks required permission '{root_entity.required_permission}' for {fqn}"
        )

    builder = _GraphBuilder(
        catalog,
        active_permissions=perms_set,
        is_god_architect=is_god_architect,
        allow_platform_admin=allow_platform_admin,
        max_depth=clamped_depth,
        include_incoming_children=include_incoming_children,
        include_async_wait=include_async_wait,
    )
    root_node_key = builder.build_root(root_entity, record_id)

    workflow_name = f"guided.{ns}.{code}"
    preliminary_spec = WorkflowDefinitionSpec(
        name=workflow_name,
        description=f"Auto-generated guided workflow for {root_entity.display_name} ({fqn})",
        version_major=version_major,
        version_minor=0,
        is_active=True,
        root_node_key=root_node_key,
        nodes=builder.nodes,
        edges=builder.edges,
        input_bindings=builder.input_bindings,
        output_bindings=builder.output_bindings,
        scope_defaults=builder.scope_defaults,
        event_triggers=builder.event_triggers,
    )
    canonical_payload = json.dumps(
        preliminary_spec.to_db_spec(),
        sort_keys=True,
        separators=(",", ":"),
    )
    spec_hash = hashlib.sha256(canonical_payload.encode("utf-8")).hexdigest()

    final_spec = preliminary_spec.model_copy(
        update={
            "description": (
                f"Auto-generated guided workflow for {root_entity.display_name} ({fqn}) "
                f"[spec_hash={spec_hash[:16]}]"
            )
        }
    )

    plan = GuidedWorkflowPlan(
        workflow_name=workflow_name,
        entity_namespace=ns,
        entity_code=code,
        entity_display_name=root_entity.display_name,
        record_id=record_id.strip() if record_id and record_id.strip() else None,
        max_depth=clamped_depth,
        spec_hash=spec_hash,
        cycles_avoided=builder.cycles_avoided,
        restricted_attributes_omitted=builder.restricted_attributes_omitted,
        filtered_actions_count=builder.filtered_actions_count,
        steps=tuple(builder.steps),
    )
    return GuidedWorkflowGenerationResult(
        workflow_name=workflow_name,
        spec_hash=spec_hash,
        spec=final_spec,
        plan=plan,
    )


def deploy_guided_workflow_pg(
    conn: _PgConnectionLike,
    result: GuidedWorkflowGenerationResult,
    *,
    activate: bool = True,
) -> dict[str, Any]:
    """Idempotently persist a generated workflow definition through ``wf.wf_repo_deploy_workflow_graph``."""
    marker = f"[spec_hash={result.spec_hash[:16]}]"
    existing = conn.execute(
        """
        SELECT wd.id, wv.id, wv.root_node_id, wv.version_major, wv.version_minor, wd.description
        FROM wf.workflow_def wd
        JOIN wf.workflow_version wv ON wv.workflow_def_id = wd.id AND wv.is_active = true
        WHERE wd.name = %s
        ORDER BY wv.version_major DESC, wv.version_minor DESC
        LIMIT 1
        """,
        (result.workflow_name,),
    ).fetchone()
    if existing is not None and isinstance(existing[5], str) and marker in existing[5]:
        return {
            "workflow_def_id": int(existing[0]),
            "workflow_version_id": int(existing[1]),
            "root_node_id": int(existing[2]) if existing[2] is not None else None,
            "version_major": int(existing[3]),
            "version_minor": int(existing[4]),
            "name": result.workflow_name,
            "spec_hash": result.spec_hash,
            "reused": True,
        }

    row = conn.execute(
        "SELECT wf.wf_repo_deploy_workflow_graph(%s::jsonb, %s)",
        (json.dumps(result.spec.to_db_spec()), activate),
    ).fetchone()
    if row is None or row[0] is None:
        raise RuntimeError("wf.wf_repo_deploy_workflow_graph returned no payload")
    payload = row[0] if isinstance(row[0], dict) else json.loads(str(row[0]))
    payload["spec_hash"] = result.spec_hash
    payload["reused"] = False
    return payload
