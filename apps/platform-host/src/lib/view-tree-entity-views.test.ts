import { describe, expect, it } from "vitest";
import { isOneToManyCardinality, listEntityOperatorViews } from "./view-tree-entity-views";

describe("view-tree-entity-views", () => {
  it("treats many_to_many as one-to-many for view tree menus", () => {
    expect(isOneToManyCardinality("one_to_many")).toBe(true);
    expect(isOneToManyCardinality("many_to_many")).toBe(true);
    expect(isOneToManyCardinality("many_to_one")).toBe(false);
  });

  it("lists saved views for an entity and exposes inherited class default", () => {
    const result = listEntityOperatorViews({
      entityCode: "inv.stock_lot",
      catalog: [
        { requestCode: "inv.stock_lot.list", namespace: "inv", entityCode: "stock_lot" },
      ],
      views: [
        {
          viewId: 10,
          title: "Parent default",
          semanticRequestCode: null,
          metaClassName: "platform/StockLot",
          paramsJson: { isDefaultView: true, outputAggregations: [{ key: "n", fn: "count" }] },
        },
        {
          viewId: 11,
          title: "Lot list",
          semanticRequestCode: "inv.stock_lot.list",
          metaClassName: null,
          paramsJson: { outputAggregations: [] },
        },
      ],
      entityMetaClassName: "inv/StockLot",
      metaClassLinks: [
        { className: "inv/StockLot", parentClassName: "platform/StockLot" },
        { className: "platform/StockLot", parentClassName: null },
      ],
    });
    expect(result.defaultViewId).toBe(10);
    expect(result.rows.some((r) => r.viewId === null && r.isInheritedDefault)).toBe(true);
    expect(result.rows.some((r) => r.viewId === 11)).toBe(true);
  });
});