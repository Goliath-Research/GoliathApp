import { NextResponse } from "next/server";
import {
  isPortalBridgeConfigured,
  portalSessionCall,
  portalSessionSemanticRelations,
  PortalSessionDeniedError,
} from "@/server/portal/bridge";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

/** GET /api/portal/views/relations?entityCode=inv.item — semantic relations for view tree menus. */
export async function GET(request: Request) {
  if (!isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const url = new URL(request.url);
    const entityCode = (url.searchParams.get("entityCode") ?? "").trim();
    if (!entityCode || !entityCode.includes(".")) {
      return jsonError(400, "entityCode must be namespace.code");
    }
    const [namespace, code] = entityCode.split(".", 2);
    const entityRows = await portalSessionCall(
      token,
      `SELECT e.id AS entity_id
       FROM portal.semantic_entity e
       WHERE ($1::text IS NOT NULL)
         AND e.namespace = $2::text
         AND e.code = $3::text
       LIMIT 1`,
      [namespace, code],
    );
    const rawEntityId = entityRows[0]?.entity_id;
    const entityId = rawEntityId == null ? null : Number(rawEntityId);
    if (!entityId || !Number.isInteger(entityId)) {
      return withSessionCookie(NextResponse.json({ relations: [] }), token);
    }
    const relRows = await portalSessionSemanticRelations(token, entityId);
    const relations = relRows
      .filter((r) => r.sourceEntityId === entityId)
      .map((r) => ({
        code: r.code,
        displayName: r.displayName,
        cardinality: r.cardinality,
        targetEntityCode: `${r.targetNamespace}.${r.targetEntityCode}`,
      }));
    return withSessionCookie(NextResponse.json({ relations }), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}