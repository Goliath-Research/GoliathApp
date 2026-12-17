"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { ViewOutputAggFn, ViewOutputAggregation } from "@/lib/operator-view-tree";
import type { EntityViewPickerRow } from "@/lib/view-tree-entity-views";

const AGG_FNS: { value: ViewOutputAggFn; label: string }[] = [
  { value: "count", label: "Count" },
  { value: "count_distinct", label: "Distinct count" },
  { value: "sum", label: "Sum" },
  { value: "avg", label: "Average" },
  { value: "min", label: "Min" },
  { value: "max", label: "Max" },
  { value: "first", label: "First (by sort)" },
  { value: "last", label: "Last (by sort)" },
];

const FIELD_REQUIRED_FNS = new Set<ViewOutputAggFn>(["sum", "avg", "min", "max", "count_distinct", "first", "last"]);

type ChildField = { field: string; label: string };

type Props = {
  targetEntityCode: string;
  relationLabel: string;
  initialLabel: string;
  initialReferencedViewId: number | null;
  initialDisplayMode: "aggregate" | "detail";
  initialAggregations: ViewOutputAggregation[];
  childFields: ChildField[];
  mode: "create" | "edit" | "view";
  submitLabel: string;
  onSubmit: (document: Record<string, unknown>) => void | Promise<void>;
};

function newAggRow(index: number): ViewOutputAggregation {
  return { key: `metric_${index}`, fn: "count", label: `Metric ${index}` };
}

export function ViewTreeRelation1nForm({
  targetEntityCode,
  relationLabel,
  initialLabel,
  initialReferencedViewId,
  initialDisplayMode,
  initialAggregations,
  childFields,
  mode,
  submitLabel,
  onSubmit,
}: Props) {
  const readOnly = mode === "view";
  const [label, setLabel] = useState(initialLabel);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pickerRows, setPickerRows] = useState<EntityViewPickerRow[]>([]);
  const [defaultViewId, setDefaultViewId] = useState<number | null>(null);
  const [selectedViewKey, setSelectedViewKey] = useState<string>(
    initialReferencedViewId == null ? "default" : String(initialReferencedViewId),
  );
  const [displayMode, setDisplayMode] = useState<"aggregate" | "detail">(initialDisplayMode);
  const [aggregations, setAggregations] = useState<ViewOutputAggregation[]>(
    initialAggregations.length > 0 ? initialAggregations : [newAggRow(1)],
  );
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadViews = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const params = new URLSearchParams({ entityCode: targetEntityCode });
      const res = await fetch(`/api/portal/views/for-entity?${params}`, { credentials: "same-origin" });
      const body = (await res.json().catch(() => ({}))) as {
        rows?: EntityViewPickerRow[];
        defaultViewId?: number | null;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(body.error ?? `Failed to load views (${res.status})`);
      }
      setPickerRows(body.rows ?? []);
      setDefaultViewId(body.defaultViewId ?? null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "failed to load views");
      setPickerRows([]);
    } finally {
      setLoading(false);
    }
  }, [targetEntityCode]);

  useEffect(() => {
    void loadViews();
  }, [loadViews]);

  const selectedRow = useMemo(() => {
    if (selectedViewKey === "default") {
      return pickerRows.find((r) => r.viewId === null) ?? null;
    }
    const id = Number(selectedViewKey);
    return pickerRows.find((r) => r.viewId === id) ?? null;
  }, [pickerRows, selectedViewKey]);

  useEffect(() => {
    if (!selectedRow || mode === "edit") return;
    setDisplayMode(selectedRow.displayMode);
    if (selectedRow.outputAggregations.length > 0) {
      setAggregations(selectedRow.outputAggregations);
    }
  }, [selectedRow, mode]);

  const referencedViewId = useMemo((): number | null => {
    if (selectedViewKey === "default") return null;
    const n = Number(selectedViewKey);
    return Number.isFinite(n) ? n : null;
  }, [selectedViewKey]);

  const persistAggregationsViewId = useMemo((): number | null => {
    if (displayMode === "detail") return null;
    if (referencedViewId != null) return referencedViewId;
    return defaultViewId;
  }, [displayMode, referencedViewId, defaultViewId]);

  const validationMessage = useMemo((): string | null => {
    if (readOnly) return null;
    if (loading || loadError) return "Loading saved views…";
    if (pickerRows.length === 0) return "No saved views for this related class.";
    if (!label.trim()) return "Label is required.";
    if (displayMode === "aggregate") {
      if (aggregations.length === 0) return "Add at least one aggregation metric.";
      for (const row of aggregations) {
        if (!row.key.trim()) return "Each metric needs a key.";
        if (FIELD_REQUIRED_FNS.has(row.fn) && !row.field?.trim()) {
          return `Metric "${row.key}" requires a field for ${row.fn}.`;
        }
        if ((row.fn === "first" || row.fn === "last") && !row.sortField?.trim()) {
          return `Metric "${row.key}" requires a sort field for ${row.fn}.`;
        }
      }
      if (persistAggregationsViewId == null) {
        return "Pick a saved view (or configure a class default view) to store aggregations.";
      }
    }
    return null;
  }, [
    readOnly,
    loading,
    loadError,
    pickerRows.length,
    label,
    displayMode,
    aggregations,
    persistAggregationsViewId,
  ]);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (validationMessage) {
      setSubmitError(validationMessage);
      return;
    }
    setSubmitError(null);
    setBusy(true);
    try {
      await onSubmit({
        label: label.trim(),
        referencedViewId,
        displayMode,
        outputAggregations: displayMode === "aggregate" ? aggregations : [],
        persistAggregationsViewId,
      });
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : "save failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="g-view-tree-relation-1n-form" onSubmit={handleSubmit} data-testid="view-tree-relation-1n-form">
      <p className="g-host-home__lead">
        <strong>{relationLabel}</strong> → {targetEntityCode}
      </p>
      {loadError ? (
        <p role="alert">{loadError}</p>
      ) : loading ? (
        <p role="status">Loading saved views…</p>
      ) : null}
      <label className="g-host-field">
        <span className="g-host-field__label">Label</span>
        <input
          className="g-host-input"
          value={label}
          disabled={readOnly || busy}
          onChange={(e) => setLabel(e.target.value)}
          data-testid="view-tree-relation-1n-label"
        />
      </label>
      <fieldset className="g-host-field" data-testid="view-tree-relation-1n-view-picker">
        <legend className="g-host-field__label">Saved view on related class</legend>
        {pickerRows.map((row) => {
          const key = row.viewId == null ? "default" : String(row.viewId);
          return (
            <label key={key} className="g-host-radio">
              <input
                type="radio"
                name="referencedView"
                value={key}
                checked={selectedViewKey === key}
                disabled={readOnly || busy}
                onChange={() => setSelectedViewKey(key)}
              />
              <span>
                {row.title}
                {row.isInheritedDefault ? " (inherited)" : ""}
                {row.isDefaultView && row.viewId != null ? " · default" : ""}
              </span>
            </label>
          );
        })}
      </fieldset>
      <label className="g-host-field">
        <span className="g-host-field__label">Output mode</span>
        <select
          className="g-host-input"
          value={displayMode}
          disabled={readOnly || busy}
          onChange={(e) => setDisplayMode(e.target.value === "detail" ? "detail" : "aggregate")}
          data-testid="view-tree-relation-1n-display-mode"
        >
          <option value="aggregate">Aggregate metrics (grouped subquery)</option>
          <option value="detail">Detail (use selected view tree columns)</option>
        </select>
      </label>
      {displayMode === "aggregate" ? (
        <div className="g-view-tree-agg-editor" data-testid="view-tree-relation-1n-aggregations">
          <h4 className="g-host-field__label">Aggregation metrics</h4>
          {aggregations.map((row, index) => (
            <div key={index} className="g-view-tree-agg-editor__row" data-testid={`view-tree-agg-row-${index}`}>
              <input
                className="g-host-input"
                aria-label="Metric key"
                placeholder="key"
                value={row.key}
                disabled={readOnly || busy}
                onChange={(e) => {
                  const next = [...aggregations];
                  next[index] = { ...row, key: e.target.value };
                  setAggregations(next);
                }}
              />
              <select
                className="g-host-input"
                aria-label="Function"
                value={row.fn}
                disabled={readOnly || busy}
                onChange={(e) => {
                  const next = [...aggregations];
                  next[index] = { ...row, fn: e.target.value as ViewOutputAggFn };
                  setAggregations(next);
                }}
              >
                {AGG_FNS.map((fn) => (
                  <option key={fn.value} value={fn.value}>
                    {fn.label}
                  </option>
                ))}
              </select>
              <select
                className="g-host-input"
                aria-label="Field"
                value={row.field ?? ""}
                disabled={readOnly || busy}
                onChange={(e) => {
                  const next = [...aggregations];
                  next[index] = { ...row, field: e.target.value || undefined };
                  setAggregations(next);
                }}
              >
                <option value="">— field —</option>
                {childFields.map((f) => (
                  <option key={f.field} value={f.field}>
                    {f.label}
                  </option>
                ))}
              </select>
              {(row.fn === "first" || row.fn === "last") && (
                <>
                  <select
                    className="g-host-input"
                    aria-label="Sort field"
                    value={row.sortField ?? ""}
                    disabled={readOnly || busy}
                    onChange={(e) => {
                      const next = [...aggregations];
                      next[index] = { ...row, sortField: e.target.value || undefined };
                      setAggregations(next);
                    }}
                  >
                    <option value="">— sort field —</option>
                    {childFields.map((f) => (
                      <option key={f.field} value={f.field}>
                        {f.label}
                      </option>
                    ))}
                  </select>
                  <select
                    className="g-host-input"
                    aria-label="Sort direction"
                    value={row.sortDirection ?? "asc"}
                    disabled={readOnly || busy}
                    onChange={(e) => {
                      const next = [...aggregations];
                      next[index] = {
                        ...row,
                        sortDirection: e.target.value === "desc" ? "desc" : "asc",
                      };
                      setAggregations(next);
                    }}
                  >
                    <option value="asc">Ascending</option>
                    <option value="desc">Descending</option>
                  </select>
                </>
              )}
              <input
                className="g-host-input"
                aria-label="Label"
                placeholder="Column label"
                value={row.label ?? ""}
                disabled={readOnly || busy}
                onChange={(e) => {
                  const next = [...aggregations];
                  next[index] = { ...row, label: e.target.value || undefined };
                  setAggregations(next);
                }}
              />
              {!readOnly ? (
                <button
                  type="button"
                  className="g-host-button g-host-button--ghost"
                  disabled={busy}
                  onClick={() => setAggregations(aggregations.filter((_, i) => i !== index))}
                >
                  Remove
                </button>
              ) : null}
            </div>
          ))}
          {!readOnly ? (
            <button
              type="button"
              className="g-host-button g-host-button--ghost"
              disabled={busy}
              onClick={() => setAggregations([...aggregations, newAggRow(aggregations.length + 1)])}
            >
              Add metric
            </button>
          ) : null}
        </div>
      ) : null}
      {!readOnly ? (
        <button
          type="submit"
          className="g-host-button"
          disabled={busy || validationMessage != null}
          data-testid="view-tree-relation-1n-submit"
        >
          {submitLabel}
        </button>
      ) : null}
      {validationMessage && !readOnly ? (
        <p role="status" className="g-property-inspector__hint" data-testid="view-tree-relation-1n-required-hint">
          {validationMessage}
        </p>
      ) : null}
      {submitError ? <p role="alert">{submitError}</p> : null}
    </form>
  );
}