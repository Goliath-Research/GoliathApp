import type { ConnectionOptions } from "node:tls";
import type { PlatformProductDatabaseEnv, PlatformProductDefinition } from "./types";
import {
  DEFAULT_PG_SSLMODE,
  resolvePortalPgConnection,
  type VerifyingPgSslMode,
} from "./pg-tls";
import { defaultGoliathAppProduct } from "./database-env";
import { getPlatformProductRegistry } from "./registry";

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

export function resolvePortalBridgeConfigForProduct(
  product: PlatformProductDefinition,
): { connString: string; ssl: ConnectionOptions; sslmode: VerifyingPgSslMode } | null {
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
    return resolvePortalPgConnection({
      connString: override,
      sslModeSource: db.portalDbEnv,
      fallbackSslMode,
      fallbackSslRootCert,
    });
  }

  const host = readWithFallback(db.hostEnv, isDefaultApp ? ["POSTGRES_HOST"] : []);
  const port = readWithFallback(db.portEnv, isDefaultApp ? ["POSTGRES_PORT"] : []) ?? "5432";
  const database = readWithFallback(db.databaseEnv, isDefaultApp ? ["POSTGRES_DB"] : []);
  const user = readWithFallback(db.userEnv, []) ?? "goliath_portal";
  const password = readWithFallback(db.passwordEnv, isDefaultApp ? ["PGPASSWORD", "POSTGRES_PASSWORD"] : []);

  if (!host || !database || !password) {
    return null;
  }

  const encodedUser = encodeURIComponent(user);
  const encodedPassword = encodeURIComponent(password);
  const rawConnString = `postgresql://${encodedUser}:${encodedPassword}@${host}:${port}/${database}`;
  return resolvePortalPgConnection({
    connString: rawConnString,
    sslModeSource: db.sslModeEnv,
    fallbackSslMode,
    fallbackSslRootCert,
  });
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
