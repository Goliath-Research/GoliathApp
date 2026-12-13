import { NextResponse } from "next/server";
import { stripRestrictedFieldsFromRecord, type SemanticAttributeMeta } from "@goliath/platform-ui";
import {
  isPortalBridgeConfigured,
  PortalSessionDeniedError,
} from "@/server/portal/bridge";
import {
  isExographConfigured,
  semanticListAttributes,
  semanticTraverseRelation,
} from "@/server/portal/exograph";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

export const dynamic = "force-dynamic";

/**
 * POST /api/portal/semantic/relations/traverse
 * Traverses a `portal.semantic_relation` edge via Exograph `traverseSemanticRelation` or PG fallback.
 */
export async function POST(request: Request) {
  if (!isExographConfigured() && !isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const body = (await request.json()) as {
      sourceEntity?: string;
      relationCode?: string;
      sourceRecord?: Record<string, unknown>;
      targetEntityId?: number | null;
      targetRequestCode?: string | null;
      sourceAttributeCode?: string | null;
      targetAttributeCode?: string | null;
      limit?: number | null;
    };
    const sourceEntity = String(body.sourceEntity ?? "").trim();
    const relationCode = String(body.relationCode ?? "").trim();
    if (!sourceEntity || !relationCode) {
      return jsonError(400, "sourceEntity and relationCode are required");
    }
    if (!body.sourceRecord || typeof body.sourceRecord !== "object" || Array.isArray(body.sourceRecord)) {
      return jsonError(400, "sourceRecord object is required");
    }

    const { rows, source } = await semanticTraverseRelation(token, {
      sourceEntity,
      relationCode,
      sourceRecord: body.sourceRecord,
      targetRequestCode: body.targetRequestCode ?? null,
      sourceAttributeCode: body.sourceAttributeCode ?? null,
      targetAttributeCode: body.targetAttributeCode ?? null,
      limit: body.limit ?? 50,
    });

    let sanitizedRows = rows;
    if (body.targetEntityId != null && Number.isInteger(body.targetEntityId)) {
      const { attributes } = await semanticListAttributes(token, body.targetEntityId).catch(() => ({
        attributes: [] as SemanticAttributeMeta[],
      }));
      sanitizedRows = rows.map((r) => stripRestrictedFieldsFromRecord(r, attributes));
    }

    return withSessionCookie(NextResponse.json({ rows: sanitizedRows, source }), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}
