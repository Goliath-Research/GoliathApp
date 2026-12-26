import { describe, expect, it } from "vitest";
import { checkBodySizeLimit, checkCsrfOrigin, SlidingTokenBucket } from "./request-guards";

function headersOf(map: Record<string, string>) {
  const lower = Object.fromEntries(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return (name: string) => lower[name.toLowerCase()] ?? null;
}

describe("request-guards", () => {
  it("blocks cross-site Sec-Fetch-Site and mismatched Origin on mutating /api/* calls", () => {
    expect(
      checkCsrfOrigin("POST", "/api/portal/save", headersOf({ "sec-fetch-site": "cross-site" })),
    ).toEqual({ allowed: false, status: 403, error: "cross-site request rejected" });

    expect(
      checkCsrfOrigin(
        "POST",
        "/api/portal/save",
        headersOf({ origin: "https://evil.example", host: "app.goliathresearch.com" }),
      ),
    ).toEqual({ allowed: false, status: 403, error: "origin host mismatch" });

    expect(
      checkCsrfOrigin(
        "POST",
        "/api/portal/save",
        headersOf({
          origin: "https://app.goliathresearch.com",
          "x-forwarded-host": "app.goliathresearch.com",
          "sec-fetch-site": "same-origin",
        }),
      ),
    ).toEqual({ allowed: true });

    expect(
      checkCsrfOrigin(
        "POST",
        "/api/portal/save",
        headersOf({ origin: "https://tenant.goliathresearch.com", host: "app.goliathresearch.com" }),
        { GOLIATH_PLATFORM_ALLOWED_ORIGINS: "https://tenant.goliathresearch.com" },
      ),
    ).toEqual({ allowed: true });

    // GET requests are exempt.
    expect(checkCsrfOrigin("GET", "/api/portal/me", headersOf({ "sec-fetch-site": "cross-site" }))).toEqual({
      allowed: true,
    });
  });

  it("enforces Content-Length body size limits on mutating methods", () => {
    expect(checkBodySizeLimit("POST", headersOf({ "content-length": "1024" }), 512)).toEqual({
      allowed: false,
      status: 413,
      error: "request body too large",
    });
    expect(checkBodySizeLimit("POST", headersOf({ "content-length": "256" }), 512)).toEqual({ allowed: true });
    expect(checkBodySizeLimit("GET", headersOf({ "content-length": "99999" }), 512)).toEqual({ allowed: true });
  });

  it("rate limits per key using SlidingTokenBucket and refills over time", () => {
    const bucket = new SlidingTokenBucket(1, 2);
    expect(bucket.allow("ip1", 1000)).toEqual({ allowed: true });
    expect(bucket.allow("ip1", 1000)).toEqual({ allowed: true });
    const denied = bucket.allow("ip1", 1000);
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) {
      expect(denied.retryAfterSeconds).toBe(1);
    }
    expect(bucket.allow("ip2", 1000)).toEqual({ allowed: true });
    expect(bucket.allow("ip1", 2100)).toEqual({ allowed: true });
  });
});
