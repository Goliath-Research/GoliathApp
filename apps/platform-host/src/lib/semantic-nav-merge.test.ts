import { describe, expect, it } from "vitest";
import { NavAccessLevel, type OperatorNavNode } from "@goliath/client";
import type { SemanticNavBindingMeta } from "@goliath/platform-ui";
import { mergeSemanticNavNodes } from "./semantic-nav-merge";

describe("mergeSemanticNavNodes", () => {
  it("does not fabricate /app/entities when there are zero non-platform bindings", () => {
    const base: OperatorNavNode[] = [
      {
        nodeId: 1,
        parentId: null,
        caption: "Platform",
        seq: 10,
        presentationKind: "config",
        nodePath: "/app",
        accessLevel: NavAccessLevel.Read,
        canRead: true,
        canWrite: false,
      },
    ];
    const result = mergeSemanticNavNodes(base, []);
    expect(result).toEqual(base);
    expect(result.some((n) => n.nodePath === "/app/entities")).toBe(false);
  });

  it("adds /app/entities and non-platform bindings when present", () => {
    const base: OperatorNavNode[] = [];
    const bindings: SemanticNavBindingMeta[] = [
      {
        id: 7,
        entityId: 42,
        requestId: 10,
        namespace: "your_app",
        entityCode: "item",
        entityDisplayName: "Item",
        caption: "Items",
        requestCode: "your_app.item.list",
        permissionCode: "your_app.item.read",
      },
    ];
    const result = mergeSemanticNavNodes(base, bindings);
    expect(result.map((n) => n.nodePath)).toEqual([
      "/app/entities",
      "/app/entities/your_app/item",
    ]);
    expect(result[0]?.canRead).toBe(false);
    expect(result[1]?.accessLevel).toBe(NavAccessLevel.Read);
    expect(result[1]?.canRead).toBe(true);
  });
});
