import { NextResponse } from "next/server";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { isPortalBridgeConfigured, PortalSessionDeniedError } from "@/server/portal/bridge";
import { deleteEntityDashboardTemplateGuarded } from "@/server/portal/entity-dashboards";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

export const dynamic = "force-dynamic";

/**
 * DELETE /api/portal/dashboards/entity/[templateId]
 * Deletes a `platform/EntityDashboardTemplate` Meta object (God Architect governed).
 */
export async function DELETE(
  _request: Request,
  context: { params: Promise<{ templateId: string }> },
) {
  if (!isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const { templateId } = await context.params;
    const numericId = Number.parseInt(templateId, 10);
    if (!Number.isFinite(numericId) || numericId <= 0) {
      return jsonError(400, "templateId must be a positive integer");
    }
    const result = await deleteEntityDashboardTemplateGuarded(token, numericId);
    return withSessionCookie(NextResponse.json(result), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}
