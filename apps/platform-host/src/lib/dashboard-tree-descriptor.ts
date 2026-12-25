import type { MetaCatalogResolver, TreeDescriptor, TreeEditorNode, TreeNodeTypeOption, TreeParamSchema } from "@goliath/platform-ui";
import {
  dashboardKindToMetaClass,
  dashboardMetaClassToKind,
  expandDashboardMetaChildTypes,
  explainDashboardEmptyAllowedChildren,
  fallbackDashboardChildTypes,
  filterDashboardChildTypesByCardinality,
  resolveDashboardParentKind,
  type DashboardNodeKind,
} from "./dashboard-tree-child-rules";
import type { DashboardTreeLayout } from "./operator-dashboard-tree";
import { rowWidgetWidthSum, widgetWidth } from "./operator-dashboard-tree";
import {
  addDashboardTreeNode,
  dashboardTreeDiagramData,
  dashboardTreeToEditorNodes,
  deleteDashboardTreeNode,
  moveDashboardTreeNode,
  updateDashboardTreeNode,
} from "./operator-dashboard-tree-graph";

export const DASHBOARD_WIDGET_FORM_KEY = "dashboard_widget_params";

export type DashboardViewOption = {
  viewId: number;
  title: string;
};

export type DashboardTreeDescriptorOptions = {
  getLayout: () => DashboardTreeLayout;
  setLayout: (next: DashboardTreeLayout) => void;
  catalogResolver?: MetaCatalogResolver;
  viewOptions: DashboardViewOption[];
  fetchViewOutputFields: (viewId: number) => Promise<Array<{ field: string; label: string }>>;
};

const META_CHILD_TYPES_FETCH_MS = 8_000;

async function fetchMetaChildTypes(metaClass: string): Promise<TreeNodeTypeOption[]> {
  const q = new URLSearchParams({ class: metaClass });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), META_CHILD_TYPES_FETCH_MS);
  let res: Response;
  try {
    res = await fetch(`/api/portal/meta-tree/child-types?${q}`, {
      credentials: "same-origin",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  const body = (await res.json().catch(() => ({}))) as {
    types?: Array<{
      className: string;
      linkName: string;
      minCard?: number;
      maxCard?: number | null;
    }>;
    error?: string;
  };
  if (!res.ok) throw new Error(body.error ?? `child types failed (${res.status})`);
  const expanded = expandDashboardMetaChildTypes(body.types ?? []);
  const parentKind = dashboardMetaClassToKind(metaClass);
  return expanded.length > 0 ? expanded : fallbackDashboardChildTypes(parentKind ?? "root");
}

async function metaParamSchema(
  catalogResolver: MetaCatalogResolver,
  kind: DashboardNodeKind,
  node: TreeEditorNode | null,
  layout: DashboardTreeLayout,
): Promise<TreeParamSchema> {
  const metaClass = dashboardKindToMetaClass(kind);
  const ctx = await catalogResolver.loadMetaClass(metaClass);
  const flat = ctx.flattenedSchema as Record<string, unknown>;
  const initial: Record<string, unknown> = { ...(node ? findNodeParams(layout, node.key) : {}) };
  return {
    typeKey: kind,
    fields: ctx.fields,
    flattenedSchema: flat,
    bundledSchema: flat,
    lineage: ctx.lineage,
    initialDocument: initial,
    paramFormKey:
      kind === "view_widget" || kind === "chart_widget" || kind === "kpi_widget" || kind === "filter"
        ? DASHBOARD_WIDGET_FORM_KEY
        : undefined,
    paramFormContext:
      kind === "filter"
        ? { mode: "filter" }
        : kind.endsWith("_widget")
          ? { mode: "widget", widgetKind: kind }
          : undefined,
  };
}

function findNodeParams(layout: DashboardTreeLayout, key: string): Record<string, unknown> {
  return layout.tree.nodes.find((n) => n.key === key)?.params ?? {};
}

function staticParamSchema(kind: DashboardNodeKind, initial: Record<string, unknown>): TreeParamSchema {
  const properties: Record<string, unknown> = {};
  if (kind === "root") {
    Object.assign(properties, {
      label: { type: "string", title: "Label" },
      description: { type: "string", title: "Description" },
      visibility: { type: "string", enum: ["scope", "organization", "private"], title: "Visibility" },
      refresh: { type: "string", enum: ["none", "sse", "poll"], title: "Refresh" },
    });
  } else if (kind === "section") {
    Object.assign(properties, {
      title: { type: "string", title: "Title" },
      collapsible: { type: "boolean", title: "Collapsible" },
      collapsedByDefault: { type: "boolean", title: "Collapsed by default" },
    });
  } else if (kind === "tab") {
    properties.title = { type: "string", title: "Title" };
  } else if (kind === "row") {
    properties.height = { type: "integer", title: "Row height", minimum: 1, maximum: 8 };
  } else if (kind === "text_widget") {
    Object.assign(properties, {
      title: { type: "string", title: "Title" },
      width: { type: "integer", title: "Width (columns)", minimum: 1, maximum: 12 },
      body: { type: "string", title: "Text (markdown)" },
    });
  }
  return {
    typeKey: kind,
    fields: [],
    flattenedSchema: { type: "object", properties },
    initialDocument: initial,
    paramFormKey: kind.endsWith("_widget") || kind === "filter" ? DASHBOARD_WIDGET_FORM_KEY : undefined,
    paramFormContext: kind === "filter" ? { mode: "filter" } : { mode: "widget", widgetKind: kind },
  };
}

export function createDashboardTreeDescriptor(opts: DashboardTreeDescriptorOptions): TreeDescriptor {
  return {
    title: "Dashboard layout",
    noun: "node",
    async load() {
      return dashboardTreeToEditorNodes(opts.getLayout());
    },
    async allowedChildren(parent) {
      if (parent == null) return { types: [] };
      const layout = opts.getLayout();
      const parentKind = resolveDashboardParentKind(parent.typeKey, parent.key);
      const nodeRows = layout.tree.nodes.map((n) => ({ parentKey: n.parentKey, kind: n.kind }));
      if (parent.key === "root") {
        let rootTypes = filterDashboardChildTypesByCardinality(
          fallbackDashboardChildTypes("root"),
          nodeRows,
          parent.key,
        );
        if (rootTypes.length === 0) {
          rootTypes = fallbackDashboardChildTypes("root");
        }
        return { types: rootTypes };
      }
      const metaClass = dashboardKindToMetaClass(parentKind as DashboardNodeKind);
      let types: TreeNodeTypeOption[] = fallbackDashboardChildTypes(parentKind);
      // Prefer local fallback rules so Add child is not blocked on slow meta-tree APIs in CI.
      if (types.length === 0) {
        try {
          const metaTypes = await fetchMetaChildTypes(metaClass);
          if (metaTypes.length > 0) types = metaTypes;
        } catch {
          /* keep empty; handled below */
        }
      }
      const rowWidthUsed = parentKind === "row" ? rowWidgetWidthSum(layout.tree.nodes, parent.key) : undefined;
      let filtered = filterDashboardChildTypesByCardinality(types, nodeRows, parent.key);
      if (filtered.length === 0 && types.length > 0) {
        filtered = types;
      }
      if (filtered.length === 0) {
        filtered = fallbackDashboardChildTypes(parentKind);
      }
      if (parentKind === "row" && rowWidthUsed != null && rowWidthUsed >= 12) {
        return {
          types: [],
          emptyReason: explainDashboardEmptyAllowedChildren({
            parentKind,
            parentKey: parent.key,
            nodes: nodeRows,
            candidateTypes: types,
            rowWidthUsed,
          }),
        };
      }
      if (filtered.length === 0 && parent.key === "root") {
        filtered = fallbackDashboardChildTypes("root");
      }
      if (filtered.length === 0) {
        return {
          types: [],
          emptyReason: explainDashboardEmptyAllowedChildren({
            parentKind,
            parentKey: parent.key,
            nodes: nodeRows,
            candidateTypes: types,
            rowWidthUsed,
          }),
        };
      }
      return { types: filtered };
    },
    async paramSchema(node, childTypeKey) {
      const layout = opts.getLayout();
      const kind = (childTypeKey ?? node?.typeKey ?? "root") as DashboardNodeKind;
      const initial = node ? findNodeParams(layout, node.key) : {};
      // Widget/filter dialogs use DashboardWidgetParamForm; skip Meta catalog round-trips that block the tree UI.
      if (kind.endsWith("_widget") || kind === "filter") {
        return staticParamSchema(kind, initial);
      }
      if (opts.catalogResolver && (childTypeKey || node)) {
        try {
          return await metaParamSchema(opts.catalogResolver, kind, childTypeKey ? null : node, layout);
        } catch {
          /* fallback below */
        }
      }
      return staticParamSchema(kind, initial);
    },
    async add(parent, childType, _position, document) {
      if (!parent) throw new Error("Dashboard nodes require a parent");
      const kind = childType.typeKey as DashboardNodeKind;
      if (parent.typeKey === "row" && kind.endsWith("_widget")) {
        const width = typeof document.width === "number" ? document.width : 4;
        const used = rowWidgetWidthSum(opts.getLayout().tree.nodes, parent.key);
        if (used + width > 12) {
          throw new Error("Row width cannot exceed 12 columns");
        }
      }
      let layout = addDashboardTreeNode(opts.getLayout(), parent.key, kind, document);
      const created = layout.tree.nodes[layout.tree.nodes.length - 1]!;
      if (typeof document.viewId === "number") {
        const title = opts.viewOptions.find((v) => v.viewId === document.viewId)?.title;
        if (title) {
          layout = updateDashboardTreeNode(layout, created.key, { viewTitle: title });
        }
      }
      opts.setLayout(layout);
      const nodes = dashboardTreeToEditorNodes(layout);
      return nodes.find((n) => n.key === created.key)!;
    },
    async update(node, document) {
      if (node.typeKey === "row" || node.typeKey.endsWith("_widget")) {
        const width = typeof document.width === "number" ? document.width : widgetWidth({
          key: node.key,
          parentKey: node.parentKey,
          kind: node.typeKey as DashboardNodeKind,
          order: 0,
          params: document,
        });
        const parentKey = node.parentKey;
        if (parentKey && node.typeKey.endsWith("_widget")) {
          const used = rowWidgetWidthSum(opts.getLayout().tree.nodes, parentKey, node.key);
          if (used + width > 12) {
            throw new Error("Row width cannot exceed 12 columns");
          }
        }
      }
      let layout = updateDashboardTreeNode(opts.getLayout(), node.key, document);
      if (typeof document.viewId === "number") {
        const title = opts.viewOptions.find((v) => v.viewId === document.viewId)?.title;
        if (title) layout = updateDashboardTreeNode(layout, node.key, { viewTitle: title });
      }
      opts.setLayout(layout);
    },
    async move(node, parentKey, position) {
      if (node.key === "root") return;
      opts.setLayout(moveDashboardTreeNode(opts.getLayout(), node.key, parentKey, position));
    },
    async delete(node) {
      if (node.key === "root") return;
      opts.setLayout(deleteDashboardTreeNode(opts.getLayout(), node.key));
    },
    diagramData(nodes) {
      return dashboardTreeDiagramData(nodes);
    },
    canDelete(node, childCount) {
      return node.key !== "root" && childCount === 0;
    },
  };
}