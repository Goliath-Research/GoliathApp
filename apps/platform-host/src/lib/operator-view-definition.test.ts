import { describe, expect, it } from "vitest";
import {
  applyViewDefinitionToRows,
  applyViewSort,
  buildSemanticRunParams,
  parseViewDefinition,
  previewColumns,
} from "./operator-view-definition";

describe("operator-view-definition", () => {
  it("parses empty params as defaults", () => {
    const def = parseViewDefinition(undefined);
    expect(def.limit).toBe(50);
    expect(def.visualization.type).toBe("table");
  });

  it("builds schema-compliant semantic run params without undeclared filter_template or order_by keys", () => {
    const params = buildSemanticRunParams(
      {
        columns: [],
        filters: [
          { field: "name", operator: "contains", value: "acme" },
          { field: "organization_id", operator: "eq", value: "7" },
        ],
        sort: [{ field: "name", direction: "asc" }],
        groupBy: [],
        aggregations: [],
        limit: 999,
        visualization: { type: "table" },
      },
      {
        type: "object",
        additionalProperties: false,
        properties: {
          limit: { anyOf: [{ type: "integer" }, { type: "null" }] },
          organization_id: { anyOf: [{ type: "integer" }, { type: "null" }] },
        },
      },
    );
    expect(params).toEqual({
      limit: 500,
      organization_id: 7,
    });
    expect(params).not.toHaveProperty("filter_template");
    expect(params).not.toHaveProperty("order_by");
    expect(params).not.toHaveProperty("f0");
  });

  it("sends only reserved limit when no paramsSchema is provided", () => {
    const params = buildSemanticRunParams({
      columns: [],
      filters: [{ field: "name", operator: "contains", value: "acme" }],
      sort: [{ field: "name", direction: "desc" }],
      groupBy: [],
      aggregations: [],
      limit: 25,
      visualization: { type: "table" },
    });
    expect(params).toEqual({ limit: 25 });
  });

  it("applies client-side filters, sort, and limit via applyViewDefinitionToRows", () => {
    const rows = [
      { id: 1, name: "Beta Corp", active: true },
      { id: 2, name: "Acme Labs", active: true },
      { id: 3, name: "Acme Bio", active: false },
    ];
    const result = applyViewDefinitionToRows(rows, {
      columns: [],
      filters: [{ field: "name", operator: "contains", value: "acme" }],
      sort: [{ field: "name", direction: "asc" }],
      groupBy: [],
      aggregations: [],
      limit: 10,
      visualization: { type: "table" },
    });
    expect(result.map((r) => r.name)).toEqual(["Acme Bio", "Acme Labs"]);

    const sortedDesc = applyViewSort(rows, [{ field: "id", direction: "desc" }]);
    expect(sortedDesc.map((r) => r.id)).toEqual([3, 2, 1]);
  });

  it("previewColumns prefers configured columns", () => {
    const cols = previewColumns(
      {
        columns: [{ field: "a", label: "A" }],
        filters: [],
        sort: [],
        groupBy: [],
        aggregations: [],
        limit: 10,
        visualization: { type: "table" },
      },
      { b: 1 },
    );
    expect(cols).toEqual([{ key: "a", label: "A" }]);
  });
});
