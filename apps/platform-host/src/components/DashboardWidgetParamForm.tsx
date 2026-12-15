"use client";

import { useEffect, useMemo, useState } from "react";
import type { TreeParamSchema } from "@goliath/platform-ui";
import type { DashboardViewOption } from "@/lib/dashboard-tree-descriptor";
import type { FilterOperator } from "@/lib/operator-view-definition";

const FILTER_OPS: FilterOperator[] = [
  "eq",
  "neq",
  "contains",
  "starts_with",
  "gt",
  "gte",
  "lt",
  "lte",
  "is_null",
];

type FieldOption = { field: string; label: string };

type Props = {
  paramSchema: TreeParamSchema;
  mode: "create" | "edit" | "view";
  document: Record<string, unknown>;
  submitLabel: string;
  viewOptions: DashboardViewOption[];
  fieldOptions: FieldOption[];
  onSubmit: (document: Record<string, unknown>) => void | Promise<void>;
};

export function DashboardWidgetParamForm({
  paramSchema,
  mode,
  document: initialDoc,
  submitLabel,
  viewOptions,
  fieldOptions,
  onSubmit,
}: Props) {
  const readOnly = mode === "view";
  const [doc, setDoc] = useState(initialDoc);
  const widgetKind = String(paramSchema.paramFormContext?.widgetKind ?? "");
  const isFilter = paramSchema.paramFormContext?.mode === "filter";
  const [outputFields, setOutputFields] = useState<FieldOption[]>([]);

  const viewId = typeof doc.viewId === "number" ? doc.viewId : null;

  useEffect(() => {
    setDoc(initialDoc);
  }, [initialDoc]);

  useEffect(() => {
    if (!viewId || isFilter) {
      setOutputFields([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      const res = await fetch(`/api/portal/views/${viewId}`, { credentials: "same-origin" });
      if (!res.ok || cancelled) return;
      const body = (await res.json()) as { view: { paramsJson: Record<string, unknown> } };
      const cols = extractOutputColumns(body.view.paramsJson);
      if (!cancelled) setOutputFields(cols);
    })();
    return () => {
      cancelled = true;
    };
  }, [viewId, isFilter]);

  const mergedFields = useMemo(() => {
    const map = new Map<string, FieldOption>();
    for (const f of fieldOptions) map.set(f.field, f);
    for (const f of outputFields) map.set(f.field, f);
    return [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
  }, [fieldOptions, outputFields]);

  return (
    <form
      className="g-portal-view-form dashboard-widget-param-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!readOnly) void onSubmit(doc);
      }}
    >
      {isFilter ? (
        <>
          <label>
            Field
            <select
              value={String(doc.field ?? "")}
              disabled={readOnly}
              onChange={(e) => setDoc({ ...doc, field: e.target.value })}
            >
              <option value="">Select field</option>
              {mergedFields.map((f) => (
                <option key={f.field} value={f.field}>
                  {f.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Operator
            <select
              value={String(doc.operator ?? "eq")}
              disabled={readOnly}
              onChange={(e) => setDoc({ ...doc, operator: e.target.value })}
            >
              {FILTER_OPS.map((op) => (
                <option key={op} value={op}>
                  {op}
                </option>
              ))}
            </select>
          </label>
          <label>
            Value
            <input
              type="text"
              value={doc.value == null ? "" : String(doc.value)}
              disabled={readOnly}
              onChange={(e) => setDoc({ ...doc, value: e.target.value })}
            />
          </label>
        </>
      ) : null}

      {widgetKind.endsWith("_widget") && widgetKind !== "text_widget" ? (
        <fieldset className="dashboard-view-picker">
          <legend>Saved view</legend>
          <ul>
            {viewOptions.map((v) => (
              <li key={v.viewId}>
                <label>
                  <input
                    type="radio"
                    name="dashboard-view-picker"
                    checked={viewId === v.viewId}
                    disabled={readOnly}
                    onChange={() => setDoc({ ...doc, viewId: v.viewId, title: doc.title ?? v.title })}
                  />
                  {v.title}
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
      ) : null}

      {widgetKind === "chart_widget" ? (
        <>
          <label>
            Chart type
            <select
              value={String(doc.chartType ?? "bar")}
              disabled={readOnly}
              onChange={(e) => setDoc({ ...doc, chartType: e.target.value })}
            >
              <option value="bar">bar</option>
              <option value="line">line</option>
              <option value="pie">pie</option>
            </select>
          </label>
          <label>
            Category field
            <select
              value={String(doc.categoryField ?? "")}
              disabled={readOnly}
              onChange={(e) => setDoc({ ...doc, categoryField: e.target.value })}
            >
              <option value="">Select</option>
              {outputFields.map((f) => (
                <option key={f.field} value={f.field}>
                  {f.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Value field
            <select
              value={String(doc.valueField ?? "")}
              disabled={readOnly}
              onChange={(e) => setDoc({ ...doc, valueField: e.target.value })}
            >
              <option value="">Select</option>
              {outputFields.map((f) => (
                <option key={f.field} value={f.field}>
                  {f.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Series field (optional)
            <select
              value={String(doc.seriesField ?? "")}
              disabled={readOnly}
              onChange={(e) => setDoc({ ...doc, seriesField: e.target.value || undefined })}
            >
              <option value="">None</option>
              {outputFields.map((f) => (
                <option key={f.field} value={f.field}>
                  {f.label}
                </option>
              ))}
            </select>
          </label>
        </>
      ) : null}

      {widgetKind === "kpi_widget" ? (
        <>
          <label>
            Value field
            <select
              value={String(doc.valueField ?? "")}
              disabled={readOnly}
              onChange={(e) => setDoc({ ...doc, valueField: e.target.value })}
            >
              <option value="">Select</option>
              {outputFields.map((f) => (
                <option key={f.field} value={f.field}>
                  {f.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Label
            <input
              type="text"
              value={String(doc.label ?? "")}
              disabled={readOnly}
              onChange={(e) => setDoc({ ...doc, label: e.target.value })}
            />
          </label>
          <label>
            Format
            <select
              value={String(doc.format ?? "number")}
              disabled={readOnly}
              onChange={(e) => setDoc({ ...doc, format: e.target.value })}
            >
              <option value="number">number</option>
              <option value="currency">currency</option>
              <option value="percent">percent</option>
            </select>
          </label>
        </>
      ) : null}

      {widgetKind.endsWith("_widget") ? (
        <label>
          Width (1–12)
          <input
            type="number"
            min={1}
            max={12}
            value={typeof doc.width === "number" ? doc.width : 4}
            disabled={readOnly}
            onChange={(e) => setDoc({ ...doc, width: Number(e.target.value) })}
          />
        </label>
      ) : null}

      {widgetKind === "view_widget" ? (
        <>
          <label>
            Title
            <input
              type="text"
              value={String(doc.title ?? "")}
              disabled={readOnly}
              onChange={(e) => setDoc({ ...doc, title: e.target.value })}
            />
          </label>
          <label>
            Row limit
            <input
              type="number"
              min={1}
              value={typeof doc.rowLimit === "number" ? doc.rowLimit : 50}
              disabled={readOnly}
              onChange={(e) => setDoc({ ...doc, rowLimit: Number(e.target.value) })}
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={Boolean(doc.showOpenLink ?? true)}
              disabled={readOnly}
              onChange={(e) => setDoc({ ...doc, showOpenLink: e.target.checked })}
            />
            Show open view link
          </label>
        </>
      ) : null}

      {widgetKind === "text_widget" ? (
        <>
          <label>
            Title
            <input
              type="text"
              value={String(doc.title ?? "")}
              disabled={readOnly}
              onChange={(e) => setDoc({ ...doc, title: e.target.value })}
            />
          </label>
          <label>
            Text
            <textarea
              value={String(doc.body ?? "")}
              disabled={readOnly}
              rows={5}
              onChange={(e) => setDoc({ ...doc, body: e.target.value })}
            />
          </label>
        </>
      ) : null}

      {!readOnly ? (
        <button type="submit" className="g-host-button">
          {submitLabel}
        </button>
      ) : null}
    </form>
  );
}

function extractOutputColumns(paramsJson: Record<string, unknown>): FieldOption[] {
  const out: FieldOption[] = [];
  const columns = paramsJson.columns;
  if (Array.isArray(columns)) {
    for (const c of columns) {
      if (c && typeof c === "object" && typeof (c as { field?: string }).field === "string") {
        const field = (c as { field: string; label?: string }).field;
        out.push({ field, label: (c as { label?: string }).label ?? field });
      }
    }
  }
  const aggs = paramsJson.outputAggregations;
  if (Array.isArray(aggs)) {
    for (const a of aggs) {
      if (a && typeof a === "object" && typeof (a as { key?: string }).key === "string") {
        const key = (a as { key: string; label?: string }).key;
        out.push({ field: key, label: (a as { label?: string }).label ?? key });
      }
    }
  }
  return out;
}