import { NextResponse } from "next/server";
import {
  isPortalBridgeConfigured,
  portalSessionListOperatorViews,
  portalSessionSemanticCatalog,
  PortalSessionDeniedError,
} from "@/server/portal/bridge";
import { semanticListEntities } from "@/server/portal/exograph";
import { listEntityOperatorViews, type MetaClassLink } from "@/lib/view-tree-entity-views";
import { jsonError, mapPortalError } from "@/server/http/errors";
import { portalSessionMetaListClasses } from "@/server/portal/bridge";
import { readSessionTokenOrThrow, withSessionCookie } from "@/server/session/meta-route";

export const dynamic = "force-dynamic";

/** GET /api/portal/views/for-entity?entityCode=inv.item — OperatorViews for a semantic entity + class default. */
export async function GET(request: Request) {
  if (!isPortalBridgeConfigured()) {
    return jsonError(503, "portal bridge is not configured");
  }
  try {
    const token = await readSessionTokenOrThrow();
    const url = new URL(request.url);
    const entityCode = (url.searchParams.get("entityCode") ?? "").trim();
    if (!entityCode || !entityCode.includes(".")) {
      return jsonError(400, "entityCode must be namespace.code");
    }
    const [namespace, code] = entityCode.split(".", 2);
    const { entities } = await semanticListEntities(token);
    const entity = entities.find((e) => e.namespace === namespace && e.code === code);
    const [catalog, views, metaClasses] = await Promise.all([
      portalSessionSemanticCatalog(token),
      portalSessionListOperatorViews(token),
      portalSessionMetaListClasses(token),
    ]);
    const byId = new Map(metaClasses.map((row) => [row.classId, row.className]));
    const links: MetaClassLink[] = metaClasses.map((row) => ({
      className: row.className,
      parentClassName: row.parentId == null ? null : (byId.get(row.parentId) ?? null),
    }));
    const result = listEntityOperatorViews({
      entityCode,
      catalog,
      views: views.map((v) => ({
        viewId: v.viewId,
        title: v.title,
        semanticRequestCode: v.semanticRequestCode,
        metaClassName: v.metaClassName,
        paramsJson: v.paramsJson,
      })),
      entityMetaClassName: entity?.metaClassName ?? null,
      metaClassLinks: links,
    });
    return withSessionCookie(
      NextResponse.json({
        entityCode,
        entityMetaClassName: entity?.metaClassName ?? null,
        ...result,
      }),
      token,
    );
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      return jsonError(401, err.message);
    }
    return mapPortalError(err);
  }
}