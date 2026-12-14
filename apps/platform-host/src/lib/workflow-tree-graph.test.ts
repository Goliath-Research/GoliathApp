import { describe, expect, it } from "vitest";
import { addWorkflowNode, specToWorkflowTreeNodes } from "./workflow-tree-graph";

describe("workflow-tree-graph", () => {
  it("round-trips a simple IF with THEN child", () => {
    let spec: Record<string, unknown> = {
      root_node_key: "root",
      nodes: [{ node_key: "root", node_type: "SEQUENCE" }],
      edges: [],
    };
    const ifNode = addWorkflowNode(spec, "root", "IF", "SEQUENCE");
    spec = ifNode.doc;
    spec = addWorkflowNode(spec, ifNode.key, "SEQUENCE", "THEN").doc;
    const tree = specToWorkflowTreeNodes(spec);
    expect(tree.find((n) => n.typeKey === "IF")?.parentKey).toBe("root");
    const thenChild = tree.find((n) => n.parentKey === ifNode.key);
    expect(thenChild?.typeKey).toBe("SEQUENCE");
  });
});