import { describe, expect, it } from "vitest";
import {
  AccessEffect,
  MetaDeletePolicy,
  MetaObjectStatus,
  NavAccessLevel,
  buildOperatorNavTree,
  parseAccessEffect,
  parseMetaDeletePolicy,
  parseMetaObjectStatus,
  parseNavAccessLevel,
} from "./nav.js";
import type { OperatorNavNode } from "./nav.js";

describe("buildOperatorNavTree", () => {
  it("nests children and assigns official node paths as hrefs", () => {
    const nodes: OperatorNavNode[] = [
      {
        nodeId: 1,
        parentId: null,
        caption: "Platform",
        seq: 10,
        presentationKind: "config",
        nodePath: "/app",
        accessLevel: NavAccessLevel.Write,
        canRead: true,
        canWrite: true,
      },
      {
        nodeId: 2,
        parentId: 1,
        caption: "Meta model",
        seq: 20,
        presentationKind: "meta_tree",
        nodePath: "/app/meta",
        accessLevel: NavAccessLevel.Read,
        canRead: true,
        canWrite: false,
      },
      {
        nodeId: 3,
        parentId: 2,
        caption: "Classes",
        seq: 10,
        presentationKind: "meta_class",
        nodePath: "/app/meta/classes",
      },
    ];
    const tree = buildOperatorNavTree(nodes);
    expect(tree).toHaveLength(1);
    expect(tree[0]?.href).toBe("/app");
    expect(tree[0]?.children[0]?.href).toBe("/app/meta");
    expect(tree[0]?.children[0]?.accessLevel).toBe(NavAccessLevel.Read);
    expect(tree[0]?.children[0]?.children[0]?.href).toBe("/app/meta/classes");
  });

  it("validates typed enum parsers and rejects unknown values", () => {
    expect(parseNavAccessLevel("read")).toBe(NavAccessLevel.Read);
    expect(parseAccessEffect("deny")).toBe(AccessEffect.Deny);
    expect(parseMetaDeletePolicy("soft_delete")).toBe(MetaDeletePolicy.SoftDelete);
    expect(parseMetaObjectStatus("deleted")).toBe(MetaObjectStatus.Deleted);
    expect(() => parseMetaDeletePolicy("bogus")).toThrow(/meta_delete_policy/);
    expect(() => parseNavAccessLevel("admin")).toThrow(/nav_access_level/);
  });
});
