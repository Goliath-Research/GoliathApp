import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { EntityDashboardWorkspace } from "@/components/EntityDashboardWorkspace";
import {
  PortalForbiddenError,
  PortalMetaNotFoundError,
  PortalSessionDeniedError,
} from "@/server/portal/bridge";
import { loadEntityBoundDashboard } from "@/server/portal/entity-dashboards";
import { assertGlobalAdminAuthorized } from "@/server/portal/semantic-ui";
import { SESSION_COOKIE_NAME } from "@/server/session/cookies";

export const dynamic = "force-dynamic";

export default async function AdminEntityDashboardPage({
  params,
  searchParams,
}: {
  params: Promise<{ namespace: string; entity: string }>;
  searchParams: Promise<{ template?: string }>;
}) {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    redirect("/login");
  }
  const { namespace, entity } = await params;
  const { template } = await searchParams;

  try {
    await assertGlobalAdminAuthorized(token);
    const result = await loadEntityBoundDashboard(
      token,
      decodeURIComponent(namespace),
      decodeURIComponent(entity),
      template ?? null,
    );
    return (
      <EntityDashboardWorkspace
        mode="admin"
        initialData={result.dashboard}
        attributes={result.attributes}
        relations={result.relations}
      />
    );
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      redirect("/login");
    }
    if (err instanceof PortalForbiddenError || err instanceof PortalMetaNotFoundError) {
      return (
        <div className="g-portal-stage" data-testid="admin-entity-dashboard-error">
          <h2>Global Administration Dashboard</h2>
          <p role="alert" className="g-host-error">
            {err.message}
          </p>
        </div>
      );
    }
    throw err;
  }
}
