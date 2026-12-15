import { describe, expect, it, vi } from "vitest";
import { createDashboardTreeDescriptor } from "./dashboard-tree-descriptor";
import {
  fallbackDashboardChildTypes,
  filterDashboardChildTypesByCardinality,
  resolveDashboardParentKind,
} from "./dashboard-tree-child-rules";
import { newDashboardTreeLayout } from "./operator-dashboard-tree";
import { addDashboardTreeNode } from "./operator-dashboard-tree-graph";
import { rowWidgetWidthSum } from "./operator-dashboard-tree";

describe("dashboard-tree-descriptor", () => {
  it("ignores maxCard 0 when filtering child types", () => {
    const opts = [{ typeKey: "row", label: "Row", minCard: 0, maxCard: 0 }];
    const filtered = filterDashboardChildTypesByCardinality(
      opts,
      [{ parentKey: "root", kind: "row" }],
      "root",
    );
    expect(filtered).toHaveLength(1);
  });

  it("resolves Meta class names to child-rule keys", () => {
    expect(resolveDashboardParentKind("dashboard/Root", "root")).toBe("root");
    expect(resolveDashboardParentKind("dashboard/Row", "row_1")).toBe("row");
  });

  it("uses fallback child rules for root", () => {
    const root = fallbackDashboardChildTypes("root");
    expect(root.some((c) => c.typeKey === "row")).toBe(true);
    expect(root.find((c) => c.typeKey === "filters")?.maxCard).toBe(1);
  });

  it("loads root from in-memory layout", async () => {
    let layout = newDashboardTreeLayout({ label: "Ops" });
    const descriptor = createDashboardTreeDescriptor({
      getLayout: () => layout,
      setLayout: (next) => {
        layout = next;
      },
      viewOptions: [{ viewId: 1, title: "View A" }],
      fetchViewOutputFields: vi.fn(async () => []),
    });
    const nodes = await descriptor.load();
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.typeKey).toBe("root");
  });

  it("allows adding a row under root when Meta child-types are empty", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ types: [] }) })),
    );
    let layout = newDashboardTreeLayout({ label: "Ops" });
    const descriptor = createDashboardTreeDescriptor({
      getLayout: () => layout,
      setLayout: (next) => {
        layout = next;
      },
      viewOptions: [],
      fetchViewOutputFields: vi.fn(async () => []),
    });
    const nodes = await descriptor.load();
    const parent = {
      ...nodes[0]!,
      typeKey: "dashboard/Root",
    };
    const children = await descriptor.allowedChildren(parent);
    const types = Array.isArray(children) ? children : children.types;
    expect(types.some((c) => c.typeKey === "row")).toBe(true);
    vi.unstubAllGlobals();
  });

  it("explains when a row has no remaining column width", async () => {
    let layout = newDashboardTreeLayout({});
    layout = addDashboardTreeNode(layout, "root", "row", { height: 2 });
    const row = layout.tree.nodes.find((n) => n.kind === "row")!;
    layout = addDashboardTreeNode(layout, row.key, "view_widget", { viewId: 1, width: 6 });
    layout = addDashboardTreeNode(layout, row.key, "chart_widget", { viewId: 2, width: 6 });
    const descriptor = createDashboardTreeDescriptor({
      getLayout: () => layout,
      setLayout: (next) => {
        layout = next;
      },
      viewOptions: [
        { viewId: 1, title: "A" },
        { viewId: 2, title: "B" },
      ],
      fetchViewOutputFields: vi.fn(async () => []),
    });
    const rowNode = (await descriptor.load()).find((n) => n.typeKey === "row")!;
    const allowed = await descriptor.allowedChildren(rowNode);
    expect(allowed).toEqual({
      types: [],
      emptyReason: "Row is full (12/12 columns)",
    });
  });

  it("rejects row widgets exceeding width 12", async () => {
    let layout = newDashboardTreeLayout({});
    layout = addDashboardTreeNode(layout, "root", "row", { height: 2 });
    const row = layout.tree.nodes.find((n) => n.kind === "row")!;
    layout = addDashboardTreeNode(layout, row.key, "view_widget", { viewId: 1, width: 8 });
    const descriptor = createDashboardTreeDescriptor({
      getLayout: () => layout,
      setLayout: (next) => {
        layout = next;
      },
      viewOptions: [{ viewId: 1, title: "A" }],
      fetchViewOutputFields: vi.fn(async () => []),
    });
    const loaded = await descriptor.load();
    const rowNode = loaded.find((n) => n.typeKey === "row")!;
    await expect(
      descriptor.add(rowNode, { typeKey: "chart_widget", label: "Chart" }, null, {
        viewId: 2,
        width: 6,
      }),
    ).rejects.toThrow(/12 columns/);
    expect(rowWidgetWidthSum(layout.tree.nodes, row.key)).toBeLessThanOrEqual(12);
  });
});