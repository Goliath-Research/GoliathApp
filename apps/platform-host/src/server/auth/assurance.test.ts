import { describe, expect, it } from "vitest";
import {
  buildStepUpAuthParams,
  evaluateOidcAssurancePolicy,
  extractOidcAssuranceClaims,
  type IdpAssurancePolicy,
} from "./assurance";

describe("OIDC MFA assurance evaluation (W6/W7)", () => {
  const nowMs = Date.UTC(2026, 11, 7, 15, 0, 0);

  const tokenPolicy: IdpAssurancePolicy = {
    providerId: 1,
    assuranceMode: "token_claims",
    requiredAmr: ["mfa"],
    requiredAcr: [],
    maxAuthAgeSeconds: 300,
  };

  it("extracts amr, acr, and auth_time from ID token claims", () => {
    const claims = extractOidcAssuranceClaims({
      amr: ["pwd", "mfa"],
      acr: "urn:mfa:gold",
      auth_time: Math.floor(nowMs / 1000) - 30,
    });
    expect(claims.amr).toEqual(["pwd", "mfa"]);
    expect(claims.acr).toBe("urn:mfa:gold");
    expect(claims.authTimeUtc?.toISOString()).toBe("2026-12-07T14:59:30.000Z");
  });

  it("accepts token_claims sign-in with matching amr and fresh auth_time", () => {
    const res = evaluateOidcAssurancePolicy(
      {
        amr: ["pwd", "mfa"],
        acr: null,
        authTimeUtc: new Date(nowMs - 60_000),
      },
      tokenPolicy,
      nowMs,
    );
    expect(res).toEqual({
      accepted: true,
      mfaVerified: true,
      assuranceMode: "token_claims",
      failureReason: null,
    });
  });

  it("rejects missing amr claim and stale auth_time under token_claims", () => {
    const missingAmr = evaluateOidcAssurancePolicy(
      {
        amr: ["pwd"],
        acr: null,
        authTimeUtc: new Date(nowMs - 30_000),
      },
      tokenPolicy,
      nowMs,
    );
    expect(missingAmr.accepted).toBe(false);
    expect(missingAmr.failureReason).toContain("amr");

    const staleAuth = evaluateOidcAssurancePolicy(
      {
        amr: ["mfa"],
        acr: null,
        authTimeUtc: new Date(nowMs - 900_000),
      },
      tokenPolicy,
      nowMs,
    );
    expect(staleAuth.accepted).toBe(false);
    expect(staleAuth.failureReason).toContain("MaxAuthAgeSeconds");
  });

  it("supports idp_policy_attested while surfacing assurance mode", () => {
    const res = evaluateOidcAssurancePolicy(
      { amr: [], acr: null, authTimeUtc: null },
      {
        providerId: 2,
        assuranceMode: "idp_policy_attested",
        requiredAmr: [],
        requiredAcr: [],
        maxAuthAgeSeconds: null,
      },
      nowMs,
    );
    expect(res).toEqual({
      accepted: true,
      mfaVerified: true,
      assuranceMode: "idp_policy_attested",
      failureReason: null,
    });
  });

  it("builds step-up OIDC prompt, max_age, and acr_values parameters", () => {
    const params = buildStepUpAuthParams(
      {
        providerId: 3,
        assuranceMode: "token_claims",
        requiredAmr: ["mfa"],
        requiredAcr: ["phr", "phrh"],
        maxAuthAgeSeconds: 180,
      },
      undefined,
    );
    expect(params).toEqual({
      prompt: "login",
      maxAgeSeconds: 180,
      acrValues: "phr phrh",
    });
  });
});
