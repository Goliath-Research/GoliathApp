"use client";

/**
 * SchemaPropertyGrid — hierarchy-driven vertical property grid (Meta class / wf.data_type first).
 * SQL contract: `workflow_engine/sql_pg/wf_data_type.sql` (SchemaPropertyGrid binds schema_json).
 * Resolution: `metaHierarchyResolver.ts` (ancestry walk for editors, icons, nested catalog loads).
 */

import type { MetaClassField, MetaClassLineageNode } from "@goliath/client";
import type { ReactNode } from "react";
import { useMemo } from "react";
import { isSchemaRecord, syntheticFieldsFromSchema } from "./jsonSchema.js";
import type { MetaCatalogResolver } from "./metaCatalogResolver.js";
import type { HierarchyPresentationRegistry } from "./metaHierarchyResolver.js";
import { SchemaPropertyGridSurface } from "./SchemaPropertyGridSurface.js";

export type SchemaPropertyGridProps = {
  fields: MetaClassField[];
  flattenedSchema: unknown;
  bundledSchema?: unknown;
  lineage?: MetaClassLineageNode[];
  registry?: HierarchyPresentationRegistry;
  catalogResolver?: MetaCatalogResolver;
  initialDocument?: Record<string, unknown>;
  /** Omit for a read-only view (no submit button; pair with `disabled`). */
  onSubmit?: (document: Record<string, unknown>) => void | Promise<void>;
  submitLabel?: string;
  disabled?: boolean;
  headerSlot?: ReactNode;
  documentClassFqn?: string;
};

export function SchemaPropertyGrid({
  fields,
  flattenedSchema,
  bundledSchema,
  lineage,
  registry,
  catalogResolver,
  initialDocument = {},
  onSubmit,
  submitLabel = "Save instance",
  disabled = false,
  headerSlot,
  documentClassFqn,
}: SchemaPropertyGridProps) {
  const rootSchema = useMemo(
    () =>
      isSchemaRecord(bundledSchema)
        ? bundledSchema
        : isSchemaRecord(flattenedSchema)
          ? flattenedSchema
          : { type: "object", properties: {} },
    [bundledSchema, flattenedSchema],
  );

  const declaringClassAncestryByField = useMemo(() => {
    if (!lineage?.length || !documentClassFqn) return undefined;
    const ancestry = lineage
      .filter((n) => n.lineageRole === "ancestor" || n.lineageRole === "self")
      .sort((a, b) => b.depth - a.depth)
      .map((n) => n.className);
    return Object.fromEntries(fields.map((f) => [f.fieldName, ancestry]));
  }, [fields, lineage, documentClassFqn]);

  const resolvedFields = useMemo((): MetaClassField[] => {
    if (fields.length > 0) return fields;
    const flat = isSchemaRecord(flattenedSchema) ? flattenedSchema : null;
    if (!flat) return fields;
    const synthetics = syntheticFieldsFromSchema(flat, rootSchema);
    const declareOn = documentClassFqn ?? "Schema";
    return synthetics.map((s, index) => ({
      fieldName: s.fieldName,
      typeId: null,
      typeName: null,
      typeKind: null,
      required: s.required,
      declaredOnClassId: index,
      declaredOnClassName: declareOn,
      definedAtDepth: 0,
      isLocal: true,
    }));
  }, [fields, flattenedSchema, rootSchema, documentClassFqn]);

  const editorFlattenedSchema = useMemo(() => {
    if (!isSchemaRecord(flattenedSchema) || resolvedFields.length === 0) return flattenedSchema;
    const names = new Set(resolvedFields.map((f) => f.fieldName));
    const props = flattenedSchema.properties;
    const nextProps =
      props && typeof props === "object" && !Array.isArray(props)
        ? Object.fromEntries(
            Object.entries(props as Record<string, unknown>).filter(([key]) => names.has(key)),
          )
        : props;
    const required = Array.isArray(flattenedSchema.required)
      ? flattenedSchema.required.filter((key): key is string => typeof key === "string" && names.has(key))
      : flattenedSchema.required;
    return { ...flattenedSchema, properties: nextProps, required };
  }, [flattenedSchema, resolvedFields]);

  return (
    <SchemaPropertyGridSurface
      fields={resolvedFields}
      schema={editorFlattenedSchema}
      rootSchema={rootSchema}
      bundledSchema={bundledSchema}
      registry={registry}
      catalogResolver={catalogResolver}
      documentClassFqn={documentClassFqn}
      declaringClassAncestryByField={declaringClassAncestryByField}
      initialDocument={initialDocument}
      onSubmit={onSubmit}
      submitLabel={submitLabel}
      disabled={disabled}
      headerSlot={headerSlot}
      depth={0}
    />
  );
}
