"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useMemo, useState } from "react";
import {
  formatRecordCell,
  humanizeCode,
  RecordDialog,
  resolveRecordMetaObjectId,
  resolveRecordPrimaryKey,
  SemanticAttributeForm,
  SemanticMethodActionBar,
  SemanticMethodInvocationModal,
  type SemanticAttributeMeta,
  type SemanticEntityMeta,
  type SemanticMethodInvokeResult,
  type SemanticMethodMeta,
  type SemanticRelationMeta,
} from "@goliath/platform-ui";
import {
  buildSemanticListSearchParams,
  getFilterableAttributes,
} from "@/lib/semantic-list-query";

export type SemanticEntityListWorkspaceProps = {
  mode: "admin" | "entities";
  entity: SemanticEntityMeta;
  attributes: SemanticAttributeMeta[];
  restrictedCount: number;
  relations: SemanticRelationMeta[];
  methods: SemanticMethodMeta[];
  initialRows: Record<string, unknown>[];
  initialTotalCount: number;
  initialPage: number;
  initialPageSize: number;
  initialSource: "exograph" | "postgres";
  initialListNotice?: string | null;
  initialSearch?: string;
  initialSortBy?: string | null;
  initialSortDir?: "asc" | "desc";
  initialFilters?: Record<string, string>;
};

export function SemanticEntityListWorkspace({
  mode,
  entity,
  attributes,
  restrictedCount,
  relations,
  methods,
  initialRows,
  initialTotalCount,
  initialPage,
  initialPageSize,
  initialSource,
  initialListNotice = null,
  initialSearch = "",
  initialSortBy = null,
  initialSortDir = "asc",
  initialFilters = {},
}: SemanticEntityListWorkspaceProps) {
  const router = useRouter();
  const basePath = mode === "admin" ? "/app/admin" : "/app/entities";
  const listBaseHref = `${basePath}/${encodeURIComponent(entity.namespace)}/${encodeURIComponent(entity.code)}`;
  const entityApiPath = `/api/portal/semantic/entities/${encodeURIComponent(entity.namespace)}/${encodeURIComponent(entity.code)}`;

  const [rows, setRows] = useState<Record<string, unknown>[]>(initialRows);
  const [totalCount, setTotalCount] = useState(initialTotalCount);
  const [page, setPage] = useState(initialPage);
  const [pageSize] = useState(initialPageSize);
  const [source, setSource] = useState(initialSource);
  const [listNotice, setListNotice] = useState<string | null>(initialListNotice);
  const [search, setSearch] = useState(initialSearch);
  const [filters, setFilters] = useState<Record<string, string>>(initialFilters);
  const [sortBy, setSortBy] = useState<string | null>(initialSortBy);
  const [sortDir, setSortDir] = useState<"asc" | "desc">(initialSortDir);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [drawerMode, setDrawerMode] = useState<"create" | "edit" | null>(null);
  const [editingRow, setEditingRow] = useState<Record<string, unknown> | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [startingWorkflow, setStartingWorkflow] = useState(false);

  const [activeMethod, setActiveMethod] = useState<SemanticMethodMeta | null>(null);
  const dashboardHref = `${basePath}/${encodeURIComponent(entity.namespace)}/${encodeURIComponent(entity.code)}/dashboard`;

  async function handleStartGuidedWorkflow() {
    setStartingWorkflow(true);
    setError(null);
    try {
      const res = await fetch("/api/portal/workflows/guided/start", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          namespace: entity.namespace,
          entityCode: entity.code,
        }),
      });
      const data = (await res.json()) as { workflowInstanceId?: number; error?: string };
      if (!res.ok || !data.workflowInstanceId) {
        throw new Error(data.error ?? `Failed to start guided workflow (HTTP ${res.status})`);
      }
      router.push(`/app/workflows/guided/${data.workflowInstanceId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingWorkflow(false);
    }
  }

  const columns = useMemo(() => {
    if (attributes.length > 0) {
      return attributes.slice(0, 8).map((a) => ({
        key: a.code,
        label: a.displayName ?? humanizeCode(a.code),
      }));
    }
    const first = rows[0];
    if (!first) return [];
    return Object.keys(first)
      .slice(0, 8)
      .map((k) => ({ key: k, label: humanizeCode(k) }));
  }, [attributes, rows]);

  const filterableAttributes = useMemo(
    () => getFilterableAttributes(attributes),
    [attributes],
  );

  const hasActiveFilters = useMemo(
    () =>
      search.trim() !== "" ||
      Object.values(filters).some((v) => v.trim() !== ""),
    [search, filters],
  );

  const loadRows = useCallback(
    async (opts?: {
      nextSearch?: string;
      nextFilters?: Record<string, string>;
      nextSortBy?: string | null;
      nextSortDir?: "asc" | "desc";
      nextPage?: number;
      syncUrl?: boolean;
    }) => {
      const qSearch = opts?.nextSearch ?? search;
      const qFilters = opts?.nextFilters ?? filters;
      const qSortBy = opts?.nextSortBy !== undefined ? opts.nextSortBy : sortBy;
      const qSortDir = opts?.nextSortDir ?? sortDir;
      const qPage = opts?.nextPage ?? page;

      const apiParams = buildSemanticListSearchParams({
        search: qSearch,
        filters: qFilters,
        sortBy: qSortBy,
        sortDir: qSortDir,
        page: qPage,
        pageSize,
        includePageSize: true,
      });
      if (!apiParams.has("page")) {
        apiParams.set("page", String(qPage));
      }

      if (opts?.syncUrl !== false) {
        const urlParams = buildSemanticListSearchParams({
          search: qSearch,
          filters: qFilters,
          sortBy: qSortBy,
          sortDir: qSortDir,
          page: qPage,
        });
        const qs = urlParams.toString();
        router.replace(qs ? `${listBaseHref}?${qs}` : listBaseHref, { scroll: false });
      }

      setLoading(true);
      setError(null);
      try {
        const res = await fetch(`${entityApiPath}?${apiParams.toString()}`, {
          credentials: "same-origin",
        });
        const data = (await res.json()) as {
          rows?: Record<string, unknown>[];
          totalCount?: number;
          page?: number;
          source?: "exograph" | "postgres";
          listNotice?: string | null;
          error?: string;
        };
        if (!res.ok) {
          throw new Error(data.error ?? `Failed to load records (HTTP ${res.status})`);
        }
        setRows(data.rows ?? []);
        setTotalCount(data.totalCount ?? 0);
        setPage(data.page ?? qPage);
        if (data.source) setSource(data.source);
        setListNotice(data.listNotice ?? null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [entityApiPath, filters, listBaseHref, page, pageSize, router, search, sortBy, sortDir],
  );

  function handleSort(colKey: string) {
    const nextDir: "asc" | "desc" = sortBy === colKey && sortDir === "asc" ? "desc" : "asc";
    setSortBy(colKey);
    setSortDir(nextDir);
    void loadRows({ nextSortBy: colKey, nextSortDir: nextDir, nextPage: 1 });
  }

  async function handleSaveRecord(values: Record<string, unknown>) {
    setSaving(true);
    setSaveError(null);
    try {
      const parsedObjId =
        drawerMode === "edit" && editingRow
          ? resolveRecordMetaObjectId(editingRow, attributes, entity)
          : null;
      if (drawerMode === "edit" && parsedObjId === null) {
        throw new Error("This record does not carry a Meta object ID and cannot be edited.");
      }
      const res = await fetch(entityApiPath, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ objId: parsedObjId, document: values }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? `Save failed (HTTP ${res.status})`);
      }
      setDrawerMode(null);
      setEditingRow(null);
      await loadRows();
      router.refresh();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleInvokeMethod(input: {
    actionName: string;
    entityId: number | null;
    recordId: string | null;
    params: Record<string, unknown>;
  }): Promise<SemanticMethodInvokeResult> {
    const res = await fetch("/api/portal/semantic/methods/invoke", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...input, namespace: entity.namespace }),
    });
    const data = (await res.json()) as {
      result?: SemanticMethodInvokeResult;
      error?: string;
    };
    if (!res.ok || !data.result) {
      throw new Error(data.error ?? `Method invocation failed (HTTP ${res.status})`);
    }
    return data.result;
  }

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));

  return (
    <div className="g-portal-stage" data-testid={`semantic-entity-list-${entity.namespace}.${entity.code}`}>
      <nav className="g-semantic-breadcrumb" aria-label="Breadcrumb">
        <Link href={basePath} className="g-host-link">
          {mode === "admin" ? "Global Administration" : "Entities"}
        </Link>{" "}
        / <span>{entity.namespace}</span> / <strong>{entity.displayName}</strong>
      </nav>

      <header className="g-semantic-header">
        <div>
          <h2>{entity.displayName}</h2>
          <p className="g-host-home__lead">
            <code>
              {entity.namespace}.{entity.code}
            </code>{" "}
            · Schema v{entity.schemaVersion}
            {entity.metaClassName ? (
              <>
                {" "}
                · Meta class <code>{entity.metaClassName}</code>
              </>
            ) : null}
          </p>
        </div>
        <div className="g-semantic-header__actions">
          <span className="g-semantic-badge" data-testid="semantic-backend-source">
            Backend: {source}
          </span>
          <Link
            href={dashboardHref}
            className="g-host-button"
            data-testid="semantic-entity-dashboard-link"
          >
            Dashboard
          </Link>
          <button
            type="button"
            className="g-host-button"
            disabled={startingWorkflow}
            data-testid="semantic-start-guided-workflow-btn"
            onClick={() => void handleStartGuidedWorkflow()}
          >
            {startingWorkflow ? "Starting workflow…" : "Start guided workflow"}
          </button>
          {entity.metaClassName ? (
            <button
              type="button"
              className="g-host-button g-host-button--primary"
              data-testid="semantic-entity-create-btn"
              onClick={() => {
                setEditingRow(null);
                setSaveError(null);
                setDrawerMode("create");
              }}
            >
              + New {entity.displayName}
            </button>
          ) : null}
        </div>
      </header>

      {restrictedCount > 0 ? (
        <p className="g-semantic-form__g1-notice" role="note" data-testid="semantic-list-g1-notice">
          {restrictedCount} restricted (G1) attribute{restrictedCount === 1 ? "" : "s"} hidden from
          this list view.
        </p>
      ) : null}

      <SemanticMethodActionBar
        methods={methods}
        title="Entity actions (Meta.Methods)"
        onSelectMethod={setActiveMethod}
      />

      <form
        className="g-semantic-toolbar"
        data-testid="semantic-list-toolbar"
        onSubmit={(e) => {
          e.preventDefault();
          void loadRows({ nextSearch: search, nextFilters: filters, nextPage: 1 });
        }}
      >
        <input
          type="search"
          className="g-host-input"
          aria-label={`Search ${entity.displayName}`}
          placeholder={`Search ${entity.displayName}…`}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {filterableAttributes.map((attr) => {
          const label = attr.displayName ?? humanizeCode(attr.code);
          const val = filters[attr.code] ?? "";
          if (attr.enumValues && attr.enumValues.length > 0) {
            return (
              <label key={attr.code} className="g-semantic-filter-field">
                <span>{label}</span>
                <select
                  className="g-host-input"
                  aria-label={`Filter by ${label}`}
                  data-testid={`semantic-filter-${attr.code}`}
                  value={val}
                  onChange={(e) => {
                    const nextFilters = { ...filters, [attr.code]: e.target.value };
                    setFilters(nextFilters);
                    void loadRows({ nextFilters, nextPage: 1 });
                  }}
                >
                  <option value="">All</option>
                  {attr.enumValues.map((opt) => (
                    <option key={opt} value={opt}>
                      {opt}
                    </option>
                  ))}
                </select>
              </label>
            );
          }
          if (attr.jsonType === "boolean") {
            return (
              <label key={attr.code} className="g-semantic-filter-field">
                <span>{label}</span>
                <select
                  className="g-host-input"
                  aria-label={`Filter by ${label}`}
                  data-testid={`semantic-filter-${attr.code}`}
                  value={val}
                  onChange={(e) => {
                    const nextFilters = { ...filters, [attr.code]: e.target.value };
                    setFilters(nextFilters);
                    void loadRows({ nextFilters, nextPage: 1 });
                  }}
                >
                  <option value="">All</option>
                  <option value="true">True</option>
                  <option value="false">False</option>
                </select>
              </label>
            );
          }
          return (
            <label key={attr.code} className="g-semantic-filter-field">
              <span>{label}</span>
              <input
                type={attr.jsonType === "integer" || attr.jsonType === "number" ? "number" : "text"}
                step={attr.jsonType === "integer" ? "1" : attr.jsonType === "number" ? "any" : undefined}
                className="g-host-input"
                aria-label={`Filter by ${label}`}
                data-testid={`semantic-filter-${attr.code}`}
                placeholder={label}
                value={val}
                onChange={(e) =>
                  setFilters((prev) => ({ ...prev, [attr.code]: e.target.value }))
                }
              />
            </label>
          );
        })}
        <button type="submit" className="g-host-button" disabled={loading}>
          {loading ? "Loading…" : "Apply"}
        </button>
        {hasActiveFilters ? (
          <button
            type="button"
            className="g-host-button"
            data-testid="semantic-list-clear-filters"
            disabled={loading}
            onClick={() => {
              setSearch("");
              setFilters({});
              void loadRows({ nextSearch: "", nextFilters: {}, nextPage: 1 });
            }}
          >
            Clear filters
          </button>
        ) : null}
        <button
          type="button"
          className="g-host-button"
          disabled={loading}
          onClick={() => void loadRows({ syncUrl: false })}
        >
          Refresh
        </button>
        <span className="g-record-grid__count" role="status">
          {totalCount} record{totalCount === 1 ? "" : "s"}
        </span>
      </form>

      {error ? (
        <p role="alert" className="g-host-error">
          {error}
        </p>
      ) : null}

      {rows.length === 0 ? (
        <p className="g-host-home__lead" data-testid="semantic-list-empty">
          {listNotice ?? "No records found."}
        </p>
      ) : (
        <div className="g-record-grid__scroll">
          <table className="g-record-grid__table" data-testid="semantic-entity-table">
            <thead>
              <tr>
                {columns.map((col) => (
                  <th key={col.key}>
                    <button
                      type="button"
                      className="g-semantic-sort-btn"
                      onClick={() => handleSort(col.key)}
                    >
                      {col.label}
                      {sortBy === col.key ? (sortDir === "asc" ? " ▲" : " ▼") : ""}
                    </button>
                  </th>
                ))}
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, idx) => {
                const pk = resolveRecordPrimaryKey(row, attributes);
                const rowMetaObjId = resolveRecordMetaObjectId(row, attributes, entity);
                const detailHref = pk
                  ? `${basePath}/${encodeURIComponent(entity.namespace)}/${encodeURIComponent(entity.code)}/${encodeURIComponent(pk)}`
                  : null;
                return (
                  <tr key={pk || String(idx)}>
                    {columns.map((col) => (
                      <td key={col.key}>{formatRecordCell(row[col.key])}</td>
                    ))}
                    <td className="g-semantic-row-actions">
                      {detailHref ? (
                        <Link
                          href={detailHref}
                          className="g-host-link"
                          data-testid={`semantic-row-detail-${pk}`}
                        >
                          Detail
                        </Link>
                      ) : null}
                      {rowMetaObjId !== null ? (
                        <button
                          type="button"
                          className="g-host-button g-host-button--ghost"
                          onClick={() => {
                            setEditingRow(row);
                            setSaveError(null);
                            setDrawerMode("edit");
                          }}
                        >
                          Edit
                        </button>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {totalPages > 1 ? (
        <div className="g-semantic-pagination" role="navigation" aria-label="Pagination">
          <button
            type="button"
            className="g-host-button"
            disabled={loading || page <= 1}
            onClick={() => void loadRows({ nextPage: page - 1 })}
          >
            ← Previous
          </button>
          <span>
            Page {page} of {totalPages}
          </span>
          <button
            type="button"
            className="g-host-button"
            disabled={loading || page >= totalPages}
            onClick={() => void loadRows({ nextPage: page + 1 })}
          >
            Next →
          </button>
        </div>
      ) : null}

      <RecordDialog
        open={drawerMode !== null}
        title={drawerMode === "create" ? `New ${entity.displayName}` : `Edit ${entity.displayName}`}
        onClose={() => {
          setDrawerMode(null);
          setEditingRow(null);
        }}
        testId="semantic-entity-drawer"
      >
        <SemanticAttributeForm
          entityLabel={entity.displayName}
          attributes={attributes}
          relations={relations}
          initialValues={editingRow ?? undefined}
          mode={drawerMode ?? "create"}
          submitting={saving}
          error={saveError}
          onSubmit={handleSaveRecord}
          onCancel={() => {
            setDrawerMode(null);
            setEditingRow(null);
          }}
        />
      </RecordDialog>

      <SemanticMethodInvocationModal
        method={activeMethod}
        entityId={entity.id}
        onClose={() => setActiveMethod(null)}
        onInvoke={handleInvokeMethod}
      />
    </div>
  );
}
