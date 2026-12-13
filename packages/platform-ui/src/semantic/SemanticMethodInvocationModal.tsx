"use client";

import { useEffect, useId, useState } from "react";
import { ReferencePicker } from "../meta/ReferencePicker.js";
import { RecordDialog } from "../shell/RecordGrid.js";
import {
  dateTimeInputFromUtcIso,
  isUtcTimestampField,
  utcIsoFromDateTimeInput,
  type SemanticMethodInvokeResult,
  type SemanticMethodMeta,
  type SemanticMethodParamMeta,
} from "./types.js";

export type SemanticMethodInvocationModalProps = {
  method: SemanticMethodMeta | null;
  entityId?: number | null;
  recordId?: string | null;
  recordContext?: Record<string, unknown>;
  onClose: () => void;
  onInvoke: (input: {
    actionName: string;
    entityId: number | null;
    recordId: string | null;
    params: Record<string, unknown>;
  }) => Promise<SemanticMethodInvokeResult>;
};

function initialParamValues(
  params: readonly SemanticMethodParamMeta[],
  recordContext?: Record<string, unknown>,
): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const param of params) {
    const contextVal = recordContext?.[param.name];
    const seed = contextVal !== undefined ? contextVal : param.defaultValue;
    if (param.jsonType === "boolean") {
      out[param.name] = Boolean(seed);
    } else if (isUtcTimestampField(param.name, param.format)) {
      out[param.name] = dateTimeInputFromUtcIso(seed);
    } else if (seed == null) {
      out[param.name] = "";
    } else {
      out[param.name] = String(seed);
    }
  }
  return out;
}

/**
 * Typed modal/drawer for invoking a `Meta.Methods` / `semantic_action_binding` action.
 * Generates inputs strictly from parameter metadata: strings, integers, numbers, booleans,
 * UTC date/time pickers, enum selects, and entity reference lookups. Never renders a JSON textarea.
 */
export function SemanticMethodInvocationModal({
  method,
  entityId = null,
  recordId = null,
  recordContext,
  onClose,
  onInvoke,
}: SemanticMethodInvocationModalProps) {
  const formId = useId();
  const [values, setValues] = useState<Record<string, string | boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SemanticMethodInvokeResult | null>(null);

  useEffect(() => {
    if (!method) return;
    setValues(initialParamValues(method.parameters, recordContext));
    setError(null);
    setResult(null);
  }, [method, recordContext]);

  if (!method) return null;

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!method) return;
    setError(null);

    const payload: Record<string, unknown> = {};
    for (const param of method.parameters) {
      const raw = values[param.name];
      if (param.jsonType === "boolean") {
        payload[param.name] = Boolean(raw);
        continue;
      }
      const str = typeof raw === "string" ? raw.trim() : "";
      if (str === "") {
        if (param.required && !param.nullable) {
          setError(`${param.label} is required.`);
          return;
        }
        if (param.nullable) {
          payload[param.name] = null;
        }
        continue;
      }

      if (param.jsonType === "integer") {
        const parsed = Number.parseInt(str, 10);
        if (!Number.isInteger(parsed) || String(parsed) !== str.replace(/^\+/, "")) {
          setError(`${param.label} must be an integer.`);
          return;
        }
        payload[param.name] = parsed;
      } else if (param.jsonType === "number") {
        const parsed = Number(str);
        if (!Number.isFinite(parsed)) {
          setError(`${param.label} must be a valid number.`);
          return;
        }
        payload[param.name] = parsed;
      } else if (isUtcTimestampField(param.name, param.format)) {
        const iso = utcIsoFromDateTimeInput(str);
        if (!iso) {
          setError(`${param.label} must be a valid UTC date/time.`);
          return;
        }
        payload[param.name] = iso;
      } else {
        payload[param.name] = str;
      }
    }

    setSubmitting(true);
    try {
      const res = await onInvoke({
        actionName: method.actionName,
        entityId: entityId ?? method.entityId ?? null,
        recordId: recordId ?? null,
        params: payload,
      });
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <RecordDialog
      open={Boolean(method)}
      title={`Invoke ${method.methodName}`}
      onClose={onClose}
      testId="semantic-method-modal"
    >
      <div className="g-semantic-method-modal">
        <p className="g-semantic-method-modal__meta">
          Action <code>{method.actionName}</code>
          {method.className ? (
            <>
              {" "}
              · Class <code>{method.className}</code>
            </>
          ) : null}
          {recordId ? (
            <>
              {" "}
              · Record <code>{recordId}</code>
            </>
          ) : null}
        </p>
        {method.description ? <p className="g-host-home__lead">{method.description}</p> : null}
        {method.stepUpRequired ? (
          <p className="g-semantic-form__g1-notice" role="note">
            This method requires recent step-up authentication (GS428).
          </p>
        ) : null}

        <form
          className="g-semantic-form"
          data-testid="semantic-method-form"
          onSubmit={(e) => void handleSubmit(e)}
        >
          {method.parameters.length === 0 ? (
            <p className="g-host-home__lead">This method takes no parameters.</p>
          ) : (
            <div className="g-semantic-form__fields">
              {method.parameters.map((param) => {
                const inputId = `${formId}-${param.name}`;
                const val = values[param.name];
                const refKind =
                  param.referenceKind ??
                  (param.referenceEntity ? `semantic:${param.referenceEntity}` : null);
                const isUtc = isUtcTimestampField(param.name, param.format);

                return (
                  <div
                    key={param.name}
                    className="g-semantic-form__row"
                    data-testid={`semantic-method-param-${param.name}`}
                  >
                    <label htmlFor={inputId} className="g-semantic-form__label">
                      <span>{param.label}</span>
                      {param.required && !param.nullable ? (
                        <span className="g-semantic-form__req" aria-hidden="true">
                          *
                        </span>
                      ) : null}
                      {isUtc ? <span className="g-semantic-badge">UTC</span> : null}
                    </label>

                    {param.jsonType === "boolean" ? (
                      <input
                        id={inputId}
                        type="checkbox"
                        checked={Boolean(val)}
                        disabled={submitting}
                        onChange={(e) =>
                          setValues((prev) => ({ ...prev, [param.name]: e.target.checked }))
                        }
                      />
                    ) : param.enumValues && param.enumValues.length > 0 ? (
                      <select
                        id={inputId}
                        className="g-host-input"
                        value={typeof val === "string" ? val : ""}
                        disabled={submitting}
                        required={param.required && !param.nullable}
                        onChange={(e) =>
                          setValues((prev) => ({ ...prev, [param.name]: e.target.value }))
                        }
                      >
                        <option value="">{param.required ? "— select —" : "— none —"}</option>
                        {param.enumValues.map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </select>
                    ) : refKind ? (
                      <ReferencePicker
                        fieldName={param.name}
                        kind={refKind}
                        value={typeof val === "string" ? val : ""}
                        disabled={submitting}
                        optional={!param.required || param.nullable}
                        onChange={(next) =>
                          setValues((prev) => ({ ...prev, [param.name]: next }))
                        }
                      />
                    ) : isUtc ? (
                      <input
                        id={inputId}
                        type="datetime-local"
                        className="g-host-input"
                        value={typeof val === "string" ? val : ""}
                        disabled={submitting}
                        required={param.required && !param.nullable}
                        onChange={(e) =>
                          setValues((prev) => ({ ...prev, [param.name]: e.target.value }))
                        }
                      />
                    ) : param.format === "date" ? (
                      <input
                        id={inputId}
                        type="date"
                        className="g-host-input"
                        value={typeof val === "string" ? val : ""}
                        disabled={submitting}
                        required={param.required && !param.nullable}
                        onChange={(e) =>
                          setValues((prev) => ({ ...prev, [param.name]: e.target.value }))
                        }
                      />
                    ) : param.jsonType === "integer" || param.jsonType === "number" ? (
                      <input
                        id={inputId}
                        type="number"
                        step={param.jsonType === "integer" ? "1" : "any"}
                        className="g-host-input"
                        value={typeof val === "string" ? val : ""}
                        disabled={submitting}
                        required={param.required && !param.nullable}
                        onChange={(e) =>
                          setValues((prev) => ({ ...prev, [param.name]: e.target.value }))
                        }
                      />
                    ) : (
                      <input
                        id={inputId}
                        type="text"
                        className="g-host-input"
                        value={typeof val === "string" ? val : ""}
                        disabled={submitting}
                        required={param.required && !param.nullable}
                        onChange={(e) =>
                          setValues((prev) => ({ ...prev, [param.name]: e.target.value }))
                        }
                      />
                    )}

                    {param.description ? (
                      <span className="g-semantic-form__help">{param.description}</span>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}

          {error ? (
            <p role="alert" className="g-host-error" data-testid="semantic-method-error">
              {error}
            </p>
          ) : null}

          {result ? (
            <div className="g-semantic-method-result" role="status" data-testid="semantic-method-result">
              <p>
                <strong>Status:</strong> {result.status} · <strong>Invocation:</strong>{" "}
                <code>{result.invocationId}</code>
              </p>
              <p>
                <strong>Invoked (UTC):</strong> <code>{result.invokedAtUtc}</code>
              </p>
            </div>
          ) : null}

          <div className="g-semantic-form__actions">
            <button
              type="submit"
              className="g-host-button g-host-button--primary"
              disabled={submitting}
              data-testid="semantic-method-submit"
            >
              {submitting ? "Invoking…" : `Run ${method.methodName}`}
            </button>
            <button type="button" className="g-host-button" onClick={onClose} disabled={submitting}>
              Close
            </button>
          </div>
        </form>
      </div>
    </RecordDialog>
  );
}

export type SemanticMethodActionBarProps = {
  methods: SemanticMethodMeta[];
  title?: string;
  onSelectMethod: (method: SemanticMethodMeta) => void;
  testId?: string;
};

/** Renders entity-bound or global `Meta.Methods` as typed action buttons. */
export function SemanticMethodActionBar({
  methods,
  title = "Actions (Meta.Methods)",
  onSelectMethod,
  testId = "semantic-method-bar",
}: SemanticMethodActionBarProps) {
  if (methods.length === 0) return null;
  return (
    <section className="g-semantic-method-bar" data-testid={testId} aria-label={title}>
      <h4 className="g-semantic-method-bar__title">{title}</h4>
      <div className="g-semantic-method-bar__buttons">
        {methods.map((method) => (
          <button
            key={`${method.workflowActionId}-${method.actionName}`}
            type="button"
            className="g-host-button"
            data-testid={`semantic-method-btn-${method.actionName}`}
            onClick={() => onSelectMethod(method)}
          >
            {method.methodName}
          </button>
        ))}
      </div>
    </section>
  );
}
