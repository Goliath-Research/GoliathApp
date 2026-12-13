import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockBridge = vi.hoisted(() => ({
  isPortalBridgeConfigured: vi.fn(() => true),
  portalSessionResolve: vi.fn(),
  portalOperatorNavTree: vi.fn(),
  portalSessionSemanticNamespaces: vi.fn(),
  portalSessionSemanticEntities: vi.fn(),
  portalSessionSemanticAttributes: vi.fn(),
  portalSessionSemanticRelations: vi.fn(),
  portalSessionSemanticCatalog: vi.fn(),
  portalSessionSemanticNavBindings: vi.fn(),
  portalSessionSemanticActionBindings: vi.fn(),
  portalSessionRunSemanticRequest: vi.fn(),
  portalSessionInvokeSemanticMethod: vi.fn(),
  portalSessionMetaObjInsert: vi.fn(),
  portalSessionMetaObjUpdate: vi.fn(),
  portalSessionMetaObjList: vi.fn(),
  portalSessionMetaObjGet: vi.fn(),
}));

const mockSession = vi.hoisted(() => ({
  readSessionTokenOrThrow: vi.fn(async () => "sess_phase2_tok"),
  withSessionCookie: vi.fn((response: Response) => response),
}));

vi.mock("@/server/portal/bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/portal/bridge")>();
  return {
    ...actual,
    isPortalBridgeConfigured: mockBridge.isPortalBridgeConfigured,
    portalSessionResolve: mockBridge.portalSessionResolve,
    portalOperatorNavTree: mockBridge.portalOperatorNavTree,
    portalSessionSemanticNamespaces: mockBridge.portalSessionSemanticNamespaces,
    portalSessionSemanticEntities: mockBridge.portalSessionSemanticEntities,
    portalSessionSemanticAttributes: mockBridge.portalSessionSemanticAttributes,
    portalSessionSemanticRelations: mockBridge.portalSessionSemanticRelations,
    portalSessionSemanticCatalog: mockBridge.portalSessionSemanticCatalog,
    portalSessionSemanticNavBindings: mockBridge.portalSessionSemanticNavBindings,
    portalSessionSemanticActionBindings: mockBridge.portalSessionSemanticActionBindings,
    portalSessionRunSemanticRequest: mockBridge.portalSessionRunSemanticRequest,
    portalSessionInvokeSemanticMethod: mockBridge.portalSessionInvokeSemanticMethod,
    portalSessionMetaObjInsert: mockBridge.portalSessionMetaObjInsert,
    portalSessionMetaObjUpdate: mockBridge.portalSessionMetaObjUpdate,
    portalSessionMetaObjList: mockBridge.portalSessionMetaObjList,
    portalSessionMetaObjGet: mockBridge.portalSessionMetaObjGet,
  };
});

vi.mock("@/server/session/meta-route", () => ({
  readSessionTokenOrThrow: mockSession.readSessionTokenOrThrow,
  withSessionCookie: mockSession.withSessionCookie,
}));

import {
  PortalForbiddenError,
  PortalStepUpRequiredError,
} from "@/server/portal/bridge";
import { mergeSemanticNavNodes } from "@/lib/semantic-nav-merge";
import { GET as catalogGet } from "./catalog/route";
import {
  GET as entityListGet,
  POST as entityListPost,
} from "./entities/[namespace]/[entity]/route";
import { GET as entityDetailGet } from "./entities/[namespace]/[entity]/[id]/route";
import { POST as traversePost } from "./relations/traverse/route";
import { GET as methodsGet } from "./methods/route";
import { POST as methodsInvokePost } from "./methods/invoke/route";

const TEST_SECRET = "phase2-exograph-signing-secret";

function seedDefaultMocks() {
  mockBridge.isPortalBridgeConfigured.mockReturnValue(true);
  mockBridge.portalSessionResolve.mockResolvedValue({
    sessionId: 10,
    userId: 1,
    email: "architect@example.com",
    fullName: "God Architect",
    activeScopeId: 1,
    activeRoleId: 1,
    activeRoleName: "god_architect",
    expiresAtUtc: new Date("2027-01-01T00:00:00Z"),
    revoked: false,
  });
  mockBridge.portalOperatorNavTree.mockResolvedValue([]);
  mockBridge.portalSessionSemanticNamespaces.mockResolvedValue([
    { code: "core", displayName: "Platform Core", ownerApp: "goliath_app" },
    { code: "acme_demo", displayName: "Acme Demo", ownerApp: "acme_app" },
  ]);
  mockBridge.portalSessionSemanticEntities.mockResolvedValue([
    {
      id: 1,
      namespace: "core",
      code: "organization",
      displayName: "Organization",
      schemaVersion: "1",
      metaClassName: "platform/Organization",
    },
    {
      id: 2,
      namespace: "acme_demo",
      code: "widget",
      displayName: "Widget",
      schemaVersion: "1",
      metaClassName: "acme_demo/Widget",
    },
    {
      id: 3,
      namespace: "acme_demo",
      code: "batch",
      displayName: "Batch",
      schemaVersion: "1",
      metaClassName: "acme_demo/Batch",
    },
  ]);
  mockBridge.portalSessionSemanticCatalog.mockResolvedValue([
    {
      requestCode: "core.list_organizations",
      version: "1",
      namespace: "core",
      entityCode: "organization",
      displayName: "Organization",
      description: "",
      maxRows: 500,
      requiredPermission: "core.organization.read",
    },
    {
      requestCode: "acme_demo.widget.list",
      version: "1",
      namespace: "acme_demo",
      entityCode: "widget",
      displayName: "Widget",
      description: "",
      maxRows: 500,
      requiredPermission: "acme_demo.read",
    },
    {
      requestCode: "acme_demo.batch.list",
      version: "1",
      namespace: "acme_demo",
      entityCode: "batch",
      displayName: "Batch",
      description: "",
      maxRows: 500,
      requiredPermission: "acme_demo.read",
    },
  ]);
  mockBridge.portalSessionSemanticNavBindings.mockResolvedValue([
    {
      id: 50,
      entityId: 2,
      requestId: 100,
      navTreeId: 200,
      permissionCode: "acme_demo.read",
      namespace: "acme_demo",
      entityCode: "widget",
      entityDisplayName: "Widget",
      requestCode: "acme_demo.widget.list",
      caption: "Widgets",
      nodePath: "/app/acme_demo/widgets",
    },
  ]);
  mockBridge.portalSessionSemanticAttributes.mockImplementation(
    async (_tok: string, entityId: number | null) => {
      if (entityId === 2) {
        return [
          {
            id: 10,
            entityId: 2,
            code: "widget_id",
            columnName: "widget_id",
            jsonType: "integer",
            role: "key",
            filterableOps: ["eq"],
            sensitivity: "none",
          },
          {
            id: 11,
            entityId: 2,
            code: "label",
            columnName: "label",
            jsonType: "string",
            role: "list",
            filterableOps: ["eq", "starts_with"],
            sensitivity: "none",
          },
          {
            id: 12,
            entityId: 2,
            code: "restricted_secret",
            columnName: "restricted_secret",
            jsonType: "string",
            role: "detail",
            filterableOps: [],
            sensitivity: "restricted",
          },
        ];
      }
      return [
        {
          id: 20,
          entityId: 3,
          code: "batch_id",
          columnName: "batch_id",
          jsonType: "integer",
          role: "key",
          filterableOps: ["eq"],
          sensitivity: "none",
        },
        {
          id: 21,
          entityId: 3,
          code: "widget_id",
          columnName: "widget_id",
          jsonType: "integer",
          role: "filter",
          filterableOps: ["eq"],
          sensitivity: "none",
        },
      ];
    },
  );
  mockBridge.portalSessionSemanticRelations.mockResolvedValue([
    {
      id: 9,
      namespace: "acme_demo",
      sourceEntityId: 2,
      sourceNamespace: "acme_demo",
      sourceEntityCode: "widget",
      targetEntityId: 3,
      targetNamespace: "acme_demo",
      targetEntityCode: "batch",
      code: "batches",
      displayName: "Batches",
      description: "",
      inverseCode: "widget",
      cardinality: "one_to_many",
      minCard: 0,
      maxCard: null,
      isHierarchical: true,
      sourceAttributeCode: "widget_id",
      targetAttributeCode: "widget_id",
      navigationRole: "child",
      allowedTransitions: [],
      metaLinkId: null,
    },
  ]);
  mockBridge.portalSessionSemanticActionBindings.mockResolvedValue([
    {
      workflowActionId: 301,
      actionName: "acme_demo.widget.calibrate",
      methodId: 401,
      methodName: "calibrate",
      className: "acme_demo/Widget",
      entityId: 2,
      entityNamespace: "acme_demo",
      entityCode: "widget",
      description: "Calibrate a widget",
      implKind: "action",
      implRef: "acme_demo.widget.calibrate",
      stepUpRequired: false,
      parameters: [
        {
          name: "offset",
          label: "Offset",
          jsonType: "number",
          required: true,
          nullable: false,
        },
      ],
    },
  ]);
  mockBridge.portalSessionRunSemanticRequest.mockImplementation(
    async (_tok: string, reqCode: string) => {
      if (reqCode === "acme_demo.widget.list") {
        return [
          { widget_id: 1, label: "Alpha", restricted_secret: "TOP_SECRET" },
          { widget_id: 2, label: "Beta", restricted_secret: "TOP_SECRET_2" },
        ];
      }
      if (reqCode === "acme_demo.batch.list") {
        return [{ batch_id: 100, widget_id: 1, code: "B-100" }];
      }
      return [{ organization_id: 1, name: "Core Org", active: true }];
    },
  );
}

describe("Semantic UI Phase 2 API routes", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("gates Global Admin catalog (?scope=admin): allows God Architect / Role2Node admin, denies regular role", async () => {
    vi.stubEnv("GOLIATH_EXOGRAPH_URL", "");
    seedDefaultMocks();

    // Allowed: God Architect
    const okRes = await catalogGet(
      new Request("http://localhost:3400/api/portal/semantic/catalog?scope=admin"),
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as {
      entities: Array<{ namespace: string; code: string }>;
      source: string;
    };
    expect(okBody.source).toBe("postgres");
    expect(okBody.entities.map((e) => `${e.namespace}.${e.code}`)).toEqual(["core.organization"]);

    // Denied: non-admin user without /app/admin Role2Node grant
    mockBridge.portalSessionResolve.mockResolvedValue({
      sessionId: 11,
      userId: 99,
      email: "operator@example.com",
      fullName: "Operator",
      activeScopeId: 1,
      activeRoleId: 5,
      activeRoleName: "viewer",
      expiresAtUtc: new Date("2027-01-01T00:00:00Z"),
      revoked: false,
    });
    mockBridge.portalOperatorNavTree.mockResolvedValue([
      {
        nodeId: 1,
        parentId: null,
        caption: "Entities",
        seq: 10,
        presentationKind: "semantic_entity",
        nodePath: "/app/entities",
        navInfoName: null,
      },
    ]);

    const deniedRes = await catalogGet(
      new Request("http://localhost:3400/api/portal/semantic/catalog?scope=admin"),
    );
    expect(deniedRes.status).toBe(403);

    // Allowed: Role2Node grant to /app/admin/users
    mockBridge.portalOperatorNavTree.mockResolvedValue([
      {
        nodeId: 2,
        parentId: null,
        caption: "Users",
        seq: 10,
        presentationKind: "admin_users",
        nodePath: "/app/admin/users",
        navInfoName: null,
      },
    ]);
    const role2NodeRes = await catalogGet(
      new Request("http://localhost:3400/api/portal/semantic/catalog?scope=admin"),
    );
    expect(role2NodeRes.status).toBe(200);
  });

  it("discovers non-platform child-app entities and nav bindings dynamically (?scope=entities)", async () => {
    vi.stubEnv("GOLIATH_EXOGRAPH_URL", "");
    seedDefaultMocks();

    const res = await catalogGet(
      new Request("http://localhost:3400/api/portal/semantic/catalog?scope=entities"),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      namespaces: Array<{ code: string }>;
      entities: Array<{ namespace: string; code: string }>;
      navBindings: Array<{ caption: string; entityCode: string }>;
    };
    expect(body.namespaces.map((n) => n.code)).toEqual(["acme_demo"]);
    expect(body.entities.map((e) => `${e.namespace}.${e.code}`)).toEqual([
      "acme_demo.widget",
      "acme_demo.batch",
    ]);
    expect(body.navBindings).toHaveLength(1);
    expect(body.navBindings[0]?.caption).toBe("Widgets");
  });

  it("merges semantic_nav_binding rows dynamically into operator navigation without hardcoded routes", () => {
    const merged = mergeSemanticNavNodes(
      [
        {
          nodeId: 1,
          parentId: null,
          caption: "Administration",
          seq: 10,
          presentationKind: "route_index",
          nodePath: "/app/admin",
        },
      ],
      [
        {
          id: 50,
          entityId: 2,
          requestId: 100,
          navTreeId: 200,
          permissionCode: "acme_demo.read",
          namespace: "acme_demo",
          entityCode: "widget",
          entityDisplayName: "Widget",
          requestCode: "acme_demo.widget.list",
          caption: "Widgets",
          nodePath: "/app/acme_demo/widgets",
        },
      ],
    );
    expect(merged.some((n) => n.nodePath === "/app/entities")).toBe(true);
    expect(merged.some((n) => n.nodePath === "/app/entities/acme_demo/widget")).toBe(true);
  });

  it("redacts G1 restricted attributes on GET list and rejects plaintext restricted writes on POST", async () => {
    vi.stubEnv("GOLIATH_EXOGRAPH_URL", "");
    seedDefaultMocks();

    const listRes = await entityListGet(
      new Request(
        "http://localhost:3400/api/portal/semantic/entities/acme_demo/widget?search=Alpha",
      ),
      { params: Promise.resolve({ namespace: "acme_demo", entity: "widget" }) },
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      rows: Array<Record<string, unknown>>;
      attributes: Array<{ code: string }>;
      restrictedCount: number;
    };
    expect(listBody.restrictedCount).toBe(1);
    expect(listBody.attributes.map((a) => a.code)).not.toContain("restricted_secret");
    expect(listBody.rows).toEqual([{ widget_id: 1, label: "Alpha" }]);

    // Reject plaintext write to restricted attribute.
    const badWrite = await entityListPost(
      new Request("http://localhost:3400/api/portal/semantic/entities/acme_demo/widget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          document: { label: "Gamma", restricted_secret: "plaintext-attempt" },
        }),
      }),
      { params: Promise.resolve({ namespace: "acme_demo", entity: "widget" }) },
    );
    expect(badWrite.status).toBe(403);
    expect(mockBridge.portalSessionMetaObjInsert).not.toHaveBeenCalled();

    // Valid write succeeds via PG fallback.
    mockBridge.portalSessionMetaObjInsert.mockResolvedValue(77);
    const okWrite = await entityListPost(
      new Request("http://localhost:3400/api/portal/semantic/entities/acme_demo/widget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ document: { label: "Gamma" } }),
      }),
      { params: Promise.resolve({ namespace: "acme_demo", entity: "widget" }) },
    );
    expect(okWrite.status).toBe(201);
    const okWriteBody = (await okWrite.json()) as { objId: number; source: string };
    expect(okWriteBody.objId).toBe(77);
    expect(okWriteBody.source).toBe("postgres");
  });

  it("loads entity detail with relation traversal in PG fallback and traverses via Exograph when configured", async () => {
    vi.stubEnv("GOLIATH_EXOGRAPH_URL", "");
    seedDefaultMocks();

    const detailRes = await entityDetailGet(
      new Request("http://localhost:3400/api/portal/semantic/entities/acme_demo/widget/1"),
      { params: Promise.resolve({ namespace: "acme_demo", entity: "widget", id: "1" }) },
    );
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as {
      record: Record<string, unknown>;
      outgoingRelations: Array<{ relation: { code: string }; rows: Array<Record<string, unknown>> }>;
    };
    expect(detailBody.record).toEqual({ widget_id: 1, label: "Alpha" });
    expect(detailBody.outgoingRelations).toHaveLength(1);
    expect(detailBody.outgoingRelations[0]?.relation.code).toBe("batches");
    expect(detailBody.outgoingRelations[0]?.rows).toEqual([
      { batch_id: 100, widget_id: 1, code: "B-100" },
    ]);

    // Exograph traversal mode
    vi.stubEnv("GOLIATH_EXOGRAPH_URL", "https://exo.example.com/graphql");
    vi.stubEnv("GOLIATH_EXOGRAPH_JWT_SECRET", TEST_SECRET);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            data: { traverseSemanticRelation: [{ batch_id: 200, widget_id: 1 }] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    const exoTravRes = await traversePost(
      new Request("http://localhost:3400/api/portal/semantic/relations/traverse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceEntity: "acme_demo.widget",
          relationCode: "batches",
          sourceRecord: { widget_id: 1 },
        }),
      }),
    );
    expect(exoTravRes.status).toBe(200);
    const exoTravBody = (await exoTravRes.json()) as { rows: unknown[]; source: string };
    expect(exoTravBody).toEqual({
      rows: [{ batch_id: 200, widget_id: 1 }],
      source: "exograph",
    });
  });

  it("lists and invokes typed Meta.Methods with GS400–GS428 error mapping and G1 restricted guard", async () => {
    vi.stubEnv("GOLIATH_EXOGRAPH_URL", "");
    seedDefaultMocks();

    const listRes = await methodsGet(
      new Request("http://localhost:3400/api/portal/semantic/methods?entityId=2"),
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { methods: Array<{ actionName: string }> };
    expect(listBody.methods[0]?.actionName).toBe("acme_demo.widget.calibrate");

    // Success invocation
    mockBridge.portalSessionInvokeSemanticMethod.mockResolvedValue({
      invocationId: "inv_999",
      actionName: "acme_demo.widget.calibrate",
      className: "acme_demo/Widget",
      methodName: "calibrate",
      entityId: 2,
      recordId: "1",
      status: "accepted",
      invokedAtUtc: "2026-12-13T20:00:00.000Z",
      paramsAccepted: { offset: 0.25 },
    });

    const invokeRes = await methodsInvokePost(
      new Request("http://localhost:3400/api/portal/semantic/methods/invoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actionName: "acme_demo.widget.calibrate",
          entityId: 2,
          namespace: "acme_demo",
          recordId: "1",
          params: { offset: 0.25 },
        }),
      }),
    );
    expect(invokeRes.status).toBe(200);
    const invokeBody = (await invokeRes.json()) as { result: { invocationId: string } };
    expect(invokeBody.result.invocationId).toBe("inv_999");

    // G1 restricted param rejected with 403
    const restrictedRes = await methodsInvokePost(
      new Request("http://localhost:3400/api/portal/semantic/methods/invoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actionName: "acme_demo.widget.calibrate",
          entityId: 2,
          namespace: "acme_demo",
          params: { restricted_secret: "nope" },
        }),
      }),
    );
    expect(restrictedRes.status).toBe(403);

    // GS428 step-up required maps to HTTP 428
    mockBridge.portalSessionInvokeSemanticMethod.mockRejectedValueOnce(
      new PortalStepUpRequiredError("GS428: step-up required"),
    );
    const stepUpRes = await methodsInvokePost(
      new Request("http://localhost:3400/api/portal/semantic/methods/invoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actionName: "acme_demo.widget.calibrate",
          entityId: 2,
          namespace: "acme_demo",
          params: { offset: 1 },
        }),
      }),
    );
    expect(stepUpRes.status).toBe(428);

    // GS403 permission denied maps to HTTP 403
    mockBridge.portalSessionInvokeSemanticMethod.mockRejectedValueOnce(
      new PortalForbiddenError("GS403: permission denied"),
    );
    const forbiddenRes = await methodsInvokePost(
      new Request("http://localhost:3400/api/portal/semantic/methods/invoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actionName: "acme_demo.widget.calibrate",
          entityId: 2,
          namespace: "acme_demo",
          params: { offset: 1 },
        }),
      }),
    );
    expect(forbiddenRes.status).toBe(403);
  });
});
