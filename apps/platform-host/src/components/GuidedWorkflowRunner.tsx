"use client";

import Link from "next/link";
import { useCallback, useState } from "react";
import {
  GuidedWorkflowWizard,
  type GuidedWorkflowPlan,
  type GuidedWorkflowStepSubmission,
  type WorkflowRealtimeSnapshot,
} from "@goliath/platform-ui";
import { usePortalSse } from "@/lib/use-portal-sse";

export type GuidedWorkflowRunnerProps = {
  workflowInstanceId: number;
  initialPlan: GuidedWorkflowPlan;
  initialSnapshot: WorkflowRealtimeSnapshot;
  backHref: string;
  backLabel: string;
  dashboardHref?: string;
};

export function GuidedWorkflowRunner({
  workflowInstanceId,
  initialPlan,
  initialSnapshot,
  backHref,
  backLabel,
  dashboardHref,
}: GuidedWorkflowRunnerProps) {
  const [plan] = useState<GuidedWorkflowPlan>(initialPlan);
  const [snapshot, setSnapshot] = useState<WorkflowRealtimeSnapshot>(initialSnapshot);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pollFetch = useCallback(async () => {
    const res = await fetch(`/api/portal/workflows/guided/${workflowInstanceId}`, {
      credentials: "same-origin",
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { snapshot?: WorkflowRealtimeSnapshot };
    return data.snapshot ? { snapshot: data.snapshot } : null;
  }, [workflowInstanceId]);

  const handleSsePayload = useCallback((payload: { snapshot?: WorkflowRealtimeSnapshot }) => {
    if (payload.snapshot) {
      setSnapshot(payload.snapshot);
    }
  }, []);

  const { connectionMode, lastHeartbeatUtc } = usePortalSse<{
    snapshot?: WorkflowRealtimeSnapshot;
  }>({
    sseUrl: `/api/portal/workflows/${workflowInstanceId}/events`,
    eventName: "snapshot",
    pollFetch,
    onPayload: handleSsePayload,
    enabled: true,
    pollIntervalMs: 4_000,
  });

  const handleAdvanceStep = useCallback(
    async (submission: GuidedWorkflowStepSubmission) => {
      setSubmitting(true);
      setError(null);
      try {
        const payload =
          submission.childItems !== undefined
            ? { ...submission.values, items: submission.childItems }
            : submission.values;
        const res = await fetch(`/api/portal/workflows/guided/${workflowInstanceId}/step`, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            stepKey: submission.stepKey,
            payload,
            branchVar: submission.branchVar ?? null,
            branchValue: submission.branchValue ?? null,
            signalEventType: submission.signalEventType ?? null,
            completeWorkflow: false,
          }),
        });
        const data = (await res.json()) as {
          snapshot?: WorkflowRealtimeSnapshot;
          error?: string;
        };
        if (!res.ok) {
          throw new Error(data.error ?? `Step submission failed (HTTP ${res.status})`);
        }
        if (data.snapshot) {
          setSnapshot(data.snapshot);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
    },
    [workflowInstanceId],
  );

  return (
    <section className="g-semantic-workspace" data-testid="guided-workflow-runner">
      <nav className="g-semantic-breadcrumbs" aria-label="Breadcrumb">
        <Link href={backHref} className="g-host-button">
          ← {backLabel}
        </Link>
        {dashboardHref ? (
          <Link href={dashboardHref} className="g-host-button">
            Entity Dashboard
          </Link>
        ) : null}
        {lastHeartbeatUtc ? (
          <span className="g-host-meta">Updated {lastHeartbeatUtc}</span>
        ) : null}
      </nav>

      <GuidedWorkflowWizard
        plan={plan}
        snapshot={snapshot}
        connectionMode={connectionMode}
        submitting={submitting}
        error={error}
        onAdvanceStep={handleAdvanceStep}
      />
    </section>
  );
}
