"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import {
  resolveRecordMetaObjectId,
  SemanticAttributeForm,
  type SemanticAttributeMeta,
  type SemanticEntityMeta,
  type SemanticRelationMeta,
} from "@goliath/platform-ui";

export type SemanticEntityEditWorkspaceProps = {
  mode: "admin" | "entities";
  entity: SemanticEntityMeta;
  recordId: string;
  metaObjectId?: number | null;
  record: Record<string, unknown>;
  attributes: SemanticAttributeMeta[];
  restrictedCount: number;
  relations: SemanticRelationMeta[];
  source: "exograph" | "postgres";
};

export function SemanticEntityEditWorkspace({
  mode,
  entity,
  recordId,
  metaObjectId,
  record,
  attributes,
  restrictedCount,
  relations,
  source,
}: SemanticEntityEditWorkspaceProps) {
  const router = useRouter();
  const basePath = mode === "admin" ? "/app/admin" : "/app/entities";
  const listHref = `${basePath}/${encodeURIComponent(entity.namespace)}/${encodeURIComponent(entity.code)}`;
  const detailHref = `${listHref}/${encodeURIComponent(recordId)}`;
  const detailApiPath = `/api/portal/semantic/entities/${encodeURIComponent(entity.namespace)}/${encodeURIComponent(entity.code)}/${encodeURIComponent(recordId)}`;

  const resolvedMetaObjectId = useMemo(
    () =>
      metaObjectId !== undefined
        ? metaObjectId
        : resolveRecordMetaObjectId(record, attributes, entity),
    [metaObjectId, record, attributes, entity],
  );
  const canEditRecord = resolvedMetaObjectId !== null;

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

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
      router.push(detailHref);
      router.refresh();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="g-portal-stage"
      data-testid={`semantic-entity-edit-${entity.namespace}.${entity.code}`}
    >
      <nav className="g-semantic-breadcrumb" aria-label="Breadcrumb">
        <Link href={basePath} className="g-host-link">
          {mode === "admin" ? "Global Administration" : "Entities"}
        </Link>{" "}
        /{" "}
        <Link href={listHref} className="g-host-link">
          {entity.displayName}
        </Link>{" "}
        /{" "}
        <Link href={detailHref} className="g-host-link">
          #{recordId}
        </Link>{" "}
        / <strong>Edit</strong>
      </nav>

      <header className="g-semantic-header">
        <div>
          <h2>
            Edit {entity.displayName} <code>#{recordId}</code>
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
          <Link href={detailHref} className="g-host-button">
            Back to detail
          </Link>
        </div>
      </header>

      {restrictedCount > 0 ? (
        <p className="g-semantic-form__g1-notice" role="note" data-testid="semantic-edit-g1-notice">
          {restrictedCount} restricted (G1) attribute{restrictedCount === 1 ? "" : "s"} redacted and
          protected from plaintext UI writes.
        </p>
      ) : null}

      {!canEditRecord ? (
        <section className="g-semantic-detail-card" data-testid="semantic-edit-unavailable">
          <p role="alert" className="g-host-error">
            This record cannot be edited because it does not resolve to a writable Meta object in
            the active scope.
          </p>
          <p>
            <Link href={detailHref} className="g-host-button">
              Return to {entity.displayName} #{recordId}
            </Link>
          </p>
        </section>
      ) : (
        <section className="g-semantic-detail-card" aria-label="Edit record">
          <SemanticAttributeForm
            entityLabel={entity.displayName}
            attributes={attributes}
            relations={relations}
            initialValues={record}
            mode="edit"
            submitting={saving}
            error={saveError}
            onSubmit={handleSaveEdit}
            onCancel={() => router.push(detailHref)}
            testId="semantic-entity-edit-form"
          />
        </section>
      )}
    </div>
  );
}
