import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isEncryptedEnvelope,
  REDACTED_PLACEHOLDER,
  SHREDDED_PLACEHOLDER,
} from "./field-encryption";
import {
  DestroyedKeyError,
  KeyProviderSecurityError,
  LocalKeyProvider,
  type KeyProvider,
} from "./key-provider";
import {
  decryptMetaDocumentRestrictedFields,
  encryptMetaDocumentRestrictedFields,
  type DataKeyRecord,
  type RegisterDataKeyInput,
} from "./meta-restricted-fields";
import { OpenBaoTransitKeyProvider } from "./openbao-key-provider";

function makeTempKeyFile(): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goliath-g1-kek-"));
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

function makeFakeOpenBaoFetch() {
  let version = 1;
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const reqPath = String(url).split("/v1/")[1];
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const json = (status: number, doc: unknown) => new Response(JSON.stringify(doc), { status });
    if (reqPath === "auth/approle/login") {
      return json(200, { auth: { client_token: "tok", lease_duration: 3600 } });
    }
    if (reqPath.startsWith("transit/encrypt/")) {
      const aad = body.associated_data ?? "";
      return json(200, { data: { ciphertext: `vault:v${version}:${aad}:${body.plaintext}` } });
    }
    if (reqPath.startsWith("transit/decrypt/")) {
      const parts = String(body.ciphertext).split(":");
      const expectedAad = parts[2] ?? "";
      const gotAad = body.associated_data ?? "";
      if (expectedAad !== gotAad) {
        return json(400, { errors: ["associated_data mismatch"] });
      }
      return json(200, { data: { plaintext: parts[3] } });
    }
    if (reqPath.endsWith("/rotate")) {
      version += 1;
      return new Response(null, { status: 204 });
    }
    if (reqPath.startsWith("transit/keys/")) {
      return json(200, { data: { latest_version: version } });
    }
    return json(404, { errors: ["not found"] });
  }) as typeof fetch;
  return impl;
}

describe("G1 live Meta restricted field encryption/decryption", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("encrypts restricted fields on write and decrypts on authorized read with LocalKeyProvider", async () => {
    const { dir, file } = makeTempKeyFile();
    try {
      const provider = new LocalKeyProvider(file);
      const keys = new Map<string, DataKeyRecord>();

      const secretIdSentinel = "sentinel-secret-id_999-00-4242 !restricted!";
      const privateNoteSentinel = "sentinel-private-note_X1 !restricted!";

      const { document: encrypted, dataKeyRegistered } = await encryptMetaDocumentRestrictedFields(
        { Label: "Subject A", SecretId: secretIdSentinel, PrivateNotes: { code: privateNoteSentinel } },
        {
          className: "domain/Subject",
          restrictedFields: new Set(["SecretId", "PrivateNotes"]),
          getKeyProvider: () => provider,
          registerDataKey: async (input: RegisterDataKeyInput) => {
            keys.set(input.dataKeyId, {
              dataKeyId: input.dataKeyId,
              providerKind: input.providerKind,
              providerRef: input.providerRef,
              kekVersion: input.kekVersion,
              wrappedKeyB64: input.wrappedKeyB64,
              status: "ACTIVE",
            });
          },
        },
      );

      expect(dataKeyRegistered).toBe(true);
      expect(keys.size).toBe(1);
      const encRec = encrypted as Record<string, unknown>;
      expect(encRec.Label).toBe("Subject A");
      expect(isEncryptedEnvelope(encRec.SecretId)).toBe(true);
      expect(isEncryptedEnvelope(encRec.PrivateNotes)).toBe(true);
      expect(JSON.stringify(encRec)).not.toContain(secretIdSentinel);
      expect(JSON.stringify(encRec)).not.toContain(privateNoteSentinel);

      let keyFetches = 0;
      const decrypted = (await decryptMetaDocumentRestrictedFields(encRec, {
        className: "domain/Subject",
        restrictedFields: new Set(["SecretId", "PrivateNotes"]),
        authorized: true,
        getDataKeyRecord: async (id) => {
          keyFetches += 1;
          return keys.get(id) ?? null;
        },
        getKeyProvider: () => provider,
      })) as Record<string, unknown>;

      // Both restricted fields shared one dataKeyId, so only one DB/unwrap lookup is needed.
      expect(keyFetches).toBe(1);
      expect(decrypted.Label).toBe("Subject A");
      expect(decrypted.SecretId).toBe(secretIdSentinel);
      expect(decrypted.PrivateNotes).toEqual({ code: privateNoteSentinel });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("encrypts and decrypts via OpenBao Transit with dataKeyId AAD binding and survives KEK rotation", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goliath-g1-bao-"));
    const sid = path.join(dir, "sid");
    fs.writeFileSync(sid, "secret-id", { mode: 0o600 });
    try {
      const provider = new OpenBaoTransitKeyProvider({
        addr: "https://bao.internal:8200",
        roleId: "portal-role",
        secretIdFile: sid,
        fetchImpl: makeFakeOpenBaoFetch(),
      });
      const keys = new Map<string, DataKeyRecord>();

      const { document: encrypted } = await encryptMetaDocumentRestrictedFields(
        { Label: "Patient 1", NationalId: "123-45-6789" },
        {
          className: "domain/Record",
          restrictedFields: new Set(["NationalId"]),
          getKeyProvider: () => provider,
          registerDataKey: async (input) => {
            expect(input.providerKind).toBe("openbao");
            expect(input.providerRef).toBe("transit/goliath-kek");
            keys.set(input.dataKeyId, {
              dataKeyId: input.dataKeyId,
              providerKind: input.providerKind,
              providerRef: input.providerRef,
              kekVersion: input.kekVersion,
              wrappedKeyB64: input.wrappedKeyB64,
              status: "ACTIVE",
            });
          },
        },
      );

      // Rotate KEK and rewrap stored DEK
      const nextVersion = await provider.rotateKek();
      expect(nextVersion).toBe("v2");
      for (const [id, rec] of keys.entries()) {
        const rewrapped = await provider.rewrapKey(
          rec.wrappedKeyB64!,
          rec.kekVersion,
          id,
          Buffer.from(id, "utf8"),
        );
        keys.set(id, {
          ...rec,
          kekVersion: rewrapped.kekVersion,
          wrappedKeyB64: rewrapped.wrappedKeyB64,
        });
      }

      const decrypted = (await decryptMetaDocumentRestrictedFields(encrypted, {
        className: "domain/Record",
        restrictedFields: new Set(["NationalId"]),
        authorized: true,
        getDataKeyRecord: async (id) => keys.get(id) ?? null,
        getKeyProvider: () => provider,
      })) as Record<string, unknown>;

      expect(decrypted.NationalId).toBe("123-45-6789");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts restricted fields for unauthorized readers without touching key material", async () => {
    const { dir, file } = makeTempKeyFile();
    try {
      const provider = new LocalKeyProvider(file);
      const keys = new Map<string, DataKeyRecord>();

      const { document: encrypted } = await encryptMetaDocumentRestrictedFields(
        { Label: "Visible", SecretId: "TOP-SECRET" },
        {
          className: "domain/Subject",
          restrictedFields: new Set(["SecretId"]),
          getKeyProvider: () => provider,
          registerDataKey: async (input) => {
            keys.set(input.dataKeyId, {
              dataKeyId: input.dataKeyId,
              providerKind: input.providerKind,
              providerRef: input.providerRef,
              kekVersion: input.kekVersion,
              wrappedKeyB64: input.wrappedKeyB64,
              status: "ACTIVE",
            });
          },
        },
      );

      const getDataKeyRecord = vi.fn(async (id: string) => keys.get(id) ?? null);
      const getKeyProvider = vi.fn(() => provider);

      const redacted = (await decryptMetaDocumentRestrictedFields(encrypted, {
        className: "domain/Subject",
        restrictedFields: new Set(["SecretId"]),
        authorized: false,
        getDataKeyRecord,
        getKeyProvider,
      })) as Record<string, unknown>;

      expect(redacted.Label).toBe("Visible");
      expect(redacted.SecretId).toBe(REDACTED_PLACEHOLDER);
      expect(getDataKeyRecord).not.toHaveBeenCalled();
      expect(getKeyProvider).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns [SHREDDED] when the data key is destroyed or absent", async () => {
    const { dir, file } = makeTempKeyFile();
    try {
      const provider = new LocalKeyProvider(file);
      let registeredId = "";

      const { document: encrypted } = await encryptMetaDocumentRestrictedFields(
        { Label: "Shredded", SecretId: "ERASE-ME" },
        {
          className: "domain/Subject",
          restrictedFields: new Set(["SecretId"]),
          getKeyProvider: () => provider,
          registerDataKey: async (input) => {
            registeredId = input.dataKeyId;
          },
        },
      );

      const shredded = (await decryptMetaDocumentRestrictedFields(encrypted, {
        className: "domain/Subject",
        restrictedFields: new Set(["SecretId"]),
        authorized: true,
        getDataKeyRecord: async () => ({
          dataKeyId: registeredId,
          providerKind: "local",
          providerRef: "local",
          kekVersion: "v1",
          wrappedKeyB64: null,
          status: "DESTROYED",
        }),
        getKeyProvider: () => provider,
      })) as Record<string, unknown>;

      expect(shredded.SecretId).toBe(SHREDDED_PLACEHOLDER);

      // Also when provider throws DestroyedKeyError
      const destroyingProvider: KeyProvider = {
        providerKind: "local",
        activeKekVersion: () => "v1",
        wrapKey: async () => {
          throw new Error("unused");
        },
        unwrapKey: async () => {
          throw new DestroyedKeyError("destroyed");
        },
        rotateKek: async () => "v2",
        destroyKey: async () => undefined,
      };
      const shreddedByErr = (await decryptMetaDocumentRestrictedFields(encrypted, {
        className: "domain/Subject",
        restrictedFields: new Set(["SecretId"]),
        authorized: true,
        getDataKeyRecord: async () => ({
          dataKeyId: registeredId,
          providerKind: "local",
          providerRef: "local",
          kekVersion: "v1",
          wrappedKeyB64: "d3JhcHBlZA==",
          status: "ACTIVE",
        }),
        getKeyProvider: () => destroyingProvider,
      })) as Record<string, unknown>;
      expect(shreddedByErr.SecretId).toBe(SHREDDED_PLACEHOLDER);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when the KeyProvider is unconfigured or errors on write or authorized read", async () => {
    const registerDataKey = vi.fn(async () => undefined);
    // Unconfigured OpenBao env -> throws KeyProviderSecurityError on write
    await expect(
      encryptMetaDocumentRestrictedFields(
        { SecretId: "plaintext" },
        {
          className: "domain/Subject",
          restrictedFields: new Set(["SecretId"]),
          registerDataKey,
          env: {},
        },
      ),
    ).rejects.toThrow(KeyProviderSecurityError);
    expect(registerDataKey).not.toHaveBeenCalled();

    // Production refuses local provider on write
    vi.stubEnv("GOLIATH_ENV", "production");
    await expect(
      encryptMetaDocumentRestrictedFields(
        { SecretId: "plaintext" },
        {
          className: "domain/Subject",
          restrictedFields: new Set(["SecretId"]),
          registerDataKey,
          env: { GOLIATH_KEY_PROVIDER: "local", GOLIATH_LOCAL_KEK_FILE: "/tmp/nonexistent" },
        },
      ),
    ).rejects.toThrow(KeyProviderSecurityError);
    vi.unstubAllEnvs();

    // Failing provider on authorized read -> propagates error (fail closed)
    const { dir, file } = makeTempKeyFile();
    try {
      const provider = new LocalKeyProvider(file);
      const keys = new Map<string, DataKeyRecord>();
      const { document: encrypted } = await encryptMetaDocumentRestrictedFields(
        { SecretId: "sensitive-value" },
        {
          className: "domain/Subject",
          restrictedFields: new Set(["SecretId"]),
          getKeyProvider: () => provider,
          registerDataKey: async (input) => {
            keys.set(input.dataKeyId, {
              dataKeyId: input.dataKeyId,
              providerKind: input.providerKind,
              providerRef: input.providerRef,
              kekVersion: input.kekVersion,
              wrappedKeyB64: input.wrappedKeyB64,
              status: "ACTIVE",
            });
          },
        },
      );

      const brokenProvider: KeyProvider = {
        providerKind: "openbao",
        activeKekVersion: () => "v1",
        wrapKey: async () => {
          throw new KeyProviderSecurityError("vault unreachable");
        },
        unwrapKey: async () => {
          throw new KeyProviderSecurityError("vault unreachable");
        },
        rotateKek: async () => "v2",
        destroyKey: async () => undefined,
      };

      await expect(
        decryptMetaDocumentRestrictedFields(encrypted, {
          className: "domain/Subject",
          restrictedFields: new Set(["SecretId"]),
          authorized: true,
          getDataKeyRecord: async (id) => keys.get(id) ?? null,
          getKeyProvider: () => brokenProvider,
        }),
      ).rejects.toThrow(KeyProviderSecurityError);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is a no-op without invoking KeyProvider when no restricted fields are present", async () => {
    const getKeyProvider = vi.fn(() => {
      throw new Error("should not be called");
    });
    const registerDataKey = vi.fn(async () => undefined);

    const { document, dataKeyRegistered } = await encryptMetaDocumentRestrictedFields(
      { Label: "Public only", SecretId: null },
      {
        className: "domain/Subject",
        restrictedFields: new Set(["SecretId"]),
        getKeyProvider,
        registerDataKey,
      },
    );
    expect(dataKeyRegistered).toBe(false);
    expect(document).toEqual({ Label: "Public only", SecretId: null });
    expect(getKeyProvider).not.toHaveBeenCalled();
    expect(registerDataKey).not.toHaveBeenCalled();
  });
});
