import "server-only";

import type { PoolClient, QueryResultRow } from "pg";
import {
  AccessEffect,
  MetaDeletePolicy,
  MetaObjectStatus,
  NavAccessLevel,
  parseAccessEffect,
  parseMetaDeletePolicy,
  parseMetaObjectStatus,
  parseNavAccessLevel,
} from "@goliath/client";
import {
  parseActionParamsSchemaToMeta,
  type EntityDashboardRefreshMode,
  type EntityDashboardTemplateConfig,
  type EntityDashboardVisibility,
  type EntityWorkflowRunSummary,
  type GuidedWorkflowPlan,
  type SemanticAttributeMeta,
  type SemanticAttributeRole,
  type SemanticAttributeSensitivity,
  type SemanticJsonType,
  type SemanticMethodInvokeResult,
  type SemanticMethodMeta,
  type SemanticNavBindingMeta,
  type WorkflowNodeExecutionView,
  type WorkflowRealtimeSnapshot,
} from "@goliath/platform-ui";
import {
  decryptMetaDocumentRestrictedFields,
  encryptMetaDocumentRestrictedFields,
  hasPlaintextRestrictedField,
  type DataKeyRecord,
  type RegisterDataKeyInput,
} from "../crypto/meta-restricted-fields";
import {
  issueStorageObjectDataKey,
  releaseStorageObjectDataKey,
} from "../crypto/storage-object-keys";
import { getPortalPoolManager } from "../db/runtime";
import { isAnyProductBridgeConfigured } from "../product/portal-db";
import { getRequestProductDefinition } from "../product/request-product";
import { resolvePortalBridgeConfig } from "./env";
import type { IdpAssurancePolicy } from "../auth/assurance";

export type ResolvedPortalSession = {
  sessionId: number;
  userId: number;
  email: string;
  fullName: string;
  activeScopeId: number | null;
  activeRoleId: number | null;
  activeRoleName: string | null;
  expiresAtUtc: Date;
  revoked: boolean;
};

export type PortalActiveRoleState = {
  activeRoleId: number | null;
  activeRoleName: string | null;
  selectableCount: number;
  needsSelection: boolean;
};

export type SelectablePortalRole = {
  roleId: number;
  roleName: string;
};

export type OperatorNavRow = {
  nodeId: number;
  parentId: number | null;
  caption: string;
  seq: number;
  presentationKind: string;
  nodePath: string | null;
  navInfoName: string | null;
  accessLevel: NavAccessLevel;
  canRead: boolean;
  canWrite: boolean;
};

export type MetaClassCatalogRow = {
  classId: number;
  className: string;
  parentId: number | null;
  isAbstract: boolean;
};

export type SemanticNamespaceRow = {
  code: string;
  displayName: string;
  ownerApp: string;
};

export type SemanticEntityRow = {
  id: number;
  namespace: string;
  code: string;
  displayName: string;
  schemaVersion: string;
  metaClassName: string | null;
};

export type SemanticRelationRow = {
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
  cardinality: "one_to_one" | "one_to_many" | "many_to_one" | "many_to_many";
  minCard: number;
  maxCard: number | null;
  isHierarchical: boolean;
  sourceAttributeCode: string | null;
  targetAttributeCode: string | null;
  navigationRole: string;
  allowedTransitions: string[];
  metaLinkId: number | null;
};

export type OperatorViewRow = {
  viewId: number;
  title: string;
  description: string;
  semanticRequestCode: string | null;
  semanticRequestVersion: string;
  metaClassName: string | null;
  paramsJson: Record<string, unknown>;
  visibility: string;
  metaObjId: number | null;
  updatedAtUtc: string;
};

export type OperatorDashboardRow = {
  dashboardId: number;
  title: string;
  description: string;
  layoutJson: Record<string, unknown>;
  visibility: string;
  metaObjId: number | null;
  widgetCount: number;
  updatedAtUtc: string;
};

export type OperatorDashboardWidgetRow = {
  viewId: number;
  title: string;
  semanticRequestCode: string | null;
  metaClassName: string | null;
  paramsJson: Record<string, unknown>;
  sortOrder: number;
  columnSpan: number;
  gridX: number;
  gridY: number;
  gridW: number;
  gridH: number;
  widgetTitle: string;
  vizOverrideJson: Record<string, unknown>;
};

export type SemanticFieldRow = {
  fieldCode: string;
  columnName: string;
  jsonType: string;
  role: string;
};

export function isPortalBridgeConfigured(): boolean {
  return isAnyProductBridgeConfigured();
}

/**
 * Check out a client for the request's product. With OpenBao-issued logins the pool
 * manager rotates every product pool onto each new login and drains the old ones.
 */
async function connectPortalClient(): Promise<PoolClient> {
  const product = await getRequestProductDefinition();
  const cfg = resolvePortalBridgeConfig(product);
  if (!cfg) {
    throw new PortalBridgeMisconfiguredError();
  }
  return getPortalPoolManager().connect({ productId: cfg.productId, connString: cfg.connString, ssl: cfg.ssl });
}

export class PortalBridgeMisconfiguredError extends Error {
  constructor() {
    super("Portal database bridge is not configured");
    this.name = "PortalBridgeMisconfiguredError";
  }
}

export class PortalSessionDeniedError extends Error {
  constructor(message = "session denied") {
    super(message);
    this.name = "PortalSessionDeniedError";
  }
}

export class PortalMetaNotFoundError extends Error {
  constructor(message = "meta class not found") {
    super(message);
    this.name = "PortalMetaNotFoundError";
  }
}

export class PortalForbiddenError extends Error {
  constructor(message = "forbidden") {
    super(message);
    this.name = "PortalForbiddenError";
  }
}

export class PortalMetaValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PortalMetaValidationError";
  }
}

export class PortalMetaConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PortalMetaConflictError";
  }
}

export class PortalStepUpRequiredError extends Error {
  constructor(message = "step-up authentication required") {
    super(message);
    this.name = "PortalStepUpRequiredError";
  }
}

export type MetaObjectDocumentRow = {
  objId: number;
  classId: number;
  className: string;
  document: unknown;
};

export type MetaClassSummaryRow = {
  classId: number;
  className: string;
  parentId: number | null;
  parentName: string | null;
  depth: number;
  isAbstract: boolean;
  catalogTypeName: string;
  schemaFlattenedJson: unknown;
  schemaBundledJson: unknown;
};

export type MetaClassLineageRow = {
  lineageRole: "ancestor" | "self" | "descendant";
  classId: number;
  className: string;
  parentId: number | null;
  depth: number;
  relationDepth: number;
};

export type MetaClassFieldRow = {
  fieldName: string;
  typeId: number | null;
  typeName: string | null;
  typeKind: string | null;
  required: boolean;
  declaredOnClassId: number;
  declaredOnClassName: string;
  definedAtDepth: number;
  isLocal: boolean;
};

export function portalBridgeErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const gs = message.match(/\bGS\d{3}\b[:\s]+(.+)/i);
  if (gs?.[1]) {
    return gs[1].trim();
  }
  if (message.includes("BusinessRule:")) {
    return message.split("BusinessRule:")[1]?.trim() ?? message;
  }
  if (message.includes("ValidationError:")) {
    return message.split("ValidationError:")[1]?.trim() ?? message;
  }
  return message;
}

export function logPortalBridgeError(context: string, err: unknown): void {
  const pgCode =
    err && typeof err === "object" && "code" in err ? String((err as { code: string }).code) : "";
  const detail =
    err && typeof err === "object" && "detail" in err ? String((err as { detail?: string }).detail ?? "") : "";
  const safeMessage = portalBridgeErrorMessage(err).slice(0, 500);
  console.error(`[portal-bridge] ${context}`, {
    pgCode: pgCode || undefined,
    detail: detail || undefined,
    message: safeMessage,
  });
}

function mapPgPortalError(err: unknown): never {
  const pgCode =
    err && typeof err === "object" && "code" in err ? String((err as { code: string }).code) : "";
  const message = err instanceof Error ? err.message : String(err);
  const friendly = portalBridgeErrorMessage(err);
  if (pgCode === "GS428" || message.includes("GS428") || message.includes("step_up_required")) {
    throw new PortalStepUpRequiredError(friendly);
  }
  if (pgCode === "GS401" || message.includes("GS401") || message.includes("session denied")) {
    throw new PortalSessionDeniedError();
  }
  if (pgCode === "GS403" || message.includes("GS403") || message.includes("permission denied")) {
    if (
      message.includes("meta permission denied") ||
      message.includes("active scope required for meta instance")
    ) {
      throw new PortalForbiddenError("meta permission denied");
    }
    throw new PortalForbiddenError(friendly);
  }
  if (
    pgCode === "GS404" ||
    message.includes("GS404") ||
    message.includes("meta object not found") ||
    message.includes("meta object scope denied")
  ) {
    if (
      message.includes("meta object not found") ||
      message.includes("meta object scope denied") ||
      (message.includes("object") && message.includes("not found"))
    ) {
      throw new PortalMetaNotFoundError("meta object not found");
    }
    if (message.includes("meta class")) {
      throw new PortalMetaNotFoundError("meta class not found");
    }
    throw new PortalMetaNotFoundError();
  }
  if (pgCode === "GS400" || message.includes("GS400")) {
    throw new PortalMetaValidationError(friendly);
  }
  if (pgCode === "GS409" || message.includes("GS409") || message.includes("already exists")) {
    throw new PortalMetaConflictError(friendly);
  }
  if (pgCode === "23502" || pgCode === "23503" || pgCode === "23505") {
    throw new PortalMetaValidationError(
      pgCode === "23505" ? "a conflicting record already exists" : "invalid or incomplete data",
    );
  }
  if (
    message.includes("unknown field") ||
    message.includes("missing required field") ||
    message.includes("ValidationError")
  ) {
    throw new PortalMetaValidationError(friendly);
  }
  if (message.includes("BusinessRule:")) {
    throw new PortalMetaValidationError(friendly);
  }
  logPortalBridgeError("unmapped database error", err);
  throw err;
}

async function withClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await connectPortalClient();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

function mapSessionRow(row: QueryResultRow | undefined): ResolvedPortalSession | null {
  if (!row || row.session_id == null) return null;
  if (row.revoked) return null;
  return {
    sessionId: Number(row.session_id),
    userId: Number(row.user_id),
    email: String(row.email ?? ""),
    fullName: String(row.full_name ?? ""),
    activeScopeId: row.active_scope_id == null ? null : Number(row.active_scope_id),
    activeRoleId: row.active_role_id == null ? null : Number(row.active_role_id),
    activeRoleName: row.active_role_name == null ? null : String(row.active_role_name),
    expiresAtUtc: new Date(String(row.expires_at_utc)),
    revoked: Boolean(row.revoked),
  };
}

export async function portalSessionResolve(sessionToken: string): Promise<ResolvedPortalSession | null> {
  return withClient(async (client) => {
    const result = await client.query(
      `SELECT session_id, user_id, email, full_name, active_scope_id,
              active_role_id, active_role_name, expires_at_utc, revoked
       FROM portal.fn_session_resolve($1) LIMIT 1`,
      [sessionToken],
    );
    return mapSessionRow(result.rows[0]);
  });
}

export async function portalActiveRoleState(sessionToken: string): Promise<PortalActiveRoleState> {
  return withClient(async (client) => {
    const result = await client.query(
      `SELECT active_role_id, active_role_name, selectable_count, needs_selection
       FROM portal.sp_session_get_active_role_state($1)`,
      [sessionToken],
    );
    const row = result.rows[0];
    if (!row) {
      throw new PortalSessionDeniedError();
    }
    return {
      activeRoleId: row.active_role_id == null ? null : Number(row.active_role_id),
      activeRoleName: row.active_role_name == null ? null : String(row.active_role_name),
      selectableCount: Number(row.selectable_count ?? 0),
      needsSelection: Boolean(row.needs_selection),
    };
  });
}

export async function portalAutoSelectActiveRole(sessionToken: string): Promise<void> {
  await withClient(async (client) => {
    await client.query(`SELECT role_id, auto_selected FROM portal.sp_session_auto_select_active_role($1)`, [
      sessionToken,
    ]);
  });
}

export async function portalListSelectableRoles(sessionToken: string): Promise<SelectablePortalRole[]> {
  return withClient(async (client) => {
    const result = await client.query(
      `SELECT role_id, role_name FROM portal.sp_session_list_selectable_roles($1)`,
      [sessionToken],
    );
    return result.rows.map((row) => ({
      roleId: Number(row.role_id),
      roleName: String(row.role_name ?? ""),
    }));
  });
}

export async function portalSetActiveRole(
  sessionToken: string,
  roleId: number,
): Promise<{ roleId: number; roleName: string }> {
  return withClient(async (client) => {
    const result = await client.query(
      `SELECT role_id, role_name FROM portal.sp_session_set_active_role($1, $2)`,
      [sessionToken, roleId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new PortalSessionDeniedError("active role not set");
    }
    return {
      roleId: Number(row.role_id),
      roleName: String(row.role_name ?? ""),
    };
  });
}

export async function portalSessionOpen(
  userId: number,
  activeScopeId?: number | null,
): Promise<{ sessionToken: string; expiresAtUtc: Date }> {
  return withClient(async (client) => {
    const result = await client.query(
      `SELECT session_token, expires_at_utc
       FROM portal.sp_session_open($1, $2, NULL, NULL)`,
      [userId, activeScopeId ?? null],
    );
    const row = result.rows[0];
    if (!row?.session_token) {
      throw new Error("sp_session_open returned no row");
    }
    return {
      sessionToken: String(row.session_token),
      expiresAtUtc: new Date(String(row.expires_at_utc)),
    };
  });
}

export async function portalSessionTouch(sessionToken: string): Promise<boolean> {
  return withClient(async (client) => {
    const result = await client.query(`SELECT portal.sp_session_touch($1) AS ok`, [sessionToken]);
    return Boolean(result.rows[0]?.ok);
  });
}

export async function portalSessionRevoke(sessionToken: string): Promise<boolean> {
  return withClient(async (client) => {
    const result = await client.query(`SELECT revoked FROM portal.sp_session_revoke($1)`, [sessionToken]);
    return Boolean(result.rows[0]?.revoked);
  });
}

export async function portalSessionOpenForScopeIdentity(
  scopeId: number,
  issuer: string,
  subject: string,
  authSubjectSnapshot: string,
  authAmr?: string[] | null,
  authAcr?: string | null,
  idpAuthTimeUtc?: Date | null,
): Promise<{ sessionToken: string; expiresAtUtc: Date; userId: number }> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT session_token, expires_at_utc, user_id
         FROM portal.sp_session_open_for_scope_identity($1, $2, $3, $4, $5::text[], $6, $7::timestamptz)`,
        [
          scopeId,
          issuer,
          subject,
          authSubjectSnapshot,
          authAmr ?? null,
          authAcr ?? null,
          idpAuthTimeUtc ? idpAuthTimeUtc.toISOString() : null,
        ],
      );
      const row = result.rows[0];
      if (!row?.session_token) {
        throw new PortalSessionDeniedError("login denied");
      }
      return {
        sessionToken: String(row.session_token),
        expiresAtUtc: new Date(String(row.expires_at_utc)),
        userId: Number(row.user_id),
      };
    } catch (err) {
      const pgCode =
        err && typeof err === "object" && "code" in err ? String((err as { code: string }).code) : "";
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("mfa_assurance_failed")) {
        throw new PortalForbiddenError(portalBridgeErrorMessage(err));
      }
      if (pgCode === "GS403" || message.includes("GS403") || message.includes("not linked")) {
        throw new PortalSessionDeniedError("external identity is not linked");
      }
      if (pgCode === "GS401" || message.includes("GS401")) {
        throw new PortalSessionDeniedError();
      }
      throw err;
    }
  });
}

export async function portalSessionGetScopeIdpPolicy(
  scopeId: number,
  issuer: string,
): Promise<IdpAssurancePolicy | null> {
  return withClient(async (client) => {
    const result = await client.query(
      `SELECT provider_id, assurance_mode, required_amr, required_acr, max_auth_age_seconds
       FROM portal.sp_session_get_scope_idp_policy($1, $2)`,
      [scopeId, issuer],
    );
    const row = result.rows[0];
    if (!row) {
      return null;
    }
    const rawMode = String(row.assurance_mode ?? "none");
    const assuranceMode =
      rawMode === "token_claims" || rawMode === "idp_policy_attested" ? rawMode : "none";
    return {
      providerId: Number(row.provider_id),
      assuranceMode,
      requiredAmr: Array.isArray(row.required_amr) ? row.required_amr.map(String) : [],
      requiredAcr: Array.isArray(row.required_acr) ? row.required_acr.map(String) : [],
      maxAuthAgeSeconds:
        row.max_auth_age_seconds == null ? null : Number(row.max_auth_age_seconds),
    };
  });
}

export async function portalSessionRecordStepUp(
  sessionToken: string,
  authAmr?: string[] | null,
  authAcr?: string | null,
  idpAuthTimeUtc?: Date | null,
): Promise<{ sessionId: number; authenticatedAtUtc: Date; mfaVerified: boolean; assuranceMode: string }> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT session_id, authenticated_at_utc, mfa_verified, assurance_mode
         FROM portal.sp_session_record_step_up($1, $2::text[], $3, $4::timestamptz)`,
        [
          sessionToken,
          authAmr ?? [],
          authAcr ?? null,
          idpAuthTimeUtc ? idpAuthTimeUtc.toISOString() : null,
        ],
      );
      const row = result.rows[0];
      return {
        sessionId: Number(row.session_id),
        authenticatedAtUtc: new Date(String(row.authenticated_at_utc)),
        mfaVerified: Boolean(row.mfa_verified),
        assuranceMode: String(row.assurance_mode ?? "none"),
      };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionAssertMethodStepUp(
  sessionToken: string,
  className: string,
  methodName: string,
): Promise<boolean> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT portal.sp_session_assert_method_step_up($1, $2, $3) AS ok`,
        [sessionToken, className, methodName],
      );
      return Boolean(result.rows[0]?.ok);
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionStorageAccessRecord(
  sessionToken: string,
  input: {
    storageEndpointName: string;
    provider: string;
    operation: string;
    bucketOrContainer: string;
    objectKey: string;
    outcome?: string;
    objectVersionId?: string | null;
    bytesTransferred?: number | null;
    contentSha256?: string | null;
    errorCode?: string | null;
    clientIp?: string | null;
    correlationId?: string | null;
    workflowInstanceId?: number | null;
    nodeExecutionId?: number | null;
  },
): Promise<{ auditId: number }> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT portal.sp_session_storage_access_record(
           $1, $2, $3, $4, $5, $6, $7, $8, $9::bigint, $10, $11, $12, $13, $14::bigint, $15::bigint
         ) AS audit_id`,
        [
          sessionToken,
          input.storageEndpointName,
          input.provider,
          input.operation,
          input.bucketOrContainer,
          input.objectKey,
          input.outcome ?? "allowed",
          input.objectVersionId ?? null,
          input.bytesTransferred ?? null,
          input.contentSha256 ?? null,
          input.errorCode ?? null,
          input.clientIp ?? null,
          input.correlationId ?? null,
          input.workflowInstanceId ?? null,
          input.nodeExecutionId ?? null,
        ],
      );
      return { auditId: Number(result.rows[0]?.audit_id) };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalOperatorNavTree(sessionToken: string): Promise<OperatorNavRow[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT node_id, parent_id, caption, seq, presentation_kind, node_path, nav_info_name,
                access_level, can_read, can_write
         FROM portal.sp_session_operator_nav_tree($1)`,
        [sessionToken],
      );
      return result.rows.map((row) => ({
        nodeId: Number(row.node_id),
        parentId: row.parent_id == null ? null : Number(row.parent_id),
        caption: String(row.caption),
        seq: Number(row.seq),
        presentationKind: String(row.presentation_kind),
        nodePath: row.node_path == null ? null : String(row.node_path),
        navInfoName: row.nav_info_name == null ? null : String(row.nav_info_name),
        accessLevel: parseNavAccessLevel(row.access_level ?? NavAccessLevel.None),
        canRead: Boolean(row.can_read),
        canWrite: Boolean(row.can_write),
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionMetaClassGet(
  sessionToken: string,
  className: string,
): Promise<MetaClassSummaryRow> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT class_id, class_name, parent_id, parent_name, depth, is_abstract,
                catalog_type_name, schema_flattened_json, schema_bundled_json
         FROM portal.sp_session_meta_class_get($1, $2)`,
        [sessionToken, className],
      );
      const row = result.rows[0];
      if (!row) throw new PortalMetaNotFoundError();
      return {
        classId: Number(row.class_id),
        className: String(row.class_name),
        parentId: row.parent_id == null ? null : Number(row.parent_id),
        parentName: row.parent_name == null ? null : String(row.parent_name),
        depth: Number(row.depth),
        isAbstract: Boolean(row.is_abstract),
        catalogTypeName: String(row.catalog_type_name),
        schemaFlattenedJson: row.schema_flattened_json,
        schemaBundledJson: row.schema_bundled_json,
      };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionMetaClassLineage(
  sessionToken: string,
  className: string,
): Promise<MetaClassLineageRow[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT lineage_role, class_id, class_name, parent_id, depth, relation_depth
         FROM portal.sp_session_meta_class_lineage($1, $2)`,
        [sessionToken, className],
      );
      return result.rows.map((row) => ({
        lineageRole: String(row.lineage_role) as MetaClassLineageRow["lineageRole"],
        classId: Number(row.class_id),
        className: String(row.class_name),
        parentId: row.parent_id == null ? null : Number(row.parent_id),
        depth: Number(row.depth),
        relationDepth: Number(row.relation_depth),
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionMetaClassFields(
  sessionToken: string,
  className: string,
): Promise<MetaClassFieldRow[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT field_name, type_id, type_name, type_kind, required, declared_on_class_id,
                declared_on_class_name, defined_at_depth, is_local
         FROM portal.sp_session_meta_class_fields($1, $2)`,
        [sessionToken, className],
      );
      return result.rows.map((row) => ({
        fieldName: String(row.field_name),
        typeId: row.type_id == null ? null : Number(row.type_id),
        typeName: row.type_name == null ? null : String(row.type_name),
        typeKind: row.type_kind == null ? null : String(row.type_kind),
        required: Boolean(row.required),
        declaredOnClassId: Number(row.declared_on_class_id),
        declaredOnClassName: String(row.declared_on_class_name),
        definedAtDepth: Number(row.defined_at_depth),
        isLocal: Boolean(row.is_local),
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

async function registerSessionDataKey(
  client: PoolClient,
  sessionToken: string,
  input: RegisterDataKeyInput,
): Promise<void> {
  await client.query(
    `SELECT data_key_id
     FROM portal.sp_session_data_key_register($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      sessionToken,
      input.dataKeyId,
      input.subjectRef,
      input.purpose,
      input.providerKind,
      input.providerRef,
      input.kekVersion,
      input.wrappedKeyB64,
    ],
  );
}

async function fetchSessionDataKey(
  client: PoolClient,
  sessionToken: string,
  dataKeyId: string,
): Promise<DataKeyRecord | null> {
  const res = await client.query(
    `SELECT data_key_id, provider_kind, provider_ref, kek_version, wrapped_key_b64, status
     FROM portal.sp_session_data_key_get($1, $2)`,
    [sessionToken, dataKeyId],
  );
  const row = res.rows[0];
  if (!row) {
    return null;
  }
  return {
    dataKeyId: String(row.data_key_id),
    providerKind: String(row.provider_kind),
    providerRef: String(row.provider_ref),
    kekVersion: String(row.kek_version),
    wrappedKeyB64: row.wrapped_key_b64 == null ? null : String(row.wrapped_key_b64),
    status: String(row.status),
  };
}

export async function portalSessionMetaObjInsert(
  sessionToken: string,
  className: string,
  document: unknown,
): Promise<number> {
  return withClient(async (client) => {
    let inTx = false;
    try {
      const restrictedRes = await client.query(
        `SELECT field_name
         FROM portal.sp_session_meta_restricted_fields($1, $2)`,
        [sessionToken, className],
      );
      const restrictedFields = new Set(restrictedRes.rows.map((r) => String(r.field_name)));
      let payload: unknown = document ?? {};

      if (hasPlaintextRestrictedField(payload, restrictedFields)) {
        await client.query("BEGIN");
        inTx = true;
        const encrypted = await encryptMetaDocumentRestrictedFields(payload, {
          className,
          restrictedFields,
          registerDataKey: (input) => registerSessionDataKey(client, sessionToken, input),
        });
        payload = encrypted.document;
      }

      const result = await client.query(
        `SELECT portal.sp_session_meta_obj_insert($1, $2, $3::jsonb) AS obj_id`,
        [sessionToken, className, JSON.stringify(payload)],
      );
      const objId = result.rows[0]?.obj_id;
      if (objId == null) {
        throw new Error("sp_session_meta_obj_insert returned no row");
      }
      if (inTx) {
        await client.query("COMMIT");
        inTx = false;
      }
      return Number(objId);
    } catch (err) {
      if (inTx) {
        await client.query("ROLLBACK").catch(() => undefined);
      }
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionMetaObjUpdate(
  sessionToken: string,
  objId: number,
  document: unknown,
): Promise<void> {
  return withClient(async (client) => {
    let inTx = false;
    try {
      const restrictedRes = await client.query(
        `SELECT class_name, field_name
         FROM portal.sp_session_meta_obj_restricted_fields($1, $2)`,
        [sessionToken, objId],
      );
      const restrictedFields = new Set(restrictedRes.rows.map((r) => String(r.field_name)));
      const className = restrictedRes.rows[0] ? String(restrictedRes.rows[0].class_name) : "";
      let payload: unknown = document ?? {};

      if (className && hasPlaintextRestrictedField(payload, restrictedFields)) {
        await client.query("BEGIN");
        inTx = true;
        const encrypted = await encryptMetaDocumentRestrictedFields(payload, {
          className,
          restrictedFields,
          subjectRef: `meta:obj:${objId}`,
          registerDataKey: (input) => registerSessionDataKey(client, sessionToken, input),
        });
        payload = encrypted.document;
      }

      await client.query(`SELECT portal.sp_session_meta_obj_update($1, $2, $3::jsonb)`, [
        sessionToken,
        objId,
        JSON.stringify(payload),
      ]);
      if (inTx) {
        await client.query("COMMIT");
        inTx = false;
      }
    } catch (err) {
      if (inTx) {
        await client.query("ROLLBACK").catch(() => undefined);
      }
      mapPgPortalError(err);
    }
  });
}

export type MetaDataTypeRow = {
  id: number;
  name: string;
  version: string;
  status: string;
  kind: string;
  elementTypeId: number | null;
  elementTypeName: string | null;
  schemaJson: unknown;
};

export async function portalSessionGetDataType(
  sessionToken: string,
  typeName: string,
  version: string | null = null,
): Promise<MetaDataTypeRow> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT id, name, version, status, kind, element_type_id, element_type_name, schema_json
         FROM portal.sp_session_get_data_type($1, $2, $3)`,
        [sessionToken, typeName, version],
      );
      const row = result.rows[0];
      if (!row) throw new PortalMetaNotFoundError("data type not found");
      return {
        id: Number(row.id),
        name: String(row.name),
        version: String(row.version),
        status: String(row.status),
        kind: String(row.kind),
        elementTypeId: row.element_type_id == null ? null : Number(row.element_type_id),
        elementTypeName: row.element_type_name == null ? null : String(row.element_type_name),
        schemaJson: row.schema_json,
      };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export type MetaObjectListRow = {
  objId: number;
  classId: number;
  className: string;
  displayLabel: string;
  updatedAtUtc: string | null;
};

export async function portalSessionMetaObjList(
  sessionToken: string,
  className: string,
  includeSubclasses: boolean,
  limit: number,
  offset: number,
  includeDeleted = false,
): Promise<MetaObjectListRow[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT obj_id, class_id, class_name, display_label, updated_at_utc
         FROM portal.sp_session_meta_obj_list($1, $2, $3, $4, $5, $6)`,
        [sessionToken, className, includeSubclasses, limit, offset, includeDeleted],
      );
      return result.rows.map((row) => ({
        objId: Number(row.obj_id),
        classId: Number(row.class_id),
        className: String(row.class_name),
        displayLabel: String(row.display_label),
        updatedAtUtc: row.updated_at_utc == null ? null : String(row.updated_at_utc),
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionMetaObjGet(
  sessionToken: string,
  objId: number,
  includeDeleted = false,
): Promise<MetaObjectDocumentRow> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT obj_id, class_id, class_name, document
         FROM portal.sp_session_meta_obj_get($1, $2, $3)`,
        [sessionToken, objId, includeDeleted],
      );
      const row = result.rows[0];
      if (!row) {
        throw new PortalMetaNotFoundError("meta object not found");
      }
      const className = String(row.class_name);
      const restrictedRes = await client.query(
        `SELECT field_name
         FROM portal.sp_session_meta_obj_restricted_fields($1, $2)`,
        [sessionToken, objId],
      );
      const restrictedFields = new Set(restrictedRes.rows.map((r) => String(r.field_name)));
      let document: unknown = row.document;
      if (restrictedFields.size > 0) {
        const authRes = await client.query(
          `SELECT portal.sp_session_can_decrypt_restricted($1, $2) AS authorized`,
          [sessionToken, objId],
        );
        const authorized = Boolean(authRes.rows[0]?.authorized);
        document = await decryptMetaDocumentRestrictedFields(document, {
          className,
          restrictedFields,
          authorized,
          getDataKeyRecord: (dataKeyId) => fetchSessionDataKey(client, sessionToken, dataKeyId),
        });
      }
      return {
        objId: Number(row.obj_id),
        classId: Number(row.class_id),
        className,
        document,
      };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionMetaListClasses(sessionToken: string): Promise<MetaClassCatalogRow[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT class_id, class_name, parent_id, is_abstract
         FROM portal.sp_session_meta_list_classes($1)`,
        [sessionToken],
      );
      return result.rows.map((row) => ({
        classId: Number(row.class_id),
        className: String(row.class_name),
        parentId: row.parent_id == null ? null : Number(row.parent_id),
        isAbstract: Boolean(row.is_abstract),
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionSemanticEntities(
  sessionToken: string,
): Promise<SemanticEntityRow[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT id, namespace, code, display_name, schema_version, meta_class_name
         FROM portal.sp_session_list_semantic_entities_enriched($1)`,
        [sessionToken],
      );
      return result.rows.map((row) => ({
        id: Number(row.id),
        namespace: String(row.namespace),
        code: String(row.code),
        displayName: String(row.display_name),
        schemaVersion: String(row.schema_version),
        metaClassName: row.meta_class_name == null ? null : String(row.meta_class_name),
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionSemanticNamespaces(
  sessionToken: string,
): Promise<SemanticNamespaceRow[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT code, display_name, owner_app
         FROM portal.sp_session_list_semantic_namespaces($1)`,
        [sessionToken],
      );
      return result.rows.map((row) => ({
        code: String(row.code),
        displayName: String(row.display_name),
        ownerApp: String(row.owner_app),
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionSemanticRelations(
  sessionToken: string,
  entityId: number | null = null,
): Promise<SemanticRelationRow[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT
           id, namespace, source_entity_id, source_namespace, source_entity_code,
           target_entity_id, target_namespace, target_entity_code, code,
           display_name, description, inverse_code, cardinality, min_card, max_card,
           is_hierarchical, source_attribute_code, target_attribute_code,
           navigation_role, allowed_transitions, meta_link_id
         FROM portal.sp_session_list_semantic_relations($1, $2::int)`,
        [sessionToken, entityId],
      );
      return result.rows.map((row) => ({
        id: Number(row.id),
        namespace: String(row.namespace),
        sourceEntityId: Number(row.source_entity_id),
        sourceNamespace: String(row.source_namespace),
        sourceEntityCode: String(row.source_entity_code),
        targetEntityId: Number(row.target_entity_id),
        targetNamespace: String(row.target_namespace),
        targetEntityCode: String(row.target_entity_code),
        code: String(row.code),
        displayName: String(row.display_name),
        description: String(row.description ?? ""),
        inverseCode: row.inverse_code == null ? null : String(row.inverse_code),
        cardinality: String(row.cardinality) as SemanticRelationRow["cardinality"],
        minCard: Number(row.min_card ?? 0),
        maxCard: row.max_card == null ? null : Number(row.max_card),
        isHierarchical: Boolean(row.is_hierarchical),
        sourceAttributeCode:
          row.source_attribute_code == null ? null : String(row.source_attribute_code),
        targetAttributeCode:
          row.target_attribute_code == null ? null : String(row.target_attribute_code),
        navigationRole: String(row.navigation_role ?? "related"),
        allowedTransitions: Array.isArray(row.allowed_transitions)
          ? row.allowed_transitions.map((v: unknown) => String(v))
          : [],
        metaLinkId: row.meta_link_id == null ? null : Number(row.meta_link_id),
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionSemanticAttributes(
  sessionToken: string,
  entityId: number | null = null,
): Promise<SemanticAttributeMeta[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT id, entity_id, code, column_name, json_type, role, filterable_ops, sensitivity
         FROM portal.sp_session_list_semantic_attributes_with_sensitivity($1, $2::int)`,
        [sessionToken, entityId],
      );
      return result.rows.map((row) => ({
        id: Number(row.id),
        entityId: Number(row.entity_id),
        code: String(row.code),
        columnName: String(row.column_name),
        jsonType: String(row.json_type) as SemanticJsonType,
        role: String(row.role) as SemanticAttributeRole,
        filterableOps: Array.isArray(row.filterable_ops)
          ? row.filterable_ops.map((v: unknown) => String(v))
          : [],
        sensitivity: String(row.sensitivity ?? "none") as SemanticAttributeSensitivity,
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionSemanticCatalog(
  sessionToken: string,
): Promise<
  Array<{
    requestCode: string;
    version: string;
    namespace: string;
    entityCode: string;
    displayName: string;
    description: string;
    maxRows: number;
    requiredPermission: string | null;
    paramsSchema: Record<string, unknown> | null;
  }>
> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT request_code, version, namespace, entity_code, display_name, params_schema, required_permission
         FROM portal.sp_list_semantic_catalog($1)`,
        [sessionToken],
      );
      return result.rows.map((row) => ({
        requestCode: String(row.request_code),
        version: String(row.version ?? "1"),
        namespace: String(row.namespace),
        entityCode: String(row.entity_code),
        displayName: String(row.display_name),
        description: "",
        maxRows: 500,
        requiredPermission:
          row.required_permission == null ? null : String(row.required_permission),
        paramsSchema:
          row.params_schema && typeof row.params_schema === "object" && !Array.isArray(row.params_schema)
            ? (row.params_schema as Record<string, unknown>)
            : null,
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionSemanticNavBindings(
  sessionToken: string,
): Promise<SemanticNavBindingMeta[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT
           id, entity_id, request_id, nav_tree_id, permission_code,
           namespace, entity_code, entity_display_name, request_code, caption, node_path
         FROM portal.sp_session_list_semantic_nav_bindings($1)`,
        [sessionToken],
      );
      return result.rows.map((row) => ({
        id: Number(row.id),
        entityId: row.entity_id == null ? null : Number(row.entity_id),
        requestId: row.request_id == null ? null : Number(row.request_id),
        navTreeId: Number(row.nav_tree_id),
        permissionCode: row.permission_code == null ? null : String(row.permission_code),
        namespace: row.namespace == null ? null : String(row.namespace),
        entityCode: row.entity_code == null ? null : String(row.entity_code),
        entityDisplayName:
          row.entity_display_name == null ? null : String(row.entity_display_name),
        requestCode: row.request_code == null ? null : String(row.request_code),
        caption: String(row.caption ?? ""),
        nodePath: row.node_path == null ? null : String(row.node_path),
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionSemanticActionBindings(
  sessionToken: string,
  entityId: number | null = null,
): Promise<SemanticMethodMeta[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT
           workflow_action_id, action_name, method_id, method_name, class_name,
           entity_id, entity_namespace, entity_code, description, impl_kind, impl_ref,
           step_up_required, params_schema
         FROM portal.sp_session_list_semantic_action_bindings($1, $2::int)`,
        [sessionToken, entityId],
      );
      return result.rows.map((row) => ({
        workflowActionId: Number(row.workflow_action_id),
        actionName: String(row.action_name),
        methodId: row.method_id == null ? null : Number(row.method_id),
        methodName: String(row.method_name ?? row.action_name),
        className: row.class_name == null ? null : String(row.class_name),
        entityId: row.entity_id == null ? null : Number(row.entity_id),
        entityNamespace: row.entity_namespace == null ? null : String(row.entity_namespace),
        entityCode: row.entity_code == null ? null : String(row.entity_code),
        description: String(row.description ?? ""),
        implKind: String(row.impl_kind ?? "action"),
        implRef: String(row.impl_ref ?? row.action_name),
        stepUpRequired: Boolean(row.step_up_required),
        parameters: parseActionParamsSchemaToMeta(
          (row.params_schema ?? null) as Record<string, unknown> | null,
        ),
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionInvokeSemanticMethod(
  sessionToken: string,
  input: {
    actionName: string;
    entityId?: number | null;
    recordId?: string | null;
    params?: Record<string, unknown>;
  },
): Promise<SemanticMethodInvokeResult> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT portal.sp_session_invoke_semantic_method($1, $2, $3::int, $4, $5::jsonb) AS res`,
        [
          sessionToken,
          input.actionName,
          input.entityId ?? null,
          input.recordId ?? null,
          JSON.stringify(input.params ?? {}),
        ],
      );
      const raw = (result.rows[0]?.res ?? {}) as Record<string, unknown>;
      return {
        invocationId: String(raw.invocation_id ?? ""),
        actionName: String(raw.action_name ?? input.actionName),
        className: raw.class_name == null ? null : String(raw.class_name),
        methodName: raw.method_name == null ? null : String(raw.method_name),
        entityId: raw.entity_id == null ? null : Number(raw.entity_id),
        recordId: raw.record_id == null ? null : String(raw.record_id),
        status: String(raw.status ?? "accepted"),
        invokedAtUtc: String(raw.invoked_at_utc ?? new Date().toISOString()),
        paramsAccepted: (raw.params_accepted ?? input.params ?? {}) as Record<string, unknown>,
      };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionPlatformQuery(
  sessionToken: string,
  sql: string,
): Promise<Record<string, unknown>[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(sql, [sessionToken]);
      return result.rows.map((row) => {
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(row)) {
          out[key] = value;
        }
        return out;
      });
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

/**
 * Workflow runs for the operator Runs page. `hoursBack = null` means no lower
 * time bound (all runs); the session function clamps `limit` to 1..500.
 */
export async function portalSessionListRecentInstances(
  sessionToken: string,
  hoursBack: number | null,
  limit: number,
): Promise<Record<string, unknown>[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT * FROM portal.sp_session_list_recent_instances($1, $2::int, $3::int)`,
        [sessionToken, hoursBack, limit],
      );
      return result.rows as Record<string, unknown>[];
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

/** Reference picker search (`portal.sp_session_search_references`). */
export async function portalSessionSearchReferences(
  sessionToken: string,
  kind: string,
  query: string,
  limit: number,
): Promise<{ value: string; label: string; detail: string | null }[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT ref_value, label, detail FROM portal.sp_session_search_references($1, $2, $3, $4::int)`,
        [sessionToken, kind, query, limit],
      );
      return result.rows.map((row: { ref_value: string; label: string; detail: string | null }) => ({
        value: String(row.ref_value),
        label: String(row.label ?? row.ref_value),
        detail: row.detail ?? null,
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

/**
 * Parameterised call of a session-gated portal function: `$1` is always the session token.
 * Only used with fixed SQL text from server-side registries (never client-supplied SQL).
 */
export async function portalSessionCall(
  sessionToken: string,
  sql: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(sql, [sessionToken, ...params]);
      return result.rows as Record<string, unknown>[];
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionRunSemanticRequest(
  sessionToken: string,
  requestCode: string,
  paramsJson: Record<string, unknown> = {},
  version = "1",
): Promise<Record<string, unknown>[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT * FROM portal.sp_run_semantic_request($1, $2, $3, $4::jsonb, NULL::jsonb)`,
        [sessionToken, requestCode, version, JSON.stringify(paramsJson)],
      );
      return result.rows.map((row) => {
        const value = Object.values(row)[0];
        return (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
      });
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionRunOperatorViewTree(
  sessionToken: string,
  viewId: number,
  paramsJson: Record<string, unknown> = {},
): Promise<Record<string, unknown>[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT * FROM portal.sp_session_run_operator_view_tree($1, $2, $3::jsonb)`,
        [sessionToken, viewId, JSON.stringify(paramsJson)],
      );
      return result.rows.map((row) => {
        const value = Object.values(row)[0];
        return (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
      });
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionListOperatorViews(sessionToken: string): Promise<OperatorViewRow[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT view_id, title, description, semantic_request_code, semantic_request_version,
                meta_class_name, params_json, visibility, meta_obj_id, updated_at_utc
         FROM portal.sp_session_list_operator_views($1)`,
        [sessionToken],
      );
      return result.rows.map((row) => ({
        viewId: Number(row.view_id),
        title: String(row.title),
        description: String(row.description ?? ""),
        semanticRequestCode: row.semantic_request_code == null ? null : String(row.semantic_request_code),
        semanticRequestVersion: String(row.semantic_request_version ?? "1"),
        metaClassName: row.meta_class_name == null ? null : String(row.meta_class_name),
        paramsJson: (row.params_json ?? {}) as Record<string, unknown>,
        visibility: String(row.visibility ?? "scope"),
        metaObjId: row.meta_obj_id == null ? null : Number(row.meta_obj_id),
        updatedAtUtc: String(row.updated_at_utc),
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionGetOperatorView(
  sessionToken: string,
  viewId: number,
): Promise<OperatorViewRow> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT view_id, title, description, semantic_request_code, semantic_request_version,
                meta_class_name, params_json, visibility, meta_obj_id, updated_at_utc
         FROM portal.sp_session_get_operator_view($1, $2)`,
        [sessionToken, viewId],
      );
      const row = result.rows[0];
      if (!row) {
        throw new PortalMetaNotFoundError("operator view not found");
      }
      return {
        viewId: Number(row.view_id),
        title: String(row.title),
        description: String(row.description ?? ""),
        semanticRequestCode: row.semantic_request_code == null ? null : String(row.semantic_request_code),
        semanticRequestVersion: String(row.semantic_request_version ?? "1"),
        metaClassName: row.meta_class_name == null ? null : String(row.meta_class_name),
        paramsJson: (row.params_json ?? {}) as Record<string, unknown>,
        visibility: String(row.visibility ?? "scope"),
        metaObjId: row.meta_obj_id == null ? null : Number(row.meta_obj_id),
        updatedAtUtc: String(row.updated_at_utc),
      };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionDeleteOperatorView(
  sessionToken: string,
  viewId: number,
): Promise<boolean> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT deleted FROM portal.sp_session_delete_operator_view($1, $2)`,
        [sessionToken, viewId],
      );
      return Boolean(result.rows[0]?.deleted);
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionUpsertOperatorView(
  sessionToken: string,
  body: {
    viewId?: number;
    title: string;
    description?: string;
    semanticRequestCode?: string | null;
    semanticRequestVersion?: string;
    metaClassName?: string | null;
    paramsJson?: Record<string, unknown>;
    visibility?: string;
  },
): Promise<number> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT view_id FROM portal.sp_session_upsert_operator_view(
           $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9
         )`,
        [
          sessionToken,
          body.viewId ?? null,
          body.title,
          body.description ?? "",
          body.semanticRequestCode ?? null,
          body.semanticRequestVersion ?? "1",
          body.metaClassName ?? null,
          JSON.stringify(body.paramsJson ?? {}),
          body.visibility ?? null,
        ],
      );
      return Number(result.rows[0]?.view_id);
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionSemanticFieldsForRequest(
  sessionToken: string,
  requestCode: string,
): Promise<SemanticFieldRow[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT field_code, column_name, json_type, role
         FROM portal.sp_session_semantic_fields_for_request($1, $2)`,
        [sessionToken, requestCode],
      );
      return result.rows.map((row) => ({
        fieldCode: String(row.field_code),
        columnName: String(row.column_name),
        jsonType: String(row.json_type),
        role: String(row.role),
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionListOperatorDashboards(
  sessionToken: string,
): Promise<OperatorDashboardRow[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT dashboard_id, title, description, layout_json, visibility, meta_obj_id,
                widget_count, updated_at_utc
         FROM portal.sp_session_list_operator_dashboards($1)`,
        [sessionToken],
      );
      return result.rows.map((row) => ({
        dashboardId: Number(row.dashboard_id),
        title: String(row.title),
        description: String(row.description ?? ""),
        layoutJson: (row.layout_json ?? {}) as Record<string, unknown>,
        visibility: String(row.visibility ?? "scope"),
        metaObjId: row.meta_obj_id == null ? null : Number(row.meta_obj_id),
        widgetCount: Number(row.widget_count),
        updatedAtUtc: String(row.updated_at_utc),
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionGetOperatorDashboard(
  sessionToken: string,
  dashboardId: number,
): Promise<OperatorDashboardRow> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT dashboard_id, title, description, layout_json, visibility, meta_obj_id, updated_at_utc
         FROM portal.sp_session_get_operator_dashboard($1, $2)`,
        [sessionToken, dashboardId],
      );
      const row = result.rows[0];
      if (!row) {
        throw new PortalMetaNotFoundError("dashboard not found");
      }
      return {
        dashboardId: Number(row.dashboard_id),
        title: String(row.title),
        description: String(row.description ?? ""),
        layoutJson: (row.layout_json ?? {}) as Record<string, unknown>,
        visibility: String(row.visibility ?? "scope"),
        metaObjId: row.meta_obj_id == null ? null : Number(row.meta_obj_id),
        widgetCount: 0,
        updatedAtUtc: String(row.updated_at_utc),
      };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionDeleteOperatorDashboard(
  sessionToken: string,
  dashboardId: number,
): Promise<boolean> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT deleted FROM portal.sp_session_delete_operator_dashboard($1, $2)`,
        [sessionToken, dashboardId],
      );
      return Boolean(result.rows[0]?.deleted);
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionUpsertOperatorDashboard(
  sessionToken: string,
  body: {
    dashboardId?: number;
    title: string;
    description?: string;
    layoutJson?: Record<string, unknown>;
    visibility?: string;
  },
): Promise<number> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT dashboard_id FROM portal.sp_session_upsert_operator_dashboard(
           $1, $2, $3, $4, $5::jsonb, $6
         )`,
        [
          sessionToken,
          body.dashboardId ?? null,
          body.title,
          body.description ?? "",
          JSON.stringify(body.layoutJson ?? {}),
          body.visibility ?? null,
        ],
      );
      return Number(result.rows[0]?.dashboard_id);
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionListDashboardWidgets(
  sessionToken: string,
  dashboardId: number,
): Promise<OperatorDashboardWidgetRow[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT view_id, title, semantic_request_code, meta_class_name, params_json, sort_order, column_span,
                grid_x, grid_y, grid_w, grid_h, widget_title, viz_override_json
         FROM portal.sp_session_list_dashboard_widgets($1, $2)`,
        [sessionToken, dashboardId],
      );
      return result.rows.map((row) => ({
        viewId: Number(row.view_id),
        title: String(row.title),
        semanticRequestCode: row.semantic_request_code == null ? null : String(row.semantic_request_code),
        metaClassName: row.meta_class_name == null ? null : String(row.meta_class_name),
        paramsJson: (row.params_json ?? {}) as Record<string, unknown>,
        sortOrder: Number(row.sort_order),
        columnSpan: Number(row.column_span),
        gridX: Number(row.grid_x ?? 0),
        gridY: Number(row.grid_y ?? 0),
        gridW: Number(row.grid_w ?? 4),
        gridH: Number(row.grid_h ?? 2),
        widgetTitle: String(row.widget_title ?? ""),
        vizOverrideJson: (row.viz_override_json ?? {}) as Record<string, unknown>,
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionSetDashboardWidgets(
  sessionToken: string,
  dashboardId: number,
  widgets: Array<{
    viewId: number;
    sortOrder: number;
    columnSpan: number;
    gridX?: number;
    gridY?: number;
    gridW?: number;
    gridH?: number;
    widgetTitle?: string;
    vizOverride?: Record<string, unknown>;
  }>,
): Promise<number> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT widget_count FROM portal.sp_session_set_dashboard_widgets($1, $2, $3::jsonb)`,
        [
          sessionToken,
          dashboardId,
          JSON.stringify(
            widgets.map((w) => ({
              view_id: w.viewId,
              sort_order: w.sortOrder,
              column_span: w.columnSpan,
              grid_x: w.gridX ?? 0,
              grid_y: w.gridY ?? 0,
              grid_w: w.gridW ?? 4,
              grid_h: w.gridH ?? 2,
              widget_title: w.widgetTitle ?? "",
              viz_override: w.vizOverride ?? {},
            })),
          ),
        ],
      );
      return Number(result.rows[0]?.widget_count ?? 0);
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionExportModelPackage(
  sessionToken: string,
  classPrefix: string,
): Promise<string> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT package_sql FROM portal.sp_session_export_model_package($1, $2)`,
        [sessionToken, classPrefix],
      );
      return String(result.rows[0]?.package_sql ?? "");
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionModelAuthoring(
  sessionToken: string,
  action: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return withClient(async (client) => {
    try {
      switch (action) {
        case "meta_class_create": {
          const result = await client.query(
            `SELECT class_id, class_name FROM portal.sp_session_meta_class_create($1, $2, $3)`,
            [sessionToken, String(body.className ?? ""), body.parentClassName ?? null],
          );
          return { classId: result.rows[0]?.class_id, className: result.rows[0]?.class_name };
        }
        case "meta_field_upsert": {
          const result = await client.query(
            `SELECT field_id FROM portal.sp_session_meta_field_upsert($1, $2, $3, $4, $5, $6)`,
            [
              sessionToken,
              String(body.className ?? ""),
              String(body.fieldName ?? ""),
              String(body.typeName ?? "portal/nav/Caption"),
              String(body.typeVersion ?? "1.0"),
              Boolean(body.required),
            ],
          );
          return { fieldId: result.rows[0]?.field_id };
        }
        case "meta_field_retire": {
          await client.query(`SELECT ok FROM portal.sp_session_meta_field_retire($1, $2, $3)`, [
            sessionToken,
            String(body.className ?? ""),
            String(body.fieldName ?? ""),
          ]);
          return { ok: true };
        }
        case "semantic_register_entity": {
          const result = await client.query(
            `SELECT entity_id FROM portal.sp_session_semantic_register_entity($1, $2, $3, $4, $5, $6)`,
            [
              sessionToken,
              String(body.namespace ?? ""),
              String(body.code ?? ""),
              String(body.displayName ?? ""),
              String(body.description ?? ""),
              body.metaClassName ?? null,
            ],
          );
          return { entityId: result.rows[0]?.entity_id };
        }
        case "semantic_register_attribute": {
          await client.query(
            `SELECT ok FROM portal.sp_session_semantic_register_attribute($1, $2, $3, $4, $5, $6, $7)`,
            [
              sessionToken,
              Number(body.entityId),
              String(body.code ?? ""),
              String(body.columnName ?? ""),
              String(body.jsonType ?? "string"),
              String(body.role ?? "dimension"),
              Array.isArray(body.filterableOps) ? body.filterableOps : ["eq"],
            ],
          );
          return { ok: true };
        }
        case "nav_register_node": {
          const result = await client.query(
            `SELECT node_id FROM portal.sp_session_nav_register_node($1, $2, $3, $4, $5)`,
            [
              sessionToken,
              body.parentNavId == null ? null : Number(body.parentNavId),
              String(body.caption ?? ""),
              Number(body.seq ?? 50),
              body.nodePath == null ? null : String(body.nodePath),
            ],
          );
          return { nodeId: result.rows[0]?.node_id };
        }
        case "grant_role_nav_node": {
          await client.query(`SELECT ok FROM portal.sp_session_grant_role_nav_node($1, $2, $3)`, [
            sessionToken,
            Number(body.roleId),
            Number(body.nodeId),
          ]);
          return { ok: true };
        }
        case "grant_user_role": {
          const result = await client.query(
            `SELECT inserted, grant_id FROM portal.sp_session_grant_user_role_scoped($1, $2, $3)`,
            [sessionToken, Number(body.targetUserId), Number(body.roleId)],
          );
          return { inserted: result.rows[0]?.inserted, grantId: result.rows[0]?.grant_id };
        }
        default:
          throw new Error("unknown model authoring action");
      }
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionSecurity(
  sessionToken: string,
  action: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return withClient(async (client) => {
    try {
      switch (action) {
        case "upsert_user": {
          const result = await client.query(
            `SELECT user_id FROM portal.sp_session_upsert_user($1, $2, $3, $4)`,
            [sessionToken, String(body.email ?? ""), String(body.fullName ?? ""), Number(body.active ?? 1)],
          );
          return { userId: result.rows[0]?.user_id };
        }
        case "grant_user_role": {
          const result = await client.query(
            `SELECT inserted, grant_id FROM portal.sp_session_grant_user_role_admin($1, $2, $3)`,
            [sessionToken, Number(body.targetUserId), Number(body.roleId)],
          );
          return { inserted: result.rows[0]?.inserted, grantId: result.rows[0]?.grant_id };
        }
        case "list_user_role_grants": {
          const result = await client.query(
            `SELECT grant_id, user_id, role_id, role_name, grant_type, scope_id, scope_name
             FROM portal.sp_session_list_user_role_grants_scoped($1, $2)`,
            [sessionToken, Number(body.targetUserId)],
          );
          return { grants: result.rows };
        }
        case "revoke_user_role_grant": {
          const grantId = Number(body.grantId);
          if (!Number.isFinite(grantId) || grantId <= 0) {
            throw new PortalMetaValidationError("grant id is required");
          }
          const result = await client.query(
            `SELECT revoked FROM portal.sp_session_revoke_user_role_grant($1, $2)`,
            [sessionToken, grantId],
          );
          return { revoked: result.rows[0]?.revoked };
        }
        case "list_scope_identity_providers": {
          const result = await client.query(
            `SELECT provider_id, provider_name, issuer FROM portal.sp_session_list_scope_identity_providers($1)`,
            [sessionToken],
          );
          return { providers: result.rows };
        }
        case "list_users_admin": {
          const result = await client.query(
            `SELECT user_id, full_name, email, active, scoped_role_count, sign_in_status,
                    identity_provider_name, active_roles_summary
             FROM portal.sp_session_list_users_admin($1)`,
            [sessionToken],
          );
          return { users: result.rows };
        }
        case "invite_user": {
          const roleId = Number(body.defaultRoleId);
          if (!Number.isFinite(roleId) || roleId <= 0) {
            throw new PortalMetaValidationError("default role is required");
          }
          const providerRaw = body.expectedProviderId;
          const providerId =
            providerRaw == null || providerRaw === ""
              ? null
              : Number(providerRaw);
          if (providerId != null && (!Number.isFinite(providerId) || providerId <= 0)) {
            throw new PortalMetaValidationError("invalid identity provider");
          }
          const result = await client.query(
            `SELECT invitation_id FROM portal.sp_session_create_invitation_scoped($1, $2, $3, $4)`,
            [sessionToken, String(body.email ?? ""), roleId, providerId],
          );
          return { invitationId: result.rows[0]?.invitation_id };
        }
        case "create_role": {
          const result = await client.query(`SELECT role_id FROM portal.sp_session_create_role($1, $2)`, [
            sessionToken,
            String(body.name ?? ""),
          ]);
          return { roleId: result.rows[0]?.role_id };
        }
        case "set_role_permission": {
          const result = await client.query(
            `SELECT granted FROM portal.sp_session_set_role_permission($1, $2, $3, $4)`,
            [sessionToken, Number(body.roleId), String(body.permissionName ?? ""), Boolean(body.granted)],
          );
          return { granted: result.rows[0]?.granted };
        }
        case "upsert_class_access": {
          const result = await client.query(
            `SELECT access_id FROM portal.sp_session_upsert_class_role_access($1, $2, $3, $4, $5)`,
            [
              sessionToken,
              String(body.className ?? ""),
              Number(body.roleId),
              String(body.metaAction ?? "read"),
              String(body.effect ?? "allow"),
            ],
          );
          return { accessId: result.rows[0]?.access_id };
        }
        case "list_class_access": {
          const result = await client.query(
            `SELECT access_id, role_id, role_name, class_id, class_name, action, effect, declared_depth
             FROM portal.sp_session_list_class_role_access($1, $2)`,
            [sessionToken, String(body.className ?? "")],
          );
          return { rows: result.rows };
        }
        case "upsert_object_access": {
          const result = await client.query(
            `SELECT access_id FROM portal.sp_session_upsert_object_access($1, $2, $3, $4, $5, $6)`,
            [
              sessionToken,
              Number(body.objId),
              body.roleId != null ? Number(body.roleId) : null,
              body.userId != null ? Number(body.userId) : null,
              String(body.metaAction ?? "read"),
              String(body.effect ?? "deny"),
            ],
          );
          return { accessId: result.rows[0]?.access_id };
        }
        case "list_object_access": {
          const result = await client.query(
            `SELECT access_id, role_id, role_name, user_id, user_name, action, effect
             FROM portal.sp_session_list_object_access($1, $2)`,
            [sessionToken, Number(body.objId)],
          );
          return { rows: result.rows };
        }
        case "effective_check": {
          const result = await client.query(
            `SELECT allowed, resolution_summary FROM portal.sp_session_effective_permissions_check($1, $2, $3, NULL, $4)`,
            [
              sessionToken,
              Number(body.targetUserId),
              body.className != null ? String(body.className) : null,
              String(body.metaAction ?? "read"),
            ],
          );
          return {
            allowed: result.rows[0]?.allowed,
            summary: result.rows[0]?.resolution_summary,
          };
        }
        case "idp.assurance_policy.update": {
          const reqAmr = Array.isArray(body.requiredAmr) ? body.requiredAmr.map(String) : [];
          const reqAcr = Array.isArray(body.requiredAcr) ? body.requiredAcr.map(String) : [];
          const maxAge = body.maxAuthAgeSeconds != null ? Number(body.maxAuthAgeSeconds) : null;
          await client.query(
            `SELECT portal.sp_session_update_idp_assurance_policy($1, $2::int, $3, $4::text[], $5::text[], $6::int)`,
            [sessionToken, Number(body.providerId), String(body.assuranceMode ?? "none"), reqAmr, reqAcr, maxAge],
          );
          return { updated: true };
        }
        case "set_class_audit_reads": {
          await client.query(
            `SELECT portal.sp_session_set_class_audit_reads($1, $2, $3::boolean)`,
            [sessionToken, String(body.className ?? ""), Boolean(body.auditReads)],
          );
          return { updated: true };
        }
        case "set_field_sensitivity": {
          await client.query(
            `SELECT portal.sp_session_set_field_sensitivity($1, $2, $3, $4)`,
            [
              sessionToken,
              String(body.className ?? ""),
              String(body.fieldName ?? ""),
              String(body.sensitivity ?? "none"),
            ],
          );
          return { updated: true };
        }
        case "access_audit.list": {
          const result = await client.query(
            `SELECT audit_id, ledger_seq, actor_user_id, actor_email, session_id, active_role_id,
                    scope_id, class_id, class_name, object_ids, access_route, method_name,
                    break_glass_grant_id, recorded_at_utc
             FROM portal.sp_session_access_audit_list($1, $2::int, $3, $4::int, $5::timestamptz, $6::timestamptz, $7::int)`,
            [
              sessionToken,
              body.objId != null ? Number(body.objId) : null,
              body.className != null ? String(body.className) : null,
              body.actorUserId != null ? Number(body.actorUserId) : null,
              body.fromUtc != null ? String(body.fromUtc) : null,
              body.toUtc != null ? String(body.toUtc) : null,
              body.limit != null ? Number(body.limit) : 100,
            ],
          );
          return { entries: result.rows };
        }
        case "storage_audit.record": {
          const res = await portalSessionStorageAccessRecord(sessionToken, {
            storageEndpointName: String(body.storageEndpointName ?? "unspecified"),
            provider: String(body.provider ?? "unspecified"),
            operation: String(body.operation ?? ""),
            bucketOrContainer: String(body.bucketOrContainer ?? ""),
            objectKey: String(body.objectKey ?? ""),
            outcome: body.outcome != null ? String(body.outcome) : "allowed",
            objectVersionId: body.objectVersionId != null ? String(body.objectVersionId) : null,
            bytesTransferred: body.bytesTransferred != null ? Number(body.bytesTransferred) : null,
            contentSha256: body.contentSha256 != null ? String(body.contentSha256) : null,
            errorCode: body.errorCode != null ? String(body.errorCode) : null,
            clientIp: body.clientIp != null ? String(body.clientIp) : null,
            correlationId: body.correlationId != null ? String(body.correlationId) : null,
            workflowInstanceId:
              body.workflowInstanceId != null ? Number(body.workflowInstanceId) : null,
            nodeExecutionId: body.nodeExecutionId != null ? Number(body.nodeExecutionId) : null,
          });
          return res;
        }
        case "storage_audit.list": {
          const result = await client.query(
            `SELECT audit_id, ledger_seq, actor_kind, actor_user_id, actor_email, worker_id,
                    session_id, scope_id, workflow_instance_id, node_execution_id,
                    storage_endpoint_name, provider, operation, bucket_or_container, object_key,
                    object_version_id, bytes_transferred, content_sha256, outcome, error_code,
                    client_ip, correlation_id, break_glass_grant_id, recorded_at_utc
             FROM portal.sp_session_storage_access_audit_list(
               $1, $2, $3, $4, $5, $6::int, $7::bigint, $8::timestamptz, $9::timestamptz, $10::int
             )`,
            [
              sessionToken,
              body.storageEndpointName != null ? String(body.storageEndpointName) : null,
              body.bucketOrContainer != null ? String(body.bucketOrContainer) : null,
              body.objectKeyPrefix != null ? String(body.objectKeyPrefix) : null,
              body.operation != null ? String(body.operation) : null,
              body.actorUserId != null ? Number(body.actorUserId) : null,
              body.workerId != null ? Number(body.workerId) : null,
              body.fromUtc != null ? String(body.fromUtc) : null,
              body.toUtc != null ? String(body.toUtc) : null,
              body.limit != null ? Number(body.limit) : 100,
            ],
          );
          return { entries: result.rows };
        }
        case "break_glass.activate": {
          const result = await client.query(
            `SELECT grant_id, role_grant_id, meta_obj_id, starts_at_utc, expires_at_utc
             FROM portal.sp_session_break_glass_activate($1, $2, $3::int)`,
            [
              sessionToken,
              String(body.justification ?? ""),
              body.durationSeconds != null ? Number(body.durationSeconds) : 3600,
            ],
          );
          return { grant: result.rows[0] ?? null };
        }
        case "break_glass.revoke": {
          const result = await client.query(
            `SELECT portal.sp_session_break_glass_revoke($1, $2::int) AS revoked`,
            [sessionToken, Number(body.grantId)],
          );
          return { revoked: Boolean(result.rows[0]?.revoked) };
        }
        case "break_glass.review": {
          await client.query(
            `SELECT portal.sp_session_break_glass_review($1, $2::int, $3, $4)`,
            [
              sessionToken,
              Number(body.grantId),
              String(body.reviewOutcome ?? ""),
              body.reviewNotes != null ? String(body.reviewNotes) : null,
            ],
          );
          return { reviewed: true };
        }
        case "break_glass.expire_due": {
          const result = await client.query(
            `SELECT portal.sp_session_break_glass_expire_due($1) AS expired_count`,
            [sessionToken],
          );
          return { expiredCount: Number(result.rows[0]?.expired_count ?? 0) };
        }
        case "break_glass.overdue": {
          const result = await client.query(
            `SELECT grant_id, grantee_user_id, grantee_email, justification, starts_at_utc, expires_at_utc, status
             FROM portal.sp_session_break_glass_overdue_list($1)`,
            [sessionToken],
          );
          return { grants: result.rows };
        }
        case "incident.open": {
          const classes = Array.isArray(body.affectedClasses) ? body.affectedClasses.map(String) : [];
          const result = await client.query(
            `SELECT incident_obj_id, notification_deadline_utc
             FROM portal.sp_session_incident_open(
               $1, $2, $3, $4, $5::timestamptz, $6::text[], $7::int, $8, $9::boolean
             )`,
            [
              sessionToken,
              String(body.label ?? ""),
              String(body.category ?? ""),
              String(body.severity ?? ""),
              body.discoveredAtUtc != null ? String(body.discoveredAtUtc) : new Date().toISOString(),
              classes,
              body.affectedObjectCount != null ? Number(body.affectedObjectCount) : 0,
              body.riskAssessment != null ? String(body.riskAssessment) : null,
              Boolean(body.isReportableBreach),
            ],
          );
          return {
            incidentObjId: result.rows[0]?.incident_obj_id,
            notificationDeadlineUtc: result.rows[0]?.notification_deadline_utc,
          };
        }
        case "incident.triage": {
          await client.query(
            `SELECT portal.sp_session_incident_triage($1, $2::int, $3, $4, $5::boolean, $6::int)`,
            [
              sessionToken,
              Number(body.incidentObjId),
              String(body.severity ?? ""),
              String(body.riskAssessment ?? ""),
              Boolean(body.isReportableBreach),
              body.affectedObjectCount != null ? Number(body.affectedObjectCount) : null,
            ],
          );
          return { triaged: true };
        }
        case "incident.attach_evidence": {
          const result = await client.query(
            `SELECT attached_access_count, attached_storage_count
             FROM portal.sp_session_incident_attach_evidence($1, $2::int, $3::timestamptz, $4::timestamptz, $5::int, $6, $7)`,
            [
              sessionToken,
              Number(body.incidentObjId),
              body.fromUtc != null ? String(body.fromUtc) : null,
              body.toUtc != null ? String(body.toUtc) : null,
              body.objId != null ? Number(body.objId) : null,
              body.className != null ? String(body.className) : null,
              body.storageEndpointName != null ? String(body.storageEndpointName) : null,
            ],
          );
          return {
            attachedAccessCount: Number(result.rows[0]?.attached_access_count ?? 0),
            attachedStorageCount: Number(result.rows[0]?.attached_storage_count ?? 0),
          };
        }
        case "incident.record_notification": {
          await client.query(
            `SELECT portal.sp_session_incident_record_notification($1, $2::int, $3, $4::timestamptz)`,
            [
              sessionToken,
              Number(body.incidentObjId),
              String(body.notificationSummary ?? ""),
              body.notifiedAtUtc != null ? String(body.notifiedAtUtc) : new Date().toISOString(),
            ],
          );
          return { notified: true };
        }
        case "incident.close": {
          await client.query(
            `SELECT portal.sp_session_incident_close($1, $2::int, $3)`,
            [sessionToken, Number(body.incidentObjId), String(body.closureNotes ?? "")],
          );
          return { closed: true };
        }
        case "incident.overdue": {
          const result = await client.query(
            `SELECT incident_obj_id, label, severity, discovered_at_utc, notification_deadline_utc, status
             FROM portal.sp_session_incident_overdue_notifications($1)`,
            [sessionToken],
          );
          return { incidents: result.rows };
        }
        case "data_key.register": {
          const result = await client.query(
            `SELECT data_key_id, status, created_at_utc
             FROM portal.sp_session_data_key_register($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              sessionToken,
              String(body.dataKeyId ?? ""),
              body.subjectRef != null ? String(body.subjectRef) : null,
              String(body.purpose ?? "meta_field"),
              String(body.providerKind ?? "openbao"),
              String(body.providerRef ?? ""),
              String(body.kekVersion ?? "v1"),
              String(body.wrappedKeyB64 ?? ""),
            ],
          );
          return { dataKey: result.rows[0] ?? null };
        }
        case "data_key.get": {
          const result = await client.query(
            `SELECT data_key_id, subject_ref, purpose, provider_kind, provider_ref, kek_version, wrapped_key_b64, status
             FROM portal.sp_session_data_key_get($1, $2)`,
            [sessionToken, String(body.dataKeyId ?? "")],
          );
          return { dataKey: result.rows[0] ?? null };
        }
        case "data_key.rewrap": {
          await client.query(
            `SELECT portal.sp_session_data_key_rewrap($1, $2, $3, $4)`,
            [
              sessionToken,
              String(body.dataKeyId ?? ""),
              String(body.newKekVersion ?? ""),
              String(body.newWrappedKeyB64 ?? ""),
            ],
          );
          return { rewrapped: true };
        }
        case "data_key.destroy": {
          const result = await client.query(
            `SELECT portal.sp_session_data_key_destroy($1, $2, $3) AS destroyed`,
            [sessionToken, String(body.dataKeyId ?? ""), String(body.reason ?? "manual key destruction")],
          );
          return { destroyed: Boolean(result.rows[0]?.destroyed) };
        }
        case "storage_data_key.issue": {
          const storageEndpointName = String(body.storageEndpointName ?? "");
          const objectKey = String(body.objectKey ?? "");
          const subjectRef = body.subjectRef != null ? String(body.subjectRef) : null;
          const correlationId = body.correlationId != null ? String(body.correlationId) : null;
          const issued = await issueStorageObjectDataKey({
            storageEndpointName,
            objectKey,
            subjectRef,
            correlationId,
            registerStorageDataKey: async (input) => {
              const result = await client.query(
                `SELECT data_key_id, storage_endpoint_name, bucket_or_container, object_key,
                        subject_ref, status, audit_id, created_at_utc
                 FROM portal.sp_session_storage_data_key_register($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                [
                  sessionToken,
                  input.dataKeyId,
                  input.storageEndpointName,
                  input.objectKey,
                  input.subjectRef,
                  input.providerKind,
                  input.providerRef,
                  input.kekVersion,
                  input.wrappedKeyB64,
                  input.correlationId,
                ],
              );
              const row = result.rows[0];
              if (!row) {
                throw new Error("sp_session_storage_data_key_register returned no row");
              }
              return {
                dataKeyId: String(row.data_key_id),
                storageEndpointName: String(row.storage_endpoint_name),
                bucketOrContainer: String(row.bucket_or_container),
                objectKey: String(row.object_key),
                subjectRef: row.subject_ref != null ? String(row.subject_ref) : null,
                status: String(row.status),
                auditId: Number(row.audit_id),
                createdAtUtc: String(row.created_at_utc),
              };
            },
          });
          return { dataKey: issued };
        }
        case "storage_data_key.release": {
          const dataKeyId = String(body.dataKeyId ?? "");
          const storageEndpointName = String(body.storageEndpointName ?? "");
          const objectKey = String(body.objectKey ?? "");
          const correlationId = body.correlationId != null ? String(body.correlationId) : null;
          const released = await releaseStorageObjectDataKey({
            dataKeyId,
            storageEndpointName,
            objectKey,
            correlationId,
            releaseStorageDataKey: async () => {
              const result = await client.query(
                `SELECT data_key_id, storage_endpoint_name, bucket_or_container, object_key,
                        subject_ref, provider_kind, provider_ref, kek_version, wrapped_key_b64,
                        status, audit_id, recorded_at_utc
                 FROM portal.sp_session_storage_data_key_release($1, $2, $3, $4, $5)`,
                [sessionToken, dataKeyId, storageEndpointName, objectKey, correlationId],
              );
              const row = result.rows[0];
              if (!row) {
                return null;
              }
              return {
                dataKeyId: String(row.data_key_id),
                storageEndpointName: String(row.storage_endpoint_name),
                bucketOrContainer: String(row.bucket_or_container),
                objectKey: String(row.object_key),
                subjectRef: row.subject_ref != null ? String(row.subject_ref) : null,
                providerKind: String(row.provider_kind),
                providerRef: String(row.provider_ref),
                kekVersion: String(row.kek_version),
                wrappedKeyB64: row.wrapped_key_b64 != null ? String(row.wrapped_key_b64) : null,
                status: String(row.status),
                auditId: Number(row.audit_id),
                recordedAtUtc: String(row.recorded_at_utc),
              };
            },
          });
          return { dataKey: released };
        }
        case "credential.rotate": {
          const result = await client.query(
            `SELECT portal.sp_session_credential_rotate($1, $2, $3, $4, $5, $6::jsonb, $7) AS id`,
            [
              sessionToken,
              String(body.credentialName ?? ""),
              String(body.newVersion ?? "2"),
              String(body.provider ?? "s3"),
              String(body.authMode ?? "credential_ref"),
              JSON.stringify(body.newCiphertextJson ?? {}),
              String(body.newDataKeyId ?? ""),
            ],
          );
          return { id: Number(result.rows[0]?.id) };
        }
        case "retention.purge_objects": {
          const ids = Array.isArray(body.objIds) ? body.objIds.map(Number) : [];
          const result = await client.query(
            `SELECT obj_id, purged, reason
             FROM portal.sp_session_purge_expired_objects($1, $2::int, $3::int[], $4)`,
            [
              sessionToken,
              Number(body.policyObjId),
              ids,
              body.reason != null ? String(body.reason) : null,
            ],
          );
          return { results: result.rows };
        }
        case "retention.shred_subject": {
          const result = await client.query(
            `SELECT data_key_id, shred_id, shredded_at_utc
             FROM portal.sp_session_shred_subject($1, $2, $3::int, $4)`,
            [
              sessionToken,
              String(body.subjectRef ?? ""),
              body.policyObjId != null ? Number(body.policyObjId) : null,
              String(body.reason ?? "subject erasure"),
            ],
          );
          return { shredded: result.rows };
        }
        // ledger_anchor.* actions were removed: portal.sp_session_ledger_anchor_* are schema owner
        // only (database_gateway_roles.sql), so the goliath_portal pool cannot call them.
        case "error_code.upsert": {
          await client.query(
            `SELECT portal.sp_session_upsert_error_code($1, $2::int, $3, $4, $5, $6::boolean)`,
            [
              sessionToken,
              Number(body.errorCode),
              String(body.codeKey ?? ""),
              String(body.severity ?? "error"),
              String(body.fixedMessage ?? ""),
              body.active != null ? Boolean(body.active) : true,
            ],
          );
          return { updated: true };
        }
        case "cluster.ip_bind_opt_out": {
          await client.query(
            `SELECT portal.sp_session_set_cluster_ip_bind_opt_out($1, $2, $3::boolean, $4)`,
            [
              sessionToken,
              String(body.clusterKey ?? ""),
              Boolean(body.optOut),
              body.reason != null ? String(body.reason) : null,
            ],
          );
          return { updated: true };
        }
        case "restore_drill.record": {
          const result = await client.query(
            `SELECT drill_obj_id, performed_at_utc
             FROM portal.sp_session_restore_drill_record(
               $1, $2, $3::timestamptz, $4::int, $5::int, $6, $7::boolean, $8::boolean, $9::boolean, $10::int, $11::int, $12::int, $13
             )`,
            [
              sessionToken,
              String(body.label ?? ""),
              body.backupTakenAtUtc != null
                ? String(body.backupTakenAtUtc)
                : new Date().toISOString(),
              Number(body.measuredRtoSeconds ?? 0),
              Number(body.measuredRpoSeconds ?? 0),
              String(body.result ?? "PASSED"),
              Boolean(body.ledgerVerifyOk),
              Boolean(body.anchorCompareOk),
              Boolean(body.securityMetaVerifyOk),
              body.shredKeysReplayed != null ? Number(body.shredKeysReplayed) : 0,
              body.targetRtoSeconds != null ? Number(body.targetRtoSeconds) : null,
              body.targetRpoSeconds != null ? Number(body.targetRpoSeconds) : null,
              body.findings != null ? String(body.findings) : null,
            ],
          );
          return { drill: result.rows[0] ?? null };
        }
        default:
          throw new Error("unknown security action");
      }
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

// =========================================================================
// Semantic UI Phase 3: Guided Workflows, Realtime SSE, Entity Dashboards
// =========================================================================

export type GeneratedGuidedWorkflowRecord = {
  guidedWorkflowId: number;
  workflowDefId: number;
  workflowVersionId: number;
  workflowName: string;
  version: string;
  specHash: string;
  plan: GuidedWorkflowPlan;
  reused: boolean;
};

export type StartedGuidedWorkflowRecord = {
  workflowInstanceId: number;
  workflowVersionId: number;
  workflowDefId: number;
  workflowName: string;
  version: string;
  status: string;
  startedAtUtc: string;
  plan: GuidedWorkflowPlan;
};

export type GuidedWorkflowInstanceRecord = {
  workflowInstanceId: number;
  workflowVersionId: number;
  workflowDefId: number;
  workflowName: string;
  version: string;
  status: string;
  entityNamespace: string;
  entityCode: string;
  recordId: string | null;
  startedAtUtc: string;
  completedAtUtc: string | null;
  plan: GuidedWorkflowPlan;
  snapshot: WorkflowRealtimeSnapshot;
};

export type GuidedWorkflowStepAdvanceResult = {
  workflowInstanceId: number;
  status: string;
  nodeExecutionId: number | null;
  stepKey: string;
  stepStatus: string;
  snapshot: WorkflowRealtimeSnapshot;
};

export type RawEntityDashboardTemplateDbData = {
  entityId: number;
  namespace: string;
  entityCode: string;
  displayName: string;
  restrictedCount: number;
  activeTemplate: EntityDashboardTemplateConfig;
  templates: EntityDashboardTemplateConfig[];
  recentRuns: EntityWorkflowRunSummary[];
  liveRuns: EntityWorkflowRunSummary[];
  generatedAtUtc: string;
};

function parseRecordObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function mapGuidedWorkflowPlan(raw: unknown): GuidedWorkflowPlan {
  const obj = parseRecordObject(raw);
  const rawSteps = Array.isArray(obj.steps) ? obj.steps : [];
  return {
    workflowName: String(obj.workflowName ?? obj.workflow_name ?? ""),
    entityNamespace: String(obj.entityNamespace ?? obj.entity_namespace ?? ""),
    entityCode: String(obj.entityCode ?? obj.entity_code ?? ""),
    entityDisplayName: String(obj.entityDisplayName ?? obj.entity_display_name ?? obj.entityCode ?? ""),
    recordId:
      obj.recordId != null
        ? String(obj.recordId)
        : obj.record_id != null
          ? String(obj.record_id)
          : null,
    maxDepth: Number(obj.maxDepth ?? obj.max_depth ?? 3),
    specHash: String(obj.specHash ?? obj.spec_hash ?? ""),
    cyclesAvoided: Number(obj.cyclesAvoided ?? obj.cycles_avoided ?? 0),
    restrictedAttributesOmitted: Number(
      obj.restrictedAttributesOmitted ?? obj.restricted_attributes_omitted ?? 0,
    ),
    filteredActionsCount: Number(obj.filteredActionsCount ?? obj.filtered_actions_count ?? 0),
    steps: rawSteps.map((rawStep) => {
      const s = parseRecordObject(rawStep);
      const rawAttrs = Array.isArray(s.attributes) ? s.attributes : [];
      const rawBranches = Array.isArray(s.branches) ? s.branches : [];
      const rawActionParams = Array.isArray(s.actionParams) ? s.actionParams : [];
      return {
        stepKey: String(s.stepKey ?? s.step_key ?? ""),
        nodeKey: String(s.nodeKey ?? s.node_key ?? ""),
        stepKind: String(s.stepKind ?? s.step_kind ?? "entity_form") as GuidedWorkflowPlan["steps"][number]["stepKind"],
        title: String(s.title ?? ""),
        description: String(s.description ?? ""),
        entityNamespace: String(s.entityNamespace ?? s.entity_namespace ?? ""),
        entityCode: String(s.entityCode ?? s.entity_code ?? ""),
        depth: Number(s.depth ?? 0),
        required: Boolean(s.required),
        attributes: rawAttrs.map((ra) => {
          const a = parseRecordObject(ra);
          return {
            code: String(a.code ?? ""),
            columnName: String(a.columnName ?? a.column_name ?? a.code ?? ""),
            jsonType: String(a.jsonType ?? a.json_type ?? "string") as SemanticJsonType,
            role: String(a.role ?? "detail") as SemanticAttributeRole,
            sensitivity: String(a.sensitivity ?? "none") as SemanticAttributeSensitivity,
            required: Boolean(a.required),
            displayName: a.displayName != null ? String(a.displayName) : undefined,
          };
        }),
        relationCode: s.relationCode != null ? String(s.relationCode) : undefined,
        targetEntity: s.targetEntity != null ? String(s.targetEntity) : undefined,
        cardinality: s.cardinality != null ? String(s.cardinality) : undefined,
        collectionVar: s.collectionVar != null ? String(s.collectionVar) : undefined,
        actionName: s.actionName != null ? String(s.actionName) : undefined,
        actionParams: rawActionParams.map((rp) => {
          const p = parseRecordObject(rp);
          return {
            name: String(p.name ?? ""),
            label: String(p.label ?? p.name ?? ""),
            dataType: String(p.dataType ?? "string"),
            required: Boolean(p.required),
            defaultValue: p.defaultValue,
            enumValues: Array.isArray(p.enumValues) ? p.enumValues.map(String) : undefined,
            referenceKind: p.referenceKind != null ? String(p.referenceKind) : undefined,
            description: p.description != null ? String(p.description) : undefined,
          };
        }),
        waitEventType: s.waitEventType != null ? String(s.waitEventType) : undefined,
        waitCorrelationVar: s.waitCorrelationVar != null ? String(s.waitCorrelationVar) : undefined,
        branchVar: s.branchVar != null ? String(s.branchVar) : undefined,
        branches: rawBranches.map((rb) => {
          const b = parseRecordObject(rb);
          return {
            optionKey: String(b.optionKey ?? b.option_key ?? ""),
            label: String(b.label ?? ""),
            caseValue: Number(b.caseValue ?? b.case_value ?? 0),
            nodeKey: String(b.nodeKey ?? b.node_key ?? ""),
            actionName: b.actionName != null ? String(b.actionName) : undefined,
            transitionCode: b.transitionCode != null ? String(b.transitionCode) : undefined,
          };
        }),
      };
    }),
  };
}

function mapWorkflowRealtimeSnapshot(raw: unknown): WorkflowRealtimeSnapshot {
  const obj = parseRecordObject(raw);
  const rawNodes = Array.isArray(obj.nodes) ? obj.nodes : [];
  const rawVars = Array.isArray(obj.variables) ? obj.variables : [];
  return {
    workflowInstanceId: Number(obj.workflowInstanceId ?? obj.workflow_instance_id ?? 0),
    workflowVersionId: Number(obj.workflowVersionId ?? obj.workflow_version_id ?? 0),
    workflowDefId: Number(obj.workflowDefId ?? obj.workflow_def_id ?? 0),
    workflowDefName: String(obj.workflowDefName ?? obj.workflow_def_name ?? ""),
    version: String(obj.version ?? "1.0"),
    status: String(obj.status ?? "RUNNING"),
    startedAtUtc: String(obj.startedAtUtc ?? obj.started_at_utc ?? new Date().toISOString()),
    completedAtUtc:
      obj.completedAtUtc != null
        ? String(obj.completedAtUtc)
        : obj.completed_at_utc != null
          ? String(obj.completed_at_utc)
          : null,
    scopeId: obj.scopeId != null ? Number(obj.scopeId) : obj.scope_id != null ? Number(obj.scope_id) : null,
    entityNamespace: obj.entityNamespace != null ? String(obj.entityNamespace) : null,
    entityCode: obj.entityCode != null ? String(obj.entityCode) : null,
    recordId: obj.recordId != null ? String(obj.recordId) : null,
    snapshotAtUtc: String(obj.snapshotAtUtc ?? new Date().toISOString()),
    nodes: rawNodes.map((rn): WorkflowNodeExecutionView => {
      const n = parseRecordObject(rn);
      return {
        nodeExecutionId: Number(n.nodeExecutionId ?? n.node_execution_id ?? 0),
        nodeKey: String(n.nodeKey ?? n.node_key ?? ""),
        nodeType: String(n.nodeType ?? n.node_type ?? "ACTION"),
        actionName: n.actionName != null ? String(n.actionName) : null,
        waitEventType: n.waitEventType != null ? String(n.waitEventType) : null,
        status: String(n.status ?? "PENDING"),
        resultCode: n.resultCode != null ? Number(n.resultCode) : null,
        attemptNo: Number(n.attemptNo ?? 1),
        iterationNo: Number(n.iterationNo ?? 0),
        parentNodeExecutionId: n.parentNodeExecutionId != null ? Number(n.parentNodeExecutionId) : null,
        startedAtUtc: n.startedAtUtc != null ? String(n.startedAtUtc) : null,
        endedAtUtc: n.endedAtUtc != null ? String(n.endedAtUtc) : null,
        errorMessage: n.errorMessage != null ? String(n.errorMessage) : null,
        outputJson:
          n.outputJson && typeof n.outputJson === "object" && !Array.isArray(n.outputJson)
            ? (n.outputJson as Record<string, unknown>)
            : null,
      };
    }),
    variables: rawVars.map((rv) => {
      const v = parseRecordObject(rv);
      return {
        scopeNodeExecutionId: Number(
          v.scopeNodeExecutionId ?? v.scope_node_execution_id ?? 0,
        ),
        name: String(v.name ?? v.varName ?? v.var_name ?? ""),
        value: v.value,
        updatedAtUtc:
          v.updatedAtUtc != null
            ? String(v.updatedAtUtc)
            : v.updated_at_utc != null
              ? String(v.updated_at_utc)
              : null,
      };
    }),
  };
}

function mapEntityDashboardTemplate(raw: unknown): EntityDashboardTemplateConfig {
  const t = parseRecordObject(raw);
  const refreshRaw = String(t.refreshMode ?? t.refresh_mode ?? "sse");
  const refreshMode: EntityDashboardRefreshMode = refreshRaw === "poll" ? "poll" : "sse";
  const visRaw = String(t.visibility ?? "organization");
  const visibility: EntityDashboardVisibility =
    visRaw === "private" || visRaw === "scope" ? visRaw : "organization";
  return {
    objId: t.objId != null ? Number(t.objId) : t.obj_id != null ? Number(t.obj_id) : null,
    templateKey: String(t.templateKey ?? t.template_key ?? "default_entity_operations"),
    label: String(t.label ?? "Entity Operations Dashboard"),
    description: String(t.description ?? ""),
    entityNamespace: String(t.entityNamespace ?? t.entity_namespace ?? "*"),
    entityCode: String(t.entityCode ?? t.entity_code ?? "*"),
    stateAttributeCode:
      t.stateAttributeCode != null && String(t.stateAttributeCode).trim() !== ""
        ? String(t.stateAttributeCode)
        : t.state_attribute_code != null && String(t.state_attribute_code).trim() !== ""
          ? String(t.state_attribute_code)
          : null,
    resultsRelationCode:
      t.resultsRelationCode != null && String(t.resultsRelationCode).trim() !== ""
        ? String(t.resultsRelationCode)
        : t.results_relation_code != null && String(t.results_relation_code).trim() !== ""
          ? String(t.results_relation_code)
          : null,
    refreshMode,
    showCountsByState: t.showCountsByState !== false && t.show_counts_by_state !== false,
    showRecentRuns: t.showRecentRuns !== false && t.show_recent_runs !== false,
    showLiveMonitor: t.showLiveMonitor !== false && t.show_live_monitor !== false,
    showResultsPanel: t.showResultsPanel !== false && t.show_results_panel !== false,
    maxRows: Math.max(1, Math.min(200, Number(t.maxRows ?? t.max_rows ?? 25))),
    visibility,
  };
}

function mapEntityWorkflowRunSummary(raw: unknown): EntityWorkflowRunSummary {
  const r = parseRecordObject(raw);
  return {
    workflowInstanceId: Number(r.workflowInstanceId ?? r.workflow_instance_id ?? 0),
    workflowDefName: String(r.workflowDefName ?? r.workflow_def_name ?? ""),
    version: String(r.version ?? "1.0"),
    status: String(r.status ?? "RUNNING"),
    recordId:
      r.recordId != null ? String(r.recordId) : r.record_id != null ? String(r.record_id) : null,
    startedAtUtc: String(r.startedAtUtc ?? r.started_at_utc ?? new Date().toISOString()),
    completedAtUtc:
      r.completedAtUtc != null
        ? String(r.completedAtUtc)
        : r.completed_at_utc != null
          ? String(r.completed_at_utc)
          : null,
    totalNodes: Number(r.totalNodes ?? r.total_nodes ?? 0),
    completedNodes: Number(r.completedNodes ?? r.completed_nodes ?? 0),
    activeNodeKey:
      r.activeNodeKey != null
        ? String(r.activeNodeKey)
        : r.active_node_key != null
          ? String(r.active_node_key)
          : null,
    activeNodeType:
      r.activeNodeType != null
        ? String(r.activeNodeType)
        : r.active_node_type != null
          ? String(r.active_node_type)
          : null,
  };
}

export async function portalSessionGenerateGuidedWorkflow(
  sessionToken: string,
  input: {
    namespace: string;
    entityCode: string;
    recordId?: string | null;
    maxDepth?: number;
    includeActions?: boolean;
  },
): Promise<GeneratedGuidedWorkflowRecord> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT portal.sp_session_generate_guided_workflow($1, $2, $3, $4, $5::int) AS payload`,
        [
          sessionToken,
          input.namespace,
          input.entityCode,
          input.recordId ?? null,
          input.maxDepth ?? 3,
        ],
      );
      const payload = parseRecordObject(result.rows[0]?.payload);
      if (payload.workflow_def_id == null) {
        throw new PortalMetaNotFoundError("guided workflow generation returned no result");
      }
      return {
        guidedWorkflowId: Number(payload.workflow_version_id ?? 0),
        workflowDefId: Number(payload.workflow_def_id),
        workflowVersionId: Number(payload.workflow_version_id),
        workflowName: String(payload.workflow_name ?? ""),
        version: String(payload.version ?? "1.0"),
        specHash: String(payload.spec_hash ?? ""),
        plan: mapGuidedWorkflowPlan(payload.plan),
        reused: Boolean(payload.reused),
      };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionStartGuidedWorkflow(
  sessionToken: string,
  input: {
    namespace: string;
    entityCode: string;
    recordId?: string | null;
    maxDepth?: number;
    initialContext?: Record<string, unknown>;
  },
): Promise<StartedGuidedWorkflowRecord> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT portal.sp_session_start_guided_workflow($1, $2, $3, $4, $5::jsonb, $6::int) AS payload`,
        [
          sessionToken,
          input.namespace,
          input.entityCode,
          input.recordId ?? null,
          JSON.stringify(input.initialContext ?? {}),
          input.maxDepth ?? 3,
        ],
      );
      const payload = parseRecordObject(result.rows[0]?.payload);
      if (payload.workflow_instance_id == null) {
        throw new PortalMetaNotFoundError("failed to start guided workflow");
      }
      const snapshot = mapWorkflowRealtimeSnapshot(payload.snapshot);
      return {
        workflowInstanceId: Number(payload.workflow_instance_id),
        workflowVersionId: Number(payload.workflow_version_id),
        workflowDefId: Number(payload.workflow_def_id),
        workflowName: String(payload.workflow_name ?? snapshot.workflowDefName),
        version: snapshot.version,
        status: snapshot.status,
        startedAtUtc: snapshot.startedAtUtc ?? new Date().toISOString(),
        plan: mapGuidedWorkflowPlan(payload.plan),
      };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionGetGuidedWorkflowInstance(
  sessionToken: string,
  workflowInstanceId: number,
): Promise<GuidedWorkflowInstanceRecord> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT portal.sp_session_get_guided_workflow_instance($1, $2::bigint) AS payload`,
        [sessionToken, workflowInstanceId],
      );
      const payload = parseRecordObject(result.rows[0]?.payload);
      if (payload.workflow_instance_id == null) {
        throw new PortalMetaNotFoundError("workflow instance not found");
      }
      const plan = mapGuidedWorkflowPlan(payload.plan);
      const snapshot = mapWorkflowRealtimeSnapshot(payload.snapshot);
      return {
        workflowInstanceId: Number(payload.workflow_instance_id),
        workflowVersionId: snapshot.workflowVersionId,
        workflowDefId: snapshot.workflowDefId,
        workflowName: snapshot.workflowDefName || plan.workflowName,
        version: snapshot.version,
        status: snapshot.status,
        entityNamespace: snapshot.entityNamespace ?? plan.entityNamespace,
        entityCode: snapshot.entityCode ?? plan.entityCode,
        recordId: snapshot.recordId ?? plan.recordId,
        startedAtUtc: snapshot.startedAtUtc ?? new Date().toISOString(),
        completedAtUtc: snapshot.completedAtUtc,
        plan,
        snapshot,
      };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionAdvanceGuidedWorkflowStep(
  sessionToken: string,
  input: {
    workflowInstanceId: number;
    stepKey: string;
    nodeKey?: string | null;
    payload: Record<string, unknown>;
    branchVar?: string | null;
    branchValue?: string | number | boolean | null;
    signalEventType?: string | null;
    completeWorkflow?: boolean;
  },
): Promise<GuidedWorkflowStepAdvanceResult> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT portal.sp_session_advance_guided_workflow_step(
           $1, $2::bigint, $3, $4, $5::jsonb, $6, $7::jsonb, $8
         ) AS payload`,
        [
          sessionToken,
          input.workflowInstanceId,
          input.stepKey,
          input.nodeKey ?? null,
          JSON.stringify(input.payload),
          input.branchVar ?? null,
          input.branchValue !== undefined && input.branchValue !== null
            ? JSON.stringify(input.branchValue)
            : null,
          input.signalEventType ?? null,
        ],
      );
      const payload = parseRecordObject(result.rows[0]?.payload);
      if (payload.workflow_instance_id == null) {
        throw new PortalMetaNotFoundError("workflow instance not found");
      }
      const snapshot = mapWorkflowRealtimeSnapshot(payload.snapshot);
      const matchingNode = snapshot.nodes.find((n) => n.nodeKey === input.stepKey);
      return {
        workflowInstanceId: Number(payload.workflow_instance_id),
        status: snapshot.status,
        nodeExecutionId: matchingNode?.nodeExecutionId ?? null,
        stepKey: input.stepKey,
        stepStatus: matchingNode?.status ?? "SUCCEEDED",
        snapshot,
      };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionGetWorkflowRealtimeSnapshot(
  sessionToken: string,
  workflowInstanceId: number,
): Promise<WorkflowRealtimeSnapshot> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT portal.sp_session_get_workflow_realtime_snapshot($1, $2::bigint) AS snapshot`,
        [sessionToken, workflowInstanceId],
      );
      return mapWorkflowRealtimeSnapshot(result.rows[0]?.snapshot);
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionListEntityWorkflowRuns(
  sessionToken: string,
  namespace: string,
  entityCode: string,
  limit = 25,
): Promise<EntityWorkflowRunSummary[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT workflow_instance_id, workflow_def_name, version, status,
                record_id, started_at_utc, completed_at_utc, total_nodes,
                completed_nodes, active_node_key, active_node_type
         FROM portal.sp_session_list_entity_workflow_runs($1, $2, $3, $4::int)`,
        [sessionToken, namespace, entityCode, limit],
      );
      return result.rows.map((row) => mapEntityWorkflowRunSummary(row));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionListEntityDashboardTemplates(
  sessionToken: string,
  namespace?: string | null,
  entityCode?: string | null,
): Promise<EntityDashboardTemplateConfig[]> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT obj_id, template_key, label, description, entity_namespace, entity_code,
                state_attribute_code, results_relation_code, refresh_mode,
                show_counts_by_state, show_recent_runs, show_live_monitor,
                show_results_panel, max_rows, visibility
         FROM portal.sp_session_list_entity_dashboard_templates($1, $2, $3)`,
        [sessionToken, namespace ?? null, entityCode ?? null],
      );
      return result.rows.map((row) => mapEntityDashboardTemplate(row));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionSaveEntityDashboardTemplate(
  sessionToken: string,
  input: EntityDashboardTemplateConfig,
): Promise<{ objId: number; templateKey: string }> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT portal.sp_session_save_entity_dashboard_template(
           $1, $2::int, $3, $4, $5, $6, $7, $8, $9, $10,
           $11::boolean, $12::boolean, $13::boolean, $14::boolean, $15::int, $16
         ) AS obj_id`,
        [
          sessionToken,
          input.objId ?? null,
          input.templateKey,
          input.label,
          input.description ?? "",
          input.entityNamespace,
          input.entityCode,
          input.stateAttributeCode ?? null,
          input.resultsRelationCode ?? null,
          input.refreshMode,
          input.showCountsByState,
          input.showRecentRuns,
          input.showLiveMonitor,
          input.showResultsPanel,
          input.maxRows,
          input.visibility,
        ],
      );
      const row = result.rows[0];
      return {
        objId: Number(row?.obj_id),
        templateKey: input.templateKey,
      };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionDeleteEntityDashboardTemplate(
  sessionToken: string,
  templateObjId: number,
): Promise<{ deleted: boolean }> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT portal.sp_session_delete_entity_dashboard_template($1, $2::int) AS status`,
        [sessionToken, templateObjId],
      );
      return { deleted: String(result.rows[0]?.status ?? "") === "deleted" };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionGetEntityDashboardData(
  sessionToken: string,
  namespace: string,
  entityCode: string,
  templateKey?: string | null,
): Promise<RawEntityDashboardTemplateDbData> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT portal.sp_session_get_entity_dashboard_data($1, $2, $3, NULL, NULL, 25) AS payload`,
        [sessionToken, namespace, entityCode],
      );
      const payload = parseRecordObject(result.rows[0]?.payload);
      const rawTemplates = Array.isArray(payload.templates) ? payload.templates : [];
      const mappedTemplates = rawTemplates.map((t) => mapEntityDashboardTemplate(t));
      const pickedTemplate =
        (templateKey
          ? mappedTemplates.find((t) => t.templateKey === templateKey)
          : undefined) ??
        mappedTemplates[0] ??
        mapEntityDashboardTemplate(payload.activeTemplate);
      const rawRecent = Array.isArray(payload.recentRuns) ? payload.recentRuns : [];
      const rawLive = Array.isArray(payload.liveRuns) ? payload.liveRuns : [];
      return {
        entityId: Number(payload.entityId ?? 0),
        namespace: String(payload.namespace ?? namespace),
        entityCode: String(payload.entityCode ?? entityCode),
        displayName: String(payload.displayName ?? entityCode),
        restrictedCount: Number(payload.restrictedCount ?? 0),
        activeTemplate: pickedTemplate,
        templates: mappedTemplates,
        recentRuns: rawRecent.map((r) => mapEntityWorkflowRunSummary(r)),
        liveRuns: rawLive.map((r) => mapEntityWorkflowRunSummary(r)),
        generatedAtUtc: String(payload.generatedAtUtc ?? new Date().toISOString()),
      };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export type PortalListenSubscription = {
  onNotification: (handler: (payload: string) => void) => void;
  close: () => Promise<void>;
};

/**
 * Acquires a dedicated PostgreSQL connection from the portal pool and subscribes to
 * `LISTEN wf_realtime_events`. Returns null when the pool is unavailable so callers
 * cleanly fall back to lightweight polling.
 */
export async function openPortalWorkflowListenSubscription(): Promise<PortalListenSubscription | null> {
  if (!isPortalBridgeConfigured()) return null;
  let client: PoolClient | null = null;
  try {
    client = await connectPortalClient();
    await client.query("LISTEN wf_realtime_events");
    let closed = false;
    const listeners: Array<(payload: string) => void> = [];
    const onNotification = (msg: { channel?: string; payload?: string }) => {
      if (msg.channel !== "wf_realtime_events" || !msg.payload) return;
      for (const fn of listeners) {
        try {
          fn(msg.payload);
        } catch {
          // Listener errors are isolated from PG client health.
        }
      }
    };
    client.on("notification", onNotification);
    client.on("error", () => {
      closed = true;
    });
    return {
      onNotification(handler: (payload: string) => void) {
        listeners.push(handler);
      },
      async close() {
        if (closed || !client) return;
        closed = true;
        client.removeListener("notification", onNotification);
        try {
          await client.query("UNLISTEN wf_realtime_events");
        } catch {
          // Ignore errors when closing an interrupted socket.
        }
        try {
          client.release();
        } catch {
          // Ignore double-release.
        }
      },
    };
  } catch {
    if (client) {
      try {
        client.release();
      } catch {
        // Ignore cleanup failure.
      }
    }
    return null;
  }
}

export async function portalSessionMetaObjDelete(
  sessionToken: string,
  objId: number,
  reason: string | null = null,
): Promise<{ objId: number; appliedPolicy: MetaDeletePolicy; status: MetaObjectStatus }> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT obj_id, applied_policy, status
         FROM portal.sp_session_meta_obj_delete($1, $2, $3)`,
        [sessionToken, objId, reason],
      );
      const row = result.rows[0];
      if (!row) {
        throw new PortalMetaNotFoundError("meta object not found");
      }
      return {
        objId: Number(row.obj_id),
        appliedPolicy: parseMetaDeletePolicy(row.applied_policy),
        status: parseMetaObjectStatus(row.status),
      };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionMetaObjRestore(
  sessionToken: string,
  objId: number,
  reason: string | null = null,
): Promise<{ objId: number; status: MetaObjectStatus }> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT obj_id, status
         FROM portal.sp_session_meta_obj_restore($1, $2, $3)`,
        [sessionToken, objId, reason],
      );
      const row = result.rows[0];
      if (!row) {
        throw new PortalMetaNotFoundError("meta object not found");
      }
      return {
        objId: Number(row.obj_id),
        status: parseMetaObjectStatus(row.status),
      };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionMetaClassSetDeletePolicy(
  sessionToken: string,
  className: string,
  policy: MetaDeletePolicy,
): Promise<{
  classId: number;
  className: string;
  ownDeletePolicy: MetaDeletePolicy | null;
  effectiveDeletePolicy: MetaDeletePolicy;
}> {
  const validPolicy = parseMetaDeletePolicy(policy);
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT class_id, class_name, own_delete_policy, effective_delete_policy
         FROM portal.sp_session_meta_class_set_delete_policy($1, $2, $3::portal.meta_delete_policy)`,
        [sessionToken, className, validPolicy],
      );
      const row = result.rows[0];
      if (!row) {
        throw new PortalMetaNotFoundError("meta class not found");
      }
      return {
        classId: Number(row.class_id),
        className: String(row.class_name),
        ownDeletePolicy:
          row.own_delete_policy == null ? null : parseMetaDeletePolicy(row.own_delete_policy),
        effectiveDeletePolicy: parseMetaDeletePolicy(row.effective_delete_policy),
      };
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionMetaLinkList(
  sessionToken: string,
  objId: number,
): Promise<
  Array<{
    linkId: number;
    metaLinkId: number;
    linkName: string;
    objId1: number;
    objId2: number;
    targetClassName: string;
    targetStatus: MetaObjectStatus;
  }>
> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT link_id, meta_link_id, link_name, obj_id1, obj_id2, target_class_name, target_status
         FROM portal.sp_session_meta_link_list($1, $2)`,
        [sessionToken, objId],
      );
      return result.rows.map((row) => ({
        linkId: Number(row.link_id),
        metaLinkId: Number(row.meta_link_id),
        linkName: String(row.link_name),
        objId1: Number(row.obj_id1),
        objId2: Number(row.obj_id2),
        targetClassName: String(row.target_class_name),
        targetStatus: parseMetaObjectStatus(row.target_status),
      }));
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionMetaLinkCreate(
  sessionToken: string,
  objId1: number,
  metaLinkId: number,
  objId2: number,
): Promise<number> {
  return withClient(async (client) => {
    try {
      const result = await client.query(
        `SELECT portal.sp_session_meta_link_create($1, $2, $3, $4) AS link_id`,
        [sessionToken, objId1, metaLinkId, objId2],
      );
      return Number(result.rows[0]?.link_id);
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionMetaLinkDelete(
  sessionToken: string,
  linkId: number,
): Promise<void> {
  return withClient(async (client) => {
    try {
      await client.query(`SELECT portal.sp_session_meta_link_delete($1, $2)`, [sessionToken, linkId]);
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}

export async function portalSessionSetRoleNavAccess(
  sessionToken: string,
  roleId: number,
  nodeId: number,
  accessLevel: NavAccessLevel,
  effect: AccessEffect = AccessEffect.Allow,
  inheritable = true,
): Promise<void> {
  const validAccess = parseNavAccessLevel(accessLevel);
  const validEffect = parseAccessEffect(effect);
  return withClient(async (client) => {
    try {
      await client.query(
        `SELECT portal.sp_session_set_role_nav_access(
           $1, $2, $3, $4::portal.nav_access_level, $5::portal.access_effect, $6
         )`,
        [sessionToken, roleId, nodeId, validAccess, validEffect, inheritable],
      );
    } catch (err) {
      mapPgPortalError(err);
    }
  });
}
