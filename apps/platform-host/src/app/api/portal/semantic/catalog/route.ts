import { NextResponse } from "next/server";
import {
  isPortalBridgeConfigured,
  PortalSessionDeniedError,
} from "@/server/portal/bridge";
import { isExographConfigured } from "@/server/portal/exograph";
import {
  discoverSemanticCatalog,
  type SemanticCatalogScope,
} from "@/server/portal/semantic-ui";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

export const dynamic = "force-dynamic";

function parseScope(raw: string | null): SemanticCatalogScope | null {
  if (!raw || raw === "all") return "all";
  if (raw === "admin" || raw === "entities") return raw;
  return null;
}

/**
 * GET /api/portal/semantic/catalog?scope=admin|entities|all
 * Dynamically discovers semantic namespaces, entities, catalog requests, and nav bindings.
 */
export async function GET(request: Request) {
  if (!isExographConfigured() && !isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const url = new URL(request.url);
    const scope = parseScope(url.searchParams.get("scope"));
    if (!scope) {
      return jsonError(400, "scope must be admin, entities, or all");
    }
    const catalog = await discoverSemanticCatalog(token, scope);
    return withSessionCookie(NextResponse.json(catalog), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}
