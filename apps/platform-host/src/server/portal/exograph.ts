import "server-only";

import { createHmac } from "node:crypto";
import type {
  SemanticAttributeMeta,
  SemanticAttributeRole,
  SemanticAttributeSensitivity,
  SemanticJsonType,
  SemanticMethodInvokeResult,
  SemanticMethodMeta,
  SemanticNavBindingMeta,
} from "@goliath/platform-ui";
import {
  PortalForbiddenError,
  PortalMetaConflictError,
  PortalMetaNotFoundError,
  PortalMetaValidationError,
  PortalSessionDeniedError,
  PortalStepUpRequiredError,
  portalSessionInvokeSemanticMethod,
  portalSessionMetaObjInsert,
  portalSessionMetaObjUpdate,
  portalSessionRunSemanticRequest,
  portalSessionSemanticActionBindings,
  portalSessionSemanticAttributes,
  portalSessionSemanticCatalog,
  portalSessionSemanticEntities,
  portalSessionSemanticNamespaces,
  portalSessionSemanticNavBindings,
  portalSessionSemanticRelations,
  type SemanticEntityRow,
  type SemanticNamespaceRow,
  type SemanticRelationRow,
} from "./bridge";

const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_JWT_TTL_SECONDS = 60;

export type SemanticBackendSource = "exograph" | "postgres";

export type ExographConfig = {
  endpointUrl: string;
  jwtSecret: string;
  timeoutMs: number;
};

export type ExographRequestOptions = {
  config?: ExographConfig;
  fetchImpl?: typeof fetch;
};

export type SemanticCatalogEntryRow = {
  requestCode: string;
  version: string;
  namespace: string;
  entityCode: string;
  displayName: string;
  description: string;
  maxRows: number;
  requiredPermission: string | null;
  paramsSchema?: Record<string, unknown> | null;
};

export type MetaMutationResultRow = {
  objId: number;
  className: string;
  operation: string;
};

export class ExographConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExographConfigError";
  }
}

export class ExographRequestError extends Error {
  readonly statusCode: number | null;

  constructor(message: string, statusCode: number | null = null) {
    super(message);
    this.name = "ExographRequestError";
    this.statusCode = statusCode;
  }
}

type GraphQLErrorItem = {
  message?: string;
  extensions?: Record<string, unknown>;
};

type GraphQLResponseEnvelope<TData> = {
  data?: TData | null;
  errors?: GraphQLErrorItem[];
};

type MappedErrorKind =
  | "session_denied"
  | "forbidden"
  | "not_found"
  | "validation"
  | "conflict"
  | "step_up"
  | "generic";

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

function validateExographEndpointUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ExographConfigError("GOLIATH_EXOGRAPH_URL must be a valid URL");
  }
  if (parsed.protocol === "https:") {
    return parsed.toString();
  }
  if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) {
    return parsed.toString();
  }
  throw new ExographConfigError(
    "GOLIATH_EXOGRAPH_URL must use https:// (plain http:// is allowed only for loopback hosts)",
  );
}

function parseTimeoutMs(raw: string | undefined): number {
  if (!raw || !raw.trim()) {
    return DEFAULT_TIMEOUT_MS;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new ExographConfigError("GOLIATH_EXOGRAPH_TIMEOUT_MS must be a valid number");
  }
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.trunc(n)));
}

export function isExographConfigured(): boolean {
  const raw = process.env.GOLIATH_EXOGRAPH_URL?.trim();
  return Boolean(raw);
}

export function resolveExographConfig(): ExographConfig | null {
  const rawUrl = process.env.GOLIATH_EXOGRAPH_URL?.trim();
  if (!rawUrl) {
    return null;
  }
  const endpointUrl = validateExographEndpointUrl(rawUrl);
  const jwtSecret =
    process.env.GOLIATH_EXOGRAPH_JWT_SECRET?.trim() ||
    process.env.EXO_JWT_SECRET?.trim() ||
    "";
  if (!jwtSecret) {
    throw new ExographConfigError(
      "GOLIATH_EXOGRAPH_JWT_SECRET (or EXO_JWT_SECRET) is required when GOLIATH_EXOGRAPH_URL is set",
    );
  }
  const timeoutMs = parseTimeoutMs(process.env.GOLIATH_EXOGRAPH_TIMEOUT_MS);
  return { endpointUrl, jwtSecret, timeoutMs };
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

export function signExographSessionJwt(
  sessionToken: string,
  jwtSecret: string,
  options?: { ttlSeconds?: number; nowEpochSeconds?: number },
): string {
  const token = sessionToken.trim();
  if (!token) {
    throw new PortalSessionDeniedError("missing session token");
  }
  if (!jwtSecret.trim()) {
    throw new ExographConfigError("Exograph JWT signing secret must not be empty");
  }
  const now = options?.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = options?.ttlSeconds ?? DEFAULT_JWT_TTL_SECONDS;
  const header = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      session_token: token,
      iat: now,
      exp: now + ttl,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = base64UrlEncode(
    createHmac("sha256", jwtSecret).update(signingInput).digest(),
  );
  return `${signingInput}.${signature}`;
}

function classifyPortalErrorCode(message: string, httpStatus: number | null): MappedErrorKind {
  if (httpStatus === 401 || /\bGS401\b|session denied|missing session_token/i.test(message)) {
    return "session_denied";
  }
  if (/\bGS428\b|step[- ]?up/i.test(message)) {
    return "step_up";
  }
  if (httpStatus === 403 || /\bGS403\b|permission denied|forbidden|unauthorized/i.test(message)) {
    return "forbidden";
  }
  if (httpStatus === 404 || /\bGS404\b|not found/i.test(message)) {
    return "not_found";
  }
  if (/\bGS409\b|conflict|already exists/i.test(message)) {
    return "conflict";
  }
  if (httpStatus === 400 || /\bGS400\b|invalid/i.test(message)) {
    return "validation";
  }
  return "generic";
}

function throwMappedExographError(message: string, httpStatus: number | null): never {
  const kind = classifyPortalErrorCode(message, httpStatus);
  switch (kind) {
    case "session_denied":
      throw new PortalSessionDeniedError(message);
    case "forbidden":
      throw new PortalForbiddenError(message);
    case "not_found":
      throw new PortalMetaNotFoundError(message);
    case "validation":
      throw new PortalMetaValidationError(message);
    case "conflict":
      throw new PortalMetaConflictError(message);
    case "step_up":
      throw new PortalStepUpRequiredError(message);
    case "generic":
      throw new ExographRequestError(message, httpStatus);
    default: {
      const _exhaustive: never = kind;
      throw new ExographRequestError(`unhandled Exograph error kind: ${String(_exhaustive)}`, httpStatus);
    }
  }
}

export async function executeExographGraphQL<TData>(
  sessionToken: string,
  query: string,
  variables: Record<string, unknown> = {},
  options?: ExographRequestOptions,
): Promise<TData> {
  const cfg = options?.config ?? resolveExographConfig();
  if (!cfg) {
    throw new ExographConfigError("Exograph endpoint is not configured");
  }
  const jwt = signExographSessionJwt(sessionToken, cfg.jwtSecret);
  const fetchFn = options?.fetchImpl ?? fetch;

  let response: Response;
  try {
    response = await fetchFn(cfg.endpointUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ExographRequestError(`Exograph request failed: ${detail}`, null);
  }

  let envelope: GraphQLResponseEnvelope<TData>;
  try {
    envelope = (await response.json()) as GraphQLResponseEnvelope<TData>;
  } catch {
    throwMappedExographError(
      `Exograph returned non-JSON response (HTTP ${response.status})`,
      response.status,
    );
  }

  if (Array.isArray(envelope.errors) && envelope.errors.length > 0) {
    const firstMsg = envelope.errors
      .map((e) => e.message)
      .filter((m): m is string => Boolean(m && m.trim()))
      .join("; ");
    throwMappedExographError(
      firstMsg || `Exograph GraphQL error (HTTP ${response.status})`,
      response.status >= 400 ? response.status : null,
    );
  }

  if (!response.ok) {
    throwMappedExographError(
      `Exograph HTTP error ${response.status}`,
      response.status,
    );
  }

  if (envelope.data === undefined || envelope.data === null) {
    throw new ExographRequestError("Exograph response contained no data", response.status);
  }

  return envelope.data;
}

const QUERY_SEMANTIC_NAMESPACES = `
  query ListSemanticNamespaces {
    semanticNamespaces {
      code
      displayName
      ownerApp
    }
  }
`;

const QUERY_SEMANTIC_ENTITIES = `
  query ListSemanticEntities {
    semanticEntities {
      id
      namespace
      code
      displayName
      schemaVersion
      metaClassId
    }
  }
`;

const QUERY_SEMANTIC_ATTRIBUTES = `
  query ListSemanticAttributes {
    semanticAttributes {
      id
      entityId
      code
      columnName
      jsonType
      role
      filterableOps
      sensitivity
    }
  }
`;

const QUERY_SEMANTIC_RELATIONS = `
  query ListSemanticRelations($entityId: Int) {
    semanticRelations(entityId: $entityId) {
      id
      namespace
      sourceEntityId
      sourceNamespace
      sourceEntityCode
      targetEntityId
      targetNamespace
      targetEntityCode
      code
      displayName
      description
      inverseCode
      cardinality
      minCard
      maxCard
      isHierarchical
      sourceAttributeCode
      targetAttributeCode
      navigationRole
      allowedTransitions
      metaLinkId
    }
  }
`;

const QUERY_SEMANTIC_CATALOG = `
  query ListSemanticCatalog {
    semanticCatalog {
      requestCode
      version
      namespace
      entityCode
      displayName
      description
      maxRows
      requiredPermission
    }
  }
`;

const QUERY_RUN_SEMANTIC_REQUEST = `
  query RunSemanticRequest($requestCode: String!, $params: Json!, $version: String!) {
    runSemanticRequest(requestCode: $requestCode, params: $params, version: $version)
  }
`;

const QUERY_TRAVERSE_SEMANTIC_RELATION = `
  query TraverseSemanticRelation(
    $sourceEntity: String!
    $relationCode: String!
    $sourceRecord: Json!
    $limit: Int
  ) {
    traverseSemanticRelation(
      sourceEntity: $sourceEntity
      relationCode: $relationCode
      sourceRecord: $sourceRecord
      limit: $limit
    )
  }
`;

const MUTATION_SAVE_META_ENTITY_OBJECT = `
  mutation SaveMetaEntityObject($className: String!, $objId: Int, $document: Json!) {
    saveMetaEntityObject(className: $className, objId: $objId, document: $document) {
      objId
      className
      operation
    }
  }
`;

export async function exographListSemanticNamespaces(
  sessionToken: string,
  options?: ExographRequestOptions,
): Promise<SemanticNamespaceRow[]> {
  const data = await executeExographGraphQL<{
    semanticNamespaces: Array<{ code: string; displayName: string; ownerApp: string }>;
  }>(sessionToken, QUERY_SEMANTIC_NAMESPACES, {}, options);
  return (data.semanticNamespaces ?? []).map((row) => ({
    code: String(row.code),
    displayName: String(row.displayName),
    ownerApp: String(row.ownerApp),
  }));
}

export async function exographListSemanticEntities(
  sessionToken: string,
  options?: ExographRequestOptions,
): Promise<SemanticEntityRow[]> {
  const data = await executeExographGraphQL<{
    semanticEntities: Array<{
      id: number;
      namespace: string;
      code: string;
      displayName: string;
      schemaVersion: string;
      metaClassId: number | null;
    }>;
  }>(sessionToken, QUERY_SEMANTIC_ENTITIES, {}, options);
  return (data.semanticEntities ?? []).map((row) => ({
    id: Number(row.id),
    namespace: String(row.namespace),
    code: String(row.code),
    displayName: String(row.displayName),
    schemaVersion: String(row.schemaVersion),
    metaClassName: null,
  }));
}

export async function exographListSemanticRelations(
  sessionToken: string,
  entityId: number | null = null,
  options?: ExographRequestOptions,
): Promise<SemanticRelationRow[]> {
  const data = await executeExographGraphQL<{
    semanticRelations: SemanticRelationRow[];
  }>(sessionToken, QUERY_SEMANTIC_RELATIONS, { entityId }, options);
  return (data.semanticRelations ?? []).map((row) => ({
    id: Number(row.id),
    namespace: String(row.namespace),
    sourceEntityId: Number(row.sourceEntityId),
    sourceNamespace: String(row.sourceNamespace),
    sourceEntityCode: String(row.sourceEntityCode),
    targetEntityId: Number(row.targetEntityId),
    targetNamespace: String(row.targetNamespace),
    targetEntityCode: String(row.targetEntityCode),
    code: String(row.code),
    displayName: String(row.displayName),
    description: String(row.description ?? ""),
    inverseCode: row.inverseCode == null ? null : String(row.inverseCode),
    cardinality: row.cardinality,
    minCard: Number(row.minCard ?? 0),
    maxCard: row.maxCard == null ? null : Number(row.maxCard),
    isHierarchical: Boolean(row.isHierarchical),
    sourceAttributeCode: row.sourceAttributeCode == null ? null : String(row.sourceAttributeCode),
    targetAttributeCode: row.targetAttributeCode == null ? null : String(row.targetAttributeCode),
    navigationRole: String(row.navigationRole ?? "related"),
    allowedTransitions: Array.isArray(row.allowedTransitions)
      ? row.allowedTransitions.map((t) => String(t))
      : [],
    metaLinkId: row.metaLinkId == null ? null : Number(row.metaLinkId),
  }));
}

export async function exographListSemanticCatalog(
  sessionToken: string,
  options?: ExographRequestOptions,
): Promise<SemanticCatalogEntryRow[]> {
  const data = await executeExographGraphQL<{
    semanticCatalog: SemanticCatalogEntryRow[];
  }>(sessionToken, QUERY_SEMANTIC_CATALOG, {}, options);
  return data.semanticCatalog ?? [];
}

export async function exographRunSemanticRequest<TRow = Record<string, unknown>>(
  sessionToken: string,
  requestCode: string,
  params: Record<string, unknown> = {},
  version = "1",
  options?: ExographRequestOptions,
): Promise<TRow[]> {
  const data = await executeExographGraphQL<{
    runSemanticRequest: unknown;
  }>(
    sessionToken,
    QUERY_RUN_SEMANTIC_REQUEST,
    { requestCode, params, version },
    options,
  );
  if (!Array.isArray(data.runSemanticRequest)) {
    return [];
  }
  return data.runSemanticRequest as TRow[];
}

export async function exographTraverseSemanticRelation<TRow = Record<string, unknown>>(
  sessionToken: string,
  sourceEntity: string,
  relationCode: string,
  sourceRecord: Record<string, unknown>,
  limit: number | null = null,
  options?: ExographRequestOptions,
): Promise<TRow | TRow[] | null> {
  const data = await executeExographGraphQL<{
    traverseSemanticRelation: TRow | TRow[] | null;
  }>(
    sessionToken,
    QUERY_TRAVERSE_SEMANTIC_RELATION,
    { sourceEntity, relationCode, sourceRecord, limit },
    options,
  );
  return data.traverseSemanticRelation ?? null;
}

export async function exographSaveMetaEntityObject(
  sessionToken: string,
  input: {
    className: string;
    objId?: number | null;
    document: Record<string, unknown>;
  },
  options?: ExographRequestOptions,
): Promise<MetaMutationResultRow> {
  const data = await executeExographGraphQL<{
    saveMetaEntityObject: MetaMutationResultRow;
  }>(
    sessionToken,
    MUTATION_SAVE_META_ENTITY_OBJECT,
    {
      className: input.className,
      objId: input.objId ?? null,
      document: input.document,
    },
    options,
  );
  return data.saveMetaEntityObject;
}

// ── Graceful Exograph-or-PostgreSQL routing helpers ─────────────────────────

export async function semanticRunRequest(
  sessionToken: string,
  requestCode: string,
  params: Record<string, unknown> = {},
  version = "1",
  options?: ExographRequestOptions,
): Promise<{ rows: Record<string, unknown>[]; source: SemanticBackendSource }> {
  const cfg = options?.config ?? resolveExographConfig();
  if (cfg) {
    const rows = await exographRunSemanticRequest<Record<string, unknown>>(
      sessionToken,
      requestCode,
      params,
      version,
      { ...options, config: cfg },
    );
    return { rows, source: "exograph" };
  }
  const rows = await portalSessionRunSemanticRequest(sessionToken, requestCode, params, version);
  return { rows, source: "postgres" };
}

export async function semanticListRelations(
  sessionToken: string,
  entityId: number | null = null,
  options?: ExographRequestOptions,
): Promise<{ relations: SemanticRelationRow[]; source: SemanticBackendSource }> {
  const cfg = options?.config ?? resolveExographConfig();
  if (cfg) {
    const relations = await exographListSemanticRelations(
      sessionToken,
      entityId,
      { ...options, config: cfg },
    );
    return { relations, source: "exograph" };
  }
  const relations = await portalSessionSemanticRelations(sessionToken, entityId);
  return { relations, source: "postgres" };
}

export async function semanticListNamespaces(
  sessionToken: string,
  options?: ExographRequestOptions,
): Promise<{ namespaces: SemanticNamespaceRow[]; source: SemanticBackendSource }> {
  const cfg = options?.config ?? resolveExographConfig();
  if (cfg) {
    const namespaces = await exographListSemanticNamespaces(
      sessionToken,
      { ...options, config: cfg },
    );
    return { namespaces, source: "exograph" };
  }
  const namespaces = await portalSessionSemanticNamespaces(sessionToken);
  return { namespaces, source: "postgres" };
}

export async function semanticListEntities(
  sessionToken: string,
  options?: ExographRequestOptions,
): Promise<{ entities: SemanticEntityRow[]; source: SemanticBackendSource }> {
  const cfg = options?.config ?? resolveExographConfig();
  if (cfg) {
    const entities = await exographListSemanticEntities(
      sessionToken,
      { ...options, config: cfg },
    );
    return { entities, source: "exograph" };
  }
  const entities = await portalSessionSemanticEntities(sessionToken);
  return { entities, source: "postgres" };
}

export async function exographListSemanticAttributes(
  sessionToken: string,
  entityId: number | null = null,
  options?: ExographRequestOptions,
): Promise<SemanticAttributeMeta[]> {
  const data = await executeExographGraphQL<{
    semanticAttributes: Array<{
      id: number;
      entityId: number;
      code: string;
      columnName: string;
      jsonType: string;
      role: string;
      filterableOps?: string[];
      sensitivity?: string;
    }>;
  }>(sessionToken, QUERY_SEMANTIC_ATTRIBUTES, {}, options);
  const all = (data.semanticAttributes ?? []).map((row) => ({
    id: Number(row.id),
    entityId: Number(row.entityId),
    code: String(row.code),
    columnName: String(row.columnName),
    jsonType: String(row.jsonType) as SemanticJsonType,
    role: String(row.role) as SemanticAttributeRole,
    filterableOps: Array.isArray(row.filterableOps) ? row.filterableOps.map((v) => String(v)) : [],
    sensitivity: String(row.sensitivity ?? "none") as SemanticAttributeSensitivity,
  }));
  return entityId == null ? all : all.filter((attr) => attr.entityId === entityId);
}

export async function semanticListAttributes(
  sessionToken: string,
  entityId: number | null = null,
  options?: ExographRequestOptions,
): Promise<{ attributes: SemanticAttributeMeta[]; source: SemanticBackendSource }> {
  const cfg = options?.config ?? resolveExographConfig();
  if (cfg) {
    const attributes = await exographListSemanticAttributes(
      sessionToken,
      entityId,
      { ...options, config: cfg },
    );
    return { attributes, source: "exograph" };
  }
  const attributes = await portalSessionSemanticAttributes(sessionToken, entityId);
  return { attributes, source: "postgres" };
}

export async function semanticListCatalog(
  sessionToken: string,
  options?: ExographRequestOptions,
): Promise<{ entries: SemanticCatalogEntryRow[]; source: SemanticBackendSource }> {
  const cfg = options?.config ?? resolveExographConfig();
  if (cfg) {
    const entries = await exographListSemanticCatalog(sessionToken, { ...options, config: cfg });
    return { entries, source: "exograph" };
  }
  const entries = await portalSessionSemanticCatalog(sessionToken);
  return { entries, source: "postgres" };
}

export async function semanticTraverseRelation(
  sessionToken: string,
  input: {
    sourceEntity: string;
    relationCode: string;
    sourceRecord: Record<string, unknown>;
    targetRequestCode?: string | null;
    sourceAttributeCode?: string | null;
    targetAttributeCode?: string | null;
    limit?: number | null;
  },
  options?: ExographRequestOptions,
): Promise<{ rows: Record<string, unknown>[]; source: SemanticBackendSource }> {
  const cfg = options?.config ?? resolveExographConfig();
  if (cfg) {
    const traversed = await exographTraverseSemanticRelation<Record<string, unknown>>(
      sessionToken,
      input.sourceEntity,
      input.relationCode,
      input.sourceRecord,
      input.limit ?? null,
      { ...options, config: cfg },
    );
    const rows = Array.isArray(traversed)
      ? traversed
      : traversed && typeof traversed === "object"
        ? [traversed]
        : [];
    return { rows, source: "exograph" };
  }

  // PostgreSQL fallback: run target semantic request and filter by join attributes if present.
  if (!input.targetRequestCode) {
    return { rows: [], source: "postgres" };
  }
  const params: Record<string, unknown> = {};
  if (input.limit != null && input.limit > 0) {
    params.limit = input.limit;
  }
  const sourceVal = input.sourceAttributeCode
    ? input.sourceRecord[input.sourceAttributeCode]
    : undefined;
  if (input.targetAttributeCode && sourceVal != null) {
    params[input.targetAttributeCode] = sourceVal;
  }
  let rawRows: Record<string, unknown>[];
  try {
    rawRows = await portalSessionRunSemanticRequest(
      sessionToken,
      input.targetRequestCode,
      params,
      "1",
    );
  } catch (err) {
    if (err instanceof PortalMetaValidationError) {
      // Retry without optional filter param if target request does not declare that param.
      rawRows = await portalSessionRunSemanticRequest(
        sessionToken,
        input.targetRequestCode,
        input.limit != null && input.limit > 0 ? { limit: input.limit } : {},
        "1",
      );
    } else {
      throw err;
    }
  }
  const filtered =
    input.targetAttributeCode && sourceVal != null
      ? rawRows.filter(
          (row) => String(row[input.targetAttributeCode!] ?? "") === String(sourceVal),
        )
      : rawRows;
  return {
    rows: input.limit != null && input.limit > 0 ? filtered.slice(0, input.limit) : filtered,
    source: "postgres",
  };
}

export async function semanticSaveEntityObject(
  sessionToken: string,
  input: {
    className: string;
    objId?: number | null;
    document: Record<string, unknown>;
  },
  options?: ExographRequestOptions,
): Promise<{ result: MetaMutationResultRow; source: SemanticBackendSource }> {
  const cfg = options?.config ?? resolveExographConfig();
  if (cfg) {
    const result = await exographSaveMetaEntityObject(sessionToken, input, {
      ...options,
      config: cfg,
    });
    return { result, source: "exograph" };
  }
  if (input.objId != null) {
    await portalSessionMetaObjUpdate(sessionToken, input.objId, input.document);
    return {
      result: { objId: input.objId, className: input.className, operation: "update" },
      source: "postgres",
    };
  }
  const objId = await portalSessionMetaObjInsert(sessionToken, input.className, input.document);
  return {
    result: { objId, className: input.className, operation: "create" },
    source: "postgres",
  };
}

export async function semanticListNavBindings(
  sessionToken: string,
): Promise<{ bindings: SemanticNavBindingMeta[]; source: SemanticBackendSource }> {
  const bindings = await portalSessionSemanticNavBindings(sessionToken);
  return { bindings, source: "postgres" };
}

export async function semanticListActionBindings(
  sessionToken: string,
  entityId: number | null = null,
): Promise<{ methods: SemanticMethodMeta[]; source: SemanticBackendSource }> {
  const methods = await portalSessionSemanticActionBindings(sessionToken, entityId);
  return { methods, source: "postgres" };
}

export async function semanticInvokeMethod(
  sessionToken: string,
  input: {
    actionName: string;
    entityId?: number | null;
    recordId?: string | null;
    params?: Record<string, unknown>;
  },
): Promise<{ result: SemanticMethodInvokeResult; source: SemanticBackendSource }> {
  const result = await portalSessionInvokeSemanticMethod(sessionToken, input);
  return { result, source: "postgres" };
}
