"""Core and engine semantic catalog entries shipped with GoliathApp."""

from __future__ import annotations

from goliath_app.inv.semantic import INV_ENTITIES, INV_RELATIONS, INV_REQUESTS
from goliath_app.semantic.filters import FilterOp, FilterTemplate, Predicate
from goliath_app.semantic.models import (
    AccessAuditRow,
    BreakGlassGrantRow,
    FilterOrganizationsParams,
    ListAccessAuditParams,
    ListBreakGlassGrantsParams,
    ListOrganizationsParams,
    ListRolesParams,
    ListScopesParams,
    ListUsersParams,
    ListWorkersParams,
    ListWorkflowRunsParams,
    OrganizationRow,
    RoleRow,
    ScopeRow,
    UserRow,
    WorkerRow,
    WorkflowRunRow,
    WorkflowRunsByStateParams,
    WorkflowRunStateCountRow,
)
from goliath_app.semantic.spec import (
    SemanticAttributeSpec,
    SemanticEntitySpec,
    SemanticRelationSpec,
    SemanticRequestSpec,
)

ORGANIZATION_ENTITY = SemanticEntitySpec(
    namespace="core",
    code="organization",
    display_name="Organization",
    description="Generic GoliathApp organization tenancy record.",
    schema_version="1",
    row_model=OrganizationRow,
    storage_relation='portal."Organizations"',
    attributes=(
        SemanticAttributeSpec("organization_id", "ID", "integer", "key", ()),
        SemanticAttributeSpec(
            "name",
            "Name",
            "string",
            "filter",
            (FilterOp.EQ.value, FilterOp.STARTS_WITH.value),
        ),
        SemanticAttributeSpec("active", "Active", "boolean", "list", ()),
    ),
)

USER_ENTITY = SemanticEntitySpec(
    namespace="core",
    code="user",
    display_name="User",
    description="Portal user directory record scoped to the operator's granted scopes.",
    schema_version="1",
    row_model=UserRow,
    storage_relation='"RBAC"."Users"',
    attributes=(
        SemanticAttributeSpec("user_id", "user_id", "integer", "key", ()),
        SemanticAttributeSpec("full_name", "full_name", "string", "list", ()),
        SemanticAttributeSpec("email", "email", "string", "list", ()),
        SemanticAttributeSpec("active", "active", "boolean", "list", ()),
    ),
)

ROLE_ENTITY = SemanticEntitySpec(
    namespace="core",
    code="role",
    display_name="Role",
    description="RBAC role definition.",
    schema_version="1",
    row_model=RoleRow,
    storage_relation='"RBAC"."Roles"',
    attributes=(
        SemanticAttributeSpec("role_id", "role_id", "integer", "key", ()),
        SemanticAttributeSpec("name", "name", "string", "list", ()),
        SemanticAttributeSpec("bypass_scope", "bypass_scope", "boolean", "list", ()),
    ),
)

SCOPE_ENTITY = SemanticEntitySpec(
    namespace="core",
    code="scope",
    display_name="Scope",
    description="RBAC scope record visible to the operator.",
    schema_version="1",
    row_model=ScopeRow,
    storage_relation='"RBAC"."Scopes"',
    attributes=(
        SemanticAttributeSpec("scope_id", "scope_id", "integer", "key", ()),
        SemanticAttributeSpec("scope_type", "scope_type", "string", "list", ()),
        SemanticAttributeSpec("name", "name", "string", "list", ()),
        SemanticAttributeSpec("organization_id", "organization_id", "integer", "list", ()),
        SemanticAttributeSpec("active", "active", "boolean", "list", ()),
    ),
)

ACCESS_AUDIT_ENTITY = SemanticEntitySpec(
    namespace="core",
    code="access_audit",
    display_name="Access audit entry",
    description="Audited read/access entry from portal.access_audit.",
    schema_version="1",
    row_model=AccessAuditRow,
    storage_relation="portal.access_audit",
    attributes=(
        SemanticAttributeSpec("audit_id", "audit_id", "integer", "key", ()),
        SemanticAttributeSpec("actor_user_id", "actor_user_id", "integer", "list", ()),
        SemanticAttributeSpec("actor_email", "actor_email", "string", "list", ()),
        SemanticAttributeSpec("scope_id", "scope_id", "integer", "list", ()),
        SemanticAttributeSpec("class_name", "class_name", "string", "filter", (FilterOp.EQ.value,)),
        SemanticAttributeSpec("access_route", "access_route", "string", "list", ()),
        SemanticAttributeSpec("method_name", "method_name", "string", "list", ()),
        SemanticAttributeSpec("break_glass_grant_id", "break_glass_grant_id", "integer", "list", ()),
        SemanticAttributeSpec("recorded_at_utc", "recorded_at_utc", "string", "list", ()),
    ),
)

BREAK_GLASS_GRANT_ENTITY = SemanticEntitySpec(
    namespace="core",
    code="break_glass_grant",
    display_name="Break-glass grant",
    description="Emergency break-glass access grant and review state.",
    schema_version="1",
    row_model=BreakGlassGrantRow,
    storage_relation="portal.break_glass_grant",
    attributes=(
        SemanticAttributeSpec("grant_id", "grant_id", "integer", "key", ()),
        SemanticAttributeSpec("grantee_user_id", "grantee_user_id", "integer", "list", ()),
        SemanticAttributeSpec("grantee_email", "grantee_email", "string", "list", ()),
        SemanticAttributeSpec("justification", "justification", "string", "list", ()),
        SemanticAttributeSpec("starts_at_utc", "starts_at_utc", "string", "list", ()),
        SemanticAttributeSpec("expires_at_utc", "expires_at_utc", "string", "list", ()),
        SemanticAttributeSpec("status", "status", "string", "filter", (FilterOp.EQ.value,)),
        SemanticAttributeSpec("reviewed_at_utc", "reviewed_at_utc", "string", "list", ()),
    ),
)

WORKFLOW_RUN_ENTITY = SemanticEntitySpec(
    namespace="engine",
    code="workflow_run",
    display_name="Workflow run",
    description="Recent workflow execution instance from portal.sp_list_recent_instances.",
    schema_version="1",
    row_model=WorkflowRunRow,
    storage_relation="wf.workflow_instance",
    attributes=(
        SemanticAttributeSpec("instance_id", "instance_id", "integer", "key", ()),
        SemanticAttributeSpec("workflow_def_name", "workflow_def_name", "string", "list", ()),
        SemanticAttributeSpec("status", "status", "string", "filter", (FilterOp.EQ.value,)),
        SemanticAttributeSpec("study_name", "study_name", "string", "list", ()),
        SemanticAttributeSpec("started_at_utc", "started_at_utc", "string", "list", ()),
        SemanticAttributeSpec("completed_at_utc", "completed_at_utc", "string", "list", ()),
    ),
)

WORKFLOW_RUN_STATE_COUNT_ENTITY = SemanticEntitySpec(
    namespace="engine",
    code="workflow_run_state_count",
    display_name="Workflow runs by state",
    description="Aggregate count of recent workflow runs grouped by execution state.",
    schema_version="1",
    row_model=WorkflowRunStateCountRow,
    storage_relation="wf.workflow_instance",
    attributes=(
        SemanticAttributeSpec("status", "status", "string", "key", ()),
        SemanticAttributeSpec("run_count", "run_count", "integer", "list", ()),
    ),
)

WORKER_ENTITY = SemanticEntitySpec(
    namespace="engine",
    code="worker",
    display_name="Worker",
    description="Enrolled worker health and desired state from portal.sp_list_worker_health.",
    schema_version="1",
    row_model=WorkerRow,
    storage_relation="wf.worker",
    attributes=(
        SemanticAttributeSpec("worker_id", "worker_id", "integer", "key", ()),
        SemanticAttributeSpec("cluster_key", "cluster_key", "string", "filter", (FilterOp.EQ.value,)),
        SemanticAttributeSpec("external_worker_key", "external_worker_key", "string", "list", ()),
        SemanticAttributeSpec("display_name", "display_name", "string", "list", ()),
        SemanticAttributeSpec("hostname", "hostname", "string", "list", ()),
        SemanticAttributeSpec("status", "status", "string", "list", ()),
        SemanticAttributeSpec("desired_state", "desired_state", "string", "list", ()),
        SemanticAttributeSpec("last_seen_at_utc", "last_seen_at_utc", "string", "list", ()),
        SemanticAttributeSpec("created_at_utc", "created_at_utc", "string", "list", ()),
    ),
)

CORE_ORGANIZATION_READ_PERMISSION = "core.organization.read"
PLATFORM_SECURITY_ADMIN_PERMISSION = "platform.security.admin"
PLATFORM_MODEL_AUTHOR_PERMISSION = "platform.model.author"

SEMANTIC_CATALOG: list[SemanticEntitySpec] = [
    ORGANIZATION_ENTITY,
    USER_ENTITY,
    ROLE_ENTITY,
    SCOPE_ENTITY,
    ACCESS_AUDIT_ENTITY,
    BREAK_GLASS_GRANT_ENTITY,
    WORKFLOW_RUN_ENTITY,
    WORKFLOW_RUN_STATE_COUNT_ENTITY,
    WORKER_ENTITY,
    *INV_ENTITIES,
]

SEMANTIC_RELATIONS: list[SemanticRelationSpec] = [*INV_RELATIONS]

SEMANTIC_REQUESTS: list[SemanticRequestSpec] = [
    SemanticRequestSpec(
        request_code="core.list_organizations",
        version="1",
        namespace="core",
        entity_code="organization",
        target_kind="function",
        target_name="portal.fn_semantic_core_list_organizations",
        params_model=ListOrganizationsParams,
        result_row_model=OrganizationRow,
        required_permission=CORE_ORGANIZATION_READ_PERMISSION,
    ),
    SemanticRequestSpec(
        request_code="core.filter_organizations",
        version="1",
        namespace="core",
        entity_code="organization",
        target_kind="template",
        target_name="portal.fn_semantic_core_filter_organizations",
        params_model=FilterOrganizationsParams,
        result_row_model=OrganizationRow,
        filter_template=FilterTemplate(
            all_of=[Predicate(attribute="name", op=FilterOp.STARTS_WITH, param="name")]
        ),
        required_permission=CORE_ORGANIZATION_READ_PERMISSION,
    ),
    SemanticRequestSpec(
        request_code="core.restricted_probe",
        version="1",
        namespace="core",
        entity_code="organization",
        target_kind="function",
        target_name="portal.fn_semantic_core_list_organizations",
        params_model=ListOrganizationsParams,
        result_row_model=OrganizationRow,
        required_permission="semantic.restricted.probe",
    ),
    SemanticRequestSpec(
        request_code="core.list_users",
        version="1",
        namespace="core",
        entity_code="user",
        target_kind="function",
        target_name="portal.fn_semantic_core_list_users",
        params_model=ListUsersParams,
        result_row_model=UserRow,
        required_permission=PLATFORM_SECURITY_ADMIN_PERMISSION,
    ),
    SemanticRequestSpec(
        request_code="core.list_roles",
        version="1",
        namespace="core",
        entity_code="role",
        target_kind="function",
        target_name="portal.fn_semantic_core_list_roles",
        params_model=ListRolesParams,
        result_row_model=RoleRow,
        required_permission=PLATFORM_SECURITY_ADMIN_PERMISSION,
    ),
    SemanticRequestSpec(
        request_code="core.list_scopes",
        version="1",
        namespace="core",
        entity_code="scope",
        target_kind="function",
        target_name="portal.fn_semantic_core_list_scopes",
        params_model=ListScopesParams,
        result_row_model=ScopeRow,
        required_permission=PLATFORM_SECURITY_ADMIN_PERMISSION,
    ),
    SemanticRequestSpec(
        request_code="core.list_access_audit",
        version="1",
        namespace="core",
        entity_code="access_audit",
        target_kind="function",
        target_name="portal.fn_semantic_core_list_access_audit",
        params_model=ListAccessAuditParams,
        result_row_model=AccessAuditRow,
        required_permission=PLATFORM_SECURITY_ADMIN_PERMISSION,
    ),
    SemanticRequestSpec(
        request_code="core.list_break_glass_grants",
        version="1",
        namespace="core",
        entity_code="break_glass_grant",
        target_kind="function",
        target_name="portal.fn_semantic_core_list_break_glass_grants",
        params_model=ListBreakGlassGrantsParams,
        result_row_model=BreakGlassGrantRow,
        required_permission=PLATFORM_SECURITY_ADMIN_PERMISSION,
    ),
    SemanticRequestSpec(
        request_code="engine.list_workflow_runs",
        version="1",
        namespace="engine",
        entity_code="workflow_run",
        target_kind="function",
        target_name="portal.fn_semantic_engine_list_workflow_runs",
        params_model=ListWorkflowRunsParams,
        result_row_model=WorkflowRunRow,
        required_permission=PLATFORM_MODEL_AUTHOR_PERMISSION,
    ),
    SemanticRequestSpec(
        request_code="engine.workflow_runs_by_state",
        version="1",
        namespace="engine",
        entity_code="workflow_run_state_count",
        target_kind="function",
        target_name="portal.fn_semantic_engine_workflow_runs_by_state",
        params_model=WorkflowRunsByStateParams,
        result_row_model=WorkflowRunStateCountRow,
        required_permission=PLATFORM_MODEL_AUTHOR_PERMISSION,
    ),
    SemanticRequestSpec(
        request_code="engine.list_workers",
        version="1",
        namespace="engine",
        entity_code="worker",
        target_kind="function",
        target_name="portal.fn_semantic_engine_list_workers",
        params_model=ListWorkersParams,
        result_row_model=WorkerRow,
        required_permission=PLATFORM_MODEL_AUTHOR_PERMISSION,
    ),
    *INV_REQUESTS,
]
