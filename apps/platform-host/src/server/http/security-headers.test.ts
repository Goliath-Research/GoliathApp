import { describe, expect, it } from "vitest";
import {
  buildContentSecurityPolicy,
  buildSecurityHeaders,
  createCspNonce,
  CSP_HEADER_ENFORCE,
  CSP_HEADER_REPORT_ONLY,
  isSensitiveNoStorePath,
} from "./security-headers";

describe("security-headers", () => {
  it("generates unique non-empty base64 nonces", () => {
    const a = createCspNonce();
    const b = createCspNonce();
    expect(a.length).toBeGreaterThan(10);
    expect(a).not.toEqual(b);
  });

  it("enforces CSP by default in production and honors explicit opt-out", () => {
    const prev = process.env.GOLIATH_PLATFORM_HOST_CSP_ENFORCE;
    delete process.env.GOLIATH_PLATFORM_HOST_CSP_ENFORCE;
    try {
      const prodDefault = buildSecurityHeaders({
        pathname: "/app",
        nonce: "nonce123",
        isProduction: true,
      });
      expect(prodDefault[CSP_HEADER_ENFORCE]).toEqual(buildContentSecurityPolicy("nonce123", true));
      expect(prodDefault[CSP_HEADER_REPORT_ONLY]).toBeUndefined();

      const devDefault = buildSecurityHeaders({
        pathname: "/app",
        nonce: "nonce123",
        isProduction: false,
      });
      expect(devDefault[CSP_HEADER_REPORT_ONLY]).toContain("'nonce-nonce123'");
      expect(devDefault[CSP_HEADER_ENFORCE]).toBeUndefined();

      process.env.GOLIATH_PLATFORM_HOST_CSP_ENFORCE = "0";
      const prodOptOut = buildSecurityHeaders({
        pathname: "/app",
        nonce: "nonce123",
        isProduction: true,
      });
      expect(prodOptOut[CSP_HEADER_REPORT_ONLY]).toContain("frame-ancestors 'none'");
      expect(prodOptOut[CSP_HEADER_ENFORCE]).toBeUndefined();
    } finally {
      if (prev === undefined) {
        delete process.env.GOLIATH_PLATFORM_HOST_CSP_ENFORCE;
      } else {
        process.env.GOLIATH_PLATFORM_HOST_CSP_ENFORCE = prev;
      }
    }
  });

  it("emits report-only CSP when enforceCsp is false and enforces when true", () => {
    const reportOnly = buildSecurityHeaders({
      pathname: "/app",
      nonce: "nonce123",
      isProduction: true,
      enforceCsp: false,
    });
    expect(reportOnly[CSP_HEADER_REPORT_ONLY]).toContain("'nonce-nonce123'");
    expect(reportOnly[CSP_HEADER_REPORT_ONLY]).toContain("frame-ancestors 'none'");
    expect(reportOnly[CSP_HEADER_ENFORCE]).toBeUndefined();
    expect(reportOnly["Strict-Transport-Security"]).toContain("max-age=63072000");

    const enforced = buildSecurityHeaders({
      pathname: "/app",
      nonce: "nonce123",
      isProduction: true,
      enforceCsp: true,
    });
    expect(enforced[CSP_HEADER_ENFORCE]).toEqual(buildContentSecurityPolicy("nonce123", true));
    expect(enforced[CSP_HEADER_REPORT_ONLY]).toBeUndefined();
  });

  it("sets no-store cache headers on /app, /api, and /login only", () => {
    expect(isSensitiveNoStorePath("/app")).toBe(true);
    expect(isSensitiveNoStorePath("/app/runs/1")).toBe(true);
    expect(isSensitiveNoStorePath("/api/health")).toBe(true);
    expect(isSensitiveNoStorePath("/login")).toBe(true);
    expect(isSensitiveNoStorePath("/")).toBe(false);

    const apiHeaders = buildSecurityHeaders({
      pathname: "/api/portal/me",
      nonce: "abc",
      isProduction: false,
      enforceCsp: false,
    });
    expect(apiHeaders["Cache-Control"]).toBe("no-store, no-cache, must-revalidate, private");
    expect(apiHeaders["Pragma"]).toBe("no-cache");
    expect(apiHeaders["X-Content-Type-Options"]).toBe("nosniff");
    expect(apiHeaders["X-Frame-Options"]).toBe("DENY");
    expect(apiHeaders["Strict-Transport-Security"]).toBeUndefined();

    const publicHeaders = buildSecurityHeaders({
      pathname: "/",
      nonce: "abc",
      isProduction: false,
      enforceCsp: false,
    });
    expect(publicHeaders["Cache-Control"]).toBeUndefined();
  });
});
