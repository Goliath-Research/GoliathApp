import type { DashboardFilter } from "./operator-view-definition";
import type { DashboardNodeKind } from "./dashboard-tree-child-rules";

export const DASHBOARD_LAYOUT_VERSION_TREE = 2;

export type DashboardTreeNode = {
  key: string;
  parentKey: string | null;
  kind: DashboardNodeKind;
  order: number;
  params: Record<string, unknown>;
};

export type DashboardTreeLayout = {
  layoutVersion: typeof DASHBOARD_LAYOUT_VERSION_TREE;
  dashboardFilters: DashboardFilter[];
  tree: { nodes: DashboardTreeNode[] };
};

export type LegacyDashboardWidget = {
  viewId: number;
  gridX: number;
  gridY: number;
  gridW: number;
  gridH: number;
  widgetTitle: string;
  vizOverrideJson: Record<string, unknown>;
  paramsJson?: Record<string, unknown>;
};

export function isDashboardTreeLayout(raw: Record<string, unknown> | undefined): raw is DashboardTreeLayout {
  return (
    !!raw &&
    raw.layoutVersion === DASHBOARD_LAYOUT_VERSION_TREE &&
    typeof raw.tree === "object" &&
    raw.tree !== null &&
    Array.isArray((raw.tree as DashboardTreeLayout["tree"]).nodes)
  );
}

export function parseDashboardTreeLayout(raw: Record<string, unknown> | undefined): DashboardTreeLayout | null {
  if (!isDashboardTreeLayout(raw)) return null;
  const nodes = raw.tree.nodes
    .filter((n): n is DashboardTreeNode => !!n && typeof n === "object" && typeof (n as DashboardTreeNode).key === "string")
    .map(normalizeDashboardNode);
  return {
    layoutVersion: DASHBOARD_LAYOUT_VERSION_TREE,
    dashboardFilters: Array.isArray(raw.dashboardFilters) ? (raw.dashboardFilters as DashboardFilter[]) : [],
    tree: { nodes },
  };
}

function normalizeDashboardNode(n: DashboardTreeNode): DashboardTreeNode {
  return {
    key: String(n.key),
    parentKey: n.parentKey == null ? null : String(n.parentKey),
    kind: n.kind,
    order: typeof n.order === "number" ? n.order : 0,
    params: n.params && typeof n.params === "object" ? { ...n.params } : {},
  };
}

export function newDashboardTreeLayout(meta: {
  label?: string;
  description?: string;
  visibility?: string;
  refresh?: string;
  dashboardFilters?: DashboardFilter[];
}): DashboardTreeLayout {
  return {
    layoutVersion: DASHBOARD_LAYOUT_VERSION_TREE,
    dashboardFilters: meta.dashboardFilters ?? [],
    tree: {
      nodes: [
        {
          key: "root",
          parentKey: null,
          kind: "root",
          order: 0,
          params: {
            label: meta.label ?? "",
            description: meta.description ?? "",
            visibility: meta.visibility ?? "scope",
            refresh: meta.refresh ?? "none",
          },
        },
      ],
    },
  };
}

function vizTypeFromWidget(
  w: LegacyDashboardWidget,
): "table" | "bar" | "line" | "pie" | "kpi" {
  const override = w.vizOverrideJson?.type;
  if (typeof override === "string" && override) {
    return override as "table" | "bar" | "line" | "pie" | "kpi";
  }
  const viz = w.paramsJson?.visualization;
  if (viz && typeof viz === "object" && typeof (viz as { type?: string }).type === "string") {
    const t = (viz as { type: string }).type;
    if (t === "bar" || t === "line" || t === "pie" || t === "kpi" || t === "table") return t;
  }
  return "table";
}

function widgetKindFromViz(viz: string): DashboardNodeKind {
  if (viz === "kpi") return "kpi_widget";
  if (viz === "bar" || viz === "line" || viz === "pie") return "chart_widget";
  return "view_widget";
}

let nodeSeq = 0;
function nextKey(prefix: string): string {
  nodeSeq += 1;
  return `${prefix}_${nodeSeq}`;
}

/** Convert v1 grid widgets + layout filters into an in-memory v2 tree (read-only until save). */
export function legacyLayoutToTree(
  widgets: LegacyDashboardWidget[],
  layout: Record<string, unknown>,
  meta: { title: string; description: string; visibility: string },
): DashboardTreeLayout {
  nodeSeq = 0;
  const dashboardFilters = Array.isArray(layout.dashboardFilters)
    ? (layout.dashboardFilters as DashboardFilter[])
    : [];
  const nodes: DashboardTreeNode[] = [
    {
      key: "root",
      parentKey: null,
      kind: "root",
      order: 0,
      params: {
        label: meta.title,
        description: meta.description,
        visibility: meta.visibility,
        refresh: "none",
      },
    },
  ];
  if (dashboardFilters.length > 0) {
    const filtersKey = nextKey("filters");
    nodes.push({
      key: filtersKey,
      parentKey: "root",
      kind: "filters",
      order: 0,
      params: {},
    });
    dashboardFilters.forEach((f, idx) => {
      nodes.push({
        key: nextKey("filter"),
        parentKey: filtersKey,
        kind: "filter",
        order: idx,
        params: {
          field: f.field,
          operator: f.operator,
          value: f.value ?? "",
        },
      });
    });
  }
  const byRow = new Map<number, LegacyDashboardWidget[]>();
  for (const w of widgets) {
    const row = byRow.get(w.gridY) ?? [];
    row.push(w);
    byRow.set(w.gridY, row);
  }
  const rowYs = [...byRow.keys()].sort((a, b) => a - b);
  rowYs.forEach((gridY, rowIndex) => {
    const rowWidgets = (byRow.get(gridY) ?? []).sort((a, b) => a.gridX - b.gridX);
    const rowHeight = Math.max(...rowWidgets.map((w) => w.gridH), 2);
    const rowKey = nextKey("row");
    nodes.push({
      key: rowKey,
      parentKey: "root",
      kind: "row",
      order: rowIndex,
      params: { height: rowHeight },
    });
    rowWidgets.forEach((w, wi) => {
      const viz = vizTypeFromWidget(w);
      const kind = widgetKindFromViz(viz);
      const base = {
        viewId: w.viewId,
        title: w.widgetTitle,
        width: Math.min(12, Math.max(1, w.gridW)),
      };
      let params: Record<string, unknown> = { ...base };
      if (kind === "chart_widget") {
        params = { ...base, chartType: viz === "table" ? "bar" : viz };
      } else if (kind === "kpi_widget") {
        params = { ...base, label: w.widgetTitle, format: "number" };
      } else if (kind === "view_widget") {
        params = { ...base, rowLimit: 50, showOpenLink: true };
      }
      nodes.push({
        key: nextKey(kind),
        parentKey: rowKey,
        kind,
        order: wi,
        params,
      });
    });
  });
  return {
    layoutVersion: DASHBOARD_LAYOUT_VERSION_TREE,
    dashboardFilters,
    tree: { nodes },
  };
}

export function collectReferencedViewIds(layout: DashboardTreeLayout): number[] {
  const ids = new Set<number>();
  for (const n of layout.tree.nodes) {
    if (n.kind === "view_widget" || n.kind === "chart_widget" || n.kind === "kpi_widget") {
      const viewId = n.params.viewId;
      if (typeof viewId === "number" && Number.isFinite(viewId)) ids.add(viewId);
    }
  }
  return [...ids];
}

export function rowWidgetWidthSum(
  nodes: DashboardTreeNode[],
  rowKey: string,
  excludeKey?: string,
): number {
  return nodes
    .filter((n) => n.parentKey === rowKey && n.kind.endsWith("_widget") && n.key !== excludeKey)
    .reduce((sum, n) => sum + widgetWidth(n), 0);
}

export function widgetWidth(node: DashboardTreeNode): number {
  const w = node.params.width;
  if (typeof w === "number" && w >= 1 && w <= 12) return w;
  return 4;
}

export function layoutMetaFromTree(layout: DashboardTreeLayout): {
  title: string;
  description: string;
  visibility: string;
  refresh: string;
} {
  const root = layout.tree.nodes.find((n) => n.kind === "root");
  const p = root?.params ?? {};
  return {
    title: String(p.label ?? ""),
    description: String(p.description ?? ""),
    visibility: String(p.visibility ?? "scope"),
    refresh: String(p.refresh ?? "none"),
  };
}

export function filtersFromTreeNodes(nodes: DashboardTreeNode[]): DashboardFilter[] {
  const filtersParent = nodes.find((n) => n.kind === "filters");
  if (!filtersParent) return [];
  return nodes
    .filter((n) => n.parentKey === filtersParent.key && n.kind === "filter")
    .sort((a, b) => a.order - b.order)
    .map((n) => {
      const raw = n.params.value;
      const value =
        typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean" ? raw : String(raw ?? "");
      return {
        field: String(n.params.field ?? ""),
        operator: (n.params.operator as DashboardFilter["operator"]) ?? "eq",
        value,
      };
    });
}

export function layoutJsonFromTree(layout: DashboardTreeLayout): Record<string, unknown> {
  return {
    layoutVersion: DASHBOARD_LAYOUT_VERSION_TREE,
    dashboardFilters: layout.dashboardFilters,
    tree: layout.tree,
  };
}

export type WidgetSyncRow = {
  viewId: number;
  sortOrder: number;
  columnSpan: number;
  gridX: number;
  gridY: number;
  gridW: number;
  gridH: number;
  widgetTitle: string;
  vizOverride: Record<string, unknown>;
};

function rowContainerKeys(nodes: DashboardTreeNode[]): string[] {
  const keys = new Set<string>(["root"]);
  for (const n of nodes) {
    if (n.kind === "section" || n.kind === "tab") keys.add(n.key);
  }
  return [...keys];
}

/** One widget table row per distinct viewId (PK dashboard_id+view_id); grid derived from tree walk. */
export function treeToWidgetSyncRows(layout: DashboardTreeLayout): WidgetSyncRow[] {
  const nodes = layout.tree.nodes;
  const byView = new Map<number, WidgetSyncRow>();
  let gridY = 0;
  let sort = 10;
  for (const containerKey of rowContainerKeys(nodes)) {
    const rows = nodes.filter((n) => n.parentKey === containerKey && n.kind === "row").sort((a, b) => a.order - b.order);
    for (const row of rows) {
      const widgets = nodes
        .filter((n) => n.parentKey === row.key && n.kind.endsWith("_widget"))
        .sort((a, b) => a.order - b.order);
      let gridX = 0;
      for (const w of widgets) {
        if (w.kind === "text_widget") continue;
        const viewId = w.params.viewId;
        if (typeof viewId !== "number") continue;
        gridX += widgetWidth(w);
        if (byView.has(viewId)) continue;
        const width = widgetWidth(w);
        byView.set(viewId, {
          viewId,
          sortOrder: sort,
          columnSpan: 1,
          gridX: gridX - width,
          gridY,
          gridW: width,
          gridH: typeof row.params.height === "number" ? row.params.height : 2,
          widgetTitle: String(w.params.title ?? w.params.label ?? `View ${viewId}`),
          vizOverride: widgetVizOverride(w),
        });
        sort += 10;
      }
      gridY += 1;
    }
  }
  return [...byView.values()];
}

function widgetVizOverride(node: DashboardTreeNode): Record<string, unknown> {
  switch (node.kind) {
    case "chart_widget": {
      const chartType = node.params.chartType;
      return typeof chartType === "string" ? { type: chartType } : { type: "bar" };
    }
    case "kpi_widget":
      return { type: "kpi" };
    case "view_widget":
      return { type: "table" };
    default:
      return {};
  }
}