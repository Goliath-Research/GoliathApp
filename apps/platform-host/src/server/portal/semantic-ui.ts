import "server-only";

import {
  filterVisibleAttributes,
  findRestrictedWriteKeys,
  isPlatformSemanticNamespace,
  isRestrictedSensitivity,
  resolveRecordMetaObjectId,
  resolveRecordPrimaryKey,
  stripRestrictedFieldsFromRecord,
  type SemanticAttributeMeta,
  type SemanticEntityMeta,
  type SemanticMethodInvokeResult,
  type SemanticMethodMeta,
  type SemanticNamespaceMeta,
  type SemanticNavBindingMeta,
  type SemanticRelationMeta,
} from "@goliath/platform-ui";
import {
  PortalBridgeMisconfiguredError,
  PortalForbiddenError,
  PortalMetaConflictError,
  PortalMetaNotFoundError,
  PortalMetaValidationError,
  PortalSessionDeniedError,
  PortalStepUpRequiredError,
  portalOperatorNavTree,
  portalSessionMetaObjGet,
  portalSessionMetaObjList,
  portalSessionResolve,
} from "./bridge";
import {
  ExographConfigError,
  ExographRequestError,
  semanticInvokeMethod,
  semanticListActionBindings,
  semanticListAttributes,
  semanticListCatalog,
  semanticListEntities,
  semanticListNamespaces,
  semanticListNavBindings,
  semanticListRelations,
  semanticRunRequest,
  semanticSaveEntityObject,
  semanticTraverseRelation,
  type SemanticBackendSource,
  type SemanticCatalogEntryRow,
} from "./exograph";

export type SemanticCatalogScope = "admin" | "entities" | "all";

export type DiscoveredSemanticCatalog = {
  scope: SemanticCatalogScope;
  source: SemanticBackendSource;
  namespaces: SemanticNamespaceMeta[];
  entities: SemanticEntityMeta[];
  catalogEntries: SemanticCatalogEntryRow[];
  navBindings: SemanticNavBindingMeta[];
};

export type SemanticEntityListResult = {
  entity: SemanticEntityMeta;
  attributes: SemanticAttributeMeta[];
  restrictedCount: number;
  relations: SemanticRelationMeta[];
  methods: SemanticMethodMeta[];
  rows: Record<string, unknown>[];
  totalCount: number;
  page: number;
  pageSize: number;
  source: SemanticBackendSource;
  listNotice?: string | null;
};

export type SemanticEntityDetailResult = {
  entity: SemanticEntityMeta;
  recordId: string;
  metaObjectId: number | null;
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
  source: SemanticBackendSource;
};

/**
 * Return true when an error is a typed portal/semantic error or carries a known
 * `GS###` SQLSTATE so server-rendered entity pages render a `g-host-error` panel
 * instead of crashing with HTTP 500.
 */
export function isKnownPortalError(err: unknown): err is Error {
  if (!(err instanceof Error)) {
    return false;
  }
  if (
    err instanceof PortalForbiddenError ||
    err instanceof PortalMetaNotFoundError ||
    err instanceof PortalMetaValidationError ||
    err instanceof PortalMetaConflictError ||
    err instanceof PortalStepUpRequiredError ||
    err instanceof PortalBridgeMisconfiguredError ||
    err instanceof ExographConfigError ||
    err instanceof ExographRequestError
  ) {
    return true;
  }
  const pgCode = (err as { code?: unknown }).code;
  if (typeof pgCode === "string" && /^GS\d{3}$/i.test(pgCode)) {
    return true;
  }
  return /\bGS\d{3}\b/i.test(err.message);
}

/**
 * Check whether the active session is authorized for Global Administration (`platform`/`portal`/`core`).
 * Allowed for:
 * - God Architect (userId === 1 or activeRoleName === "god_architect")
 * - Any active role with a Role2Node grant to `/app/admin` or `/app/admin/*`
 */
export async function isGlobalAdminAuthorized(sessionToken: string): Promise<boolean> {
  const session = await portalSessionResolve(sessionToken);
  if (!session || session.revoked) {
    throw new PortalSessionDeniedError("session denied");
  }
  if (session.userId === 1 || session.activeRoleName === "god_architect") {
    return true;
  }
  const navRows = await portalOperatorNavTree(sessionToken);
  return navRows.some(
    (row) => row.nodePath === "/app/admin" || (row.nodePath?.startsWith("/app/admin/") ?? false),
  );
}

export async function assertGlobalAdminAuthorized(sessionToken: string): Promise<void> {
  const allowed = await isGlobalAdminAuthorized(sessionToken);
  if (!allowed) {
    throw new PortalForbiddenError(
      "Global Administration requires God Architect or an authorized admin role",
    );
  }
}

function findPrimaryRequestCode(
  namespace: string,
  entityCode: string,
  catalogEntries: readonly SemanticCatalogEntryRow[],
): string | null {
  const matching = catalogEntries.filter(
    (entry) => entry.namespace === namespace && entry.entityCode === entityCode,
  );
  if (matching.length === 0) return null;
  const listReq = matching.find(
    (entry) =>
      entry.requestCode.includes("list") ||
      entry.requestCode.endsWith(".all") ||
      entry.requestCode.endsWith("_all"),
  );
  return (listReq ?? matching[0])!.requestCode;
}

export async function discoverSemanticCatalog(
  sessionToken: string,
  scope: SemanticCatalogScope = "all",
): Promise<DiscoveredSemanticCatalog> {
  if (scope === "admin") {
    await assertGlobalAdminAuthorized(sessionToken);
  }

  const [{ namespaces, source }, { entities }, { entries: catalogEntries }] = await Promise.all([
    semanticListNamespaces(sessionToken),
    semanticListEntities(sessionToken),
    semanticListCatalog(sessionToken).catch(() => ({ entries: [] as SemanticCatalogEntryRow[], source: "postgres" as SemanticBackendSource })),
  ]);

  let navBindings: SemanticNavBindingMeta[] = [];
  try {
    const res = await semanticListNavBindings(sessionToken);
    navBindings = res.bindings;
  } catch {
    navBindings = [];
  }

  const matchesScope = (ns: string): boolean => {
    switch (scope) {
      case "admin":
        return isPlatformSemanticNamespace(ns);
      case "entities":
        return !isPlatformSemanticNamespace(ns);
      case "all":
        return true;
      default: {
        const _exhaustive: never = scope;
        return Boolean(_exhaustive);
      }
    }
  };

  const filteredNamespaces = namespaces.filter((ns) => matchesScope(ns.code));
  const filteredEntities: SemanticEntityMeta[] = entities
    .filter((ent) => matchesScope(ent.namespace))
    .map((ent) => ({
      id: ent.id,
      namespace: ent.namespace,
      code: ent.code,
      displayName: ent.displayName,
      schemaVersion: ent.schemaVersion,
      metaClassName: ent.metaClassName,
      primaryRequestCode: findPrimaryRequestCode(ent.namespace, ent.code, catalogEntries),
    }));

  const filteredBindings = navBindings.filter(
    (binding) => !binding.namespace || matchesScope(binding.namespace),
  );

  return {
    scope,
    source,
    namespaces: filteredNamespaces,
    entities: filteredEntities,
    catalogEntries: catalogEntries.filter((e) => matchesScope(e.namespace)),
    navBindings: filteredBindings,
  };
}

async function resolveEntityOrThrow(
  sessionToken: string,
  namespace: string,
  entityCode: string,
): Promise<{
  entity: SemanticEntityMeta;
  allEntities: SemanticEntityMeta[];
  catalogEntries: SemanticCatalogEntryRow[];
  source: SemanticBackendSource;
}> {
  if (isPlatformSemanticNamespace(namespace)) {
    await assertGlobalAdminAuthorized(sessionToken);
  }
  const [{ entities, source }, { entries: catalogEntries }] = await Promise.all([
    semanticListEntities(sessionToken),
    semanticListCatalog(sessionToken).catch(() => ({ entries: [] as SemanticCatalogEntryRow[], source: "postgres" as SemanticBackendSource })),
  ]);

  const allEntities: SemanticEntityMeta[] = entities.map((ent) => ({
    id: ent.id,
    namespace: ent.namespace,
    code: ent.code,
    displayName: ent.displayName,
    schemaVersion: ent.schemaVersion,
    metaClassName: ent.metaClassName,
    primaryRequestCode: findPrimaryRequestCode(ent.namespace, ent.code, catalogEntries),
  }));

  const found = allEntities.find(
    (e) => e.namespace === namespace && e.code === entityCode,
  );
  if (!found) {
    throw new PortalMetaNotFoundError(`semantic entity ${namespace}.${entityCode} not found`);
  }
  return { entity: found, allEntities, catalogEntries, source };
}

function getMissingRequiredParams(
  paramsSchema: Record<string, unknown> | null | undefined,
): string[] {
  if (!paramsSchema || !Array.isArray(paramsSchema.required)) {
    return [];
  }
  return paramsSchema.required
    .filter((k): k is string => typeof k === "string" && k.trim() !== "" && k !== "limit");
}

function shouldSendLimitParam(
  paramsSchema: Record<string, unknown> | null | undefined,
): boolean {
  if (!paramsSchema) {
    return true;
  }
  const props = paramsSchema.properties;
  if (props && typeof props === "object" && !Array.isArray(props) && Object.prototype.hasOwnProperty.call(props, "limit")) {
    return true;
  }
  return paramsSchema.additionalProperties !== false;
}

async function fetchMetaClassRows(
  sessionToken: string,
  metaClassName: string,
  limit: number,
): Promise<{ rows: Record<string, unknown>[]; source: SemanticBackendSource; listNotice: string | null }> {
  const objects = await portalSessionMetaObjList(
    sessionToken,
    metaClassName,
    false,
    limit,
    0,
  );
  const rows = objects.map((obj) => ({
    obj_id: obj.objId,
    class_name: obj.className,
    display_label: obj.displayLabel,
    updated_at_utc: obj.updatedAtUtc,
  }));
  return { rows, source: "postgres", listNotice: null };
}

async function fetchEntityRows(
  sessionToken: string,
  entity: SemanticEntityMeta,
  catalogEntries: readonly SemanticCatalogEntryRow[] = [],
  limit = 200,
): Promise<{ rows: Record<string, unknown>[]; source: SemanticBackendSource; listNotice: string | null }> {
  if (entity.primaryRequestCode) {
    const primaryEntry = catalogEntries.find(
      (entry) => entry.requestCode === entity.primaryRequestCode,
    );
    const paramsSchema = primaryEntry?.paramsSchema ?? null;
    const missingRequired = getMissingRequiredParams(paramsSchema);
    if (missingRequired.length > 0) {
      if (entity.metaClassName) {
        return fetchMetaClassRows(sessionToken, entity.metaClassName, limit);
      }
      return {
        rows: [],
        source: "postgres",
        listNotice: `This view requires parameters that are not supplied by the generic list page (${missingRequired.join(", ")}).`,
      };
    }

    const sendLimit = shouldSendLimitParam(paramsSchema);
    try {
      const res = await semanticRunRequest(
        sessionToken,
        entity.primaryRequestCode,
        sendLimit ? { limit } : {},
        "1",
      );
      return { ...res, listNotice: null };
    } catch (err) {
      if (err instanceof PortalMetaValidationError) {
        if (sendLimit && /unknown param limit/i.test(err.message)) {
          const retry = await semanticRunRequest(
            sessionToken,
            entity.primaryRequestCode,
            {},
            "1",
          );
          return { ...retry, listNotice: null };
        }
        if (/missing required param/i.test(err.message)) {
          if (entity.metaClassName) {
            return fetchMetaClassRows(sessionToken, entity.metaClassName, limit);
          }
          return {
            rows: [],
            source: "postgres",
            listNotice: err.message,
          };
        }
      }
      throw err;
    }
  }
  if (entity.metaClassName) {
    return fetchMetaClassRows(sessionToken, entity.metaClassName, limit);
  }
  return { rows: [], source: "postgres", listNotice: null };
}

function applyListQuery(
  rows: Record<string, unknown>[],
  options: {
    search?: string;
    sortBy?: string;
    sortDir?: "asc" | "desc";
    page?: number;
    pageSize?: number;
  },
): { rows: Record<string, unknown>[]; totalCount: number; page: number; pageSize: number } {
  const search = (options.search ?? "").trim().toLowerCase();
  let filtered = rows;
  if (search) {
    const terms = search.split(/\s+/).filter(Boolean);
    filtered = rows.filter((row) => {
      const hay = Object.values(row)
        .map((v) => (v == null ? "" : String(v)))
        .join(" ")
        .toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }

  if (options.sortBy) {
    const key = options.sortBy;
    const dir = options.sortDir === "desc" ? -1 : 1;
    filtered = [...filtered].sort((a, b) => {
      const va = a[key];
      const vb = b[key];
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      if (typeof va === "number" && typeof vb === "number") return (va - vb) * dir;
      return String(va).localeCompare(String(vb), undefined, { numeric: true, sensitivity: "base" }) * dir;
    });
  }

  const pageSize = Math.min(Math.max(options.pageSize ?? 25, 1), 200);
  const page = Math.max(options.page ?? 1, 1);
  const start = (page - 1) * pageSize;
  return {
    rows: filtered.slice(start, start + pageSize),
    totalCount: filtered.length,
    page,
    pageSize,
  };
}

export async function loadSemanticEntityList(
  sessionToken: string,
  namespace: string,
  entityCode: string,
  query: {
    search?: string;
    sortBy?: string;
    sortDir?: "asc" | "desc";
    page?: number;
    pageSize?: number;
  } = {},
): Promise<SemanticEntityListResult> {
  const { entity, catalogEntries } = await resolveEntityOrThrow(sessionToken, namespace, entityCode);

  const [{ attributes: allAttributes }, { relations }, methodsRes, rowsRes] = await Promise.all([
    semanticListAttributes(sessionToken, entity.id).catch(() => ({
      attributes: [] as SemanticAttributeMeta[],
      source: "postgres" as SemanticBackendSource,
    })),
    semanticListRelations(sessionToken, entity.id).catch(() => ({
      relations: [] as SemanticRelationMeta[],
      source: "postgres" as SemanticBackendSource,
    })),
    semanticListActionBindings(sessionToken, entity.id).catch(() => ({
      methods: [] as SemanticMethodMeta[],
      source: "postgres" as SemanticBackendSource,
    })),
    fetchEntityRows(sessionToken, entity, catalogEntries),
  ]);

  const restrictedCount = allAttributes.filter((a) => isRestrictedSensitivity(a.sensitivity)).length;
  const visibleAttributes = filterVisibleAttributes(allAttributes);
  const sanitizedRows = rowsRes.rows.map((row) =>
    stripRestrictedFieldsFromRecord(row, allAttributes),
  );
  const paged = applyListQuery(sanitizedRows, query);

  return {
    entity,
    attributes: visibleAttributes,
    restrictedCount,
    relations,
    methods: methodsRes.methods,
    rows: paged.rows,
    totalCount: paged.totalCount,
    page: paged.page,
    pageSize: paged.pageSize,
    source: rowsRes.source,
    listNotice: rowsRes.listNotice,
  };
}

export async function loadSemanticEntityDetail(
  sessionToken: string,
  namespace: string,
  entityCode: string,
  recordId: string,
): Promise<SemanticEntityDetailResult> {
  const { entity, allEntities, catalogEntries } = await resolveEntityOrThrow(
    sessionToken,
    namespace,
    entityCode,
  );

  const [{ attributes: allAttributes }, { relations }, methodsRes, rowsRes] = await Promise.all([
    semanticListAttributes(sessionToken, entity.id).catch(() => ({
      attributes: [] as SemanticAttributeMeta[],
      source: "postgres" as SemanticBackendSource,
    })),
    semanticListRelations(sessionToken, entity.id).catch(() => ({
      relations: [] as SemanticRelationMeta[],
      source: "postgres" as SemanticBackendSource,
    })),
    semanticListActionBindings(sessionToken, entity.id).catch(() => ({
      methods: [] as SemanticMethodMeta[],
      source: "postgres" as SemanticBackendSource,
    })),
    fetchEntityRows(sessionToken, entity, catalogEntries),
  ]);

  let matchedRow =
    rowsRes.rows.find((row) => resolveRecordPrimaryKey(row, allAttributes) === recordId) ?? null;

  if (!matchedRow && entity.metaClassName && /^\d+$/.test(recordId)) {
    const obj = await portalSessionMetaObjGet(sessionToken, Number.parseInt(recordId, 10));
    if (obj && typeof obj.document === "object" && obj.document !== null) {
      matchedRow = { obj_id: obj.objId, ...(obj.document as Record<string, unknown>) };
    }
  }

  if (!matchedRow) {
    throw new PortalMetaNotFoundError(
      `record ${recordId} not found in ${namespace}.${entityCode}`,
    );
  }

  const sanitizedRecord = stripRestrictedFieldsFromRecord(matchedRow, allAttributes);
  const metaObjectId = resolveRecordMetaObjectId(sanitizedRecord, allAttributes, entity);
  const restrictedCount = allAttributes.filter((a) => isRestrictedSensitivity(a.sensitivity)).length;
  const visibleAttributes = filterVisibleAttributes(allAttributes);

  const outgoingEdges = relations.filter((r) => r.sourceEntityId === entity.id);
  const incomingEdges = relations.filter(
    (r) => r.targetEntityId === entity.id && r.sourceEntityId !== entity.id,
  );

  const entityAttrsCache = new Map<number, SemanticAttributeMeta[]>();
  const getEntityAttrs = async (eid: number): Promise<SemanticAttributeMeta[]> => {
    if (entityAttrsCache.has(eid)) return entityAttrsCache.get(eid)!;
    const res = await semanticListAttributes(sessionToken, eid).catch(() => ({
      attributes: [] as SemanticAttributeMeta[],
    }));
    entityAttrsCache.set(eid, res.attributes);
    return res.attributes;
  };

  const outgoingRelations = await Promise.all(
    outgoingEdges.map(async (rel) => {
      const targetEntity = allEntities.find((e) => e.id === rel.targetEntityId);
      const targetReq = targetEntity
        ? findPrimaryRequestCode(targetEntity.namespace, targetEntity.code, catalogEntries)
        : null;
      const targetAttrs = await getEntityAttrs(rel.targetEntityId);
      const traversed = await semanticTraverseRelation(sessionToken, {
        sourceEntity: `${entity.namespace}.${entity.code}`,
        relationCode: rel.code,
        sourceRecord: sanitizedRecord,
        targetRequestCode: targetReq,
        sourceAttributeCode: rel.sourceAttributeCode,
        targetAttributeCode: rel.targetAttributeCode,
        limit: 50,
      }).catch(() => ({ rows: [] as Record<string, unknown>[] }));

      return {
        relation: rel,
        rows: traversed.rows.map((r) => stripRestrictedFieldsFromRecord(r, targetAttrs)),
        targetAttributes: filterVisibleAttributes(targetAttrs),
      };
    }),
  );

  const incomingRelations = await Promise.all(
    incomingEdges.map(async (rel) => {
      const sourceEntity = allEntities.find((e) => e.id === rel.sourceEntityId);
      const sourceReq = sourceEntity
        ? findPrimaryRequestCode(sourceEntity.namespace, sourceEntity.code, catalogEntries)
        : null;
      const sourceAttrs = await getEntityAttrs(rel.sourceEntityId);
      const traversed = await semanticTraverseRelation(sessionToken, {
        sourceEntity: `${entity.namespace}.${entity.code}`,
        relationCode: rel.inverseCode ?? rel.code,
        sourceRecord: sanitizedRecord,
        targetRequestCode: sourceReq,
        sourceAttributeCode: rel.targetAttributeCode,
        targetAttributeCode: rel.sourceAttributeCode,
        limit: 50,
      }).catch(() => ({ rows: [] as Record<string, unknown>[] }));

      return {
        relation: rel,
        rows: traversed.rows.map((r) => stripRestrictedFieldsFromRecord(r, sourceAttrs)),
        targetAttributes: filterVisibleAttributes(sourceAttrs),
      };
    }),
  );

  return {
    entity,
    recordId,
    metaObjectId,
    record: sanitizedRecord,
    attributes: visibleAttributes,
    restrictedCount,
    outgoingRelations,
    incomingRelations,
    methods: methodsRes.methods,
    source: rowsRes.source,
  };
}

export async function updateSemanticEntityRecordByKey(
  sessionToken: string,
  namespace: string,
  entityCode: string,
  recordId: string,
  document: Record<string, unknown>,
): Promise<{ objId: number; className: string; operation: string; source: SemanticBackendSource }> {
  const { entity, catalogEntries } = await resolveEntityOrThrow(sessionToken, namespace, entityCode);

  if (!entity.metaClassName) {
    throw new PortalMetaValidationError(
      `semantic entity ${namespace}.${entityCode} is not mapped to a writable Meta class`,
    );
  }

  const [{ attributes: allAttributes }, rowsRes] = await Promise.all([
    semanticListAttributes(sessionToken, entity.id).catch(() => ({
      attributes: [] as SemanticAttributeMeta[],
      source: "postgres" as SemanticBackendSource,
    })),
    fetchEntityRows(sessionToken, entity, catalogEntries),
  ]);

  let matchedRow =
    rowsRes.rows.find((row) => resolveRecordPrimaryKey(row, allAttributes) === recordId) ?? null;

  if (!matchedRow && /^\d+$/.test(recordId)) {
    const obj = await portalSessionMetaObjGet(sessionToken, Number.parseInt(recordId, 10));
    if (obj && typeof obj.document === "object" && obj.document !== null) {
      matchedRow = { obj_id: obj.objId, ...(obj.document as Record<string, unknown>) };
    }
  }

  if (!matchedRow) {
    throw new PortalMetaNotFoundError(
      `record ${recordId} not found in ${namespace}.${entityCode}`,
    );
  }

  const metaObjectId = resolveRecordMetaObjectId(matchedRow, allAttributes, entity);
  if (metaObjectId === null) {
    throw new PortalMetaValidationError(
      `record ${recordId} in ${namespace}.${entityCode} does not carry a Meta object ID and cannot be updated`,
    );
  }

  const restrictedHits = findRestrictedWriteKeys(document, allAttributes);
  if (restrictedHits.length > 0) {
    throw new PortalForbiddenError(
      `GS403: restricted attribute(s) (${restrictedHits.join(", ")}) cannot be written in plaintext`,
    );
  }

  const { result, source } = await semanticSaveEntityObject(sessionToken, {
    className: entity.metaClassName,
    objId: metaObjectId,
    document,
  });
  return { ...result, source };
}

export async function saveSemanticEntityRecord(
  sessionToken: string,
  namespace: string,
  entityCode: string,
  objId: number | null,
  document: Record<string, unknown>,
): Promise<{ objId: number; className: string; operation: string; source: SemanticBackendSource }> {
  const { entity } = await resolveEntityOrThrow(sessionToken, namespace, entityCode);

  const { attributes: allAttributes } = await semanticListAttributes(sessionToken, entity.id).catch(
    () => ({ attributes: [] as SemanticAttributeMeta[] }),
  );
  const restrictedHits = findRestrictedWriteKeys(document, allAttributes);
  if (restrictedHits.length > 0) {
    throw new PortalForbiddenError(
      `GS403: restricted attribute(s) (${restrictedHits.join(", ")}) cannot be written in plaintext`,
    );
  }

  if (!entity.metaClassName) {
    throw new PortalMetaValidationError(
      `semantic entity ${namespace}.${entityCode} is not mapped to a writable Meta class`,
    );
  }

  const { result, source } = await semanticSaveEntityObject(sessionToken, {
    className: entity.metaClassName,
    objId,
    document,
  });
  return { ...result, source };
}

export async function invokeSemanticMethodGuarded(
  sessionToken: string,
  input: {
    actionName: string;
    entityId?: number | null;
    namespace?: string | null;
    recordId?: string | null;
    params?: Record<string, unknown>;
  },
): Promise<{ result: SemanticMethodInvokeResult; source: SemanticBackendSource }> {
  if (!input.actionName || !input.actionName.trim()) {
    throw new PortalMetaValidationError("actionName is required");
  }
  if (input.namespace && isPlatformSemanticNamespace(input.namespace)) {
    await assertGlobalAdminAuthorized(sessionToken);
  }
  if (input.entityId != null) {
    const { attributes } = await semanticListAttributes(sessionToken, input.entityId).catch(() => ({
      attributes: [] as SemanticAttributeMeta[],
    }));
    const restrictedHits = findRestrictedWriteKeys(input.params ?? {}, attributes);
    if (restrictedHits.length > 0) {
      throw new PortalForbiddenError(
        `GS403: restricted attribute(s) (${restrictedHits.join(", ")}) cannot be passed in plaintext`,
      );
    }
  }
  return semanticInvokeMethod(sessionToken, {
    actionName: input.actionName.trim(),
    entityId: input.entityId ?? null,
    recordId: input.recordId ?? null,
    params: input.params ?? {},
  });
}
