import type { TreeNodeTypeOption } from "@goliath/platform-ui";

export const DASHBOARD_META_PREFIX = "dashboard/";

export const DASHBOARD_NODE_KINDS = [
  "root",
  "filters",
  "filter",
  "section",
  "tabs",
  "tab",
  "row",
  "view_widget",
  "chart_widget",
  "kpi_widget",
  "text_widget",
] as const;

export type DashboardNodeKind = (typeof DASHBOARD_NODE_KINDS)[number];

const KIND_TO_META: Record<DashboardNodeKind, string> = {
  root: "dashboard/Root",
  filters: "dashboard/Filters",
  filter: "dashboard/Filter",
  section: "dashboard/Section",
  tabs: "dashboard/Tabs",
  tab: "dashboard/Tab",
  row: "dashboard/Row",
  view_widget: "dashboard/ViewWidget",
  chart_widget: "dashboard/ChartWidget",
  kpi_widget: "dashboard/KpiWidget",
  text_widget: "dashboard/TextWidget",
};

const META_TO_KIND: Record<string, DashboardNodeKind> = Object.fromEntries(
  Object.entries(KIND_TO_META).map(([k, v]) => [v, k as DashboardNodeKind]),
) as Record<string, DashboardNodeKind>;

export function dashboardKindToMetaClass(kind: string): string {
  const k = kind as DashboardNodeKind;
  return KIND_TO_META[k] ?? `${DASHBOARD_META_PREFIX}${kind}`;
}

export function dashboardMetaClassToKind(className: string): DashboardNodeKind | null {
  if (className === "dashboard/Node") return null;
  return META_TO_KIND[className] ?? null;
}

export type DashboardChildRuleRow = {
  typeKey: DashboardNodeKind;
  label: string;
  minCard: number;
  maxCard: number | null;
};

/** Read-only rules when dashboard/* MetaLinks are not seeded yet. */
export const DASHBOARD_CHILD_RULES_FALLBACK: Record<string, DashboardChildRuleRow[]> = {
  root: [
    { typeKey: "filters", label: "Filters", minCard: 0, maxCard: 1 },
    { typeKey: "section", label: "Section", minCard: 0, maxCard: null },
    { typeKey: "tabs", label: "Tabs", minCard: 0, maxCard: null },
    { typeKey: "row", label: "Row", minCard: 0, maxCard: null },
  ],
  filters: [{ typeKey: "filter", label: "Filter", minCard: 0, maxCard: null }],
  tabs: [{ typeKey: "tab", label: "Tab", minCard: 0, maxCard: null }],
  tab: [
    { typeKey: "section", label: "Section", minCard: 0, maxCard: null },
    { typeKey: "row", label: "Row", minCard: 0, maxCard: null },
  ],
  section: [{ typeKey: "row", label: "Row", minCard: 0, maxCard: null }],
  row: [
    { typeKey: "view_widget", label: "View (grid/table)", minCard: 0, maxCard: null },
    { typeKey: "chart_widget", label: "Chart", minCard: 0, maxCard: null },
    { typeKey: "kpi_widget", label: "KPI", minCard: 0, maxCard: null },
    { typeKey: "text_widget", label: "Text", minCard: 0, maxCard: null },
  ],
};

export function expandDashboardMetaChildTypes(
  rows: Array<{
    className: string;
    linkName: string;
    minCard?: number;
    maxCard?: number | null;
  }>,
): TreeNodeTypeOption[] {
  const out: TreeNodeTypeOption[] = [];
  for (const row of rows) {
    const kind = dashboardMetaClassToKind(row.className);
    if (!kind) continue;
    out.push({
      typeKey: kind,
      label: row.linkName || kind,
      linkName: row.linkName,
      minCard: row.minCard,
      maxCard: row.maxCard ?? undefined,
    });
  }
  return out;
}

export function countDashboardChildren(
  nodes: Array<{ parentKey: string | null; kind: string }>,
  parentKey: string,
  kind?: string,
): number {
  return nodes.filter((n) => {
    if (n.parentKey !== parentKey) return false;
    if (kind && n.kind !== kind) return false;
    return true;
  }).length;
}

export function filterDashboardChildTypesByCardinality(
  options: TreeNodeTypeOption[],
  nodes: Array<{ parentKey: string | null; kind: string }>,
  parentKey: string,
): TreeNodeTypeOption[] {
  return options.filter((opt) => {
    const count = countDashboardChildren(nodes, parentKey, opt.typeKey);
    const max = opt.maxCard;
    if (max != null && max > 0 && count >= max) return false;
    return true;
  });
}

/** Resolve editor node typeKey (short kind or dashboard/* Meta class) for child-rule lookup. */
export function resolveDashboardParentKind(parentTypeKey: string, parentKey?: string): string {
  const fromMeta = dashboardMetaClassToKind(parentTypeKey);
  if (fromMeta) return fromMeta;
  if (parentTypeKey in DASHBOARD_CHILD_RULES_FALLBACK) return parentTypeKey;
  if (parentKey === "root") return "root";
  return parentTypeKey;
}

export function fallbackDashboardChildTypes(parentKind: string): TreeNodeTypeOption[] {
  const rows = DASHBOARD_CHILD_RULES_FALLBACK[parentKind];
  if (!rows) return [];
  return rows.map((r) => ({
    typeKey: r.typeKey,
    label: r.label,
    minCard: r.minCard,
    maxCard: r.maxCard,
  }));
}

/** Explain why no child types remain after rule evaluation (for disabled Add child). */
export function explainDashboardEmptyAllowedChildren(args: {
  parentKind: string;
  parentKey: string;
  nodes: Array<{ parentKey: string | null; kind: string }>;
  candidateTypes: TreeNodeTypeOption[];
  rowWidthUsed?: number;
  rowWidthMax?: number;
}): string {
  const { parentKind, parentKey, nodes, candidateTypes } = args;
  const rowMax = args.rowWidthMax ?? 12;

  if (parentKind === "row") {
    const used = args.rowWidthUsed;
    if (used != null && used >= rowMax) {
      return `Row is full (${used}/${rowMax} columns)`;
    }
  }

  const stillAllowed = candidateTypes.filter((opt) => {
    const max = opt.maxCard;
    if (max == null || max <= 0) return true;
    return countDashboardChildren(nodes, parentKey, opt.typeKey) < max;
  });
  if (candidateTypes.length > 0 && stillAllowed.length === 0) {
    const capped = candidateTypes.filter((o) => o.maxCard != null && o.maxCard > 0);
    if (capped.length === 1) {
      return `Maximum children reached (${capped[0]!.maxCard})`;
    }
    return "Maximum children reached for allowed child types";
  }

  return "No child types available";
}