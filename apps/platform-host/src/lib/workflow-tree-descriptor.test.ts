import type { MetaCatalogResolver } from "@goliath/platform-ui";
import { describe, expect, it, vi } from "vitest";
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

  it("paramSchema for new IF step uses Meta class fields from catalogResolver", async () => {
    const loadMetaClass = vi.fn(async () => ({
      className: "workflow/WfStepIF",
      fields: [{ name: "condition_ref_node_key", dataType: "string", required: true } as never],
      flattenedSchema: {
        type: "object",
        properties: { condition_ref_node_key: { type: "string", title: "Condition" } },
        required: ["condition_ref_node_key"],
      },
      bundledSchema: {},
      lineage: [],
    }));
    const catalogResolver: MetaCatalogResolver = { loadMetaClass, loadDataType: vi.fn() };
    const descriptor = createWorkflowTreeDescriptor({
      getSpec: () => ({
        root_node_key: "root",
        nodes: [{ node_key: "root", node_type: "SEQUENCE" }],
        edges: [],
      }),
      setSpec: () => {},
      getTemplates: () => ({}),
      setTemplate: () => {},
      catalogResolver,
    });
    const schema = await descriptor.paramSchema(
      { key: "root", parentKey: null, label: "root", typeKey: "SEQUENCE" },
      "IF",
    );
    expect(loadMetaClass).toHaveBeenCalledWith("workflow/WfStepIF");
    expect(schema.typeKey).toBe("workflow/WfStepIF");
    const flat = schema.flattenedSchema as { properties?: Record<string, unknown> };
    expect(flat.properties?.condition_ref_node_key).toBeTruthy();
    expect(schema.fields.length).toBeGreaterThan(0);
    expect(schema.initialDocument).toEqual({});
  });

  it("paramSchema for new ACTION step includes action_name reference field", async () => {
    const loadMetaClass = vi.fn(async () => ({
      className: "workflow/WfStepACTION",
      fields: [],
      flattenedSchema: { type: "object", properties: {} },
      bundledSchema: {},
      lineage: [],
    }));
    const catalogResolver: MetaCatalogResolver = { loadMetaClass, loadDataType: vi.fn() };
    const descriptor = createWorkflowTreeDescriptor({
      getSpec: () => ({
        root_node_key: "root",
        nodes: [{ node_key: "root", node_type: "SEQUENCE" }, { node_key: "sequence_1", node_type: "SEQUENCE" }],
        edges: [{ parent_node_key: "root", child_node_key: "sequence_1", branch_kind: "SEQUENCE" }],
      }),
      setSpec: () => {},
      getTemplates: () => ({}),
      setTemplate: () => {},
      catalogResolver,
    });
    const schema = await descriptor.paramSchema(
      { key: "sequence_1", parentKey: "root", label: "Then", typeKey: "SEQUENCE" },
      "ACTION",
    );
    const flat = schema.flattenedSchema as { properties?: Record<string, unknown>; required?: string[] };
    expect(flat.properties?.action_name).toEqual(
      expect.objectContaining({ type: "string", "x-goliath-ref": "action" }),
    );
    expect(flat.required).toContain("action_name");
  });
});