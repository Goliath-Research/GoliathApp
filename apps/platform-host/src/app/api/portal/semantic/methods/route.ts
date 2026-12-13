import { NextResponse } from "next/server";
import {
  isPortalBridgeConfigured,
  PortalSessionDeniedError,
} from "@/server/portal/bridge";
import {
  isExographConfigured,
  semanticListActionBindings,
} from "@/server/portal/exograph";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

export const dynamic = "force-dynamic";

/**
 * GET /api/portal/semantic/methods?entityId=<id>
 * Lists entity-bound or global `Meta.Methods` / `portal.semantic_action_binding` actions
 * with typed parameter metadata.
 */
export async function GET(request: Request) {
  if (!isExographConfigured() && !isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const url = new URL(request.url);
    const rawEntityId = url.searchParams.get("entityId");
    let entityId: number | null = null;
    if (rawEntityId !== null && rawEntityId.trim() !== "") {
      const parsed = Number(rawEntityId);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        return jsonError(400, "entityId must be a positive integer");
      }
      entityId = parsed;
    }
    const { methods, source } = await semanticListActionBindings(token, entityId);
    return withSessionCookie(NextResponse.json({ methods, source }), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}
