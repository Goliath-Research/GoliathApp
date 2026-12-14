"use client";

import { useId, useMemo, useState } from "react";
import { formatRecordCell } from "../shell/RecordGrid.js";
import {
  filterVisibleAttributes,
  humanizeCode,
  resolveRecordPrimaryKey,
  type SemanticAttributeMeta,
  type SemanticRelationMeta,
} from "./types.js";
import type {
  EntityDashboardData,
  EntityDashboardRefreshMode,
  EntityDashboardTemplateConfig,
  EntityDashboardVisibility,
  PortalSseConnectionMode,
} from "./guided-workflow-types.js";

export type EntityBoundDashboardProps = {
  data: EntityDashboardData;
  attributes: SemanticAttributeMeta[];
  relations: SemanticRelationMeta[];
  connectionMode?: PortalSseConnectionMode;
  lastEventAtUtc?: string | null;
  savingTemplate?: boolean;
  error?: string | null;
  onSaveTemplate?: (config: EntityDashboardTemplateConfig) => void | Promise<void>;
  onDeleteTemplate?: (objId: number) => void | Promise<void>;
  onSelectTemplate?: (template: EntityDashboardTemplateConfig) => void;
  onOpenWorkflowRun?: (instanceId: number) => void;
  onStartGuidedWorkflow?: () => void;
  onOpenRelatedRecord?: (namespace: string, entityCode: string, recordId: string) => void;
};

/**
 * Generic Entity-Bound `platform/Dashboard` Renderer (Semantic UI Phase 3).
 *
 * Renders up to 4 metadata-driven panels for ANY semantic entity:
 * 1. Counts by state (grouped by configured/inferred non-restricted attribute)
 * 2. Recent workflow runs (tenant/scope-filtered, UTC timestamps)
 * 3. Live run monitor (real-time SSE / polling fallback)
 * 4. Final results / analysis panel (traversed related child records, G1-redacted)
 *
 * Template configuration uses typed inputs ONLY (selects, checkboxes, text/number inputs) —
 * zero raw JSON textareas.
 */
export function EntityBoundDashboard({
  data,
  attributes,
  relations,
  connectionMode = "connecting",
  lastEventAtUtc = null,
  savingTemplate = false,
  error = null,
  onSaveTemplate,
  onDeleteTemplate,
  onSelectTemplate,
  onOpenWorkflowRun,
  onStartGuidedWorkflow,
  onOpenRelatedRecord,
}: EntityBoundDashboardProps) {
  const formId = useId();
  const visibleAttributes = useMemo(() => filterVisibleAttributes(attributes), [attributes]);
  const tpl = data.activeTemplate;

  const [configOpen, setConfigOpen] = useState(false);
  const [label, setLabel] = useState(tpl.label);
  const [description, setDescription] = useState(tpl.description);
  const [stateAttr, setStateAttr] = useState(tpl.stateAttributeCode ?? "");
  const [resultsRel, setResultsRel] = useState(tpl.resultsRelationCode ?? "");
  const [refreshMode, setRefreshMode] = useState<EntityDashboardRefreshMode>(tpl.refreshMode);
  const [visibility, setVisibility] = useState<EntityDashboardVisibility>(tpl.visibility);
  const [showCounts, setShowCounts] = useState(tpl.showCountsByState);
  const [showRecent, setShowRecent] = useState(tpl.showRecentRuns);
  const [showLive, setShowLive] = useState(tpl.showLiveMonitor);
  const [showResults, setShowResults] = useState(tpl.showResultsPanel);
  const [maxRows, setMaxRows] = useState(String(tpl.maxRows));
  const [formError, setFormError] = useState<string | null>(null);

  const maxBucketCount = useMemo(
    () => Math.max(1, ...data.countsByState.map((b) => b.count)),
    [data.countsByState],
  );

  const resultColumns = useMemo(() => {
    const visibleResAttrs = filterVisibleAttributes(data.resultsPanel.attributes);
    if (visibleResAttrs.length > 0) {
      return visibleResAttrs.slice(0, 6).map((a) => ({
        key: a.code,
        label: a.displayName ?? humanizeCode(a.code),
      }));
    }
    const first = data.resultsPanel.rows[0];
    if (!first) return [];
    return Object.keys(first)
      .slice(0, 6)
      .map((k) => ({ key: k, label: humanizeCode(k) }));
  }, [data.resultsPanel.attributes, data.resultsPanel.rows]);

  function openConfigurator() {
    setLabel(tpl.label);
    setDescription(tpl.description);
    setStateAttr(tpl.stateAttributeCode ?? data.stateAttributeCode ?? "");
    setResultsRel(tpl.resultsRelationCode ?? data.resultsRelationCode ?? "");
    setRefreshMode(tpl.refreshMode);
    setVisibility(tpl.visibility);
    setShowCounts(tpl.showCountsByState);
    setShowRecent(tpl.showRecentRuns);
    setShowLive(tpl.showLiveMonitor);
    setShowResults(tpl.showResultsPanel);
    setMaxRows(String(tpl.maxRows));
    setFormError(null);
    setConfigOpen(true);
  }

  async function handleSaveConfig(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!onSaveTemplate) return;
    const trimmedLabel = label.trim();
    if (!trimmedLabel) {
      setFormError("Dashboard template label is required.");
      return;
    }
    const parsedMax = Number.parseInt(maxRows, 10);
    if (Number.isNaN(parsedMax) || parsedMax < 5 || parsedMax > 200) {
      setFormError("Max rows must be an integer between 5 and 200.");
      return;
    }
    setFormError(null);
    await onSaveTemplate({
      objId: tpl.entityNamespace === "*" ? null : tpl.objId,
      templateKey:
        tpl.entityNamespace === "*"
          ? `${data.namespace}_${data.entityCode}_dashboard`
          : tpl.templateKey,
      label: trimmedLabel,
      description: description.trim(),
      entityNamespace: data.namespace,
      entityCode: data.entityCode,
      stateAttributeCode: stateAttr.trim() || null,
      resultsRelationCode: resultsRel.trim() || null,
      refreshMode,
      showCountsByState: showCounts,
      showRecentRuns: showRecent,
      showLiveMonitor: showLive,
      showResultsPanel: showResults,
      maxRows: parsedMax,
      visibility,
    });
    setConfigOpen(false);
  }

  return (
    <section
      className="g-entity-dashboard"
      data-testid={`entity-dashboard-${data.namespace}.${data.entityCode}`}
    >
      <header className="g-semantic-header">
        <div>
          <h2>{tpl.label || `${data.displayName} Dashboard`}</h2>
          <p className="g-host-meta">
            Entity <code>{data.namespace}.{data.entityCode}</code> · Meta class{" "}
            <code>platform/EntityDashboardTemplate</code> · Generated {data.generatedAtUtc}
          </p>
        </div>
        <div className="g-semantic-header__actions">
          <span
            className={`g-sse-pill g-sse-pill--${connectionMode}`}
            data-testid="dashboard-sse-status"
          >
            {connectionMode === "sse"
              ? "Live (SSE)"
              : connectionMode === "polling"
                ? "Live (Polling)"
                : connectionMode === "connecting"
                  ? "Connecting..."
                  : "Disconnected"}
          </span>
          {lastEventAtUtc ? (
            <span className="g-host-meta">Last event {lastEventAtUtc}</span>
          ) : null}
          {onStartGuidedWorkflow ? (
            <button
              type="button"
              className="g-host-button g-host-button--primary"
              data-testid="dashboard-start-guided-workflow-btn"
              onClick={onStartGuidedWorkflow}
            >
              Start guided workflow
            </button>
          ) : null}
          {data.canManageTemplates && onSaveTemplate ? (
            <button
              type="button"
              className="g-host-button"
              data-testid="dashboard-configure-template-btn"
              onClick={openConfigurator}
            >
              Configure template
            </button>
          ) : null}
        </div>
      </header>

      {data.templates.length > 1 && onSelectTemplate ? (
        <div className="g-dashboard-template-bar">
          <label htmlFor={`${formId}-tpl-select`} className="g-host-meta">
            Template:
          </label>
          <select
            id={`${formId}-tpl-select`}
            className="g-host-input"
            value={tpl.templateKey}
            onChange={(e) => {
              const found = data.templates.find((t) => t.templateKey === e.target.value);
              if (found) onSelectTemplate(found);
            }}
          >
            {data.templates.map((t) => (
              <option key={t.templateKey} value={t.templateKey}>
                {t.label} ({t.entityNamespace}.{t.entityCode})
              </option>
            ))}
          </select>
        </div>
      ) : null}

      {data.restrictedCount > 0 ? (
        <p className="g-semantic-form__g1-notice" role="note" data-testid="dashboard-g1-notice">
          {data.restrictedCount} restricted (G1) attribute{data.restrictedCount === 1 ? "" : "s"}{" "}
          excluded from dashboard panels and SSE updates.
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="g-host-error">
          {error}
        </p>
      ) : null}

      {configOpen && data.canManageTemplates ? (
        <form
          className="g-dashboard-config-form"
          data-testid="dashboard-template-config-form"
          onSubmit={(e) => void handleSaveConfig(e)}
        >
          <h3>Configure Entity Dashboard Template (platform/Dashboard)</h3>
          {formError ? (
            <p role="alert" className="g-host-error">
              {formError}
            </p>
          ) : null}
          <div className="g-semantic-form__fields">
            <div className="g-semantic-form__row">
              <label htmlFor={`${formId}-label`} className="g-semantic-form__label">
                Template Title <span className="g-semantic-form__req">*</span>
              </label>
              <input
                id={`${formId}-label`}
                type="text"
                className="g-host-input"
                value={label}
                disabled={savingTemplate}
                onChange={(e) => setLabel(e.target.value)}
              />
            </div>

            <div className="g-semantic-form__row">
              <label htmlFor={`${formId}-desc`} className="g-semantic-form__label">
                Description
              </label>
              <input
                id={`${formId}-desc`}
                type="text"
                className="g-host-input"
                value={description}
                disabled={savingTemplate}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>

            <div className="g-semantic-form__row">
              <label htmlFor={`${formId}-state-attr`} className="g-semantic-form__label">
                State Attribute (Counts by State)
              </label>
              <select
                id={`${formId}-state-attr`}
                className="g-host-input"
                value={stateAttr}
                disabled={savingTemplate}
                onChange={(e) => setStateAttr(e.target.value)}
              >
                <option value="">Auto-detect from entity metadata</option>
                {visibleAttributes.map((attr) => (
                  <option key={attr.code} value={attr.code}>
                    {attr.displayName ?? humanizeCode(attr.code)} ({attr.code})
                  </option>
                ))}
              </select>
            </div>

            <div className="g-semantic-form__row">
              <label htmlFor={`${formId}-results-rel`} className="g-semantic-form__label">
                Results Relation (Final Results / Analysis Panel)
              </label>
              <select
                id={`${formId}-results-rel`}
                className="g-host-input"
                value={resultsRel}
                disabled={savingTemplate}
                onChange={(e) => setResultsRel(e.target.value)}
              >
                <option value="">Auto-detect child relation</option>
                {relations.map((rel) => (
                  <option key={`${rel.id}-${rel.code}`} value={rel.code}>
                    {rel.displayName} ({rel.targetNamespace}.{rel.targetEntityCode})
                  </option>
                ))}
              </select>
            </div>

            <div className="g-semantic-form__row">
              <label htmlFor={`${formId}-refresh`} className="g-semantic-form__label">
                Real-Time Refresh Mode
              </label>
              <select
                id={`${formId}-refresh`}
                className="g-host-input"
                value={refreshMode}
                disabled={savingTemplate}
                onChange={(e) =>
                  setRefreshMode(e.target.value === "poll" ? "poll" : "sse")
                }
              >
                <option value="sse">SSE (PG LISTEN/NOTIFY with polling fallback)</option>
                <option value="poll">Polling only</option>
              </select>
            </div>

            <div className="g-semantic-form__row">
              <label htmlFor={`${formId}-vis`} className="g-semantic-form__label">
                Visibility
              </label>
              <select
                id={`${formId}-vis`}
                className="g-host-input"
                value={visibility}
                disabled={savingTemplate}
                onChange={(e) => {
                  const v = e.target.value;
                  setVisibility(
                    v === "scope" || v === "private" ? v : "organization",
                  );
                }}
              >
                <option value="organization">Organization</option>
                <option value="scope">Active Scope</option>
                <option value="private">Private</option>
              </select>
            </div>

            <div className="g-semantic-form__row">
              <label htmlFor={`${formId}-max`} className="g-semantic-form__label">
                Max Rows per Panel
              </label>
              <input
                id={`${formId}-max`}
                type="number"
                min={5}
                max={200}
                step={1}
                className="g-host-input"
                value={maxRows}
                disabled={savingTemplate}
                onChange={(e) => setMaxRows(e.target.value)}
              />
            </div>

            <div className="g-semantic-form__row g-semantic-form__row--check">
              <label className="g-semantic-form__check-label">
                <input
                  type="checkbox"
                  checked={showCounts}
                  disabled={savingTemplate}
                  onChange={(e) => setShowCounts(e.target.checked)}
                />
                <span>Show Counts by State</span>
              </label>
              <label className="g-semantic-form__check-label">
                <input
                  type="checkbox"
                  checked={showRecent}
                  disabled={savingTemplate}
                  onChange={(e) => setShowRecent(e.target.checked)}
                />
                <span>Show Recent Workflow Runs</span>
              </label>
              <label className="g-semantic-form__check-label">
                <input
                  type="checkbox"
                  checked={showLive}
                  disabled={savingTemplate}
                  onChange={(e) => setShowLive(e.target.checked)}
                />
                <span>Show Live Run Monitor</span>
              </label>
              <label className="g-semantic-form__check-label">
                <input
                  type="checkbox"
                  checked={showResults}
                  disabled={savingTemplate}
                  onChange={(e) => setShowResults(e.target.checked)}
                />
                <span>Show Final Results / Analysis Panel</span>
              </label>
            </div>
          </div>

          <div className="g-semantic-form__actions">
            <button
              type="submit"
              className="g-host-button g-host-button--primary"
              disabled={savingTemplate}
              data-testid="dashboard-save-template-btn"
            >
              {savingTemplate ? "Saving..." : "Save Template"}
            </button>
            <button
              type="button"
              className="g-host-button"
              disabled={savingTemplate}
              onClick={() => setConfigOpen(false)}
            >
              Cancel
            </button>
            {tpl.objId != null && tpl.entityNamespace !== "*" && onDeleteTemplate ? (
              <button
                type="button"
                className="g-host-button"
                disabled={savingTemplate}
                onClick={() => void onDeleteTemplate(tpl.objId!)}
              >
                Delete Template
              </button>
            ) : null}
          </div>
        </form>
      ) : null}

      <div className="g-entity-dashboard__grid">
        {tpl.showCountsByState ? (
          <article className="g-dashboard-panel" data-testid="dashboard-panel-counts">
            <header className="g-dashboard-panel__header">
              <h3>Counts by State</h3>
              <span className="g-semantic-badge">{data.totalRecords} total</span>
            </header>
            <p className="g-host-meta">
              Grouped by{" "}
              <code>{data.stateAttributeCode ?? "record presence"}</code>
            </p>
            {data.countsByState.length === 0 ? (
              <p className="g-host-meta">No records found in the active scope.</p>
            ) : (
              <ul className="g-state-bars">
                {data.countsByState.map((bucket) => (
                  <li key={bucket.stateValue} className="g-state-bars__row">
                    <div className="g-state-bars__meta">
                      <span>{bucket.stateValue}</span>
                      <strong>{bucket.count}</strong>
                    </div>
                    <div className="g-state-bars__track">
                      <div
                        className="g-state-bars__fill"
                        style={{
                          width: `${Math.max(4, Math.round((bucket.count / maxBucketCount) * 100))}%`,
                        }}
                      />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </article>
        ) : null}

        {tpl.showLiveMonitor ? (
          <article className="g-dashboard-panel" data-testid="dashboard-panel-live">
            <header className="g-dashboard-panel__header">
              <h3>Live Run Monitor</h3>
              <span className="g-semantic-badge">{data.liveRuns.length} active</span>
            </header>
            {data.liveRuns.length === 0 ? (
              <p className="g-host-meta">No active workflow runs right now.</p>
            ) : (
              <ul className="g-live-runs">
                {data.liveRuns.map((run) => {
                  const pct =
                    run.totalNodes > 0
                      ? Math.round((run.completedNodes / run.totalNodes) * 100)
                      : 0;
                  return (
                    <li key={run.workflowInstanceId} className="g-live-runs__item">
                      <div>
                        <strong>
                          Run #{run.workflowInstanceId} ({run.status})
                        </strong>
                        <p className="g-host-meta">
                          {run.activeNodeKey ? (
                            <>
                              Active step: <code>{run.activeNodeKey}</code> ({run.activeNodeType})
                            </>
                          ) : (
                            "Initializing..."
                          )}{" "}
                          · {run.completedNodes}/{run.totalNodes} ({pct}%)
                        </p>
                      </div>
                      {onOpenWorkflowRun ? (
                        <button
                          type="button"
                          className="g-host-button g-host-button--small"
                          onClick={() => onOpenWorkflowRun(run.workflowInstanceId)}
                        >
                          Open
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </article>
        ) : null}

        {tpl.showRecentRuns ? (
          <article className="g-dashboard-panel" data-testid="dashboard-panel-recent">
            <header className="g-dashboard-panel__header">
              <h3>Recent Workflow Runs</h3>
              <span className="g-semantic-badge">{data.recentRuns.length}</span>
            </header>
            {data.recentRuns.length === 0 ? (
              <p className="g-host-meta">No guided workflow runs recorded for this entity yet.</p>
            ) : (
              <table className="g-dashboard-table">
                <thead>
                  <tr>
                    <th>Run</th>
                    <th>Status</th>
                    <th>Record</th>
                    <th>Started (UTC)</th>
                    <th>Progress</th>
                  </tr>
                </thead>
                <tbody>
                  {data.recentRuns.map((run) => (
                    <tr key={run.workflowInstanceId}>
                      <td>
                        {onOpenWorkflowRun ? (
                          <button
                            type="button"
                            className="g-host-link"
                            onClick={() => onOpenWorkflowRun(run.workflowInstanceId)}
                          >
                            #{run.workflowInstanceId}
                          </button>
                        ) : (
                          `#${run.workflowInstanceId}`
                        )}
                      </td>
                      <td>{run.status}</td>
                      <td>{run.recordId ?? "—"}</td>
                      <td>{run.startedAtUtc ?? "—"}</td>
                      <td>
                        {run.completedNodes}/{run.totalNodes}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </article>
        ) : null}

        {tpl.showResultsPanel ? (
          <article className="g-dashboard-panel" data-testid="dashboard-panel-results">
            <header className="g-dashboard-panel__header">
              <h3>
                Final Results / Analysis
                {data.resultsPanel.relationDisplayName
                  ? ` · ${data.resultsPanel.relationDisplayName}`
                  : ""}
              </h3>
              <span className="g-semantic-badge">{data.resultsPanel.rows.length}</span>
            </header>
            {data.resultsPanel.rows.length === 0 ? (
              <p className="g-host-meta">
                {data.resultsPanel.relationCode
                  ? `No related records returned for relation "${data.resultsPanel.relationCode}".`
                  : "No related result relation configured or discovered for this entity."}
              </p>
            ) : (
              <table className="g-dashboard-table">
                <thead>
                  <tr>
                    {resultColumns.map((col) => (
                      <th key={col.key}>{col.label}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.resultsPanel.rows.map((row, idx) => {
                    const resolvedPk = resolveRecordPrimaryKey(row, data.resultsPanel.attributes);
                    const rowId = resolvedPk || String(row.id ?? row.obj_id ?? idx);
                    const canOpenRow = Boolean(
                      resolvedPk || row.id != null || row.obj_id != null,
                    );
                    return (
                      <tr key={rowId}>
                        {resultColumns.map((col, cIdx) => (
                          <td key={col.key}>
                            {cIdx === 0 &&
                            canOpenRow &&
                            onOpenRelatedRecord &&
                            data.resultsPanel.targetNamespace &&
                            data.resultsPanel.targetEntityCode ? (
                              <button
                                type="button"
                                className="g-host-link"
                                onClick={() =>
                                  onOpenRelatedRecord(
                                    data.resultsPanel.targetNamespace!,
                                    data.resultsPanel.targetEntityCode!,
                                    rowId,
                                  )
                                }
                              >
                                {formatRecordCell(row[col.key])}
                              </button>
                            ) : (
                              formatRecordCell(row[col.key])
                            )}
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </article>
        ) : null}
      </div>
    </section>
  );
}
