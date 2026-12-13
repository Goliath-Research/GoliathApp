import "server-only";

import {
  isPlatformSemanticNamespace,
  sanitizeRealtimePayload,
  type EntityWorkflowRunSummary,
  type SemanticAttributeMeta,
  type WorkflowRealtimeSnapshot,
} from "@goliath/platform-ui";
import {
  PortalForbiddenError,
  PortalSessionDeniedError,
  openPortalWorkflowListenSubscription,
  portalSessionGetWorkflowRealtimeSnapshot,
  portalSessionListEntityWorkflowRuns,
  portalSessionResolve,
  type PortalListenSubscription,
} from "./bridge";
import { semanticListAttributes, semanticListEntities } from "./exograph";
import { assertGlobalAdminAuthorized } from "./semantic-ui";

export type SseEventFrame = {
  event: string;
  data: unknown;
  id?: string;
};

export function encodeSseFrame(frame: SseEventFrame): string {
  const lines: string[] = [];
  if (frame.id) {
    lines.push(`id: ${frame.id}`);
  }
  lines.push(`event: ${frame.event}`);
  lines.push(`data: ${JSON.stringify(frame.data)}`);
  return `${lines.join("\n")}\n\n`;
}

export type RealtimeSseOptions = {
  heartbeatIntervalMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
  /** Optional dependency overrides for unit testing. */
  listenFactory?: () => Promise<PortalListenSubscription | null>;
};

export type WorkflowNotifyPayload = {
  event?: string;
  workflowInstanceId?: number;
  workflowVersionId?: number;
  nodeExecutionId?: number;
  nodeKey?: string;
  nodeType?: string;
  status?: string;
  scopeId?: number | null;
  emittedAtUtc?: string;
};

function parseNotifyPayload(raw: string): WorkflowNotifyPayload | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as WorkflowNotifyPayload;
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveAttributesBestEffort(
  sessionToken: string,
  namespace: string | null,
  entityCode: string | null,
): Promise<SemanticAttributeMeta[]> {
  if (!namespace || !entityCode) return [];
  try {
    const { entities } = await semanticListEntities(sessionToken);
    const match = entities.find(
      (e) => e.namespace === namespace && e.code === entityCode,
    );
    if (!match) return [];
    const { attributes } = await semanticListAttributes(sessionToken, match.id);
    return attributes;
  } catch {
    return [];
  }
}

export const SSE_RESPONSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

/**
 * Creates an authenticated, tenant/role-scoped, G1-redacted SSE stream for a single workflow instance.
 * Backed by PostgreSQL `LISTEN wf_realtime_events` with automatic lightweight polling fallback.
 */
export async function createWorkflowInstanceSseStream(
  sessionToken: string,
  workflowInstanceId: number,
  options: RealtimeSseOptions = {},
): Promise<ReadableStream<Uint8Array>> {
  const session = await portalSessionResolve(sessionToken);
  if (!session || session.revoked) {
    throw new PortalSessionDeniedError("session denied");
  }
  if (!session.activeRoleId && session.userId !== 1) {
    throw new PortalForbiddenError("an active role is required for workflow events");
  }

  // Initial snapshot enforces session + tenant scope ownership in PostgreSQL (GS401/GS403/GS404)
  const initialSnapshot = await portalSessionGetWorkflowRealtimeSnapshot(
    sessionToken,
    workflowInstanceId,
  );
  if (
    initialSnapshot.entityNamespace &&
    isPlatformSemanticNamespace(initialSnapshot.entityNamespace)
  ) {
    await assertGlobalAdminAuthorized(sessionToken);
  }
  const attributes = await resolveAttributesBestEffort(
    sessionToken,
    initialSnapshot.entityNamespace,
    initialSnapshot.entityCode,
  );

  const heartbeatMs = Math.max(1_000, options.heartbeatIntervalMs ?? 15_000);
  const pollMs = Math.max(500, options.pollIntervalMs ?? 4_000);
  const listenFactory = options.listenFactory ?? openPortalWorkflowListenSubscription;
  const encoder = new TextEncoder();

  let cleanupFn: (() => Promise<void>) | null = null;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      let eventSeq = 1;
      let lastSignature = "";
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
      let pollTimer: ReturnType<typeof setInterval> | null = null;
      let listenSub: PortalListenSubscription | null = null;
      let mode: "listen" | "polling" = "polling";

      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(
            encoder.encode(
              encodeSseFrame({
                id: String(eventSeq++),
                event,
                data,
              }),
            ),
          );
        } catch {
          void closeStream();
        }
      };

      const emitSnapshot = (snap: WorkflowRealtimeSnapshot, force = false) => {
        const clean = sanitizeRealtimePayload(snap, attributes) as WorkflowRealtimeSnapshot;
        const sig = JSON.stringify({
          status: clean.status,
          completedAtUtc: clean.completedAtUtc,
          nodes: clean.nodes.map((n) => [n.nodeExecutionId, n.status, n.endedAtUtc]),
          vars: clean.variables.map((v) => [v.name, v.updatedAtUtc]),
        });
        if (!force && sig === lastSignature) return;
        lastSignature = sig;
        send("snapshot", {
          mode,
          tsUtc: new Date().toISOString(),
          snapshot: clean,
        });
      };

      const refreshSnapshot = async (force = false) => {
        if (closed) return;
        try {
          const fresh = await portalSessionGetWorkflowRealtimeSnapshot(
            sessionToken,
            workflowInstanceId,
          );
          emitSnapshot(fresh, force);
        } catch (err) {
          if (err instanceof PortalSessionDeniedError || err instanceof PortalForbiddenError) {
            send("session_expired", {
              tsUtc: new Date().toISOString(),
              error: err.message,
            });
            await closeStream();
          }
        }
      };

      const closeStream = async () => {
        if (closed) return;
        closed = true;
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        if (listenSub) {
          const sub = listenSub;
          listenSub = null;
          await sub.close();
        }
        try {
          controller.close();
        } catch {
          // Stream may already be closed by client abort.
        }
      };
      cleanupFn = closeStream;

      if (options.signal) {
        if (options.signal.aborted) {
          await closeStream();
          return;
        }
        options.signal.addEventListener("abort", () => {
          void closeStream();
        }, { once: true });
      }

      listenSub = await listenFactory();
      if (listenSub) {
        mode = "listen";
        listenSub.onNotification((raw) => {
          const note = parseNotifyPayload(raw);
          if (!note) return;
          if (Number(note.workflowInstanceId) !== workflowInstanceId) return;
          if (
            session.activeScopeId != null &&
            note.scopeId != null &&
            Number(note.scopeId) !== session.activeScopeId
          ) {
            return;
          }
          void refreshSnapshot(false);
        });
      }

      send("connected", {
        mode,
        workflowInstanceId,
        tsUtc: new Date().toISOString(),
      });
      emitSnapshot(initialSnapshot, true);

      heartbeatTimer = setInterval(() => {
        send("heartbeat", {
          mode,
          tsUtc: new Date().toISOString(),
        });
      }, heartbeatMs);

      // Polling runs as primary fallback when LISTEN is unavailable, and as a slower safety net otherwise
      pollTimer = setInterval(
        () => {
          void refreshSnapshot(false);
        },
        mode === "listen" ? pollMs * 3 : pollMs,
      );
    },
    async cancel() {
      if (cleanupFn) {
        await cleanupFn();
      }
    },
  });
}

/**
 * Creates an authenticated, tenant/role-scoped, G1-redacted SSE stream for all workflow runs
 * associated with a semantic entity (`namespace` + `entityCode`).
 */
export async function createEntityRealtimeSseStream(
  sessionToken: string,
  namespace: string,
  entityCode: string,
  options: RealtimeSseOptions = {},
): Promise<ReadableStream<Uint8Array>> {
  const session = await portalSessionResolve(sessionToken);
  if (!session || session.revoked) {
    throw new PortalSessionDeniedError("session denied");
  }
  if (!session.activeRoleId && session.userId !== 1) {
    throw new PortalForbiddenError("an active role is required for entity realtime streams");
  }
  if (isPlatformSemanticNamespace(namespace)) {
    await assertGlobalAdminAuthorized(sessionToken);
  }

  const attributes = await resolveAttributesBestEffort(sessionToken, namespace, entityCode);
  const initialRuns = await portalSessionListEntityWorkflowRuns(
    sessionToken,
    namespace,
    entityCode,
    25,
  );

  const heartbeatMs = Math.max(1_000, options.heartbeatIntervalMs ?? 15_000);
  const pollMs = Math.max(500, options.pollIntervalMs ?? 4_000);
  const listenFactory = options.listenFactory ?? openPortalWorkflowListenSubscription;
  const encoder = new TextEncoder();

  let cleanupFn: (() => Promise<void>) | null = null;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      let eventSeq = 1;
      let lastSignature = "";
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
      let pollTimer: ReturnType<typeof setInterval> | null = null;
      let listenSub: PortalListenSubscription | null = null;
      let mode: "listen" | "polling" = "polling";

      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(
            encoder.encode(
              encodeSseFrame({
                id: String(eventSeq++),
                event,
                data,
              }),
            ),
          );
        } catch {
          void closeStream();
        }
      };

      const emitRuns = (runs: EntityWorkflowRunSummary[], force = false) => {
        const cleanRuns = sanitizeRealtimePayload(runs, attributes) as EntityWorkflowRunSummary[];
        const liveRuns = cleanRuns.filter(
          (r) => r.status === "RUNNING" || r.status === "WAITING" || r.status === "PENDING",
        );
        const sig = JSON.stringify(
          cleanRuns.map((r) => [
            r.workflowInstanceId,
            r.status,
            r.completedNodes,
            r.activeNodeKey,
            r.completedAtUtc,
          ]),
        );
        if (!force && sig === lastSignature) return;
        lastSignature = sig;
        send("entity_runs", {
          mode,
          namespace,
          entityCode,
          tsUtc: new Date().toISOString(),
          recentRuns: cleanRuns,
          liveRuns,
        });
      };

      const refreshRuns = async (force = false) => {
        if (closed) return;
        try {
          const runs = await portalSessionListEntityWorkflowRuns(
            sessionToken,
            namespace,
            entityCode,
            25,
          );
          emitRuns(runs, force);
        } catch (err) {
          if (err instanceof PortalSessionDeniedError || err instanceof PortalForbiddenError) {
            send("session_expired", {
              tsUtc: new Date().toISOString(),
              error: err.message,
            });
            await closeStream();
          }
        }
      };

      const closeStream = async () => {
        if (closed) return;
        closed = true;
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        if (listenSub) {
          const sub = listenSub;
          listenSub = null;
          await sub.close();
        }
        try {
          controller.close();
        } catch {
          // Ignore close errors after abort.
        }
      };
      cleanupFn = closeStream;

      if (options.signal) {
        if (options.signal.aborted) {
          await closeStream();
          return;
        }
        options.signal.addEventListener("abort", () => {
          void closeStream();
        }, { once: true });
      }

      listenSub = await listenFactory();
      if (listenSub) {
        mode = "listen";
        listenSub.onNotification((raw) => {
          const note = parseNotifyPayload(raw);
          if (!note) return;
          if (
            session.activeScopeId != null &&
            note.scopeId != null &&
            Number(note.scopeId) !== session.activeScopeId
          ) {
            return;
          }
          void refreshRuns(false);
        });
      }

      send("connected", {
        mode,
        namespace,
        entityCode,
        tsUtc: new Date().toISOString(),
      });
      emitRuns(initialRuns, true);

      heartbeatTimer = setInterval(() => {
        send("heartbeat", {
          mode,
          tsUtc: new Date().toISOString(),
        });
      }, heartbeatMs);

      pollTimer = setInterval(
        () => {
          void refreshRuns(false);
        },
        mode === "listen" ? pollMs * 3 : pollMs,
      );
    },
    async cancel() {
      if (cleanupFn) {
        await cleanupFn();
      }
    },
  });
}
