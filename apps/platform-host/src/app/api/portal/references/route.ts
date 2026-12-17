import { NextResponse } from "next/server";
import { resolveRecordPrimaryKey } from "@goliath/platform-ui";
import {
  isPortalBridgeConfigured,
  portalSessionListOperatorViews,
  portalSessionSearchReferences,
  PortalSessionDeniedError,
} from "@/server/portal/bridge";
import { isExographConfigured } from "@/server/portal/exograph";
import { loadSemanticEntityList } from "@/server/portal/semantic-ui";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

export const dynamic = "force-dynamic";

/** GET /api/portal/references?kind=&q=&limit= — reference picker search (x-goliath-ref & semantic:<ns>.<code>). */
export async function GET(request: Request) {
  if (!isExographConfigured() && !isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const url = new URL(request.url);
    const kind = (url.searchParams.get("kind") ?? "").trim();
    if (!kind) {
      return jsonError(400, "kind is required");
    }
    const query = url.searchParams.get("q") ?? "";
    const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 50;

    if (kind.startsWith("semantic:")) {
      const target = kind.slice("semantic:".length);
      const dot = target.indexOf(".");
      if (dot <= 0 || dot >= target.length - 1) {
        return jsonError(400, "semantic reference kind must be semantic:<namespace>.<entity>");
      }
      const namespace = target.slice(0, dot);
      const entityCode = target.slice(dot + 1);
      const list = await loadSemanticEntityList(token, namespace, entityCode, {
        search: query,
        page: 1,
        pageSize: limit,
      });
      const rows = list.rows
        .map((row) => {
          const value = resolveRecordPrimaryKey(row, list.attributes);
          if (!value) return null;
          const labelAttr = list.attributes.find(
            (a) => a.role !== "key" && a.jsonType === "string" && row[a.code] != null,
          );
          const label = labelAttr ? String(row[labelAttr.code]) : `${entityCode} #${value}`;
          return {
            value,
            label,
            detail: `${namespace}.${entityCode} · ${value}`,
          };
        })
        .filter((item): item is { value: string; label: string; detail: string } => item !== null);
      return withSessionCookie(NextResponse.json({ kind, rows }), token);
    }

    if (kind === "operator_view") {
      const views = await portalSessionListOperatorViews(token);
      const needle = query.trim().toLowerCase();
      const rows = views
        .filter((v) => !needle || v.title.toLowerCase().includes(needle))
        .slice(0, limit)
        .map((v) => ({
          value: String(v.viewId),
          label: v.title,
          detail: v.semanticRequestCode ?? v.metaClassName ?? null,
        }));
      return withSessionCookie(NextResponse.json({ kind, rows }), token);
    }

    const rows = await portalSessionSearchReferences(token, kind, query, limit);
    return withSessionCookie(NextResponse.json({ kind, rows }), token);
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}
