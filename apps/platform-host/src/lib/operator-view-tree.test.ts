import { describe, expect, it } from "vitest";
import {
  VIEW_DEFINITION_VERSION_TREE,
  detectViewReferenceCycles,
  flatDefinitionToTreeDocument,
  mergeInheritedViewTree,
  newViewTreeDocument,
  parseViewTreeDocument,
  maxViewTreeStructuralDepth,
  treeDocumentToFlatDefinition,
} from "./operator-view-tree";
import { parseViewDefinition } from "./operator-view-definition";

describe("operator-view-tree", () => {
  it("parses legacy flat params without tree version", () => {
    expect(parseViewTreeDocument({ columns: [], limit: 10 })).toBeNull();
    const flat = parseViewDefinition({
      columns: [{ field: "name", label: "Name" }],
      filters: [],
      sort: [],
      groupBy: [],
      aggregations: [],
      limit: 25,
      visualization: { type: "table" },
    });
    expect(flat.limit).toBe(25);
  });

  it("round-trips tree document through flat projection", () => {
    const doc = newViewTreeDocument("inv.item");
    const withField = {
      ...doc,
      tree: {
        ...doc.tree,
        nodes: [
          ...doc.tree.nodes,
          {
            key: "f1",
            parentKey: "root",
            kind: "field" as const,
            attributeCode: "item_number",
            params: { label: "Item #", order: 1 },
          },
        ],
      },
    };
    const flat = treeDocumentToFlatDefinition(withField);
    expect(flat.columns.some((c) => c.field === "item_number")).toBe(true);
    const reopened = flatDefinitionToTreeDocument(flat, "inv.item");
    expect(reopened.tree.nodes.length).toBeGreaterThan(1);
  });

  it("detects view reference cycles", () => {
    const err = detectViewReferenceCycles([
      { fromViewId: 1, toViewId: 2 },
      { fromViewId: 2, toViewId: 3 },
      { fromViewId: 3, toViewId: 1 },
    ]);
    expect(err?.code).toBe("cycle");
  });

  it("merges subclass overrides onto parent default view tree", () => {
    const parent = newViewTreeDocument("inv.item");
    const child: typeof parent = {
      ...newViewTreeDocument("inv.item"),
      isDefaultView: true,
      inheritanceOverrides: { hiddenKeys: ["f_old"] },
      tree: {
        anchorEntityCode: "inv.item",
        nodes: [
          ...newViewTreeDocument("inv.item").tree.nodes,
          {
            key: "f_new",
            parentKey: "root",
            kind: "field",
            attributeCode: "qty_on_hand",
            params: { label: "On hand" },
          },
        ],
      },
    };
    const merged = mergeInheritedViewTree(child, parent);
    expect(merged.tree.nodes.some((n) => n.key === "f_new")).toBe(true);
  });

  it("save document carries version marker", () => {
    const saved = {
      definitionVersion: VIEW_DEFINITION_VERSION_TREE,
      tree: newViewTreeDocument("core.organization").tree,
      limit: 50,
      visualization: { type: "table" },
    };
    const parsed = parseViewTreeDocument(saved);
    expect(parsed?.definitionVersion).toBe(2);
    expect(maxViewTreeStructuralDepth(parsed!.tree.nodes)).toBeLessThanOrEqual(8);
  });
});