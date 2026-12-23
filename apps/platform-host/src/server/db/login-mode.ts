import { isProductionEnvironment } from "../crypto/key-provider";

/**
 * Database login policy for the platform host (mirrors goliath_app.security.db_credentials).
 *
 * ``GOLIATH_DB_CREDENTIAL_ROLE`` set -> every pool connects with a short-lived login issued
 * by OpenBao's database secrets engine (``<mount>/creds/<role>``). Unset -> the static
 * development login (``GOLIATH_PORTAL_PASSWORD`` / ``PGPASSWORD``), unless
 * ``GOLIATH_REQUIRE_ISSUED_DB_LOGIN=1``, which fails closed instead.
 */
export class DatabaseLoginPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseLoginPolicyError";
  }
}

export type OpenBaoDbAuth = "approle" | "token";

export type OpenBaoDbConfig = {
  addr: string;
  caCertFile?: string;
  clientCertFile?: string;
  clientKeyFile?: string;
  namespace?: string;
  auth: OpenBaoDbAuth;
  roleId?: string;
  roleIdFile?: string;
  secretIdFile?: string;
  approleMount: string;
  tokenFile?: string;
  databaseMount: string;
  timeoutMs: number;
};

export type DatabaseLoginMode =
  | { kind: "static" }
  | { kind: "issued"; role: string; openbao: OpenBaoDbConfig };

const ROLE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const MOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

function truthy(value: string | undefined): boolean {
  return ["1", "true", "yes"].includes((value ?? "").trim().toLowerCase());
}

function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "::1" || /^127\./.test(h);
}

export function issuedDatabaseLoginRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return truthy(env.GOLIATH_REQUIRE_ISSUED_DB_LOGIN);
}

export function openBaoDbConfigFromEnv(env: NodeJS.ProcessEnv = process.env): OpenBaoDbConfig {
  const get = (name: string) => (env[name] ?? "").trim() || undefined;
  const addr = get("GOLIATH_OPENBAO_ADDR")?.replace(/\/+$/, "");
  if (!addr) {
    throw new DatabaseLoginPolicyError("GOLIATH_DB_CREDENTIAL_ROLE needs GOLIATH_OPENBAO_ADDR");
  }
  let url: URL;
  try {
    url = new URL(addr);
  } catch {
    throw new DatabaseLoginPolicyError("GOLIATH_OPENBAO_ADDR is not a valid URL");
  }
  if (url.protocol === "http:") {
    if (!truthy(env.GOLIATH_OPENBAO_ALLOW_INSECURE_HTTP)) {
      throw new DatabaseLoginPolicyError("GOLIATH_OPENBAO_ADDR must use https://");
    }
    if (isProductionEnvironment(env)) {
      throw new DatabaseLoginPolicyError("OpenBao over plain http is refused in production");
    }
    if (!isLoopbackHost(url.hostname)) {
      throw new DatabaseLoginPolicyError("plain-http OpenBao is only allowed on a loopback address");
    }
  } else if (url.protocol !== "https:") {
    throw new DatabaseLoginPolicyError("GOLIATH_OPENBAO_ADDR must use https://");
  }
  const auth = (get("GOLIATH_OPENBAO_AUTH") ?? "approle").toLowerCase();
  if (auth !== "approle" && auth !== "token") {
    throw new DatabaseLoginPolicyError("GOLIATH_OPENBAO_AUTH must be approle or token");
  }
  const roleId = get("GOLIATH_OPENBAO_ROLE_ID");
  const roleIdFile = get("GOLIATH_OPENBAO_ROLE_ID_FILE");
  const secretIdFile = get("GOLIATH_OPENBAO_SECRET_ID_FILE");
  const tokenFile = get("GOLIATH_OPENBAO_TOKEN_FILE");
  if (auth === "approle" && !((roleId || roleIdFile) && secretIdFile)) {
    throw new DatabaseLoginPolicyError(
      "AppRole auth needs GOLIATH_OPENBAO_ROLE_ID and GOLIATH_OPENBAO_SECRET_ID_FILE (or GOLIATH_OPENBAO_ROLE_ID_FILE)",
    );
  }
  if (auth === "token" && !tokenFile) {
    throw new DatabaseLoginPolicyError("token auth needs GOLIATH_OPENBAO_TOKEN_FILE");
  }
  const approleMount = get("GOLIATH_OPENBAO_APPROLE_MOUNT") ?? "approle";
  const databaseMount = get("GOLIATH_OPENBAO_DATABASE_MOUNT") ?? "database";
  for (const [name, value] of [
    ["GOLIATH_OPENBAO_APPROLE_MOUNT", approleMount],
    ["GOLIATH_OPENBAO_DATABASE_MOUNT", databaseMount],
  ] as const) {
    if (!MOUNT_RE.test(value)) throw new DatabaseLoginPolicyError(`${name} is not a valid mount name`);
  }
  const clientCertFile = get("GOLIATH_OPENBAO_CLIENT_CERT");
  const clientKeyFile = get("GOLIATH_OPENBAO_CLIENT_KEY");
  if (Boolean(clientCertFile) !== Boolean(clientKeyFile)) {
    throw new DatabaseLoginPolicyError(
      "mTLS requires both GOLIATH_OPENBAO_CLIENT_CERT and GOLIATH_OPENBAO_CLIENT_KEY",
    );
  }
  return {
    addr,
    caCertFile: get("GOLIATH_OPENBAO_CACERT"),
    clientCertFile,
    clientKeyFile,
    namespace: get("GOLIATH_OPENBAO_NAMESPACE"),
    auth,
    roleId,
    roleIdFile,
    secretIdFile,
    approleMount,
    tokenFile,
    databaseMount,
    timeoutMs: 10_000,
  };
}

/** Resolve (and validate) how the platform host logs into PostgreSQL. Throws to fail closed. */
export function resolveDatabaseLoginMode(env: NodeJS.ProcessEnv = process.env): DatabaseLoginMode {
  const role = (env.GOLIATH_DB_CREDENTIAL_ROLE ?? "").trim();
  if (!role) {
    if (issuedDatabaseLoginRequired(env)) {
      throw new DatabaseLoginPolicyError(
        "GOLIATH_REQUIRE_ISSUED_DB_LOGIN is set but GOLIATH_DB_CREDENTIAL_ROLE is not; " +
          "refusing to fall back to a static database password",
      );
    }
    return { kind: "static" };
  }
  if (!ROLE_RE.test(role)) {
    throw new DatabaseLoginPolicyError("GOLIATH_DB_CREDENTIAL_ROLE is not a valid role name");
  }
  return { kind: "issued", role, openbao: openBaoDbConfigFromEnv(env) };
}
