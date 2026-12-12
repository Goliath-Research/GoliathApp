import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DestroyedKeyError,
  KeyProviderSecurityError,
  LocalKeyProvider,
} from "./key-provider";
import {
  decryptStorageObjectBytes,
  encryptStorageObjectBytes,
  issueStorageObjectDataKey,
  releaseStorageObjectDataKey,
  STORAGE_OBJECT_ENVELOPE_ALG,
  STORAGE_OBJECT_ENVELOPE_VERSION,
  STORAGE_OBJECT_KEY_PURPOSE,
  storageObjectAad,
  validateStorageObjectKey,
  type RegisterStorageDataKeyInput,
  type ReleasedStorageDataKeyRow,
} from "./storage-object-keys";

function makeTempLocalProvider(): LocalKeyProvider {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goliath-g3-"));
  const file = path.join(dir, "kek.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      active_version: "v1",
      keys: { v1: randomBytes(32).toString("base64") },
      destroyed_data_key_ids: [],
    }),
    "utf8",
  );
  return new LocalKeyProvider(file);
}

describe("G3 storage_object data keys (TypeScript)", () => {
  it("validates object keys and rejects path traversal or control characters", () => {
    expect(validateStorageObjectKey("runs/subject-1/data.bin")).toBe("runs/subject-1/data.bin");
    expect(storageObjectAad("ep-raw", "runs/subject-1/data.bin")).toBe(
      "storage_object:ep-raw:runs/subject-1/data.bin",
    );

    expect(() => validateStorageObjectKey("")).toThrow();
    expect(() => validateStorageObjectKey("/leading/slash.bin")).toThrow();
    expect(() => validateStorageObjectKey("runs/../secret.bin")).toThrow();
    expect(() => validateStorageObjectKey("runs/bad\x00key.bin")).toThrow();
    expect(() => storageObjectAad("", "runs/a.bin")).toThrow();
  });

  it("encrypts and decrypts storage object bytes with endpoint/object AAD binding", () => {
    const dek = randomBytes(32);
    const plaintext = Buffer.from("confidential binary payload \x00\x01\xff", "latin1");
    const env = encryptStorageObjectBytes(plaintext, {
      dataKey: dek,
      dataKeyId: "dk-obj-1",
      storageEndpointName: "ep-raw",
      objectKey: "runs/subj-1/file.bin",
    });

    expect(env.$goliath_enc).toBe(STORAGE_OBJECT_ENVELOPE_VERSION);
    expect(env.alg).toBe(STORAGE_OBJECT_ENVELOPE_ALG);
    expect(env.purpose).toBe(STORAGE_OBJECT_KEY_PURPOSE);
    expect(env.data_key_id).toBe("dk-obj-1");

    const decrypted = decryptStorageObjectBytes(env, { dataKey: dek });
    expect(decrypted.equals(plaintext)).toBe(true);

    // Tampered endpoint or object key fails AAD verification.
    expect(() =>
      decryptStorageObjectBytes(env, {
        dataKey: dek,
        storageEndpointName: "ep-other",
      }),
    ).toThrow();
    expect(() =>
      decryptStorageObjectBytes(env, {
        dataKey: dek,
        objectKey: "runs/subj-2/file.bin",
      }),
    ).toThrow();
  });

  it("issues, releases, survives KEK rotation, and refuses shredded keys", async () => {
    const provider = makeTempLocalProvider();
    const store = new Map<string, RegisterStorageDataKeyInput & { status: string }>();

    const issued = await issueStorageObjectDataKey({
      storageEndpointName: "ep-raw",
      objectKey: "runs/subj-1/blob.enc",
      subjectRef: "subject:1",
      correlationId: "corr-issue-0001",
      getKeyProvider: () => provider,
      registerStorageDataKey: async (input) => {
        store.set(input.dataKeyId, { ...input, status: "ACTIVE" });
        return {
          dataKeyId: input.dataKeyId,
          storageEndpointName: input.storageEndpointName,
          bucketOrContainer: "lab-bucket",
          objectKey: input.objectKey,
          subjectRef: input.subjectRef,
          status: "ACTIVE",
          auditId: 101,
          createdAtUtc: "2026-12-12T00:00:00Z",
        };
      },
    });

    expect(issued.auditId).toBe(101);
    expect(issued.aad).toBe("storage_object:ep-raw:runs/subj-1/blob.enc");

    const payload = Buffer.from("encrypted-object-content", "utf8");
    const envelope = encryptStorageObjectBytes(payload, {
      dataKey: Buffer.from(issued.dataKeyB64, "base64"),
      dataKeyId: issued.dataKeyId,
      storageEndpointName: issued.storageEndpointName,
      objectKey: issued.objectKey,
    });

    // Release with active key works and decrypts payload.
    const toReleasedRow = (id: string): ReleasedStorageDataKeyRow | null => {
      const rec = store.get(id);
      if (!rec) return null;
      return {
        dataKeyId: rec.dataKeyId,
        storageEndpointName: rec.storageEndpointName,
        bucketOrContainer: "lab-bucket",
        objectKey: rec.objectKey,
        subjectRef: rec.subjectRef,
        providerKind: rec.providerKind,
        providerRef: rec.providerRef,
        kekVersion: rec.kekVersion,
        wrappedKeyB64: rec.status === "DESTROYED" ? null : rec.wrappedKeyB64,
        status: rec.status,
        auditId: 102,
        recordedAtUtc: "2026-12-12T00:01:00Z",
      };
    };

    const released1 = await releaseStorageObjectDataKey({
      dataKeyId: issued.dataKeyId,
      storageEndpointName: "ep-raw",
      objectKey: "runs/subj-1/blob.enc",
      getKeyProvider: () => provider,
      releaseStorageDataKey: async () => toReleasedRow(issued.dataKeyId),
    });
    expect(
      decryptStorageObjectBytes(envelope, {
        dataKey: Buffer.from(released1.dataKeyB64, "base64"),
      }).toString("utf8"),
    ).toBe("encrypted-object-content");

    // KEK rotation + rewrap preserves decryptability.
    const rec = store.get(issued.dataKeyId)!;
    const newVersion = await provider.rotateKek();
    expect(newVersion).toBe("v2");
    const unwrapped = await provider.unwrapKey(
      rec.wrappedKeyB64,
      rec.kekVersion,
      rec.dataKeyId,
      Buffer.from(rec.dataKeyId, "utf8"),
    );
    const rewrapped = await provider.wrapKey(unwrapped, Buffer.from(rec.dataKeyId, "utf8"));
    rec.kekVersion = rewrapped.kekVersion;
    rec.wrappedKeyB64 = rewrapped.wrappedKeyB64;

    const released2 = await releaseStorageObjectDataKey({
      dataKeyId: issued.dataKeyId,
      storageEndpointName: "ep-raw",
      objectKey: "runs/subj-1/blob.enc",
      getKeyProvider: () => provider,
      releaseStorageDataKey: async () => toReleasedRow(issued.dataKeyId),
    });
    expect(
      decryptStorageObjectBytes(envelope, {
        dataKey: Buffer.from(released2.dataKeyB64, "base64"),
      }).toString("utf8"),
    ).toBe("encrypted-object-content");

    // Shredded key fails closed with DestroyedKeyError without calling provider.
    rec.status = "DESTROYED";
    let providerTouched = false;
    await expect(
      releaseStorageObjectDataKey({
        dataKeyId: issued.dataKeyId,
        storageEndpointName: "ep-raw",
        objectKey: "runs/subj-1/blob.enc",
        getKeyProvider: () => {
          providerTouched = true;
          return provider;
        },
        releaseStorageDataKey: async () => toReleasedRow(issued.dataKeyId),
      }),
    ).rejects.toBeInstanceOf(DestroyedKeyError);
    expect(providerTouched).toBe(false);
  });

  it("fails closed when KeyProvider is unconfigured or errors", async () => {
    await expect(
      issueStorageObjectDataKey({
        storageEndpointName: "ep-raw",
        objectKey: "runs/subj-1/blob.enc",
        env: {},
        registerStorageDataKey: async () => {
          throw new Error("should not be called");
        },
      }),
    ).rejects.toBeInstanceOf(KeyProviderSecurityError);
  });
});
