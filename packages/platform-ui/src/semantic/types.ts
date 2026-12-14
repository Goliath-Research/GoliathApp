/**
 * Shared Semantic UI Phase 2 metadata types, G1 restricted-field guards,
 * platform-namespace classification, UTC timestamp helpers, and typed parameter parsers.
 * 100% child-app agnostic.
 */

export const PLATFORM_SEMANTIC_NAMESPACES = ["platform", "portal", "core"] as const;

export type PlatformSemanticNamespace = (typeof PLATFORM_SEMANTIC_NAMESPACES)[number];

export type SemanticAttributeSensitivity = "none" | "internal" | "sensitive" | "restricted";

export type SemanticJsonType = "string" | "integer" | "number" | "boolean";

export type SemanticAttributeRole = "list" | "detail" | "filter" | "key" | "meta_key";

export type SemanticAttributeMeta = {
  id: number;
  entityId: number;
  code: string;
  columnName: string;
  jsonType: SemanticJsonType;
  role: SemanticAttributeRole;
  filterableOps: string[];
  sensitivity: SemanticAttributeSensitivity;
  required?: boolean;
  readOnly?: boolean;
  enumValues?: string[];
  format?: "date-time" | "date" | "time" | null;
  referenceKind?: string | null;
  referenceEntity?: string | null;
  displayName?: string;
  description?: string;
};

export type SemanticNamespaceMeta = {
  code: string;
  displayName: string;
  ownerApp: string;
};

export type SemanticEntityMeta = {
  id: number;
  namespace: string;
  code: string;
  displayName: string;
  description?: string;
  schemaVersion: string;
  metaClassName: string | null;
  primaryRequestCode?: string | null;
};

export type SemanticRelationCardinality =
  | "one_to_one"
  | "one_to_many"
  | "many_to_one"
  | "many_to_many";

export type SemanticRelationMeta = {
  id: number;
  namespace: string;
  sourceEntityId: number;
  sourceNamespace: string;
  sourceEntityCode: string;
  targetEntityId: number;
  targetNamespace: string;
  targetEntityCode: string;
  code: string;
  displayName: string;
  description: string;
  inverseCode: string | null;
  cardinality: SemanticRelationCardinality;
  minCard: number;
  maxCard: number | null;
  isHierarchical: boolean;
  sourceAttributeCode: string | null;
  targetAttributeCode: string | null;
  navigationRole: string;
  allowedTransitions: string[];
  metaLinkId: number | null;
};

export type SemanticNavBindingMeta = {
  id: number;
  entityId: number | null;
  requestId: number | null;
  navTreeId: number;
  permissionCode: string | null;
  namespace: string | null;
  entityCode: string | null;
  entityDisplayName: string | null;
  requestCode: string | null;
  caption: string;
  nodePath: string | null;
};

export type SemanticMethodParamMeta = {
  name: string;
  label: string;
  jsonType: SemanticJsonType;
  required: boolean;
  nullable: boolean;
  defaultValue?: string | number | boolean | null;
  format?: "date-time" | "date" | "time" | null;
  enumValues?: string[];
  referenceKind?: string | null;
  referenceEntity?: string | null;
  description?: string;
};

export type SemanticMethodMeta = {
  workflowActionId: number;
  actionName: string;
  methodId: number | null;
  methodName: string;
  className: string | null;
  entityId: number | null;
  entityNamespace: string | null;
  entityCode: string | null;
  description: string;
  implKind: string;
  implRef: string;
  stepUpRequired: boolean;
  parameters: SemanticMethodParamMeta[];
};

export type SemanticMethodInvokeResult = {
  invocationId: string;
  actionName: string;
  className: string | null;
  methodName: string | null;
  entityId: number | null;
  recordId: string | null;
  status: string;
  invokedAtUtc: string;
  paramsAccepted: Record<string, unknown>;
};

export function isPlatformSemanticNamespace(namespace: string | null | undefined): boolean {
  const normalized = (namespace ?? "").trim().toLowerCase();
  return (PLATFORM_SEMANTIC_NAMESPACES as readonly string[]).includes(normalized);
}

export function isRestrictedSensitivity(sensitivity: string | null | undefined): boolean {
  return (sensitivity ?? "").trim().toLowerCase() === "restricted";
}

/** Determine whether an attribute must be rendered read-only and omitted from form write payloads. */
export function isAttributeReadOnly(
  attr: Pick<SemanticAttributeMeta, "role" | "sensitivity" | "readOnly">,
  mode: "create" | "edit",
): boolean {
  if (attr.readOnly) return true;
  if (attr.role === "meta_key") return true;
  if (mode === "edit" && attr.role === "key") return true;
  if (attr.sensitivity === "internal" || isRestrictedSensitivity(attr.sensitivity)) return true;
  return false;
}

/** G1 guard: exclude `'restricted'` attributes from UI rendering and forms. */
export function filterVisibleAttributes(
  attributes: readonly SemanticAttributeMeta[],
): SemanticAttributeMeta[] {
  return attributes.filter((attr) => !isRestrictedSensitivity(attr.sensitivity));
}

/** G1 guard: strip `'restricted'` attribute keys (code or columnName) from a record. */
export function stripRestrictedFieldsFromRecord(
  record: Record<string, unknown>,
  attributes: readonly SemanticAttributeMeta[],
): Record<string, unknown> {
  const restrictedKeys = new Set<string>();
  for (const attr of attributes) {
    if (isRestrictedSensitivity(attr.sensitivity)) {
      restrictedKeys.add(attr.code);
      restrictedKeys.add(attr.columnName);
    }
  }
  if (restrictedKeys.size === 0) {
    return { ...record };
  }
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!restrictedKeys.has(key)) {
      clean[key] = value;
    }
  }
  return clean;
}

/** G1 guard: detect any attempted plaintext write to `'restricted'` attributes. */
export function findRestrictedWriteKeys(
  payload: Record<string, unknown>,
  attributes: readonly SemanticAttributeMeta[],
): string[] {
  const hits: string[] = [];
  for (const attr of attributes) {
    if (!isRestrictedSensitivity(attr.sensitivity)) continue;
    if (
      Object.prototype.hasOwnProperty.call(payload, attr.code) &&
      payload[attr.code] !== undefined
    ) {
      hits.push(attr.code);
    } else if (
      Object.prototype.hasOwnProperty.call(payload, attr.columnName) &&
      payload[attr.columnName] !== undefined
    ) {
      hits.push(attr.columnName);
    }
  }
  return hits;
}

export function isUtcTimestampField(
  code: string,
  format?: string | null,
): boolean {
  if (format === "date-time") return true;
  const lower = code.toLowerCase();
  return lower.endsWith("_at_utc") || lower.endsWith("_utc") || lower.endsWith("atutc");
}

/** Convert an HTML datetime-local value (interpreted as UTC) to canonical ISO-8601 UTC string. */
export function utcIsoFromDateTimeInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/[zZ]$|[+-]\d{2}:\d{2}$/.test(trimmed)) {
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  const withSeconds = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(trimmed)
    ? `${trimmed}:00Z`
    : `${trimmed}Z`;
  const parsed = new Date(withSeconds);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/** Format an ISO-8601 UTC timestamp for an HTML datetime-local input (YYYY-MM-DDTHH:mm). */
export function dateTimeInputFromUtcIso(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toISOString().slice(0, 16);
}

export function humanizeCode(code: string): string {
  return code
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._-]+/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
    .trim();
}

function normalizeJsonType(raw: unknown): SemanticJsonType {
  if (raw === "integer" || raw === "number" || raw === "boolean" || raw === "string") {
    return raw;
  }
  return "string";
}

/**
 * Parse a JSON Schema object (such as `wf.workflow_action_schema.input_schema` or
 * `portal.fn_workflow_action_parameter_schema`) into typed `SemanticMethodParamMeta[]`.
 * Never produces raw JSON textarea fields; complex/unknown types fall back to typed string/ref inputs.
 */
export function parseActionParamsSchemaToMeta(
  schema: Record<string, unknown> | null | undefined,
): SemanticMethodParamMeta[] {
  if (!schema || typeof schema !== "object") return [];
  const rawProps = schema.properties;
  if (!rawProps || typeof rawProps !== "object") return [];
  const requiredSet = new Set<string>(
    Array.isArray(schema.required) ? schema.required.map((r) => String(r)) : [],
  );

  const out: SemanticMethodParamMeta[] = [];
  for (const [name, propVal] of Object.entries(rawProps as Record<string, unknown>)) {
    if (!propVal || typeof propVal !== "object") continue;
    const prop = propVal as Record<string, unknown>;
    let nullable = false;
    let base: Record<string, unknown> = prop;

    if (Array.isArray(prop.anyOf)) {
      const alts = prop.anyOf.filter(
        (item): item is Record<string, unknown> => Boolean(item && typeof item === "object"),
      );
      if (alts.some((item) => item.type === "null")) {
        nullable = true;
      }
      const nonNull = alts.find((item) => item.type !== "null");
      if (nonNull) base = { ...prop, ...nonNull };
    } else if (Array.isArray(prop.type)) {
      const types = prop.type.map((t) => String(t));
      if (types.includes("null")) nullable = true;
      const nonNullType = types.find((t) => t !== "null");
      if (nonNullType) base = { ...prop, type: nonNullType };
    }

    const jsonType = normalizeJsonType(base.type);
    const enumValues = Array.isArray(base.enum)
      ? base.enum.map((v) => String(v))
      : undefined;
    const rawFormat = typeof base.format === "string" ? base.format : null;
    const format: SemanticMethodParamMeta["format"] =
      rawFormat === "date-time" || rawFormat === "date" || rawFormat === "time"
        ? rawFormat
        : isUtcTimestampField(name, rawFormat)
          ? "date-time"
          : null;

    const rawRef = base["x-goliath-ref"];
    let referenceKind: string | null = null;
    if (typeof rawRef === "string" && rawRef.trim()) {
      referenceKind = rawRef.trim();
    } else if (rawRef && typeof rawRef === "object" && typeof (rawRef as Record<string, unknown>).kind === "string") {
      referenceKind = String((rawRef as Record<string, unknown>).kind).trim();
    }

    const rawRel = base["x-goliath-relation"];
    let referenceEntity: string | null = null;
    if (rawRel && typeof rawRel === "object" && typeof (rawRel as Record<string, unknown>).target_entity === "string") {
      referenceEntity = String((rawRel as Record<string, unknown>).target_entity).trim();
    }

    const defaultVal =
      typeof prop.default === "string" ||
      typeof prop.default === "number" ||
      typeof prop.default === "boolean"
        ? prop.default
        : prop.default === null
          ? null
          : undefined;

    out.push({
      name,
      label: typeof prop.title === "string" && prop.title.trim() ? prop.title.trim() : humanizeCode(name),
      jsonType,
      required: requiredSet.has(name),
      nullable,
      defaultValue: defaultVal,
      format,
      enumValues,
      referenceKind,
      referenceEntity,
      description: typeof prop.description === "string" ? prop.description : undefined,
    });
  }

  return out;
}

/** Determine the primary key value of a semantic record using its key attribute or common ID fallbacks. */
export function resolveRecordPrimaryKey(
  record: Record<string, unknown>,
  attributes: readonly SemanticAttributeMeta[],
): string {
  const keyAttr = attributes.find((a) => a.role === "key");
  if (keyAttr) {
    const val = record[keyAttr.code] ?? record[keyAttr.columnName];
    if (val != null && String(val).trim() !== "") return String(val);
  }
  for (const fallback of ["id", "obj_id", "objId", "ID", "code"]) {
    const val = record[fallback];
    if (val != null && String(val).trim() !== "") return String(val);
  }
  const firstIdKey = Object.keys(record).find((k) => k.endsWith("_id") || k.endsWith("Id"));
  if (firstIdKey && record[firstIdKey] != null) return String(record[firstIdKey]);
  return "";
}

const META_OBJECT_KEY_NAMES = new Set(["meta_object_id", "meta_obj_id", "obj_id", "objId"]);

function parsePositiveMetaObjectId(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/**
 * Resolve the real `"Meta"."Objs"."ID"` for a semantic record, or `null` when the record
 * only carries a non-Meta (legacy) key and cannot be updated via `sp_session_meta_obj_update`.
 *
 * Convention (`role = 'meta_key'` in `portal.semantic_attribute`):
 * 1. Entity must have `metaClassName` set.
 * 2. If an attribute has `role === "meta_key"`, read that attribute's value (no fallback to legacy keys).
 * 3. Otherwise, if a `role === "key"` attribute uses a Meta ID name (`obj_id`, `objId`,
 *    `meta_object_id`, `meta_obj_id`), read that value.
 * 4. Otherwise, if the row carries `meta_object_id`, `meta_obj_id`, `obj_id`, or `objId`, read it.
 * 5. Otherwise return `null` so Edit is hidden and PATCH is rejected.
 */
export function resolveRecordMetaObjectId(
  record: Record<string, unknown>,
  attributes: readonly SemanticAttributeMeta[],
  entity: Pick<SemanticEntityMeta, "metaClassName">,
): number | null {
  if (!entity.metaClassName) {
    return null;
  }
  const metaKeyAttr = attributes.find((a) => a.role === "meta_key");
  if (metaKeyAttr) {
    return parsePositiveMetaObjectId(record[metaKeyAttr.code] ?? record[metaKeyAttr.columnName]);
  }
  const keyAttr = attributes.find((a) => a.role === "key");
  if (
    keyAttr &&
    (META_OBJECT_KEY_NAMES.has(keyAttr.code) || META_OBJECT_KEY_NAMES.has(keyAttr.columnName))
  ) {
    return parsePositiveMetaObjectId(record[keyAttr.code] ?? record[keyAttr.columnName]);
  }
  for (const candidate of ["meta_object_id", "meta_obj_id", "obj_id", "objId"]) {
    const parsed = parsePositiveMetaObjectId(record[candidate]);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}
