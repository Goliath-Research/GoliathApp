"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { ReferencePicker } from "../meta/ReferencePicker.js";
import {
  dateTimeInputFromUtcIso,
  filterVisibleAttributes,
  humanizeCode,
  isRestrictedSensitivity,
  isUtcTimestampField,
  utcIsoFromDateTimeInput,
  type SemanticAttributeMeta,
  type SemanticRelationMeta,
} from "./types.js";

export type SemanticAttributeFormProps = {
  entityLabel: string;
  attributes: SemanticAttributeMeta[];
  relations?: SemanticRelationMeta[];
  initialValues?: Record<string, unknown>;
  mode: "create" | "edit";
  submitting?: boolean;
  error?: string | null;
  onSubmit: (values: Record<string, unknown>) => void | Promise<void>;
  onCancel?: () => void;
  submitLabel?: string;
  testId?: string;
};

function initialFormStrings(
  visibleAttrs: readonly SemanticAttributeMeta[],
  initialValues: Record<string, unknown> | undefined,
): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const attr of visibleAttrs) {
    const raw = initialValues?.[attr.code] ?? initialValues?.[attr.columnName];
    if (attr.jsonType === "boolean") {
      out[attr.code] = Boolean(raw);
    } else if (isUtcTimestampField(attr.code, attr.format)) {
      out[attr.code] = dateTimeInputFromUtcIso(raw);
    } else if (raw == null) {
      out[attr.code] = "";
    } else {
      out[attr.code] = String(raw);
    }
  }
  return out;
}

/**
 * Typed entity create/edit form generated strictly from `portal.semantic_attribute` metadata.
 * - Zero raw JSON textareas.
 * - Automatically redacts and blocks `'restricted'` (G1) attributes.
 * - Serializes date-time fields in UTC (`...Z`).
 * - Uses `ReferencePicker` for reference/relation attributes.
 */
export function SemanticAttributeForm({
  entityLabel,
  attributes,
  relations = [],
  initialValues,
  mode,
  submitting = false,
  error = null,
  onSubmit,
  onCancel,
  submitLabel,
  testId = "semantic-attribute-form",
}: SemanticAttributeFormProps) {
  const formId = useId();
  const visibleAttributes = useMemo(() => filterVisibleAttributes(attributes), [attributes]);
  const restrictedCount = useMemo(
    () => attributes.filter((a) => isRestrictedSensitivity(a.sensitivity)).length,
    [attributes],
  );

  const relationBySourceAttr = useMemo(() => {
    const map = new Map<string, SemanticRelationMeta>();
    for (const rel of relations) {
      if (rel.sourceAttributeCode) {
        map.set(rel.sourceAttributeCode, rel);
      }
    }
    return map;
  }, [relations]);

  const [values, setValues] = useState<Record<string, string | boolean>>(() =>
    initialFormStrings(visibleAttributes, initialValues),
  );
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    setValues(initialFormStrings(visibleAttributes, initialValues));
    setValidationError(null);
  }, [visibleAttributes, initialValues]);

  function handleFieldChange(code: string, next: string | boolean) {
    setValues((prev) => ({ ...prev, [code]: next }));
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setValidationError(null);

    const payload: Record<string, unknown> = {};
    for (const attr of visibleAttributes) {
      if ((mode === "edit" && attr.role === "key") || attr.role === "meta_key") {
        // Key and Meta object key attributes are immutable / system-assigned.
        continue;
      }
      const raw = values[attr.code];
      const isRequired = Boolean(attr.required);

      if (attr.jsonType === "boolean") {
        payload[attr.code] = Boolean(raw);
        continue;
      }

      const str = typeof raw === "string" ? raw.trim() : "";
      if (str === "") {
        if (isRequired) {
          setValidationError(`${attr.displayName ?? humanizeCode(attr.code)} is required.`);
          return;
        }
        continue;
      }

      if (attr.jsonType === "integer") {
        const parsed = Number.parseInt(str, 10);
        if (!Number.isInteger(parsed) || String(parsed) !== str.replace(/^\+/, "")) {
          setValidationError(`${attr.displayName ?? humanizeCode(attr.code)} must be an integer.`);
          return;
        }
        payload[attr.code] = parsed;
      } else if (attr.jsonType === "number") {
        const parsed = Number(str);
        if (!Number.isFinite(parsed)) {
          setValidationError(`${attr.displayName ?? humanizeCode(attr.code)} must be a valid number.`);
          return;
        }
        payload[attr.code] = parsed;
      } else if (isUtcTimestampField(attr.code, attr.format)) {
        const iso = utcIsoFromDateTimeInput(str);
        if (!iso) {
          setValidationError(`${attr.displayName ?? humanizeCode(attr.code)} must be a valid UTC date/time.`);
          return;
        }
        payload[attr.code] = iso;
      } else {
        payload[attr.code] = str;
      }
    }

    await onSubmit(payload);
  }

  return (
    <form
      className="g-semantic-form"
      data-testid={testId}
      aria-label={`${mode === "create" ? "Create" : "Edit"} ${entityLabel}`}
      onSubmit={(e) => void handleSubmit(e)}
    >
      {restrictedCount > 0 ? (
        <p className="g-semantic-form__g1-notice" role="note" data-testid={`${testId}-g1-notice`}>
          {restrictedCount} restricted (G1) attribute{restrictedCount === 1 ? "" : "s"} redacted and
          protected from plaintext UI writes.
        </p>
      ) : null}

      {visibleAttributes.length === 0 ? (
        <p className="g-host-home__lead">No editable non-restricted attributes declared for this entity.</p>
      ) : (
        <div className="g-semantic-form__fields">
          {visibleAttributes.map((attr) => {
            const fieldId = `${formId}-${attr.code}`;
            const label = attr.displayName ?? humanizeCode(attr.code);
            const isKeyOnEdit = (mode === "edit" && attr.role === "key") || attr.role === "meta_key";
            const rel = relationBySourceAttr.get(attr.code);
            const refKind = attr.referenceKind ?? (rel ? `semantic:${rel.targetNamespace}.${rel.targetEntityCode}` : null);
            const isRequired = Boolean(attr.required);
            const fieldValue = values[attr.code];

            return (
              <div
                key={attr.code}
                className="g-semantic-form__row"
                data-testid={`${testId}-field-${attr.code}`}
              >
                <label htmlFor={fieldId} className="g-semantic-form__label">
                  <span>{label}</span>
                  {isRequired ? <span className="g-semantic-form__req" aria-hidden="true">*</span> : null}
                  {attr.sensitivity !== "none" ? (
                    <span className="g-semantic-badge g-semantic-badge--sensitivity">
                      {attr.sensitivity}
                    </span>
                  ) : null}
                  {isUtcTimestampField(attr.code, attr.format) ? (
                    <span className="g-semantic-badge">UTC</span>
                  ) : null}
                </label>

                {attr.jsonType === "boolean" ? (
                  <input
                    id={fieldId}
                    type="checkbox"
                    checked={Boolean(fieldValue)}
                    disabled={submitting || isKeyOnEdit}
                    onChange={(e) => handleFieldChange(attr.code, e.target.checked)}
                  />
                ) : attr.enumValues && attr.enumValues.length > 0 ? (
                  <select
                    id={fieldId}
                    className="g-host-input"
                    value={typeof fieldValue === "string" ? fieldValue : ""}
                    disabled={submitting || isKeyOnEdit}
                    required={isRequired}
                    onChange={(e) => handleFieldChange(attr.code, e.target.value)}
                  >
                    <option value="">{isRequired ? "— select —" : "— none —"}</option>
                    {attr.enumValues.map((opt) => (
                      <option key={opt} value={opt}>
                        {opt}
                      </option>
                    ))}
                  </select>
                ) : refKind ? (
                  <ReferencePicker
                    fieldName={attr.code}
                    kind={refKind}
                    value={typeof fieldValue === "string" ? fieldValue : ""}
                    disabled={submitting || isKeyOnEdit}
                    optional={!isRequired}
                    onChange={(next) => handleFieldChange(attr.code, next)}
                  />
                ) : isUtcTimestampField(attr.code, attr.format) ? (
                  <input
                    id={fieldId}
                    type="datetime-local"
                    className="g-host-input"
                    value={typeof fieldValue === "string" ? fieldValue : ""}
                    disabled={submitting || isKeyOnEdit}
                    required={isRequired}
                    onChange={(e) => handleFieldChange(attr.code, e.target.value)}
                  />
                ) : attr.jsonType === "integer" || attr.jsonType === "number" ? (
                  <input
                    id={fieldId}
                    type="number"
                    step={attr.jsonType === "integer" ? "1" : "any"}
                    className="g-host-input"
                    value={typeof fieldValue === "string" ? fieldValue : ""}
                    disabled={submitting || isKeyOnEdit}
                    required={isRequired}
                    onChange={(e) => handleFieldChange(attr.code, e.target.value)}
                  />
                ) : (
                  <input
                    id={fieldId}
                    type="text"
                    className="g-host-input"
                    value={typeof fieldValue === "string" ? fieldValue : ""}
                    disabled={submitting || isKeyOnEdit}
                    required={isRequired}
                    onChange={(e) => handleFieldChange(attr.code, e.target.value)}
                  />
                )}

                {attr.description ? (
                  <span className="g-semantic-form__help">{attr.description}</span>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      {validationError ? (
        <p role="alert" className="g-host-error">
          {validationError}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="g-host-error">
          {error}
        </p>
      ) : null}

      <div className="g-semantic-form__actions">
        <button
          type="submit"
          className="g-host-button g-host-button--primary"
          disabled={submitting || visibleAttributes.length === 0}
        >
          {submitting ? "Saving…" : (submitLabel ?? (mode === "create" ? `Create ${entityLabel}` : "Save changes"))}
        </button>
        {onCancel ? (
          <button type="button" className="g-host-button" onClick={onCancel} disabled={submitting}>
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  );
}
