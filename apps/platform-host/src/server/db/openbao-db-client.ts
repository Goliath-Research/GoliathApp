import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { inspect } from "node:util";
import type { OpenBaoDbConfig } from "./login-mode";

/** Raised for any OpenBao failure. Messages never carry tokens, secret ids or passwords. */
export class OpenBaoDbError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpenBaoDbError";
  }
}

export type OpenBaoTransport = (req: {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}) => Promise<{ status: number; text: string }>;

const REDACTED = "[redacted]";

/**
 * One short-lived PostgreSQL login issued by OpenBao. The password and the AppRole token
 * that owns the lease are held in private fields and never serialised or inspected.
 */
export class IssuedDatabaseLogin {
  readonly #password: string;
  readonly #ownerToken: string | null;
  #revoked = false;

  constructor(
    readonly username: string,
    password: string,
    readonly leaseId: string,
    /** Effective lifetime: min(lease_duration, AppRole token time left). */
    readonly leaseDurationSeconds: number,
    readonly issuedAtMs: number,
    ownerToken: string | null,
  ) {
    this.#password = password;
    this.#ownerToken = ownerToken;
  }

  get password(): string {
    return this.#password;
  }

  get expiresAtMs(): number {
    return this.issuedAtMs + this.leaseDurationSeconds * 1000;
  }

  get revoked(): boolean {
    return this.#revoked;
  }

  /** @internal used by OpenBaoDbClient.revoke */
  takeOwnerToken(): string | null {
    if (this.#revoked) return null;
    this.#revoked = true;
    return this.#ownerToken;
  }

  toJSON(): Record<string, unknown> {
    return { username: this.username, password: REDACTED, leaseDurationSeconds: this.leaseDurationSeconds };
  }

  [inspect.custom](): string {
    return `IssuedDatabaseLogin { username: ${this.username}, password: ${REDACTED} }`;
  }
}

function readSecretFile(file: string, what: string): string {
  let value = "";
  try {
    value = fs.readFileSync(file, "utf8").trim();
  } catch {
    throw new OpenBaoDbError(`${what} file is not readable`);
  }
  if (!value) throw new OpenBaoDbError(`${what} file is empty`);
  return value;
}

function nodeTransport(config: OpenBaoDbConfig): OpenBaoTransport {
  // Strict TLS: rejectUnauthorized is never relaxed; a configured CA replaces the system roots.
  const ca = config.caCertFile ? fs.readFileSync(config.caCertFile, "utf8") : undefined;
  const cert = config.clientCertFile ? fs.readFileSync(config.clientCertFile, "utf8") : undefined;
  const key = config.clientKeyFile ? fs.readFileSync(config.clientKeyFile, "utf8") : undefined;
  return ({ method, url, headers, body }) =>
    new Promise((resolve, reject) => {
      const isHttps = url.startsWith("https://");
      const opts: https.RequestOptions = { method, headers, timeout: config.timeoutMs };
      if (isHttps) {
        opts.ca = ca;
        if (cert && key) {
          opts.cert = cert;
          opts.key = key;
        }
        opts.rejectUnauthorized = true;
      }
      const req = (isHttps ? https : http).request(url, opts, (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (data += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: data }));
        res.on("error", (err) => reject(err));
      });
      req.on("timeout", () => req.destroy(new OpenBaoDbError("OpenBao request timed out")));
      req.on("error", (err: NodeJS.ErrnoException) =>
        reject(err instanceof OpenBaoDbError ? err : new OpenBaoDbError(`OpenBao is unreachable (${err.code ?? "error"})`)),
      );
      if (body !== undefined) req.write(body);
      req.end();
    });
}

/**
 * Minimal OpenBao client for database logins (port of goliath_app.security.openbao,
 * including GoliathApp #159): every login is issued right after a fresh AppRole login,
 * and its lifetime is capped to what that token has left, because the database lease is
 * a child of the token and dies with it.
 */
export class OpenBaoDbClient {
  private readonly transport: OpenBaoTransport;
  private readonly now: () => number;
  private readonly secrets = new Set<string>();

  constructor(
    private readonly config: OpenBaoDbConfig,
    opts: { transport?: OpenBaoTransport; now?: () => number } = {},
  ) {
    this.transport = opts.transport ?? nodeTransport(config);
    this.now = opts.now ?? Date.now;
  }

  get authMethod(): string {
    return this.config.auth;
  }

  private redact(text: string): string {
    let out = text;
    for (const s of this.secrets) {
      if (s) out = out.split(s).join(REDACTED);
    }
    return out;
  }

  private async raw(method: string, path: string, body: unknown, token: string | null) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers["X-Vault-Token"] = token;
    if (this.config.namespace) headers["X-Vault-Namespace"] = this.config.namespace;
    const res = await this.transport({
      method,
      url: `${this.config.addr}/v1/${path}`,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let doc: Record<string, any> = {};
    try {
      doc = res.text ? (JSON.parse(res.text) as Record<string, any>) : {};
    } catch {
      doc = {};
    }
    return { status: res.status, doc };
  }

  private fail(what: string, status: number, doc: Record<string, any>): never {
    const errors = Array.isArray(doc?.errors) ? doc.errors.map(String).join("; ").slice(0, 200) : "";
    throw new OpenBaoDbError(this.redact(`OpenBao ${what} failed (HTTP ${status})${errors ? `: ${errors}` : ""}`));
  }

  /** Fresh login: returns the token and its absolute expiry (Infinity for a non-expiring token). */
  private async login(): Promise<{ token: string; expiresAtMs: number; owned: boolean }> {
    if (this.config.auth === "token") {
      const token = readSecretFile(String(this.config.tokenFile), "OpenBao token");
      this.secrets.add(token);
      const { status, doc } = await this.raw("GET", "auth/token/lookup-self", undefined, token);
      if (status !== 200) this.fail("token lookup", status, doc);
      const ttl = Number(doc?.data?.ttl ?? 0);
      return { token, expiresAtMs: ttl > 0 ? this.now() + ttl * 1000 : Number.POSITIVE_INFINITY, owned: false };
    }
    const roleId = this.config.roleId ?? readSecretFile(String(this.config.roleIdFile), "OpenBao AppRole role id");
    const secretId = readSecretFile(String(this.config.secretIdFile), "OpenBao AppRole secret id");
    this.secrets.add(secretId);
    const startedAt = this.now();
    const { status, doc } = await this.raw(
      "POST",
      `auth/${this.config.approleMount}/login`,
      { role_id: roleId, secret_id: secretId },
      null,
    );
    const token = doc?.auth?.client_token;
    if (status !== 200 || !token) this.fail("AppRole login", status, doc);
    this.secrets.add(String(token));
    const leaseSeconds = Number(doc.auth.lease_duration ?? 0);
    return {
      token: String(token),
      expiresAtMs: leaseSeconds > 0 ? startedAt + leaseSeconds * 1000 : Number.POSITIVE_INFINITY,
      owned: true,
    };
  }

  /** Fresh AppRole login, then ``<mount>/creds/<role>``, lifetime capped to the token's. */
  async issueDatabaseLogin(role: string): Promise<IssuedDatabaseLogin> {
    const session = await this.login();
    const path = `${this.config.databaseMount}/creds/${encodeURIComponent(role)}`;
    const { status, doc } = await this.raw("GET", path, undefined, session.token);
    if (status !== 200) {
      if (session.owned) await this.revokeToken(session.token);
      this.fail(`read ${this.config.databaseMount}/creds/${role}`, status, doc);
    }
    const username = doc?.data?.username;
    const password = doc?.data?.password;
    const leaseId = doc?.lease_id;
    if (password) this.secrets.add(String(password));
    if (!username || !password || !leaseId) {
      if (session.owned) await this.revokeToken(session.token);
      throw new OpenBaoDbError(`OpenBao returned no database credential for role ${role}`);
    }
    const issuedAt = this.now();
    let seconds = Math.floor(Number(doc.lease_duration ?? 0));
    const tokenLeft = session.expiresAtMs - issuedAt;
    if (Number.isFinite(tokenLeft)) {
      seconds = Math.max(0, Math.min(seconds, Math.floor(tokenLeft / 1000)));
    }
    const login = new IssuedDatabaseLogin(
      String(username),
      String(password),
      String(leaseId),
      seconds,
      issuedAt,
      session.owned ? session.token : null,
    );
    if (seconds <= 0) {
      await this.revoke(login);
      throw new OpenBaoDbError(`OpenBao issued a database login for role ${role} with no usable lifetime`);
    }
    return login;
  }

  /**
   * Revoke a login. AppRole: revoke the token that owns it (``auth/token/revoke-self``,
   * allowed by the default policy), which revokes the child lease and drops the role.
   * Token auth: the scoped token is shared, so revoke only the lease.
   */
  async revoke(login: IssuedDatabaseLogin): Promise<void> {
    if (login.revoked) return;
    const ownerToken = login.takeOwnerToken();
    try {
      if (ownerToken) {
        await this.revokeToken(ownerToken);
        return;
      }
      const token = readSecretFile(String(this.config.tokenFile), "OpenBao token");
      const { status, doc } = await this.raw("PUT", "sys/leases/revoke", { lease_id: login.leaseId }, token);
      if (status !== 200 && status !== 204) this.fail("lease revoke", status, doc);
    } finally {
      this.secrets.delete(login.password);
    }
  }

  private async revokeToken(token: string): Promise<void> {
    const { status, doc } = await this.raw("POST", "auth/token/revoke-self", {}, token);
    this.secrets.delete(token);
    if (status !== 200 && status !== 204) this.fail("token revoke", status, doc);
  }
}
