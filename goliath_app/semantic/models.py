"""Core and engine semantic row and parameter models."""

from __future__ import annotations

from datetime import datetime
from typing import Optional

from pydantic import BaseModel, ConfigDict, Field, PositiveInt


class OrganizationRow(BaseModel):
    model_config = ConfigDict(frozen=True)

    organization_id: int
    name: str
    active: bool


class ListOrganizationsParams(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    organization_id: Optional[int] = None
    limit: Optional[PositiveInt] = Field(default=None, le=500)


class FilterOrganizationsParams(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    name: str
    limit: Optional[PositiveInt] = Field(default=None, le=500)


class UserRow(BaseModel):
    model_config = ConfigDict(frozen=True)

    user_id: int
    full_name: str
    email: str
    active: bool


class ListUsersParams(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    include_inactive: Optional[bool] = None
    limit: Optional[PositiveInt] = Field(default=None, le=500)


class RoleRow(BaseModel):
    model_config = ConfigDict(frozen=True)

    role_id: int
    name: str
    bypass_scope: bool


class ListRolesParams(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    limit: Optional[PositiveInt] = Field(default=None, le=500)


class ScopeRow(BaseModel):
    model_config = ConfigDict(frozen=True)

    scope_id: int
    scope_type: str
    name: str
    organization_id: Optional[int] = None
    active: bool


class ListScopesParams(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    include_inactive: Optional[bool] = None
    limit: Optional[PositiveInt] = Field(default=None, le=500)


class AccessAuditRow(BaseModel):
    model_config = ConfigDict(frozen=True)

    audit_id: int
    actor_user_id: Optional[int] = None
    actor_email: Optional[str] = None
    scope_id: int
    class_name: str
    access_route: str
    method_name: Optional[str] = None
    break_glass_grant_id: Optional[int] = None
    recorded_at_utc: datetime


class ListAccessAuditParams(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    class_name: Optional[str] = None
    limit: Optional[PositiveInt] = Field(default=None, le=500)


class BreakGlassGrantRow(BaseModel):
    model_config = ConfigDict(frozen=True)

    grant_id: int
    grantee_user_id: int
    grantee_email: str
    justification: str
    starts_at_utc: datetime
    expires_at_utc: datetime
    status: str
    reviewed_at_utc: Optional[datetime] = None


class ListBreakGlassGrantsParams(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    status: Optional[str] = None
    limit: Optional[PositiveInt] = Field(default=None, le=500)


class WorkflowRunRow(BaseModel):
    model_config = ConfigDict(frozen=True)

    instance_id: int
    workflow_def_name: str
    status: str
    study_name: Optional[str] = None
    started_at_utc: datetime
    completed_at_utc: Optional[datetime] = None


class ListWorkflowRunsParams(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    hours_back: Optional[int] = None
    status: Optional[str] = None
    limit: Optional[PositiveInt] = Field(default=None, le=500)


class WorkflowRunStateCountRow(BaseModel):
    model_config = ConfigDict(frozen=True)

    status: str
    run_count: int


class WorkflowRunsByStateParams(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    hours_back: Optional[int] = None
    limit: Optional[PositiveInt] = Field(default=None, le=500)


class WorkerRow(BaseModel):
    model_config = ConfigDict(frozen=True)

    worker_id: int
    cluster_key: str
    external_worker_key: str
    display_name: Optional[str] = None
    hostname: Optional[str] = None
    status: str
    desired_state: str
    last_seen_at_utc: Optional[datetime] = None
    created_at_utc: datetime


class ListWorkersParams(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    cluster_key: Optional[str] = None
    limit: Optional[PositiveInt] = Field(default=None, le=500)
