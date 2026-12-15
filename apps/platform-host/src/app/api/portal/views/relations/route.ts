import { NextResponse } from "next/server";
import { isPortalBridgeConfigured, PortalSessionDeniedError } from "@/server/portal/bridge";
import { semanticListEntities, semanticListRelations } from "@/server/portal/exograph";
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
    const { entities } = await semanticListEntities(token);
    const entity = entities.find((e) => e.namespace === namespace && e.code === code);
    if (!entity) {
      return withSessionCookie(NextResponse.json({ relations: [] }), token);
    }
    const { relations: relRows } = await semanticListRelations(token, entity.id);
    const relations = relRows
      .filter((r) => r.sourceEntityId === entity.id)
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