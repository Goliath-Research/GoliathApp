import type { TreeNodeTypeOption } from "@goliath/platform-ui";
import { NODE_TYPES } from "./workflow-graph-schemas.js";

/** Maps workflow/WfStep<node_type> Meta class names to engine node_type keys. */
export function wfMetaClassToNodeType(className: string): string | null {
  const prefix = "workflow/WfStep";
  if (!className.startsWith(prefix)) return null;
  const tail = className.slice(prefix.length);
  return NODE_TYPES.includes(tail as (typeof NODE_TYPES)[number]) ? tail : null;
}

export function wfNodeTypeToMetaClass(nodeType: string): string {
  return `workflow/WfStep${nodeType}`;
}

export type WfChildRuleRow = {
  typeKey: string;
  label: string;
  branchKind: string;
  minCard: number;
  maxCard: number | null;
};

function containerStepRules(branchKind: string): WfChildRuleRow[] {
  return NODE_TYPES.map((typeKey) => ({
    typeKey,
    label: typeKey,
    branchKind,
    minCard: 0,
    maxCard: null,
  }));
}

/** Read-only language rules when workflow/WfStep* MetaLinks are not seeded yet. */
export const WORKFLOW_CHILD_RULES_FALLBACK: Record<string, WfChildRuleRow[]> = {
  SEQUENCE: containerStepRules("SEQUENCE"),
  PARALLEL: containerStepRules("SEQUENCE"),
  IF: [
    { typeKey: "SEQUENCE", label: "Then branch", branchKind: "THEN", minCard: 1, maxCard: 1 },
    { typeKey: "SEQUENCE", label: "Else branch", branchKind: "ELSE", minCard: 0, maxCard: 1 },
  ],
  SWITCH: [
    { typeKey: "SEQUENCE", label: "Case branch", branchKind: "CASE", minCard: 0, maxCard: null },
    { typeKey: "SEQUENCE", label: "Default branch", branchKind: "DEFAULT", minCard: 0, maxCard: 1 },
  ],
  REPEAT: [{ typeKey: "SEQUENCE", label: "Body", branchKind: "BODY", minCard: 1, maxCard: 1 }],
  WHILE: [{ typeKey: "SEQUENCE", label: "Body", branchKind: "BODY", minCard: 1, maxCard: 1 }],
  FOREACH: [{ typeKey: "SEQUENCE", label: "Body", branchKind: "BODY", minCard: 1, maxCard: 1 }],
};

const LEAF_TYPES = new Set(["ACTION", "WAIT_EVENT", "SCHEDULE"]);

export function expandMetaChildTypes(rows: Array<{
  className: string;
  linkName: string;
  branchKind?: string | null;
  minCard?: number;
  maxCard?: number | null;
}>): TreeNodeTypeOption[] {
  const out: TreeNodeTypeOption[] = [];
  for (const row of rows) {
    const nodeType = wfMetaClassToNodeType(row.className);
    if (!nodeType) continue;
    out.push({
      typeKey: nodeType,
      label: nodeType,
      linkName: row.linkName,
      branchKind: row.branchKind ?? undefined,
      minCard: row.minCard,
      maxCard: row.maxCard ?? undefined,
    });
  }
  return out;
}

type EdgeRow = { parent_node_key?: unknown; branch_kind?: unknown };

export function countBranchChildren(
  edges: EdgeRow[],
  parentKey: string,
  branchKind: string,
): number {
  const bk = branchKind.toUpperCase();
  return edges.filter(
    (e) =>
      String(e.parent_node_key ?? "") === parentKey
      && String(e.branch_kind ?? "SEQUENCE").toUpperCase() === bk,
  ).length;
}

/** Hide branch slots that already meet MaxCard; keep MinCard slots visible until filled. */
export function filterChildTypesByCardinality(
  options: TreeNodeTypeOption[],
  edges: EdgeRow[],
  parentKey: string,
): TreeNodeTypeOption[] {
  return options.filter((opt) => {
    const branch = opt.branchKind ?? "SEQUENCE";
    const count = countBranchChildren(edges, parentKey, branch);
    const max = opt.maxCard;
    if (max != null && count >= max) return false;
    return true;
  });
}

export function fallbackChildTypes(parentNodeType: string): TreeNodeTypeOption[] {
  if (LEAF_TYPES.has(parentNodeType)) return [];
  const rows = WORKFLOW_CHILD_RULES_FALLBACK[parentNodeType];
  if (!rows) return [];
  return rows.map((r) => ({
    typeKey: r.typeKey,
    label: r.label,
    branchKind: r.branchKind,
    minCard: r.minCard,
    maxCard: r.maxCard,
  }));
}