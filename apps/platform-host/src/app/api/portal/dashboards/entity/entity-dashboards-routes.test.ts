import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockBridge = vi.hoisted(() => ({
  isPortalBridgeConfigured: vi.fn(() => true),
  portalSessionResolve: vi.fn(),
  portalOperatorNavTree: vi.fn(),
  portalSessionGetEntityDashboardData: vi.fn(),
  portalSessionSaveEntityDashboardTemplate: vi.fn(),
  portalSessionDeleteEntityDashboardTemplate: vi.fn(),
}));

const mockSemanticUi = vi.hoisted(() => ({
  assertGlobalAdminAuthorized: vi.fn(),
  loadSemanticEntityList: vi.fn(),
}));

const mockExograph = vi.hoisted(() => ({
  semanticListEntities: vi.fn(),
  semanticListAttributes: vi.fn(),
  semanticListCatalog: vi.fn(),
  semanticTraverseRelation: vi.fn(),
}));

const mockSession = vi.hoisted(() => ({
  readSessionTokenOrThrow: vi.fn(async () => "sess_tok_dash_123"),
  withSessionCookie: vi.fn((response: Response) => response),
}));

vi.mock("@/server/portal/bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/portal/bridge")>();
  return {
    ...actual,
    isPortalBridgeConfigured: mockBridge.isPortalBridgeConfigured,
    portalSessionResolve: mockBridge.portalSessionResolve,
    portalOperatorNavTree: mockBridge.portalOperatorNavTree,
    portalSessionGetEntityDashboardData: mockBridge.portalSessionGetEntityDashboardData,
    portalSessionSaveEntityDashboardTemplate: mockBridge.portalSessionSaveEntityDashboardTemplate,
    portalSessionDeleteEntityDashboardTemplate: mockBridge.portalSessionDeleteEntityDashboardTemplate,
  };
});

vi.mock("@/server/portal/semantic-ui", () => ({
  assertGlobalAdminAuthorized: mockSemanticUi.assertGlobalAdminAuthorized,
  loadSemanticEntityList: mockSemanticUi.loadSemanticEntityList,
}));

vi.mock("@/server/portal/exograph", () => ({
  semanticListEntities: mockExograph.semanticListEntities,
  semanticListAttributes: mockExograph.semanticListAttributes,
  semanticListCatalog: mockExograph.semanticListCatalog,
  semanticTraverseRelation: mockExograph.semanticTraverseRelation,
}));

vi.mock("@/server/session/meta-route", () => ({
  readSessionTokenOrThrow: mockSession.readSessionTokenOrThrow,
  withSessionCookie: mockSession.withSessionCookie,
}));

import { PortalSessionDeniedError } from "@/server/portal/bridge";
import { GET as dashboardGet, POST as templatePost } from "./route";
import { DELETE as templateDelete } from "./[templateId]/route";

const OPERATOR_SESSION = {
  sessionId: 2,
  userId: 50,
  email: "op@example.test",
  fullName: "Operator",
  activeScopeId: 3,
  activeRoleId: 4,
  activeRoleName: "operator",
  expiresAtUtc: new Date("2026-12-31T00:00:00.000Z"),
  revoked: false,
};

const GOD_SESSION = {
  ...OPERATOR_SESSION,
  userId: 1,
  activeRoleId: 1,
  activeRoleName: "god_architect",
};

describe("Entity-bound platform/Dashboard API routes (/api/portal/dashboards/entity)", () => {
  afterEach(() => {
    vi.clearAllMocks();
    mockBridge.isPortalBridgeConfigured.mockReturnValue(true);
    mockSession.readSessionTokenOrThrow.mockResolvedValue("sess_tok_dash_123");
    mockBridge.portalSessionResolve.mockResolvedValue(OPERATOR_SESSION);
    mockSemanticUi.assertGlobalAdminAuthorized.mockResolvedValue(undefined);
  });

  it("GET /api/portal/dashboards/entity returns 401 when unauthenticated", async () => {
    mockSession.readSessionTokenOrThrow.mockRejectedValueOnce(new PortalSessionDeniedError());
    const res = await dashboardGet(
      new Request("http://localhost:3400/api/portal/dashboards/entity?namespace=acme_ops&entity=work_order"),
    );
    expect(res.status).toBe(401);
  });

  it("GET /api/portal/dashboards/entity returns counts by state, runs, and redacted results panel", async () => {
    mockBridge.portalSessionGetEntityDashboardData.mockResolvedValue({
      entityId: 10,
      namespace: "acme_ops",
      entityCode: "work_order",
      displayName: "Work Order",
      restrictedCount: 1,
      activeTemplate: {
        objId: 1,
        templateKey: "default_entity_operations",
        label: "Default Entity Operations Dashboard",
        description: "Generic",
        entityNamespace: "*",
        entityCode: "*",
        stateAttributeCode: "status",
        resultsRelationCode: "items",
        refreshMode: "sse",
        showCountsByState: true,
        showRecentRuns: true,
        showLiveMonitor: true,
        showResultsPanel: true,
        maxRows: 25,
        visibility: "organization",
      },
      templates: [],
      recentRuns: [
        {
          workflowInstanceId: 77,
          workflowDefName: "guided.acme_ops.work_order",
          version: "1.0",
          status: "RUNNING",
          recordId: "1",
          startedAtUtc: "2026-12-13T18:00:00.000Z",
          completedAtUtc: null,
          totalNodes: 3,
          completedNodes: 1,
          activeNodeKey: "wait_0",
          activeNodeType: "WAIT_EVENT",
        },
      ],
      liveRuns: [
        {
          workflowInstanceId: 77,
          workflowDefName: "guided.acme_ops.work_order",
          version: "1.0",
          status: "RUNNING",
          recordId: "1",
          startedAtUtc: "2026-12-13T18:00:00.000Z",
          completedAtUtc: null,
          totalNodes: 3,
          completedNodes: 1,
          activeNodeKey: "wait_0",
          activeNodeType: "WAIT_EVENT",
        },
      ],
      generatedAtUtc: "2026-12-13T18:01:00.000Z",
    });

    mockSemanticUi.loadSemanticEntityList.mockResolvedValue({
      entity: {
        id: 10,
        namespace: "acme_ops",
        code: "work_order",
        displayName: "Work Order",
        schemaVersion: "1.0",
        metaClassName: "acme_ops/WorkOrder",
      },
      attributes: [
        {
          id: 1,
          entityId: 10,
          code: "status",
          columnName: "status",
          jsonType: "string",
          role: "filter",
          filterableOps: ["eq"],
          sensitivity: "none",
        },
      ],
      restrictedCount: 1,
      relations: [
        {
          id: 50,
          namespace: "acme_ops",
          sourceEntityId: 10,
          sourceNamespace: "acme_ops",
          sourceEntityCode: "work_order",
          targetEntityId: 11,
          targetNamespace: "acme_ops",
          targetEntityCode: "work_item",
          code: "items",
          displayName: "Work Items",
          description: "Child items",
          inverseCode: "parent_order",
          cardinality: "one_to_many",
          minCard: 0,
          maxCard: null,
          isHierarchical: false,
          sourceAttributeCode: "id",
          targetAttributeCode: "order_id",
          navigationRole: "child",
          allowedTransitions: [],
          metaLinkId: null,
        },
      ],
      methods: [],
      rows: [
        { id: 1, status: "OPEN" },
        { id: 2, status: "OPEN" },
        { id: 3, status: "DONE" },
      ],
      totalCount: 3,
      page: 1,
      pageSize: 100,
      source: "postgres",
    });

    mockExograph.semanticListEntities.mockResolvedValue({
      entities: [{ id: 11, namespace: "acme_ops", code: "work_item" }],
      source: "postgres",
    });
    mockExograph.semanticListCatalog.mockResolvedValue({
      entries: [
        {
          requestCode: "acme_ops.list_work_items",
          version: "1",
          namespace: "acme_ops",
          entityCode: "work_item",
          displayName: "Work Items",
          description: "",
          maxRows: 500,
          requiredPermission: null,
          paramsSchema: null,
        },
      ],
      source: "postgres",
    });
    mockExograph.semanticListAttributes.mockResolvedValue({
      attributes: [
        {
          id: 21,
          entityId: 11,
          code: "label",
          columnName: "label",
          jsonType: "string",
          role: "list",
          filterableOps: ["eq"],
          sensitivity: "none",
        },
        {
          id: 22,
          entityId: 11,
          code: "restricted_note",
          columnName: "restricted_note",
          jsonType: "string",
          role: "detail",
          filterableOps: [],
          sensitivity: "restricted",
        },
      ],
      source: "postgres",
    });
    mockExograph.semanticTraverseRelation.mockResolvedValue({
      rows: [{ id: 101, label: "Passed", restricted_note: "SECRET_G1_VALUE" }],
      source: "postgres",
    });

    const res = await dashboardGet(
      new Request("http://localhost:3400/api/portal/dashboards/entity?namespace=acme_ops&entity=work_order"),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      dashboard: {
        countsByState: Array<{ stateValue: string; count: number }>;
        resultsPanel: { rows: Array<Record<string, unknown>> } | null;
        canManageTemplates: boolean;
      };
    };
    expect(body.dashboard.countsByState).toEqual([
      { stateValue: "OPEN", count: 2 },
      { stateValue: "DONE", count: 1 },
    ]);
    expect(body.dashboard.resultsPanel?.rows).toEqual([{ id: 101, label: "Passed" }]);
    expect(mockExograph.semanticTraverseRelation).toHaveBeenCalledWith(
      "sess_tok_dash_123",
      expect.objectContaining({
        sourceEntity: "acme_ops.work_order",
        relationCode: "items",
        targetRequestCode: "acme_ops.list_work_items",
        sourceAttributeCode: "id",
        targetAttributeCode: "order_id",
      }),
    );
    expect(body.dashboard.canManageTemplates).toBe(false);
  });

  it("GET /api/portal/dashboards/entity aggregates and deduplicates related rows across multiple entity records", async () => {
    mockBridge.portalSessionGetEntityDashboardData.mockResolvedValue({
      entityId: 10,
      namespace: "acme_ops",
      entityCode: "work_order",
      displayName: "Work Order",
      recentRuns: [],
      liveRuns: [],
      templates: [],
      activeTemplate: {
        objId: null,
        templateKey: "default",
        label: "Work Order Dashboard",
        description: "",
        entityNamespace: "acme_ops",
        entityCode: "work_order",
        stateAttributeCode: "status",
        resultsRelationCode: "items",
        refreshMode: "sse",
        showCountsByState: true,
        showRecentRuns: true,
        showLiveMonitor: true,
        showResultsPanel: true,
        maxRows: 25,
        visibility: "organization",
      },
      restrictedCount: 0,
      generatedAtUtc: "2026-12-14T00:00:00Z",
    });

    mockSemanticUi.loadSemanticEntityList.mockResolvedValue({
      entity: {
        id: 10,
        namespace: "acme_ops",
        code: "work_order",
        displayName: "Work Order",
        schemaVersion: "1",
        metaClassName: "acme_ops/WorkOrder",
      },
      attributes: [
        {
          id: 1,
          entityId: 10,
          code: "order_id",
          columnName: "order_id",
          jsonType: "integer",
          role: "key",
          filterableOps: ["eq"],
          sensitivity: "none",
        },
      ],
      restrictedCount: 0,
      relations: [
        {
          id: 20,
          namespace: "acme_ops",
          sourceEntityId: 10,
          sourceNamespace: "acme_ops",
          sourceEntityCode: "work_order",
          targetEntityId: 11,
          targetNamespace: "acme_ops",
          targetEntityCode: "work_item",
          code: "items",
          displayName: "Work Items",
          description: "",
          inverseCode: null,
          cardinality: "one_to_many",
          minCard: 0,
          maxCard: null,
          isHierarchical: false,
          sourceAttributeCode: "order_id",
          targetAttributeCode: "order_id",
          navigationRole: "child",
          allowedTransitions: [],
          metaLinkId: null,
        },
      ],
      methods: [],
      rows: [{ order_id: 1 }, { order_id: 2 }],
      totalCount: 2,
      page: 1,
      pageSize: 100,
      source: "postgres",
    });

    mockExograph.semanticListEntities.mockResolvedValue({
      entities: [{ id: 11, namespace: "acme_ops", code: "work_item" }],
      source: "postgres",
    });
    mockExograph.semanticListCatalog.mockResolvedValue({
      entries: [
        {
          requestCode: "acme_ops.list_work_items",
          version: "1",
          namespace: "acme_ops",
          entityCode: "work_item",
          displayName: "Work Items",
          description: "",
          maxRows: 500,
          requiredPermission: null,
          paramsSchema: null,
        },
      ],
      source: "postgres",
    });
    mockExograph.semanticListAttributes.mockResolvedValue({
      attributes: [
        {
          id: 21,
          entityId: 11,
          code: "item_id",
          columnName: "item_id",
          jsonType: "integer",
          role: "key",
          filterableOps: ["eq"],
          sensitivity: "none",
        },
      ],
      source: "postgres",
    });
    mockExograph.semanticTraverseRelation
      .mockResolvedValueOnce({
        rows: [
          { item_id: 101, order_id: 1 },
          { item_id: 102, order_id: 1 },
        ],
        source: "postgres",
      })
      .mockResolvedValueOnce({
        rows: [
          { item_id: 102, order_id: 2 },
          { item_id: 103, order_id: 2 },
        ],
        source: "postgres",
      });

    const res = await dashboardGet(
      new Request("http://localhost:3400/api/portal/dashboards/entity?namespace=acme_ops&entity=work_order"),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      dashboard: { resultsPanel: { rows: Array<{ item_id: number }> } };
    };
    expect(body.dashboard.resultsPanel.rows.map((r) => r.item_id)).toEqual([101, 102, 103]);
  });

  it("POST /api/portal/dashboards/entity enforces God Architect governance (403 for operator)", async () => {
    mockBridge.portalSessionResolve.mockResolvedValue(OPERATOR_SESSION);
    const req = new Request("http://localhost:3400/api/portal/dashboards/entity", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        templateKey: "ops_work_order",
        label: "Ops Dashboard",
        entityNamespace: "acme_ops",
        entityCode: "work_order",
        refreshMode: "sse",
      }),
    });
    const res = await templatePost(req);
    expect(res.status).toBe(403);
    expect(mockBridge.portalSessionSaveEntityDashboardTemplate).not.toHaveBeenCalled();
  });

  it("POST /api/portal/dashboards/entity blocks G1 restricted stateAttributeCode and saves valid God Architect template", async () => {
    mockBridge.portalSessionResolve.mockResolvedValue(GOD_SESSION);
    mockExograph.semanticListEntities.mockResolvedValue({
      entities: [{ id: 10, namespace: "acme_ops", code: "work_order" }],
      source: "postgres",
    });
    mockExograph.semanticListAttributes.mockResolvedValue({
      attributes: [
        {
          id: 1,
          entityId: 10,
          code: "status",
          columnName: "status",
          jsonType: "string",
          role: "filter",
          filterableOps: ["eq"],
          sensitivity: "none",
        },
        {
          id: 2,
          entityId: 10,
          code: "secret_pin",
          columnName: "secret_pin",
          jsonType: "string",
          role: "detail",
          filterableOps: [],
          sensitivity: "restricted",
        },
      ],
      source: "postgres",
    });

    const restrictedRes = await templatePost(
      new Request("http://localhost:3400/api/portal/dashboards/entity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          templateKey: "bad_template",
          label: "Bad",
          entityNamespace: "acme_ops",
          entityCode: "work_order",
          stateAttributeCode: "secret_pin",
          refreshMode: "sse",
        }),
      }),
    );
    expect(restrictedRes.status).toBe(403);

    mockBridge.portalSessionSaveEntityDashboardTemplate.mockResolvedValue({
      objId: 88,
      templateKey: "ops_work_order",
    });
    const okRes = await templatePost(
      new Request("http://localhost:3400/api/portal/dashboards/entity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          templateKey: "ops_work_order",
          label: "Work Order Operations",
          entityNamespace: "acme_ops",
          entityCode: "work_order",
          stateAttributeCode: "status",
          refreshMode: "sse",
          maxRows: 30,
          visibility: "organization",
        }),
      }),
    );
    expect(okRes.status).toBe(201);
  });

  it("DELETE /api/portal/dashboards/entity/[templateId] enforces God Architect governance", async () => {
    mockBridge.portalSessionResolve.mockResolvedValue(OPERATOR_SESSION);
    const forbidden = await templateDelete(
      new Request("http://localhost:3400/api/portal/dashboards/entity/88", { method: "DELETE" }),
      { params: Promise.resolve({ templateId: "88" }) },
    );
    expect(forbidden.status).toBe(403);

    mockBridge.portalSessionResolve.mockResolvedValue(GOD_SESSION);
    mockBridge.portalSessionDeleteEntityDashboardTemplate.mockResolvedValue({ deleted: true });
    const ok = await templateDelete(
      new Request("http://localhost:3400/api/portal/dashboards/entity/88", { method: "DELETE" }),
      { params: Promise.resolve({ templateId: "88" }) },
    );
    expect(ok.status).toBe(200);
  });
});
