import { NextResponse } from "next/server";
import {
  isPortalBridgeConfigured,
  PortalSessionDeniedError,
} from "@/server/portal/bridge";
import { isExographConfigured, semanticListRelations } from "@/server/portal/exograph";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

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
    const { relations, source } = await semanticListRelations(token, entityId);
    const response = NextResponse.json({ relations, source });
    return withSessionCookie(response, token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}
