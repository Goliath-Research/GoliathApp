import { NextResponse } from "next/server";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { isPortalBridgeConfigured, PortalSessionDeniedError } from "@/server/portal/bridge";
import { advanceGuidedWorkflowStepGuarded } from "@/server/portal/guided-workflows";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

export const dynamic = "force-dynamic";

/**
 * POST /api/portal/workflows/guided/[instanceId]/step
 * Advances a guided workflow step with typed values, branch choices, FOREACH items, or WAIT_EVENT signals.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ instanceId: string }> },
) {
  if (!isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const { instanceId } = await context.params;
    const numericId = Number.parseInt(instanceId, 10);
    if (!Number.isFinite(numericId) || numericId <= 0) {
      return jsonError(400, "instanceId must be a positive integer");
    }
    const body = (await request.json()) as {
      stepKey?: string;
      payload?: Record<string, unknown>;
      branchVar?: string | null;
      branchValue?: string | number | boolean | null;
      signalEventType?: string | null;
      completeWorkflow?: boolean;
    };
    if (
      body.payload !== undefined &&
      (typeof body.payload !== "object" || body.payload === null || Array.isArray(body.payload))
    ) {
      return jsonError(400, "payload must be a typed key-value object");
    }
    const result = await advanceGuidedWorkflowStepGuarded(token, {
      workflowInstanceId: numericId,
      stepKey: String(body.stepKey ?? ""),
      payload: body.payload ?? {},
      branchVar: body.branchVar ?? null,
      branchValue: body.branchValue ?? null,
      signalEventType: body.signalEventType ?? null,
      completeWorkflow: Boolean(body.completeWorkflow),
    });
    return withSessionCookie(NextResponse.json(result), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}
