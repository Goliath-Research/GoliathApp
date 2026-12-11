import { NextResponse } from "next/server";
import { getAuthProvider } from "@/server/auth/registry";
import { assertRedirectOriginAllowed } from "@/server/auth/origin-allowlist";
import { buildOidcAuthorizationUrl } from "@/server/auth/oidc";
import {
  buildOidcTransactionCookie,
  createOidcTransaction,
  isAuthStateSigningConfigured,
} from "@/server/auth/state-cookie";
import { oidcRedirectUri, requestOriginFromRequest } from "@/server/http/request-origin";
import { isPortalBridgeConfigured, portalSessionGetScopeIdpPolicy } from "@/server/portal/bridge";
import { buildStepUpAuthParams } from "@/server/auth/assurance";

function sanitizeReturnTo(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "/app" || trimmed.startsWith("/app/")) {
    return trimmed;
  }
  return undefined;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ providerId: string }> },
) {
  const { providerId } = await context.params;
  const cfg = getAuthProvider(providerId);
  if (!cfg || cfg.method !== "oidc_authorization_code") {
    return NextResponse.json({ error: "provider not found" }, { status: 404 });
  }
  if (!isAuthStateSigningConfigured()) {
    return NextResponse.json({ error: "auth is not configured" }, { status: 503 });
  }

  const origin = requestOriginFromRequest(request);
  try {
    assertRedirectOriginAllowed(origin, cfg);
  } catch {
    return NextResponse.json({ error: "origin not allowed" }, { status: 403 });
  }

  const url = new URL(request.url);
  const stepUp = url.searchParams.get("step_up") === "1";
  const returnTo = sanitizeReturnTo(url.searchParams.get("return_to"));
  const requestedMaxAge = Number(url.searchParams.get("max_age") ?? "");

  let stepUpOpts: { prompt?: string; maxAgeSeconds?: number; acrValues?: string } | undefined;
  if (stepUp) {
    let policy = null;
    if (isPortalBridgeConfigured()) {
      try {
        policy = await portalSessionGetScopeIdpPolicy(cfg.scopeId, cfg.issuer);
      } catch {
        policy = null;
      }
    }
    stepUpOpts = buildStepUpAuthParams(
      policy,
      Number.isFinite(requestedMaxAge) && requestedMaxAge > 0 ? requestedMaxAge : undefined,
    );
  }

  const tx = createOidcTransaction({
    providerId: cfg.providerId,
    scopeId: cfg.scopeId,
    ...(stepUp ? { stepUp: true, returnTo, maxAgeSeconds: stepUpOpts?.maxAgeSeconds, acrValues: stepUpOpts?.acrValues } : {}),
  });
  const redirectUri = oidcRedirectUri(origin, cfg.providerId);
  const authUrl = await buildOidcAuthorizationUrl(
    cfg,
    redirectUri,
    tx.state,
    tx.nonce,
    tx.codeVerifier,
    stepUpOpts,
  );
  const response = NextResponse.redirect(authUrl);
  response.headers.append("Set-Cookie", buildOidcTransactionCookie(tx));
  return response;
}
