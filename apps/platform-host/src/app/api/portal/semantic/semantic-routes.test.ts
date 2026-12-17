import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockBridge = vi.hoisted(() => ({
  isPortalBridgeConfigured: vi.fn(() => true),
  portalSessionRunSemanticRequest: vi.fn(),
  portalSessionSemanticRelations: vi.fn(),
}));

const mockSession = vi.hoisted(() => ({
  readSessionTokenOrThrow: vi.fn(async () => "sess_tok_route_123"),
  withSessionCookie: vi.fn((response: Response) => response),
}));

vi.mock("@/server/portal/bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/portal/bridge")>();
  return {
    ...actual,
    isPortalBridgeConfigured: mockBridge.isPortalBridgeConfigured,
    portalSessionRunSemanticRequest: mockBridge.portalSessionRunSemanticRequest,
    portalSessionSemanticRelations: mockBridge.portalSessionSemanticRelations,
  };
});

vi.mock("@/server/session/meta-route", () => ({
  readSessionTokenOrThrow: mockSession.readSessionTokenOrThrow,
  withSessionCookie: mockSession.withSessionCookie,
}));

import { POST as runSemanticPost } from "./run/route";
import { GET as listRelationsGet } from "./relations/route";

const TEST_SECRET = "test-route-exograph-signing-secret";

describe("Semantic API routes (/api/portal/semantic/run and /relations)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    mockBridge.isPortalBridgeConfigured.mockReturnValue(true);
    mockSession.readSessionTokenOrThrow.mockResolvedValue("sess_tok_route_123");
  });

  it("POST /api/portal/semantic/run falls back to portal.sp_* when GOLIATH_EXOGRAPH_URL is unset", async () => {
    vi.stubEnv("GOLIATH_EXOGRAPH_URL", "");
    mockBridge.portalSessionRunSemanticRequest.mockResolvedValue([{ organization_id: 1, name: "Org A" }]);

    const req = new Request("http://localhost:3400/api/portal/semantic/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestCode: "core.list_organizations", params: { limit: 10 }, version: "1" }),
    });
    const res = await runSemanticPost(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rows: unknown[]; source: string };
    expect(body).toEqual({
      rows: [{ organization_id: 1, name: "Org A" }],
      source: "postgres",
    });
    expect(mockBridge.portalSessionRunSemanticRequest).toHaveBeenCalledWith(
      "sess_tok_route_123",
      "core.list_organizations",
      { limit: 10 },
      "1",
    );
  });

  it("POST /api/portal/semantic/run routes through Exograph when configured", async () => {
    vi.stubEnv("GOLIATH_EXOGRAPH_URL", "https://exo.example.com/graphql");
    vi.stubEnv("GOLIATH_EXOGRAPH_JWT_SECRET", TEST_SECRET);
    mockBridge.isPortalBridgeConfigured.mockReturnValue(false);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ data: { runSemanticRequest: [{ organization_id: 7, name: "Exo Org" }] } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    const req = new Request("http://localhost:3400/api/portal/semantic/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestCode: "core.list_organizations", params: {} }),
    });
    const res = await runSemanticPost(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rows: unknown[]; source: string };
    expect(body).toEqual({
      rows: [{ organization_id: 7, name: "Exo Org" }],
      source: "exograph",
    });
    expect(mockBridge.portalSessionRunSemanticRequest).not.toHaveBeenCalled();
  });

  it("GET /api/portal/semantic/relations supports fallback, Exograph, and entityId validation", async () => {
    vi.stubEnv("GOLIATH_EXOGRAPH_URL", "");
    mockBridge.portalSessionSemanticRelations.mockResolvedValue([
      {
        id: 1,
        namespace: "inv",
        sourceEntityId: 2,
        sourceNamespace: "inv",
        sourceEntityCode: "item",
        targetEntityId: 3,
        targetNamespace: "inv",
        targetEntityCode: "stock_lot",
        code: "stock_lots",
        displayName: "Stock Lots",
        description: "",
        inverseCode: "item",
        cardinality: "one_to_many",
        minCard: 0,
        maxCard: null,
        isHierarchical: true,
        sourceAttributeCode: "item_id",
        targetAttributeCode: "item_id",
        navigationRole: "child",
        allowedTransitions: [],
        metaLinkId: null,
      },
    ]);

    const badRes = await listRelationsGet(
      new Request("http://localhost:3400/api/portal/semantic/relations?entityId=notanint"),
    );
    expect(badRes.status).toBe(400);

    const pgRes = await listRelationsGet(
      new Request("http://localhost:3400/api/portal/semantic/relations?entityId=2"),
    );
    expect(pgRes.status).toBe(200);
    const pgBody = (await pgRes.json()) as { relations: unknown[]; source: string };
    expect(pgBody.source).toBe("postgres");
    expect(pgBody.relations).toHaveLength(1);
    expect(mockBridge.portalSessionSemanticRelations).toHaveBeenCalledWith("sess_tok_route_123", 2);

    vi.stubEnv("GOLIATH_EXOGRAPH_URL", "https://exo.example.com/graphql");
    vi.stubEnv("GOLIATH_EXOGRAPH_JWT_SECRET", TEST_SECRET);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ data: { semanticRelations: [] } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    const exoRes = await listRelationsGet(
      new Request("http://localhost:3400/api/portal/semantic/relations"),
    );
    expect(exoRes.status).toBe(200);
    const exoBody = (await exoRes.json()) as { relations: unknown[]; source: string };
    expect(exoBody).toEqual({ relations: [], source: "exograph" });
  });
});
