import type { PlatformBffClient } from "@goliath/client";
import type { TreeDescriptor, TreeDiagramNode, TreeEditorNode, TreeNodeTypeOption, TreeParamSchema } from "@goliath/platform-ui";

export type MetaTreeRowDto = {
  objId: number;
  parentObjId: number | null;
  className: string;
  displayLabel: string;
  childCount: number;
};

export type MetaTreeChildTypeRow = {
  className: string;
  linkName: string;
  branchKind?: string | null;
  minCard?: number;
  maxCard?: number | null;
};

async function treePost(body: Record<string, unknown>): Promise<void> {
  const res = await fetch("/api/portal/meta-tree", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const payload = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(payload.error ?? `Tree update failed (${res.status})`);
  }
}

async function fetchChildTypes(treeClassName: string, parentObjId: number | null): Promise<TreeNodeTypeOption[]> {
  const q = new URLSearchParams({ class: treeClassName });
  if (parentObjId != null) q.set("parentObjId", String(parentObjId));
  const res = await fetch(`/api/portal/meta-tree/child-types?${q}`, { credentials: "same-origin" });
  const body = (await res.json().catch(() => ({}))) as { types?: MetaTreeChildTypeRow[]; error?: string };
  if (!res.ok) throw new Error(body.error ?? `child types failed (${res.status})`);
  return (body.types ?? []).map((t) => ({
    typeKey: t.className,
    label: t.className,
    linkName: t.linkName,
    branchKind: t.branchKind ?? undefined,
    minCard: t.minCard,
    maxCard: t.maxCard ?? undefined,
  }));
}

function mapRow(r: MetaTreeRowDto, treeClassName: string): TreeEditorNode {
  return {
    key: String(r.objId),
    parentKey: r.parentObjId == null ? null : String(r.parentObjId),
    label: r.displayLabel || `#${r.objId}`,
    detail: r.className !== treeClassName ? r.className : undefined,
    typeKey: r.className,
  };
}

/** Meta-backed TreeDescriptor for sp_session_meta_tree_* (NavTree and other hierarchical classes). */
export function createMetaTreeDescriptor(
  treeClassName: string,
  client: PlatformBffClient,
): TreeDescriptor<TreeEditorNode> {
  const childCountByKey = new Map<string, number>();

  return {
    title: "Tree",
    noun: "node",
    async load() {
      const res = await fetch(`/api/portal/meta-tree?class=${encodeURIComponent(treeClassName)}`, {
        credentials: "same-origin",
      });
      const body = (await res.json().catch(() => ({}))) as { rows?: MetaTreeRowDto[]; error?: string };
      if (!res.ok) throw new Error(body.error ?? `failed to load tree (${res.status})`);
      childCountByKey.clear();
      for (const r of body.rows ?? []) {
        childCountByKey.set(String(r.objId), r.childCount);
      }
      return (body.rows ?? []).map((r) => mapRow(r, treeClassName));
    },
    async allowedChildren(parent) {
      const parentObjId = parent ? Number(parent.key) : null;
      const types = await fetchChildTypes(treeClassName, parentObjId);
      if (types.length === 0 && parentObjId == null) {
        return [{ typeKey: treeClassName, label: treeClassName }];
      }
      return types;
    },
    async paramSchema(node, childTypeKey) {
      const typeKey = childTypeKey ?? node?.typeKey ?? treeClassName;
      const [summary, fields, lineage] = await Promise.all([
        client.getMetaClass(typeKey),
        client.getMetaClassFields(typeKey),
        client.getMetaClassLineage(typeKey),
      ]);
      let initialDocument: Record<string, unknown> = {};
      if (node && !childTypeKey) {
        const row = await client.getMetaObject(Number(node.key));
        initialDocument = row.document ?? {};
      }
      const bundle: TreeParamSchema = {
        typeKey,
        fields,
        flattenedSchema: summary.schemaFlattenedJson,
        bundledSchema: summary.schemaBundledJson,
        lineage,
        initialDocument,
      };
      return bundle;
    },
    async add(parent, childType, position, document) {
      const { objId } = await client.createMetaObject(childType.typeKey, document);
      await treePost({
        action: "move",
        className: treeClassName,
        objId,
        parentObjId: parent ? Number(parent.key) : null,
        position,
      });
      return mapRow(
        {
          objId,
          parentObjId: parent ? Number(parent.key) : null,
          className: childType.typeKey,
          displayLabel: String(document.Caption ?? document.Name ?? document.name ?? `#${objId}`),
          childCount: 0,
        },
        treeClassName,
      );
    },
    async update(node, document) {
      const row = await client.getMetaObject(Number(node.key));
      await client.updateMetaObject(Number(node.key), { ...(row.document ?? {}), ...document });
    },
    async move(node, parentKey, position) {
      await treePost({
        action: "move",
        className: treeClassName,
        objId: Number(node.key),
        parentObjId: parentKey == null ? null : Number(parentKey),
        position,
      });
    },
    async delete(node) {
      await treePost({ action: "delete", className: treeClassName, objId: Number(node.key) });
    },
    diagramData(nodes): TreeDiagramNode[] {
      return nodes.map((n) => ({
        id: n.key,
        parentId: n.parentKey,
        label: n.label,
        detail: n.detail,
        typeKey: n.typeKey,
      }));
    },
    canDelete(node) {
      return (childCountByKey.get(node.key) ?? 0) === 0;
    },
  };
}