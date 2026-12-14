"""Reusable, child-agnostic seeding helpers for platform/OperatorView and platform/Dashboard.

Descendant applications import these typed specs and ``seed_views_and_dashboards`` from their
own seed scripts to populate saved views and dashboards over their registered semantic requests
or Meta classes via ``portal.sp_seed_operator_view`` and ``portal.sp_seed_operator_dashboard``.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

ViewVisibility = Literal["scope", "organization", "private"]
ColumnFormat = Literal["text", "number", "date", "currency"]
FilterOperator = Literal["eq", "neq", "contains", "starts_with", "gt", "gte", "lt", "lte", "is_null"]
SortDirection = Literal["asc", "desc"]
VisualizationType = Literal["table", "bar", "line", "pie", "kpi"]


@dataclass(frozen=True)
class ViewColumnSpec:
    field: str
    label: str
    format: ColumnFormat | None = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"field": self.field, "label": self.label}
        if self.format is not None:
            out["format"] = self.format
        return out


@dataclass(frozen=True)
class ViewFilterSpec:
    field: str
    operator: FilterOperator
    value: str | int | float | bool | None = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"field": self.field, "operator": self.operator}
        if self.value is not None:
            out["value"] = self.value
        return out


@dataclass(frozen=True)
class ViewSortSpec:
    field: str
    direction: SortDirection = "asc"

    def to_dict(self) -> dict[str, Any]:
        return {"field": self.field, "direction": self.direction}


@dataclass(frozen=True)
class ViewVisualizationSpec:
    type: VisualizationType = "table"
    category_field: str | None = None
    value_field: str | None = None
    series_field: str | None = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"type": self.type}
        if self.category_field:
            out["categoryField"] = self.category_field
        if self.value_field:
            out["valueField"] = self.value_field
        if self.series_field:
            out["seriesField"] = self.series_field
        return out


@dataclass(frozen=True)
class OperatorViewSeedSpec:
    """Declarative specification for an idempotently seeded platform/OperatorView."""

    title: str
    description: str = ""
    semantic_request_code: str | None = None
    semantic_request_version: str = "1"
    meta_class_name: str | None = None
    columns: tuple[ViewColumnSpec, ...] = ()
    filters: tuple[ViewFilterSpec, ...] = ()
    sort: tuple[ViewSortSpec, ...] = ()
    limit: int = 100
    visualization: ViewVisualizationSpec = field(default_factory=ViewVisualizationSpec)
    visibility: ViewVisibility = "scope"
    bind_organization_id: bool = False

    def build_params_json(self, organization_id: int | None = None) -> dict[str, Any]:
        clamped_limit = max(1, min(500, self.limit))
        filters = [f.to_dict() for f in self.filters]
        if self.bind_organization_id and organization_id is not None:
            if not any(f.get("field") == "organization_id" for f in filters):
                filters.insert(
                    0,
                    {"field": "organization_id", "operator": "eq", "value": organization_id},
                )
        return {
            "columns": [c.to_dict() for c in self.columns],
            "filters": filters,
            "sort": [s.to_dict() for s in self.sort],
            "groupBy": [],
            "aggregations": [],
            "limit": clamped_limit,
            "visualization": self.visualization.to_dict(),
            "visibility": self.visibility,
        }


@dataclass(frozen=True)
class DashboardWidgetSeedSpec:
    """Widget placement on a 12-column platform/Dashboard grid."""

    view_title: str
    widget_title: str = ""
    sort_order: int = 10
    column_span: int = 1
    grid_x: int = 0
    grid_y: int = 0
    grid_w: int = 6
    grid_h: int = 2
    viz_override: ViewVisualizationSpec | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "view_title": self.view_title,
            "widget_title": self.widget_title or self.view_title,
            "sort_order": self.sort_order,
            "column_span": max(1, min(2, self.column_span)),
            "grid_x": max(0, min(11, self.grid_x)),
            "grid_y": max(0, self.grid_y),
            "grid_w": max(2, min(12, self.grid_w)),
            "grid_h": max(1, self.grid_h),
            "viz_override": self.viz_override.to_dict() if self.viz_override else {},
        }


@dataclass(frozen=True)
class OperatorDashboardSeedSpec:
    """Declarative specification for an idempotently seeded platform/Dashboard."""

    title: str
    description: str = ""
    visibility: ViewVisibility = "scope"
    dashboard_filters: tuple[ViewFilterSpec, ...] = ()
    widgets: tuple[DashboardWidgetSeedSpec, ...] = ()

    def build_layout_json(self) -> dict[str, Any]:
        return {"dashboardFilters": [f.to_dict() for f in self.dashboard_filters]}


@dataclass(frozen=True)
class SeedViewsResult:
    scopes_seeded: int
    views_seeded: int
    dashboards_seeded: int
    view_ids_by_scope: dict[int, dict[str, int]]
    dashboard_ids_by_scope: dict[int, dict[str, int]]


def seed_views_and_dashboards(
    conn: Any,
    views: Sequence[OperatorViewSeedSpec],
    dashboards: Sequence[OperatorDashboardSeedSpec] = (),
    *,
    scope_ids: Sequence[int] | None = None,
    created_by_user_id: int | None = None,
) -> SeedViewsResult:
    """Idempotently seed operator views and dashboards for active organization scopes.

    Each view and dashboard is upserted via ``portal.sp_seed_operator_view`` and
    ``portal.sp_seed_operator_dashboard`` (which also keep ``platform/OperatorView`` and
    ``platform/Dashboard`` Meta objects and ``portal."ScopedMetaObjects"`` synchronized).
    """
    view_ids_by_scope: dict[int, dict[str, int]] = {}
    dashboard_ids_by_scope: dict[int, dict[str, int]] = {}
    views_seeded = 0
    dashboards_seeded = 0

    with conn.cursor() as cur:
        cur.execute("SELECT request_code, version FROM portal.semantic_request")
        registered_requests = {(str(r[0]), str(r[1])) for r in cur.fetchall()}

        if scope_ids is not None:
            cur.execute(
                """
                SELECT s."ScopeID", s."OrganizationID"
                FROM "RBAC"."Scopes" s
                WHERE s."ScopeID" = ANY(%s)
                  AND COALESCE(s."Active", true)
                ORDER BY s."ScopeID"
                """,
                (list(scope_ids),),
            )
        else:
            cur.execute(
                """
                SELECT s."ScopeID", s."OrganizationID"
                FROM "RBAC"."Scopes" s
                WHERE s."ScopeType" = 'organization'
                  AND COALESCE(s."Active", true)
                ORDER BY s."ScopeID"
                """
            )
        scopes: list[tuple[int, int | None]] = [
            (int(row[0]), int(row[1]) if row[1] is not None else None) for row in cur.fetchall()
        ]

        for scope_id, org_id in scopes:
            scope_views: dict[str, int] = {}
            for spec in views:
                if spec.semantic_request_code is not None:
                    if (spec.semantic_request_code, spec.semantic_request_version) not in registered_requests:
                        continue
                if spec.bind_organization_id and org_id is None:
                    continue
                params_json = spec.build_params_json(organization_id=org_id)
                cur.execute(
                    """
                    SELECT portal.sp_seed_operator_view(
                      %s, %s, %s, %s, %s, %s, %s::jsonb, %s, %s
                    )
                    """,
                    (
                        scope_id,
                        spec.title,
                        spec.description,
                        spec.semantic_request_code,
                        spec.semantic_request_version,
                        spec.meta_class_name,
                        json.dumps(params_json),
                        spec.visibility,
                        created_by_user_id,
                    ),
                )
                row = cur.fetchone()
                assert row is not None
                scope_views[spec.title] = int(row[0])
                views_seeded += 1
            view_ids_by_scope[scope_id] = scope_views

            scope_dashboards: dict[str, int] = {}
            for dspec in dashboards:
                widgets_payload = [w.to_dict() for w in dspec.widgets]
                cur.execute(
                    """
                    SELECT portal.sp_seed_operator_dashboard(
                      %s, %s, %s, %s::jsonb, %s, %s::jsonb, %s
                    )
                    """,
                    (
                        scope_id,
                        dspec.title,
                        dspec.description,
                        json.dumps(dspec.build_layout_json()),
                        dspec.visibility,
                        json.dumps(widgets_payload),
                        created_by_user_id,
                    ),
                )
                row = cur.fetchone()
                assert row is not None
                scope_dashboards[dspec.title] = int(row[0])
                dashboards_seeded += 1
            dashboard_ids_by_scope[scope_id] = scope_dashboards

    conn.commit()
    return SeedViewsResult(
        scopes_seeded=len(scopes),
        views_seeded=views_seeded,
        dashboards_seeded=dashboards_seeded,
        view_ids_by_scope=view_ids_by_scope,
        dashboard_ids_by_scope=dashboard_ids_by_scope,
    )
