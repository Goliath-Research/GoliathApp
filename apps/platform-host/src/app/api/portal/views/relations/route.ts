import { NextResponse } from "next/server";
import {
  isPortalBridgeConfigured,
  portalSessionCall,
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
      `SELECT e.id AS entity_id FROM portal.semantic_entity e WHERE e.namespace = $2 AND e.code = $3 LIMIT 1`,
      [namespace, code],
    );
    const entityId = entityRows[0]?.entity_id;
    if (!entityId) {
      return withSessionCookie(NextResponse.json({ relations: [] }), token);
    }
    const relRows = await portalSessionCall(
      token,
      `SELECT code, display_name, cardinality, target_namespace, target_entity_code
       FROM portal.sp_session_list_semantic_relations($1, $2::int)
       WHERE source_entity_id = $2::int`,
      [entityId],
    );
    const relations = relRows.map((r) => ({
      code: String(r.code),
      displayName: String(r.display_name ?? r.code),
      cardinality: String(r.cardinality),
      targetEntityCode: `${r.target_namespace}.${r.target_entity_code}`,
    }));
    return withSessionCookie(NextResponse.json({ relations }), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}