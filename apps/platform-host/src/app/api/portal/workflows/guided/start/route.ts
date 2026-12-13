import { NextResponse } from "next/server";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { isPortalBridgeConfigured, PortalSessionDeniedError } from "@/server/portal/bridge";
import { startGuidedWorkflowGuarded } from "@/server/portal/guided-workflows";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

export const dynamic = "force-dynamic";

/**
 * POST /api/portal/workflows/guided/start
 * Generates (if needed) and starts an interactive guided workflow instance for any semantic entity.
 */
export async function POST(request: Request) {
  if (!isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const body = (await request.json()) as {
      namespace?: string;
      entityCode?: string;
      recordId?: string | null;
      maxDepth?: number;
      initialContext?: Record<string, unknown>;
    };
    if (
      body.initialContext !== undefined &&
      (typeof body.initialContext !== "object" ||
        body.initialContext === null ||
        Array.isArray(body.initialContext))
    ) {
      return jsonError(400, "initialContext must be a typed key-value object");
    }
    const result = await startGuidedWorkflowGuarded(token, {
      namespace: String(body.namespace ?? ""),
      entityCode: String(body.entityCode ?? ""),
      recordId: body.recordId != null ? String(body.recordId) : null,
      maxDepth: body.maxDepth !== undefined ? Number(body.maxDepth) : undefined,
      initialContext: body.initialContext ?? {},
    });
    return withSessionCookie(NextResponse.json(result, { status: 201 }), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}
