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
  setDocument: (next: ViewTreeDocument) => void;
  fetchRelations: (entityCode: string) => Promise<SemanticRelationOption[]>;
  fetchFields: (entityCode: string) => Promise<SemanticFieldOption[]>;
  fetchViewsForEntity: (entityCode: string) => Promise<ViewPickerOption[]>;
};

function entityForParent(doc: ViewTreeDocument, parent: TreeEditorNode | null): string {
  if (parent == null) return doc.tree.anchorEntityCode;
  const node = doc.tree.nodes.find((n) => n.key === parent.key);
  if (node?.kind === "relation_n1" && node.targetEntityCode) {
    return node.targetEntityCode;
  }
  return doc.tree.anchorEntityCode;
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
  if (kind === "relation_n1" || kind === "relation_1n") {
    baseProps.relationCode = { type: "string", title: "Relationship", readOnly: true };
    baseProps.targetEntityCode = { type: "string", title: "Related entity", readOnly: true };
  }
  if (kind === "relation_1n") {
    baseProps.referencedViewId = {
      type: ["integer", "null"],
      title: "Referenced view",
      description: "Leave empty to use the related class default view",
      "x-goliath-reference": { kind: "operator_view" },
    };
  }
  return {
    typeKey: kind,
    fields: [],
    flattenedSchema: { type: "object", properties: baseProps },
    initialDocument: initial,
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

      const entityCode = entityForParent(doc, parent);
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
        if (rel.cardinality === "one_to_many") {
          types.push({
            typeKey: `relation_1n:${rel.code}`,
            label: `${rel.displayName} (1:N)`,
            linkName: rel.code,
          });
        }
      }
      types.push({ typeKey: "edit_params", label: "Edit parameters", linkName: "__params__" });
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
        return paramSchemaFor("relation_1n", { relationCode: code, label: code, referencedViewId: null });
      }
      const kind = node?.typeKey ?? "anchor";
      const doc = opts.getDocument();
      const raw = node ? doc.tree.nodes.find((n) => n.key === node.key) : undefined;
      return paramSchemaFor(kind, {
        label: raw?.params?.label ?? "",
        order: raw?.params?.order,
        hidden: raw?.params?.hidden ?? false,
        attributeCode: raw?.attributeCode,
        relationCode: raw?.relationCode,
        targetEntityCode: raw?.targetEntityCode,
        referencedViewId: raw?.referencedViewId ?? null,
      });
    },
    async add(parent, childTypeKey, position, document) {
      const doc = opts.getDocument();
      if (!parent) throw new Error("Cannot add without parent");
      if (childTypeKey === "edit_params") {
        throw new Error("Use edit parameters on the selected node");
      }
      const depth = maxViewTreeStructuralDepth(doc.tree.nodes);
      if (depth >= VIEW_TREE_MAX_DEPTH) {
        throw new Error(`View tree depth limit (${VIEW_TREE_MAX_DEPTH}) reached`);
      }
      let next = doc;
      const entityCode = entityForParent(doc, parent);
      if (childTypeKey.startsWith("field:")) {
        const field = childTypeKey.slice("field:".length);
        next = addViewTreeNode(next, parent.key, "field", {
          attributeCode: field,
          params: { label: String(document.label ?? field) },
        });
      } else if (childTypeKey.startsWith("relation_n1:")) {
        const code = childTypeKey.slice("relation_n1:".length);
        const rels = await opts.fetchRelations(entityCode);
        const rel = rels.find((r) => r.code === code);
        next = addViewTreeNode(next, parent.key, "relation_n1", {
          relationCode: code,
          targetEntityCode: rel?.targetEntityCode,
          cardinality: "many_to_one",
          params: { label: rel?.displayName ?? code },
        });
      } else if (childTypeKey.startsWith("relation_1n:")) {
        const code = childTypeKey.slice("relation_1n:".length);
        const rels = await opts.fetchRelations(entityCode);
        const rel = rels.find((r) => r.code === code);
        const refId = document.referencedViewId;
        next = addViewTreeNode(next, parent.key, "relation_1n", {
          relationCode: code,
          targetEntityCode: rel?.targetEntityCode,
          cardinality: "one_to_many",
          referencedViewId: refId == null || refId === "" ? null : Number(refId),
          params: { label: rel?.displayName ?? code },
        });
      } else {
        throw new Error(`Unknown child type ${childTypeKey}`);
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
      doc = updateViewTreeNode(doc, node.key, {
        attributeCode: document.attributeCode as string | undefined,
        relationCode: document.relationCode as string | undefined,
        targetEntityCode: document.targetEntityCode as string | undefined,
        referencedViewId:
          document.referencedViewId === null || document.referencedViewId === ""
            ? null
            : Number(document.referencedViewId),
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
