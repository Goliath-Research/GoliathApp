import { NextResponse } from "next/server";
import {
  isPortalBridgeConfigured,
  PortalSessionDeniedError,
} from "@/server/portal/bridge";
import { isExographConfigured } from "@/server/portal/exograph";
import {
  loadSemanticEntityList,
  saveSemanticEntityRecord,
} from "@/server/portal/semantic-ui";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

export const dynamic = "force-dynamic";

/**
 * GET /api/portal/semantic/entities/[namespace]/[entity]
 * Lists entity records (with search/sort/pagination), typed non-restricted attributes, relations, and bound methods.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ namespace: string; entity: string }> },
) {
  if (!isExographConfigured() && !isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const { namespace, entity } = await context.params;
    const url = new URL(request.url);
    const search = url.searchParams.get("search") ?? undefined;
    const sortBy = url.searchParams.get("sortBy") ?? undefined;
    const sortDirRaw = url.searchParams.get("sortDir");
    const sortDir = sortDirRaw === "desc" ? "desc" : sortDirRaw === "asc" ? "asc" : undefined;
    const pageRaw = url.searchParams.get("page");
    const pageSizeRaw = url.searchParams.get("pageSize");
    const page = pageRaw ? Number.parseInt(pageRaw, 10) : undefined;
    const pageSize = pageSizeRaw ? Number.parseInt(pageSizeRaw, 10) : undefined;

    const data = await loadSemanticEntityList(
      token,
      decodeURIComponent(namespace),
      decodeURIComponent(entity),
      {
        search,
        sortBy,
        sortDir,
        page: Number.isFinite(page) ? page : undefined,
        pageSize: Number.isFinite(pageSize) ? pageSize : undefined,
      },
    );
    return withSessionCookie(NextResponse.json(data), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}

/**
 * POST /api/portal/semantic/entities/[namespace]/[entity]
 * Creates (or updates if objId provided) a semantic entity record with G1 restricted-field protection.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ namespace: string; entity: string }> },
) {
  if (!isExographConfigured() && !isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const { namespace, entity } = await context.params;
    const body = (await request.json()) as {
      objId?: number | null;
      document?: Record<string, unknown>;
    };
    if (!body.document || typeof body.document !== "object" || Array.isArray(body.document)) {
      return jsonError(400, "document object is required");
    }
    const saved = await saveSemanticEntityRecord(
      token,
      decodeURIComponent(namespace),
      decodeURIComponent(entity),
      body.objId ?? null,
      body.document,
    );
    return withSessionCookie(NextResponse.json(saved, { status: body.objId ? 200 : 201 }), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}
