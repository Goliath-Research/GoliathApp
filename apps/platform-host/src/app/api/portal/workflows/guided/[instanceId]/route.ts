import { NextResponse } from "next/server";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { isPortalBridgeConfigured, PortalSessionDeniedError } from "@/server/portal/bridge";
import { getGuidedWorkflowInstanceGuarded } from "@/server/portal/guided-workflows";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

export const dynamic = "force-dynamic";

/**
 * GET /api/portal/workflows/guided/[instanceId]
 * Loads the guided workflow plan and redacted realtime snapshot for a workflow instance.
 */
export async function GET(
  _request: Request,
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
    const data = await getGuidedWorkflowInstanceGuarded(token, numericId);
    return withSessionCookie(NextResponse.json(data), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}
