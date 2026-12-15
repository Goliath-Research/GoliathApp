import type { TreeDiagramNode, TreeEditorNode } from "@goliath/platform-ui";
import type { DashboardTreeLayout, DashboardTreeNode } from "./operator-dashboard-tree";
import type { DashboardNodeKind } from "./dashboard-tree-child-rules";
import { widgetWidth } from "./operator-dashboard-tree";

export function dashboardTreeToEditorNodes(layout: DashboardTreeLayout): TreeEditorNode[] {
  return layout.tree.nodes
    .map((n) => ({
      key: n.key,
      parentKey: n.parentKey,
      label: nodeLabel(layout, n),
      typeKey: n.kind,
      detail: nodeDetail(n),
    }))
    .sort((a, b) => compareOrder(layout, a.key, b.key));
}

function compareOrder(layout: DashboardTreeLayout, aKey: string, bKey: string): number {
  const a = layout.tree.nodes.find((n) => n.key === aKey);
  const b = layout.tree.nodes.find((n) => n.key === bKey);
  if (a?.parentKey !== b?.parentKey) {
    return String(a?.parentKey).localeCompare(String(b?.parentKey));
  }
  return (a?.order ?? 0) - (b?.order ?? 0);
}

function nodeLabel(layout: DashboardTreeLayout, n: DashboardTreeNode): string {
  const title = n.params.title ?? n.params.label;
  if (typeof title === "string" && title.trim()) return title;
  switch (n.kind) {
    case "root":
      return String(n.params.label ?? "Dashboard");
    case "filters":
      return "Filters";
    case "filter":
      return String(n.params.field ?? "Filter");
    case "section":
      return String(n.params.title ?? "Section");
    case "tabs":
      return "Tabs";
    case "tab":
      return String(n.params.title ?? "Tab");
    case "row":
      return "Row";
    case "view_widget":
    case "chart_widget":
    case "kpi_widget": {
      const viewTitle = n.params.viewTitle;
      if (typeof viewTitle === "string" && viewTitle) return viewTitle;
      const viewId = n.params.viewId;
      return viewId != null ? `View #${viewId}` : n.kind;
    }
    case "text_widget":
      return String(n.params.title ?? "Text");
    default: {
      const _x: never = n.kind;
      return _x;
    }
  }
}

function nodeDetail(n: DashboardTreeNode): string | undefined {
  switch (n.kind) {
    case "view_widget":
      return `Table · w${widgetWidth(n)}`;
    case "chart_widget":
      return `Chart ${String(n.params.chartType ?? "bar")} · w${widgetWidth(n)}`;
    case "kpi_widget":
      return `KPI · w${widgetWidth(n)}`;
    case "text_widget":
      return `Text · w${widgetWidth(n)}`;
    default:
      return undefined;
  }
}

export function dashboardTreeDiagramData(nodes: TreeEditorNode[]): TreeDiagramNode[] {
  return nodes.map((n) => ({
    id: n.key,
    parentId: n.parentKey,
    label: n.label,
    subtitle: n.detail,
    typeKey: n.typeKey,
  }));
}

let seq = 0;
export function nextDashboardNodeKey(prefix: string): string {
  seq += 1;
  return `${prefix}_${Date.now().toString(36)}_${seq}`;
}

export function findDashboardNode(layout: DashboardTreeLayout, key: string): DashboardTreeNode | undefined {
  return layout.tree.nodes.find((n) => n.key === key);
}

export function addDashboardTreeNode(
  layout: DashboardTreeLayout,
  parentKey: string | null,
  kind: DashboardNodeKind,
  params: Record<string, unknown> = {},
): DashboardTreeLayout {
  const siblings = layout.tree.nodes.filter((n) => n.parentKey === parentKey);
  const order = siblings.length;
  const node: DashboardTreeNode = {
    key: nextDashboardNodeKey(kind),
    parentKey,
    kind,
    order,
    params: { order, ...params },
  };
  return {
    ...layout,
    tree: { nodes: [...layout.tree.nodes, node] },
  };
}

export function updateDashboardTreeNode(
  layout: DashboardTreeLayout,
  key: string,
  patch: Record<string, unknown>,
): DashboardTreeLayout {
  return {
    ...layout,
    tree: {
      nodes: layout.tree.nodes.map((n) =>
        n.key === key ? { ...n, params: { ...n.params, ...patch } } : n,
      ),
    },
  };
}

export function deleteDashboardTreeNode(layout: DashboardTreeLayout, key: string): DashboardTreeLayout {
  const drop = new Set<string>();
  const walk = (k: string) => {
    drop.add(k);
    for (const c of layout.tree.nodes.filter((n) => n.parentKey === k)) walk(c.key);
  };
  walk(key);
  return {
    ...layout,
    tree: { nodes: layout.tree.nodes.filter((n) => !drop.has(n.key)) },
  };
}

export function moveDashboardTreeNode(
  layout: DashboardTreeLayout,
  key: string,
  newParentKey: string | null,
  position: number | null,
): DashboardTreeLayout {
  if (key === "root") return layout;
  let nodes = layout.tree.nodes.map((n) =>
    n.key === key ? { ...n, parentKey: newParentKey } : n,
  );
  const siblings = nodes
    .filter((n) => n.parentKey === newParentKey && n.key !== key)
    .sort((a, b) => a.order - b.order);
  const moved = nodes.find((n) => n.key === key);
  if (!moved) return layout;
  const insertAt = position == null ? siblings.length : Math.max(0, Math.min(position, siblings.length));
  siblings.splice(insertAt, 0, moved);
  const orderMap = new Map(siblings.map((n, i) => [n.key, i]));
  nodes = nodes.map((n) =>
    n.parentKey === newParentKey && orderMap.has(n.key) ? { ...n, order: orderMap.get(n.key)! } : n,
  );
  return { ...layout, tree: { nodes } };
}