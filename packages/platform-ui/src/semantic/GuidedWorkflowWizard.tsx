"use client";

import { useId, useMemo, useState } from "react";
import { ReferencePicker } from "../meta/ReferencePicker.js";
import { SemanticAttributeForm } from "./SemanticAttributeForm.js";
import {
  dateTimeInputFromUtcIso,
  humanizeCode,
  isUtcTimestampField,
  parseActionParamsSchemaToMeta,
  utcIsoFromDateTimeInput,
  type SemanticMethodParamMeta,
} from "./types.js";
import {
  stepAttributesToSemanticMeta,
  type GuidedWorkflowBranchOption,
  type GuidedWorkflowPlan,
  type GuidedWorkflowStep,
  type PortalSseConnectionMode,
  type WorkflowRealtimeSnapshot,
} from "./guided-workflow-types.js";

export type GuidedWorkflowStepSubmission = {
  stepKey: string;
  nodeKey: string;
  stepKind: GuidedWorkflowStep["stepKind"];
  values: Record<string, unknown>;
  branchVar?: string | null;
  branchValue?: unknown;
  selectedOptionKey?: string | null;
  childItems?: Record<string, unknown>[];
  actionName?: string | null;
  signalEventType?: string | null;
};

export type GuidedWorkflowWizardProps = {
  plan: GuidedWorkflowPlan;
  snapshot: WorkflowRealtimeSnapshot;
  connectionMode?: PortalSseConnectionMode;
  lastEventAtUtc?: string | null;
  submitting?: boolean;
  error?: string | null;
  onAdvanceStep: (submission: GuidedWorkflowStepSubmission) => void | Promise<void>;
  onRefresh?: () => void | Promise<void>;
  onClose?: () => void;
};

function resolveStepStatus(
  step: GuidedWorkflowStep,
  snapshot: WorkflowRealtimeSnapshot,
): "PENDING" | "READY" | "RUNNING" | "SUCCEEDED" | "FAILED" | "SKIPPED" | "WAITING" {
  const keys = new Set<string>([
    step.stepKey,
    step.nodeKey,
    ...step.branches.map((b) => b.nodeKey),
  ]);
  const matched = snapshot.nodes.filter((n) => keys.has(n.nodeKey));
  if (matched.length === 0) return "PENDING";
  if (matched.some((n) => n.status === "FAILED")) return "FAILED";
  if (step.stepKind === "wait_event" && matched.some((n) => n.status === "READY" || n.status === "RUNNING")) {
    return "WAITING";
  }
  if (matched.some((n) => n.status === "RUNNING")) return "RUNNING";
  if (matched.some((n) => n.status === "READY")) return "READY";
  if (matched.some((n) => n.status === "SUCCEEDED")) return "SUCCEEDED";
  if (matched.every((n) => n.status === "SKIPPED")) return "SKIPPED";
  return "PENDING";
}

function TypedParamFields({
  params,
  values,
  onChange,
  prefix,
  disabled,
}: {
  params: readonly SemanticMethodParamMeta[];
  values: Record<string, string | boolean>;
  onChange: (name: string, next: string | boolean) => void;
  prefix: string;
  disabled: boolean;
}) {
  if (params.length === 0) {
    return (
      <p className="g-host-meta">
        This action takes no additional parameters. Confirm to invoke it.
      </p>
    );
  }

  return (
    <div className="g-semantic-form__fields">
      {params.map((param) => {
        const inputId = `${prefix}-${param.name}`;
        const raw = values[param.name];
        const strVal = typeof raw === "string" ? raw : "";

        if (param.jsonType === "boolean") {
          return (
            <div key={param.name} className="g-semantic-form__row g-semantic-form__row--check">
              <label htmlFor={inputId} className="g-semantic-form__check-label">
                <input
                  id={inputId}
                  type="checkbox"
                  checked={Boolean(raw)}
                  disabled={disabled}
                  onChange={(e) => onChange(param.name, e.target.checked)}
                />
                <span>{param.label}</span>
              </label>
            </div>
          );
        }

        if (param.referenceKind) {
          return (
            <div key={param.name} className="g-semantic-form__row">
              <label htmlFor={inputId} className="g-semantic-form__label">
                {param.label}
                {param.required ? <span className="g-semantic-form__req"> *</span> : null}
              </label>
              <ReferencePicker
                fieldName={param.name}
                kind={param.referenceKind}
                value={strVal}
                disabled={disabled}
                optional={!param.required}
                onChange={(nextVal) => onChange(param.name, nextVal)}
              />
            </div>
          );
        }

        if (param.enumValues && param.enumValues.length > 0) {
          return (
            <div key={param.name} className="g-semantic-form__row">
              <label htmlFor={inputId} className="g-semantic-form__label">
                {param.label}
                {param.required ? <span className="g-semantic-form__req"> *</span> : null}
              </label>
              <select
                id={inputId}
                className="g-host-input"
                value={strVal}
                disabled={disabled}
                onChange={(e) => onChange(param.name, e.target.value)}
              >
                <option value="">Select {param.label}...</option>
                {param.enumValues.map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
              </select>
            </div>
          );
        }

        if (isUtcTimestampField(param.name, param.format)) {
          return (
            <div key={param.name} className="g-semantic-form__row">
              <label htmlFor={inputId} className="g-semantic-form__label">
                {param.label} (UTC)
                {param.required ? <span className="g-semantic-form__req"> *</span> : null}
              </label>
              <input
                id={inputId}
                type="datetime-local"
                className="g-host-input"
                value={dateTimeInputFromUtcIso(strVal) || strVal}
                disabled={disabled}
                onChange={(e) => onChange(param.name, e.target.value)}
              />
            </div>
          );
        }

        return (
          <div key={param.name} className="g-semantic-form__row">
            <label htmlFor={inputId} className="g-semantic-form__label">
              {param.label}
              {param.required ? <span className="g-semantic-form__req"> *</span> : null}
            </label>
            <input
              id={inputId}
              type={param.jsonType === "integer" || param.jsonType === "number" ? "number" : "text"}
              step={param.jsonType === "integer" ? "1" : param.jsonType === "number" ? "any" : undefined}
              className="g-host-input"
              value={strVal}
              disabled={disabled}
              onChange={(e) => onChange(param.name, e.target.value)}
            />
          </div>
        );
      })}
    </div>
  );
}

function parseTypedParamValues(
  params: readonly SemanticMethodParamMeta[],
  values: Record<string, string | boolean>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const param of params) {
    const raw = values[param.name];
    if (param.jsonType === "boolean") {
      out[param.name] = Boolean(raw);
      continue;
    }
    const str = typeof raw === "string" ? raw.trim() : "";
    if (!str) continue;
    if (param.jsonType === "integer") {
      const n = Number.parseInt(str, 10);
      if (!Number.isNaN(n)) out[param.name] = n;
    } else if (param.jsonType === "number") {
      const n = Number(str);
      if (!Number.isNaN(n)) out[param.name] = n;
    } else if (isUtcTimestampField(param.name, param.format)) {
      out[param.name] = utcIsoFromDateTimeInput(str) ?? str;
    } else {
      out[param.name] = str;
    }
  }
  return out;
}

/**
 * Step-by-step branching guided workflow wizard generated strictly from semantic metadata.
 * - Zero raw JSON textareas.
 * - Reuses `SemanticAttributeForm` and `ReferencePicker` for typed forms and relation links.
 * - Renders `SWITCH`/`IF` branches as explicit selectable option cards.
 * - Supports `FOREACH` typed one-to-many child item entry and `WAIT_EVENT` live SSE waiting.
 */
export function GuidedWorkflowWizard({
  plan,
  snapshot,
  connectionMode = "connecting",
  lastEventAtUtc = null,
  submitting = false,
  error = null,
  onAdvanceStep,
  onRefresh,
  onClose,
}: GuidedWorkflowWizardProps) {
  const baseId = useId();
  const stepStatuses = useMemo(
    () => plan.steps.map((step) => ({ step, status: resolveStepStatus(step, snapshot) })),
    [plan.steps, snapshot],
  );

  const defaultIndex = useMemo(() => {
    const activeIdx = stepStatuses.findIndex(
      (s) => s.status === "READY" || s.status === "RUNNING" || s.status === "WAITING",
    );
    if (activeIdx >= 0) return activeIdx;
    const pendingIdx = stepStatuses.findIndex((s) => s.status === "PENDING");
    return pendingIdx >= 0 ? pendingIdx : Math.max(0, plan.steps.length - 1);
  }, [plan.steps.length, stepStatuses]);

  const [selectedStepIndex, setSelectedStepIndex] = useState<number>(defaultIndex);
  const clampedIndex = Math.min(Math.max(selectedStepIndex, 0), Math.max(0, plan.steps.length - 1));
  const currentEntry = stepStatuses[clampedIndex];
  const currentStep = currentEntry?.step ?? null;

  const [selectedBranchKey, setSelectedBranchKey] = useState<string>("");
  const [linkedRefId, setLinkedRefId] = useState<string>("");
  const [childItems, setChildItems] = useState<Record<string, unknown>[]>([]);
  const [paramValues, setParamValues] = useState<Record<string, string | boolean>>({});

  const completedCount = stepStatuses.filter(
    (s) => s.status === "SUCCEEDED" || s.status === "SKIPPED",
  ).length;
  const progressPct =
    plan.steps.length > 0 ? Math.round((completedCount / plan.steps.length) * 100) : 100;

  const activeBranchOption: GuidedWorkflowBranchOption | null = useMemo(() => {
    if (!currentStep || currentStep.branches.length === 0) return null;
    return (
      currentStep.branches.find((b) => b.optionKey === selectedBranchKey) ??
      currentStep.branches[0] ??
      null
    );
  }, [currentStep, selectedBranchKey]);

  const actionParams = useMemo(() => {
    if (!currentStep) return [];
    const schema = currentStep.paramsSchema ?? {};
    const byAction = schema.byAction as Record<string, Record<string, unknown>> | undefined;
    if (byAction && activeBranchOption?.actionName && byAction[activeBranchOption.actionName]) {
      return parseActionParamsSchemaToMeta(byAction[activeBranchOption.actionName]);
    }
    return parseActionParamsSchemaToMeta(schema);
  }, [activeBranchOption, currentStep]);

  const stepAttrsMeta = useMemo(
    () => (currentStep ? stepAttributesToSemanticMeta(currentStep.attributes) : []),
    [currentStep],
  );

  function moveNext() {
    if (clampedIndex + 1 < plan.steps.length) {
      setSelectedStepIndex(clampedIndex + 1);
      setSelectedBranchKey("");
      setLinkedRefId("");
      setParamValues({});
    }
  }

  async function submitStep(submission: GuidedWorkflowStepSubmission) {
    await onAdvanceStep(submission);
    moveNext();
  }

  function renderStepBody(step: GuidedWorkflowStep) {
    switch (step.stepKind) {
      case "entity_form": {
        const useExisting = activeBranchOption?.optionKey === "existing";
        return (
          <div className="g-guided-step__body" data-testid={`guided-step-body-${step.stepKey}`}>
            {step.branches.length > 0 ? (
              <fieldset className="g-guided-branches">
                <legend className="g-semantic-form__label">Choose how to proceed</legend>
                <div className="g-guided-branch-grid">
                  {step.branches.map((opt) => {
                    const checked = activeBranchOption?.optionKey === opt.optionKey;
                    return (
                      <label
                        key={opt.optionKey}
                        className={`g-guided-branch-card${checked ? " is-selected" : ""}`}
                        data-testid={`guided-branch-option-${opt.optionKey}`}
                      >
                        <input
                          type="radio"
                          name={`${baseId}-branch-${step.stepKey}`}
                          checked={checked}
                          disabled={submitting}
                          onChange={() => setSelectedBranchKey(opt.optionKey)}
                        />
                        <strong>{opt.label}</strong>
                        {opt.description ? <span className="g-host-meta">{opt.description}</span> : null}
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            ) : null}

            {useExisting ? (
              <div className="g-guided-link-box">
                <label className="g-semantic-form__label" htmlFor={`${baseId}-existing-ref`}>
                  Select existing {plan.entityDisplayName}
                </label>
                <ReferencePicker
                  fieldName={`${step.entityCode}_id`}
                  kind={`${step.entityNamespace}.${step.entityCode}`}
                  value={linkedRefId}
                  disabled={submitting}
                  optional={false}
                  onChange={(nextVal) => setLinkedRefId(nextVal)}
                />
                <div className="g-semantic-form__actions">
                  <button
                    type="button"
                    className="g-host-button g-host-button--primary"
                    disabled={submitting || !linkedRefId.trim()}
                    data-testid="guided-step-submit-btn"
                    onClick={() =>
                      void submitStep({
                        stepKey: activeBranchOption?.nodeKey ?? step.stepKey,
                        nodeKey: step.nodeKey,
                        stepKind: step.stepKind,
                        values: { record_id: linkedRefId.trim() },
                        branchVar: step.branchVar,
                        branchValue: true,
                        selectedOptionKey: "existing",
                      })
                    }
                  >
                    {submitting ? "Continuing..." : "Continue with selected record"}
                  </button>
                </div>
              </div>
            ) : (
              <SemanticAttributeForm
                entityLabel={plan.entityDisplayName}
                attributes={stepAttrsMeta}
                mode={plan.recordId ? "edit" : "create"}
                submitting={submitting}
                submitLabel="Save & continue"
                testId="guided-entity-attribute-form"
                onSubmit={(values) =>
                  submitStep({
                    stepKey: activeBranchOption?.nodeKey ?? step.stepKey,
                    nodeKey: step.nodeKey,
                    stepKind: step.stepKind,
                    values,
                    branchVar: step.branchVar,
                    branchValue: Boolean(plan.recordId),
                    selectedOptionKey: activeBranchOption?.optionKey ?? "create",
                  })
                }
              />
            )}
          </div>
        );
      }

      case "relation_link": {
        const isSkip = activeBranchOption?.optionKey === "skip";
        return (
          <div className="g-guided-step__body" data-testid={`guided-step-body-${step.stepKey}`}>
            {step.branches.length > 0 ? (
              <fieldset className="g-guided-branches">
                <legend className="g-semantic-form__label">Link option</legend>
                <div className="g-guided-branch-grid">
                  {step.branches.map((opt) => {
                    const checked = activeBranchOption?.optionKey === opt.optionKey;
                    return (
                      <label
                        key={opt.optionKey}
                        className={`g-guided-branch-card${checked ? " is-selected" : ""}`}
                        data-testid={`guided-branch-option-${opt.optionKey}`}
                      >
                        <input
                          type="radio"
                          name={`${baseId}-rel-${step.stepKey}`}
                          checked={checked}
                          disabled={submitting}
                          onChange={() => setSelectedBranchKey(opt.optionKey)}
                        />
                        <strong>{opt.label}</strong>
                        {opt.description ? <span className="g-host-meta">{opt.description}</span> : null}
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            ) : null}

            {isSkip ? (
              <div className="g-semantic-form__actions">
                <button
                  type="button"
                  className="g-host-button g-host-button--primary"
                  disabled={submitting}
                  data-testid="guided-step-submit-btn"
                  onClick={() =>
                    void submitStep({
                      stepKey: activeBranchOption?.nodeKey ?? step.stepKey,
                      nodeKey: step.nodeKey,
                      stepKind: step.stepKind,
                      values: { skipped: true },
                      branchVar: step.branchVar,
                      branchValue: false,
                      selectedOptionKey: "skip",
                    })
                  }
                >
                  Skip & continue
                </button>
              </div>
            ) : (
              <div className="g-guided-link-box">
                <label className="g-semantic-form__label" htmlFor={`${baseId}-link-ref`}>
                  Select related {humanizeCode(step.entityCode)}
                </label>
                <ReferencePicker
                  fieldName={step.relationCode ?? `${step.entityCode}_id`}
                  kind={step.targetEntity ?? `${step.entityNamespace}.${step.entityCode}`}
                  value={linkedRefId}
                  disabled={submitting}
                  optional={!step.required}
                  onChange={(nextVal) => setLinkedRefId(nextVal)}
                />
                <div className="g-semantic-form__actions">
                  <button
                    type="button"
                    className="g-host-button g-host-button--primary"
                    disabled={submitting || (step.required && !linkedRefId.trim())}
                    data-testid="guided-step-submit-btn"
                    onClick={() =>
                      void submitStep({
                        stepKey: step.stepKey,
                        nodeKey: step.nodeKey,
                        stepKind: step.stepKind,
                        values: {
                          related_record_id: linkedRefId.trim(),
                          relation_code: step.relationCode ?? "",
                        },
                        branchVar: step.branchVar,
                        branchValue: true,
                        selectedOptionKey: "link",
                      })
                    }
                  >
                    {submitting ? "Linking..." : "Link & continue"}
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      }

      case "branch_if":
      case "branch_switch": {
        const chosen = activeBranchOption;
        return (
          <div className="g-guided-step__body" data-testid={`guided-step-body-${step.stepKey}`}>
            <fieldset className="g-guided-branches">
              <legend className="g-semantic-form__label">
                Select branch ({step.stepKind === "branch_switch" ? "SWITCH" : "IF"})
              </legend>
              <div className="g-guided-branch-grid">
                {step.branches.map((opt) => {
                  const checked = chosen?.optionKey === opt.optionKey;
                  return (
                    <label
                      key={opt.optionKey}
                      className={`g-guided-branch-card${checked ? " is-selected" : ""}`}
                      data-testid={`guided-branch-option-${opt.optionKey}`}
                    >
                      <input
                        type="radio"
                        name={`${baseId}-switch-${step.stepKey}`}
                        checked={checked}
                        disabled={submitting}
                        onChange={() => {
                          setSelectedBranchKey(opt.optionKey);
                          setParamValues({});
                        }}
                      />
                      <strong>{opt.label}</strong>
                      {opt.actionName ? (
                        <code className="g-host-meta">{opt.actionName}</code>
                      ) : null}
                      {opt.stepUpRequired ? (
                        <span className="g-semantic-badge">Step-up auth</span>
                      ) : null}
                      {opt.description ? <span className="g-host-meta">{opt.description}</span> : null}
                    </label>
                  );
                })}
              </div>
            </fieldset>

            {actionParams.length > 0 ? (
              <TypedParamFields
                params={actionParams}
                values={paramValues}
                prefix={`${baseId}-switch-params`}
                disabled={submitting}
                onChange={(k, v) => setParamValues((prev) => ({ ...prev, [k]: v }))}
              />
            ) : null}

            <div className="g-semantic-form__actions">
              <button
                type="button"
                className="g-host-button g-host-button--primary"
                disabled={submitting || !chosen}
                data-testid="guided-step-submit-btn"
                onClick={() => {
                  if (!chosen) return;
                  const parsedParams = parseTypedParamValues(actionParams, paramValues);
                  void submitStep({
                    stepKey: chosen.nodeKey,
                    nodeKey: step.nodeKey,
                    stepKind: step.stepKind,
                    values: {
                      branch_choice: chosen.optionKey,
                      ...parsedParams,
                    },
                    branchVar: step.branchVar,
                    branchValue:
                      step.stepKind === "branch_switch"
                        ? chosen.caseValue
                        : chosen.caseValue !== 0,
                    selectedOptionKey: chosen.optionKey,
                    actionName: chosen.actionName ?? null,
                  });
                }}
              >
                {submitting ? "Applying branch..." : `Proceed with "${chosen?.label ?? "selection"}"`}
              </button>
            </div>
          </div>
        );
      }

      case "foreach_children": {
        return (
          <div className="g-guided-step__body" data-testid={`guided-step-body-${step.stepKey}`}>
            <p className="g-host-meta">
              Cardinality: <code>{step.cardinality ?? "one_to_many"}</code>
              {step.isHierarchical ? " · Hierarchical" : ""}
              {step.collectionVar ? (
                <>
                  {" "}
                  · Collection <code>{step.collectionVar}</code>
                </>
              ) : null}
            </p>

            {childItems.length > 0 ? (
              <ul className="g-guided-child-list" data-testid="guided-foreach-items">
                {childItems.map((item, idx) => (
                  <li key={idx} className="g-guided-child-list__item">
                    <span>
                      #{idx + 1}:{" "}
                      {Object.entries(item)
                        .slice(0, 3)
                        .map(([k, v]) => `${humanizeCode(k)}=${String(v)}`)
                        .join(", ")}
                    </span>
                    <button
                      type="button"
                      className="g-host-button g-host-button--small"
                      disabled={submitting}
                      onClick={() =>
                        setChildItems((prev) => prev.filter((_, i) => i !== idx))
                      }
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="g-host-meta">No child items queued yet. Add items below using the typed form.</p>
            )}

            <SemanticAttributeForm
              entityLabel={humanizeCode(step.entityCode)}
              attributes={stepAttrsMeta}
              mode="create"
              submitting={submitting}
              submitLabel={`+ Add ${humanizeCode(step.entityCode)} item`}
              testId="guided-foreach-child-form"
              onSubmit={(values) => {
                setChildItems((prev) => [...prev, values]);
              }}
            />

            <div className="g-semantic-form__actions">
              <button
                type="button"
                className="g-host-button g-host-button--primary"
                disabled={submitting || (step.required && childItems.length === 0)}
                data-testid="guided-step-submit-btn"
                onClick={() =>
                  void submitStep({
                    stepKey: step.stepKey,
                    nodeKey: step.nodeKey,
                    stepKind: step.stepKind,
                    values: {
                      item_count: childItems.length,
                      relation_code: step.relationCode ?? "",
                    },
                    branchVar: step.collectionVar,
                    branchValue: childItems,
                    childItems,
                  })
                }
              >
                {submitting
                  ? "Submitting items..."
                  : `Continue with ${childItems.length} item${childItems.length === 1 ? "" : "s"}`}
              </button>
            </div>
          </div>
        );
      }

      case "action_invoke": {
        const isSkip = activeBranchOption?.optionKey === "skip";
        return (
          <div className="g-guided-step__body" data-testid={`guided-step-body-${step.stepKey}`}>
            {step.branches.length > 0 ? (
              <fieldset className="g-guided-branches">
                <legend className="g-semantic-form__label">Action choice</legend>
                <div className="g-guided-branch-grid">
                  {step.branches.map((opt) => {
                    const checked = activeBranchOption?.optionKey === opt.optionKey;
                    return (
                      <label
                        key={opt.optionKey}
                        className={`g-guided-branch-card${checked ? " is-selected" : ""}`}
                        data-testid={`guided-branch-option-${opt.optionKey}`}
                      >
                        <input
                          type="radio"
                          name={`${baseId}-act-${step.stepKey}`}
                          checked={checked}
                          disabled={submitting}
                          onChange={() => setSelectedBranchKey(opt.optionKey)}
                        />
                        <strong>{opt.label}</strong>
                        {opt.description ? <span className="g-host-meta">{opt.description}</span> : null}
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            ) : null}

            {!isSkip ? (
              <TypedParamFields
                params={actionParams}
                values={paramValues}
                prefix={`${baseId}-action-params`}
                disabled={submitting}
                onChange={(k, v) => setParamValues((prev) => ({ ...prev, [k]: v }))}
              />
            ) : null}

            <div className="g-semantic-form__actions">
              <button
                type="button"
                className="g-host-button g-host-button--primary"
                disabled={submitting}
                data-testid="guided-step-submit-btn"
                onClick={() => {
                  const parsed = isSkip ? {} : parseTypedParamValues(actionParams, paramValues);
                  void submitStep({
                    stepKey: activeBranchOption?.nodeKey ?? step.stepKey,
                    nodeKey: step.nodeKey,
                    stepKind: step.stepKind,
                    values: parsed,
                    branchVar: step.branchVar,
                    branchValue: !isSkip,
                    selectedOptionKey: activeBranchOption?.optionKey ?? step.actionName ?? null,
                    actionName: isSkip ? null : step.actionName ?? null,
                  });
                }}
              >
                {submitting ? "Running..." : isSkip ? "Skip action" : `Invoke ${step.methodName ?? step.actionName}`}
              </button>
            </div>
          </div>
        );
      }

      case "wait_event": {
        const status = currentEntry?.status ?? "WAITING";
        return (
          <div className="g-guided-step__body" data-testid={`guided-step-body-${step.stepKey}`}>
            <div className="g-guided-wait-banner" role="status" data-testid="guided-wait-event-panel">
              <p>
                <strong>Waiting for async event:</strong>{" "}
                <code>{step.waitEventType ?? "semantic.method.completed"}</code>
              </p>
              <p className="g-host-meta">
                Correlation variable: <code>{step.waitCorrelationVar ?? "correlationKey"}</code> ·
                Step status: <strong>{status}</strong>
              </p>
            </div>
            <div className="g-semantic-form__actions">
              {onRefresh ? (
                <button
                  type="button"
                  className="g-host-button"
                  disabled={submitting}
                  onClick={() => void onRefresh()}
                >
                  Refresh status
                </button>
              ) : null}
              <button
                type="button"
                className="g-host-button g-host-button--primary"
                disabled={submitting || status === "SUCCEEDED"}
                data-testid="guided-signal-event-btn"
                onClick={() =>
                  void submitStep({
                    stepKey: step.stepKey,
                    nodeKey: step.nodeKey,
                    stepKind: step.stepKind,
                    values: { acknowledged: true },
                    signalEventType: step.waitEventType ?? "semantic.method.completed",
                  })
                }
              >
                {status === "SUCCEEDED" ? "Event received" : "Signal event received"}
              </button>
            </div>
          </div>
        );
      }

      default: {
        const _exhaustive: never = step.stepKind;
        return <p>Unsupported step kind: {String(_exhaustive)}</p>;
      }
    }
  }

  return (
    <section className="g-guided-wizard" data-testid="guided-workflow-wizard">
      <header className="g-guided-wizard__header">
        <div>
          <h3>Guided Workflow · {plan.entityDisplayName}</h3>
          <p className="g-host-meta">
            Instance #{snapshot.workflowInstanceId} · <code>{plan.workflowName}</code> v
            {snapshot.version} · Status: <strong data-testid="guided-workflow-status">{snapshot.status}</strong>
          </p>
        </div>
        <div className="g-guided-wizard__header-right">
          <span
            className={`g-sse-pill g-sse-pill--${connectionMode}`}
            data-testid="guided-sse-status"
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
            <span className="g-host-meta" title="Last update (UTC)">
              Updated {lastEventAtUtc}
            </span>
          ) : null}
          {onClose ? (
            <button type="button" className="g-host-button g-host-button--small" onClick={onClose}>
              Close
            </button>
          ) : null}
        </div>
      </header>

      <div className="g-guided-progress" aria-label="Workflow progress">
        <div className="g-guided-progress__bar" style={{ width: `${progressPct}%` }} />
        <span className="g-host-meta">
          {completedCount} of {plan.steps.length} step{plan.steps.length === 1 ? "" : "s"} complete (
          {progressPct}%)
          {plan.restrictedAttributesOmitted > 0
            ? ` · ${plan.restrictedAttributesOmitted} G1 restricted attribute(s) excluded`
            : ""}
          {plan.cyclesAvoided > 0 ? ` · ${plan.cyclesAvoided} cycle(s) safely skipped` : ""}
        </span>
      </div>

      {error ? (
        <p role="alert" className="g-host-error" data-testid="guided-workflow-error">
          {error}
        </p>
      ) : null}

      <div className="g-guided-wizard__layout">
        <ol className="g-guided-stepper" aria-label="Guided workflow steps">
          {stepStatuses.map(({ step, status }, idx) => {
            const isCurrent = idx === clampedIndex;
            return (
              <li
                key={step.stepKey}
                className={`g-guided-stepper__item${isCurrent ? " is-current" : ""} is-${status.toLowerCase()}`}
              >
                <button
                  type="button"
                  className="g-guided-stepper__btn"
                  data-testid={`guided-stepper-btn-${step.stepKey}`}
                  onClick={() => {
                    setSelectedStepIndex(idx);
                    setSelectedBranchKey("");
                    setParamValues({});
                  }}
                >
                  <span className="g-guided-stepper__idx">{idx + 1}</span>
                  <span className="g-guided-stepper__label">
                    <strong>{step.title}</strong>
                    <small>{status}</small>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>

        <div className="g-guided-wizard__content">
          {currentStep ? (
            <>
              <div className="g-guided-step__header">
                <h4>
                  Step {clampedIndex + 1}: {currentStep.title}
                </h4>
                <p className="g-host-meta">{currentStep.description}</p>
              </div>
              {renderStepBody(currentStep)}
            </>
          ) : (
            <p className="g-host-meta">No steps generated for this entity.</p>
          )}
        </div>
      </div>
    </section>
  );
}
