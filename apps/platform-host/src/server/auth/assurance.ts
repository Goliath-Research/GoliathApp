export type AssuranceMode = "token_claims" | "idp_policy_attested" | "none";

export type IdpAssurancePolicy = {
  providerId: number;
  assuranceMode: AssuranceMode;
  requiredAmr: string[];
  requiredAcr: string[];
  maxAuthAgeSeconds: number | null;
};

export type OidcAssuranceClaims = {
  amr: string[];
  acr: string | null;
  authTimeUtc: Date | null;
};

export type AssuranceEvaluationResult = {
  accepted: boolean;
  mfaVerified: boolean;
  assuranceMode: AssuranceMode;
  failureReason: string | null;
};

const KNOWN_MFA_AMR = new Set(["mfa", "hwk", "otp", "sms", "swk", "webauthn"]);

export function extractOidcAssuranceClaims(claims: Record<string, unknown>): OidcAssuranceClaims {
  const rawAmr = claims.amr;
  const amr: string[] = [];
  if (Array.isArray(rawAmr)) {
    for (const item of rawAmr) {
      if (typeof item === "string" && item.trim()) {
        amr.push(item.trim());
      }
    }
  } else if (typeof rawAmr === "string" && rawAmr.trim()) {
    amr.push(rawAmr.trim());
  }

  const acr = typeof claims.acr === "string" && claims.acr.trim() ? claims.acr.trim() : null;

  let authTimeUtc: Date | null = null;
  const rawAuthTime = claims.auth_time;
  if (typeof rawAuthTime === "number" && Number.isFinite(rawAuthTime) && rawAuthTime > 0) {
    authTimeUtc = new Date(rawAuthTime * 1000);
  } else if (typeof rawAuthTime === "string" && rawAuthTime.trim()) {
    const parsedNum = Number(rawAuthTime.trim());
    if (Number.isFinite(parsedNum) && parsedNum > 0) {
      authTimeUtc = new Date(parsedNum * 1000);
    }
  }

  return { amr, acr, authTimeUtc };
}

export function evaluateOidcAssurancePolicy(
  claims: OidcAssuranceClaims,
  policy: IdpAssurancePolicy,
  nowMs: number = Date.now(),
): AssuranceEvaluationResult {
  const mode = policy.assuranceMode;
  const hasMfaAmr = claims.amr.some((item) => KNOWN_MFA_AMR.has(item));

  if (policy.maxAuthAgeSeconds != null && policy.maxAuthAgeSeconds > 0 && mode !== "none") {
    if (!claims.authTimeUtc) {
      return {
        accepted: false,
        mfaVerified: false,
        assuranceMode: mode,
        failureReason: "id_token missing auth_time required by MaxAuthAgeSeconds",
      };
    }
    const ageMs = nowMs - claims.authTimeUtc.getTime();
    if (ageMs > policy.maxAuthAgeSeconds * 1000) {
      return {
        accepted: false,
        mfaVerified: false,
        assuranceMode: mode,
        failureReason: "id_token auth_time exceeds MaxAuthAgeSeconds",
      };
    }
  }

  if (mode === "none") {
    return {
      accepted: true,
      mfaVerified: hasMfaAmr,
      assuranceMode: "none",
      failureReason: null,
    };
  }

  if (mode === "idp_policy_attested") {
    return {
      accepted: true,
      mfaVerified: true,
      assuranceMode: "idp_policy_attested",
      failureReason: null,
    };
  }

  if (policy.requiredAmr.length > 0) {
    const matched = claims.amr.some((item) => policy.requiredAmr.includes(item));
    if (!matched) {
      return {
        accepted: false,
        mfaVerified: false,
        assuranceMode: "token_claims",
        failureReason: "id_token missing required amr claim",
      };
    }
  } else if (policy.requiredAcr.length === 0 && !hasMfaAmr) {
    return {
      accepted: false,
      mfaVerified: false,
      assuranceMode: "token_claims",
      failureReason: "id_token missing MFA amr claim",
    };
  }

  if (policy.requiredAcr.length > 0) {
    if (!claims.acr || !policy.requiredAcr.includes(claims.acr)) {
      return {
        accepted: false,
        mfaVerified: false,
        assuranceMode: "token_claims",
        failureReason: "id_token missing required acr claim",
      };
    }
  }

  return {
    accepted: true,
    mfaVerified: true,
    assuranceMode: "token_claims",
    failureReason: null,
  };
}

export function buildStepUpAuthParams(
  policy: IdpAssurancePolicy | null,
  requestedMaxAgeSeconds?: number,
): { prompt: string; maxAgeSeconds: number; acrValues?: string } {
  const maxAgeSeconds =
    requestedMaxAgeSeconds && requestedMaxAgeSeconds > 0
      ? requestedMaxAgeSeconds
      : policy?.maxAuthAgeSeconds && policy.maxAuthAgeSeconds > 0
        ? policy.maxAuthAgeSeconds
        : 300;
  const acrValues =
    policy && policy.requiredAcr.length > 0 ? policy.requiredAcr.join(" ") : undefined;
  return {
    prompt: "login",
    maxAgeSeconds,
    ...(acrValues ? { acrValues } : {}),
  };
}
