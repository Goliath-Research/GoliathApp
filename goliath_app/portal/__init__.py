"""Portal direct SQL client (goliath_portal role, stored procedures only)."""

from goliath_app.portal.client import PortalClient
from goliath_app.portal.connection import (
    PortalConnectionConfig,
    build_portal_conninfo,
    resolve_portal_connection_config,
)
from goliath_app.portal.errors import PortalSemanticError
from goliath_app.portal.models import SemanticCatalogEntry, SessionOpenResult
from goliath_app.portal.view_seed import (
    DashboardWidgetSeedSpec,
    OperatorDashboardSeedSpec,
    OperatorViewSeedSpec,
    SeedViewsResult,
    ViewColumnSpec,
    ViewFilterSpec,
    ViewSortSpec,
    ViewVisualizationSpec,
    seed_views_and_dashboards,
)

__all__ = [
    "DashboardWidgetSeedSpec",
    "OperatorDashboardSeedSpec",
    "OperatorViewSeedSpec",
    "PortalClient",
    "PortalConnectionConfig",
    "PortalSemanticError",
    "SeedViewsResult",
    "SemanticCatalogEntry",
    "SessionOpenResult",
    "ViewColumnSpec",
    "ViewFilterSpec",
    "ViewSortSpec",
    "ViewVisualizationSpec",
    "build_portal_conninfo",
    "resolve_portal_connection_config",
    "seed_views_and_dashboards",
]
