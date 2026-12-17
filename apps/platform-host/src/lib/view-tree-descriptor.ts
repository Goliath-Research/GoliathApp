import type { TreeDescriptor, TreeEditorNode, TreeNodeTypeOption, TreeParamSchema } from "@goliath/platform-ui";
import {
  VIEW_TREE_MAX_DEPTH,
  type ViewTreeDocument,
  maxViewTreeStructuralDepth,
} from "./operator-view-tree";
import {
  addViewTreeNode,
  deleteViewTreeNode,
  moveViewTreeNode,
  updateViewTreeNode,
  viewTreeDiagramData,
  viewTreeToEditorNodes,
} from "./operator-view-tree-graph";
import { isOneToManyCardinality } from "./view-tree-entity-views";
import type { ViewOutputAggregation } from "./operator-view-tree";

export type SemanticRelationOption = {
  code: string;
  displayName: string;
  targetEntityCode: string;
  cardinality: string;
};

export type SemanticFieldOption = {
  field: string;
  label: string;
};

export type ViewPickerOption = {
  viewId: number;
  title: string;
  metaClassName: string | null;
  semanticRequestCode: string | null;
};

export type ViewTreeDescriptorOptions = {
  getDocument: () => ViewTreeDocument;
  /** Live anchor from the editor (semantic request / meta class), may differ from persisted tree.anchorEntityCode. */
  getAnchorEntityCode?: () => string;
  setDocument: (next: ViewTreeDocument) => void;
  fetchRelations: (entityCode: string) => Promise<SemanticRelationOption[]>;
  fetchFields: (entityCode: string) => Promise<SemanticFieldOption[]>;
  fetchViewsForEntity: (entityCode: string) => Promise<ViewPickerOption[]>;
  persistReferencedViewAggregations?: (
    viewId: number,
    patch: { outputAggregations: ViewOutputAggregation[]; displayMode: "aggregate" | "detail" },
  ) => Promise<void>;
  fetchReferencedViewParams?: (
    referencedViewId: number | null,
    targetEntityCode: string,
  ) => Promise<{ outputAggregations: ViewOutputAggregation[]; displayMode: "aggregate" | "detail" }>;
};

export const VIEW_TREE_RELATION_1N_FORM_KEY = "view_tree_relation_1n";

function entityForParent(
  doc: ViewTreeDocument,
  parent: TreeEditorNode | null,
  liveAnchor?: () => string,
): string {
  const anchor =
    liveAnchor?.() ||
    doc.tree.anchorEntityCode;
  if (parent == null) return anchor;
  const node = doc.tree.nodes.find((n) => n.key === parent.key);
  if (node?.kind === "relation_n1" && node.targetEntityCode) {
    return node.targetEntityCode;
  }
  if (node?.kind === "anchor") {
    return anchor;
  }
  return anchor;
}

function paramSchemaFor(kind: string, initial: Record<string, unknown>): TreeParamSchema {
  const baseProps: Record<string, unknown> = {
    label: { type: "string", title: "Label" },
    order: { type: "integer", title: "Order" },
    hidden: { type: "boolean", title: "Hidden" },
  };
  if (kind === "field") {
    baseProps.attributeCode = { type: "string", title: "Field", readOnly: true };
  }
  return {
    typeKey: kind,
    fields: [],
    flattenedSchema: { type: "object", properties: baseProps },
    initialDocument: initial,
  };
}

async function resolveRelation(
  opts: ViewTreeDescriptorOptions,
  entityCode: string,
  code: string,
): Promise<SemanticRelationOption | undefined> {
  const rels = await opts.fetchRelations(entityCode);
  return rels.find((r) => r.code === code);
}

function relation1nParamSchema(
  rel: SemanticRelationOption | undefined,
  label: string,
  document: Record<string, unknown>,
  childFields: SemanticFieldOption[],
): TreeParamSchema {
  return {
    typeKey: "relation_1n",
    paramFormKey: VIEW_TREE_RELATION_1N_FORM_KEY,
    paramFormContext: {
      targetEntityCode: rel?.targetEntityCode ?? "",
      relationCode: rel?.code ?? "",
      relationLabel: rel?.displayName ?? label,
      childFields,
    },
    fields: [],
    flattenedSchema: { type: "object", properties: {} },
    initialDocument: {
      label: document.label ?? rel?.displayName ?? label,
      referencedViewId: document.referencedViewId ?? null,
      displayMode: document.displayMode === "detail" ? "detail" : "aggregate",
      outputAggregations: Array.isArray(document.outputAggregations) ? document.outputAggregations : [],
      relationCode: rel?.code,
      targetEntityCode: rel?.targetEntityCode,
    },
  };
}

export function createViewTreeDescriptor(opts: ViewTreeDescriptorOptions): TreeDescriptor<TreeEditorNode> {
  return {
    title: "View structure",
    noun: "node",
    async load() {
      return viewTreeToEditorNodes(opts.getDocument());
    },
    async allowedChildren(parent) {
      if (parent == null) return [];
      const doc = opts.getDocument();
      const parentNode = doc.tree.nodes.find((n) => n.key === parent.key);
      if (!parentNode) return [];
      if (parentNode.kind === "field" || parentNode.kind === "relation_1n") return [];

      const entityCode = entityForParent(doc, parent, opts.getAnchorEntityCode);
      const [relations, fields] = await Promise.all([
        opts.fetchRelations(entityCode),
        opts.fetchFields(entityCode),
      ]);
      const types: TreeNodeTypeOption[] = [];
      for (const f of fields) {
        types.push({
          typeKey: `field:${f.field}`,
          label: f.label,
          linkName: "field",
        });
      }
      for (const rel of relations) {
        if (rel.cardinality === "many_to_one" || rel.cardinality === "one_to_one") {
          types.push({
            typeKey: `relation_n1:${rel.code}`,
            label: `${rel.displayName} (N:1)`,
            linkName: rel.code,
          });
        }
        if (isOneToManyCardinality(rel.cardinality)) {
          types.push({
            typeKey: `relation_1n:${rel.code}`,
            label: `${rel.displayName} (1:N)`,
            linkName: rel.code,
          });
        }
      }
      return types;
    },
    async paramSchema(node, childTypeKey) {
      if (childTypeKey?.startsWith("field:")) {
        const field = childTypeKey.slice("field:".length);
        return paramSchemaFor("field", { attributeCode: field, label: field });
      }
      if (childTypeKey?.startsWith("relation_n1:")) {
        const code = childTypeKey.slice("relation_n1:".length);
        return paramSchemaFor("relation_n1", { relationCode: code, label: code });
      }
      if (childTypeKey?.startsWith("relation_1n:")) {
        const code = childTypeKey.slice("relation_1n:".length);
        const entityCode = entityForParent(opts.getDocument(), node, opts.getAnchorEntityCode);
        const rel = await resolveRelation(opts, entityCode, code);
        const childFields = rel?.targetEntityCode ? await opts.fetchFields(rel.targetEntityCode) : [];
        return relation1nParamSchema(rel, code, { referencedViewId: null, label: rel?.displayName ?? code }, childFields);
      }
      const kind = node?.typeKey ?? "anchor";
      const doc = opts.getDocument();
      const raw = node ? doc.tree.nodes.find((n) => n.key === node.key) : undefined;
      if (raw?.kind === "relation_1n") {
        const entityCode = entityForParent(doc, node, opts.getAnchorEntityCode);
        const rel = raw.relationCode
          ? await resolveRelation(opts, entityCode, raw.relationCode)
          : undefined;
        const targetEntity = rel?.targetEntityCode ?? raw.targetEntityCode ?? "";
        const refParams = opts.fetchReferencedViewParams
          ? await opts.fetchReferencedViewParams(raw.referencedViewId ?? null, targetEntity)
          : { outputAggregations: [], displayMode: "aggregate" as const };
        const childFields = targetEntity ? await opts.fetchFields(targetEntity) : [];
        return relation1nParamSchema(
          rel,
          raw.relationCode ?? "relation",
          {
            label: raw.params?.label ?? "",
            referencedViewId: raw.referencedViewId ?? null,
            displayMode: refParams.displayMode,
            outputAggregations: refParams.outputAggregations,
          },
          childFields,
        );
      }
      return paramSchemaFor(kind, {
        label: raw?.params?.label ?? "",
        order: raw?.params?.order,
        hidden: raw?.params?.hidden ?? false,
        attributeCode: raw?.attributeCode,
      });
    },
    async add(parent, childType, position, document) {
      const doc = opts.getDocument();
      if (!parent) throw new Error("Cannot add without parent");
      const typeKey = childType.typeKey;
      const depth = maxViewTreeStructuralDepth(doc.tree.nodes);
      if (depth >= VIEW_TREE_MAX_DEPTH) {
        throw new Error(`View tree depth limit (${VIEW_TREE_MAX_DEPTH}) reached`);
      }
      let next = doc;
      const entityCode = entityForParent(doc, parent, opts.getAnchorEntityCode);
      if (typeKey.startsWith("field:")) {
        const field = typeKey.slice("field:".length);
        next = addViewTreeNode(next, parent.key, "field", {
          attributeCode: field,
          params: { label: String(document.label ?? field) },
        });
      } else if (typeKey.startsWith("relation_n1:")) {
        const code = typeKey.slice("relation_n1:".length);
        const rels = await opts.fetchRelations(entityCode);
        const rel = rels.find((r) => r.code === code);
        next = addViewTreeNode(next, parent.key, "relation_n1", {
          relationCode: code,
          targetEntityCode: rel?.targetEntityCode,
          cardinality: "many_to_one",
          params: { label: rel?.displayName ?? code },
        });
      } else if (typeKey.startsWith("relation_1n:")) {
        const code = typeKey.slice("relation_1n:".length);
        const rel = await resolveRelation(opts, entityCode, code);
        const refId = document.referencedViewId;
        const persistId =
          typeof document.persistAggregationsViewId === "number"
            ? document.persistAggregationsViewId
            : refId == null || refId === ""
              ? null
              : Number(refId);
        const displayMode = document.displayMode === "detail" ? "detail" : "aggregate";
        const aggs = Array.isArray(document.outputAggregations)
          ? (document.outputAggregations as ViewOutputAggregation[])
          : [];
        if (opts.persistReferencedViewAggregations && persistId != null && displayMode === "aggregate") {
          await opts.persistReferencedViewAggregations(persistId, {
            outputAggregations: aggs,
            displayMode,
          });
        }
        next = addViewTreeNode(next, parent.key, "relation_1n", {
          relationCode: code,
          targetEntityCode: rel?.targetEntityCode,
          cardinality: rel?.cardinality === "many_to_many" ? "one_to_many" : "one_to_many",
          referencedViewId: refId == null || refId === "" ? null : Number(refId),
          params: { label: String(document.label ?? rel?.displayName ?? code) },
        });
      } else {
        throw new Error(`Unknown child type ${typeKey}`);
      }
      if (position != null && next.tree.nodes.length > 0) {
        const added = next.tree.nodes[next.tree.nodes.length - 1];
        next = moveViewTreeNode(next, added.key, parent.key, position);
      }
      opts.setDocument(next);
      const nodes = viewTreeToEditorNodes(next);
      return nodes.find((n) => n.key === next.tree.nodes[next.tree.nodes.length - 1].key) ?? nodes[0];
    },
    async update(node, document) {
      let doc = opts.getDocument();
      const raw = doc.tree.nodes.find((n) => n.key === node.key);
      if (raw?.kind === "relation_1n") {
        const refId =
          document.referencedViewId === null || document.referencedViewId === ""
            ? null
            : Number(document.referencedViewId);
        const persistId =
          typeof document.persistAggregationsViewId === "number"
            ? document.persistAggregationsViewId
            : refId;
        const displayMode = document.displayMode === "detail" ? "detail" : "aggregate";
        const aggs = Array.isArray(document.outputAggregations)
          ? (document.outputAggregations as ViewOutputAggregation[])
          : [];
        if (opts.persistReferencedViewAggregations && persistId != null && displayMode === "aggregate") {
          await opts.persistReferencedViewAggregations(persistId, {
            outputAggregations: aggs,
            displayMode,
          });
        }
        doc = updateViewTreeNode(doc, node.key, {
          referencedViewId: refId,
          params: { label: document.label as string | undefined },
        });
        opts.setDocument(doc);
        return;
      }
      doc = updateViewTreeNode(doc, node.key, {
        attributeCode: document.attributeCode as string | undefined,
        params: {
          label: document.label as string | undefined,
          order: document.order as number | undefined,
          hidden: document.hidden as boolean | undefined,
        },
      });
      opts.setDocument(doc);
    },
    async move(node, parentKey, position) {
      const doc = moveViewTreeNode(opts.getDocument(), node.key, parentKey, position);
      opts.setDocument(doc);
    },
    async delete(node) {
      if (node.parentKey == null) throw new Error("Cannot delete anchor root");
      opts.setDocument(deleteViewTreeNode(opts.getDocument(), node.key));
    },
    diagramData(nodes) {
      return viewTreeDiagramData(nodes);
    },
    canDelete(node, childCount) {
      return node.parentKey != null && childCount === 0;
    },
  };
}
