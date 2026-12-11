import { Pool as PgPool } from "pg";
import { IssuedDatabaseLogins } from "./issued-logins";
import { resolveDatabaseLoginMode, type DatabaseLoginMode } from "./login-mode";
import { OpenBaoDbClient } from "./openbao-db-client";
import { PortalPoolManager } from "./pool-manager";

/**
 * Process-wide pool manager. Kept on globalThis because Next.js bundles instrumentation and
 * route handlers separately; both must share one set of pools and one issued login.
 */
const KEY = Symbol.for("goliath.platformHost.portalPoolManager");

type Holder = { manager: PortalPoolManager; mode: DatabaseLoginMode["kind"]; signalsInstalled?: boolean };

function holder(): { [KEY]?: Holder } {
  return globalThis as unknown as { [KEY]?: Holder };
}

export function buildPortalPoolManager(env: NodeJS.ProcessEnv = process.env): {
  manager: PortalPoolManager;
  mode: DatabaseLoginMode["kind"];
} {
  const mode = resolveDatabaseLoginMode(env);
  const createPool = (config: ConstructorParameters<typeof PgPool>[0]) => new PgPool(config);
  if (mode.kind === "static") {
    return { manager: new PortalPoolManager(null, { createPool }), mode: "static" };
  }
  const logins = new IssuedDatabaseLogins(new OpenBaoDbClient(mode.openbao), mode.role);
  return { manager: new PortalPoolManager(logins, { createPool }), mode: "issued" };
}

export function getPortalPoolManager(): PortalPoolManager {
  const g = holder();
  if (!g[KEY]) {
    g[KEY] = buildPortalPoolManager();
  }
  return g[KEY].manager;
}

/** @internal tests only */
export function resetPortalPoolManagerForTests(): void {
  delete holder()[KEY];
}

/**
 * Startup check (instrumentation): validate the login policy and, with issued logins,
 * obtain the first login so a host that cannot reach OpenBao fails closed at boot.
 */
export async function initPortalDatabaseLogins(env: NodeJS.ProcessEnv = process.env): Promise<DatabaseLoginMode["kind"]> {
  const mode = resolveDatabaseLoginMode(env);
  if (mode.kind === "issued") {
    const manager = getPortalPoolManager();
    await manager.warmUp();
    console.info(`[platform-host] database logins are issued by OpenBao (role ${mode.role})`);
  }
  installShutdownHooks();
  return mode.kind;
}

function installShutdownHooks(): void {
  const g = holder();
  const h = g[KEY];
  if (!h || h.signalsInstalled) return;
  h.signalsInstalled = true;
  const onSignal = () => {
    // Best effort: Next.js exits once its own server has drained; logins left behind
    // still expire on their OpenBao schedule.
    void h.manager.shutdown(5_000).catch(() => undefined);
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
}
