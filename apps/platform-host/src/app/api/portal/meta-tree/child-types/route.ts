import { NextResponse } from "next/server";
import { isPortalBridgeConfigured, PortalSessionDeniedError } from "@/server/portal/bridge";
import { listMetaTreeChildTypes } from "@/server/portal/meta-tree";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

export const dynamic = "force-dynamic";

/** GET /api/portal/meta-tree/child-types?class=<treeClass>&parentObjId=<optional> */
export async function GET(request: Request) {
  if (!isPortalBridgeConfigured()) return jsonError(503, "portal bridge is not configured");
  try {
    const token = await readSessionTokenOrThrow();
    const params = new URL(request.url).searchParams;
    const className = params.get("class");
    if (!className) return jsonError(400, "class is required");
    const parentRaw = params.get("parentObjId");
    let parentObjId: number | null = null;
    if (parentRaw != null && parentRaw !== "") {
      const n = Number(parentRaw);
      if (!Number.isInteger(n)) return jsonError(400, "parentObjId must be an integer");
      parentObjId = n;
    }
    const types = await listMetaTreeChildTypes(token, className, parentObjId);
    return withSessionCookie(NextResponse.json({ className, parentObjId, types }), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) return jsonError(401, err.message);
    return mapPortalError(err);
  }
}