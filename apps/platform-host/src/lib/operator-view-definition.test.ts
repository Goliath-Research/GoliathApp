import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  applyViewDefinitionToRows,
  applyViewSort,
  buildSemanticRunParams,
  parseViewDefinition,
  previewColumns,
} from "./operator-view-definition";
import { ViewVisualizationPreview } from "../components/ViewVisualizationPreview";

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

  it("validates seeded platform view definitions against catalog.json and renders supported visualizations", () => {
    const catalogPath = path.resolve(process.cwd(), "../../schemas/semantic/catalog.json");
    const catalog = JSON.parse(readFileSync(catalogPath, "utf8")) as {
      requests: Record<string, { params_schema: Record<string, unknown> }>;
    };

    const seededViews = [
      {
        title: "Organizations",
        requestCode: "core.list_organizations",
        definition: parseViewDefinition({
          columns: [
            { field: "organization_id", label: "ID", format: "number" },
            { field: "name", label: "Organization", format: "text" },
            { field: "active", label: "Active", format: "text" },
          ],
          filters: [],
          sort: [{ field: "name", direction: "asc" }],
          limit: 100,
          visualization: { type: "table" },
          visibility: "scope",
        }),
        expectedParams: { limit: 100 },
      },
      {
        title: "Active Organizations",
        requestCode: "core.list_organizations",
        definition: parseViewDefinition({
          columns: [
            { field: "name", label: "Organization", format: "text" },
            { field: "organization_id", label: "ID", format: "number" },
          ],
          filters: [{ field: "active", operator: "eq", value: true }],
          sort: [{ field: "name", direction: "asc" }],
          limit: 100,
          visualization: { type: "table" },
          visibility: "organization",
        }),
        expectedParams: { limit: 100 },
      },
      {
        title: "Inventory Items",
        requestCode: "inv.item.list",
        definition: parseViewDefinition({
          columns: [
            { field: "item_number", label: "Item #", format: "text" },
            { field: "qty_on_hand", label: "On hand", format: "number" },
          ],
          filters: [
            { field: "organization_id", operator: "eq", value: 1 },
            { field: "active", operator: "eq", value: true },
          ],
          sort: [{ field: "item_number", direction: "asc" }],
          limit: 100,
          visualization: { type: "table" },
          visibility: "scope",
        }),
        expectedParams: { limit: 100, organization_id: 1, active: true },
      },
      {
        title: "Inventory On-Hand by Item",
        requestCode: "inv.item.list",
        definition: parseViewDefinition({
          columns: [
            { field: "item_number", label: "Item #", format: "text" },
            { field: "qty_on_hand", label: "On hand", format: "number" },
          ],
          filters: [
            { field: "organization_id", operator: "eq", value: 1 },
            { field: "active", operator: "eq", value: true },
          ],
          sort: [{ field: "qty_on_hand", direction: "desc" }],
          limit: 24,
          visualization: { type: "bar", categoryField: "item_number", valueField: "qty_on_hand" },
          visibility: "scope",
        }),
        expectedParams: { limit: 24, organization_id: 1, active: true },
      },
      {
        title: "Purchase Orders",
        requestCode: "inv.purchase_order.list",
        definition: parseViewDefinition({
          columns: [
            { field: "po_number", label: "PO #", format: "text" },
            { field: "status", label: "Status", format: "text" },
          ],
          filters: [{ field: "organization_id", operator: "eq", value: 1 }],
          sort: [{ field: "ordered_at_utc", direction: "desc" }],
          limit: 100,
          visualization: { type: "table" },
          visibility: "scope",
        }),
        expectedParams: { limit: 100, organization_id: 1 },
      },
      {
        title: "Supplier Catalog Items",
        requestCode: "inv.supplier_item.list",
        definition: parseViewDefinition({
          columns: [
            { field: "item_number", label: "Item #", format: "text" },
            { field: "supplier_code", label: "Supplier", format: "text" },
          ],
          filters: [{ field: "organization_id", operator: "eq", value: 1 }],
          sort: [{ field: "item_number", direction: "asc" }],
          limit: 100,
          visualization: { type: "table" },
          visibility: "scope",
        }),
        expectedParams: { limit: 100, organization_id: 1 },
      },
    ];

    for (const view of seededViews) {
      const schema = catalog.requests[view.requestCode]?.params_schema;
      expect(schema, `missing schema for ${view.requestCode}`).toBeDefined();
      const params = buildSemanticRunParams(view.definition, schema);
      expect(params).toEqual(view.expectedParams);
      const required = (schema?.required as string[] | undefined) ?? [];
      for (const reqKey of required) {
        expect(params).toHaveProperty(reqKey);
      }
    }

    const tableHtml = renderToStaticMarkup(
      createElement(ViewVisualizationPreview, {
        definition: seededViews[0]!.definition,
        rows: [{ organization_id: 1, name: "Default Org", active: true }],
        caption: "Organizations",
      }),
    );
    expect(tableHtml).toContain("Default Org");

    const barHtml = renderToStaticMarkup(
      createElement(ViewVisualizationPreview, {
        definition: seededViews[3]!.definition,
        rows: [{ item_number: "SKU-1", qty_on_hand: 15 }],
        caption: "Inventory On-Hand by Item",
      }),
    );
    expect(barHtml).toContain("g-view-chart__bars");
    expect(barHtml).toContain("SKU-1");
  });
});
