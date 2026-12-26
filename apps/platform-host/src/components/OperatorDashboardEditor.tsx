"use client";

import { createPlatformBffClient } from "@goliath/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RecordDialog, RecordGrid } from "@goliath/platform-ui";
import { createHostMetaCatalogResolver } from "@/lib/meta-catalog-resolver";
import {
  DEFAULT_VIEW_DEFINITION,
  mergeVizOverride,
  parseViewDefinition,
  type DashboardFilter,
  type ViewVisualization,
} from "@/lib/operator-view-definition";
import { ViewVisualizationPreview } from "@/components/ViewVisualizationPreview";
import { OperatorDashboardTreePanel } from "@/components/OperatorDashboardTreePanel";
import {
  filtersFromTreeNodes,
  layoutJsonFromTree,
  layoutMetaFromTree,
  legacyLayoutToTree,
  newDashboardTreeLayout,
  parseDashboardTreeLayout,
  treeToWidgetSyncRows,
  type DashboardTreeLayout,
  type DashboardTreeNode,
  type LegacyDashboardWidget,
} from "@/lib/operator-dashboard-tree";
import { fetchViewRowsForWidget, widgetVisualization } from "@/lib/dashboard-widget-run";

type DashboardSummary = {
  dashboardId: number;
  title: string;
  widgetCount: number;
  visibility: string;
};

const DASHBOARD_COLUMNS = [
  { key: "title", label: "Title" },
  { key: "widgetCount", label: "Widgets" },
  { key: "visibility", label: "Visibility" },
];

type ViewOption = {
  viewId: number;
  title: string;
  semanticRequestCode: string | null;
  metaClassName: string | null;
};

type GridWidget = {
  viewId: number;
  title: string;
  semanticRequestCode: string | null;
  metaClassName: string | null;
  paramsJson: Record<string, unknown>;
  sortOrder: number;
  columnSpan: number;
  gridX: number;
  gridY: number;
  gridW: number;
  gridH: number;
  widgetTitle: string;
  vizOverrideJson: Record<string, unknown>;
};

type WidgetPreview = {
  key: string;
  widget: GridWidget;
  rows: Record<string, unknown>[];
  definition: ReturnType<typeof parseViewDefinition>;
  viz: ViewVisualization;
  missingView?: boolean;
  textBody?: string;
};

type CatalogParamEntry = {
  requestCode: string;
  paramsSchema?: Record<string, unknown> | null;
};

type Props = {
  initialDashboards: DashboardSummary[];
  initialViews: ViewOption[];
  catalog?: CatalogParamEntry[];
  selectedDashboardId?: number;
  viewMode?: boolean;
};

const GRID_COLS = 12;

export function OperatorDashboardEditor({
  initialDashboards,
  initialViews,
  catalog = [],
  selectedDashboardId,
  viewMode: initialViewMode,
}: Props) {
  const [dashboards, setDashboards] = useState(initialDashboards);
  const [views, setViews] = useState(initialViews);
  const [activeDashboardId, setActiveDashboardId] = useState<number | null>(
    selectedDashboardId ?? initialDashboards[0]?.dashboardId ?? null,
  );
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<"scope" | "organization" | "private">("scope");
  const [dashboardFilters, setDashboardFilters] = useState<DashboardFilter[]>([]);
  const [widgets, setWidgets] = useState<GridWidget[]>([]);
  const [previews, setPreviews] = useState<WidgetPreview[]>([]);
  const [viewMode, setViewMode] = useState(Boolean(initialViewMode));
  /** Drawer over the dashboards grid (opened directly when the URL names a dashboard). */
  const [drawerOpen, setDrawerOpen] = useState(selectedDashboardId != null);
  const [status, setStatus] = useState<string | null>(null);
  const [dragViewId, setDragViewId] = useState<number | null>(null);
  const [editorTab, setEditorTab] = useState<"tree" | "advanced">("tree");
  const [treeLayout, setTreeLayout] = useState<DashboardTreeLayout | null>(null);
  const [layoutPersistedV2, setLayoutPersistedV2] = useState(false);
  const [classicLayoutOnly, setClassicLayoutOnly] = useState(false);
  const gridRef = useRef<HTMLDivElement>(null);
  const client = useMemo(() => createPlatformBffClient(), []);
  const catalogResolver = useMemo(() => createHostMetaCatalogResolver(client), [client]);

  const refreshDashboards = useCallback(async () => {
    const res = await fetch("/api/portal/dashboards", { credentials: "same-origin" });
    if (!res.ok) return;
    const body = (await res.json()) as { dashboards: DashboardSummary[] };
    setDashboards(
      body.dashboards.map((d) => ({
        dashboardId: d.dashboardId,
        title: d.title,
        widgetCount: d.widgetCount,
        visibility: d.visibility,
      })),
    );
  }, []);

  const refreshViews = useCallback(async () => {
    const res = await fetch("/api/portal/views", { credentials: "same-origin" });
    if (!res.ok) return;
    const body = (await res.json()) as {
      views: Array<{
        viewId: number;
        title: string;
        semanticRequestCode: string | null;
        metaClassName: string | null;
      }>;
    };
    setViews(
      body.views.map((v) => ({
        viewId: v.viewId,
        title: v.title,
        semanticRequestCode: v.semanticRequestCode,
        metaClassName: v.metaClassName,
      })),
    );
  }, []);

  useEffect(() => {
    void refreshViews();
  }, [refreshViews]);

  const loadDashboard = useCallback(async (dashboardId: number) => {
    const dashRes = await fetch(`/api/portal/dashboards/${dashboardId}`, { credentials: "same-origin" });
    const widgetRes = await fetch(`/api/portal/dashboards/${dashboardId}/widgets`, {
      credentials: "same-origin",
    });
    if (!dashRes.ok || !widgetRes.ok) {
      setWidgets([]);
      return;
    }
    const dashBody = (await dashRes.json()) as {
      dashboard: {
        title: string;
        description: string;
        layoutJson: Record<string, unknown>;
        visibility: string;
      };
    };
    const widgetBody = (await widgetRes.json()) as { widgets: GridWidget[] };
    setTitle(dashBody.dashboard.title);
    setDescription(dashBody.dashboard.description);
    setVisibility(
      dashBody.dashboard.visibility === "organization" || dashBody.dashboard.visibility === "private"
        ? dashBody.dashboard.visibility
        : "scope",
    );
    const layout = dashBody.dashboard.layoutJson ?? {};
    const filters = Array.isArray(layout.dashboardFilters)
      ? (layout.dashboardFilters as DashboardFilter[])
      : [];
    setDashboardFilters(filters);
    setWidgets(widgetBody.widgets);
    const parsedTree = parseDashboardTreeLayout(layout);
    const isV2 = parsedTree != null;
    setLayoutPersistedV2(isV2);
    setClassicLayoutOnly(false);
    if (parsedTree) {
      setTreeLayout(parsedTree);
    } else {
      setTreeLayout(
        legacyLayoutToTree(
          widgetBody.widgets as LegacyDashboardWidget[],
          layout,
          {
            title: dashBody.dashboard.title,
            description: dashBody.dashboard.description,
            visibility: dashBody.dashboard.visibility,
          },
        ),
      );
    }
  }, []);

  const loadPreviews = useCallback(
    async (widgetList: GridWidget[], filters: DashboardFilter[], layout: DashboardTreeLayout | null) => {
      const next: WidgetPreview[] = [];
      const widgetByView = new Map(widgetList.map((w) => [w.viewId, w]));

      const renderTargets: Array<
        | { kind: "grid"; widget: GridWidget }
        | { kind: "tree"; node: DashboardTreeNode; viewId: number }
        | { kind: "text"; node: DashboardTreeNode }
      > =
        layout && !classicLayoutOnly
          ? layout.tree.nodes
              .filter((n) => n.kind.endsWith("_widget"))
              .map((n) => {
                if (n.kind === "text_widget") return { kind: "text" as const, node: n };
                const viewId = n.params.viewId;
                if (typeof viewId !== "number") return null;
                return { kind: "tree" as const, node: n, viewId };
              })
              .filter((x): x is NonNullable<typeof x> => x != null)
          : widgetList.map((w) => ({ kind: "grid" as const, widget: w }));

      for (const target of renderTargets) {
        if (target.kind === "text") {
          next.push({
            key: target.node.key,
            widget: placeholderGridWidget(target.node),
            rows: [],
            definition: parseViewDefinition({}),
            viz: { type: "table" },
            textBody: String(target.node.params.body ?? ""),
          });
          continue;
        }
        const w =
          target.kind === "grid"
            ? target.widget
            : widgetByView.get(target.viewId) ??
              (await hydrateWidgetFromView(target.viewId, views));
        if (!w) {
          const missingKey =
            target.kind === "tree"
              ? target.node.key
              : target.kind === "grid"
                ? String(target.widget.viewId)
                : "missing";
          const missingViewId = target.kind === "tree" ? target.viewId : target.widget.viewId;
          next.push({
            key: missingKey,
            widget: placeholderGridWidget(
              target.kind === "tree" ? target.node : undefined,
              missingViewId,
            ),
            rows: [],
            definition: parseViewDefinition({}),
            viz: { type: "table" },
            missingView: true,
          });
          continue;
        }
        const definition = parseViewDefinition(w.paramsJson);
        const treeNode = target.kind === "tree" ? target.node : undefined;
        const viz = treeNode
          ? widgetVisualization(treeNode, w.paramsJson, w.vizOverrideJson as Partial<ViewVisualization>)
          : mergeVizOverride(definition.visualization, w.vizOverrideJson as Partial<ViewVisualization>);
        const rows = await fetchViewRowsForWidget(w.viewId, w, filters, catalog);
        next.push({
          key: target.kind === "tree" ? target.node.key : String(w.viewId),
          widget: w,
          rows,
          definition: { ...definition, visualization: viz },
          viz,
        });
      }
      setPreviews(next);
    },
    [catalog, views, classicLayoutOnly],
  );

  useEffect(() => {
    if (activeDashboardId == null) return;
    void loadDashboard(activeDashboardId);
  }, [activeDashboardId, loadDashboard]);

  useEffect(() => {
    void loadPreviews(widgets, dashboardFilters, treeLayout);
  }, [widgets, dashboardFilters, treeLayout, loadPreviews]);

  const maxRow = useMemo(() => {
    if (widgets.length === 0) return 4;
    return Math.max(...widgets.map((w) => w.gridY + w.gridH), 4);
  }, [widgets]);

  function cellKey(x: number, y: number) {
    return `${x},${y}`;
  }

  function widgetAt(x: number, y: number): GridWidget | undefined {
    return widgets.find(
      (w) => x >= w.gridX && x < w.gridX + w.gridW && y >= w.gridY && y < w.gridY + w.gridH,
    );
  }

  async function addWidgetFromView(viewId: number, x: number, y: number) {
    if (widgets.some((w) => w.viewId === viewId)) return;
    const view = views.find((v) => v.viewId === viewId);
    if (!view) return;
    let paramsJson: Record<string, unknown> = DEFAULT_VIEW_DEFINITION as unknown as Record<string, unknown>;
    const detailRes = await fetch(`/api/portal/views/${viewId}`, { credentials: "same-origin" });
    if (detailRes.ok) {
      const detail = (await detailRes.json()) as { view: { paramsJson: Record<string, unknown> } };
      paramsJson = detail.view.paramsJson;
    }
    const w: GridWidget = {
      viewId: view.viewId,
      title: view.title,
      semanticRequestCode: view.semanticRequestCode,
      metaClassName: view.metaClassName,
      paramsJson,
      sortOrder: (widgets.length + 1) * 10,
      columnSpan: 1,
      gridX: x,
      gridY: y,
      gridW: 4,
      gridH: 2,
      widgetTitle: view.title,
      vizOverrideJson: {},
    };
    setWidgets((prev) => [...prev, w]);
  }

  function nextOpenGridPosition(): { x: number; y: number } {
    for (let y = 0; y < maxRow + 4; y++) {
      for (let x = 0; x <= GRID_COLS - 4; x += 4) {
        const occupied =
          widgetAt(x, y) ||
          widgetAt(x + 1, y) ||
          widgetAt(x + 2, y) ||
          widgetAt(x + 3, y);
        if (!occupied) {
          return { x, y };
        }
      }
    }
    return { x: 0, y: maxRow };
  }

  function onGridDrop(x: number, y: number) {
    if (dragViewId == null) return;
    if (widgetAt(x, y)) return;
    void addWidgetFromView(dragViewId, x, y);
    setDragViewId(null);
  }

  function resizeWidget(viewId: number, deltaW: number, deltaH: number) {
    setWidgets(
      widgets.map((w) => {
        if (w.viewId !== viewId) return w;
        const gridW = Math.min(GRID_COLS, Math.max(2, w.gridW + deltaW));
        const gridH = Math.max(1, w.gridH + deltaH);
        return { ...w, gridW, gridH };
      }),
    );
  }

  function moveWidget(viewId: number, dx: number, dy: number) {
    setWidgets(
      widgets.map((w) => {
        if (w.viewId !== viewId) return w;
        return {
          ...w,
          gridX: Math.max(0, Math.min(GRID_COLS - w.gridW, w.gridX + dx)),
          gridY: Math.max(0, w.gridY + dy),
        };
      }),
    );
  }

  function removeWidget(viewId: number) {
    setWidgets(widgets.filter((w) => w.viewId !== viewId));
  }

  async function saveDashboardMeta(fromTree = false) {
    const useTree = fromTree || (layoutPersistedV2 && !classicLayoutOnly);
    const treeFilters = treeLayout ? filtersFromTreeNodes(treeLayout.tree.nodes) : [];
    const layoutPayload =
      useTree && treeLayout
        ? layoutJsonFromTree({
            ...treeLayout,
            dashboardFilters: treeFilters.length ? treeFilters : dashboardFilters,
          })
        : { dashboardFilters };
    const meta = useTree && treeLayout ? layoutMetaFromTree(treeLayout) : null;
    const saveTitle = meta?.title.trim() || title.trim();
    if (activeDashboardId == null && !saveTitle) {
      setStatus("Title required");
      return;
    }
    const res = await fetch("/api/portal/dashboards", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        dashboardId: activeDashboardId ?? undefined,
        title: saveTitle,
        description: meta?.description ?? description.trim(),
        visibility: (meta?.visibility as typeof visibility) ?? visibility,
        layoutJson: layoutPayload,
      }),
    });
    if (!res.ok) {
      setStatus("Could not save dashboard");
      return;
    }
    const body = (await res.json()) as { dashboardId: number };
    const dashId = body.dashboardId;
    const isNewDashboard = activeDashboardId == null;
    await refreshDashboards();
    const widgetPayload =
      useTree && treeLayout
        ? treeToWidgetSyncRows(treeLayout).map((w) => ({
            viewId: w.viewId,
            sortOrder: w.sortOrder,
            columnSpan: w.columnSpan,
            gridX: w.gridX,
            gridY: w.gridY,
            gridW: w.gridW,
            gridH: w.gridH,
            widgetTitle: w.widgetTitle,
            vizOverride: w.vizOverride,
          }))
        : widgets.map((w) => ({
            viewId: w.viewId,
            sortOrder: w.sortOrder,
            columnSpan: w.columnSpan,
            gridX: w.gridX,
            gridY: w.gridY,
            gridW: w.gridW,
            gridH: w.gridH,
            widgetTitle: w.widgetTitle,
            vizOverride: w.vizOverrideJson,
          }));
    const widgetRes = await fetch(`/api/portal/dashboards/${dashId}/widgets`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ widgets: widgetPayload }),
    });
    if (!widgetRes.ok) {
      setStatus("Dashboard saved; widget layout failed");
      return;
    }
    if (isNewDashboard) {
      setActiveDashboardId(dashId);
    }
    if (useTree) {
      setLayoutPersistedV2(true);
      setClassicLayoutOnly(false);
    }
    setStatus("Dashboard saved");
    await loadDashboard(dashId);
  }

  const advancedGridReadOnly = layoutPersistedV2 && !classicLayoutOnly;

  async function deleteDashboard(dashboardId: number | null = activeDashboardId) {
    if (dashboardId == null) return;
    if (!window.confirm("Delete this dashboard?")) return;
    const res = await fetch(`/api/portal/dashboards/${dashboardId}`, {
      method: "DELETE",
      credentials: "same-origin",
    });
    if (!res.ok) {
      setStatus("Delete failed");
      return;
    }
    if (dashboardId === activeDashboardId) {
      setActiveDashboardId(null);
      setWidgets([]);
      setDrawerOpen(false);
    }
    await refreshDashboards();
    setStatus("Dashboard deleted");
  }

  function addDashboardFilter() {
    setDashboardFilters([...dashboardFilters, { field: "name", operator: "contains", value: "" }]);
  }

  return (
    <div className={`g-portal-dashboards g-portal-dashboard-editor${viewMode ? " g-portal-dashboard-editor--view" : ""}`}>
      <RecordGrid
        title="Dashboards"
        noun="dashboard"
        columns={DASHBOARD_COLUMNS}
        rows={dashboards}
        rowKey={(d) => String(d.dashboardId)}
        rowLabel={(d) => d.title}
        onRefresh={() => void refreshDashboards()}
        onAdd={() => {
          setActiveDashboardId(null);
          setTitle("");
          setDescription("");
          setWidgets([]);
          setTreeLayout(newDashboardTreeLayout({}));
          setLayoutPersistedV2(false);
          setClassicLayoutOnly(false);
          setEditorTab("tree");
          setViewMode(false);
          setDrawerOpen(true);
          void refreshViews();
        }}
        onView={(d) => {
          setActiveDashboardId(d.dashboardId);
          setViewMode(true);
          setDrawerOpen(true);
        }}
        onEdit={(d) => {
          setActiveDashboardId(d.dashboardId);
          setViewMode(false);
          setDrawerOpen(true);
        }}
        rowActions={[{ id: "delete", label: "Delete", onRun: (d) => void deleteDashboard(d.dashboardId) }]}
        selectedKey={drawerOpen && activeDashboardId != null ? String(activeDashboardId) : null}
        testId="record-grid-operator_dashboard"
      />
      {status && !drawerOpen ? <p role="status">{status}</p> : null}
      <RecordDialog
        open={drawerOpen}
        size="wide"
        title={activeDashboardId == null ? "New dashboard" : title || "Dashboard"}
        onClose={() => setDrawerOpen(false)}
        testId="record-dialog-operator_dashboard"
      >
        {!viewMode ? (
          <section aria-labelledby="dash-picker-heading">
            <h3 id="dash-picker-heading">Dashboard settings</h3>
            <form
              className="g-portal-view-form"
              onSubmit={(e) => {
                e.preventDefault();
                void saveDashboardMeta();
              }}
            >
              <label>
                Title
                <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} required />
              </label>
              <label>
                Description
                <input type="text" value={description} onChange={(e) => setDescription(e.target.value)} />
              </label>
              <label>
                Visibility
                <select
                  value={visibility}
                  onChange={(e) => setVisibility(e.target.value as typeof visibility)}
                >
                  <option value="scope">Everyone in this organization scope</option>
                  <option value="organization">All scopes in organization</option>
                  <option value="private">Only me</option>
                </select>
              </label>
              <fieldset>
                <legend>Dashboard-level filters</legend>
                {dashboardFilters.map((f, idx) => (
                  <div key={idx} className="g-portal-view-editor__filter-row">
                    <input
                      type="text"
                      aria-label="Filter field"
                      value={f.field}
                      onChange={(e) => {
                        const next = [...dashboardFilters];
                        next[idx] = { ...f, field: e.target.value };
                        setDashboardFilters(next);
                      }}
                    />
                    <input
                      type="text"
                      aria-label="Filter value"
                      value={f.value == null ? "" : String(f.value)}
                      onChange={(e) => {
                        const next = [...dashboardFilters];
                        next[idx] = { ...f, value: e.target.value };
                        setDashboardFilters(next);
                      }}
                    />
                    <button
                      type="button"
                      className="g-host-button"
                      onClick={() => setDashboardFilters(dashboardFilters.filter((_, i) => i !== idx))}
                    >
                      Remove
                    </button>
                  </div>
                ))}
                <button type="button" className="g-host-button" onClick={addDashboardFilter}>
                  Add dashboard filter
                </button>
              </fieldset>
              <button type="submit" className="g-host-button">
                Save dashboard
              </button>
              <button
                type="button"
                className="g-host-button"
                disabled={activeDashboardId == null}
                onClick={() => void deleteDashboard()}
              >
                Delete dashboard
              </button>
            </form>
          </section>
        ) : null}

        <section aria-labelledby="dash-layout-heading">
          <div className="g-portal-dashboard-editor__mode-bar">
            <h3 id="dash-layout-heading">{viewMode ? "Dashboard view" : "Layout"}</h3>
            <div className="g-portal-dashboard-editor__tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={editorTab === "tree"}
                className="g-host-button"
                onClick={() => setEditorTab("tree")}
              >
                Tree
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={editorTab === "advanced"}
                className="g-host-button"
                onClick={() => setEditorTab("advanced")}
              >
                Advanced
              </button>
            </div>
            <button type="button" className="g-host-button" onClick={() => setViewMode((v) => !v)}>
              {viewMode ? "Edit layout" : "View mode"}
            </button>
          </div>

          {!viewMode && editorTab === "tree" && treeLayout ? (
            <>
              <OperatorDashboardTreePanel
                treeLayout={treeLayout}
                onChange={setTreeLayout}
                viewOptions={views}
                catalogResolver={catalogResolver}
              />
              <button type="button" className="g-host-button" onClick={() => void saveDashboardMeta(true)}>
                Save dashboard layout
              </button>
            </>
          ) : null}

          {editorTab === "advanced" && layoutPersistedV2 && !classicLayoutOnly && !viewMode ? (
            <p className="g-portal-view-form__hint" role="note">
              Read-only grid derived from the layout tree.{" "}
              <button
                type="button"
                className="g-host-button"
                onClick={() => {
                  if (!window.confirm("Convert to classic layout? This removes the layout tree on next save.")) return;
                  setClassicLayoutOnly(true);
                  setEditorTab("advanced");
                }}
              >
                Convert to classic layout
              </button>
            </p>
          ) : null}

          {!viewMode && editorTab === "advanced" ? (
            <aside aria-labelledby="widget-palette-heading" className="g-portal-dashboard-editor__palette">
              <h4 id="widget-palette-heading">Saved views (click or drag onto grid)</h4>
              <ul className="g-operator-nav">
                {views.map((v) => {
                  const alreadyAdded = widgets.some((w) => w.viewId === v.viewId);
                  return (
                    <li key={v.viewId}>
                      <button
                        type="button"
                        className="g-host-button g-portal-dashboard-editor__drag-source"
                        draggable={!alreadyAdded}
                        disabled={alreadyAdded}
                        onDragStart={() => setDragViewId(v.viewId)}
                        onDragEnd={() => setDragViewId(null)}
                        onClick={() => {
                          const pos = nextOpenGridPosition();
                          void addWidgetFromView(v.viewId, pos.x, pos.y);
                        }}
                      >
                        {alreadyAdded ? `${v.title} (added)` : `+ ${v.title}`}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </aside>
          ) : null}

          {(viewMode || editorTab === "advanced") ? (
          <div
            ref={gridRef}
            className="g-portal-dashboard-editor__grid"
            style={{
              gridTemplateColumns: `repeat(${GRID_COLS}, 1fr)`,
              gridTemplateRows: `repeat(${maxRow}, minmax(72px, auto))`,
            }}
          >
            {Array.from({ length: maxRow }, (_, y) =>
              Array.from({ length: GRID_COLS }, (_, x) => {
                const w = widgetAt(x, y);
                const isOrigin = w && w.gridX === x && w.gridY === y;
                if (w && !isOrigin) return null;
                if (isOrigin && w) {
                  const preview = previews.find((p) => p.widget.viewId === w.viewId && !p.missingView);
                  return (
                    <div
                      key={cellKey(x, y)}
                      className="g-portal-view-widget g-portal-dashboard-editor__widget"
                      style={{
                        gridColumn: `${x + 1} / span ${w.gridW}`,
                        gridRow: `${y + 1} / span ${w.gridH}`,
                      }}
                    >
                      <header className="g-portal-dashboard-editor__widget-head">
                        <input
                          type="text"
                          aria-label="Widget title"
                          value={w.widgetTitle}
                          readOnly={viewMode}
                          onChange={(e) =>
                            setWidgets(
                              widgets.map((wi) =>
                                wi.viewId === w.viewId ? { ...wi, widgetTitle: e.target.value } : wi,
                              ),
                            )
                          }
                        />
                        {!viewMode && !advancedGridReadOnly ? (
                          <div className="g-portal-dashboard-editor__widget-controls">
                            <button type="button" className="g-host-button" onClick={() => moveWidget(w.viewId, -1, 0)}>
                              ←
                            </button>
                            <button type="button" className="g-host-button" onClick={() => moveWidget(w.viewId, 1, 0)}>
                              →
                            </button>
                            <button type="button" className="g-host-button" onClick={() => moveWidget(w.viewId, 0, -1)}>
                              ↑
                            </button>
                            <button type="button" className="g-host-button" onClick={() => moveWidget(w.viewId, 0, 1)}>
                              ↓
                            </button>
                            <button type="button" className="g-host-button" onClick={() => resizeWidget(w.viewId, 1, 0)}>
                              Wider
                            </button>
                            <button type="button" className="g-host-button" onClick={() => resizeWidget(w.viewId, -1, 0)}>
                              Narrower
                            </button>
                            <button type="button" className="g-host-button" onClick={() => resizeWidget(w.viewId, 0, 1)}>
                              Taller
                            </button>
                            <button type="button" className="g-host-button" onClick={() => resizeWidget(w.viewId, 0, -1)}>
                              Shorter
                            </button>
                            <button type="button" className="g-host-button" onClick={() => removeWidget(w.viewId)}>
                              Remove
                            </button>
                            <label>
                              Viz override
                              <select
                                value={(w.vizOverrideJson.type as string) ?? ""}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setWidgets(
                                    widgets.map((wi) =>
                                      wi.viewId === w.viewId
                                        ? {
                                            ...wi,
                                            vizOverrideJson: val
                                              ? { type: val }
                                              : {},
                                          }
                                        : wi,
                                    ),
                                  );
                                }}
                              >
                                <option value="">Use view default</option>
                                <option value="table">table</option>
                                <option value="bar">bar</option>
                                <option value="line">line</option>
                                <option value="pie">pie</option>
                                <option value="kpi">kpi</option>
                              </select>
                            </label>
                          </div>
                        ) : null}
                      </header>
                      {preview?.missingView ? (
                        <p className="g-portal-dashboard-editor__missing-view">View not available</p>
                      ) : preview?.textBody != null ? (
                        <pre className="g-portal-dashboard-editor__text-widget">{preview.textBody}</pre>
                      ) : preview ? (
                        <ViewVisualizationPreview
                          definition={preview.definition}
                          rows={preview.rows}
                          caption={w.widgetTitle}
                        />
                      ) : (
                        <p>No preview data</p>
                      )}
                    </div>
                  );
                }
                if (viewMode || advancedGridReadOnly) return null;
                return (
                  <GridDropCell
                    key={cellKey(x, y)}
                    x={x}
                    y={y}
                    onDrop={() => onGridDrop(x, y)}
                  />
                );
              }),
            )}
          </div>
          ) : null}
        </section>
        {status ? <p role="status">{status}</p> : null}
      </RecordDialog>
    </div>
  );
}

function GridDropCell({
  x,
  y,
  onDrop,
}: {
  x: number;
  y: number;
  onDrop: () => void;
}) {
  return (
    <div
      className="g-portal-dashboard-editor__cell"
      style={{ gridColumn: x + 1, gridRow: y + 1 }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        onDrop();
      }}
    />
  );
}

async function hydrateWidgetFromView(
  viewId: number,
  viewOptions: ViewOption[],
): Promise<GridWidget | null> {
  const opt = viewOptions.find((v) => v.viewId === viewId);
  if (!opt) return null;
  const detailRes = await fetch(`/api/portal/views/${viewId}`, { credentials: "same-origin" });
  if (!detailRes.ok) return null;
  const detail = (await detailRes.json()) as { view: { paramsJson: Record<string, unknown> } };
  return {
    viewId,
    title: opt.title,
    semanticRequestCode: opt.semanticRequestCode,
    metaClassName: opt.metaClassName,
    paramsJson: detail.view.paramsJson,
    sortOrder: 10,
    columnSpan: 1,
    gridX: 0,
    gridY: 0,
    gridW: 4,
    gridH: 2,
    widgetTitle: opt.title,
    vizOverrideJson: {},
  };
}

function placeholderGridWidget(node?: DashboardTreeNode, viewId?: number): GridWidget {
  return {
    viewId: viewId ?? -1,
    title: "",
    semanticRequestCode: null,
    metaClassName: null,
    paramsJson: DEFAULT_VIEW_DEFINITION as unknown as Record<string, unknown>,
    sortOrder: 0,
    columnSpan: 1,
    gridX: 0,
    gridY: 0,
    gridW: typeof node?.params.width === "number" ? node.params.width : 4,
    gridH: 2,
    widgetTitle: String(node?.params.title ?? "Widget"),
    vizOverrideJson: {},
  };
}
