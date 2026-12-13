import { NextResponse } from "next/server";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { isPortalBridgeConfigured, PortalSessionDeniedError } from "@/server/portal/bridge";
import { generateGuidedWorkflowGuarded } from "@/server/portal/guided-workflows";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

export const dynamic = "force-dynamic";

/**
 * POST /api/portal/workflows/guided/generate
 * Deterministically generates (or reuses) a branching guided workflow definition for any semantic entity.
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
      includeActions?: boolean;
    };
    const result = await generateGuidedWorkflowGuarded(token, {
      namespace: String(body.namespace ?? ""),
      entityCode: String(body.entityCode ?? ""),
      recordId: body.recordId != null ? String(body.recordId) : null,
      maxDepth: body.maxDepth !== undefined ? Number(body.maxDepth) : undefined,
      includeActions: body.includeActions ?? true,
    });
    return withSessionCookie(NextResponse.json(result, { status: result.reused ? 200 : 201 }), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}
