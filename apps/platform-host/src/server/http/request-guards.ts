/**
 * Lightweight request guards for Next.js middleware:
 *   - CSRF defense (Sec-Fetch-Site + Origin match on mutating /api/* routes)
 *   - Content-Length body-size cap (413)
 *   - In-memory per-IP token-bucket rate limiting (429 + Retry-After)
 */

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const DEFAULT_PORTAL_MAX_BODY_BYTES = 4 * 1024 * 1024;
export const DEFAULT_PORTAL_RATE_LIMIT_RPS = 30;
export const DEFAULT_PORTAL_RATE_LIMIT_BURST = 60;
export const DEFAULT_PORTAL_AUTH_RATE_LIMIT_BURST = 20;

export type HeaderReader = (name: string) => string | null;

export type GuardResult =
  | { allowed: true }
  | { allowed: false; status: 403 | 413 | 429; error: string; retryAfterSeconds?: number };

function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function normalizeHost(raw: string | null): string | null {
  if (!raw) return null;
  const first = raw.split(",")[0]?.trim().toLowerCase();
  return first || null;
}

export function checkCsrfOrigin(
  method: string,
  pathname: string,
  getHeader: HeaderReader,
  env: NodeJS.ProcessEnv = process.env,
): GuardResult {
  if (!MUTATING_METHODS.has(method.toUpperCase()) || !pathname.startsWith("/api/")) {
    return { allowed: true };
  }

  const fetchSite = (getHeader("sec-fetch-site") ?? "").trim().toLowerCase();
  if (fetchSite === "cross-site") {
    return { allowed: false, status: 403, error: "cross-site request rejected" };
  }

  const originHeader = (getHeader("origin") ?? "").trim();
  if (!originHeader) {
    return { allowed: true };
  }

  const origin = normalizeOrigin(originHeader);
  if (!origin) {
    return { allowed: false, status: 403, error: "invalid origin header" };
  }

  const allowRaw = (env.GOLIATH_PLATFORM_ALLOWED_ORIGINS ?? "").trim();
  if (allowRaw) {
    const allowlist = allowRaw
      .split(",")
      .map((entry) => normalizeOrigin(entry.trim()))
      .filter((entry): entry is string => Boolean(entry));
    if (allowlist.includes(origin)) {
      return { allowed: true };
    }
  }

  const expectedHost = normalizeHost(getHeader("x-forwarded-host")) ?? normalizeHost(getHeader("host"));
  if (!expectedHost) {
    return { allowed: false, status: 403, error: "origin host mismatch" };
  }

  const originHost = new URL(origin).host.toLowerCase();
  if (originHost !== expectedHost) {
    return { allowed: false, status: 403, error: "origin host mismatch" };
  }

  return { allowed: true };
}

export function checkBodySizeLimit(
  method: string,
  getHeader: HeaderReader,
  maxBytes: number = DEFAULT_PORTAL_MAX_BODY_BYTES,
): GuardResult {
  if (!MUTATING_METHODS.has(method.toUpperCase()) || maxBytes <= 0) {
    return { allowed: true };
  }
  const raw = (getHeader("content-length") ?? "").trim();
  if (!raw) {
    return { allowed: true };
  }
  const size = Number(raw);
  if (Number.isFinite(size) && size > maxBytes) {
    return { allowed: false, status: 413, error: "request body too large" };
  }
  return { allowed: true };
}

export class SlidingTokenBucket {
  private readonly buckets = new Map<string, { tokens: number; updatedAtMs: number }>();

  constructor(
    private readonly ratePerSecond: number,
    private readonly burst: number,
    private readonly maxClients = 10_000,
  ) {}

  get enabled(): boolean {
    return this.ratePerSecond > 0 && this.burst > 0;
  }

  allow(key: string, nowMs: number = Date.now()): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
    if (!this.enabled) {
      return { allowed: true };
    }
    const prev = this.buckets.get(key) ?? { tokens: this.burst, updatedAtMs: nowMs };
    const elapsedSeconds = Math.max(0, (nowMs - prev.updatedAtMs) / 1000);
    const refilled = Math.min(this.burst, prev.tokens + elapsedSeconds * this.ratePerSecond);
    if (refilled >= 1) {
      this.buckets.set(key, { tokens: refilled - 1, updatedAtMs: nowMs });
      if (this.buckets.size > this.maxClients) {
        const dropCount = this.buckets.size - this.maxClients;
        let dropped = 0;
        for (const existingKey of this.buckets.keys()) {
          if (existingKey === key) continue;
          this.buckets.delete(existingKey);
          dropped += 1;
          if (dropped >= dropCount) break;
        }
      }
      return { allowed: true };
    }
    this.buckets.set(key, { tokens: refilled, updatedAtMs: nowMs });
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((1 - refilled) / this.ratePerSecond)),
    };
  }
}

export function extractPortalClientIp(getHeader: HeaderReader): string {
  const forwarded = (getHeader("x-forwarded-for") ?? "").split(",")[0]?.trim();
  if (forwarded) return forwarded;
  const realIp = (getHeader("x-real-ip") ?? "").trim();
  return realIp || "unknown";
}
