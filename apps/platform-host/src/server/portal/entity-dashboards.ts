import "server-only";

import {
  filterVisibleAttributes,
  isPlatformSemanticNamespace,
  isRestrictedSensitivity,
  stripRestrictedFieldsFromRecord,
  type EntityDashboardData,
  type EntityDashboardRefreshMode,
  type EntityDashboardTemplateConfig,
  type EntityDashboardVisibility,
  type EntityStateCountBucket,
  type SemanticAttributeMeta,
  type SemanticRelationMeta,
} from "@goliath/platform-ui";
import {
  PortalForbiddenError,
  PortalMetaValidationError,
  PortalSessionDeniedError,
  portalSessionDeleteEntityDashboardTemplate,
  portalSessionGetEntityDashboardData,
  portalSessionResolve,
  portalSessionSaveEntityDashboardTemplate,
} from "./bridge";
import { semanticListAttributes, semanticListEntities, semanticTraverseRelation } from "./exograph";
import { assertGlobalAdminAuthorized, loadSemanticEntityList } from "./semantic-ui";

function pickStateAttribute(
  preferredCode: string | null,
  attributes: readonly SemanticAttributeMeta[],
): SemanticAttributeMeta | null {
  const nonRestricted = attributes.filter((a) => !isRestrictedSensitivity(a.sensitivity));
  if (preferredCode) {
    const exact = nonRestricted.find((a) => a.code === preferredCode);
    if (exact) return exact;
  }
  const commonNames = ["status", "state", "stage", "lifecycle_state", "phase", "workflow_status"];
  for (const candidate of commonNames) {
    const match = nonRestricted.find((a) => a.code.toLowerCase() === candidate);
    if (match) return match;
  }
  const filterAttr = nonRestricted.find((a) => a.role === "filter" && a.jsonType === "string");
  return filterAttr ?? null;
}

function computeCountsByState(
  rows: readonly Record<string, unknown>[],
  stateAttr: SemanticAttributeMeta | null,
): EntityStateCountBucket[] {
  if (!stateAttr) return [];
  const counts = new Map<string, number>();
  for (const row of rows) {
    const raw = row[stateAttr.code] ?? row[stateAttr.columnName];
    const key =
      raw === null || raw === undefined || String(raw).trim() === ""
        ? "Unspecified"
        : String(raw);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .map(([stateValue, count]) => ({ stateValue, count }))
    .sort((a, b) => b.count - a.count || a.stateValue.localeCompare(b.stateValue));
}

function pickResultsRelation(
  preferredCode: string | null,
  relations: readonly SemanticRelationMeta[],
  namespace: string,
  entityCode: string,
): SemanticRelationMeta | null {
  const outgoing = relations.filter(
    (r) => r.sourceNamespace === namespace && r.sourceEntityCode === entityCode,
  );
  if (preferredCode) {
    const exact = relations.find((r) => r.code === preferredCode);
    if (exact) return exact;
  }
  const childRel = outgoing.find(
    (r) => r.navigationRole === "child" || r.cardinality === "one_to_many",
  );
  return childRel ?? outgoing[0] ?? relations[0] ?? null;
}

export async function loadEntityBoundDashboard(
  sessionToken: string,
  namespace: string,
  entityCode: string,
  templateKey?: string | null,
): Promise<{
  dashboard: EntityDashboardData;
  attributes: SemanticAttributeMeta[];
  relations: SemanticRelationMeta[];
}> {
  const session = await portalSessionResolve(sessionToken);
  if (!session || session.revoked) {
    throw new PortalSessionDeniedError("session denied");
  }
  if (isPlatformSemanticNamespace(namespace)) {
    await assertGlobalAdminAuthorized(sessionToken);
  }

  const [dbData, listData] = await Promise.all([
    portalSessionGetEntityDashboardData(sessionToken, namespace, entityCode, templateKey),
    loadSemanticEntityList(sessionToken, namespace, entityCode, { page: 1, pageSize: 100 }),
  ]);

  const safeAttributes = filterVisibleAttributes(listData.attributes);
  const stateAttr = pickStateAttribute(dbData.activeTemplate.stateAttributeCode, safeAttributes);
  const countsByState = computeCountsByState(listData.rows, stateAttr);

  const selectedRelation = pickResultsRelation(
    dbData.activeTemplate.resultsRelationCode,
    listData.relations,
    namespace,
    entityCode,
  );

  let resultsPanel: EntityDashboardData["resultsPanel"] = {
    relationCode: selectedRelation?.code ?? null,
    relationDisplayName: selectedRelation?.displayName ?? null,
    targetNamespace: selectedRelation?.targetNamespace ?? null,
    targetEntityCode: selectedRelation?.targetEntityCode ?? null,
    attributes: [],
    rows: [],
  };
  if (selectedRelation && dbData.activeTemplate.showResultsPanel) {
    try {
      const { entities } = await semanticListEntities(sessionToken);
      const targetEntity = entities.find(
        (e) =>
          e.namespace === selectedRelation.targetNamespace &&
          e.code === selectedRelation.targetEntityCode,
      );
      const targetAttrs = targetEntity
        ? (await semanticListAttributes(sessionToken, targetEntity.id)).attributes
        : [];
      const visibleTargetAttrs = filterVisibleAttributes(targetAttrs);
      const firstRow = listData.rows[0];
      let relRows: Record<string, unknown>[] = [];
      if (firstRow) {
        const traversed = await semanticTraverseRelation(sessionToken, {
          sourceEntity: `${namespace}.${entityCode}`,
          relationCode: selectedRelation.code,
          sourceRecord: firstRow,
          sourceAttributeCode: selectedRelation.sourceAttributeCode,
          targetAttributeCode: selectedRelation.targetAttributeCode,
          limit: dbData.activeTemplate.maxRows,
        }).catch(() => ({ rows: [] as Record<string, unknown>[] }));
        relRows = traversed.rows.map((r) => stripRestrictedFieldsFromRecord(r, targetAttrs));
      } else {
        const fallbackList = await loadSemanticEntityList(
          sessionToken,
          selectedRelation.targetNamespace,
          selectedRelation.targetEntityCode,
          { page: 1, pageSize: dbData.activeTemplate.maxRows },
        ).catch(() => null);
        if (fallbackList) {
          relRows = fallbackList.rows.slice(0, dbData.activeTemplate.maxRows);
        }
      }
      resultsPanel = {
        relationCode: selectedRelation.code,
        relationDisplayName: selectedRelation.displayName,
        targetNamespace: selectedRelation.targetNamespace,
        targetEntityCode: selectedRelation.targetEntityCode,
        attributes: visibleTargetAttrs,
        rows: relRows.slice(0, dbData.activeTemplate.maxRows),
      };
    } catch {
      resultsPanel = {
        relationCode: selectedRelation.code,
        relationDisplayName: selectedRelation.displayName,
        targetNamespace: selectedRelation.targetNamespace,
        targetEntityCode: selectedRelation.targetEntityCode,
        attributes: [],
        rows: [],
      };
    }
  }

  const canManageTemplates =
    session.userId === 1 || session.activeRoleName === "god_architect";

  return {
    attributes: safeAttributes,
    relations: listData.relations,
    dashboard: {
      entityId: dbData.entityId || listData.entity.id,
      namespace: listData.entity.namespace,
      entityCode: listData.entity.code,
      displayName: listData.entity.displayName,
      stateAttributeCode: stateAttr?.code ?? null,
      resultsRelationCode: selectedRelation?.code ?? null,
      countsByState,
      totalRecords: listData.totalCount,
      recentRuns: dbData.recentRuns.slice(0, dbData.activeTemplate.maxRows),
      liveRuns: dbData.liveRuns,
      resultsPanel,
      templates: dbData.templates,
      activeTemplate: dbData.activeTemplate,
      restrictedCount: Math.max(dbData.restrictedCount, listData.restrictedCount),
      canManageTemplates,
      generatedAtUtc: dbData.generatedAtUtc,
    },
  };
}

const VALID_REFRESH_MODES = new Set<EntityDashboardRefreshMode>(["sse", "poll"]);
const VALID_VISIBILITIES = new Set<EntityDashboardVisibility>(["scope", "organization", "private"]);

export async function saveEntityDashboardTemplateGuarded(
  sessionToken: string,
  input: Partial<EntityDashboardTemplateConfig>,
): Promise<{ objId: number; templateKey: string }> {
  const session = await portalSessionResolve(sessionToken);
  if (!session || session.revoked) {
    throw new PortalSessionDeniedError("session denied");
  }
  if (session.userId !== 1 && session.activeRoleName !== "god_architect") {
    throw new PortalForbiddenError(
      "platform/EntityDashboardTemplate mutations require God Architect authorization",
    );
  }

  const templateKey = String(input.templateKey ?? "").trim();
  const label = String(input.label ?? "").trim();
  const entityNamespace = String(input.entityNamespace ?? "*").trim();
  const entityCode = String(input.entityCode ?? "*").trim();
  if (!templateKey || !/^[a-z0-9_.-]{2,120}$/i.test(templateKey)) {
    throw new PortalMetaValidationError(
      "templateKey must be 2-120 alphanumeric, underscore, dot, or hyphen characters",
    );
  }
  if (!label) {
    throw new PortalMetaValidationError("label is required");
  }
  const refreshMode = (input.refreshMode ?? "sse") as EntityDashboardRefreshMode;
  if (!VALID_REFRESH_MODES.has(refreshMode)) {
    throw new PortalMetaValidationError("refreshMode must be sse or poll");
  }
  const visibility = (input.visibility ?? "organization") as EntityDashboardVisibility;
  if (!VALID_VISIBILITIES.has(visibility)) {
    throw new PortalMetaValidationError("visibility must be scope, organization, or private");
  }
  const maxRows = Math.max(1, Math.min(200, Math.trunc(Number(input.maxRows ?? 25))));
  if (!Number.isFinite(maxRows)) {
    throw new PortalMetaValidationError("maxRows must be a valid integer between 1 and 200");
  }

  // Ensure stateAttributeCode is not a G1 restricted attribute if bound to a concrete entity
  if (
    input.stateAttributeCode &&
    entityNamespace !== "*" &&
    entityCode !== "*"
  ) {
    const { entities } = await semanticListEntities(sessionToken);
    const match = entities.find(
      (e) => e.namespace === entityNamespace && e.code === entityCode,
    );
    if (match) {
      const { attributes } = await semanticListAttributes(sessionToken, match.id);
      const chosen = attributes.find((a) => a.code === input.stateAttributeCode);
      if (chosen && isRestrictedSensitivity(chosen.sensitivity)) {
        throw new PortalForbiddenError(
          `restricted attribute '${chosen.code}' cannot be used in dashboard panels`,
        );
      }
    }
  }

  return portalSessionSaveEntityDashboardTemplate(sessionToken, {
    objId: input.objId ?? null,
    templateKey,
    label,
    description: String(input.description ?? ""),
    entityNamespace,
    entityCode,
    stateAttributeCode: input.stateAttributeCode?.trim() || null,
    resultsRelationCode: input.resultsRelationCode?.trim() || null,
    refreshMode,
    showCountsByState: input.showCountsByState !== false,
    showRecentRuns: input.showRecentRuns !== false,
    showLiveMonitor: input.showLiveMonitor !== false,
    showResultsPanel: input.showResultsPanel !== false,
    maxRows,
    visibility,
  });
}

export async function deleteEntityDashboardTemplateGuarded(
  sessionToken: string,
  templateObjId: number,
): Promise<{ deleted: boolean }> {
  const session = await portalSessionResolve(sessionToken);
  if (!session || session.revoked) {
    throw new PortalSessionDeniedError("session denied");
  }
  if (session.userId !== 1 && session.activeRoleName !== "god_architect") {
    throw new PortalForbiddenError(
      "platform/EntityDashboardTemplate deletion requires God Architect authorization",
    );
  }
  if (!Number.isInteger(templateObjId) || templateObjId <= 0) {
    throw new PortalMetaValidationError("templateId must be a positive integer");
  }
  return portalSessionDeleteEntityDashboardTemplate(sessionToken, templateObjId);
}
