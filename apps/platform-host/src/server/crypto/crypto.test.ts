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

      const doc = encryptRestrictedFields(
        { Label: "Subject 1", NationalId: "999-00-1111" },
        {
          restrictedFields: new Set(["NationalId"]),
          dataKey: dek,
          dataKeyId: "dk-subj-1",
          className: "domain/Subject",
        },
      );
      expect(isEncryptedEnvelope(doc.NationalId)).toBe(true);
      expect(JSON.stringify(doc)).not.toContain("999-00-1111");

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
      expect(authorized.NationalId).toBe("999-00-1111");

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
