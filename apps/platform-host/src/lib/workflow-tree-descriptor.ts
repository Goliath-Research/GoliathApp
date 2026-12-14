import type { TreeDescriptor, TreeEditorNode, TreeNodeTypeOption, TreeParamSchema } from "@goliath/platform-ui";
import type { MetaCatalogResolver } from "@goliath/platform-ui";
import {
  expandMetaChildTypes,
  fallbackChildTypes,
  filterChildTypesByCardinality,
  wfMetaClassToNodeType,
  wfNodeTypeToMetaClass,
} from "./workflow-tree-child-rules.js";
import { WORKFLOW_NODE_SCHEMA } from "./workflow-graph-schemas.js";
import { nodeParameterGridSchema } from "./workflow-graph-edit.js";
import {
  addWorkflowNode,
  deleteWorkflowNode,
  reorderSibling,
  reparentNode,
  specToWorkflowTreeNodes,
  toDiagramNodes,
  updateWorkflowNode,
} from "./workflow-tree-graph.js";

type Doc = Record<string, unknown>;

export type WorkflowTreeDescriptorOptions = {
  getSpec: () => Doc;
  setSpec: (next: Doc) => void;
  getTemplates: () => Record<string, Record<string, unknown>>;
  setTemplate: (nodeKey: string, values: Record<string, unknown>) => void;
  catalogResolver?: MetaCatalogResolver;
};

async function fetchMetaChildTypes(metaClass: string): Promise<TreeNodeTypeOption[]> {
  const q = new URLSearchParams({ class: metaClass });
  const res = await fetch(`/api/portal/meta-tree/child-types?${q}`, { credentials: "same-origin" });
  const body = (await res.json().catch(() => ({}))) as {
    types?: Array<{
      className: string;
      linkName: string;
      branchKind?: string | null;
      minCard?: number;
      maxCard?: number | null;
    }>;
    error?: string;
  };
  if (!res.ok) throw new Error(body.error ?? `child types failed (${res.status})`);
  const expanded = expandMetaChildTypes(body.types ?? []);
  const parentType = wfMetaClassToNodeType(metaClass);
  return expanded.length > 0 ? expanded : fallbackChildTypes(parentType ?? "");
}

function nodeParamSchema(node: TreeEditorNode | null, nodeType: string): TreeParamSchema {
  const props = (WORKFLOW_NODE_SCHEMA.properties ?? {}) as Record<string, unknown>;
  const subset: Record<string, unknown> = { type: "object", properties: { ...props } };
  const initial = node
    ? {
        node_key: node.key,
        node_type: node.typeKey,
      }
    : { node_type: nodeType };
  return {
    typeKey: nodeType,
    fields: [],
    flattenedSchema: subset,
    initialDocument: initial,
  };
}

export function createWorkflowTreeDescriptor(opts: WorkflowTreeDescriptorOptions): TreeDescriptor<TreeEditorNode> {
  return {
    title: "Workflow steps",
    noun: "step",
    async load() {
      return specToWorkflowTreeNodes(opts.getSpec());
    },
    async allowedChildren(parent) {
      if (parent == null) {
        return [];
      }
      const spec = opts.getSpec();
      const edgeRows = Array.isArray(spec.edges) ? (spec.edges as Record<string, unknown>[]) : [];
      const metaClass = wfNodeTypeToMetaClass(parent.typeKey);
      let types: TreeNodeTypeOption[];
      try {
        types = await fetchMetaChildTypes(metaClass);
      } catch {
        types = fallbackChildTypes(parent.typeKey);
      }
      if (types.length === 0) types = fallbackChildTypes(parent.typeKey);
      return filterChildTypesByCardinality(types, edgeRows, parent.key);
    },
    async paramSchema(node, childTypeKey) {
      const typeKey = childTypeKey ?? node?.typeKey ?? "SEQUENCE";
      if (childTypeKey && childTypeKey !== "ACTION") {
        return {
          typeKey: childTypeKey,
          fields: [],
          flattenedSchema: { type: "object", properties: {} },
          initialDocument: {},
        };
      }
      if (node?.typeKey === "ACTION" && !childTypeKey) {
        const actionName = opts.getSpec();
        const row = (Array.isArray(actionName.nodes) ? actionName.nodes : []).find(
          (n) => n && typeof n === "object" && String((n as Record<string, unknown>).node_key) === node.key,
        ) as Record<string, unknown> | undefined;
        const action = typeof row?.action_name === "string" ? row.action_name : "";
        let paramSchema: Record<string, unknown> = { type: "object", properties: {} };
        if (action) {
          const res = await fetch(`/api/portal/workflows/action-parameters?action=${encodeURIComponent(action)}`, {
            credentials: "same-origin",
          });
          const body = (await res.json()) as { schema?: Record<string, unknown> };
          if (res.ok && body.schema) paramSchema = body.schema;
        }
        const bindings = nodeParameterGridSchema(paramSchema);
        const template = opts.getTemplates()[node.key] ?? {};
        return {
          typeKey: "ACTION",
          fields: [],
          flattenedSchema: bindings,
          initialDocument: {
            values: template,
            bindings: [],
          },
        };
      }
      return nodeParamSchema(node, typeKey);
    },
    async add(parent, childType, _position, document) {
      const parentKey = parent?.key ?? null;
      if (!parentKey) throw new Error("Workflow steps are added under a parent node");
      const branch = childType.branchKind ?? "SEQUENCE";
      const nodeType = childType.typeKey;
      const fields: Record<string, unknown> = {};
      if (nodeType === "ACTION" && typeof document.action_name === "string") {
        fields.action_name = document.action_name;
      }
      let spec = opts.getSpec();
      const created = addWorkflowNode(spec, parentKey, nodeType, branch, fields);
      spec = created.doc;
      if (nodeType === "ACTION" && document.values && typeof document.values === "object") {
        opts.setTemplate(created.key, document.values as Record<string, unknown>);
      }
      const { node_key: _nk, node_type: _nt, values: _v, bindings: _b, ...rest } = document;
      if (Object.keys(rest).length > 0) {
        spec = updateWorkflowNode(spec, created.key, rest);
      }
      if (["IF", "REPEAT", "WHILE", "FOREACH"].includes(nodeType)) {
        const edgeRows = Array.isArray(spec.edges) ? (spec.edges as Record<string, unknown>[]) : [];
        const slotBranch = nodeType === "IF" ? "THEN" : "BODY";
        const hasSlot = edgeRows.some(
          (e) =>
            String(e.parent_node_key) === created.key
            && String(e.branch_kind ?? "").toUpperCase() === slotBranch,
        );
        if (!hasSlot) {
          spec = addWorkflowNode(spec, created.key, "SEQUENCE", slotBranch).doc;
        }
      }
      opts.setSpec(spec);
      const nodes = specToWorkflowTreeNodes(spec);
      return nodes.find((n) => n.key === created.key) ?? {
        key: created.key,
        parentKey,
        label: created.key,
        typeKey: nodeType,
        detail: nodeType,
      };
    },
    async update(node, document) {
      if (node.typeKey === "ACTION" && document.values && typeof document.values === "object") {
        opts.setTemplate(node.key, document.values as Record<string, unknown>);
        const patch: Record<string, unknown> = {};
        if (typeof document.action_name === "string") patch.action_name = document.action_name;
        opts.setSpec(updateWorkflowNode(opts.getSpec(), node.key, patch));
        return;
      }
      const { node_key: _nk, node_type: _nt, values: _v, bindings: _b, ...rest } = document;
      opts.setSpec(updateWorkflowNode(opts.getSpec(), node.key, rest));
    },
    async move(node, parentKey, position) {
      let spec = opts.getSpec();
      if (parentKey !== node.parentKey) {
        spec = reparentNode(spec, node.key, parentKey, "SEQUENCE");
      }
      if (position != null && parentKey === node.parentKey) {
        spec = reorderSibling(spec, node.key, position);
      }
      opts.setSpec(spec);
    },
    async delete(node) {
      opts.setSpec(deleteWorkflowNode(opts.getSpec(), node.key));
    },
    diagramData(nodes) {
      return toDiagramNodes(nodes);
    },
    canDelete(node, childCount) {
      const spec = opts.getSpec();
      const root = String(spec.root_node_key ?? "");
      return childCount === 0 && node.key !== root;
    },
  };
}