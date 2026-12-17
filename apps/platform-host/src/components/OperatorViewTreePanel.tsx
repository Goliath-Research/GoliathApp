"use client";

import { useCallback, useMemo, useState } from "react";
import { TreeEditor, type MetaCatalogResolver, type TreeParamSchema } from "@goliath/platform-ui";
import {
  createViewTreeDescriptor,
  VIEW_TREE_RELATION_1N_FORM_KEY,
} from "@/lib/view-tree-descriptor";
import {
  VIEW_DEFINITION_VERSION_TREE,
  type ViewOutputAggregation,
  type ViewTreeDocument,
} from "@/lib/operator-view-tree";
import { ViewTreeRelation1nForm } from "@/components/ViewTreeRelation1nForm";
import type { EntityViewPickerRow } from "@/lib/view-tree-entity-views";

type CatalogEntry = {
  requestCode: string;
  namespace: string;
  entityCode: string;
};

type Props = {
  treeDoc: ViewTreeDocument;
  onChange: (next: ViewTreeDocument) => void;
  anchorEntityCode: string;
  catalog: CatalogEntry[];
  viewOptions: Array<{ viewId: number; title: string }>;
  catalogResolver?: MetaCatalogResolver;
};

export function OperatorViewTreePanel({
  treeDoc,
  onChange,
  anchorEntityCode,
  catalog,
  viewOptions,
  catalogResolver,
}: Props) {
  const [revision, setRevision] = useState(0);

  const fetchRelations = useCallback(async (entityCode: string) => {
    const params = new URLSearchParams({ entityCode });
    const res = await fetch(`/api/portal/views/relations?${params}`, { credentials: "same-origin" });
    const body = (await res.json().catch(() => ({}))) as {
      relations?: Array<{
        code: string;
        displayName: string;
        targetEntityCode: string;
        cardinality: string;
      }>;
      error?: string;
    };
    if (!res.ok) {
      throw new Error(body.error ?? `Relations request failed (${res.status})`);
    }
    return body.relations ?? [];
  }, []);

  const fetchFields = useCallback(
    async (entityCode: string) => {
      const [namespace, code] = entityCode.split(".", 2);
      const catalogEntry = catalog.find((c) => c.namespace === namespace && c.entityCode === code);
      const params = new URLSearchParams();
      if (catalogEntry?.requestCode) {
        params.set("semanticRequestCode", catalogEntry.requestCode);
      } else {
        params.set("metaClassName", `platform/${code}`);
      }
      const res = await fetch(`/api/portal/views/source-fields?${params}`, { credentials: "same-origin" });
      if (!res.ok) return [];
      const body = (await res.json()) as { fields: Array<{ field: string; label: string }> };
      return body.fields ?? [];
    },
    [catalog],
  );

  const fetchViewsForEntity = useCallback(
    async (entityCode: string) => {
      const params = new URLSearchParams({ entityCode });
      const res = await fetch(`/api/portal/views/for-entity?${params}`, { credentials: "same-origin" });
      if (!res.ok) {
        return viewOptions.map((v) => ({
          viewId: v.viewId,
          title: v.title,
          metaClassName: null,
          semanticRequestCode: null,
        }));
      }
      const body = (await res.json()) as { rows?: EntityViewPickerRow[] };
      return (body.rows ?? [])
        .filter((r) => r.viewId != null)
        .map((r) => ({
          viewId: r.viewId as number,
          title: r.title,
          metaClassName: r.metaClassName,
          semanticRequestCode: r.semanticRequestCode,
        }));
    },
    [viewOptions],
  );

  const persistReferencedViewAggregations = useCallback(
    async (
      viewId: number,
      patch: { outputAggregations: ViewOutputAggregation[]; displayMode: "aggregate" | "detail" },
    ) => {
      const getRes = await fetch(`/api/portal/views/${viewId}`, { credentials: "same-origin" });
      if (!getRes.ok) {
        throw new Error(`Could not load view #${viewId}`);
      }
      const { view } = (await getRes.json()) as {
        view: {
          title: string;
          description: string;
          semanticRequestCode: string | null;
          semanticRequestVersion: string;
          metaClassName: string | null;
          paramsJson: Record<string, unknown>;
          visibility: string;
        };
      };
      const paramsJson = {
        ...view.paramsJson,
        definitionVersion: view.paramsJson.definitionVersion ?? VIEW_DEFINITION_VERSION_TREE,
        outputAggregations: patch.outputAggregations,
        displayMode: patch.displayMode,
      };
      const saveRes = await fetch("/api/portal/views", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          viewId,
          title: view.title,
          description: view.description,
          semanticRequestCode: view.semanticRequestCode,
          semanticRequestVersion: view.semanticRequestVersion,
          metaClassName: view.metaClassName,
          paramsJson,
          visibility: view.visibility,
        }),
      });
      if (!saveRes.ok) {
        const err = (await saveRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error ?? `Could not save referenced view #${viewId}`);
      }
    },
    [],
  );

  const fetchReferencedViewParams = useCallback(
    async (referencedViewId: number | null, targetEntityCode: string) => {
      if (referencedViewId != null) {
        const res = await fetch(`/api/portal/views/${referencedViewId}`, { credentials: "same-origin" });
        if (!res.ok) {
          return { outputAggregations: [], displayMode: "aggregate" as const };
        }
        const { view } = (await res.json()) as { view: { paramsJson: Record<string, unknown> } };
        const params = view.paramsJson;
        return {
          outputAggregations: Array.isArray(params.outputAggregations)
            ? (params.outputAggregations as ViewOutputAggregation[])
            : [],
          displayMode: params.displayMode === "detail" ? ("detail" as const) : ("aggregate" as const),
        };
      }
      const params = new URLSearchParams({ entityCode: targetEntityCode });
      const res = await fetch(`/api/portal/views/for-entity?${params}`, { credentials: "same-origin" });
      if (!res.ok) {
        return { outputAggregations: [], displayMode: "aggregate" as const };
      }
      const body = (await res.json()) as { rows?: EntityViewPickerRow[] };
      const inherited = (body.rows ?? []).find((r) => r.viewId === null);
      return {
        outputAggregations: inherited?.outputAggregations ?? [],
        displayMode: inherited?.displayMode ?? "aggregate",
      };
    },
    [],
  );

  const descriptor = useMemo(
    () =>
      createViewTreeDescriptor({
        getDocument: () => treeDoc,
        getAnchorEntityCode: () => anchorEntityCode,
        setDocument: (next) => {
          onChange({
            ...next,
            definitionVersion: VIEW_DEFINITION_VERSION_TREE,
            tree: { ...next.tree, anchorEntityCode: anchorEntityCode || next.tree.anchorEntityCode },
          });
          setRevision((r) => r + 1);
        },
        fetchRelations,
        fetchFields,
        fetchViewsForEntity,
        persistReferencedViewAggregations,
        fetchReferencedViewParams,
      }),
    [
      treeDoc,
      onChange,
      anchorEntityCode,
      fetchRelations,
      fetchFields,
      fetchViewsForEntity,
      persistReferencedViewAggregations,
      fetchReferencedViewParams,
      revision,
    ],
  );

  const renderParamForm = useCallback(
    (args: {
      paramSchema: TreeParamSchema;
      mode: "create" | "edit" | "view";
      document: Record<string, unknown>;
      submitLabel: string;
      onSubmit: (document: Record<string, unknown>) => void | Promise<void>;
    }) => {
      if (args.paramSchema.paramFormKey !== VIEW_TREE_RELATION_1N_FORM_KEY) return null;
      const ctx = args.paramSchema.paramFormContext ?? {};
      const childFields = Array.isArray(ctx.childFields)
        ? (ctx.childFields as Array<{ field: string; label: string }>)
        : [];
      return (
        <ViewTreeRelation1nForm
          targetEntityCode={String(ctx.targetEntityCode ?? "")}
          relationLabel={String(ctx.relationLabel ?? "Relationship")}
          initialLabel={String(args.document.label ?? ctx.relationLabel ?? "")}
          initialReferencedViewId={
            args.document.referencedViewId == null || args.document.referencedViewId === ""
              ? null
              : Number(args.document.referencedViewId)
          }
          initialDisplayMode={args.document.displayMode === "detail" ? "detail" : "aggregate"}
          initialAggregations={
            Array.isArray(args.document.outputAggregations)
              ? (args.document.outputAggregations as ViewOutputAggregation[])
              : []
          }
          childFields={childFields}
          mode={args.mode}
          submitLabel={args.submitLabel}
          onSubmit={args.onSubmit}
        />
      );
    },
    [],
  );

  return (
    <div className="g-portal-view-tree">
      <TreeEditor
        descriptor={descriptor}
        catalogResolver={catalogResolver}
        testId="operator-view-tree"
        renderParamForm={renderParamForm}
      />
    </div>
  );
}