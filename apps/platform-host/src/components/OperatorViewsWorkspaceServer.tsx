import { cookies } from "next/headers";
import { SESSION_COOKIE_NAME } from "@/server/session/cookies";
import {
  portalSessionListOperatorViews,
  portalSessionMetaListClasses,
  portalSessionSemanticCatalog,
} from "@/server/portal/bridge";
import { OperatorViewEditor } from "@/components/OperatorViewEditor";

export async function OperatorViewsWorkspaceServer({ runViewId }: { runViewId?: number }) {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  if (!token) return null;

  const [views, catalogRows, classes] = await Promise.all([
    portalSessionListOperatorViews(token),
    portalSessionSemanticCatalog(token),
    portalSessionMetaListClasses(token),
  ]);

  return (
    <OperatorViewEditor
      catalog={catalogRows.map((row) => ({
        requestCode: row.requestCode,
        displayName: row.displayName,
        namespace: row.namespace,
        entityCode: row.entityCode,
        paramsSchema: row.paramsSchema,
      }))}
      metaClasses={classes}
      initialViews={views.map((v) => ({
        viewId: v.viewId,
        title: v.title,
        description: v.description,
        semanticRequestCode: v.semanticRequestCode,
        metaClassName: v.metaClassName,
        visibility: v.visibility,
      }))}
      initialViewId={runViewId}
    />
  );
}
