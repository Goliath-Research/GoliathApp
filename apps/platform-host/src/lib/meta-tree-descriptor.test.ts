import { describe, expect, it, vi } from "vitest";
import { createMetaTreeDescriptor } from "./meta-tree-descriptor.js";

describe("createMetaTreeDescriptor", () => {
  it("maps tree rows and wires child-types URL", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("child-types")) {
        return {
          ok: true,
          json: async () => ({ types: [{ className: "portal/NavNode", linkName: "Parent" }] }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          rows: [
            { objId: 1, parentObjId: null, className: "portal/NavNode", displayLabel: "Root", childCount: 1 },
            { objId: 2, parentObjId: 1, className: "portal/NavNode", displayLabel: "Child", childCount: 0 },
          ],
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = {
      getMetaClass: vi.fn(),
      getMetaClassFields: vi.fn(),
      getMetaClassLineage: vi.fn(),
      getMetaObject: vi.fn(),
      createMetaObject: vi.fn(),
      updateMetaObject: vi.fn(),
    };
    const d = createMetaTreeDescriptor("portal/NavNode", client as never);
    const nodes = await d.load();
    expect(nodes).toHaveLength(2);
    expect(nodes[1].parentKey).toBe("1");
    const allowed = await d.allowedChildren(nodes[0]!);
    expect(allowed[0]?.typeKey).toBe("portal/NavNode");
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/portal/meta-tree/child-types?"),
      expect.any(Object),
    );
    vi.unstubAllGlobals();
  });

  it("falls back to anchor class at root when child-types is empty", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("child-types")) {
        return { ok: true, json: async () => ({ types: [] }) };
      }
      return { ok: true, json: async () => ({ rows: [] }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    const d = createMetaTreeDescriptor("portal/NavNode", {} as never);
    const allowed = await d.allowedChildren(null);
    expect(allowed).toEqual([{ typeKey: "portal/NavNode", label: "portal/NavNode" }]);
    vi.unstubAllGlobals();
  });

  it("builds diagram data from editor nodes", async () => {
    const d = createMetaTreeDescriptor("portal/NavNode", { } as never);
    const diagram = d.diagramData([
      { key: "2", parentKey: "1", label: "C", typeKey: "portal/NavNode" },
    ]);
    expect(diagram[0]).toMatchObject({ id: "2", parentId: "1" });
  });
});