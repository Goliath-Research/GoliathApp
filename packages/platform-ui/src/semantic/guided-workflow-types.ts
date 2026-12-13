/**
 * Shared Semantic UI Phase 3 types for Auto-Generated Branching Guided Workflows,
 * SSE Real-Time Streams, and Entity-Bound `platform/Dashboard` Templates.
 * 100% child-app agnostic.
 */

import {
  isRestrictedSensitivity,
  type SemanticAttributeMeta,
  type SemanticAttributeRole,
  type SemanticAttributeSensitivity,
  type SemanticJsonType,
} from "./types.js";

export type GuidedWorkflowStepKind =
  | "entity_form"
  | "relation_link"
  | "branch_if"
  | "branch_switch"
  | "foreach_children"
  | "action_invoke"
  | "wait_event";

export type GuidedWorkflowBranchOption = {
  optionKey: string;
  label: string;
  caseValue: number;
  nodeKey: string;
  actionName?: string | null;
  targetEntity?: string | null;
  transitionCode?: string | null;
  description?: string;
  stepUpRequired?: boolean;
};

export type GuidedWorkflowStepAttribute = {
  code: string;
  columnName: string;
  jsonType: SemanticJsonType;
  role: SemanticAttributeRole;
  sensitivity: SemanticAttributeSensitivity;
  required?: boolean;
  displayName?: string;
  referenceEntity?: string | null;
  enumValues?: string[];
};

export type GuidedWorkflowStep = {
  stepKey: string;
  nodeKey: string;
  stepKind: GuidedWorkflowStepKind;
  title: string;
  description: string;
  entityNamespace: string;
  entityCode: string;
  depth: number;
  required: boolean;
  relationCode?: string | null;
  cardinality?: string | null;
  navigationRole?: string | null;
  isHierarchical?: boolean;
  sourceAttributeCode?: string | null;
  targetAttributeCode?: string | null;
  targetEntity?: string | null;
  attributes: GuidedWorkflowStepAttribute[];
  branches: GuidedWorkflowBranchOption[];
  branchVar?: string | null;
  collectionVar?: string | null;
  actionName?: string | null;
  methodName?: string | null;
  paramsSchema?: Record<string, unknown>;
  stepUpRequired?: boolean;
  waitEventType?: string | null;
  waitCorrelationVar?: string | null;
};

export type GuidedWorkflowPlan = {
  workflowName: string;
  entityNamespace: string;
  entityCode: string;
  entityDisplayName: string;
  recordId: string | null;
  maxDepth: number;
  specHash: string;
  cyclesAvoided: number;
  restrictedAttributesOmitted: number;
  filteredActionsCount: number;
  steps: GuidedWorkflowStep[];
};

export type WorkflowNodeExecutionView = {
  nodeExecutionId: number;
  nodeKey: string;
  nodeType: string;
  actionName: string | null;
  waitEventType: string | null;
  status: string;
  resultCode: number | null;
  attemptNo: number;
  iterationNo: number;
  parentNodeExecutionId: number | null;
  startedAtUtc: string | null;
  endedAtUtc: string | null;
  errorMessage: string | null;
  outputJson: Record<string, unknown> | null;
};

export type WorkflowRealtimeSnapshot = {
  workflowInstanceId: number;
  workflowVersionId: number;
  workflowDefId: number;
  workflowDefName: string;
  version: string;
  status: string;
  startedAtUtc: string | null;
  completedAtUtc: string | null;
  scopeId: number | null;
  entityNamespace: string | null;
  entityCode: string | null;
  recordId: string | null;
  snapshotAtUtc: string;
  nodes: WorkflowNodeExecutionView[];
  variables: Array<{
    scopeNodeExecutionId: number;
    name: string;
    value: unknown;
    updatedAtUtc: string | null;
  }>;
};

export type GuidedWorkflowInstancePayload = {
  workflowDefId?: number;
  workflowVersionId?: number;
  workflowInstanceId: number;
  workflowName?: string;
  specHash?: string;
  reused?: boolean;
  plan: GuidedWorkflowPlan;
  snapshot: WorkflowRealtimeSnapshot;
};

export type PortalSseConnectionMode = "connecting" | "sse" | "polling" | "disconnected";

export type EntityDashboardRefreshMode = "sse" | "poll";

export type EntityDashboardVisibility = "scope" | "organization" | "private";

export type EntityDashboardTemplateConfig = {
  objId: number | null;
  templateKey: string;
  label: string;
  description: string;
  entityNamespace: string;
  entityCode: string;
  stateAttributeCode: string | null;
  resultsRelationCode: string | null;
  refreshMode: EntityDashboardRefreshMode;
  showCountsByState: boolean;
  showRecentRuns: boolean;
  showLiveMonitor: boolean;
  showResultsPanel: boolean;
  maxRows: number;
  visibility: EntityDashboardVisibility;
  updatedAtUtc?: string | null;
};

export type EntityStateCountBucket = {
  stateValue: string;
  count: number;
};

export type EntityWorkflowRunSummary = {
  workflowInstanceId: number;
  workflowDefName: string;
  version: string;
  status: string;
  recordId: string | null;
  startedAtUtc: string | null;
  completedAtUtc: string | null;
  totalNodes: number;
  completedNodes: number;
  activeNodeKey: string | null;
  activeNodeType: string | null;
};

export type EntityDashboardData = {
  entityId: number;
  namespace: string;
  entityCode: string;
  displayName: string;
  stateAttributeCode: string | null;
  resultsRelationCode: string | null;
  countsByState: EntityStateCountBucket[];
  totalRecords: number;
  recentRuns: EntityWorkflowRunSummary[];
  liveRuns: EntityWorkflowRunSummary[];
  resultsPanel: {
    relationCode: string | null;
    relationDisplayName: string | null;
    targetNamespace: string | null;
    targetEntityCode: string | null;
    attributes: SemanticAttributeMeta[];
    rows: Record<string, unknown>[];
  };
  templates: EntityDashboardTemplateConfig[];
  activeTemplate: EntityDashboardTemplateConfig;
  restrictedCount: number;
  canManageTemplates: boolean;
  generatedAtUtc: string;
};

const SECRET_KEY_RE =
  /(credential|password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|connection[_-]?string|authorization)/i;

/**
 * Deeply strip G1 `'restricted'` attribute keys and redact secret-looking keys from any
 * payload before emitting over SSE or rendering in dashboards/workflows.
 */
export function sanitizeRealtimePayload(
  value: unknown,
  attributes: readonly SemanticAttributeMeta[] = [],
): unknown {
  const restrictedKeys = new Set<string>();
  for (const attr of attributes) {
    if (isRestrictedSensitivity(attr.sensitivity)) {
      restrictedKeys.add(attr.code);
      restrictedKeys.add(attr.columnName);
    }
  }

  const walk = (node: unknown): unknown => {
    if (node === null || node === undefined) return node;
    if (Array.isArray(node)) {
      return node.map((item) => walk(item));
    }
    if (typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (restrictedKeys.has(k)) {
          continue;
        }
        if (SECRET_KEY_RE.test(k)) {
          out[k] = "[redacted]";
        } else {
          out[k] = walk(v);
        }
      }
      return out;
    }
    return node;
  };

  return walk(value);
}

/** Convert step attribute descriptors into `SemanticAttributeMeta[]` while stripping G1 `'restricted'`. */
export function stepAttributesToSemanticMeta(
  attrs: readonly GuidedWorkflowStepAttribute[],
  entityId = 0,
): SemanticAttributeMeta[] {
  return attrs
    .filter((a) => !isRestrictedSensitivity(a.sensitivity))
    .map((a, idx) => ({
      id: idx + 1,
      entityId,
      code: a.code,
      columnName: a.columnName,
      jsonType: a.jsonType,
      role: a.role,
      filterableOps: [],
      sensitivity: a.sensitivity,
      required: a.required,
      displayName: a.displayName,
      referenceEntity: a.referenceEntity ?? null,
      enumValues: a.enumValues,
    }));
}
