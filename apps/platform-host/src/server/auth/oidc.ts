import * as oauth from "openid-client";
import type { OidcProviderConfig } from "./types";
import { pkceChallengeS256 } from "./state-cookie";
import { extractOidcAssuranceClaims, type OidcAssuranceClaims } from "./assurance";

export type OidcAuthorizationOptions = {
  prompt?: string;
  maxAgeSeconds?: number;
  acrValues?: string;
};

export async function buildOidcAuthorizationUrl(
  cfg: OidcProviderConfig,
  redirectUri: string,
  state: string,
  nonce: string,
  codeVerifier: string,
  options?: OidcAuthorizationOptions,
): Promise<string> {
  const config = await oauth.discovery(new URL(cfg.issuer), cfg.clientId, cfg.clientSecret);
  const codeChallenge = pkceChallengeS256(codeVerifier);
  const params: Record<string, string> = {
    redirect_uri: redirectUri,
    scope: cfg.scopes.join(" "),
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  };
  if (options?.prompt) {
    params.prompt = options.prompt;
  }
  if (options?.maxAgeSeconds != null && options.maxAgeSeconds > 0) {
    params.max_age = String(Math.floor(options.maxAgeSeconds));
  }
  if (options?.acrValues) {
    params.acr_values = options.acrValues;
  }
  return oauth.buildAuthorizationUrl(config, params).href;
}

export async function exchangeOidcCallback(
  cfg: OidcProviderConfig,
  callbackUrl: URL,
  state: string,
  nonce: string,
  codeVerifier: string,
): Promise<{ issuer: string; subject: string; snapshot: string; assurance: OidcAssuranceClaims }> {
  const config = await oauth.discovery(new URL(cfg.issuer), cfg.clientId, cfg.clientSecret);
  const tokens = await oauth.authorizationCodeGrant(config, callbackUrl, {
    expectedState: state,
    expectedNonce: nonce,
    pkceCodeVerifier: codeVerifier,
  });
  const claims = tokens.claims();
  if (!claims?.sub) {
    throw new Error("id_token missing sub");
  }
  const issuer = String(claims.iss ?? cfg.issuer);
  const subject = String(claims.sub);
  const assurance = extractOidcAssuranceClaims(claims as Record<string, unknown>);
  const emailClaim =
    typeof claims.email === "string"
      ? claims.email
      : typeof claims.preferred_username === "string"
        ? claims.preferred_username
        : typeof claims.upn === "string"
          ? claims.upn
          : null;
  const snapshot = JSON.stringify({
    iss: issuer,
    sub: subject,
    aud: claims.aud,
    email: emailClaim,
    name: typeof claims.name === "string" ? claims.name : null,
    amr: assurance.amr,
    acr: assurance.acr,
    auth_time: assurance.authTimeUtc ? Math.floor(assurance.authTimeUtc.getTime() / 1000) : null,
  });
  return { issuer, subject, snapshot, assurance };
}
