import type { TreeDiagramNode, TreeEditorNode } from "@goliath/platform-ui";
import type { ViewTreeDocument, ViewTreeNode, ViewTreeNodeKind } from "./operator-view-tree";

export function viewTreeToEditorNodes(doc: ViewTreeDocument): TreeEditorNode[] {
  const hidden = new Set(doc.inheritanceOverrides?.hiddenKeys ?? []);
  return doc.tree.nodes
    .filter((n) => !hidden.has(n.key) && !n.params?.hidden)
    .map((n) => ({
      key: n.key,
      parentKey: n.parentKey,
      label: nodeLabel(n),
      typeKey: n.kind,
      detail: nodeDetail(n),
    }))
    .sort(compareSiblingOrder(doc));
}

function compareSiblingOrder(doc: ViewTreeDocument) {
  const nodes = doc.tree.nodes;
  const orderOf = (key: string) => nodes.find((n) => n.key === key)?.params?.order ?? 0;
  return (a: TreeEditorNode, b: TreeEditorNode) => {
    if (a.parentKey !== b.parentKey) {
      return String(a.parentKey).localeCompare(String(b.parentKey));
    }
    return orderOf(a.key) - orderOf(b.key);
  };
}

function nodeLabel(n: ViewTreeNode): string {
  if (n.params?.label) return n.params.label;
  if (n.kind === "field" && n.attributeCode) return n.attributeCode;
  if (n.relationCode) return n.relationCode;
  return n.key;
}

function nodeDetail(n: ViewTreeNode): string | undefined {
  switch (n.kind) {
    case "anchor":
      return "Anchor";
    case "field":
      return "Field";
    case "relation_n1":
      return n.targetEntityCode ? `N:1 → ${n.targetEntityCode}` : "N:1";
    case "relation_1n":
      return n.referencedViewId != null ? `1:N → view #${n.referencedViewId}` : "1:N (default view)";
    default: {
      const _x: never = n.kind;
      return _x;
    }
  }
}

export function viewTreeDiagramData(nodes: TreeEditorNode[]): TreeDiagramNode[] {
  return nodes.map((n) => ({
    id: n.key,
    parentId: n.parentKey,
    label: n.label,
    subtitle: n.detail,
    typeKey: n.typeKey,
  }));
}

let seq = 0;
export function nextViewTreeNodeKey(prefix: string): string {
  seq += 1;
  return `${prefix}_${Date.now().toString(36)}_${seq}`;
}

export function findViewTreeNode(doc: ViewTreeDocument, key: string): ViewTreeNode | undefined {
  return doc.tree.nodes.find((n) => n.key === key);
}

export function addViewTreeNode(
  doc: ViewTreeDocument,
  parentKey: string | null,
  kind: ViewTreeNodeKind,
  partial: Partial<ViewTreeNode>,
): ViewTreeDocument {
  const key = partial.key ?? nextViewTreeNodeKey(kind);
  const siblings = doc.tree.nodes.filter((n) => n.parentKey === parentKey);
  const order = siblings.length;
  const node: ViewTreeNode = {
    key,
    parentKey,
    kind,
    params: { order, ...partial.params },
    attributeCode: partial.attributeCode,
    relationCode: partial.relationCode,
    targetEntityCode: partial.targetEntityCode,
    cardinality: partial.cardinality,
    referencedViewId: partial.referencedViewId,
  };
  return {
    ...doc,
    tree: {
      ...doc.tree,
      nodes: [...doc.tree.nodes, node],
    },
  };
}

export function updateViewTreeNode(
  doc: ViewTreeDocument,
  key: string,
  patch: Partial<ViewTreeNode>,
): ViewTreeDocument {
  return {
    ...doc,
    tree: {
      ...doc.tree,
      nodes: doc.tree.nodes.map((n) => (n.key === key ? { ...n, ...patch, params: { ...n.params, ...patch.params } } : n)),
    },
  };
}

export function deleteViewTreeNode(doc: ViewTreeDocument, key: string): ViewTreeDocument {
  const toDrop = new Set<string>();
  function collect(k: string) {
    toDrop.add(k);
    for (const c of doc.tree.nodes.filter((n) => n.parentKey === k)) {
      collect(c.key);
    }
  }
  collect(key);
  return {
    ...doc,
    tree: {
      ...doc.tree,
      nodes: doc.tree.nodes.filter((n) => !toDrop.has(n.key)),
    },
  };
}

export function moveViewTreeNode(
  doc: ViewTreeDocument,
  key: string,
  newParentKey: string | null,
  position: number | null,
): ViewTreeDocument {
  let next = updateViewTreeNode(doc, key, { parentKey: newParentKey });
  if (position != null) {
    const siblings = next.tree.nodes
      .filter((n) => n.parentKey === newParentKey && n.key !== key)
      .sort((a, b) => (a.params?.order ?? 0) - (b.params?.order ?? 0));
    siblings.splice(Math.max(0, Math.min(position, siblings.length)), 0, findViewTreeNode(next, key)!);
    const orderMap = new Map(siblings.map((n, i) => [n.key, i]));
    next = {
      ...next,
      tree: {
        ...next.tree,
        nodes: next.tree.nodes.map((n) =>
          orderMap.has(n.key) ? { ...n, params: { ...n.params, order: orderMap.get(n.key) } } : n,
        ),
      },
    };
  }
  return next;
}

export function reorderViewTreeSibling(
  doc: ViewTreeDocument,
  key: string,
  delta: -1 | 1,
): ViewTreeDocument {
  const node = findViewTreeNode(doc, key);
  if (!node) return doc;
  const siblings = doc.tree.nodes
    .filter((n) => n.parentKey === node.parentKey)
    .sort((a, b) => (a.params?.order ?? 0) - (b.params?.order ?? 0));
  const idx = siblings.findIndex((s) => s.key === key);
  const swap = idx + delta;
  if (idx < 0 || swap < 0 || swap >= siblings.length) return doc;
  const a = siblings[idx];
  const b = siblings[swap];
  return {
    ...doc,
    tree: {
      ...doc.tree,
      nodes: doc.tree.nodes.map((n) => {
        if (n.key === a.key) return { ...n, params: { ...n.params, order: b.params?.order } };
        if (n.key === b.key) return { ...n, params: { ...n.params, order: a.params?.order } };
        return n;
      }),
    },
  };
}