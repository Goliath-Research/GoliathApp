import { NextResponse } from "next/server";
import {
  isPortalBridgeConfigured,
  PortalSessionDeniedError,
} from "@/server/portal/bridge";
import { isExographConfigured } from "@/server/portal/exograph";
import { invokeSemanticMethodGuarded } from "@/server/portal/semantic-ui";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

export const dynamic = "force-dynamic";

/**
 * POST /api/portal/semantic/methods/invoke
 * Invokes a `Meta.Methods` / `portal.semantic_action_binding` action with typed parameters,
 * active-role permission checks, G1 restricted-field protection, and structured GS400–GS428 errors.
 */
export async function POST(request: Request) {
  if (!isExographConfigured() && !isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const body = (await request.json()) as {
      actionName?: string;
      entityId?: number | null;
      namespace?: string | null;
      recordId?: string | null;
      params?: Record<string, unknown>;
    };
    const actionName = String(body.actionName ?? "").trim();
    if (!actionName) {
      return jsonError(400, "actionName is required");
    }
    if (body.params !== undefined && (typeof body.params !== "object" || body.params === null || Array.isArray(body.params))) {
      return jsonError(400, "params must be a typed parameter object");
    }
    const { result, source } = await invokeSemanticMethodGuarded(token, {
      actionName,
      entityId: body.entityId ?? null,
      namespace: body.namespace ?? null,
      recordId: body.recordId ?? null,
      params: body.params ?? {},
    });
    return withSessionCookie(NextResponse.json({ result, source }), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}
