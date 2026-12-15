"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TreeEditor, type MetaCatalogResolver, type TreeParamSchema } from "@goliath/platform-ui";
import {
  createDashboardTreeDescriptor,
  DASHBOARD_WIDGET_FORM_KEY,
} from "@/lib/dashboard-tree-descriptor";
import {
  collectReferencedViewIds,
  type DashboardTreeLayout,
} from "@/lib/operator-dashboard-tree";
import { DashboardWidgetParamForm } from "@/components/DashboardWidgetParamForm";

type Props = {
  treeLayout: DashboardTreeLayout;
  onChange: (next: DashboardTreeLayout) => void;
  viewOptions: Array<{ viewId: number; title: string }>;
  catalogResolver?: MetaCatalogResolver;
};

export function OperatorDashboardTreePanel({
  treeLayout,
  onChange,
  viewOptions,
  catalogResolver,
}: Props) {
  const [revision, setRevision] = useState(0);
  const layoutRef = useRef(treeLayout);
  layoutRef.current = treeLayout;
  const [fieldOptions, setFieldOptions] = useState<Array<{ field: string; label: string }>>([]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const ids = collectReferencedViewIds(treeLayout);
      const map = new Map<string, { field: string; label: string }>();
      for (const viewId of ids) {
        const res = await fetch(`/api/portal/views/${viewId}`, { credentials: "same-origin" });
        if (!res.ok) continue;
        const body = (await res.json()) as { view: { paramsJson: Record<string, unknown> } };
        for (const c of columnsFromParams(body.view.paramsJson)) map.set(c.field, c);
      }
      if (!cancelled) setFieldOptions([...map.values()].sort((a, b) => a.label.localeCompare(b.label)));
    })();
    return () => {
      cancelled = true;
    };
  }, [treeLayout]);

  const descriptor = useMemo(
    () =>
      createDashboardTreeDescriptor({
        getLayout: () => layoutRef.current,
        setLayout: (next) => {
          layoutRef.current = next;
          onChange(next);
          setRevision((r) => r + 1);
        },
        viewOptions,
        catalogResolver,
        fetchViewOutputFields: async (viewId) => {
          const res = await fetch(`/api/portal/views/${viewId}`, { credentials: "same-origin" });
          if (!res.ok) return [];
          const body = (await res.json()) as { view: { paramsJson: Record<string, unknown> } };
          return columnsFromParams(body.view.paramsJson);
        },
      }),
    [treeLayout, onChange, viewOptions, catalogResolver, revision],
  );

  const renderParamForm = useCallback(
    (args: {
      paramSchema: TreeParamSchema;
      mode: "create" | "edit" | "view";
      document: Record<string, unknown>;
      submitLabel: string;
      onSubmit: (document: Record<string, unknown>) => void | Promise<void>;
    }) => {
      if (args.paramSchema.paramFormKey !== DASHBOARD_WIDGET_FORM_KEY) return null;
      return (
        <DashboardWidgetParamForm
          {...args}
          viewOptions={viewOptions}
          fieldOptions={fieldOptions}
        />
      );
    },
    [viewOptions, fieldOptions],
  );

  return (
    <TreeEditor
      descriptor={descriptor}
      catalogResolver={catalogResolver}
      testId="dashboard-tree-editor"
      renderParamForm={renderParamForm}
    />
  );
}

function columnsFromParams(paramsJson: Record<string, unknown>): Array<{ field: string; label: string }> {
  const out: Array<{ field: string; label: string }> = [];
  const columns = paramsJson.columns;
  if (Array.isArray(columns)) {
    for (const c of columns) {
      if (c && typeof c === "object" && typeof (c as { field?: string }).field === "string") {
        const field = (c as { field: string }).field;
        out.push({ field, label: (c as { label?: string }).label ?? field });
      }
    }
  }
  const aggs = paramsJson.outputAggregations;
  if (Array.isArray(aggs)) {
    for (const a of aggs) {
      if (a && typeof a === "object" && typeof (a as { key?: string }).key === "string") {
        const key = (a as { key: string }).key;
        out.push({ field: key, label: (a as { label?: string }).label ?? key });
      }
    }
  }
  return out;
}