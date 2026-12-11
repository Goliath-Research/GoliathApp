import { NextResponse } from "next/server";
import { headers } from "next/headers";
import { getAuthProvider, listAllowedRedirectOrigins } from "@/server/auth/registry";
import { exchangeOidcCallback } from "@/server/auth/oidc";
import {
  clearOidcTransactionCookie,
  parseOidcTransactionCookie,
} from "@/server/auth/state-cookie";
import {
  isPortalBridgeConfigured,
  PortalForbiddenError,
  portalSessionGetScopeIdpPolicy,
  portalSessionOpenForScopeIdentity,
  portalSessionRecordStepUp,
  PortalSessionDeniedError,
} from "@/server/portal/bridge";
import { evaluateOidcAssurancePolicy } from "@/server/auth/assurance";
import { buildSessionSetCookie, SESSION_COOKIE_NAME } from "@/server/session/cookies";
import { allowlistedOriginFromRequest, oidcCallbackUrl } from "@/server/http/request-origin";

function readCookieValue(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [rawName, ...rest] = part.trim().split("=");
    if (rawName === name) {
      return decodeURIComponent(rest.join("="));
    }
  }
  return null;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ providerId: string }> },
) {
  const { providerId } = await context.params;
  const cfg = getAuthProvider(providerId);
  if (!cfg || cfg.method !== "oidc_authorization_code") {
    const origin = allowlistedOriginFromRequest(request, listAllowedRedirectOrigins());
    return NextResponse.redirect(new URL("/login?error=provider", origin));
  }
  const origin = allowlistedOriginFromRequest(request, cfg.allowedOrigins ?? []);
  if (!isPortalBridgeConfigured()) {
    return NextResponse.redirect(new URL("/login?error=bridge", origin));
  }

  const url = oidcCallbackUrl(request, origin, providerId);
  const hdrs = await headers();
  const rawCookieHeader = hdrs.get("cookie");
  const tx = parseOidcTransactionCookie(rawCookieHeader);
  if (!tx || tx.providerId !== providerId) {
    return NextResponse.redirect(new URL("/login?error=transaction", origin));
  }

  const stateParam = url.searchParams.get("state");
  if (!stateParam || stateParam !== tx.state) {
    return NextResponse.redirect(new URL("/login?error=state", origin));
  }

  try {
    const { issuer, subject, snapshot, assurance } = await exchangeOidcCallback(
      cfg,
      url,
      tx.state,
      tx.nonce,
      tx.codeVerifier,
    );
    const policy = await portalSessionGetScopeIdpPolicy(cfg.scopeId, issuer);
    if (policy) {
      const evaluated = evaluateOidcAssurancePolicy(assurance, policy);
      if (!evaluated.accepted) {
        return NextResponse.redirect(new URL("/login?error=mfa_required", origin));
      }
    }

    if (tx.stepUp) {
      const existingToken = readCookieValue(rawCookieHeader, SESSION_COOKIE_NAME);
      if (!existingToken) {
        return NextResponse.redirect(new URL("/login?error=session_required", origin));
      }
      await portalSessionRecordStepUp(
        existingToken,
        assurance.amr,
        assurance.acr,
        assurance.authTimeUtc,
      );
      const targetPath = tx.returnTo && tx.returnTo.startsWith("/app") ? tx.returnTo : "/app";
      const response = NextResponse.redirect(new URL(targetPath, origin));
      response.headers.append("Set-Cookie", clearOidcTransactionCookie());
      return response;
    }

    const opened = await portalSessionOpenForScopeIdentity(
      cfg.scopeId,
      issuer,
      subject,
      snapshot,
      assurance.amr,
      assurance.acr,
      assurance.authTimeUtc,
    );
    const response = NextResponse.redirect(new URL("/app", origin));
    response.headers.append("Set-Cookie", buildSessionSetCookie(opened.sessionToken));
    response.headers.append("Set-Cookie", clearOidcTransactionCookie());
    return response;
  } catch (err) {
    if (err instanceof PortalForbiddenError) {
      return NextResponse.redirect(new URL("/login?error=mfa_required", origin));
    }
    if (err instanceof PortalSessionDeniedError) {
      return NextResponse.redirect(new URL("/login?error=not_linked", origin));
    }
    return NextResponse.redirect(new URL("/login?error=oauth", origin));
  }
}
