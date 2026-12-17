import { describe, expect, it } from "vitest";
import { layoutTreeDiagram } from "./tree-graph-layout.js";

describe("layoutTreeDiagram", () => {
  it("lays out parent and child with an edge", () => {
    const graph = layoutTreeDiagram([
      { id: "a", parentId: null, label: "A", typeKey: "t" },
      { id: "b", parentId: "a", label: "B", typeKey: "t" },
    ]);
    expect(graph.nodes).toHaveLength(2);
    expect(graph.edges).toEqual([{ id: "a->b", source: "a", target: "b" }]);
    const child = graph.nodes.find((n) => n.id === "b")!;
    const parent = graph.nodes.find((n) => n.id === "a")!;
    expect(child.y).toBeGreaterThan(parent.y);
  });
});