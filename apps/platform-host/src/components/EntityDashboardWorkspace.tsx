"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import {
  EntityBoundDashboard,
  type EntityDashboardData,
  type EntityDashboardTemplateConfig,
  type EntityWorkflowRunSummary,
  type SemanticAttributeMeta,
  type SemanticRelationMeta,
} from "@goliath/platform-ui";
import { usePortalSse } from "@/lib/use-portal-sse";

export type EntityDashboardWorkspaceProps = {
  mode: "admin" | "entities";
  initialData: EntityDashboardData;
  attributes: SemanticAttributeMeta[];
  relations: SemanticRelationMeta[];
};

export function EntityDashboardWorkspace({
  mode,
  initialData,
  attributes,
  relations,
}: EntityDashboardWorkspaceProps) {
  const router = useRouter();
  const [data, setData] = useState<EntityDashboardData>(initialData);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [startingWorkflow, setStartingWorkflow] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const basePath = mode === "admin" ? "/app/admin" : "/app/entities";
  const entityHref = `${basePath}/${encodeURIComponent(data.namespace)}/${encodeURIComponent(data.entityCode)}`;

  const loadDashboard = useCallback(
    async (templateKey?: string | null) => {
      const params = new URLSearchParams({
        namespace: data.namespace,
        entity: data.entityCode,
      });
      if (templateKey) params.set("templateKey", templateKey);
      const res = await fetch(`/api/portal/dashboards/entity?${params.toString()}`, {
        credentials: "same-origin",
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { dashboard?: EntityDashboardData };
      return body.dashboard ?? null;
    },
    [data.namespace, data.entityCode],
  );

  const pollFetch = useCallback(async () => {
    const fresh = await loadDashboard(data.activeTemplate.templateKey);
    if (!fresh) return null;
    return {
      recentRuns: fresh.recentRuns,
      liveRuns: fresh.liveRuns,
      fullDashboard: fresh,
    };
  }, [loadDashboard, data.activeTemplate.templateKey]);

  const handleSsePayload = useCallback(
    (payload: {
      recentRuns?: EntityWorkflowRunSummary[];
      liveRuns?: EntityWorkflowRunSummary[];
      tsUtc?: string;
      fullDashboard?: EntityDashboardData;
    }) => {
      if (payload.fullDashboard) {
        setData(payload.fullDashboard);
        return;
      }
      setData((prev) => ({
        ...prev,
        recentRuns: payload.recentRuns ?? prev.recentRuns,
        liveRuns: payload.liveRuns ?? prev.liveRuns,
        generatedAtUtc: payload.tsUtc ?? prev.generatedAtUtc,
      }));
    },
    [],
  );

  const sseUrl =
    data.activeTemplate.refreshMode === "sse"
      ? `/api/portal/semantic/entities/${encodeURIComponent(data.namespace)}/${encodeURIComponent(data.entityCode)}/events`
      : null;

  const { connectionMode, lastHeartbeatUtc } = usePortalSse<{
    recentRuns?: EntityWorkflowRunSummary[];
    liveRuns?: EntityWorkflowRunSummary[];
    tsUtc?: string;
    fullDashboard?: EntityDashboardData;
  }>({
    sseUrl,
    eventName: "entity_runs",
    pollFetch,
    onPayload: handleSsePayload,
    enabled: true,
    pollIntervalMs: 5_000,
  });

  const handleSelectTemplate = useCallback(
    async (template: EntityDashboardTemplateConfig) => {
      setError(null);
      try {
        const fresh = await loadDashboard(template.templateKey);
        if (fresh) setData(fresh);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [loadDashboard],
  );

  const handleSaveTemplate = useCallback(
    async (template: EntityDashboardTemplateConfig) => {
      setSavingTemplate(true);
      setError(null);
      try {
        const res = await fetch("/api/portal/dashboards/entity", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(template),
        });
        const body = (await res.json()) as { templateKey?: string; error?: string };
        if (!res.ok) {
          throw new Error(body.error ?? `Failed to save template (HTTP ${res.status})`);
        }
        const fresh = await loadDashboard(body.templateKey ?? template.templateKey);
        if (fresh) setData(fresh);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSavingTemplate(false);
      }
    },
    [loadDashboard],
  );

  const handleDeleteTemplate = useCallback(
    async (objId: number) => {
      setSavingTemplate(true);
      setError(null);
      try {
        const res = await fetch(`/api/portal/dashboards/entity/${objId}`, {
          method: "DELETE",
          credentials: "same-origin",
        });
        const body = (await res.json()) as { error?: string };
        if (!res.ok) {
          throw new Error(body.error ?? `Failed to delete template (HTTP ${res.status})`);
        }
        const fresh = await loadDashboard(null);
        if (fresh) setData(fresh);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSavingTemplate(false);
      }
    },
    [loadDashboard],
  );

  const handleStartGuidedWorkflow = useCallback(async () => {
    setStartingWorkflow(true);
    setError(null);
    try {
      const res = await fetch("/api/portal/workflows/guided/start", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          namespace: data.namespace,
          entityCode: data.entityCode,
        }),
      });
      const body = (await res.json()) as { workflowInstanceId?: number; error?: string };
      if (!res.ok || !body.workflowInstanceId) {
        throw new Error(body.error ?? `Failed to start guided workflow (HTTP ${res.status})`);
      }
      router.push(`/app/workflows/guided/${body.workflowInstanceId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingWorkflow(false);
    }
  }, [data.namespace, data.entityCode, router]);

  return (
    <section className="g-semantic-workspace" data-testid="entity-dashboard-workspace">
      <nav className="g-semantic-breadcrumbs" aria-label="Breadcrumb">
        <Link href={entityHref} className="g-host-button">
          ← {data.displayName} Records
        </Link>
        <button
          type="button"
          className="g-host-button g-host-button--primary"
          disabled={startingWorkflow}
          data-testid="dashboard-start-guided-workflow-btn"
          onClick={() => void handleStartGuidedWorkflow()}
        >
          {startingWorkflow ? "Starting guided workflow…" : "Start guided workflow"}
        </button>
      </nav>

      <EntityBoundDashboard
        data={data}
        attributes={attributes}
        relations={relations}
        connectionMode={data.activeTemplate.refreshMode === "poll" ? "polling" : connectionMode}
        lastEventAtUtc={lastHeartbeatUtc}
        savingTemplate={savingTemplate}
        error={error}
        onSelectTemplate={(tpl) => void handleSelectTemplate(tpl)}
        onSaveTemplate={(t) => void handleSaveTemplate(t)}
        onDeleteTemplate={(id) => void handleDeleteTemplate(id)}
        onOpenWorkflowRun={(instanceId) =>
          router.push(`/app/workflows/guided/${instanceId}`)
        }
        onStartGuidedWorkflow={() => void handleStartGuidedWorkflow()}
        onOpenRelatedRecord={(ns, code, id) =>
          router.push(
            `${basePath}/${encodeURIComponent(ns)}/${encodeURIComponent(code)}/${encodeURIComponent(id)}`,
          )
        }
      />
    </section>
  );
}
