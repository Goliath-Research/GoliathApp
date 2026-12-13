import { NextResponse } from "next/server";
import {
  isPortalBridgeConfigured,
  PortalSessionDeniedError,
} from "@/server/portal/bridge";
import { isExographConfigured } from "@/server/portal/exograph";
import {
  loadSemanticEntityDetail,
  updateSemanticEntityRecordByKey,
} from "@/server/portal/semantic-ui";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

export const dynamic = "force-dynamic";

/**
 * GET /api/portal/semantic/entities/[namespace]/[entity]/[id]
 * Returns a single record (with G1 restricted fields redacted), typed attributes,
 * outgoing/incoming traversed relation panels, and entity-bound Meta.Methods.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ namespace: string; entity: string; id: string }> },
) {
  if (!isExographConfigured() && !isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const { namespace, entity, id } = await context.params;
    const detail = await loadSemanticEntityDetail(
      token,
      decodeURIComponent(namespace),
      decodeURIComponent(entity),
      decodeURIComponent(id),
    );
    return withSessionCookie(NextResponse.json(detail), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}

/**
 * PATCH /api/portal/semantic/entities/[namespace]/[entity]/[id]
 * Updates a record by ID with Global Admin gating and G1 restricted-field protection.
 */
export async function PATCH(
  request: Request,
  context: { params: Promise<{ namespace: string; entity: string; id: string }> },
) {
  if (!isExographConfigured() && !isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const { namespace, entity, id } = await context.params;
    const recordId = decodeURIComponent(id).trim();
    if (!recordId) {
      return jsonError(400, "record id is required");
    }
    const body = (await request.json()) as { document?: Record<string, unknown> };
    if (!body.document || typeof body.document !== "object" || Array.isArray(body.document)) {
      return jsonError(400, "document object is required");
    }
    const updated = await updateSemanticEntityRecordByKey(
      token,
      decodeURIComponent(namespace),
      decodeURIComponent(entity),
      recordId,
      body.document,
    );
    return withSessionCookie(NextResponse.json(updated), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}
