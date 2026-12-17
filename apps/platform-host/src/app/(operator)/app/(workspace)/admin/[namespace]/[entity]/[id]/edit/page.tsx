import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SemanticEntityEditWorkspace } from "@/components/SemanticEntityEditWorkspace";
import { PortalSessionDeniedError } from "@/server/portal/bridge";
import { isKnownPortalError, loadSemanticEntityDetail } from "@/server/portal/semantic-ui";
import { SESSION_COOKIE_NAME } from "@/server/session/cookies";

export const dynamic = "force-dynamic";

export default async function AdminSemanticEntityEditPage({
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
    const data = await loadSemanticEntityDetail(
      token,
      decodeURIComponent(namespace),
      decodeURIComponent(entity),
      decodeURIComponent(id),
    );
    const relations = [
      ...data.outgoingRelations.map((o) => o.relation),
      ...data.incomingRelations.map((i) => i.relation),
    ];
    return (
      <SemanticEntityEditWorkspace
        mode="admin"
        entity={data.entity}
        recordId={data.recordId}
        metaObjectId={data.metaObjectId}
        record={data.record}
        attributes={data.attributes}
        restrictedCount={data.restrictedCount}
        relations={relations}
        source={data.source}
      />
    );
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      redirect("/login");
    }
    if (isKnownPortalError(err)) {
      return (
        <div className="g-portal-stage" data-testid="admin-entity-edit-error">
          <h2>Edit Admin Record</h2>
          <p role="alert" className="g-host-error">
            {err.message}
          </p>
        </div>
      );
    }
    throw err;
  }
}
