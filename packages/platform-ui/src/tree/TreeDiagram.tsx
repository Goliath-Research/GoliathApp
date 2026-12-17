"use client";

import "@xyflow/react/dist/style.css";

import { Background, Controls, MiniMap, ReactFlow, type Edge, type Node } from "@xyflow/react";
import { useMemo } from "react";
import { layoutTreeDiagram, TREE_NODE_HEIGHT, TREE_NODE_WIDTH } from "./tree-graph-layout.js";
import type { TreeDiagramNode } from "./types.js";

export type TreeDiagramProps = {
  nodes: TreeDiagramNode[];
  selectedKey?: string | null;
  onSelectNode?: (key: string) => void;
  testId?: string;
};

export function TreeDiagram({ nodes, selectedKey, onSelectNode, testId }: TreeDiagramProps) {
  const graph = useMemo(() => layoutTreeDiagram(nodes), [nodes]);
  const flowNodes: Node[] = useMemo(
    () =>
      graph.nodes.map((n) => ({
        id: n.id,
        position: { x: n.x, y: n.y },
        selected: n.id === selectedKey,
        data: {
          label: (
            <div className="g-graph-node__label" data-testid={testId ? `${testId}-node-${n.id}` : undefined}>
              <strong>{n.label}</strong>
              <span className="g-graph-node__type">{n.typeKey}</span>
              {n.detail ? <span className="g-graph-node__detail">{n.detail}</span> : null}
            </div>
          ),
        },
        className: ["g-graph-node", "g-graph-node--tree", `g-graph-node--${n.typeKey.replace(/[/]/g, "-")}`]
          .filter(Boolean)
          .join(" "),
        style: { width: TREE_NODE_WIDTH, minHeight: TREE_NODE_HEIGHT },
        draggable: false,
        connectable: false,
        selectable: true,
      })),
    [graph, selectedKey, testId],
  );
  const edges: Edge[] = useMemo(
    () =>
      graph.edges.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        selectable: false,
        focusable: false,
      })),
    [graph],
  );

  return (
    <section
      className="g-tree-diagram g-graph-canvas"
      data-testid={testId}
      aria-label="Tree diagram"
    >
      <ReactFlow
        nodes={flowNodes}
        edges={edges}
        fitView
        nodesConnectable={false}
        nodesDraggable={false}
        elementsSelectable
        onNodeClick={(_, node) => onSelectNode?.(node.id)}
        proOptions={{ hideAttribution: true }}
      >
        <Background />
        <MiniMap pannable zoomable />
        <Controls showInteractive={false} />
      </ReactFlow>
    </section>
  );
}