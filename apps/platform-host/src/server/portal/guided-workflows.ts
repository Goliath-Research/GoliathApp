import "server-only";

import {
  findRestrictedWriteKeys,
  isPlatformSemanticNamespace,
  sanitizeRealtimePayload,
  type SemanticAttributeMeta,
} from "@goliath/platform-ui";
import {
  PortalForbiddenError,
  PortalMetaValidationError,
  PortalSessionDeniedError,
  portalSessionAdvanceGuidedWorkflowStep,
  portalSessionGenerateGuidedWorkflow,
  portalSessionGetGuidedWorkflowInstance,
  portalSessionResolve,
  portalSessionStartGuidedWorkflow,
  type GeneratedGuidedWorkflowRecord,
  type GuidedWorkflowInstanceRecord,
  type GuidedWorkflowStepAdvanceResult,
  type StartedGuidedWorkflowRecord,
} from "./bridge";
import { semanticListAttributes, semanticListEntities } from "./exograph";
import { assertGlobalAdminAuthorized } from "./semantic-ui";

async function loadEntityAttributesForGuard(
  sessionToken: string,
  namespace: string,
  entityCode: string,
): Promise<SemanticAttributeMeta[]> {
  try {
    const { entities } = await semanticListEntities(sessionToken);
    const match = entities.find(
      (e) => e.namespace === namespace && e.code === entityCode,
    );
    if (!match) return [];
    const { attributes } = await semanticListAttributes(sessionToken, match.id);
    return attributes;
  } catch {
    return [];
  }
}

async function assertGuidedWorkflowAuthorized(
  sessionToken: string,
  namespace: string,
): Promise<void> {
  const session = await portalSessionResolve(sessionToken);
  if (!session || session.revoked) {
    throw new PortalSessionDeniedError("session denied");
  }
  if (!session.activeRoleId && session.userId !== 1) {
    throw new PortalForbiddenError("an active role is required to run guided workflows");
  }
  if (isPlatformSemanticNamespace(namespace)) {
    await assertGlobalAdminAuthorized(sessionToken);
  }
}

function assertNoRestrictedWrites(
  payload: Record<string, unknown>,
  attributes: readonly SemanticAttributeMeta[],
): void {
  const restrictedHits = findRestrictedWriteKeys(payload, attributes);
  if (restrictedHits.length > 0) {
    throw new PortalForbiddenError(
      `restricted fields cannot be submitted in plaintext: ${restrictedHits.join(", ")}`,
    );
  }
}

export async function generateGuidedWorkflowGuarded(
  sessionToken: string,
  input: {
    namespace: string;
    entityCode: string;
    recordId?: string | null;
    maxDepth?: number;
    includeActions?: boolean;
  },
): Promise<GeneratedGuidedWorkflowRecord> {
  const namespace = input.namespace.trim();
  const entityCode = input.entityCode.trim();
  if (!namespace || !entityCode) {
    throw new PortalMetaValidationError("namespace and entityCode are required");
  }
  const maxDepth =
    input.maxDepth !== undefined
      ? Math.max(1, Math.min(6, Math.trunc(Number(input.maxDepth))))
      : 3;
  if (!Number.isFinite(maxDepth)) {
    throw new PortalMetaValidationError("maxDepth must be an integer between 1 and 6");
  }

  await assertGuidedWorkflowAuthorized(sessionToken, namespace);
  return portalSessionGenerateGuidedWorkflow(sessionToken, {
    namespace,
    entityCode,
    recordId: input.recordId ?? null,
    maxDepth,
    includeActions: input.includeActions ?? true,
  });
}

export async function startGuidedWorkflowGuarded(
  sessionToken: string,
  input: {
    namespace: string;
    entityCode: string;
    recordId?: string | null;
    maxDepth?: number;
    initialContext?: Record<string, unknown>;
  },
): Promise<StartedGuidedWorkflowRecord> {
  const namespace = input.namespace.trim();
  const entityCode = input.entityCode.trim();
  if (!namespace || !entityCode) {
    throw new PortalMetaValidationError("namespace and entityCode are required");
  }
  const maxDepth =
    input.maxDepth !== undefined
      ? Math.max(1, Math.min(6, Math.trunc(Number(input.maxDepth))))
      : 3;

  await assertGuidedWorkflowAuthorized(sessionToken, namespace);
  const attributes = await loadEntityAttributesForGuard(sessionToken, namespace, entityCode);
  const initialContext = input.initialContext ?? {};
  assertNoRestrictedWrites(initialContext, attributes);

  return portalSessionStartGuidedWorkflow(sessionToken, {
    namespace,
    entityCode,
    recordId: input.recordId ?? null,
    maxDepth,
    initialContext,
  });
}

export async function getGuidedWorkflowInstanceGuarded(
  sessionToken: string,
  workflowInstanceId: number,
): Promise<GuidedWorkflowInstanceRecord> {
  if (!Number.isInteger(workflowInstanceId) || workflowInstanceId <= 0) {
    throw new PortalMetaValidationError("workflowInstanceId must be a positive integer");
  }
  const session = await portalSessionResolve(sessionToken);
  if (!session || session.revoked) {
    throw new PortalSessionDeniedError("session denied");
  }
  const instance = await portalSessionGetGuidedWorkflowInstance(sessionToken, workflowInstanceId);
  if (isPlatformSemanticNamespace(instance.entityNamespace)) {
    await assertGlobalAdminAuthorized(sessionToken);
  }
  const attributes = await loadEntityAttributesForGuard(
    sessionToken,
    instance.entityNamespace,
    instance.entityCode,
  );
  return {
    ...instance,
    snapshot: sanitizeRealtimePayload(instance.snapshot, attributes) as GuidedWorkflowInstanceRecord["snapshot"],
  };
}

export async function advanceGuidedWorkflowStepGuarded(
  sessionToken: string,
  input: {
    workflowInstanceId: number;
    stepKey: string;
    payload: Record<string, unknown>;
    branchVar?: string | null;
    branchValue?: string | number | boolean | null;
    signalEventType?: string | null;
    completeWorkflow?: boolean;
  },
): Promise<GuidedWorkflowStepAdvanceResult> {
  if (!Number.isInteger(input.workflowInstanceId) || input.workflowInstanceId <= 0) {
    throw new PortalMetaValidationError("workflowInstanceId must be a positive integer");
  }
  const stepKey = input.stepKey.trim();
  if (!stepKey) {
    throw new PortalMetaValidationError("stepKey is required");
  }
  if (!input.payload || typeof input.payload !== "object" || Array.isArray(input.payload)) {
    throw new PortalMetaValidationError("payload must be a typed key-value object");
  }

  // Load current instance first to verify namespace permissions & restricted attributes
  const existing = await getGuidedWorkflowInstanceGuarded(
    sessionToken,
    input.workflowInstanceId,
  );
  const attributes = await loadEntityAttributesForGuard(
    sessionToken,
    existing.entityNamespace,
    existing.entityCode,
  );
  assertNoRestrictedWrites(input.payload, attributes);

  // Also check child items inside FOREACH submissions for G1 restricted keys
  if (Array.isArray(input.payload.items)) {
    for (const item of input.payload.items) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        assertNoRestrictedWrites(item as Record<string, unknown>, attributes);
      }
    }
  }

  const result = await portalSessionAdvanceGuidedWorkflowStep(sessionToken, {
    workflowInstanceId: input.workflowInstanceId,
    stepKey,
    payload: input.payload,
    branchVar: input.branchVar ?? null,
    branchValue: input.branchValue ?? null,
    signalEventType: input.signalEventType ?? null,
    completeWorkflow: Boolean(input.completeWorkflow),
  });

  return {
    ...result,
    snapshot: sanitizeRealtimePayload(result.snapshot, attributes) as GuidedWorkflowStepAdvanceResult["snapshot"],
  };
}
