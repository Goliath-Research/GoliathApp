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
  });
});