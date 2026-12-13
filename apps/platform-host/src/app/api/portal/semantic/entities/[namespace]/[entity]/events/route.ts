import { jsonError, mapPortalError } from "@/server/http/errors";
import { isPortalBridgeConfigured, PortalSessionDeniedError } from "@/server/portal/bridge";
import {
  createEntityRealtimeSseStream,
  SSE_RESPONSE_HEADERS,
} from "@/server/portal/realtime-sse";
import { readSessionTokenOrThrow } from "@/server/session/meta-route";

export const dynamic = "force-dynamic";

/**
 * GET /api/portal/semantic/entities/[namespace]/[entity]/events
 * Authenticated, tenant/role-scoped, G1-redacted SSE stream of workflow runs for a semantic entity.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ namespace: string; entity: string }> },
) {
  if (!isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const { namespace, entity } = await context.params;
    const decodedNs = decodeURIComponent(namespace).trim();
    const decodedEntity = decodeURIComponent(entity).trim();
    if (!decodedNs || !decodedEntity) {
      return jsonError(400, "namespace and entity are required");
    }
    const stream = await createEntityRealtimeSseStream(token, decodedNs, decodedEntity, {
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
