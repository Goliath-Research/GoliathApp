import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { isPlatformSemanticNamespace } from "@goliath/platform-ui";
import { GuidedWorkflowRunner } from "@/components/GuidedWorkflowRunner";
import {
  PortalForbiddenError,
  PortalMetaNotFoundError,
  PortalMetaValidationError,
  PortalSessionDeniedError,
} from "@/server/portal/bridge";
import { getGuidedWorkflowInstanceGuarded } from "@/server/portal/guided-workflows";
import { SESSION_COOKIE_NAME } from "@/server/session/cookies";

export const dynamic = "force-dynamic";

export default async function GuidedWorkflowInstancePage({
  params,
}: {
  params: Promise<{ instanceId: string }>;
}) {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    redirect("/login");
  }
  const { instanceId } = await params;
  const numericId = Number.parseInt(instanceId, 10);
  if (!Number.isFinite(numericId) || numericId <= 0) {
    return (
      <div className="g-portal-stage" data-testid="guided-workflow-invalid">
        <h2>Guided Workflow</h2>
        <p role="alert" className="g-host-error">
          Invalid workflow instance ID.
        </p>
      </div>
    );
  }

  try {
    const instance = await getGuidedWorkflowInstanceGuarded(token, numericId);
    const isAdmin = isPlatformSemanticNamespace(instance.entityNamespace);
    const basePath = isAdmin ? "/app/admin" : "/app/entities";
    const entityHref = `${basePath}/${encodeURIComponent(instance.entityNamespace)}/${encodeURIComponent(instance.entityCode)}`;
    const backHref = instance.recordId
      ? `${entityHref}/${encodeURIComponent(instance.recordId)}`
      : entityHref;
    const backLabel = instance.recordId
      ? `${instance.plan.entityDisplayName} #${instance.recordId}`
      : instance.plan.entityDisplayName;
    const dashboardHref = `${entityHref}/dashboard`;

    return (
      <GuidedWorkflowRunner
        workflowInstanceId={instance.workflowInstanceId}
        initialPlan={instance.plan}
        initialSnapshot={instance.snapshot}
        backHref={backHref}
        backLabel={backLabel}
        dashboardHref={dashboardHref}
      />
    );
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      redirect("/login");
    }
    if (
      err instanceof PortalForbiddenError ||
      err instanceof PortalMetaNotFoundError ||
      err instanceof PortalMetaValidationError
    ) {
      return (
        <div className="g-portal-stage" data-testid="guided-workflow-error">
          <h2>Guided Workflow</h2>
          <p role="alert" className="g-host-error">
            {err.message}
          </p>
        </div>
      );
    }
    throw err;
  }
}
