import fs from "node:fs";
import https from "node:https";
import {
  DestroyedKeyError,
  isProductionEnvironment,
  type KeyProvider,
  KeyProviderSecurityError,
  type WrappedKeyResult,
} from "./key-provider";

/** OpenBao Transit KeyProvider (platform/OpenBaoKeyProvider): the KEK never leaves OpenBao. */
export type OpenBaoKeyProviderConfig = {
  addr: string;
  transitMount?: string;
  transitKey?: string;
  namespace?: string;
  /** AppRole: role id (or roleIdFile) plus a file holding the secret id. */
  roleId?: string;
  roleIdFile?: string;
  secretIdFile?: string;
  /** Or a file holding a scoped token. */
  tokenFile?: string;
  caCertFile?: string;
  clientCertFile?: string;
  clientKeyFile?: string;
  fetchImpl?: typeof fetch;
};

const CIPHERTEXT_PREFIX = "vault:v";

export function ciphertextVersion(ciphertext: string): string {
  if (!ciphertext.startsWith(CIPHERTEXT_PREFIX)) {
    throw new KeyProviderSecurityError("not an OpenBao Transit ciphertext");
  }
  return `v${ciphertext.slice(CIPHERTEXT_PREFIX.length).split(":", 1)[0]}`;
}

function readSecretFile(file: string, what: string): string {
  const value = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
  if (!value) {
    throw new KeyProviderSecurityError(`${what} file is missing or empty`);
  }
  return value;
}

export class OpenBaoTransitKeyProvider implements KeyProvider {
  readonly providerKind = "openbao" as const;
  private token: string | null = null;
  private tokenExpiresAt = 0;
  private latestVersion: string | null = null;
  private destroyedIds = new Set<string>();
  private readonly mount: string;
  private readonly key: string;
  private readonly ca: string | undefined;
  private readonly clientCert: string | undefined;
  private readonly clientKey: string | undefined;

  constructor(private readonly config: OpenBaoKeyProviderConfig) {
    const addr = config.addr.trim();
    if (!addr.startsWith("https://")) {
      throw new KeyProviderSecurityError("OpenBao address must use https://");
    }
    if (!config.tokenFile && !((config.roleId || config.roleIdFile) && config.secretIdFile)) {
      throw new KeyProviderSecurityError("OpenBao needs AppRole (roleId/roleIdFile + secretIdFile) or a tokenFile");
    }
    if (Boolean(config.clientCertFile) !== Boolean(config.clientKeyFile)) {
      throw new KeyProviderSecurityError(
        "mTLS requires both GOLIATH_OPENBAO_CLIENT_CERT and GOLIATH_OPENBAO_CLIENT_KEY",
      );
    }
    this.mount = (config.transitMount ?? "transit").replace(/^\/+|\/+$/g, "");
    this.key = config.transitKey ?? "goliath-kek";
    this.ca = config.caCertFile ? fs.readFileSync(config.caCertFile, "utf8") : undefined;
    this.clientCert = config.clientCertFile ? fs.readFileSync(config.clientCertFile, "utf8") : undefined;
    this.clientKey = config.clientKeyFile ? fs.readFileSync(config.clientKeyFile, "utf8") : undefined;
  }

  private async raw(method: string, path: string, body: unknown, token: string | null) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers["X-Vault-Token"] = token;
    if (this.config.namespace) headers["X-Vault-Namespace"] = this.config.namespace;
    const url = `${this.config.addr.replace(/\/+$/, "")}/v1/${path}`;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    let status: number;
    let text: string;
    if (this.config.fetchImpl) {
      const res = await this.config.fetchImpl(url, { method, headers, body: payload });
      status = res.status;
      text = await res.text();
    } else {
      ({ status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
        const req = https.request(
          url,
          {
            method,
            headers,
            ca: this.ca,
            cert: this.clientCert,
            key: this.clientKey,
            rejectUnauthorized: true,
            timeout: 10_000,
          },
          (res) => {
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (data += chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, text: data }));
        });
        req.on("timeout", () => req.destroy(new KeyProviderSecurityError("OpenBao request timed out")));
        req.on("error", reject);
        if (payload) req.write(payload);
        req.end();
      }));
    }
    return { status, doc: (text ? JSON.parse(text) : {}) as Record<string, any> };
  }

  private async login(): Promise<string> {
    if (this.token && Date.now() < this.tokenExpiresAt - 60_000) {
      return this.token;
    }
    if (this.config.tokenFile) {
      this.token = readSecretFile(this.config.tokenFile, "OpenBao token");
      this.tokenExpiresAt = Number.POSITIVE_INFINITY;
      return this.token;
    }
    const roleId = this.config.roleId ?? readSecretFile(String(this.config.roleIdFile), "OpenBao AppRole role id");
    const secretId = readSecretFile(String(this.config.secretIdFile), "OpenBao AppRole secret id");
    const { status, doc } = await this.raw("POST", "auth/approle/login", { role_id: roleId, secret_id: secretId }, null);
    const token = doc?.auth?.client_token;
    if (status !== 200 || !token) {
      throw new KeyProviderSecurityError(`OpenBao AppRole login failed (HTTP ${status})`);
    }
    this.token = String(token);
    this.tokenExpiresAt = Date.now() + Number(doc.auth.lease_duration ?? 0) * 1000;
    return this.token;
  }

  private async request(method: string, path: string, body?: unknown): Promise<Record<string, any>> {
    let { status, doc } = await this.raw(method, path, body, await this.login());
    if (status === 403 && !this.config.tokenFile) {
      this.token = null;
      ({ status, doc } = await this.raw(method, path, body, await this.login()));
    }
    if (status !== 200 && status !== 204) {
      const errors = Array.isArray(doc?.errors) ? doc.errors.join("; ").slice(0, 300) : "";
      throw new KeyProviderSecurityError(`OpenBao ${method} ${path} failed (HTTP ${status})${errors ? `: ${errors}` : ""}`);
    }
    return doc;
  }

  /** Cached latest Transit version; refresh with refreshKekVersion() after rotation elsewhere. */
  activeKekVersion(): string {
    if (!this.latestVersion) {
      throw new KeyProviderSecurityError("call refreshKekVersion() before activeKekVersion()");
    }
    return this.latestVersion;
  }

  async refreshKekVersion(): Promise<string> {
    const doc = await this.request("GET", `${this.mount}/keys/${this.key}`);
    this.latestVersion = `v${Number(doc.data.latest_version)}`;
    return this.latestVersion;
  }

  async wrapKey(dataKeyBytes: Buffer, aad: Buffer = Buffer.alloc(0)): Promise<WrappedKeyResult> {
    const body: Record<string, string> = { plaintext: dataKeyBytes.toString("base64") };
    if (aad.length > 0) body.associated_data = aad.toString("base64");
    const doc = await this.request("POST", `${this.mount}/encrypt/${this.key}`, body);
    const ciphertext = String(doc.data.ciphertext);
    const version = ciphertextVersion(ciphertext);
    this.latestVersion = version;
    return { wrappedKeyB64: ciphertext, kekVersion: version };
  }

  async unwrapKey(wrappedKeyB64: string, kekVersion: string, dataKeyId?: string, aad: Buffer = Buffer.alloc(0)): Promise<Buffer> {
    if (dataKeyId && this.destroyedIds.has(dataKeyId)) {
      throw new DestroyedKeyError(`Data key ${dataKeyId} has been destroyed`);
    }
    if (!wrappedKeyB64) {
      throw new DestroyedKeyError("Wrapped key material is empty or destroyed");
    }
    if (ciphertextVersion(wrappedKeyB64) !== kekVersion) {
      throw new KeyProviderSecurityError("kek_version does not match the wrapped key");
    }
    const body: Record<string, string> = { ciphertext: wrappedKeyB64 };
    if (aad.length > 0) body.associated_data = aad.toString("base64");
    const doc = await this.request("POST", `${this.mount}/decrypt/${this.key}`, body);
    return Buffer.from(String(doc.data.plaintext), "base64");
  }

  async rewrapKey(wrappedKeyB64: string, kekVersion: string, dataKeyId?: string, aad: Buffer = Buffer.alloc(0)): Promise<WrappedKeyResult> {
    if (aad.length > 0) {
      return this.wrapKey(await this.unwrapKey(wrappedKeyB64, kekVersion, dataKeyId, aad), aad);
    }
    if (ciphertextVersion(wrappedKeyB64) !== kekVersion) {
      throw new KeyProviderSecurityError("kek_version does not match the wrapped key");
    }
    const doc = await this.request("POST", `${this.mount}/rewrap/${this.key}`, { ciphertext: wrappedKeyB64 });
    const ciphertext = String(doc.data.ciphertext);
    return { wrappedKeyB64: ciphertext, kekVersion: ciphertextVersion(ciphertext) };
  }

  async rotateKek(): Promise<string> {
    await this.request("POST", `${this.mount}/keys/${this.key}/rotate`, {});
    return this.refreshKekVersion();
  }

  async destroyKey(dataKeyId: string): Promise<void> {
    this.destroyedIds.add(dataKeyId);
  }
}

export function openBaoKeyProviderFromEnv(env: NodeJS.ProcessEnv = process.env): OpenBaoTransitKeyProvider {
  const get = (name: string) => (env[name] ?? "").trim() || undefined;
  const addr = get("GOLIATH_OPENBAO_ADDR");
  if (!addr) {
    throw new KeyProviderSecurityError("GOLIATH_OPENBAO_ADDR is required for the openbao provider");
  }
  if (isProductionEnvironment(env) && !addr.startsWith("https://")) {
    throw new KeyProviderSecurityError("OpenBao address must use https:// in production");
  }
  return new OpenBaoTransitKeyProvider({
    addr,
    namespace: get("GOLIATH_OPENBAO_NAMESPACE"),
    transitMount: get("GOLIATH_OPENBAO_TRANSIT_MOUNT"),
    transitKey: get("GOLIATH_OPENBAO_TRANSIT_KEY"),
    roleId: get("GOLIATH_OPENBAO_ROLE_ID"),
    roleIdFile: get("GOLIATH_OPENBAO_ROLE_ID_FILE"),
    secretIdFile: get("GOLIATH_OPENBAO_SECRET_ID_FILE"),
    tokenFile: get("GOLIATH_OPENBAO_TOKEN_FILE"),
    caCertFile: get("GOLIATH_OPENBAO_CACERT"),
    clientCertFile: get("GOLIATH_OPENBAO_CLIENT_CERT"),
    clientKeyFile: get("GOLIATH_OPENBAO_CLIENT_KEY"),
  });
}
