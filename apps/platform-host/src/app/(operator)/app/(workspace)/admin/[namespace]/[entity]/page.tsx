import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SemanticEntityListWorkspace } from "@/components/SemanticEntityListWorkspace";
import {
  PortalForbiddenError,
  PortalMetaNotFoundError,
  PortalSessionDeniedError,
} from "@/server/portal/bridge";
import { loadSemanticEntityList } from "@/server/portal/semantic-ui";
import { SESSION_COOKIE_NAME } from "@/server/session/cookies";

export const dynamic = "force-dynamic";

export default async function AdminSemanticEntityPage({
  params,
}: {
  params: Promise<{ namespace: string; entity: string }>;
}) {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    redirect("/login");
  }
  const { namespace, entity } = await params;

  try {
    const data = await loadSemanticEntityList(
      token,
      decodeURIComponent(namespace),
      decodeURIComponent(entity),
    );
    return (
      <SemanticEntityListWorkspace
        mode="admin"
        entity={data.entity}
        attributes={data.attributes}
        restrictedCount={data.restrictedCount}
        relations={data.relations}
        methods={data.methods}
        initialRows={data.rows}
        initialTotalCount={data.totalCount}
        initialPage={data.page}
        initialPageSize={data.pageSize}
        initialSource={data.source}
      />
    );
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      redirect("/login");
    }
    if (err instanceof PortalForbiddenError || err instanceof PortalMetaNotFoundError) {
      return (
        <div className="g-portal-stage" data-testid="admin-entity-error">
          <h2>Global Administration</h2>
          <p role="alert" className="g-host-error">
            {err.message}
          </p>
        </div>
      );
    }
    throw err;
  }
}
