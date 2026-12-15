import { describe, expect, it, vi } from "vitest";
import {
  collectReferencedViewIds,
  legacyLayoutToTree,
  newDashboardTreeLayout,
  parseDashboardTreeLayout,
  treeToWidgetSyncRows,
  layoutJsonFromTree,
  DASHBOARD_LAYOUT_VERSION_TREE,
} from "./operator-dashboard-tree";
import { isViewTreeDocument } from "./operator-view-tree";
import { fetchViewRowsForWidget } from "./dashboard-widget-run";

const LEGACY_WIDGETS = [
  {
    viewId: 10,
    gridX: 0,
    gridY: 0,
    gridW: 6,
    gridH: 2,
    widgetTitle: "Chart",
    vizOverrideJson: { type: "bar" },
    paramsJson: { visualization: { type: "bar" }, columns: [{ field: "a", label: "A" }] },
  },
  {
    viewId: 11,
    gridX: 6,
    gridY: 0,
    gridW: 6,
    gridH: 2,
    widgetTitle: "Table",
    vizOverrideJson: {},
    paramsJson: { visualization: { type: "table" } },
  },
];

describe("operator-dashboard-tree", () => {
  it("legacyLayoutToTree groups by grid_y", () => {
    const tree = legacyLayoutToTree(LEGACY_WIDGETS, { dashboardFilters: [] }, {
      title: "Dash",
      description: "",
      visibility: "scope",
    });
    const rows = tree.tree.nodes.filter((n) => n.kind === "row");
    expect(rows).toHaveLength(1);
    const widgets = tree.tree.nodes.filter((n) => n.kind.endsWith("_widget"));
    expect(widgets).toHaveLength(2);
    expect(widgets.some((w) => w.kind === "chart_widget")).toBe(true);
    expect(widgets.some((w) => w.kind === "view_widget")).toBe(true);
  });

  it("round-trips v2 layoutJson", () => {
    let layout = newDashboardTreeLayout({ label: "X" });
    layout = {
      ...layout,
      tree: {
        nodes: [
          ...layout.tree.nodes,
          {
            key: "row1",
            parentKey: "root",
            kind: "row",
            order: 0,
            params: { height: 2 },
          },
          {
            key: "w1",
            parentKey: "row1",
            kind: "view_widget",
            order: 0,
            params: { viewId: 10, width: 6, title: "T" },
          },
          {
            key: "w2",
            parentKey: "row1",
            kind: "view_widget",
            order: 1,
            params: { viewId: 11, width: 6, title: "T2" },
          },
        ],
      },
    };
    const json = layoutJsonFromTree(layout);
    const parsed = parseDashboardTreeLayout(json);
    expect(parsed?.layoutVersion).toBe(DASHBOARD_LAYOUT_VERSION_TREE);
    const sync = treeToWidgetSyncRows(layout);
    expect(sync.map((s) => s.viewId).sort()).toEqual([10, 11]);
    expect(collectReferencedViewIds(layout).sort()).toEqual([10, 11]);
  });

  it("marks missing view when id not in widget list", () => {
    const layout = newDashboardTreeLayout({});
    layout.tree.nodes.push(
      { key: "row1", parentKey: "root", kind: "row", order: 0, params: {} },
      {
        key: "w1",
        parentKey: "row1",
        kind: "view_widget",
        order: 0,
        params: { viewId: 404, width: 6 },
      },
    );
    expect(collectReferencedViewIds(layout)).toEqual([404]);
  });

  it("deduplicates widget sync rows by viewId", () => {
    const layout = newDashboardTreeLayout({});
    const rowKey = "row1";
    layout.tree.nodes.push(
      { key: rowKey, parentKey: "root", kind: "row", order: 0, params: {} },
      {
        key: "a",
        parentKey: rowKey,
        kind: "kpi_widget",
        order: 0,
        params: { viewId: 5, width: 4 },
      },
      {
        key: "b",
        parentKey: rowKey,
        kind: "chart_widget",
        order: 1,
        params: { viewId: 5, width: 4, chartType: "bar" },
      },
    );
    const rows = treeToWidgetSyncRows(layout);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.viewId).toBe(5);
  });
});

describe("dashboard-widget-run routing", () => {
  it("uses run-tree for definitionVersion 2 views", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ rows: [{ x: 1 }] }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const params = {
      definitionVersion: 2,
      tree: { anchorEntityCode: "a.b", nodes: [{ key: "a", parentKey: null, kind: "anchor" }] },
    };
    expect(isViewTreeDocument(params)).toBe(true);
    const rows = await fetchViewRowsForWidget(
      99,
      { semanticRequestCode: "x", metaClassName: null, paramsJson: params },
      [],
    );
    expect(rows).toEqual([{ x: 1 }]);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/portal/views/run-tree",
      expect.objectContaining({ method: "POST" }),
    );
    vi.unstubAllGlobals();
  });
});