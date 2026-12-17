export type ViewVisibility = "scope" | "organization" | "private";

export type ColumnFormat = "text" | "number" | "date" | "currency";

export type ViewColumn = {
  field: string;
  label: string;
  format?: ColumnFormat;
};

export type FilterOperator =
  | "eq"
  | "neq"
  | "contains"
  | "starts_with"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "is_null";

export type ViewFilter = {
  field: string;
  operator: FilterOperator;
  value?: string | number | boolean;
};

export type ViewSort = {
  field: string;
  direction: "asc" | "desc";
};

export type AggregationFn = "count" | "sum" | "avg" | "min" | "max";

export type ViewAggregation = {
  field: string;
  fn: AggregationFn;
};

export type VisualizationType = "table" | "bar" | "line" | "pie" | "kpi";

export type ViewVisualization = {
  type: VisualizationType;
  categoryField?: string;
  valueField?: string;
  seriesField?: string;
};

export type ViewDefinition = {
  columns: ViewColumn[];
  filters: ViewFilter[];
  sort: ViewSort[];
  groupBy: string[];
  aggregations: ViewAggregation[];
  limit: number;
  visualization: ViewVisualization;
  visibility?: ViewVisibility;
};

export type DashboardFilter = ViewFilter;

export type DashboardLayout = {
  dashboardFilters: DashboardFilter[];
  viewMode?: boolean;
};

export const DEFAULT_VIEW_DEFINITION: ViewDefinition = {
  columns: [],
  filters: [],
  sort: [],
  groupBy: [],
  aggregations: [],
  limit: 50,
  visualization: { type: "table" },
  visibility: "scope",
};

export function parseViewDefinition(raw: Record<string, unknown> | undefined): ViewDefinition {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_VIEW_DEFINITION };
  }
  const vis = raw.visualization;
  const visualization: ViewVisualization =
    vis && typeof vis === "object" && vis !== null
      ? {
          type: normalizeVizType((vis as Record<string, unknown>).type),
          categoryField: stringOrUndefined((vis as Record<string, unknown>).categoryField),
          valueField: stringOrUndefined((vis as Record<string, unknown>).valueField),
          seriesField: stringOrUndefined((vis as Record<string, unknown>).seriesField),
        }
      : { type: "table" };
  return {
    columns: Array.isArray(raw.columns) ? (raw.columns as ViewColumn[]) : [],
    filters: Array.isArray(raw.filters) ? (raw.filters as ViewFilter[]) : [],
    sort: Array.isArray(raw.sort) ? (raw.sort as ViewSort[]) : [],
    groupBy: Array.isArray(raw.groupBy) ? (raw.groupBy as string[]) : [],
    aggregations: Array.isArray(raw.aggregations) ? (raw.aggregations as ViewAggregation[]) : [],
    limit: typeof raw.limit === "number" && raw.limit > 0 ? raw.limit : 50,
    visualization,
    visibility: normalizeVisibility(raw.visibility),
  };
}

function normalizeVizType(value: unknown): VisualizationType {
  if (
    value === "bar" ||
    value === "line" ||
    value === "pie" ||
    value === "kpi" ||
    value === "table"
  ) {
    return value;
  }
  return "table";
}

function normalizeVisibility(value: unknown): ViewVisibility {
  if (value === "organization" || value === "private") {
    return value;
  }
  return "scope";
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function clampSemanticLimit(raw: unknown): number {
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num)) return 50;
  return Math.min(500, Math.max(1, Math.trunc(num)));
}

function coerceSchemaParam(
  raw: unknown,
  propSchema: Record<string, unknown> | undefined,
): unknown {
  if (raw === undefined || raw === null) return undefined;
  const str = String(raw).trim();
  if (!str) return undefined;
  if (!propSchema) return raw;

  let baseType: unknown = propSchema.type;
  if (Array.isArray(baseType)) {
    baseType = baseType.find((t) => t !== "null");
  } else if (Array.isArray(propSchema.anyOf)) {
    const nonNull = propSchema.anyOf.find(
      (item): item is Record<string, unknown> =>
        Boolean(item && typeof item === "object" && (item as Record<string, unknown>).type !== "null"),
    );
    if (nonNull) {
      baseType = nonNull.type;
    }
  }

  if (baseType === "integer") {
    if (/^-?\d+$/.test(str)) {
      const parsed = Number.parseInt(str, 10);
      return Number.isInteger(parsed) ? parsed : undefined;
    }
    return undefined;
  }
  if (baseType === "number") {
    const parsed = Number(str);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (baseType === "boolean") {
    const lower = str.toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
    return undefined;
  }
  return str;
}

/**
 * Build parameters for `POST /api/portal/semantic/run` that satisfy
 * `portal.fn_semantic_validate_params`:
 * - Always sends the reserved `limit` integer in `1..500`.
 * - When `paramsSchema` is provided, forwards active `eq` filters whose field matches
 *   a declared property in `paramsSchema.properties` (coerced to the declared type).
 * - Never sends undeclared keys (`filter_template`, `order_by`, `f0`, ...) that would
 *   fail `additionalProperties: false` validation with `GS400`.
 */
export function buildSemanticRunParams(
  definition: ViewDefinition,
  paramsSchema?: Record<string, unknown> | null,
): Record<string, unknown> {
  const params: Record<string, unknown> = {
    limit: clampSemanticLimit(definition.limit),
  };

  const props =
    paramsSchema &&
    typeof paramsSchema === "object" &&
    paramsSchema.properties &&
    typeof paramsSchema.properties === "object" &&
    !Array.isArray(paramsSchema.properties)
      ? (paramsSchema.properties as Record<string, unknown>)
      : null;

  if (props) {
    for (const f of definition.filters) {
      if (f.operator !== "eq" || !filterValueActive(f)) continue;
      if (!Object.prototype.hasOwnProperty.call(props, f.field)) continue;
      const propSchema =
        props[f.field] && typeof props[f.field] === "object" && !Array.isArray(props[f.field])
          ? (props[f.field] as Record<string, unknown>)
          : undefined;
      const coerced = coerceSchemaParam(f.value, propSchema);
      if (coerced !== undefined) {
        params[f.field] = coerced;
      }
    }
  }

  return params;
}

function filterValueActive(filter: ViewFilter): boolean {
  if (filter.operator === "is_null") {
    return true;
  }
  const value = filter.value;
  if (value === undefined || value === null) {
    return false;
  }
  if (typeof value === "string" && value.length === 0) {
    return false;
  }
  return true;
}

function rowFieldValue(row: Record<string, unknown>, field: string): unknown {
  if (Object.hasOwn(row, field)) {
    return row[field];
  }
  const segments = field.split(".");
  let current: unknown = row;
  for (const segment of segments) {
    if (current == null || typeof current !== "object" || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function rowMatchesFilter(row: Record<string, unknown>, filter: ViewFilter): boolean {
  const fieldValue = rowFieldValue(row, filter.field);
  const expected = filter.value;
  switch (filter.operator) {
    case "is_null":
      return fieldValue === null || fieldValue === undefined;
    case "eq":
      return String(fieldValue ?? "") === String(expected ?? "");
    case "neq":
      return String(fieldValue ?? "") !== String(expected ?? "");
    case "contains":
      return String(fieldValue ?? "")
        .toLowerCase()
        .includes(String(expected ?? "").toLowerCase());
    case "starts_with":
      return String(fieldValue ?? "")
        .toLowerCase()
        .startsWith(String(expected ?? "").toLowerCase());
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const left = Number(fieldValue);
      const right = Number(expected);
      if (Number.isNaN(left) || Number.isNaN(right)) {
        return false;
      }
      if (filter.operator === "gt") return left > right;
      if (filter.operator === "gte") return left >= right;
      if (filter.operator === "lt") return left < right;
      return left <= right;
    }
    default: {
      const _exhaustive: never = filter.operator;
      return _exhaustive;
    }
  }
}

export function applyViewFilters(
  rows: Record<string, unknown>[],
  filters: ViewFilter[],
): Record<string, unknown>[] {
  const active = filters.filter(filterValueActive);
  if (active.length === 0) {
    return rows;
  }
  return rows.filter((row) => active.every((filter) => rowMatchesFilter(row, filter)));
}

export function applyViewSort(
  rows: Record<string, unknown>[],
  sort: ViewSort[],
): Record<string, unknown>[] {
  if (sort.length === 0) return rows;
  return [...rows].sort((a, b) => {
    for (const s of sort) {
      const va = rowFieldValue(a, s.field);
      const vb = rowFieldValue(b, s.field);
      if (va == null && vb == null) continue;
      if (va == null) return 1;
      if (vb == null) return -1;
      const dir = s.direction === "desc" ? -1 : 1;
      let cmp: number;
      if (typeof va === "number" && typeof vb === "number") {
        cmp = va - vb;
      } else {
        cmp = String(va).localeCompare(String(vb), undefined, {
          numeric: true,
          sensitivity: "base",
        });
      }
      if (cmp !== 0) return cmp * dir;
    }
    return 0;
  });
}

export function applyViewDefinitionToRows(
  rows: Record<string, unknown>[],
  definition: ViewDefinition,
): Record<string, unknown>[] {
  const filtered = applyViewFilters(rows, definition.filters);
  const sorted = applyViewSort(filtered, definition.sort);
  return sorted.slice(0, clampSemanticLimit(definition.limit));
}

export function previewColumns(
  definition: ViewDefinition,
  rowSample: Record<string, unknown> | undefined,
): { key: string; label: string }[] {
  if (definition.columns.length > 0) {
    return definition.columns.map((c) => ({ key: c.field, label: c.label || c.field }));
  }
  if (rowSample) {
    return Object.keys(rowSample).map((k) => ({ key: k, label: k.replace(/_/g, " ") }));
  }
  return [];
}

export function mergeVizOverride(
  base: ViewVisualization,
  override: Partial<ViewVisualization> | undefined,
): ViewVisualization {
  if (!override) return base;
  return {
    type: override.type ?? base.type,
    categoryField: override.categoryField ?? base.categoryField,
    valueField: override.valueField ?? base.valueField,
    seriesField: override.seriesField ?? base.seriesField,
  };
}
