export const CSP_HEADER_REPORT_ONLY = "Content-Security-Policy-Report-Only";
export const CSP_HEADER_ENFORCE = "Content-Security-Policy";

export type SecurityHeadersOptions = {
  pathname: string;
  nonce?: string;
  isProduction?: boolean;
  enforceCsp?: boolean;
};

export function createCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function buildContentSecurityPolicy(nonce: string, isProduction: boolean): string {
  const scriptSrc = isProduction
    ? `script-src 'self' 'nonce-${nonce}'`
    : `script-src 'self' 'nonce-${nonce}' 'unsafe-eval'`;

  return [
    "default-src 'self'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "form-action 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
  ].join("; ");
}

export function isSensitiveNoStorePath(pathname: string): boolean {
  return (
    pathname === "/app" ||
    pathname.startsWith("/app/") ||
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/login"
  );
}

export function buildBaselineSecurityHeaders(isProduction: boolean): Array<{ key: string; value: string }> {
  const headers: Array<{ key: string; value: string }> = [
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    {
      key: "Permissions-Policy",
      value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    },
  ];
  if (isProduction) {
    headers.push({
      key: "Strict-Transport-Security",
      value: "max-age=63072000; includeSubDomains",
    });
  }
  return headers;
}

export function buildSecurityHeaders(options: SecurityHeadersOptions): Record<string, string> {
  const isProduction = options.isProduction ?? process.env.NODE_ENV === "production";
  const cspEnv = process.env.GOLIATH_PLATFORM_HOST_CSP_ENFORCE;
  // Enforce CSP by default in production; allow explicit "0" opt-out only if needed.
  const enforceCsp =
    options.enforceCsp ?? (cspEnv !== undefined ? cspEnv === "1" : isProduction);
  const nonce = options.nonce ?? createCspNonce();

  const result: Record<string, string> = {};
  for (const { key, value } of buildBaselineSecurityHeaders(isProduction)) {
    result[key] = value;
  }

  const cspHeader = enforceCsp ? CSP_HEADER_ENFORCE : CSP_HEADER_REPORT_ONLY;
  result[cspHeader] = buildContentSecurityPolicy(nonce, isProduction);

  if (isSensitiveNoStorePath(options.pathname)) {
    result["Cache-Control"] = "no-store, no-cache, must-revalidate, private";
    result["Pragma"] = "no-cache";
  }

  return result;
}
