import type { ViewOutputAggregation } from "./operator-view-tree";

export type EntityViewCatalogEntry = {
  requestCode: string;
  namespace: string;
  entityCode: string;
};

export type EntityOperatorViewRow = {
  viewId: number;
  title: string;
  semanticRequestCode: string | null;
  metaClassName: string | null;
  paramsJson: Record<string, unknown>;
};

export type EntityViewPickerRow = {
  viewId: number | null;
  title: string;
  metaClassName: string | null;
  semanticRequestCode: string | null;
  isDefaultView: boolean;
  isInheritedDefault: boolean;
  outputAggregations: ViewOutputAggregation[];
  displayMode: "aggregate" | "detail";
};

export type MetaClassLink = { className: string; parentClassName: string | null };

function entityRequestCodes(entityCode: string, catalog: EntityViewCatalogEntry[]): Set<string> {
  const [namespace, code] = entityCode.split(".", 2);
  const codes = new Set<string>();
  for (const row of catalog) {
    if (row.namespace === namespace && row.entityCode === code) {
      codes.add(row.requestCode);
    }
  }
  return codes;
}

function viewMatchesEntity(
  view: EntityOperatorViewRow,
  entityCode: string,
  catalog: EntityViewCatalogEntry[],
  entityMetaClassName: string | null,
  metaClassLineage: string[],
): boolean {
  const codes = entityRequestCodes(entityCode, catalog);
  if (view.semanticRequestCode && codes.has(view.semanticRequestCode)) return true;
  if (view.metaClassName && metaClassLineage.includes(view.metaClassName)) return true;
  if (entityMetaClassName && view.metaClassName === entityMetaClassName) return true;
  return false;
}

function classLineage(metaClassName: string, links: MetaClassLink[]): string[] {
  const chain: string[] = [];
  let current: string | null = metaClassName;
  const guard = new Set<string>();
  while (current && !guard.has(current)) {
    guard.add(current);
    chain.push(current);
    const row = links.find((l) => l.className === current);
    current = row?.parentClassName ?? null;
  }
  return chain;
}

function parseDisplayMode(params: Record<string, unknown>): "aggregate" | "detail" {
  return params.displayMode === "detail" ? "detail" : "aggregate";
}

function parseAggs(params: Record<string, unknown>): ViewOutputAggregation[] {
  const raw = params.outputAggregations;
  if (!Array.isArray(raw)) return [];
  return raw as ViewOutputAggregation[];
}

export function listEntityOperatorViews(args: {
  entityCode: string;
  catalog: EntityViewCatalogEntry[];
  views: EntityOperatorViewRow[];
  entityMetaClassName: string | null;
  metaClassLinks: MetaClassLink[];
}): {
  rows: EntityViewPickerRow[];
  defaultViewId: number | null;
  defaultViewSourceClass: string | null;
} {
  const lineage = args.entityMetaClassName
    ? classLineage(args.entityMetaClassName, args.metaClassLinks)
    : [];

  const matched = args.views.filter((v) =>
    viewMatchesEntity(v, args.entityCode, args.catalog, args.entityMetaClassName, lineage),
  );

  let defaultViewId: number | null = null;
  let defaultViewSourceClass: string | null = null;
  for (const className of lineage) {
    const hit = matched.find(
      (v) => v.metaClassName === className && (v.paramsJson.isDefaultView === true),
    );
    if (hit) {
      defaultViewId = hit.viewId;
      defaultViewSourceClass = className;
      break;
    }
  }

  const rows: EntityViewPickerRow[] = [];
  if (defaultViewId != null) {
    const dv = matched.find((v) => v.viewId === defaultViewId);
    rows.push({
      viewId: null,
      title: `Class default (${defaultViewSourceClass ?? "inherited"})`,
      metaClassName: defaultViewSourceClass,
      semanticRequestCode: dv?.semanticRequestCode ?? null,
      isDefaultView: true,
      isInheritedDefault: defaultViewSourceClass !== args.entityMetaClassName,
      outputAggregations: dv ? parseAggs(dv.paramsJson) : [],
      displayMode: dv ? parseDisplayMode(dv.paramsJson) : "aggregate",
    });
  }

  for (const v of matched) {
    rows.push({
      viewId: v.viewId,
      title: v.title,
      metaClassName: v.metaClassName,
      semanticRequestCode: v.semanticRequestCode,
      isDefaultView: v.paramsJson.isDefaultView === true,
      isInheritedDefault: false,
      outputAggregations: parseAggs(v.paramsJson),
      displayMode: parseDisplayMode(v.paramsJson),
    });
  }

  return { rows, defaultViewId, defaultViewSourceClass };
}

export function isOneToManyCardinality(cardinality: string): boolean {
  return cardinality === "one_to_many" || cardinality === "many_to_many";
}