import { describe, expect, it } from "vitest";
import { createWorkflowTreeDescriptor } from "./workflow-tree-descriptor";

describe("createWorkflowTreeDescriptor", () => {
  it("load reflects spec mutations via setSpec", async () => {
    let spec: Record<string, unknown> = {
      root_node_key: "root",
      nodes: [{ node_key: "root", node_type: "SEQUENCE" }],
      edges: [],
    };
    const descriptor = createWorkflowTreeDescriptor({
      getSpec: () => spec,
      setSpec: (next) => {
        spec = next;
      },
      getTemplates: () => ({}),
      setTemplate: () => {},
    });
    const before = await descriptor.load();
    expect(before).toHaveLength(1);
    await descriptor.add(
      { key: "root", parentKey: null, label: "root", typeKey: "SEQUENCE" },
      { typeKey: "IF", label: "IF", branchKind: "SEQUENCE" },
      null,
      { node_type: "IF" },
    );
    const after = await descriptor.load();
    expect(after.some((n) => n.typeKey === "IF")).toBe(true);
    expect(after.some((n) => n.typeKey === "SEQUENCE" && n.parentKey !== "root")).toBe(true);
  });
});