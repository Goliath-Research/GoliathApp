import { jsonError, mapPortalError } from "@/server/http/errors";
import { isPortalBridgeConfigured, PortalSessionDeniedError } from "@/server/portal/bridge";
import {
  createWorkflowInstanceSseStream,
  SSE_RESPONSE_HEADERS,
} from "@/server/portal/realtime-sse";
import { readSessionTokenOrThrow } from "@/server/session/meta-route";

export const dynamic = "force-dynamic";

/**
 * GET /api/portal/workflows/[instanceId]/events
 * Authenticated, tenant-scoped, G1-redacted SSE stream for a workflow instance,
 * backed by PostgreSQL LISTEN/NOTIFY with lightweight polling fallback.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ instanceId: string }> },
) {
  if (!isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const { instanceId } = await context.params;
    const numericId = Number.parseInt(instanceId, 10);
    if (!Number.isFinite(numericId) || numericId <= 0) {
      return jsonError(400, "instanceId must be a positive integer");
    }
    const stream = await createWorkflowInstanceSseStream(token, numericId, {
      signal: request.signal,
    });
    return new Response(stream, {
      status: 200,
      headers: SSE_RESPONSE_HEADERS,
    });
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}
