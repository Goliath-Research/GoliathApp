import type { MetaClassField, MetaClassLineageNode } from "@goliath/client";

/** Node in a tree-typed editor (domain-agnostic). */
export type TreeEditorNode = {
  key: string;
  parentKey: string | null;
  label: string;
  detail?: string;
  /** Type key for allowed-child rules and diagram chrome (e.g. Meta class name). */
  typeKey: string;
};

export type TreeNodeTypeOption = {
  typeKey: string;
  label: string;
  linkName?: string;
  /** Workflow branch slot (THEN, ELSE, …); also surfaced for Meta tree links when set. */
  branchKind?: string;
  minCard?: number;
  maxCard?: number | null;
};

/** Result of evaluating which child types may be added under a parent. */
export type AllowedChildrenResult = {
  types: TreeNodeTypeOption[];
  /** When `types` is empty, human-readable reason (shown on disabled Add child). */
  emptyReason?: string;
};

export function normalizeAllowedChildren(
  result: TreeNodeTypeOption[] | AllowedChildrenResult,
): AllowedChildrenResult {
  if (Array.isArray(result)) return { types: result };
  return result;
}

export type TreeParamSchema = {
  typeKey: string;
  fields: MetaClassField[];
  flattenedSchema: unknown;
  bundledSchema?: unknown;
  lineage?: MetaClassLineageNode[];
  initialDocument?: Record<string, unknown>;
  /** When set, host apps may supply a custom param form instead of SchemaPropertyGrid. */
  paramFormKey?: string;
  /** Opaque context for custom param forms (relation codes, entity codes, …). */
  paramFormContext?: Record<string, unknown>;
};

export type TreeDiagramNode = {
  id: string;
  parentId: string | null;
  label: string;
  detail?: string;
  typeKey: string;
};

/**
 * Backend-agnostic contract for tree-shaped data (Meta today; workflows/views later).
 * Host apps provide a descriptor; TreeEditor / TreeDiagram stay domain-free.
 */
export type TreeDescriptor<N extends TreeEditorNode = TreeEditorNode> = {
  title: string;
  noun?: string;
  load(): Promise<N[]>;
  allowedChildren(parent: N | null): Promise<TreeNodeTypeOption[] | AllowedChildrenResult>;
  paramSchema(node: N | null, childTypeKey?: string): Promise<TreeParamSchema>;
  add(
    parent: N | null,
    childType: TreeNodeTypeOption,
    position: number | null,
    document: Record<string, unknown>,
  ): Promise<N>;
  update(node: N, document: Record<string, unknown>): Promise<void>;
  move(node: N, parentKey: string | null, position: number | null): Promise<void>;
  delete(node: N): Promise<void>;
  diagramData(nodes: N[]): TreeDiagramNode[];
  canDelete?(node: N, childCount: number): boolean;
};