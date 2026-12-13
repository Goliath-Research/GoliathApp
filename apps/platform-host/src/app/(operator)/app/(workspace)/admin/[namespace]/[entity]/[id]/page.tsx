import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SemanticEntityDetailWorkspace } from "@/components/SemanticEntityDetailWorkspace";
import {
  PortalForbiddenError,
  PortalMetaNotFoundError,
  PortalSessionDeniedError,
} from "@/server/portal/bridge";
import { loadSemanticEntityDetail } from "@/server/portal/semantic-ui";
import { SESSION_COOKIE_NAME } from "@/server/session/cookies";

export const dynamic = "force-dynamic";

export default async function AdminSemanticEntityDetailPage({
  params,
}: {
  params: Promise<{ namespace: string; entity: string; id: string }>;
}) {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    redirect("/login");
  }
  const { namespace, entity, id } = await params;

  try {
    const detail = await loadSemanticEntityDetail(
      token,
      decodeURIComponent(namespace),
      decodeURIComponent(entity),
      decodeURIComponent(id),
    );
    return (
      <SemanticEntityDetailWorkspace
        mode="admin"
        entity={detail.entity}
        recordId={detail.recordId}
        record={detail.record}
        attributes={detail.attributes}
        restrictedCount={detail.restrictedCount}
        outgoingRelations={detail.outgoingRelations}
        incomingRelations={detail.incomingRelations}
        methods={detail.methods}
        source={detail.source}
      />
    );
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      redirect("/login");
    }
    if (err instanceof PortalForbiddenError || err instanceof PortalMetaNotFoundError) {
      return (
        <div className="g-portal-stage" data-testid="admin-entity-detail-error">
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
