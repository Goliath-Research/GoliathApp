import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { coercePresentationKind, type OperatorNavNode } from "@goliath/client";
import { mergeSemanticNavNodes } from "@/lib/semantic-nav-merge";
import {
  isPortalBridgeConfigured,
  portalOperatorNavTree,
  portalSessionTouch,
  PortalSessionDeniedError,
} from "@/server/portal/bridge";
import { semanticListNavBindings } from "@/server/portal/exograph";
import { buildSessionSetCookie, SESSION_COOKIE_NAME } from "@/server/session/cookies";
import { jsonError, mapPortalError } from "@/server/http/errors";

export async function GET() {
  if (!isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const cookieStore = await cookies();
    const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
    if (!token) {
      return jsonError(401, "unauthenticated");
    }
    const touched = await portalSessionTouch(token);
    if (!touched) {
      return jsonError(401, "session expired");
    }
    const [rows, navBindingsRes] = await Promise.all([
      portalOperatorNavTree(token),
      semanticListNavBindings(token).catch(() => ({ bindings: [] })),
    ]);
    const baseNodes: OperatorNavNode[] = rows.map((row) => ({
      nodeId: row.nodeId,
      parentId: row.parentId,
      caption: row.caption,
      seq: row.seq,
      presentationKind: coercePresentationKind(row.presentationKind),
      nodePath: row.nodePath,
      accessLevel: row.accessLevel,
      canRead: row.canRead,
      canWrite: row.canWrite,
    }));
    const nodes = mergeSemanticNavNodes(baseNodes, navBindingsRes.bindings);
    const response = NextResponse.json({ nodes });
    response.headers.append("Set-Cookie", buildSessionSetCookie(token));
    return response;
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}
