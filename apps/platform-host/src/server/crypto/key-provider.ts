import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs";

/** Built-in kinds plus any kind a deployment registers (see key-provider-registry.ts). */
export type ProviderKind = "local" | "openbao" | "azure_key_vault" | (string & {});

export type WrappedKeyResult = {
  wrappedKeyB64: string;
  kekVersion: string;
};

export class KeyProviderSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeyProviderSecurityError";
  }
}

export class DestroyedKeyError extends KeyProviderSecurityError {
  constructor(message: string) {
    super(message);
    this.name = "DestroyedKeyError";
  }
}

export interface KeyProvider {
  readonly providerKind: ProviderKind;
  activeKekVersion(): string;
  wrapKey(dataKeyBytes: Buffer, aad?: Buffer): Promise<WrappedKeyResult>;
  unwrapKey(
    wrappedKeyB64: string,
    kekVersion: string,
    dataKeyId?: string,
    aad?: Buffer,
  ): Promise<Buffer>;
  rotateKek(): Promise<string>;
  destroyKey(dataKeyId: string): Promise<void>;
  /** Re-wrap under the active KEK version after rotation (optional; default unwrap + wrap). */
  rewrapKey?(wrappedKeyB64: string, kekVersion: string, dataKeyId?: string, aad?: Buffer): Promise<WrappedKeyResult>;
}

export function isProductionEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  for (const key of ["GOLIATH_ENV", "NODE_ENV", "APP_ENV"]) {
    const val = (env[key] ?? "").trim().toLowerCase();
    if (
      val === "prod" ||
      val === "production" ||
      val.endsWith("-prod") ||
      val.endsWith("_prod") ||
      val.endsWith("-production") ||
      val.endsWith("_production")
    ) {
      return true;
    }
  }
  const realData = (env.GOLIATH_REAL_DATA_TARGET ?? "").trim().toLowerCase();
  return realData === "1" || realData === "true" || realData === "yes";
}

type LocalKeyFileState = {
  active_version: string;
  keys: Record<string, string>;
  destroyed_data_key_ids?: string[];
};

export class LocalKeyProvider implements KeyProvider {
  readonly providerKind = "local" as const;
  private state: LocalKeyFileState;
  private destroyedIds = new Set<string>();

  constructor(private readonly keyFilePath: string) {
    if (isProductionEnvironment()) {
      throw new KeyProviderSecurityError(
        "LocalKeyProvider is prohibited in production environments; configure a production KeyProvider",
      );
    }
    this.state = this.loadState();
  }

  private loadState(): LocalKeyFileState {
    if (!fs.existsSync(this.keyFilePath)) {
      throw new KeyProviderSecurityError(`Local KEK file not found: ${this.keyFilePath}`);
    }
    const raw = JSON.parse(fs.readFileSync(this.keyFilePath, "utf8")) as LocalKeyFileState;
    if (!raw.active_version || !raw.keys || !raw.keys[raw.active_version]) {
      throw new KeyProviderSecurityError("Local KEK file must contain active_version and keys");
    }
    for (const id of raw.destroyed_data_key_ids ?? []) {
      this.destroyedIds.add(id);
    }
    return raw;
  }

  private saveState(): void {
    this.state.destroyed_data_key_ids = Array.from(this.destroyedIds).sort();
    fs.writeFileSync(this.keyFilePath, JSON.stringify(this.state, null, 2), "utf8");
  }

  private kekBytes(version: string): Buffer {
    const b64 = this.state.keys[version];
    if (!b64) {
      throw new KeyProviderSecurityError(`Unknown KEK version ${version}`);
    }
    const buf = Buffer.from(b64, "base64");
    if (buf.length !== 32) {
      throw new KeyProviderSecurityError(`KEK ${version} must decode to 32 bytes`);
    }
    return buf;
  }

  activeKekVersion(): string {
    return this.state.active_version;
  }

  async wrapKey(dataKeyBytes: Buffer, aad: Buffer = Buffer.alloc(0)): Promise<WrappedKeyResult> {
    const version = this.activeKekVersion();
    const kek = this.kekBytes(version);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", kek, iv);
    if (aad.length > 0) {
      cipher.setAAD(aad);
    }
    const encrypted = Buffer.concat([cipher.update(dataKeyBytes), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      wrappedKeyB64: Buffer.concat([iv, encrypted, tag]).toString("base64"),
      kekVersion: version,
    };
  }

  async unwrapKey(
    wrappedKeyB64: string,
    kekVersion: string,
    dataKeyId?: string,
    aad: Buffer = Buffer.alloc(0),
  ): Promise<Buffer> {
    if (dataKeyId && this.destroyedIds.has(dataKeyId)) {
      throw new DestroyedKeyError(`Data key ${dataKeyId} has been destroyed`);
    }
    if (!wrappedKeyB64) {
      throw new DestroyedKeyError("Wrapped key material is empty or destroyed");
    }
    const raw = Buffer.from(wrappedKeyB64, "base64");
    if (raw.length < 28) {
      throw new KeyProviderSecurityError("Malformed wrapped key payload");
    }
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(raw.length - 16);
    const ct = raw.subarray(12, raw.length - 16);
    const kek = this.kekBytes(kekVersion);
    const decipher = createDecipheriv("aes-256-gcm", kek, iv);
    if (aad.length > 0) {
      decipher.setAAD(aad);
    }
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  }

  async rotateKek(): Promise<string> {
    const nextVersion = `v${Object.keys(this.state.keys).length + 1}`;
    this.state.keys[nextVersion] = randomBytes(32).toString("base64");
    this.state.active_version = nextVersion;
    this.saveState();
    return nextVersion;
  }

  async destroyKey(dataKeyId: string): Promise<void> {
    this.destroyedIds.add(dataKeyId);
    this.saveState();
  }
}

export class AzureKeyVaultKeyProvider implements KeyProvider {
  readonly providerKind = "azure_key_vault" as const;
  private destroyedIds = new Set<string>();
  private keyVersion: string;

  constructor(
    private readonly config: {
      vaultUrl: string;
      keyName: string;
      keyVersion: string;
      tokenProvider: () => Promise<string>;
      fetchImpl?: typeof fetch;
    },
  ) {
    if (!config.vaultUrl.trim().startsWith("https://")) {
      throw new KeyProviderSecurityError("Azure Key Vault URL must use https://");
    }
    this.keyVersion = config.keyVersion.trim();
  }

  activeKekVersion(): string {
    return this.keyVersion;
  }

  private async postKv(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const base = this.config.vaultUrl.trim().replace(/\/+$/, "");
    const url = `${base}/${path.replace(/^\/+/, "")}?api-version=7.4`;
    const token = await this.config.tokenProvider();
    const fetchFn = this.config.fetchImpl ?? fetch;
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new KeyProviderSecurityError(`Azure Key Vault error: HTTP ${res.status}`);
    }
    return (await res.json()) as Record<string, unknown>;
  }

  async wrapKey(dataKeyBytes: Buffer): Promise<WrappedKeyResult> {
    const res = await this.postKv(`keys/${this.config.keyName}/${this.keyVersion}/wrapkey`, {
      alg: "RSA-OAEP-256",
      value: dataKeyBytes.toString("base64url"),
    });
    return {
      wrappedKeyB64: String(res.value),
      kekVersion: this.keyVersion,
    };
  }

  async unwrapKey(wrappedKeyB64: string, kekVersion: string, dataKeyId?: string): Promise<Buffer> {
    if (dataKeyId && this.destroyedIds.has(dataKeyId)) {
      throw new DestroyedKeyError(`Data key ${dataKeyId} has been destroyed`);
    }
    if (!wrappedKeyB64) {
      throw new DestroyedKeyError("Wrapped key material is empty or destroyed");
    }
    const res = await this.postKv(`keys/${this.config.keyName}/${kekVersion}/unwrapkey`, {
      alg: "RSA-OAEP-256",
      value: wrappedKeyB64,
    });
    return Buffer.from(String(res.value), "base64url");
  }

  async rotateKek(): Promise<string> {
    const res = await this.postKv(`keys/${this.config.keyName}/rotate`, {});
    const keyObj = res.key as Record<string, unknown> | undefined;
    const kid = typeof keyObj?.kid === "string" ? keyObj.kid : "";
    if (kid.includes("/")) {
      this.keyVersion = kid.replace(/\/+$/, "").split("/").pop() || this.keyVersion;
    }
    return this.keyVersion;
  }

  async destroyKey(dataKeyId: string): Promise<void> {
    this.destroyedIds.add(dataKeyId);
  }
}
