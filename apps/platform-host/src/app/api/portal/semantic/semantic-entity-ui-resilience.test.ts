import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { React });

vi.mock("server-only", () => ({}));

const mockCookies = vi.hoisted(() => ({
  get: vi.fn(() => ({ value: "sess_resilience_tok" })),
}));

const mockNav = vi.hoisted(() => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
  useRouter: vi.fn(() => ({
    push: vi.fn(),
    refresh: vi.fn(),
  })),
}));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ get: mockCookies.get })),
}));

vi.mock("next/navigation", () => ({
  redirect: mockNav.redirect,
  useRouter: mockNav.useRouter,
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown }) =>
    createElement("a", { href, ...rest }, children as never),
}));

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
  readSessionTokenOrThrow: vi.fn(async () => "sess_resilience_tok"),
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

import { PortalMetaValidationError } from "@/server/portal/bridge";
import UserSemanticEntityPage from "@/app/(operator)/app/(workspace)/entities/[namespace]/[entity]/page";
import UserSemanticEntityDetailPage from "@/app/(operator)/app/(workspace)/entities/[namespace]/[entity]/[id]/page";
import UserSemanticEntityEditPage from "@/app/(operator)/app/(workspace)/entities/[namespace]/[entity]/[id]/edit/page";
import { SemanticEntityDetailWorkspace } from "@/components/SemanticEntityDetailWorkspace";
import { GET as entityListGet } from "./entities/[namespace]/[entity]/route";
import { PATCH as entityDetailPatch } from "./entities/[namespace]/[entity]/[id]/route";

function seedBaseMocks() {
  mockBridge.isPortalBridgeConfigured.mockReturnValue(true);
  mockBridge.portalSessionSemanticRelations.mockResolvedValue([]);
  mockBridge.portalSessionSemanticActionBindings.mockResolvedValue([]);
  mockBridge.portalSessionMetaObjList.mockResolvedValue([]);
  mockBridge.portalSessionMetaObjGet.mockResolvedValue(null);
  mockBridge.portalSessionMetaObjUpdate.mockResolvedValue(undefined);
}

describe("Semantic entity UI resilience and Meta-object-key edit gating", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("lists entities cleanly when primary request schema has additionalProperties:false and omits limit", async () => {
    seedBaseMocks();
    mockBridge.portalSessionSemanticEntities.mockResolvedValue([
      {
        id: 10,
        namespace: "acme",
        code: "customer",
        displayName: "Customer",
        schemaVersion: "1",
        metaClassName: "acme/Customer",
      },
    ]);
    mockBridge.portalSessionSemanticCatalog.mockResolvedValue([
      {
        requestCode: "acme.customer.list",
        version: "1",
        namespace: "acme",
        entityCode: "customer",
        displayName: "Customer",
        description: "",
        maxRows: 500,
        requiredPermission: "acme.customer.read",
        paramsSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      },
    ]);
    mockBridge.portalSessionSemanticAttributes.mockResolvedValue([
      {
        id: 1,
        entityId: 10,
        code: "customer_id",
        columnName: "customer_id",
        jsonType: "integer",
        role: "key",
        filterableOps: ["eq"],
        sensitivity: "none",
      },
      {
        id: 2,
        entityId: 10,
        code: "name",
        columnName: "name",
        jsonType: "string",
        role: "list",
        filterableOps: ["eq"],
        sensitivity: "none",
      },
    ]);
    mockBridge.portalSessionRunSemanticRequest.mockResolvedValue([
      { customer_id: 42, name: "Northwind" },
    ]);

    const res = await entityListGet(
      new Request("http://localhost:3400/api/portal/semantic/entities/acme/customer"),
      { params: Promise.resolve({ namespace: "acme", entity: "customer" }) },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rows: Array<{ customer_id: number; name: string }> };
    expect(body.rows).toEqual([{ customer_id: 42, name: "Northwind" }]);
    // Must not pass undeclared `limit` when additionalProperties=false omits it.
    expect(mockBridge.portalSessionRunSemanticRequest).toHaveBeenCalledWith(
      "sess_resilience_tok",
      "acme.customer.list",
      {},
      "1",
    );
  });

  it("skips primary list request gracefully when required params cannot be supplied", async () => {
    seedBaseMocks();
    mockBridge.portalSessionSemanticEntities.mockResolvedValue([
      {
        id: 20,
        namespace: "inv",
        code: "item",
        displayName: "Item",
        schemaVersion: "1",
        metaClassName: null,
      },
    ]);
    mockBridge.portalSessionSemanticCatalog.mockResolvedValue([
      {
        requestCode: "inv.item.list",
        version: "1",
        namespace: "inv",
        entityCode: "item",
        displayName: "Item",
        description: "",
        maxRows: 500,
        requiredPermission: "inv.item.read",
        paramsSchema: {
          type: "object",
          required: ["organization_id"],
          properties: { organization_id: { type: "integer" } },
          additionalProperties: false,
        },
      },
    ]);
    mockBridge.portalSessionSemanticAttributes.mockResolvedValue([]);

    const res = await entityListGet(
      new Request("http://localhost:3400/api/portal/semantic/entities/inv/item"),
      { params: Promise.resolve({ namespace: "inv", entity: "item" }) },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rows: unknown[]; listNotice: string | null };
    expect(body.rows).toEqual([]);
    expect(body.listNotice).toContain("organization_id");
    expect(mockBridge.portalSessionRunSemanticRequest).not.toHaveBeenCalled();
  });

  it("renders g-host-error panel instead of 500 on PortalMetaValidationError in both entity pages", async () => {
    seedBaseMocks();
    mockBridge.portalSessionSemanticEntities.mockResolvedValue([
      {
        id: 30,
        namespace: "acme",
        code: "study",
        displayName: "Study",
        schemaVersion: "1",
        metaClassName: null,
      },
    ]);
    mockBridge.portalSessionSemanticCatalog.mockResolvedValue([
      {
        requestCode: "acme.study.list",
        version: "1",
        namespace: "acme",
        entityCode: "study",
        displayName: "Study",
        description: "",
        maxRows: 500,
        requiredPermission: "acme.study.read",
        paramsSchema: null,
      },
    ]);
    mockBridge.portalSessionSemanticAttributes.mockResolvedValue([]);
    mockBridge.portalSessionRunSemanticRequest.mockRejectedValue(
      new PortalMetaValidationError("param filter must be integer for acme.study.list"),
    );

    const listEl = await UserSemanticEntityPage({
      params: Promise.resolve({ namespace: "acme", entity: "study" }),
    });
    const listHtml = renderToStaticMarkup(listEl);
    expect(listHtml).toContain("entity-list-error");
    expect(listHtml).toContain("g-host-error");
    expect(listHtml).toContain("param filter must be integer for acme.study.list");

    const detailEl = await UserSemanticEntityDetailPage({
      params: Promise.resolve({ namespace: "acme", entity: "study", id: "1" }),
    });
    const detailHtml = renderToStaticMarkup(detailEl);
    expect(detailHtml).toContain("entity-detail-error");
    expect(detailHtml).toContain("g-host-error");
    expect(detailHtml).toContain("param filter must be integer for acme.study.list");
  });

  it("hides Edit and rejects PATCH for legacy-key entities, and enables both when role='meta_key' is present", async () => {
    seedBaseMocks();
    const entity = {
      id: 40,
      namespace: "acme",
      code: "customer",
      displayName: "Customer",
      schemaVersion: "1",
      metaClassName: "acme/Customer",
      primaryRequestCode: "acme.customer.list",
    };

    const legacyAttrs = [
      {
        id: 1,
        entityId: 40,
        code: "customer_id",
        columnName: "customer_id",
        jsonType: "integer" as const,
        role: "key" as const,
        filterableOps: ["eq"],
        sensitivity: "none" as const,
      },
      {
        id: 2,
        entityId: 40,
        code: "name",
        columnName: "name",
        jsonType: "string" as const,
        role: "list" as const,
        filterableOps: ["eq"],
        sensitivity: "none" as const,
      },
    ];

    // 1. UI: legacy key only -> Edit button is hidden.
    const legacyHtml = renderToStaticMarkup(
      createElement(SemanticEntityDetailWorkspace, {
        mode: "entities",
        entity,
        recordId: "42",
        record: { customer_id: 42, name: "Legacy Co" },
        attributes: legacyAttrs,
        restrictedCount: 0,
        outgoingRelations: [],
        incomingRelations: [],
        methods: [],
        source: "postgres",
      }),
    );
    expect(legacyHtml).not.toContain("semantic-detail-edit-btn");

    // 2. UI: entity with role='meta_key' -> Edit button is shown.
    const metaKeyAttrs = [
      ...legacyAttrs,
      {
        id: 3,
        entityId: 40,
        code: "meta_object_id",
        columnName: "meta_object_id",
        jsonType: "integer" as const,
        role: "meta_key" as const,
        filterableOps: [],
        sensitivity: "none" as const,
      },
    ];
    const metaKeyHtml = renderToStaticMarkup(
      createElement(SemanticEntityDetailWorkspace, {
        mode: "entities",
        entity,
        recordId: "42",
        record: { customer_id: 42, meta_object_id: 9001, name: "Meta-Backed Co" },
        attributes: metaKeyAttrs,
        restrictedCount: 0,
        outgoingRelations: [],
        incomingRelations: [],
        methods: [],
        source: "postgres",
      }),
    );
    expect(metaKeyHtml).toContain("semantic-detail-edit-btn");

    // 3. PATCH route: legacy key only -> returns 400 and never calls sp_session_meta_obj_update.
    mockBridge.portalSessionSemanticEntities.mockResolvedValue([entity]);
    mockBridge.portalSessionSemanticCatalog.mockResolvedValue([
      {
        requestCode: "acme.customer.list",
        version: "1",
        namespace: "acme",
        entityCode: "customer",
        displayName: "Customer",
        description: "",
        maxRows: 500,
        requiredPermission: "acme.customer.read",
        paramsSchema: { type: "object", properties: {}, additionalProperties: false },
      },
    ]);
    mockBridge.portalSessionSemanticAttributes.mockResolvedValue(legacyAttrs);
    mockBridge.portalSessionRunSemanticRequest.mockResolvedValue([
      { customer_id: 42, name: "Legacy Co" },
    ]);

    const legacyPatchRes = await entityDetailPatch(
      new Request("http://localhost:3400/api/portal/semantic/entities/acme/customer/42", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ document: { name: "Renamed" } }),
      }),
      { params: Promise.resolve({ namespace: "acme", entity: "customer", id: "42" }) },
    );
    expect(legacyPatchRes.status).toBe(400);
    expect(mockBridge.portalSessionMetaObjUpdate).not.toHaveBeenCalled();

    // 4. PATCH route: with role='meta_key' -> updates Meta object 9001 (NOT legacy key 42).
    mockBridge.portalSessionSemanticAttributes.mockResolvedValue(metaKeyAttrs);
    mockBridge.portalSessionRunSemanticRequest.mockResolvedValue([
      { customer_id: 42, meta_object_id: 9001, name: "Meta-Backed Co" },
    ]);

    const metaPatchRes = await entityDetailPatch(
      new Request("http://localhost:3400/api/portal/semantic/entities/acme/customer/42", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ document: { name: "Updated Name" } }),
      }),
      { params: Promise.resolve({ namespace: "acme", entity: "customer", id: "42" }) },
    );
    expect(metaPatchRes.status).toBe(200);
    expect(mockBridge.portalSessionMetaObjUpdate).toHaveBeenCalledWith(
      "sess_resilience_tok",
      9001,
      { name: "Updated Name" },
    );
  });

  it("verifies domain-named primary keys that are real Meta object IDs, enables /edit route, and updates via PATCH", async () => {
    seedBaseMocks();
    const entity = {
      id: 30,
      namespace: "acme",
      code: "project",
      displayName: "Project",
      schemaVersion: "1",
      metaClassName: "acme/Project",
    };
    const attrs = [
      {
        id: 301,
        entityId: 30,
        code: "project_id",
        columnName: "project_id",
        jsonType: "integer" as const,
        role: "key" as const,
        filterableOps: ["eq"],
        sensitivity: "none" as const,
      },
      {
        id: 302,
        entityId: 30,
        code: "name",
        columnName: "name",
        jsonType: "string" as const,
        role: "list" as const,
        filterableOps: ["eq", "contains"],
        sensitivity: "none" as const,
      },
    ];
    mockBridge.portalSessionSemanticEntities.mockResolvedValue([entity]);
    mockBridge.portalSessionSemanticCatalog.mockResolvedValue([
      {
        requestCode: "acme.project.list",
        version: "1",
        namespace: "acme",
        entityCode: "project",
        displayName: "Project",
        description: "",
        maxRows: 500,
        requiredPermission: "acme.project.read",
        paramsSchema: { type: "object", properties: {}, additionalProperties: false },
      },
    ]);
    mockBridge.portalSessionSemanticAttributes.mockResolvedValue(attrs);
    mockBridge.portalSessionRunSemanticRequest.mockResolvedValue([
      { project_id: 79, name: "Canary Project" },
    ]);
    mockBridge.portalSessionMetaObjGet.mockResolvedValue({
      objId: 79,
      classId: 500,
      className: "acme/Project",
      document: { name: "Canary Project" },
    });

    const detailEl = await UserSemanticEntityDetailPage({
      params: Promise.resolve({ namespace: "acme", entity: "project", id: "79" }),
    });
    const detailHtml = renderToStaticMarkup(detailEl);
    expect(detailHtml).toContain("semantic-detail-edit-btn");
    expect(detailHtml).toContain("/app/entities/acme/project/79/edit");

    const editEl = await UserSemanticEntityEditPage({
      params: Promise.resolve({ namespace: "acme", entity: "project", id: "79" }),
    });
    const editHtml = renderToStaticMarkup(editEl);
    expect(editHtml).toContain("semantic-entity-edit-form");
    expect(editHtml).toContain("Canary Project");

    const patchRes = await entityDetailPatch(
      new Request("http://localhost:3400/api/portal/semantic/entities/acme/project/79", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ document: { name: "Renamed Canary" } }),
      }),
      { params: Promise.resolve({ namespace: "acme", entity: "project", id: "79" }) },
    );
    expect(patchRes.status).toBe(200);
    expect(mockBridge.portalSessionMetaObjUpdate).toHaveBeenCalledWith(
      "sess_resilience_tok",
      79,
      { name: "Renamed Canary" },
    );
  });

  it("filters entity lists by column filter attributes and narrows search results in API and SSR", async () => {
    seedBaseMocks();
    const entity = {
      id: 40,
      namespace: "acme",
      code: "batch_run",
      displayName: "Batch Run",
      schemaVersion: "1",
      metaClassName: "acme/BatchRun",
    };
    const attrs = [
      {
        id: 401,
        entityId: 40,
        code: "run_id",
        columnName: "run_id",
        jsonType: "integer" as const,
        role: "key" as const,
        filterableOps: ["eq"],
        sensitivity: "none" as const,
      },
      {
        id: 402,
        entityId: 40,
        code: "project_id",
        columnName: "project_id",
        jsonType: "integer" as const,
        role: "filter" as const,
        filterableOps: ["eq"],
        sensitivity: "none" as const,
      },
      {
        id: 403,
        entityId: 40,
        code: "label",
        columnName: "label",
        jsonType: "string" as const,
        role: "list" as const,
        filterableOps: ["contains"],
        sensitivity: "none" as const,
      },
    ];
    mockBridge.portalSessionSemanticEntities.mockResolvedValue([entity]);
    mockBridge.portalSessionSemanticCatalog.mockResolvedValue([
      {
        requestCode: "acme.batch_run.list",
        version: "1",
        namespace: "acme",
        entityCode: "batch_run",
        displayName: "Batch Run",
        description: "",
        maxRows: 500,
        requiredPermission: "acme.batch_run.read",
        paramsSchema: {
          type: "object",
          properties: {
            project_id: { anyOf: [{ type: "integer" }, { type: "null" }] },
          },
          additionalProperties: false,
        },
      },
    ]);
    mockBridge.portalSessionSemanticAttributes.mockResolvedValue(attrs);
    mockBridge.portalSessionRunSemanticRequest.mockResolvedValue([
      { run_id: 3324, project_id: 79, label: "sample-a" },
      { run_id: 3325, project_id: 79, label: "sample-b" },
      { run_id: 4001, project_id: 80, label: "sample-c" },
    ]);

    // Column filter by project_id=79 narrows rows AND forwards declared param to backend
    const filterRes = await entityListGet(
      new Request("http://localhost:3400/api/portal/semantic/entities/acme/batch_run?filter.project_id=79"),
      { params: Promise.resolve({ namespace: "acme", entity: "batch_run" }) },
    );
    expect(filterRes.status).toBe(200);
    const filterBody = (await filterRes.json()) as {
      rows: Array<{ run_id: number }>;
      totalCount: number;
    };
    expect(filterBody.totalCount).toBe(2);
    expect(filterBody.rows.map((r) => r.run_id)).toEqual([3324, 3325]);
    expect(mockBridge.portalSessionRunSemanticRequest).toHaveBeenCalledWith(
      "sess_resilience_tok",
      "acme.batch_run.list",
      { project_id: 79 },
      "1",
    );

    // Search for "3324" narrows to just the matching row
    const searchRes = await entityListGet(
      new Request("http://localhost:3400/api/portal/semantic/entities/acme/batch_run?search=3324"),
      { params: Promise.resolve({ namespace: "acme", entity: "batch_run" }) },
    );
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as {
      rows: Array<{ run_id: number }>;
      totalCount: number;
    };
    expect(searchBody.totalCount).toBe(1);
    expect(searchBody.rows.map((r) => r.run_id)).toEqual([3324]);

    // SSR page reads URL searchParams and renders typed filter controls
    const ssrEl = await UserSemanticEntityPage({
      params: Promise.resolve({ namespace: "acme", entity: "batch_run" }),
      searchParams: Promise.resolve({ "filter.project_id": "79", search: "3324" }),
    });
    const ssrHtml = renderToStaticMarkup(ssrEl);
    expect(ssrHtml).toContain("semantic-filter-project_id");
    expect(ssrHtml).toContain("3324");
    expect(ssrHtml).not.toContain("3325");
  });
});
