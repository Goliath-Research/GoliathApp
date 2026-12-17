import { describe, expect, it } from "vitest";
import type { SemanticAttributeMeta } from "@goliath/platform-ui";
import {
  buildSemanticListSearchParams,
  getFilterableAttributes,
  parseSemanticListSearchParams,
} from "./semantic-list-query";

const ATTRS: SemanticAttributeMeta[] = [
  {
    id: 1,
    entityId: 10,
    code: "run_id",
    columnName: "run_id",
    jsonType: "integer",
    role: "key",
    filterableOps: ["eq"],
    sensitivity: "none",
  },
  {
    id: 2,
    entityId: 10,
    code: "parent_id",
    columnName: "parent_id",
    jsonType: "integer",
    role: "filter",
    filterableOps: ["eq"],
    sensitivity: "none",
  },
  {
    id: 3,
    entityId: 10,
    code: "meta_object_id",
    columnName: "meta_object_id",
    jsonType: "integer",
    role: "meta_key",
    filterableOps: ["eq"],
    sensitivity: "none",
  },
  {
    id: 4,
    entityId: 10,
    code: "secret_token",
    columnName: "secret_token",
    jsonType: "string",
    role: "filter",
    filterableOps: ["eq"],
    sensitivity: "restricted",
  },
  {
    id: 5,
    entityId: 10,
    code: "notes",
    columnName: "notes",
    jsonType: "string",
    role: "detail",
    filterableOps: [],
    sensitivity: "none",
  },
];

describe("semantic-list-query", () => {
  it("selects non-restricted, non-meta_key filterable attributes", () => {
    const filterable = getFilterableAttributes(ATTRS);
    expect(filterable.map((a) => a.code)).toEqual(["run_id", "parent_id"]);
  });

  it("parses canonical filter.<attr>, bare <attr>, search, sort, and page params", () => {
    const parsed = parseSemanticListSearchParams({
      search: "3324",
      "filter.parent_id": "79",
      status: "published",
      sortBy: "run_id",
      sortDir: "desc",
      page: "2",
    });
    expect(parsed).toEqual({
      search: "3324",
      sortBy: "run_id",
      sortDir: "desc",
      page: 2,
      pageSize: undefined,
      filters: {
        parent_id: "79",
        status: "published",
      },
    });
  });

  it("serializes active query state into canonical linkable URL params", () => {
    const qs = buildSemanticListSearchParams({
      search: "3324",
      filters: { parent_id: "79", empty: "   " },
      sortBy: "run_id",
      sortDir: "asc",
      page: 1,
    }).toString();
    expect(qs).toBe("search=3324&filter.parent_id=79&sortBy=run_id&sortDir=asc");
  });
});
