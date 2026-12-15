import { describe, expect, it } from "vitest";
import {
  explainDashboardEmptyAllowedChildren,
  filterDashboardChildTypesByCardinality,
} from "./dashboard-tree-child-rules";

describe("explainDashboardEmptyAllowedChildren", () => {
  it("describes a full dashboard row", () => {
    const reason = explainDashboardEmptyAllowedChildren({
      parentKind: "row",
      parentKey: "row1",
      nodes: [
        { parentKey: "row1", kind: "chart_widget" },
        { parentKey: "row1", kind: "view_widget" },
      ],
      candidateTypes: [{ typeKey: "chart_widget", label: "Chart" }],
      rowWidthUsed: 12,
    });
    expect(reason).toBe("Row is full (12/12 columns)");
  });

  it("describes max-cardinality limits", () => {
    const reason = explainDashboardEmptyAllowedChildren({
      parentKind: "root",
      parentKey: "root",
      nodes: [{ parentKey: "root", kind: "filters" }],
      candidateTypes: [{ typeKey: "filters", label: "Filters", maxCard: 1 }],
    });
    expect(reason).toBe("Maximum children reached (1)");
  });
});

describe("filterDashboardChildTypesByCardinality", () => {
  it("still filters when maxCard is positive", () => {
    const filtered = filterDashboardChildTypesByCardinality(
      [{ typeKey: "filters", label: "Filters", maxCard: 1 }],
      [{ parentKey: "root", kind: "filters" }],
      "root",
    );
    expect(filtered).toHaveLength(0);
  });
});