"use client";

import { useCallback, useMemo, useState } from "react";
import { TreeEditor, type MetaCatalogResolver } from "@goliath/platform-ui";
import { createViewTreeDescriptor } from "@/lib/view-tree-descriptor";
import {
  VIEW_DEFINITION_VERSION_TREE,
  type ViewTreeDocument,
} from "@/lib/operator-view-tree";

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

  const fetchFields = useCallback(async (entityCode: string) => {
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
  }, [catalog]);

  const fetchViewsForEntity = useCallback(
    async (_entityCode: string) =>
      viewOptions.map((v) => ({
        viewId: v.viewId,
        title: v.title,
        metaClassName: null,
        semanticRequestCode: null,
      })),
    [viewOptions],
  );

  const descriptor = useMemo(
    () =>
      createViewTreeDescriptor({
        getDocument: () => treeDoc,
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
      }),
    [treeDoc, onChange, anchorEntityCode, fetchRelations, fetchFields, fetchViewsForEntity, revision],
  );

  return (
    <div className="g-portal-view-tree">
      <TreeEditor
        descriptor={descriptor}
        catalogResolver={catalogResolver}
        testId="operator-view-tree"
      />
    </div>
  );
}