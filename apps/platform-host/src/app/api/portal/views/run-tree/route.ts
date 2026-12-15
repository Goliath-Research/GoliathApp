import { NextResponse } from "next/server";
import {
  isPortalBridgeConfigured,
  portalSessionRunOperatorViewTree,
  PortalSessionDeniedError,
} from "@/server/portal/bridge";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

/** POST /api/portal/views/run-tree — compile and run a definitionVersion=2 operator view. */
export async function POST(request: Request) {
  if (!isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const body = (await request.json()) as { viewId?: number; params?: Record<string, unknown> };
    const viewId = body.viewId;
    if (!viewId || !Number.isFinite(viewId)) {
      return jsonError(400, "viewId is required");
    }
    const rows = await portalSessionRunOperatorViewTree(token, viewId, body.params ?? {});
    return withSessionCookie(NextResponse.json({ rows }), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}