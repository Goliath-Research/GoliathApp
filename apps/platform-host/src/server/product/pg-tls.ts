import fs from "node:fs";
import type { ConnectionOptions } from "node:tls";

export const DEFAULT_PG_SSLMODE = "verify-full";
export const VERIFYING_PG_SSLMODES = new Set<VerifyingPgSslMode>(["verify-ca", "verify-full"]);

export type VerifyingPgSslMode = "verify-ca" | "verify-full";

export class UnverifiedPortalDatabaseTlsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnverifiedPortalDatabaseTlsError";
  }
}

export function resolveVerifyingSslMode(
  rawMode: string | undefined,
  source: string,
): VerifyingPgSslMode {
  const mode = (rawMode ?? "").trim().toLowerCase() || DEFAULT_PG_SSLMODE;
  if (mode !== "verify-ca" && mode !== "verify-full") {
    throw new UnverifiedPortalDatabaseTlsError(
      `${source} sslmode=${JSON.stringify(mode)} does not verify the PostgreSQL server certificate; ` +
        "use sslmode=verify-full (or verify-ca) with PGSSLROOTCERT or sslrootcert",
    );
  }
  return mode;
}

export function stripSslQueryParams(connString: string): string {
  const url = new URL(connString);
  url.searchParams.delete("sslmode");
  url.searchParams.delete("sslrootcert");
  url.searchParams.delete("ssl");
  return url.toString();
}

export function buildPgSslOptions(opts: {
  sslmode: VerifyingPgSslMode;
  sslrootcert?: string;
}): ConnectionOptions {
  const ssl: ConnectionOptions = {
    rejectUnauthorized: true,
  };

  const rootCertPath = opts.sslrootcert?.trim();
  if (rootCertPath) {
    ssl.ca = fs.readFileSync(rootCertPath, "utf8");
  }

  if (opts.sslmode === "verify-ca") {
    ssl.checkServerIdentity = () => undefined;
  }

  return ssl;
}

export function resolvePortalPgConnection(opts: {
  connString: string;
  sslModeSource: string;
  fallbackSslMode?: string;
  fallbackSslRootCert?: string;
}): {
  connString: string;
  ssl: ConnectionOptions;
  sslmode: VerifyingPgSslMode;
} {
  let url: URL;
  try {
    url = new URL(opts.connString);
  } catch (err) {
    throw new UnverifiedPortalDatabaseTlsError(
      `Invalid PostgreSQL connection string for ${opts.sslModeSource}: ${(err as Error).message}`,
    );
  }

  const querySsl = url.searchParams.get("ssl")?.trim().toLowerCase();
  if (querySsl && ["0", "false", "off", "no-verify", "allow"].includes(querySsl)) {
    throw new UnverifiedPortalDatabaseTlsError(
      `${opts.sslModeSource} connection string sets ssl=${JSON.stringify(querySsl)}, which weakens or disables TLS`,
    );
  }

  const queryMode = url.searchParams.get("sslmode") ?? undefined;
  const queryRootCert = url.searchParams.get("sslrootcert") ?? undefined;

  const sslmode = resolveVerifyingSslMode(
    queryMode ?? opts.fallbackSslMode,
    queryMode ? `${opts.sslModeSource} URL` : opts.sslModeSource,
  );
  const sslrootcert = queryRootCert?.trim() || opts.fallbackSslRootCert?.trim() || undefined;

  return {
    connString: stripSslQueryParams(opts.connString),
    ssl: buildPgSslOptions({ sslmode, sslrootcert }),
    sslmode,
  };
}
