import { NextResponse } from "next/server";
import type { EntityDashboardTemplateConfig } from "@goliath/platform-ui";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { isPortalBridgeConfigured, PortalSessionDeniedError } from "@/server/portal/bridge";
import {
  loadEntityBoundDashboard,
  saveEntityDashboardTemplateGuarded,
} from "@/server/portal/entity-dashboards";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

export const dynamic = "force-dynamic";

/**
 * GET /api/portal/dashboards/entity?namespace=...&entity=...&templateKey=...
 * Returns the entity-bound `platform/Dashboard` template + live data (counts by state,
 * recent workflow runs, live run monitor, final results panel).
 */
export async function GET(request: Request) {
  if (!isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const url = new URL(request.url);
    const namespace = (url.searchParams.get("namespace") ?? "").trim();
    const entity = (url.searchParams.get("entity") ?? "").trim();
    const templateKey = url.searchParams.get("templateKey")?.trim() || null;
    if (!namespace || !entity) {
      return jsonError(400, "namespace and entity query parameters are required");
    }
    const result = await loadEntityBoundDashboard(token, namespace, entity, templateKey);
    return withSessionCookie(NextResponse.json(result), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}

/**
 * POST /api/portal/dashboards/entity
 * Creates or updates a typed `platform/EntityDashboardTemplate` Meta object (God Architect governed).
 */
export async function POST(request: Request) {
  if (!isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const body = (await request.json()) as Partial<EntityDashboardTemplateConfig>;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonError(400, "typed dashboard template object is required");
    }
    const saved = await saveEntityDashboardTemplateGuarded(token, body);
    return withSessionCookie(NextResponse.json(saved, { status: 201 }), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}
