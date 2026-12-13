import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockBridge = vi.hoisted(() => ({
  isPortalBridgeConfigured: vi.fn(() => true),
  portalSessionResolve: vi.fn(),
  portalOperatorNavTree: vi.fn(),
  portalSessionGenerateGuidedWorkflow: vi.fn(),
  portalSessionStartGuidedWorkflow: vi.fn(),
  portalSessionGetGuidedWorkflowInstance: vi.fn(),
  portalSessionAdvanceGuidedWorkflowStep: vi.fn(),
  portalSessionGetWorkflowRealtimeSnapshot: vi.fn(),
  portalSessionListEntityWorkflowRuns: vi.fn(),
  openPortalWorkflowListenSubscription: vi.fn(),
}));

const mockExograph = vi.hoisted(() => ({
  semanticListEntities: vi.fn(),
  semanticListAttributes: vi.fn(),
}));

const mockSession = vi.hoisted(() => ({
  readSessionTokenOrThrow: vi.fn(async () => "sess_tok_phase3_123"),
  withSessionCookie: vi.fn((response: Response) => response),
}));

vi.mock("@/server/portal/bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/portal/bridge")>();
  return {
    ...actual,
    isPortalBridgeConfigured: mockBridge.isPortalBridgeConfigured,
    portalSessionResolve: mockBridge.portalSessionResolve,
    portalOperatorNavTree: mockBridge.portalOperatorNavTree,
    portalSessionGenerateGuidedWorkflow: mockBridge.portalSessionGenerateGuidedWorkflow,
    portalSessionStartGuidedWorkflow: mockBridge.portalSessionStartGuidedWorkflow,
    portalSessionGetGuidedWorkflowInstance: mockBridge.portalSessionGetGuidedWorkflowInstance,
    portalSessionAdvanceGuidedWorkflowStep: mockBridge.portalSessionAdvanceGuidedWorkflowStep,
    portalSessionGetWorkflowRealtimeSnapshot: mockBridge.portalSessionGetWorkflowRealtimeSnapshot,
    portalSessionListEntityWorkflowRuns: mockBridge.portalSessionListEntityWorkflowRuns,
    openPortalWorkflowListenSubscription: mockBridge.openPortalWorkflowListenSubscription,
  };
});

vi.mock("@/server/portal/exograph", () => ({
  semanticListEntities: mockExograph.semanticListEntities,
  semanticListAttributes: mockExograph.semanticListAttributes,
}));

vi.mock("@/server/session/meta-route", () => ({
  readSessionTokenOrThrow: mockSession.readSessionTokenOrThrow,
  withSessionCookie: mockSession.withSessionCookie,
}));

import {
  PortalMetaNotFoundError,
  PortalSessionDeniedError,
  PortalStepUpRequiredError,
} from "@/server/portal/bridge";
import { createWorkflowInstanceSseStream } from "@/server/portal/realtime-sse";
import { POST as generatePost } from "./generate/route";
import { POST as startPost } from "./start/route";
import { GET as instanceGet } from "./[instanceId]/route";
import { POST as stepPost } from "./[instanceId]/step/route";
import { GET as instanceEventsGet } from "../[instanceId]/events/route";
import { GET as entityEventsGet } from "../../semantic/entities/[namespace]/[entity]/events/route";

const OPERATOR_SESSION = {
  sessionId: 10,
  userId: 42,
  email: "operator@example.test",
  fullName: "Operator",
  activeScopeId: 7,
  activeRoleId: 3,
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

const SAMPLE_ATTRIBUTES = [
  {
    id: 1,
    entityId: 100,
    code: "title",
    columnName: "title",
    jsonType: "string" as const,
    role: "list" as const,
    filterableOps: ["eq"],
    sensitivity: "none" as const,
  },
  {
    id: 2,
    entityId: 100,
    code: "secret_pin",
    columnName: "secret_pin",
    jsonType: "string" as const,
    role: "detail" as const,
    filterableOps: [],
    sensitivity: "restricted" as const,
  },
];

const SAMPLE_PLAN = {
  workflowName: "guided.acme_ops.work_order",
  entityNamespace: "acme_ops",
  entityCode: "work_order",
  entityDisplayName: "Work Order",
  recordId: null,
  maxDepth: 3,
  specHash: "hash123",
  cyclesAvoided: 0,
  restrictedAttributesOmitted: 1,
  filteredActionsCount: 0,
  steps: [],
};

const SAMPLE_SNAPSHOT = {
  workflowInstanceId: 501,
  workflowVersionId: 12,
  workflowDefId: 4,
  workflowDefName: "guided.acme_ops.work_order",
  version: "1.0",
  status: "RUNNING",
  startedAtUtc: "2026-12-13T18:00:00.000Z",
  completedAtUtc: null,
  scopeId: 7,
  entityNamespace: "acme_ops",
  entityCode: "work_order",
  recordId: null,
  snapshotAtUtc: "2026-12-13T18:00:01.000Z",
  nodes: [
    {
      nodeExecutionId: 900,
      nodeKey: "step_create_work_order",
      nodeType: "ACTION",
      actionName: "workflow.guided.step",
      waitEventType: null,
      status: "SUCCEEDED",
      resultCode: 0,
      attemptNo: 1,
      iterationNo: 0,
      parentNodeExecutionId: null,
      startedAtUtc: "2026-12-13T18:00:00.000Z",
      endedAtUtc: "2026-12-13T18:00:01.000Z",
      errorMessage: null,
      outputJson: {
        title: "Order Alpha",
        secret_pin: "SHOULD_NEVER_LEAK",
        api_key: "secret-key-val",
      },
    },
  ],
  variables: [],
};

async function readStreamChunks(
  stream: ReadableStream<Uint8Array>,
  maxChunks: number,
  cancelAfter = true,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let acc = "";
  for (let i = 0; i < maxChunks; i++) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) acc += decoder.decode(value, { stream: true });
  }
  if (cancelAfter) {
    await reader.cancel();
  }
  return acc;
}

describe("Guided Workflow & SSE API routes (Semantic UI Phase 3)", () => {
  afterEach(() => {
    vi.clearAllMocks();
    mockBridge.isPortalBridgeConfigured.mockReturnValue(true);
    mockSession.readSessionTokenOrThrow.mockResolvedValue("sess_tok_phase3_123");
    mockBridge.portalSessionResolve.mockResolvedValue(OPERATOR_SESSION);
    mockBridge.portalOperatorNavTree.mockResolvedValue([]);
    mockExograph.semanticListEntities.mockResolvedValue({
      entities: [{ id: 100, namespace: "acme_ops", code: "work_order" }],
      source: "postgres",
    });
    mockExograph.semanticListAttributes.mockResolvedValue({
      attributes: SAMPLE_ATTRIBUTES,
      source: "postgres",
    });
  });

  it("POST /api/portal/workflows/guided/generate returns 401 when unauthenticated", async () => {
    mockSession.readSessionTokenOrThrow.mockRejectedValueOnce(new PortalSessionDeniedError());
    const req = new Request("http://localhost:3400/api/portal/workflows/guided/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ namespace: "acme_ops", entityCode: "work_order" }),
    });
    const res = await generatePost(req);
    expect(res.status).toBe(401);
  });

  it("POST /api/portal/workflows/guided/generate blocks platform namespace for non-admin roles (403)", async () => {
    mockBridge.portalSessionResolve.mockResolvedValue(OPERATOR_SESSION);
    mockBridge.portalOperatorNavTree.mockResolvedValue([{ nodePath: "/app/entities" }]);
    const req = new Request("http://localhost:3400/api/portal/workflows/guided/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ namespace: "platform", entityCode: "workflow_def" }),
    });
    const res = await generatePost(req);
    expect(res.status).toBe(403);
  });

  it("POST /api/portal/workflows/guided/generate allows God Architect on platform namespace", async () => {
    mockBridge.portalSessionResolve.mockResolvedValue(GOD_SESSION);
    mockBridge.portalSessionGenerateGuidedWorkflow.mockResolvedValue({
      guidedWorkflowId: 1,
      workflowDefId: 4,
      workflowVersionId: 12,
      workflowName: "guided.platform.workflow_def",
      version: "1.0",
      specHash: "hash1",
      plan: SAMPLE_PLAN,
      reused: false,
    });
    const req = new Request("http://localhost:3400/api/portal/workflows/guided/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ namespace: "platform", entityCode: "workflow_def" }),
    });
    const res = await generatePost(req);
    expect(res.status).toBe(201);
  });

  it("POST /api/portal/workflows/guided/start blocks G1 restricted fields in initialContext (403)", async () => {
    mockBridge.portalSessionResolve.mockResolvedValue(OPERATOR_SESSION);
    const req = new Request("http://localhost:3400/api/portal/workflows/guided/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        namespace: "acme_ops",
        entityCode: "work_order",
        initialContext: { title: "Ok", secret_pin: "1234" },
      }),
    });
    const res = await startPost(req);
    expect(res.status).toBe(403);
    expect(mockBridge.portalSessionStartGuidedWorkflow).not.toHaveBeenCalled();
  });

  it("POST /api/portal/workflows/guided/[instanceId]/step blocks G1 restricted fields and maps GS428", async () => {
    mockBridge.portalSessionResolve.mockResolvedValue(OPERATOR_SESSION);
    mockBridge.portalSessionGetGuidedWorkflowInstance.mockResolvedValue({
      workflowInstanceId: 501,
      workflowVersionId: 12,
      workflowDefId: 4,
      workflowName: "guided.acme_ops.work_order",
      version: "1.0",
      status: "RUNNING",
      entityNamespace: "acme_ops",
      entityCode: "work_order",
      recordId: null,
      startedAtUtc: "2026-12-13T18:00:00.000Z",
      completedAtUtc: null,
      plan: SAMPLE_PLAN,
      snapshot: SAMPLE_SNAPSHOT,
    });

    const restrictedReq = new Request("http://localhost:3400/api/portal/workflows/guided/501/step", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        stepKey: "foreach_items",
        payload: { items: [{ title: "Item 1", secret_pin: "LEAK" }] },
      }),
    });
    const restrictedRes = await stepPost(restrictedReq, {
      params: Promise.resolve({ instanceId: "501" }),
    });
    expect(restrictedRes.status).toBe(403);

    mockBridge.portalSessionAdvanceGuidedWorkflowStep.mockRejectedValueOnce(
      new PortalStepUpRequiredError("step-up required"),
    );
    const stepUpReq = new Request("http://localhost:3400/api/portal/workflows/guided/501/step", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        stepKey: "switch_stage",
        payload: { title: "Clean" },
        branchVar: "transition_stage",
        branchValue: 1,
      }),
    });
    const stepUpRes = await stepPost(stepUpReq, {
      params: Promise.resolve({ instanceId: "501" }),
    });
    expect(stepUpRes.status).toBe(428);
  });

  it("GET /api/portal/workflows/guided/[instanceId] redacts G1 restricted and credential fields", async () => {
    mockBridge.portalSessionResolve.mockResolvedValue(OPERATOR_SESSION);
    mockBridge.portalSessionGetGuidedWorkflowInstance.mockResolvedValue({
      workflowInstanceId: 501,
      workflowVersionId: 12,
      workflowDefId: 4,
      workflowName: "guided.acme_ops.work_order",
      version: "1.0",
      status: "RUNNING",
      entityNamespace: "acme_ops",
      entityCode: "work_order",
      recordId: null,
      startedAtUtc: "2026-12-13T18:00:00.000Z",
      completedAtUtc: null,
      plan: SAMPLE_PLAN,
      snapshot: SAMPLE_SNAPSHOT,
    });

    const res = await instanceGet(new Request("http://localhost:3400/api/portal/workflows/guided/501"), {
      params: Promise.resolve({ instanceId: "501" }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("Order Alpha");
    expect(text).not.toContain("SHOULD_NEVER_LEAK");
    expect(text).not.toContain("secret-key-val");
  });

  it("GET /api/portal/workflows/[instanceId]/events streams redacted SSE with LISTEN and cleans up on abort", async () => {
    mockBridge.portalSessionResolve.mockResolvedValue(OPERATOR_SESSION);
    mockBridge.portalSessionGetWorkflowRealtimeSnapshot.mockResolvedValue(SAMPLE_SNAPSHOT);

    let notifyHandler: ((payload: string) => void) | null = null;
    const closeSpy = vi.fn(async () => {});
    mockBridge.openPortalWorkflowListenSubscription.mockResolvedValue({
      onNotification: (h: (payload: string) => void) => {
        notifyHandler = h;
      },
      close: closeSpy,
    });

    const ac = new AbortController();
    const res = await instanceEventsGet(
      new Request("http://localhost:3400/api/portal/workflows/501/events", { signal: ac.signal }),
      { params: Promise.resolve({ instanceId: "501" }) },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const text = await readStreamChunks(res.body!, 2, false);
    expect(text).toContain("event: connected");
    expect(text).toContain("event: snapshot");
    expect(text).toContain("Order Alpha");
    expect(text).not.toContain("SHOULD_NEVER_LEAK");
    expect(text).not.toContain("secret-key-val");

    // Wrong-tenant notification must be ignored
    const callsBefore = mockBridge.portalSessionGetWorkflowRealtimeSnapshot.mock.calls.length;
    notifyHandler?.(
      JSON.stringify({ workflowInstanceId: 501, scopeId: 999, status: "COMPLETED" }),
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(mockBridge.portalSessionGetWorkflowRealtimeSnapshot.mock.calls.length).toBe(callsBefore);

    // Abort triggers clean UNLISTEN & release
    ac.abort();
    await new Promise((r) => setTimeout(r, 15));
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("createWorkflowInstanceSseStream falls back to polling mode when PG LISTEN is unavailable", async () => {
    mockBridge.portalSessionResolve.mockResolvedValue(OPERATOR_SESSION);
    mockBridge.portalSessionGetWorkflowRealtimeSnapshot.mockResolvedValue(SAMPLE_SNAPSHOT);

    const ac = new AbortController();
    const stream = await createWorkflowInstanceSseStream("sess_tok_phase3_123", 501, {
      signal: ac.signal,
      heartbeatIntervalMs: 60_000,
      pollIntervalMs: 60_000,
      listenFactory: async () => null,
    });
    const output = await readStreamChunks(stream, 2, true);
    expect(output).toContain('"mode":"polling"');
    expect(output).not.toContain("SHOULD_NEVER_LEAK");
    ac.abort();
  });

  it("GET /api/portal/semantic/entities/[namespace]/[entity]/events enforces auth and streams entity runs", async () => {
    mockBridge.portalSessionResolve.mockResolvedValue(OPERATOR_SESSION);
    mockBridge.openPortalWorkflowListenSubscription.mockResolvedValue(null);
    mockBridge.portalSessionListEntityWorkflowRuns.mockResolvedValue([
      {
        workflowInstanceId: 501,
        workflowDefName: "guided.acme_ops.work_order",
        version: "1.0",
        status: "RUNNING",
        recordId: "42",
        startedAtUtc: "2026-12-13T18:00:00.000Z",
        completedAtUtc: null,
        totalNodes: 3,
        completedNodes: 1,
        activeNodeKey: "wait_event_0",
        activeNodeType: "WAIT_EVENT",
      },
    ]);

    const ac = new AbortController();
    const res = await entityEventsGet(
      new Request("http://localhost:3400/api/portal/semantic/entities/acme_ops/work_order/events", {
        signal: ac.signal,
      }),
      { params: Promise.resolve({ namespace: "acme_ops", entity: "work_order" }) },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await readStreamChunks(res.body!, 2, true);
    expect(text).toContain("event: connected");
    expect(text).toContain("event: entity_runs");
    expect(text).toContain("wait_event_0");
    ac.abort();
  });

  it("GET /api/portal/workflows/guided/[instanceId] maps GS404 to 404", async () => {
    mockBridge.portalSessionResolve.mockResolvedValue(OPERATOR_SESSION);
    mockBridge.portalSessionGetGuidedWorkflowInstance.mockRejectedValueOnce(
      new PortalMetaNotFoundError("workflow instance not found"),
    );
    const res = await instanceGet(new Request("http://localhost:3400/api/portal/workflows/guided/999"), {
      params: Promise.resolve({ instanceId: "999" }),
    });
    expect(res.status).toBe(404);
  });
});
