import {
  DEFAULT_VIEW_DEFINITION,
  type FilterOperator,
  type ViewColumn,
  type ViewDefinition,
  type ViewFilter,
  type ViewSort,
  type ViewVisualization,
  type ViewVisibility,
  parseViewDefinition,
} from "./operator-view-definition";

/** Persisted tree definition version written on save from the tree editor. */
export const VIEW_DEFINITION_VERSION_TREE = 2;

export const VIEW_TREE_MAX_DEPTH = 8;

export type ViewTreeNodeKind = "anchor" | "field" | "relation_n1" | "relation_1n";

export type ViewOutputAggFn =
  | "count"
  | "count_distinct"
  | "sum"
  | "avg"
  | "min"
  | "max"
  | "first"
  | "last";

export type ViewOutputAggregation = {
  key: string;
  fn: ViewOutputAggFn;
  field?: string;
  label?: string;
  rowFilter?: ViewFilter;
  sortField?: string;
  sortDirection?: "asc" | "desc";
};

export type ViewTreeNodeParams = {
  label?: string;
  order?: number;
  hidden?: boolean;
  sortDirection?: "asc" | "desc";
  filter?: ViewFilter;
};

export type ViewTreeNode = {
  key: string;
  parentKey: string | null;
  kind: ViewTreeNodeKind;
  attributeCode?: string;
  relationCode?: string;
  targetEntityCode?: string;
  cardinality?: "many_to_one" | "one_to_many";
  referencedViewId?: number | null;
  params?: ViewTreeNodeParams;
};

export type ViewInheritanceOverrides = {
  hiddenKeys?: string[];
  relabel?: Record<string, string>;
  order?: Record<string, number>;
};

export type ViewTreeDocument = {
  definitionVersion: typeof VIEW_DEFINITION_VERSION_TREE;
  isDefaultView?: boolean;
  inheritanceOverrides?: ViewInheritanceOverrides;
  outputAggregations?: ViewOutputAggregation[];
  tree: {
    anchorEntityCode: string;
    nodes: ViewTreeNode[];
  };
  limit?: number;
  sort?: ViewSort[];
  filters?: ViewFilter[];
  visualization?: ViewVisualization;
  visibility?: ViewVisibility;
};

export type ViewParamsDocument = ViewDefinition | ViewTreeDocument;

export function isViewTreeDocument(raw: Record<string, unknown> | undefined): raw is ViewTreeDocument {
  return (
    !!raw &&
    typeof raw === "object" &&
    raw.definitionVersion === VIEW_DEFINITION_VERSION_TREE &&
    typeof raw.tree === "object" &&
    raw.tree !== null &&
    Array.isArray((raw.tree as ViewTreeDocument["tree"]).nodes)
  );
}

export function parseViewTreeDocument(raw: Record<string, unknown> | undefined): ViewTreeDocument | null {
  if (!isViewTreeDocument(raw)) return null;
  const tree = raw.tree;
  const nodes = tree.nodes
    .filter((n): n is ViewTreeNode => !!n && typeof n === "object" && typeof n.key === "string")
    .map(normalizeTreeNode);
  const flat = parseViewDefinition(raw);
  return {
    definitionVersion: VIEW_DEFINITION_VERSION_TREE,
    isDefaultView: raw.isDefaultView === true,
    inheritanceOverrides: normalizeOverrides(raw.inheritanceOverrides),
    outputAggregations: normalizeOutputAggs(raw.outputAggregations),
    tree: {
      anchorEntityCode: String(tree.anchorEntityCode ?? ""),
      nodes,
    },
    limit: flat.limit,
    sort: flat.sort,
    filters: flat.filters,
    visualization: flat.visualization,
    visibility: flat.visibility,
  };
}

function normalizeOverrides(value: unknown): ViewInheritanceOverrides | undefined {
  if (!value || typeof value !== "object") return undefined;
  const o = value as Record<string, unknown>;
  return {
    hiddenKeys: Array.isArray(o.hiddenKeys) ? o.hiddenKeys.map(String) : undefined,
    relabel:
      o.relabel && typeof o.relabel === "object" && !Array.isArray(o.relabel)
        ? Object.fromEntries(
            Object.entries(o.relabel as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
          )
        : undefined,
    order:
      o.order && typeof o.order === "object" && !Array.isArray(o.order)
        ? Object.fromEntries(
            Object.entries(o.order as Record<string, unknown>).map(([k, v]) => [k, Number(v)]),
          )
        : undefined,
  };
}

function normalizeOutputAggs(value: unknown): ViewOutputAggregation[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const fns: ViewOutputAggFn[] = [
    "count",
    "count_distinct",
    "sum",
    "avg",
    "min",
    "max",
    "first",
    "last",
  ];
  return value
    .filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
    .map((row) => ({
      key: String(row.key ?? ""),
      fn: fns.includes(row.fn as ViewOutputAggFn) ? (row.fn as ViewOutputAggFn) : "count",
      field: typeof row.field === "string" ? row.field : undefined,
      label: typeof row.label === "string" ? row.label : undefined,
      rowFilter: row.rowFilter as ViewFilter | undefined,
      sortField: typeof row.sortField === "string" ? row.sortField : undefined,
      sortDirection:
        row.sortDirection === "desc" ? ("desc" as const) : row.sortDirection === "asc" ? ("asc" as const) : undefined,
    }))
    .filter((a) => a.key.length > 0);
}

function normalizeTreeNode(n: ViewTreeNode): ViewTreeNode {
  return {
    ...n,
    parentKey: n.parentKey == null || n.parentKey === "" ? null : String(n.parentKey),
    kind: n.kind,
    attributeCode: n.attributeCode ? String(n.attributeCode) : undefined,
    relationCode: n.relationCode ? String(n.relationCode) : undefined,
    targetEntityCode: n.targetEntityCode ? String(n.targetEntityCode) : undefined,
    referencedViewId:
      n.referencedViewId === null || n.referencedViewId === undefined
        ? undefined
        : Number(n.referencedViewId),
  };
}

export function newViewTreeDocument(anchorEntityCode: string): ViewTreeDocument {
  const rootKey = "root";
  return {
    definitionVersion: VIEW_DEFINITION_VERSION_TREE,
    tree: {
      anchorEntityCode,
      nodes: [
        {
          key: rootKey,
          parentKey: null,
          kind: "anchor",
          params: { label: anchorEntityCode },
        },
      ],
    },
    limit: DEFAULT_VIEW_DEFINITION.limit,
    sort: [],
    filters: [],
    outputAggregations: [],
    visualization: { type: "table" },
    visibility: "scope",
  };
}

/** Open legacy flat definitions in the tree editor without persisting until save. */
export function flatDefinitionToTreeDocument(
  flat: ViewDefinition,
  anchorEntityCode: string,
): ViewTreeDocument {
  const doc = newViewTreeDocument(anchorEntityCode);
  const rootKey = "root";
  const nodes: ViewTreeNode[] = [...doc.tree.nodes];
  let seq = 0;
  for (const col of flat.columns) {
    const key = `field_${seq++}`;
    nodes.push({
      key,
      parentKey: rootKey,
      kind: "field",
      attributeCode: col.field,
      params: {
        label: col.label || col.field,
        order: seq,
      },
    });
  }
  return {
    ...doc,
    limit: flat.limit,
    sort: flat.sort,
    filters: flat.filters,
    visualization: flat.visualization,
    visibility: flat.visibility,
    outputAggregations: flat.aggregations.map((a, i) => ({
      key: `agg_${i}`,
      fn: a.fn === "count" ? "count" : a.fn,
      field: a.field,
      label: a.field,
    })),
    tree: { anchorEntityCode, nodes },
  };
}

export function treeDocumentToFlatDefinition(doc: ViewTreeDocument): ViewDefinition {
  const byParent = groupChildren(doc.tree.nodes);
  const columns: ViewColumn[] = [];
  collectFieldColumns("root", byParent, columns, doc);
  return {
    columns,
    filters: doc.filters ?? [],
    sort: doc.sort ?? [],
    groupBy: [],
    aggregations: (doc.outputAggregations ?? []).map((a) => ({
      field: a.field ?? a.key,
      fn: a.fn === "count_distinct" ? "count" : a.fn === "first" || a.fn === "last" ? "max" : a.fn,
    })),
    limit: doc.limit ?? DEFAULT_VIEW_DEFINITION.limit,
    visualization: doc.visualization ?? { type: "table" },
    visibility: doc.visibility,
  };
}

function groupChildren(nodes: ViewTreeNode[]): Map<string | null, ViewTreeNode[]> {
  const map = new Map<string | null, ViewTreeNode[]>();
  for (const n of nodes) {
    const pk = n.parentKey;
    const list = map.get(pk) ?? [];
    list.push(n);
    map.set(pk, list);
  }
  for (const list of map.values()) {
    list.sort((a, b) => (a.params?.order ?? 0) - (b.params?.order ?? 0));
  }
  return map;
}

function collectFieldColumns(
  parentKey: string,
  byParent: Map<string | null, ViewTreeNode[]>,
  out: ViewColumn[],
  doc: ViewTreeDocument,
  prefix = "",
): void {
  const hidden = new Set(doc.inheritanceOverrides?.hiddenKeys ?? []);
  for (const n of byParent.get(parentKey) ?? []) {
    if (hidden.has(n.key) || n.params?.hidden) continue;
    if (n.kind === "field" && n.attributeCode) {
      const fieldPath = prefix ? `${prefix}.${n.attributeCode}` : n.attributeCode;
      out.push({
        field: fieldPath,
        label: n.params?.label ?? n.attributeCode,
        format: "text",
      });
    }
    if (n.kind === "relation_n1" && n.relationCode) {
      const seg = n.params?.label ?? n.relationCode;
      const nextPrefix = prefix ? `${prefix}.${seg}` : seg;
      collectFieldColumns(n.key, byParent, out, doc, nextPrefix);
    }
    if (n.kind === "relation_1n" && n.referencedViewId != null) {
      const seg = n.params?.label ?? n.relationCode ?? "rel";
      for (const agg of doc.outputAggregations ?? []) {
        out.push({
          field: prefix ? `${prefix}.${seg}.${agg.key}` : `${seg}.${agg.key}`,
          label: agg.label ?? agg.key,
          format: "number",
        });
      }
    }
  }
}

export type ViewTreeCycleError = { code: "cycle"; path: number[] };
export type ViewTreeDepthError = { code: "depth"; depth: number };

export function detectViewReferenceCycles(
  edges: Array<{ fromViewId: number; toViewId: number }>,
): ViewTreeCycleError | null {
  const adj = new Map<number, number[]>();
  for (const e of edges) {
    const list = adj.get(e.fromViewId) ?? [];
    list.push(e.toViewId);
    adj.set(e.fromViewId, list);
  }
  const stack = new Set<number>();
  const visited = new Set<number>();
  const path: number[] = [];

  function dfs(v: number): ViewTreeCycleError | null {
    if (stack.has(v)) {
      const idx = path.indexOf(v);
      return { code: "cycle", path: idx >= 0 ? path.slice(idx).concat(v) : [v] };
    }
    if (visited.has(v)) return null;
    visited.add(v);
    stack.add(v);
    path.push(v);
    for (const w of adj.get(v) ?? []) {
      const err = dfs(w);
      if (err) return err;
    }
    path.pop();
    stack.delete(v);
    return null;
  }

  for (const v of adj.keys()) {
    const err = dfs(v);
    if (err) return err;
  }
  return null;
}

export function collectViewTreeReferenceEdges(
  viewId: number,
  params: Record<string, unknown>,
): Array<{ fromViewId: number; toViewId: number }> {
  const doc = parseViewTreeDocument(params);
  if (!doc) return [];
  const edges: Array<{ fromViewId: number; toViewId: number }> = [];
  for (const n of doc.tree.nodes) {
    if (n.kind === "relation_1n" && n.referencedViewId != null && Number.isFinite(n.referencedViewId)) {
      edges.push({ fromViewId: viewId, toViewId: n.referencedViewId });
    }
  }
  return edges;
}

export function maxViewTreeStructuralDepth(nodes: ViewTreeNode[]): number {
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  function depth(key: string): number {
    const n = byKey.get(key);
    if (!n || n.parentKey == null) return 0;
    return 1 + depth(n.parentKey);
  }
  return Math.max(0, ...nodes.map((n) => depth(n.key)));
}

export type MetaClassInheritanceLink = { className: string; parentClassName: string | null };

/** Resolve merged tree for a default view on a subclass (live inheritance). */
export function mergeInheritedViewTree(
  subclassDoc: ViewTreeDocument,
  parentResolved: ViewTreeDocument | null,
): ViewTreeDocument {
  if (!subclassDoc.isDefaultView || !parentResolved) {
    return subclassDoc;
  }
  const overrides = subclassDoc.inheritanceOverrides ?? {};
  const hidden = new Set(overrides.hiddenKeys ?? []);
  const parentNodes = parentResolved.tree.nodes
    .filter((n) => !hidden.has(n.key))
    .map((n) => {
      const relabel = overrides.relabel?.[n.key];
      const order = overrides.order?.[n.key];
      if (!relabel && order == null) return { ...n };
      return {
        ...n,
        params: {
          ...n.params,
          ...(relabel ? { label: relabel } : {}),
          ...(order != null ? { order } : {}),
        },
      };
    });
  const ownKeys = new Set(subclassDoc.tree.nodes.map((n) => n.key));
  const mergedNodes = [
    ...parentNodes.filter((n) => !ownKeys.has(n.key)),
    ...subclassDoc.tree.nodes,
  ];
  return {
    ...subclassDoc,
    tree: {
      anchorEntityCode: subclassDoc.tree.anchorEntityCode || parentResolved.tree.anchorEntityCode,
      nodes: mergedNodes,
    },
  };
}

export function resolveDefaultViewParentClass(
  metaClassName: string,
  classes: MetaClassInheritanceLink[],
): string | null {
  const row = classes.find((c) => c.className === metaClassName);
  return row?.parentClassName ?? null;
}

export function formatViewTreeCycleMessage(err: ViewTreeCycleError, viewTitles: Map<number, string>): string {
  const labels = err.path.map((id) => viewTitles.get(id) ?? `view #${id}`);
  return `View reference cycle: ${labels.join(" → ")}`;
}

export function isFilterOperator(value: unknown): value is FilterOperator {
  return (
    value === "eq" ||
    value === "neq" ||
    value === "contains" ||
    value === "starts_with" ||
    value === "gt" ||
    value === "gte" ||
    value === "lt" ||
    value === "lte" ||
    value === "is_null"
  );
}