import type { TreeDiagramNode, TreeEditorNode } from "@goliath/platform-ui";
import { nextNodeKey, removeNodes } from "./workflow-graph-edit.js";
import { BRANCH_KINDS } from "./workflow-graph-schemas.js";

type Doc = Record<string, unknown>;
type Row = Record<string, unknown>;
type Edge = { parent_node_key: string; child_node_key: string; child_order: number; branch_kind?: string };

function list(doc: Doc, key: string): Row[] {
  const value = doc[key];
  return Array.isArray(value) ? (value.filter((v) => v && typeof v === "object") as Row[]) : [];
}

function edges(doc: Doc): Edge[] {
  return list(doc, "edges").map((e) => ({
    parent_node_key: String(e.parent_node_key ?? ""),
    child_node_key: String(e.child_node_key ?? ""),
    child_order: Number(e.child_order ?? 0),
    branch_kind: e.branch_kind == null ? undefined : String(e.branch_kind),
  }));
}

const BRANCH_SORT = new Map(BRANCH_KINDS.map((k, i) => [k, i]));

export function specToWorkflowTreeNodes(spec: Doc): TreeEditorNode[] {
  const nodeRows = list(spec, "nodes");
  const edgeRows = edges(spec);
  const byKey = new Map(nodeRows.map((n) => [String(n.node_key), n]));
  const rootKey = String(spec.root_node_key ?? nodeRows[0]?.node_key ?? "");
  const parentOf = new Map<string, { parent: string; branch: string; order: number }>();
  for (const e of edgeRows) {
    if (!byKey.has(e.child_node_key)) continue;
    parentOf.set(e.child_node_key, {
      parent: e.parent_node_key,
      branch: (e.branch_kind ?? "SEQUENCE").toUpperCase(),
      order: e.child_order,
    });
  }

  const out: TreeEditorNode[] = [];
  for (const n of nodeRows) {
    const key = String(n.node_key ?? "");
    if (!key) continue;
    const link = parentOf.get(key);
    const parentKey = key === rootKey ? null : (link?.parent ?? null);
    const nodeType = String(n.node_type ?? "SEQUENCE");
    const detailParts: string[] = [nodeType];
    if (link?.branch && link.branch !== "SEQUENCE") detailParts.push(link.branch);
    if (nodeType === "ACTION" && n.action_name) detailParts.push(String(n.action_name));
    out.push({
      key,
      parentKey: key === rootKey ? null : parentKey,
      label: key,
      typeKey: nodeType,
      detail: detailParts.join(" · "),
    });
  }

  out.sort((a, b) => {
    if (a.parentKey !== b.parentKey) return String(a.parentKey).localeCompare(String(b.parentKey));
    const ea = parentOf.get(a.key);
    const eb = parentOf.get(b.key);
    const ba = BRANCH_SORT.get((ea?.branch ?? "SEQUENCE") as (typeof BRANCH_KINDS)[number]) ?? 99;
    const bb = BRANCH_SORT.get((eb?.branch ?? "SEQUENCE") as (typeof BRANCH_KINDS)[number]) ?? 99;
    if (ba !== bb) return ba - bb;
    return (ea?.order ?? 0) - (eb?.order ?? 0);
  });
  return out;
}

export function connectWithBranch(
  doc: Doc,
  parentKey: string,
  childKey: string,
  branchKind: string,
): Doc {
  if (!parentKey || !childKey || parentKey === childKey) return doc;
  const edgeRows = edges(doc);
  if (edgeRows.some((e) => e.parent_node_key === parentKey && e.child_node_key === childKey)) return doc;
  const bk = branchKind.toUpperCase();
  const order = edgeRows.filter(
    (e) => e.parent_node_key === parentKey && (e.branch_kind ?? "SEQUENCE").toUpperCase() === bk,
  ).length;
  return {
    ...doc,
    edges: [
      ...list(doc, "edges"),
      {
        parent_node_key: parentKey,
        child_node_key: childKey,
        child_order: order,
        branch_kind: bk,
      },
    ],
  };
}

export function reparentNode(doc: Doc, childKey: string, newParentKey: string | null, branchKind = "SEQUENCE"): Doc {
  const edgeRows = edges(doc).filter((e) => e.child_node_key !== childKey);
  let next: Doc = { ...doc, edges: edgeRows };
  if (newParentKey) next = connectWithBranch(next, newParentKey, childKey, branchKind);
  return next;
}

export function reorderSibling(doc: Doc, childKey: string, newIndex: number): Doc {
  const edgeRows = edges(doc);
  const link = edgeRows.find((e) => e.child_node_key === childKey);
  if (!link) return doc;
  const siblings = edgeRows
    .filter(
      (e) =>
        e.parent_node_key === link.parent_node_key
        && (e.branch_kind ?? "SEQUENCE").toUpperCase() === (link.branch_kind ?? "SEQUENCE").toUpperCase(),
    )
    .sort((a, b) => a.child_order - b.child_order);
  const cur = siblings.findIndex((e) => e.child_node_key === childKey);
  if (cur < 0 || newIndex < 0 || newIndex >= siblings.length) return doc;
  const reordered = [...siblings];
  const [item] = reordered.splice(cur, 1);
  reordered.splice(newIndex, 0, item!);
  const orderMap = new Map(reordered.map((e, i) => [e.child_node_key, i]));
  const nextEdges = edgeRows.map((e) => {
    const o = orderMap.get(e.child_node_key);
    return o === undefined ? e : { ...e, child_order: o };
  });
  return { ...doc, edges: nextEdges };
}

export function addWorkflowNode(
  doc: Doc,
  parentKey: string | null,
  nodeType: string,
  branchKind: string,
  fields?: Record<string, unknown>,
): { doc: Doc; key: string } {
  const key = nextNodeKey(doc, nodeType);
  const newNode: Row = { node_key: key, node_type: nodeType, ...fields };
  let next: Doc = { ...doc, nodes: [...list(doc, "nodes"), newNode] };
  if (!next.root_node_key) next = { ...next, root_node_key: key };
  if (parentKey) next = connectWithBranch(next, parentKey, key, branchKind);
  return { doc: next, key };
}

export function deleteWorkflowNode(doc: Doc, key: string): Doc {
  return removeNodes(doc, [key]);
}

export function updateWorkflowNode(doc: Doc, key: string, patch: Record<string, unknown>): Doc {
  const nodes = list(doc, "nodes").map((n) => (String(n.node_key) === key ? { ...n, ...patch } : n));
  return { ...doc, nodes };
}

export function toDiagramNodes(nodes: TreeEditorNode[]): TreeDiagramNode[] {
  return nodes.map((n) => ({
    id: n.key,
    parentId: n.parentKey,
    label: n.label,
    detail: n.detail,
    typeKey: n.typeKey,
  }));
}