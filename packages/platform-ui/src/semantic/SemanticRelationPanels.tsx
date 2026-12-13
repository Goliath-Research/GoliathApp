"use client";

import { useMemo, useState } from "react";
import { ReferencePicker } from "../meta/ReferencePicker.js";
import { formatRecordCell, RecordDialog } from "../shell/RecordGrid.js";
import { SemanticAttributeForm } from "./SemanticAttributeForm.js";
import {
  humanizeCode,
  resolveRecordPrimaryKey,
  type SemanticAttributeMeta,
  type SemanticRelationMeta,
} from "./types.js";

export type TraversedRelationPanelData = {
  relation: SemanticRelationMeta;
  direction: "outgoing" | "incoming";
  rows: Record<string, unknown>[];
  targetAttributes?: SemanticAttributeMeta[];
  loading?: boolean;
  error?: string | null;
};

export type SemanticRelationPanelsProps = {
  entityKey: string;
  sourceRecord: Record<string, unknown>;
  panels: TraversedRelationPanelData[];
  /** Builds the detail link href for a related record (e.g. /app/entities/ns/code/id or /app/admin/ns/code/id). */
  buildRecordHref: (namespace: string, entityCode: string, recordId: string) => string;
  /** Optional callback to refresh a relation tab via traversal API. */
  onRefreshRelation?: (relation: SemanticRelationMeta, direction: "outgoing" | "incoming") => void;
  /** Optional callback to link an existing related record using typed reference picker (no raw JSON). */
  onLinkRelated?: (
    relation: SemanticRelationMeta,
    direction: "outgoing" | "incoming",
    targetRecordId: string,
  ) => Promise<void>;
  /** Optional callback to create a new related record using typed attributes (no raw JSON). */
  onCreateRelated?: (
    relation: SemanticRelationMeta,
    direction: "outgoing" | "incoming",
    values: Record<string, unknown>,
  ) => Promise<void>;
  testId?: string;
};

/**
 * Tabbed relation graph traversal panels for outgoing and incoming `portal.semantic_relation` edges.
 * Supports clicking through to related records and linking or creating related records with typed pickers/forms.
 */
export function SemanticRelationPanels({
  entityKey,
  sourceRecord,
  panels,
  buildRecordHref,
  onRefreshRelation,
  onLinkRelated,
  onCreateRelated,
  testId = "semantic-relation-panels",
}: SemanticRelationPanelsProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [linkDialogOpen, setLinkDialogOpen] = useState(false);
  const [linkTargetId, setLinkTargetId] = useState("");
  const [linkSubmitting, setLinkSubmitting] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);

  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [createSubmitting, setCreateSubmitting] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const safeIndex = activeIndex < panels.length ? activeIndex : 0;
  const activePanel = panels[safeIndex] ?? null;

  const targetMeta = useMemo(() => {
    if (!activePanel) return null;
    const { relation, direction } = activePanel;
    return direction === "outgoing"
      ? {
          namespace: relation.targetNamespace,
          code: relation.targetEntityCode,
          joinAttr: relation.targetAttributeCode,
          sourceAttr: relation.sourceAttributeCode,
        }
      : {
          namespace: relation.sourceNamespace,
          code: relation.sourceEntityCode,
          joinAttr: relation.sourceAttributeCode,
          sourceAttr: relation.targetAttributeCode,
        };
  }, [activePanel]);

  const initialCreateValues = useMemo(() => {
    if (!targetMeta?.joinAttr || !targetMeta.sourceAttr) return {};
    const val = sourceRecord[targetMeta.sourceAttr];
    return val != null ? { [targetMeta.joinAttr]: val } : {};
  }, [targetMeta, sourceRecord]);

  if (panels.length === 0) {
    return (
      <section className="g-semantic-relations" data-testid={testId} aria-label={`Relations for ${entityKey}`}>
        <h3>Related records</h3>
        <p className="g-host-home__lead">No outgoing or incoming semantic relations declared for this entity.</p>
      </section>
    );
  }

  async function handleLinkSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!activePanel || !onLinkRelated) return;
    if (!linkTargetId.trim()) {
      setLinkError("Select a related record to link.");
      return;
    }
    setLinkSubmitting(true);
    setLinkError(null);
    try {
      await onLinkRelated(activePanel.relation, activePanel.direction, linkTargetId.trim());
      setLinkTargetId("");
      setLinkDialogOpen(false);
    } catch (err) {
      setLinkError(err instanceof Error ? err.message : String(err));
    } finally {
      setLinkSubmitting(false);
    }
  }

  async function handleCreateSubmit(values: Record<string, unknown>) {
    if (!activePanel || !onCreateRelated) return;
    setCreateSubmitting(true);
    setCreateError(null);
    try {
      await onCreateRelated(activePanel.relation, activePanel.direction, values);
      setCreateDialogOpen(false);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreateSubmitting(false);
    }
  }

  return (
    <section className="g-semantic-relations" data-testid={testId} aria-label={`Relations for ${entityKey}`}>
      <h3>Related records</h3>
      <div className="g-semantic-relations__tabs" role="tablist" aria-label="Semantic relations">
        {panels.map((panel, idx) => {
          const tabLabel =
            panel.direction === "outgoing"
              ? `${panel.relation.displayName} →`
              : `← ${panel.relation.inverseCode ? humanizeCode(panel.relation.inverseCode) : panel.relation.displayName}`;
          const isSelected = idx === safeIndex;
          return (
            <button
              key={`${panel.direction}-${panel.relation.id}-${panel.relation.code}`}
              type="button"
              role="tab"
              aria-selected={isSelected}
              className={`g-semantic-relations__tab${isSelected ? " g-semantic-relations__tab--active" : ""}`}
              data-testid={`semantic-rel-tab-${panel.direction}-${panel.relation.code}`}
              onClick={() => setActiveIndex(idx)}
            >
              <span>{tabLabel}</span>
              <span className="g-semantic-badge">{panel.rows.length}</span>
            </button>
          );
        })}
      </div>

      {activePanel && targetMeta ? (
        <div
          className="g-semantic-relations__panel"
          role="tabpanel"
          data-testid={`semantic-rel-panel-${activePanel.direction}-${activePanel.relation.code}`}
        >
          <header className="g-semantic-relations__header">
            <div>
              <strong>{activePanel.relation.displayName}</strong>{" "}
              <span className="g-semantic-badge">{activePanel.direction}</span>{" "}
              <span className="g-semantic-badge">{activePanel.relation.cardinality}</span>{" "}
              <span className="g-semantic-badge">{activePanel.relation.navigationRole}</span>
              <p className="g-semantic-form__help">
                Target: <code>{targetMeta.namespace}.{targetMeta.code}</code>
                {activePanel.relation.sourceAttributeCode && activePanel.relation.targetAttributeCode ? (
                  <>
                    {" "}
                    · Join <code>{activePanel.relation.sourceAttributeCode}</code> ↔{" "}
                    <code>{activePanel.relation.targetAttributeCode}</code>
                  </>
                ) : null}
              </p>
            </div>
            <div className="g-semantic-relations__actions">
              {onRefreshRelation ? (
                <button
                  type="button"
                  className="g-host-button"
                  disabled={activePanel.loading}
                  onClick={() => onRefreshRelation(activePanel.relation, activePanel.direction)}
                >
                  {activePanel.loading ? "Loading…" : "Refresh"}
                </button>
              ) : null}
              {onLinkRelated ? (
                <button
                  type="button"
                  className="g-host-button"
                  data-testid="semantic-rel-link-btn"
                  onClick={() => {
                    setLinkTargetId("");
                    setLinkError(null);
                    setLinkDialogOpen(true);
                  }}
                >
                  Link existing
                </button>
              ) : null}
              {onCreateRelated && activePanel.targetAttributes && activePanel.targetAttributes.length > 0 ? (
                <button
                  type="button"
                  className="g-host-button g-host-button--primary"
                  data-testid="semantic-rel-create-btn"
                  onClick={() => {
                    setCreateError(null);
                    setCreateDialogOpen(true);
                  }}
                >
                  Create related
                </button>
              ) : null}
            </div>
          </header>

          {activePanel.error ? (
            <p role="alert" className="g-host-error">
              {activePanel.error}
            </p>
          ) : activePanel.rows.length === 0 ? (
            <p className="g-host-home__lead">No related records found for this relation.</p>
          ) : (
            <div className="g-record-grid__scroll">
              <table className="g-record-grid__table">
                <thead>
                  <tr>
                    {Object.keys(activePanel.rows[0] ?? {})
                      .slice(0, 6)
                      .map((col) => (
                        <th key={col}>{humanizeCode(col)}</th>
                      ))}
                    <th>Open</th>
                  </tr>
                </thead>
                <tbody>
                  {activePanel.rows.map((row, rowIdx) => {
                    const targetAttrs = activePanel.targetAttributes ?? [];
                    const targetId = resolveRecordPrimaryKey(row, targetAttrs);
                    const keys = Object.keys(activePanel.rows[0] ?? {}).slice(0, 6);
                    return (
                      <tr key={targetId || String(rowIdx)}>
                        {keys.map((col) => (
                          <td key={col}>{formatRecordCell(row[col])}</td>
                        ))}
                        <td>
                          {targetId ? (
                            <a
                              href={buildRecordHref(targetMeta.namespace, targetMeta.code, targetId)}
                              className="g-host-link"
                              data-testid={`semantic-rel-row-link-${targetId}`}
                            >
                              View →
                            </a>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {onLinkRelated ? (
            <RecordDialog
              open={linkDialogOpen}
              title={`Link ${targetMeta.namespace}.${targetMeta.code}`}
              onClose={() => setLinkDialogOpen(false)}
              testId="semantic-rel-link-dialog"
            >
              <form className="g-semantic-form" onSubmit={(e) => void handleLinkSubmit(e)}>
                <div className="g-semantic-form__row">
                  <label className="g-semantic-form__label">
                    Select {targetMeta.namespace}.{targetMeta.code}
                  </label>
                  <ReferencePicker
                    fieldName="related_record"
                    kind={`semantic:${targetMeta.namespace}.${targetMeta.code}`}
                    value={linkTargetId}
                    disabled={linkSubmitting}
                    optional={false}
                    onChange={setLinkTargetId}
                  />
                </div>
                {linkError ? (
                  <p role="alert" className="g-host-error">
                    {linkError}
                  </p>
                ) : null}
                <div className="g-semantic-form__actions">
                  <button
                    type="submit"
                    className="g-host-button g-host-button--primary"
                    disabled={linkSubmitting}
                  >
                    {linkSubmitting ? "Linking…" : "Link record"}
                  </button>
                  <button
                    type="button"
                    className="g-host-button"
                    onClick={() => setLinkDialogOpen(false)}
                    disabled={linkSubmitting}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            </RecordDialog>
          ) : null}

          {onCreateRelated && activePanel.targetAttributes ? (
            <RecordDialog
              open={createDialogOpen}
              title={`Create related ${targetMeta.namespace}.${targetMeta.code}`}
              onClose={() => setCreateDialogOpen(false)}
              testId="semantic-rel-create-dialog"
            >
              <SemanticAttributeForm
                entityLabel={`${targetMeta.namespace}.${targetMeta.code}`}
                attributes={activePanel.targetAttributes}
                initialValues={initialCreateValues}
                mode="create"
                submitting={createSubmitting}
                error={createError}
                onSubmit={handleCreateSubmit}
                onCancel={() => setCreateDialogOpen(false)}
                testId="semantic-rel-create-form"
              />
            </RecordDialog>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
