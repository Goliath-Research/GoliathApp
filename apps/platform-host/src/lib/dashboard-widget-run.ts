import {
  applyViewDefinitionToRows,
  buildSemanticRunParams,
  mergeVizOverride,
  parseViewDefinition,
  type DashboardFilter,
  type ViewVisualization,
} from "./operator-view-definition";
import { isViewTreeDocument } from "./operator-view-tree";
import type { DashboardTreeNode } from "./operator-dashboard-tree";

export type ViewRunContext = {
  semanticRequestCode: string | null;
  metaClassName: string | null;
  paramsJson: Record<string, unknown>;
};

export type CatalogParamEntry = {
  requestCode: string;
  paramsSchema?: Record<string, unknown> | null;
};

/** Route v2 tree views through run-tree; legacy flat views through semantic/meta paths. */
export async function fetchViewRowsForWidget(
  viewId: number,
  view: ViewRunContext,
  dashboardFilters: DashboardFilter[],
  catalog: CatalogParamEntry[],
  widgetNode?: DashboardTreeNode,
): Promise<Record<string, unknown>[]> {
  const definition = parseViewDefinition(view.paramsJson);
  const mergedDefinition = {
    ...definition,
    filters: [...definition.filters, ...dashboardFilters],
  };

  if (isViewTreeDocument(view.paramsJson)) {
    const res = await fetch("/api/portal/views/run-tree", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ viewId }),
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { rows: Record<string, unknown>[] };
    return body.rows ?? [];
  }

  if (view.semanticRequestCode) {
    const catalogEntry = catalog.find((c) => c.requestCode === view.semanticRequestCode);
    const params = buildSemanticRunParams(mergedDefinition, catalogEntry?.paramsSchema);
    const res = await fetch("/api/portal/semantic/run", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestCode: view.semanticRequestCode,
        params,
      }),
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { rows: Record<string, unknown>[] };
    return applyViewDefinitionToRows(body.rows ?? [], mergedDefinition);
  }

  if (view.metaClassName) {
    const res = await fetch(`/api/meta/classes/${encodeURIComponent(view.metaClassName)}/objects`, {
      credentials: "same-origin",
    });
    if (!res.ok) return [];
    const body = (await res.json()) as {
      objects: Array<{ document?: Record<string, unknown> } & Record<string, unknown>>;
    };
    const flattened = body.objects.map((o) =>
      flattenMetaDocument(o.document && typeof o.document === "object" ? o.document : o),
    );
    return applyViewDefinitionToRows(flattened, mergedDefinition);
  }

  return [];
}

function flattenMetaDocument(doc: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(doc)) {
    if (value != null && typeof value === "object" && !Array.isArray(value)) {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[`${key}.${k}`] = v;
      }
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function widgetVisualization(
  node: DashboardTreeNode,
  viewParams: Record<string, unknown>,
  vizOverride: Partial<ViewVisualization>,
): ViewVisualization {
  const definition = parseViewDefinition(viewParams);
  let base = definition.visualization;
  if (node.kind === "chart_widget") {
    const chartType = node.params.chartType;
    if (chartType === "bar" || chartType === "line" || chartType === "pie") {
      base = {
        ...base,
        type: chartType,
        categoryField: String(node.params.categoryField ?? base.categoryField ?? ""),
        valueField: String(node.params.valueField ?? base.valueField ?? ""),
        seriesField:
          typeof node.params.seriesField === "string" ? node.params.seriesField : base.seriesField,
      };
    }
  } else if (node.kind === "kpi_widget") {
    base = {
      ...base,
      type: "kpi",
      valueField: String(node.params.valueField ?? base.valueField ?? ""),
      label: String(node.params.label ?? base.label ?? ""),
      format:
        node.params.format === "currency" || node.params.format === "percent"
          ? node.params.format
          : base.format ?? "number",
    };
  } else if (node.kind === "view_widget") {
    base = { ...base, type: "table" };
  }
  return mergeVizOverride(base, vizOverride);
}