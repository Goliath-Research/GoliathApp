import { describe, expect, it, vi } from "vitest";
import { createViewTreeDescriptor } from "./view-tree-descriptor";
import { newViewTreeDocument } from "./operator-view-tree";

describe("view-tree-descriptor", () => {
  it("loads anchor root from in-memory document", async () => {
    let doc = newViewTreeDocument("inv.item");
    const descriptor = createViewTreeDescriptor({
      getDocument: () => doc,
      setDocument: (next) => {
        doc = next;
      },
      fetchRelations: vi.fn(async () => []),
      fetchFields: vi.fn(async () => [{ field: "item_number", label: "Item number" }]),
      fetchViewsForEntity: vi.fn(async () => []),
    });
    const nodes = await descriptor.load();
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.typeKey).toBe("anchor");
    const children = await descriptor.allowedChildren(nodes[0]!);
    expect(children.some((c) => c.typeKey.startsWith("field:"))).toBe(true);
    expect(children.some((c) => c.linkName === "__params__" || c.typeKey === "edit_params")).toBe(false);
  });

  it("surfaces relation types when fetchRelations returns both cardinalities", async () => {
    let doc = newViewTreeDocument("inv.item");
    const descriptor = createViewTreeDescriptor({
      getDocument: () => doc,
      setDocument: (next) => {
        doc = next;
      },
      fetchRelations: vi.fn(async () => [
        {
          code: "organization",
          displayName: "Organization",
          cardinality: "many_to_one",
          targetEntityCode: "inv.organization",
        },
        {
          code: "stock_lots",
          displayName: "Stock lots",
          cardinality: "one_to_many",
          targetEntityCode: "inv.stock_lot",
        },
      ]),
      fetchFields: vi.fn(async () => []),
      fetchViewsForEntity: vi.fn(async () => []),
    });
    const nodes = await descriptor.load();
    const children = await descriptor.allowedChildren(nodes[0]!);
    expect(children.some((c) => c.typeKey.startsWith("relation_n1:"))).toBe(true);
    expect(children.some((c) => c.typeKey.startsWith("relation_1n:"))).toBe(true);
  });

  it("includes many_to_many relations in the 1:N menu", async () => {
    let doc = newViewTreeDocument("omics.study");
    const descriptor = createViewTreeDescriptor({
      getDocument: () => doc,
      setDocument: (next) => {
        doc = next;
      },
      fetchRelations: vi.fn(async () => [
        {
          code: "samples",
          displayName: "Samples",
          cardinality: "many_to_many",
          targetEntityCode: "omics.sample",
        },
      ]),
      fetchFields: vi.fn(async () => []),
      fetchViewsForEntity: vi.fn(async () => []),
    });
    const nodes = await descriptor.load();
    const children = await descriptor.allowedChildren(nodes[0]!);
    expect(children.some((c) => c.typeKey === "relation_1n:samples")).toBe(true);
  });
});