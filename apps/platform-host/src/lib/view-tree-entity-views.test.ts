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
      entityCode: "omics.sample",
      catalog: [
        { requestCode: "omics.sample.list", namespace: "omics", entityCode: "sample" },
      ],
      views: [
        {
          viewId: 10,
          title: "Parent default",
          semanticRequestCode: null,
          metaClassName: "platform/Sample",
          paramsJson: { isDefaultView: true, outputAggregations: [{ key: "n", fn: "count" }] },
        },
        {
          viewId: 11,
          title: "Sample list",
          semanticRequestCode: "omics.sample.list",
          metaClassName: null,
          paramsJson: { outputAggregations: [] },
        },
      ],
      entityMetaClassName: "omics/Sample",
      metaClassLinks: [
        { className: "omics/Sample", parentClassName: "platform/Sample" },
        { className: "platform/Sample", parentClassName: null },
      ],
    });
    expect(result.defaultViewId).toBe(10);
    expect(result.rows.some((r) => r.viewId === null && r.isInheritedDefault)).toBe(true);
    expect(result.rows.some((r) => r.viewId === 11)).toBe(true);
  });
});