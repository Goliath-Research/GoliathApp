"use client";

import { useEffect, useRef, useState } from "react";
import type { PortalSseConnectionMode } from "@goliath/platform-ui";

export type UsePortalSseOptions<T> = {
  /** Authenticated SSE endpoint URL. When null, the hook remains idle. */
  sseUrl: string | null;
  /** Event name to listen for on the SSE stream (e.g. "snapshot" or "entity_runs"). */
  eventName: string;
  /** Lightweight JSON polling callback used when SSE is unavailable or disconnects. */
  pollFetch: () => Promise<T | null>;
  /** Called whenever a new payload arrives from either SSE or polling. */
  onPayload: (payload: T) => void;
  /** Whether live updates are enabled (set false for "manual" refresh mode). */
  enabled?: boolean;
  /** Polling fallback interval in milliseconds. */
  pollIntervalMs?: number;
};

export function usePortalSse<T>({
  sseUrl,
  eventName,
  pollFetch,
  onPayload,
  enabled = true,
  pollIntervalMs = 5_000,
}: UsePortalSseOptions<T>): {
  connectionMode: PortalSseConnectionMode;
  lastHeartbeatUtc: string | null;
} {
  const [connectionMode, setConnectionMode] = useState<PortalSseConnectionMode>(
    enabled ? "connecting" : "disconnected",
  );
  const [lastHeartbeatUtc, setLastHeartbeatUtc] = useState<string | null>(null);

  const pollFetchRef = useRef(pollFetch);
  const onPayloadRef = useRef(onPayload);
  pollFetchRef.current = pollFetch;
  onPayloadRef.current = onPayload;

  useEffect(() => {
    if (!enabled) {
      setConnectionMode("disconnected");
      return;
    }

    let cancelled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let source: EventSource | null = null;

    const startPollingFallback = () => {
      if (cancelled || pollTimer) return;
      setConnectionMode("polling");
      const runPoll = async () => {
        if (cancelled) return;
        try {
          const data = await pollFetchRef.current();
          if (!cancelled && data !== null) {
            onPayloadRef.current(data);
            setLastHeartbeatUtc(new Date().toISOString());
          }
        } catch {
          // Keep polling silently on transient errors.
        }
      };
      void runPoll();
      pollTimer = setInterval(() => {
        void runPoll();
      }, pollIntervalMs);
    };

    if (!sseUrl || typeof EventSource === "undefined") {
      startPollingFallback();
      return () => {
        cancelled = true;
        if (pollTimer) clearInterval(pollTimer);
      };
    }

    setConnectionMode("connecting");
    try {
      source = new EventSource(sseUrl, { withCredentials: true });
      source.addEventListener("connected", () => {
        if (cancelled) return;
        setConnectionMode("sse");
        setLastHeartbeatUtc(new Date().toISOString());
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      });
      source.addEventListener("heartbeat", (evt) => {
        if (cancelled) return;
        try {
          const parsed = JSON.parse((evt as MessageEvent).data) as { tsUtc?: string };
          setLastHeartbeatUtc(parsed.tsUtc ?? new Date().toISOString());
        } catch {
          setLastHeartbeatUtc(new Date().toISOString());
        }
      });
      source.addEventListener(eventName, (evt) => {
        if (cancelled) return;
        try {
          const parsed = JSON.parse((evt as MessageEvent).data) as T;
          onPayloadRef.current(parsed);
          setConnectionMode("sse");
          setLastHeartbeatUtc(new Date().toISOString());
        } catch {
          // Ignore malformed frame.
        }
      });
      source.addEventListener("session_expired", () => {
        if (cancelled) return;
        source?.close();
        setConnectionMode("disconnected");
      });
      source.onerror = () => {
        if (cancelled) return;
        source?.close();
        source = null;
        startPollingFallback();
      };
    } catch {
      startPollingFallback();
    }

    return () => {
      cancelled = true;
      if (source) {
        source.close();
        source = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };
  }, [sseUrl, eventName, enabled, pollIntervalMs]);

  return { connectionMode, lastHeartbeatUtc };
}
