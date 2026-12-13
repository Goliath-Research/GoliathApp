"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import {
  formatRecordCell,
  humanizeCode,
  RecordDialog,
  resolveRecordMetaObjectId,
  SemanticAttributeForm,
  SemanticMethodActionBar,
  SemanticMethodInvocationModal,
  SemanticRelationPanels,
  type SemanticAttributeMeta,
  type SemanticEntityMeta,
  type SemanticMethodInvokeResult,
  type SemanticMethodMeta,
  type SemanticRelationMeta,
  type TraversedRelationPanelData,
} from "@goliath/platform-ui";

export type SemanticEntityDetailWorkspaceProps = {
  mode: "admin" | "entities";
  entity: SemanticEntityMeta;
  recordId: string;
  metaObjectId?: number | null;
  record: Record<string, unknown>;
  attributes: SemanticAttributeMeta[];
  restrictedCount: number;
  outgoingRelations: Array<{
    relation: SemanticRelationMeta;
    rows: Record<string, unknown>[];
    targetAttributes: SemanticAttributeMeta[];
  }>;
  incomingRelations: Array<{
    relation: SemanticRelationMeta;
    rows: Record<string, unknown>[];
    targetAttributes: SemanticAttributeMeta[];
  }>;
  methods: SemanticMethodMeta[];
  source: "exograph" | "postgres";
};

export function SemanticEntityDetailWorkspace({
  mode,
  entity,
  recordId,
  metaObjectId,
  record: initialRecord,
  attributes,
  restrictedCount,
  outgoingRelations,
  incomingRelations,
  methods,
  source,
}: SemanticEntityDetailWorkspaceProps) {
  const router = useRouter();
  const basePath = mode === "admin" ? "/app/admin" : "/app/entities";
  const listHref = `${basePath}/${encodeURIComponent(entity.namespace)}/${encodeURIComponent(entity.code)}`;
  const detailApiPath = `/api/portal/semantic/entities/${encodeURIComponent(entity.namespace)}/${encodeURIComponent(entity.code)}/${encodeURIComponent(recordId)}`;

  const [record, setRecord] = useState<Record<string, unknown>>(initialRecord);
  const resolvedMetaObjectId = useMemo(
    () =>
      metaObjectId !== undefined
        ? metaObjectId
        : resolveRecordMetaObjectId(record, attributes, entity),
    [metaObjectId, record, attributes, entity],
  );
  const canEditRecord = resolvedMetaObjectId !== null;
  const [editOpen, setEditOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [startingWorkflow, setStartingWorkflow] = useState(false);
  const [workflowError, setWorkflowError] = useState<string | null>(null);
  const [activeMethod, setActiveMethod] = useState<SemanticMethodMeta | null>(null);
  const dashboardHref = `${basePath}/${encodeURIComponent(entity.namespace)}/${encodeURIComponent(entity.code)}/dashboard`;

  async function handleStartGuidedWorkflow() {
    setStartingWorkflow(true);
    setWorkflowError(null);
    try {
      const res = await fetch("/api/portal/workflows/guided/start", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          namespace: entity.namespace,
          entityCode: entity.code,
          recordId,
        }),
      });
      const data = (await res.json()) as { workflowInstanceId?: number; error?: string };
      if (!res.ok || !data.workflowInstanceId) {
        throw new Error(data.error ?? `Failed to start guided workflow (HTTP ${res.status})`);
      }
      router.push(`/app/workflows/guided/${data.workflowInstanceId}`);
    } catch (err) {
      setWorkflowError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingWorkflow(false);
    }
  }

  const [panelState, setPanelState] = useState<TraversedRelationPanelData[]>(() => [
    ...outgoingRelations.map((item) => ({
      relation: item.relation,
      direction: "outgoing" as const,
      rows: item.rows,
      targetAttributes: item.targetAttributes,
    })),
    ...incomingRelations.map((item) => ({
      relation: item.relation,
      direction: "incoming" as const,
      rows: item.rows,
      targetAttributes: item.targetAttributes,
    })),
  ]);

  const allRelations = useMemo(
    () => [
      ...outgoingRelations.map((o) => o.relation),
      ...incomingRelations.map((i) => i.relation),
    ],
    [outgoingRelations, incomingRelations],
  );

  const displayFields = useMemo(() => {
    if (attributes.length > 0) {
      return attributes.map((attr) => ({
        key: attr.code,
        label: attr.displayName ?? humanizeCode(attr.code),
        value: record[attr.code] ?? record[attr.columnName],
        sensitivity: attr.sensitivity,
      }));
    }
    return Object.entries(record).map(([key, value]) => ({
      key,
      label: humanizeCode(key),
      value,
      sensitivity: "none" as const,
    }));
  }, [attributes, record]);

  async function handleSaveEdit(values: Record<string, unknown>) {
    setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch(detailApiPath, {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ document: values }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? `Update failed (HTTP ${res.status})`);
      }
      setRecord((prev) => ({ ...prev, ...values }));
      setEditOpen(false);
      router.refresh();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleInvokeMethod(input: {
    actionName: string;
    entityId: number | null;
    recordId: string | null;
    params: Record<string, unknown>;
  }): Promise<SemanticMethodInvokeResult> {
    const res = await fetch("/api/portal/semantic/methods/invoke", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...input, namespace: entity.namespace }),
    });
    const data = (await res.json()) as {
      result?: SemanticMethodInvokeResult;
      error?: string;
    };
    if (!res.ok || !data.result) {
      throw new Error(data.error ?? `Method invocation failed (HTTP ${res.status})`);
    }
    return data.result;
  }

  async function handleRefreshRelation(
    relation: SemanticRelationMeta,
    direction: "outgoing" | "incoming",
  ) {
    setPanelState((prev) =>
      prev.map((p) =>
        p.relation.id === relation.id && p.direction === direction
          ? { ...p, loading: true, error: null }
          : p,
      ),
    );
    try {
      const targetEntityId =
        direction === "outgoing" ? relation.targetEntityId : relation.sourceEntityId;
      const res = await fetch("/api/portal/semantic/relations/traverse", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceEntity: `${entity.namespace}.${entity.code}`,
          relationCode: direction === "outgoing" ? relation.code : (relation.inverseCode ?? relation.code),
          sourceRecord: record,
          targetEntityId,
          sourceAttributeCode:
            direction === "outgoing" ? relation.sourceAttributeCode : relation.targetAttributeCode,
          targetAttributeCode:
            direction === "outgoing" ? relation.targetAttributeCode : relation.sourceAttributeCode,
          limit: 50,
        }),
      });
      const data = (await res.json()) as { rows?: Record<string, unknown>[]; error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? `Relation traversal failed (HTTP ${res.status})`);
      }
      setPanelState((prev) =>
        prev.map((p) =>
          p.relation.id === relation.id && p.direction === direction
            ? { ...p, rows: data.rows ?? [], loading: false, error: null }
            : p,
        ),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setPanelState((prev) =>
        prev.map((p) =>
          p.relation.id === relation.id && p.direction === direction
            ? { ...p, loading: false, error: msg }
            : p,
        ),
      );
    }
  }

  async function handleLinkRelated(
    relation: SemanticRelationMeta,
    direction: "outgoing" | "incoming",
    targetRecordId: string,
  ) {
    if (direction === "outgoing" && relation.sourceAttributeCode) {
      const nextVal = /^\d+$/.test(targetRecordId)
        ? Number.parseInt(targetRecordId, 10)
        : targetRecordId;
      await handleSaveEdit({ [relation.sourceAttributeCode]: nextVal });
      await handleRefreshRelation(relation, direction);
      return;
    }
    if (direction === "incoming" && relation.sourceAttributeCode) {
      const targetNs = relation.sourceNamespace;
      const targetCode = relation.sourceEntityCode;
      const nextVal = /^\d+$/.test(recordId) ? Number.parseInt(recordId, 10) : recordId;
      const res = await fetch(
        `/api/portal/semantic/entities/${encodeURIComponent(targetNs)}/${encodeURIComponent(targetCode)}/${encodeURIComponent(targetRecordId)}`,
        {
          method: "PATCH",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ document: { [relation.sourceAttributeCode]: nextVal } }),
        },
      );
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? `Link failed (HTTP ${res.status})`);
      }
      await handleRefreshRelation(relation, direction);
    }
  }

  async function handleCreateRelated(
    relation: SemanticRelationMeta,
    direction: "outgoing" | "incoming",
    values: Record<string, unknown>,
  ) {
    const targetNs =
      direction === "outgoing" ? relation.targetNamespace : relation.sourceNamespace;
    const targetCode =
      direction === "outgoing" ? relation.targetEntityCode : relation.sourceEntityCode;
    const res = await fetch(
      `/api/portal/semantic/entities/${encodeURIComponent(targetNs)}/${encodeURIComponent(targetCode)}`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ document: values }),
      },
    );
    const data = (await res.json()) as { error?: string };
    if (!res.ok) {
      throw new Error(data.error ?? `Create related failed (HTTP ${res.status})`);
    }
    await handleRefreshRelation(relation, direction);
  }

  return (
    <div
      className="g-portal-stage"
      data-testid={`semantic-entity-detail-${entity.namespace}.${entity.code}`}
    >
      <nav className="g-semantic-breadcrumb" aria-label="Breadcrumb">
        <Link href={basePath} className="g-host-link">
          {mode === "admin" ? "Global Administration" : "Entities"}
        </Link>{" "}
        /{" "}
        <Link href={listHref} className="g-host-link">
          {entity.displayName}
        </Link>{" "}
        / <strong>#{recordId}</strong>
      </nav>

      <header className="g-semantic-header">
        <div>
          <h2>
            {entity.displayName} <code>#{recordId}</code>
          </h2>
          <p className="g-host-home__lead">
            <code>
              {entity.namespace}.{entity.code}
            </code>
            {entity.metaClassName ? (
              <>
                {" "}
                · Meta class <code>{entity.metaClassName}</code>
              </>
            ) : null}
          </p>
        </div>
        <div className="g-semantic-header__actions">
          <span className="g-semantic-badge" data-testid="semantic-backend-source">
            Backend: {source}
          </span>
          <Link
            href={dashboardHref}
            className="g-host-button"
            data-testid="semantic-detail-dashboard-link"
          >
            Dashboard
          </Link>
          <button
            type="button"
            className="g-host-button"
            disabled={startingWorkflow}
            data-testid="semantic-detail-start-guided-workflow-btn"
            onClick={() => void handleStartGuidedWorkflow()}
          >
            {startingWorkflow ? "Starting workflow…" : "Start guided workflow"}
          </button>
          {canEditRecord ? (
            <button
              type="button"
              className="g-host-button g-host-button--primary"
              data-testid="semantic-detail-edit-btn"
              onClick={() => {
                setSaveError(null);
                setEditOpen(true);
              }}
            >
              Edit record
            </button>
          ) : null}
        </div>
      </header>

      {workflowError ? (
        <p className="g-host-error" role="alert">
          {workflowError}
        </p>
      ) : null}

      {restrictedCount > 0 ? (
        <p className="g-semantic-form__g1-notice" role="note" data-testid="semantic-detail-g1-notice">
          {restrictedCount} restricted (G1) attribute{restrictedCount === 1 ? "" : "s"} redacted on
          this detail view.
        </p>
      ) : null}

      <SemanticMethodActionBar
        methods={methods}
        title="Record actions (Meta.Methods)"
        onSelectMethod={setActiveMethod}
      />

      <section className="g-semantic-detail-card" aria-label="Attributes">
        <h3>Attributes</h3>
        <dl className="g-semantic-detail-grid">
          {displayFields.map((field) => (
            <div key={field.key} className="g-semantic-detail-item">
              <dt>
                {field.label}
                {field.sensitivity !== "none" ? (
                  <span className="g-semantic-badge g-semantic-badge--sensitivity">
                    {field.sensitivity}
                  </span>
                ) : null}
              </dt>
              <dd>{formatRecordCell(field.value)}</dd>
            </div>
          ))}
        </dl>
      </section>

      <SemanticRelationPanels
        entityKey={`${entity.namespace}.${entity.code}`}
        sourceRecord={record}
        panels={panelState}
        buildRecordHref={(ns, code, id) =>
          `${basePath}/${encodeURIComponent(ns)}/${encodeURIComponent(code)}/${encodeURIComponent(id)}`
        }
        onRefreshRelation={(rel, dir) => void handleRefreshRelation(rel, dir)}
        onLinkRelated={handleLinkRelated}
        onCreateRelated={handleCreateRelated}
      />

      {canEditRecord ? (
        <RecordDialog
          open={editOpen}
          title={`Edit ${entity.displayName} #${recordId}`}
          onClose={() => setEditOpen(false)}
          testId="semantic-detail-edit-dialog"
        >
          <SemanticAttributeForm
            entityLabel={entity.displayName}
            attributes={attributes}
            relations={allRelations}
            initialValues={record}
            mode="edit"
            submitting={saving}
            error={saveError}
            onSubmit={handleSaveEdit}
            onCancel={() => setEditOpen(false)}
          />
        </RecordDialog>
      ) : null}

      <SemanticMethodInvocationModal
        method={activeMethod}
        entityId={entity.id}
        recordId={recordId}
        recordContext={record}
        onClose={() => setActiveMethod(null)}
        onInvoke={handleInvokeMethod}
      />
    </div>
  );
}
