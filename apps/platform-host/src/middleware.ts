import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { PRODUCT_ID_HEADER } from "@/server/product/request-product";
import { resolveProductIdFromHost } from "@/server/product/resolve";
import { buildSecurityHeaders, createCspNonce } from "@/server/http/security-headers";
import {
  checkBodySizeLimit,
  checkCsrfOrigin,
  DEFAULT_PORTAL_AUTH_RATE_LIMIT_BURST,
  DEFAULT_PORTAL_MAX_BODY_BYTES,
  DEFAULT_PORTAL_RATE_LIMIT_BURST,
  DEFAULT_PORTAL_RATE_LIMIT_RPS,
  extractPortalClientIp,
  SlidingTokenBucket,
} from "@/server/http/request-guards";

const SESSION_COOKIE_NAME =
  process.env.GOLIATH_PLATFORM_SESSION_COOKIE?.trim() || "goliath_platform_session";

function parsePositiveNumber(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

const PORTAL_MAX_BODY_BYTES = parsePositiveNumber(
  process.env.GOLIATH_PORTAL_MAX_BODY_BYTES,
  DEFAULT_PORTAL_MAX_BODY_BYTES,
);
const PORTAL_RATE_RPS = parsePositiveNumber(
  process.env.GOLIATH_PORTAL_RATE_LIMIT_RPS,
  DEFAULT_PORTAL_RATE_LIMIT_RPS,
);
const generalLimiter = new SlidingTokenBucket(
  PORTAL_RATE_RPS,
  parsePositiveNumber(process.env.GOLIATH_PORTAL_RATE_LIMIT_BURST, DEFAULT_PORTAL_RATE_LIMIT_BURST),
);
const authLimiter = new SlidingTokenBucket(
  Math.min(PORTAL_RATE_RPS, 10),
  parsePositiveNumber(process.env.GOLIATH_PORTAL_AUTH_RATE_LIMIT_BURST, DEFAULT_PORTAL_AUTH_RATE_LIMIT_BURST),
);

function sessionMaxAgeSeconds(): number {
  const maxAge = Number(process.env.GOLIATH_PLATFORM_SESSION_MAX_AGE_SECONDS ?? "1800");
  return Number.isFinite(maxAge) && maxAge > 0 ? maxAge : 1800;
}

function applySecurityHeaders(response: NextResponse, pathname: string, nonce: string): NextResponse {
  const headers = buildSecurityHeaders({ pathname, nonce });
  for (const [key, value] of Object.entries(headers)) {
    response.headers.set(key, value);
  }
  return response;
}

/**
 * Reissue session cookie Max-Age on /app navigations (RSC cannot call cookies().set).
 * DB idle extension still happens in requirePortalSession via sp_session_touch.
 */
export function middleware(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const getHeader = (name: string) => request.headers.get(name);
  const nonce = createCspNonce();

  const clientIp = extractPortalClientIp(getHeader);
  const isAuthPath = pathname === "/login" || pathname.startsWith("/api/auth/");
  const rateCheck = (isAuthPath ? authLimiter : generalLimiter).allow(
    `${isAuthPath ? "auth" : "gen"}:${clientIp}`,
  );
  if (!rateCheck.allowed) {
    const res = NextResponse.json(
      { error: "rate limit exceeded", retryAfterSeconds: rateCheck.retryAfterSeconds },
      { status: 429 },
    );
    res.headers.set("Retry-After", String(rateCheck.retryAfterSeconds));
    return applySecurityHeaders(res, pathname, nonce);
  }

  const sizeCheck = checkBodySizeLimit(request.method, getHeader, PORTAL_MAX_BODY_BYTES);
  if (!sizeCheck.allowed) {
    return applySecurityHeaders(
      NextResponse.json({ error: sizeCheck.error }, { status: sizeCheck.status }),
      pathname,
      nonce,
    );
  }

  // Playwright APIRequestContext posts with Sec-Fetch-Site: cross-site; browser E2E uses integration mode.
  const skipCsrfOriginCheck = process.env.GOLIATH_PLATFORM_HOST_E2E_INTEGRATION === "1";
  if (!skipCsrfOriginCheck) {
    const csrfCheck = checkCsrfOrigin(request.method, pathname, getHeader);
    if (!csrfCheck.allowed) {
      return applySecurityHeaders(
        NextResponse.json({ error: csrfCheck.error }, { status: csrfCheck.status }),
        pathname,
        nonce,
      );
    }
  }

  const host = request.headers.get("host")?.split(":")[0] ?? "";
  const productId = resolveProductIdFromHost(host);
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(PRODUCT_ID_HEADER, productId);
  requestHeaders.set("x-nonce", nonce);

  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    return applySecurityHeaders(
      NextResponse.next({ request: { headers: requestHeaders } }),
      pathname,
      nonce,
    );
  }

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  const secure = process.env.NODE_ENV === "production";
  response.cookies.set(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: "/",
    maxAge: sessionMaxAgeSeconds(),
  });
  return applySecurityHeaders(response, pathname, nonce);
}

export const config = {
  matcher: ["/app", "/app/:path*", "/api/:path*", "/login"],
};
