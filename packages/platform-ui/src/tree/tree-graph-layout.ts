import { Graph, layout } from "@dagrejs/dagre";

export const TREE_NODE_WIDTH = 200;
export const TREE_NODE_HEIGHT = 56;

export type TreeCanvasNode = {
  id: string;
  label: string;
  typeKey: string;
  detail?: string;
  x: number;
  y: number;
};

export type TreeCanvasEdge = {
  id: string;
  source: string;
  target: string;
};

export type TreeCanvasGraph = { nodes: TreeCanvasNode[]; edges: TreeCanvasEdge[] };

/** Lay out a forest top-to-bottom for React Flow (read-only tree diagram). */
export function layoutTreeDiagram(rows: Array<{ id: string; parentId: string | null; label: string; detail?: string; typeKey: string }>): TreeCanvasGraph {
  const ids = new Set(rows.map((r) => r.id));
  const edges: TreeCanvasEdge[] = [];
  for (const r of rows) {
    if (r.parentId != null && ids.has(r.parentId)) {
      edges.push({ id: `${r.parentId}->${r.id}`, source: r.parentId, target: r.id });
    }
  }

  const g = new Graph();
  g.setGraph({ rankdir: "TB", nodesep: 28, ranksep: 56, marginx: 16, marginy: 16 });
  g.setDefaultEdgeLabel(() => ({}));

  for (const r of rows) {
    g.setNode(r.id, { width: TREE_NODE_WIDTH, height: TREE_NODE_HEIGHT });
  }
  for (const e of edges) {
    g.setEdge(e.source, e.target);
  }
  layout(g);

  const nodes: TreeCanvasNode[] = rows.map((r) => {
    const n = g.node(r.id);
    return {
      id: r.id,
      label: r.label,
      typeKey: r.typeKey,
      detail: r.detail,
      x: (n?.x ?? 0) - TREE_NODE_WIDTH / 2,
      y: (n?.y ?? 0) - TREE_NODE_HEIGHT / 2,
    };
  });

  return { nodes, edges };
}