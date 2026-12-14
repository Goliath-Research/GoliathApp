import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DestroyedKeyError,
  KeyProviderSecurityError,
  LocalKeyProvider,
} from "./key-provider";
import {
  computeBlindIndex,
  decryptRestrictedFields,
  encryptRestrictedFields,
  isEncryptedEnvelope,
  REDACTED_PLACEHOLDER,
  SHREDDED_PLACEHOLDER,
} from "./field-encryption";

describe("Phase 2 crypto (W11, W12, W14)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function makeTempKeyFile(): { dir: string; file: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goliath-kek-"));
    const file = path.join(dir, "kek.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        active_version: "v1",
        keys: { v1: randomBytes(32).toString("base64") },
      }),
      "utf8",
    );
    return { dir, file };
  }

  it("refuses LocalKeyProvider in production environments", () => {
    const { dir, file } = makeTempKeyFile();
    try {
      vi.stubEnv("NODE_ENV", "production");
      expect(() => new LocalKeyProvider(file)).toThrow(KeyProviderSecurityError);
      try {
        new LocalKeyProvider(file);
      } catch (err) {
        expect((err as Error).message).not.toContain("Azure");
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rotates KEK, re-wraps data keys without re-encrypting ciphertext, and refuses destroyed keys", async () => {
    const { dir, file } = makeTempKeyFile();
    try {
      const provider = new LocalKeyProvider(file);
      const dek = randomBytes(32);
      const wrapped1 = await provider.wrapKey(dek);
      expect(wrapped1.kekVersion).toBe("v1");

      const nationalIdSentinel = "sentinel-national-id_999-00-1111 !restricted!";
      const doc = encryptRestrictedFields(
        { Label: "Subject 1", NationalId: nationalIdSentinel },
        {
          restrictedFields: new Set(["NationalId"]),
          dataKey: dek,
          dataKeyId: "dk-subj-1",
          className: "domain/Subject",
        },
      );
      expect(isEncryptedEnvelope(doc.NationalId)).toBe(true);
      expect(JSON.stringify(doc)).not.toContain(nationalIdSentinel);

      const v2 = await provider.rotateKek();
      expect(v2).toBe("v2");
      const unwrappedOld = await provider.unwrapKey(
        wrapped1.wrappedKeyB64,
        wrapped1.kekVersion,
        "dk-subj-1",
      );
      const wrapped2 = await provider.wrapKey(unwrappedOld);
      const unwrappedNew = await provider.unwrapKey(
        wrapped2.wrappedKeyB64,
        wrapped2.kekVersion,
        "dk-subj-1",
      );
      expect(unwrappedNew.equals(dek)).toBe(true);

      const unauthorized = await decryptRestrictedFields(doc, {
        restrictedFields: new Set(["NationalId"]),
        className: "domain/Subject",
        authorized: false,
        resolveDataKey: async () => unwrappedNew,
      });
      expect(unauthorized.NationalId).toBe(REDACTED_PLACEHOLDER);

      const authorized = await decryptRestrictedFields(doc, {
        restrictedFields: new Set(["NationalId"]),
        className: "domain/Subject",
        authorized: true,
        resolveDataKey: async () => unwrappedNew,
      });
      expect(authorized.NationalId).toBe(nationalIdSentinel);

      // Crypto-shred destroys the key and causes reads to yield [SHREDDED].
      await provider.destroyKey("dk-subj-1");
      await expect(
        provider.unwrapKey(wrapped2.wrappedKeyB64, wrapped2.kekVersion, "dk-subj-1"),
      ).rejects.toThrow(DestroyedKeyError);

      const shredded = await decryptRestrictedFields(doc, {
        restrictedFields: new Set(["NationalId"]),
        className: "domain/Subject",
        authorized: true,
        resolveDataKey: async (id) => provider.unwrapKey(wrapped2.wrappedKeyB64, wrapped2.kekVersion, id),
      });
      expect(shredded.NationalId).toBe(SHREDDED_PLACEHOLDER);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("computes deterministic normalized blind indexes", () => {
    const key = randomBytes(32);
    const h1 = computeBlindIndex("  Alice@Example.org ", {
      blindIndexKey: key,
      className: "domain/Person",
      fieldName: "Email",
    });
    const h2 = computeBlindIndex("alice@example.org", {
      blindIndexKey: key,
      className: "domain/Person",
      fieldName: "Email",
    });
    expect(h1).toBe(h2);
    expect(h1).toHaveLength(64);
  });
});

describe("pluggable key providers (GP-32 B)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function fakeBao() {
    let version = 1;
    const calls: Array<{ url: string; body: any; headers: Record<string, string> }> = [];
    const impl = (async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url).split("/v1/")[1];
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: path, body, headers: (init?.headers ?? {}) as Record<string, string> });
      const json = (status: number, doc: unknown) => new Response(JSON.stringify(doc), { status });
      if (path === "auth/approle/login") return json(200, { auth: { client_token: "tok", lease_duration: 3600 } });
      if (path.startsWith("transit/encrypt/")) return json(200, { data: { ciphertext: `vault:v${version}:${body.plaintext}` } });
      if (path.startsWith("transit/decrypt/")) return json(200, { data: { plaintext: body.ciphertext.split(":")[2] } });
      if (path.endsWith("/rotate")) {
        version += 1;
        return new Response(null, { status: 204 });
      }
      if (path.startsWith("transit/keys/")) return json(200, { data: { latest_version: version } });
      return json(404, { errors: [] });
    }) as typeof fetch;
    return { impl, calls };
  }

  it("defaults to openbao and refuses local in production", async () => {
    const { keyProviderFromEnv, keyProviderKinds, registerKeyProvider } = await import("./key-provider-registry");
    expect(keyProviderKinds().openbao.productionAllowed).toBe(true);
    expect(keyProviderKinds().local.productionAllowed).toBe(false);
    expect(() => keyProviderFromEnv({})).toThrow(/GOLIATH_OPENBAO_ADDR/);
    vi.stubEnv("GOLIATH_ENV", "production");
    expect(() => keyProviderFromEnv({ GOLIATH_KEY_PROVIDER: "local", GOLIATH_LOCAL_KEK_FILE: "/x" })).toThrow(
      /not allowed in production/,
    );
    expect(() => registerKeyProvider("local", () => { throw new Error(); }, { productionAllowed: true, replace: true })).toThrow(
      /never be allowed in production/,
    );
  });

  it("wraps with Transit, binds AAD, tracks versions and rotates", async () => {
    const { OpenBaoTransitKeyProvider, ciphertextVersion } = await import("./openbao-key-provider");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goliath-bao-"));
    const sid = path.join(dir, "sid");
    fs.writeFileSync(sid, "secret-id", { mode: 0o600 });
    const { impl, calls } = fakeBao();
    expect(() => new OpenBaoTransitKeyProvider({ addr: "http://bao:8200", roleId: "r", secretIdFile: sid })).toThrow(/https/);
    const kp = new OpenBaoTransitKeyProvider({ addr: "https://bao:8200", roleId: "r", secretIdFile: sid, namespace: "goliath", fetchImpl: impl });
    const dek = randomBytes(32);
    const wrapped = await kp.wrapKey(dek, Buffer.from("dk-1"));
    expect(wrapped.kekVersion).toBe("v1");
    expect(ciphertextVersion(wrapped.wrappedKeyB64)).toBe("v1");
    const enc = calls.find((c) => c.url.startsWith("transit/encrypt/"));
    expect(enc?.body.associated_data).toBe(Buffer.from("dk-1").toString("base64"));
    expect(enc?.headers["X-Vault-Namespace"]).toBe("goliath");
    expect((await kp.unwrapKey(wrapped.wrappedKeyB64, "v1", "dk-1", Buffer.from("dk-1"))).equals(dek)).toBe(true);
    await expect(kp.unwrapKey(wrapped.wrappedKeyB64, "v2")).rejects.toThrow(/does not match/);
    expect(await kp.rotateKek()).toBe("v2");
    const moved = await kp.rewrapKey(wrapped.wrappedKeyB64, "v1", "dk-1", Buffer.from("dk-1"));
    expect(moved.kekVersion).toBe("v2");
    await kp.destroyKey("dk-1");
    await expect(kp.unwrapKey(moved.wrappedKeyB64, "v2", "dk-1")).rejects.toThrow(DestroyedKeyError);
  });
});
