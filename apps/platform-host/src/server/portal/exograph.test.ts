import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockBridge = vi.hoisted(() => ({
  portalSessionRunSemanticRequest: vi.fn(),
  portalSessionSemanticRelations: vi.fn(),
  portalSessionSemanticNamespaces: vi.fn(),
  portalSessionSemanticEntities: vi.fn(),
}));

vi.mock("./bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./bridge")>();
  return {
    ...actual,
    portalSessionRunSemanticRequest: mockBridge.portalSessionRunSemanticRequest,
    portalSessionSemanticRelations: mockBridge.portalSessionSemanticRelations,
    portalSessionSemanticNamespaces: mockBridge.portalSessionSemanticNamespaces,
    portalSessionSemanticEntities: mockBridge.portalSessionSemanticEntities,
  };
});

import {
  PortalForbiddenError,
  PortalMetaConflictError,
  PortalMetaNotFoundError,
  PortalMetaValidationError,
  PortalSessionDeniedError,
  PortalStepUpRequiredError,
} from "./bridge";
import {
  ExographConfigError,
  ExographRequestError,
  exographListSemanticCatalog,
  exographListSemanticEntities,
  exographListSemanticNamespaces,
  exographListSemanticRelations,
  exographRunSemanticRequest,
  exographSaveMetaEntityObject,
  exographTraverseSemanticRelation,
  isExographConfigured,
  resolveExographConfig,
  semanticListEntities,
  semanticListNamespaces,
  semanticListRelations,
  semanticRunRequest,
  signExographSessionJwt,
} from "./exograph";

const TEST_SECRET = "test-only-hs256-signing-secret-do-not-use-in-prod";
const TEST_SESSION_TOKEN = "sess_tok_abc123";

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function decodeAndVerifyJwt(jwt: string, secret: string): Record<string, unknown> {
  const parts = jwt.split(".");
  expect(parts).toHaveLength(3);
  const [headerB64, payloadB64, sigB64] = parts;
  const expectedSig = createHmac("sha256", secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  expect(sigB64).toBe(expectedSig);
  return JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as Record<string, unknown>;
}

describe("Exograph configuration & JWT signing", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("returns null config when GOLIATH_EXOGRAPH_URL is unset", () => {
    vi.stubEnv("GOLIATH_EXOGRAPH_URL", "");
    expect(isExographConfigured()).toBe(false);
    expect(resolveExographConfig()).toBeNull();
  });

  it("rejects non-loopback plain http:// endpoints", () => {
    vi.stubEnv("GOLIATH_EXOGRAPH_URL", "http://exo.internal.example/graphql");
    vi.stubEnv("GOLIATH_EXOGRAPH_JWT_SECRET", TEST_SECRET);
    expect(() => resolveExographConfig()).toThrow(ExographConfigError);
  });

  it("allows https:// and loopback http:// endpoints", () => {
    vi.stubEnv("GOLIATH_EXOGRAPH_URL", "https://exo.example.com/graphql");
    vi.stubEnv("GOLIATH_EXOGRAPH_JWT_SECRET", TEST_SECRET);
    expect(resolveExographConfig()?.endpointUrl).toBe("https://exo.example.com/graphql");

    vi.stubEnv("GOLIATH_EXOGRAPH_URL", "http://127.0.0.1:9876/graphql");
    expect(resolveExographConfig()?.endpointUrl).toBe("http://127.0.0.1:9876/graphql");
  });

  it("fails closed when GOLIATH_EXOGRAPH_URL is set without a JWT secret", () => {
    vi.stubEnv("GOLIATH_EXOGRAPH_URL", "https://exo.example.com/graphql");
    vi.stubEnv("GOLIATH_EXOGRAPH_JWT_SECRET", "");
    vi.stubEnv("EXO_JWT_SECRET", "");
    expect(() => resolveExographConfig()).toThrow(ExographConfigError);
  });

  it("signs verifiable HS256 JWT carrying session_token", () => {
    const jwt = signExographSessionJwt(TEST_SESSION_TOKEN, TEST_SECRET, {
      nowEpochSeconds: 1_700_000_000,
      ttlSeconds: 60,
    });
    const payload = decodeAndVerifyJwt(jwt, TEST_SECRET);
    expect(payload).toEqual({
      session_token: TEST_SESSION_TOKEN,
      iat: 1_700_000_000,
      exp: 1_700_000_060,
    });
    expect(() => signExographSessionJwt("   ", TEST_SECRET)).toThrow(PortalSessionDeniedError);
  });
});

describe("Exograph GraphQL client helpers", () => {
  const cfg = {
    endpointUrl: "https://exo.example.com/graphql",
    jwtSecret: TEST_SECRET,
    timeoutMs: 5_000,
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("forwards session_token JWT and decodes namespaces, entities, relations, and catalog", async () => {
    const calls: Array<{ url: string; authHeader: string | null; body: Record<string, unknown> }> = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url: String(input), authHeader: headers.get("Authorization"), body });
      const query = String(body.query ?? "");

      if (query.includes("semanticNamespaces")) {
        return mockJsonResponse({
          data: {
            semanticNamespaces: [{ code: "core", displayName: "Core", ownerApp: "goliath_app" }],
          },
        });
      }
      if (query.includes("semanticEntities")) {
        return mockJsonResponse({
          data: {
            semanticEntities: [
              {
                id: 1,
                namespace: "core",
                code: "organization",
                displayName: "Organization",
                schemaVersion: "1.0.0",
                metaClassId: null,
              },
            ],
          },
        });
      }
      if (query.includes("semanticRelations")) {
        return mockJsonResponse({
          data: {
            semanticRelations: [
              {
                id: 10,
                namespace: "inv",
                sourceEntityId: 2,
                sourceNamespace: "inv",
                sourceEntityCode: "item",
                targetEntityId: 3,
                targetNamespace: "inv",
                targetEntityCode: "stock_lot",
                code: "stock_lots",
                displayName: "Stock Lots",
                description: "Lots for item",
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
            ],
          },
        });
      }
      if (query.includes("semanticCatalog")) {
        return mockJsonResponse({
          data: {
            semanticCatalog: [
              {
                requestCode: "core.list_organizations",
                version: "1",
                namespace: "core",
                entityCode: "organization",
                displayName: "Organizations",
                description: "List orgs",
                maxRows: 500,
                requiredPermission: "meta.object.read",
              },
            ],
          },
        });
      }
      return mockJsonResponse({ data: {} });
    });

    const opts = { config: cfg, fetchImpl: fetchMock };
    const namespaces = await exographListSemanticNamespaces(TEST_SESSION_TOKEN, opts);
    const entities = await exographListSemanticEntities(TEST_SESSION_TOKEN, opts);
    const relations = await exographListSemanticRelations(TEST_SESSION_TOKEN, 2, opts);
    const catalog = await exographListSemanticCatalog(TEST_SESSION_TOKEN, opts);

    expect(namespaces).toEqual([{ code: "core", displayName: "Core", ownerApp: "goliath_app" }]);
    expect(entities[0]?.code).toBe("organization");
    expect(relations[0]?.code).toBe("stock_lots");
    expect(relations[0]?.isHierarchical).toBe(true);
    expect(catalog[0]?.requestCode).toBe("core.list_organizations");

    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(call.url).toBe("https://exo.example.com/graphql");
      expect(call.authHeader?.startsWith("Bearer ")).toBe(true);
      const token = call.authHeader!.slice("Bearer ".length);
      const payload = decodeAndVerifyJwt(token, TEST_SECRET);
      expect(payload.session_token).toBe(TEST_SESSION_TOKEN);
    }
  });

  it("executes runSemanticRequest, traverseSemanticRelation, and saveMetaEntityObject", async () => {
    const fetchMock: typeof fetch = vi.fn(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { query: string; variables: Record<string, unknown> };
      if (body.query.includes("runSemanticRequest")) {
        return mockJsonResponse({
          data: { runSemanticRequest: [{ organization_id: 1, name: "Platform Org" }] },
        });
      }
      if (body.query.includes("traverseSemanticRelation")) {
        return mockJsonResponse({
          data: { traverseSemanticRelation: [{ stockLotId: 9, qtyOnHand: 42 }] },
        });
      }
      if (body.query.includes("saveMetaEntityObject")) {
        return mockJsonResponse({
          data: {
            saveMetaEntityObject: { objId: 77, className: "demo_ext/Widget", operation: "insert" },
          },
        });
      }
      return mockJsonResponse({ data: {} });
    });

    const opts = { config: cfg, fetchImpl: fetchMock };
    const rows = await exographRunSemanticRequest(
      TEST_SESSION_TOKEN,
      "core.list_organizations",
      { limit: 10 },
      "1",
      opts,
    );
    expect(rows).toEqual([{ organization_id: 1, name: "Platform Org" }]);

    const related = await exographTraverseSemanticRelation(
      TEST_SESSION_TOKEN,
      "inv.item",
      "stock_lots",
      { item_id: 5 },
      25,
      opts,
    );
    expect(related).toEqual([{ stockLotId: 9, qtyOnHand: 42 }]);

    const saved = await exographSaveMetaEntityObject(
      TEST_SESSION_TOKEN,
      { className: "demo_ext/Widget", document: { name: "Bolt" } },
      opts,
    );
    expect(saved).toEqual({ objId: 77, className: "demo_ext/Widget", operation: "insert" });
  });

  it("maps GraphQL GS* error codes to typed Portal*Error classes", async () => {
    const cases: Array<[string, new (...args: never[]) => Error]> = [
      ["GS401: session denied", PortalSessionDeniedError],
      ["GS403: permission denied", PortalForbiddenError],
      ["GS404: unknown semantic relation", PortalMetaNotFoundError],
      ["GS400: invalid parameter", PortalMetaValidationError],
      ["GS409: conflict detected", PortalMetaConflictError],
      ["GS428: step-up authentication required", PortalStepUpRequiredError],
    ];

    for (const [message, ErrorCtor] of cases) {
      const fetchMock: typeof fetch = vi.fn(async () =>
        mockJsonResponse({ data: null, errors: [{ message }] }),
      );
      await expect(
        exographRunSemanticRequest(TEST_SESSION_TOKEN, "core.list_organizations", {}, "1", {
          config: cfg,
          fetchImpl: fetchMock,
        }),
      ).rejects.toBeInstanceOf(ErrorCtor);
    }

    const fetch500: typeof fetch = vi.fn(async () =>
      mockJsonResponse({ data: null, errors: [{ message: "upstream timeout" }] }, 500),
    );
    await expect(
      exographRunSemanticRequest(TEST_SESSION_TOKEN, "core.list_organizations", {}, "1", {
        config: cfg,
        fetchImpl: fetch500,
      }),
    ).rejects.toBeInstanceOf(ExographRequestError);
  });
});

describe("Exograph routing with graceful PostgreSQL fallback", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("falls back to portal.sp_* when GOLIATH_EXOGRAPH_URL is unset", async () => {
    vi.stubEnv("GOLIATH_EXOGRAPH_URL", "");
    mockBridge.portalSessionRunSemanticRequest.mockResolvedValue([{ organization_id: 1 }]);
    mockBridge.portalSessionSemanticRelations.mockResolvedValue([
      {
        id: 1,
        namespace: "inv",
        sourceEntityId: 2,
        sourceNamespace: "inv",
        sourceEntityCode: "item",
        targetEntityId: 1,
        targetNamespace: "core",
        targetEntityCode: "organization",
        code: "organization",
        displayName: "Organization",
        description: "",
        inverseCode: null,
        cardinality: "many_to_one",
        minCard: 1,
        maxCard: 1,
        isHierarchical: false,
        sourceAttributeCode: "organization_id",
        targetAttributeCode: "organization_id",
        navigationRole: "parent",
        allowedTransitions: [],
        metaLinkId: null,
      },
    ]);
    mockBridge.portalSessionSemanticNamespaces.mockResolvedValue([
      { code: "core", displayName: "Core", ownerApp: "goliath_app" },
    ]);
    mockBridge.portalSessionSemanticEntities.mockResolvedValue([
      {
        id: 1,
        namespace: "core",
        code: "organization",
        displayName: "Organization",
        schemaVersion: "1.0.0",
        metaClassName: null,
      },
    ]);

    const runRes = await semanticRunRequest(TEST_SESSION_TOKEN, "core.list_organizations", { limit: 5 }, "1");
    expect(runRes).toEqual({ rows: [{ organization_id: 1 }], source: "postgres" });
    expect(mockBridge.portalSessionRunSemanticRequest).toHaveBeenCalledWith(
      TEST_SESSION_TOKEN,
      "core.list_organizations",
      { limit: 5 },
      "1",
    );

    const relRes = await semanticListRelations(TEST_SESSION_TOKEN, 2);
    expect(relRes.source).toBe("postgres");
    expect(relRes.relations).toHaveLength(1);
    expect(mockBridge.portalSessionSemanticRelations).toHaveBeenCalledWith(TEST_SESSION_TOKEN, 2);

    const nsRes = await semanticListNamespaces(TEST_SESSION_TOKEN);
    expect(nsRes.source).toBe("postgres");
    expect(nsRes.namespaces).toHaveLength(1);

    const entRes = await semanticListEntities(TEST_SESSION_TOKEN);
    expect(entRes.source).toBe("postgres");
    expect(entRes.entities).toHaveLength(1);
  });

  it("routes through Exograph when GOLIATH_EXOGRAPH_URL is configured", async () => {
    vi.stubEnv("GOLIATH_EXOGRAPH_URL", "https://exo.example.com/graphql");
    vi.stubEnv("GOLIATH_EXOGRAPH_JWT_SECRET", TEST_SECRET);

    const fetchMock: typeof fetch = vi.fn(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { query: string };
      if (body.query.includes("runSemanticRequest")) {
        return mockJsonResponse({ data: { runSemanticRequest: [{ organization_id: 2 }] } });
      }
      if (body.query.includes("semanticRelations")) {
        return mockJsonResponse({ data: { semanticRelations: [] } });
      }
      return mockJsonResponse({ data: {} });
    });

    const runRes = await semanticRunRequest(
      TEST_SESSION_TOKEN,
      "core.list_organizations",
      {},
      "1",
      { fetchImpl: fetchMock },
    );
    expect(runRes).toEqual({ rows: [{ organization_id: 2 }], source: "exograph" });
    expect(mockBridge.portalSessionRunSemanticRequest).not.toHaveBeenCalled();

    const relRes = await semanticListRelations(TEST_SESSION_TOKEN, null, { fetchImpl: fetchMock });
    expect(relRes).toEqual({ relations: [], source: "exograph" });
    expect(mockBridge.portalSessionSemanticRelations).not.toHaveBeenCalled();
  });
});
