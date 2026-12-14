import {
  isRestrictedSensitivity,
  type SemanticAttributeMeta,
} from "@goliath/platform-ui";

export const FILTER_PARAM_PREFIX = "filter.";

const RESERVED_LIST_PARAMS = new Set([
  "search",
  "sortBy",
  "sortDir",
  "page",
  "pageSize",
]);

export type SemanticListQueryInput = {
  search?: string;
  sortBy?: string;
  sortDir?: "asc" | "desc";
  page?: number;
  pageSize?: number;
  filters?: Record<string, string>;
};

/**
 * Return visible, non-restricted attributes that support filtering on an entity list.
 * Includes attributes with `role === "filter"` or non-empty `filterableOps`, excluding `meta_key`.
 */
export function getFilterableAttributes(
  attributes: readonly SemanticAttributeMeta[],
): SemanticAttributeMeta[] {
  return attributes.filter(
    (attr) =>
      !isRestrictedSensitivity(attr.sensitivity) &&
      attr.role !== "meta_key" &&
      (attr.role === "filter" || attr.filterableOps.length > 0),
  );
}

function firstParamValue(raw: string | string[] | undefined): string | undefined {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw) && raw.length > 0) return raw[0];
  return undefined;
}

/**
 * Parse URL query parameters (from `URLSearchParams` or Next.js `searchParams`)
 * into a structured semantic list query.
 *
 * Canonical filter parameters use `filter.<attrCode>=<value>`. Bare `<attrCode>=<value>`
 * parameters are also accepted when `<attrCode>` is not a reserved list parameter.
 */
export function parseSemanticListSearchParams(
  source: URLSearchParams | Record<string, string | string[] | undefined> | undefined,
): SemanticListQueryInput {
  if (!source) return {};

  const entries: Array<[string, string]> = [];
  if (source instanceof URLSearchParams) {
    source.forEach((value, key) => {
      entries.push([key, value]);
    });
  } else {
    for (const [key, raw] of Object.entries(source)) {
      const value = firstParamValue(raw);
      if (value !== undefined) {
        entries.push([key, value]);
      }
    }
  }

  let search: string | undefined;
  let sortBy: string | undefined;
  let sortDir: "asc" | "desc" | undefined;
  let page: number | undefined;
  let pageSize: number | undefined;
  const filters: Record<string, string> = {};

  for (const [key, rawValue] of entries) {
    const value = rawValue.trim();
    if (!value) continue;

    if (key === "search") {
      search = value;
    } else if (key === "sortBy") {
      sortBy = value;
    } else if (key === "sortDir") {
      if (value === "asc" || value === "desc") {
        sortDir = value;
      }
    } else if (key === "page") {
      const parsed = Number.parseInt(value, 10);
      if (Number.isInteger(parsed) && parsed >= 1) {
        page = parsed;
      }
    } else if (key === "pageSize") {
      const parsed = Number.parseInt(value, 10);
      if (Number.isInteger(parsed) && parsed >= 1) {
        pageSize = parsed;
      }
    } else if (key.startsWith(FILTER_PARAM_PREFIX)) {
      const attrCode = key.slice(FILTER_PARAM_PREFIX.length).trim();
      if (attrCode) {
        filters[attrCode] = value;
      }
    } else if (!RESERVED_LIST_PARAMS.has(key)) {
      // Allow bare attribute filter params (e.g. ?study_id=79) when not already set via filter.<attr>
      if (!(key in filters)) {
        filters[key] = value;
      }
    }
  }

  return {
    search,
    sortBy,
    sortDir,
    page,
    pageSize,
    filters: Object.keys(filters).length > 0 ? filters : undefined,
  };
}

/**
 * Serialize active semantic list query state into canonical URL search params
 * so filtered/searched entity lists can be bookmarked and shared.
 */
export function buildSemanticListSearchParams(input: {
  search?: string;
  sortBy?: string | null;
  sortDir?: "asc" | "desc";
  page?: number;
  pageSize?: number;
  filters?: Record<string, string>;
  includePageSize?: boolean;
}): URLSearchParams {
  const params = new URLSearchParams();
  const trimmedSearch = (input.search ?? "").trim();
  if (trimmedSearch) {
    params.set("search", trimmedSearch);
  }
  if (input.filters) {
    for (const [code, raw] of Object.entries(input.filters).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const trimmed = raw.trim();
      if (trimmed) {
        params.set(`${FILTER_PARAM_PREFIX}${code}`, trimmed);
      }
    }
  }
  if (input.sortBy) {
    params.set("sortBy", input.sortBy);
    params.set("sortDir", input.sortDir === "desc" ? "desc" : "asc");
  }
  if (input.page && input.page > 1) {
    params.set("page", String(input.page));
  }
  if (input.includePageSize && input.pageSize) {
    params.set("pageSize", String(input.pageSize));
  }
  return params;
}
