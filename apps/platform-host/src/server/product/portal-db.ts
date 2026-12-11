import type { ConnectionOptions } from "node:tls";
import type { PlatformProductDatabaseEnv, PlatformProductDefinition } from "./types";
import {
  DEFAULT_PG_SSLMODE,
  resolvePortalPgConnection,
  type VerifyingPgSslMode,
} from "./pg-tls";
import { defaultGoliathAppProduct } from "./database-env";
import { getPlatformProductRegistry } from "./registry";
import { resolveDatabaseLoginMode } from "../db/login-mode";

function envValue(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v || undefined;
}

function readWithFallback(primary: string, fallbacks: string[]): string | undefined {
  for (const key of [primary, ...fallbacks]) {
    const v = envValue(key);
    if (v) return v;
  }
  return undefined;
}

export type PortalDbCredentialSource = "static" | "issued";

/** Drop any user/password from a libpq URL (issued logins supply their own). */
export function stripUrlCredentials(connString: string): string {
  const url = new URL(connString);
  url.username = "";
  url.password = "";
  return url.toString();
}

/**
 * Connection target for a product. ``credentials`` defaults to the platform login policy:
 * ``issued`` (GOLIATH_DB_CREDENTIAL_ROLE set) ignores every static password and returns a
 * credential-free URL; ``static`` keeps the development password workflow. A
 * GOLIATH_REQUIRE_ISSUED_DB_LOGIN=1 host without a role throws instead of using a password.
 */
export function resolvePortalBridgeConfigForProduct(
  product: PlatformProductDefinition,
  credentials: PortalDbCredentialSource = resolveDatabaseLoginMode().kind,
): {
  connString: string;
  ssl: ConnectionOptions;
  sslmode: VerifyingPgSslMode;
  credentials: PortalDbCredentialSource;
} | null {
  const db: PlatformProductDatabaseEnv = product.database;
  const fallbackSslMode = readWithFallback(db.sslModeEnv, []) ?? DEFAULT_PG_SSLMODE;
  const isDefaultApp =
    product.id === defaultGoliathAppProduct().id &&
    db.portalDbEnv === defaultGoliathAppProduct().database.portalDbEnv;
  const sslRootCertEnv = db.sslRootCertEnv ?? "PGSSLROOTCERT";
  const fallbackSslRootCert = readWithFallback(
    sslRootCertEnv,
    isDefaultApp && sslRootCertEnv !== "PGSSLROOTCERT" ? ["PGSSLROOTCERT"] : [],
  );

  const override = envValue(db.portalDbEnv);
  if (override) {
    const resolved = resolvePortalPgConnection({
      connString: override,
      sslModeSource: db.portalDbEnv,
      fallbackSslMode,
      fallbackSslRootCert,
    });
    return credentials === "issued"
      ? { ...resolved, connString: stripUrlCredentials(resolved.connString), credentials }
      : { ...resolved, credentials };
  }

  const host = readWithFallback(db.hostEnv, isDefaultApp ? ["POSTGRES_HOST"] : []);
  const port = readWithFallback(db.portEnv, isDefaultApp ? ["POSTGRES_PORT"] : []) ?? "5432";
  const database = readWithFallback(db.databaseEnv, isDefaultApp ? ["POSTGRES_DB"] : []);
  if (!host || !database) {
    return null;
  }
  if (credentials === "issued") {
    const resolved = resolvePortalPgConnection({
      connString: `postgresql://${host}:${port}/${database}`,
      sslModeSource: db.sslModeEnv,
      fallbackSslMode,
      fallbackSslRootCert,
    });
    return { ...resolved, credentials };
  }

  const user = readWithFallback(db.userEnv, []) ?? "goliath_portal";
  const password = readWithFallback(db.passwordEnv, isDefaultApp ? ["PGPASSWORD", "POSTGRES_PASSWORD"] : []);
  if (!password) {
    return null;
  }

  const encodedUser = encodeURIComponent(user);
  const encodedPassword = encodeURIComponent(password);
  const rawConnString = `postgresql://${encodedUser}:${encodedPassword}@${host}:${port}/${database}`;
  const resolved = resolvePortalPgConnection({
    connString: rawConnString,
    sslModeSource: db.sslModeEnv,
    fallbackSslMode,
    fallbackSslRootCert,
  });
  return { ...resolved, credentials };
}

export function isAnyProductBridgeConfigured(): boolean {
  const registry = getPlatformProductRegistry();
  for (const product of registry.products) {
    if (resolvePortalBridgeConfigForProduct(product) !== null) {
      return true;
    }
  }
  return false;
}
