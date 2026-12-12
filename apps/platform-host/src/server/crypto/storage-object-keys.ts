import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { DestroyedKeyError, type KeyProvider } from "./key-provider";
import { keyProviderFromEnv } from "./key-provider-registry";
import { resolveProviderRef } from "./meta-restricted-fields";

export const STORAGE_OBJECT_KEY_PURPOSE = "storage_object";
export const STORAGE_OBJECT_ENVELOPE_VERSION = "v1";
export const STORAGE_OBJECT_ENVELOPE_ALG = "AES-256-GCM";

const PATH_TRAVERSAL_RE = /(^|\/)\.\.(\/|$)/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export type StorageObjectEnvelope = {
  $goliath_enc: typeof STORAGE_OBJECT_ENVELOPE_VERSION;
  alg: typeof STORAGE_OBJECT_ENVELOPE_ALG;
  purpose: typeof STORAGE_OBJECT_KEY_PURPOSE;
  data_key_id: string;
  storage_endpoint_name: string;
  object_key: string;
  nonce_b64: string;
  ciphertext_b64: string;
};

export type RegisterStorageDataKeyInput = {
  dataKeyId: string;
  storageEndpointName: string;
  objectKey: string;
  subjectRef: string | null;
  providerKind: string;
  providerRef: string;
  kekVersion: string;
  wrappedKeyB64: string;
  correlationId: string | null;
};

export type RegisteredStorageDataKeyRow = {
  dataKeyId: string;
  storageEndpointName: string;
  bucketOrContainer: string;
  objectKey: string;
  subjectRef: string | null;
  status: string;
  auditId: number;
  createdAtUtc: string;
};

export type ReleasedStorageDataKeyRow = {
  dataKeyId: string;
  storageEndpointName: string;
  bucketOrContainer: string;
  objectKey: string;
  subjectRef: string | null;
  providerKind: string;
  providerRef: string;
  kekVersion: string;
  wrappedKeyB64: string | null;
  status: string;
  auditId: number;
  recordedAtUtc: string;
};

export type IssuedStorageObjectDataKey = {
  dataKeyId: string;
  dataKeyB64: string;
  alg: typeof STORAGE_OBJECT_ENVELOPE_ALG;
  aad: string;
  storageEndpointName: string;
  bucketOrContainer: string;
  objectKey: string;
  subjectRef: string | null;
  status: string;
  auditId: number;
  createdAtUtc: string;
};

export type ReleasedStorageObjectDataKey = {
  dataKeyId: string;
  dataKeyB64: string;
  alg: typeof STORAGE_OBJECT_ENVELOPE_ALG;
  aad: string;
  storageEndpointName: string;
  bucketOrContainer: string;
  objectKey: string;
  subjectRef: string | null;
  status: string;
  auditId: number;
  recordedAtUtc: string;
};

export function validateStorageObjectKey(objectKey: string): string {
  const key = (objectKey ?? "").trim();
  if (!key || key.length > 1024) {
    throw new Error("objectKey must be between 1 and 1024 characters");
  }
  if (key.startsWith("/") || CONTROL_CHAR_RE.test(key) || PATH_TRAVERSAL_RE.test(key)) {
    throw new Error("objectKey contains disallowed path syntax");
  }
  return key;
}

export function storageObjectAad(storageEndpointName: string, objectKey: string): string {
  const ep = (storageEndpointName ?? "").trim();
  if (!ep) {
    throw new Error("storageEndpointName is required");
  }
  const key = validateStorageObjectKey(objectKey);
  return `storage_object:${ep}:${key}`;
}

export function encryptStorageObjectBytes(
  plaintext: Buffer,
  opts: {
    dataKey: Buffer;
    dataKeyId: string;
    storageEndpointName: string;
    objectKey: string;
  },
): StorageObjectEnvelope {
  if (opts.dataKey.length !== 32) {
    throw new Error("dataKey must be 32 bytes for AES-256-GCM");
  }
  const dataKeyId = (opts.dataKeyId ?? "").trim();
  if (!dataKeyId) {
    throw new Error("dataKeyId is required");
  }
  const ep = (opts.storageEndpointName ?? "").trim();
  const objKey = validateStorageObjectKey(opts.objectKey);
  const aad = storageObjectAad(ep, objKey);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", opts.dataKey, nonce);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    $goliath_enc: STORAGE_OBJECT_ENVELOPE_VERSION,
    alg: STORAGE_OBJECT_ENVELOPE_ALG,
    purpose: STORAGE_OBJECT_KEY_PURPOSE,
    data_key_id: dataKeyId,
    storage_endpoint_name: ep,
    object_key: objKey,
    nonce_b64: nonce.toString("base64"),
    ciphertext_b64: Buffer.concat([encrypted, tag]).toString("base64"),
  };
}

export function decryptStorageObjectBytes(
  envelope: StorageObjectEnvelope,
  opts: {
    dataKey: Buffer;
    storageEndpointName?: string;
    objectKey?: string;
  },
): Buffer {
  if (opts.dataKey.length !== 32) {
    throw new Error("dataKey must be 32 bytes for AES-256-GCM");
  }
  if (
    envelope.$goliath_enc !== STORAGE_OBJECT_ENVELOPE_VERSION ||
    envelope.alg !== STORAGE_OBJECT_ENVELOPE_ALG
  ) {
    throw new Error("Expected $goliath_enc=v1 AES-256-GCM storage_object envelope");
  }
  const ep = (opts.storageEndpointName ?? envelope.storage_endpoint_name ?? "").trim();
  const objKey = validateStorageObjectKey(opts.objectKey ?? envelope.object_key ?? "");
  const aad = storageObjectAad(ep, objKey);
  const nonce = Buffer.from(envelope.nonce_b64, "base64");
  const combined = Buffer.from(envelope.ciphertext_b64, "base64");
  if (combined.length < 16) {
    throw new Error("Malformed encrypted storage_object ciphertext");
  }
  const tag = combined.subarray(combined.length - 16);
  const ct = combined.subarray(0, combined.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", opts.dataKey, nonce);
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

export async function issueStorageObjectDataKey(opts: {
  storageEndpointName: string;
  objectKey: string;
  subjectRef?: string | null;
  correlationId?: string | null;
  registerStorageDataKey: (input: RegisterStorageDataKeyInput) => Promise<RegisteredStorageDataKeyRow>;
  getKeyProvider?: () => KeyProvider;
  providerRef?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<IssuedStorageObjectDataKey> {
  const ep = (opts.storageEndpointName ?? "").trim();
  if (!ep) {
    throw new Error("storageEndpointName is required");
  }
  const objKey = validateStorageObjectKey(opts.objectKey);
  const env = opts.env ?? process.env;
  const provider = opts.getKeyProvider ? opts.getKeyProvider() : keyProviderFromEnv(env);
  const dataKeyId = `dk-${randomUUID()}`;
  const dek = randomBytes(32);

  try {
    const wrapped = await provider.wrapKey(dek, Buffer.from(dataKeyId, "utf8"));
    const registered = await opts.registerStorageDataKey({
      dataKeyId,
      storageEndpointName: ep,
      objectKey: objKey,
      subjectRef: opts.subjectRef ?? null,
      providerKind: String(provider.providerKind),
      providerRef: opts.providerRef ?? resolveProviderRef(provider, env),
      kekVersion: wrapped.kekVersion,
      wrappedKeyB64: wrapped.wrappedKeyB64,
      correlationId: opts.correlationId ?? null,
    });
    return {
      dataKeyId: registered.dataKeyId,
      dataKeyB64: dek.toString("base64"),
      alg: STORAGE_OBJECT_ENVELOPE_ALG,
      aad: storageObjectAad(registered.storageEndpointName, registered.objectKey),
      storageEndpointName: registered.storageEndpointName,
      bucketOrContainer: registered.bucketOrContainer,
      objectKey: registered.objectKey,
      subjectRef: registered.subjectRef,
      status: registered.status,
      auditId: registered.auditId,
      createdAtUtc: registered.createdAtUtc,
    };
  } finally {
    dek.fill(0);
  }
}

export async function releaseStorageObjectDataKey(opts: {
  dataKeyId: string;
  storageEndpointName: string;
  objectKey: string;
  correlationId?: string | null;
  releaseStorageDataKey: () => Promise<ReleasedStorageDataKeyRow | null>;
  getKeyProvider?: (providerKind: string) => KeyProvider;
  env?: NodeJS.ProcessEnv;
}): Promise<ReleasedStorageObjectDataKey> {
  const dkId = (opts.dataKeyId ?? "").trim();
  const ep = (opts.storageEndpointName ?? "").trim();
  if (!dkId || !ep) {
    throw new Error("dataKeyId and storageEndpointName are required");
  }
  validateStorageObjectKey(opts.objectKey);

  const released = await opts.releaseStorageDataKey();
  if (!released) {
    throw new Error(`storage_object data key ${dkId} not found`);
  }
  if (released.status === "DESTROYED" || !released.wrappedKeyB64) {
    throw new DestroyedKeyError(`storage_object data key ${released.dataKeyId} has been shredded`);
  }

  const env = opts.env ?? process.env;
  const provider = opts.getKeyProvider
    ? opts.getKeyProvider(released.providerKind)
    : keyProviderFromEnv(env, released.providerKind);

  const dek = await provider.unwrapKey(
    released.wrappedKeyB64,
    released.kekVersion,
    released.dataKeyId,
    Buffer.from(released.dataKeyId, "utf8"),
  );
  try {
    return {
      dataKeyId: released.dataKeyId,
      dataKeyB64: dek.toString("base64"),
      alg: STORAGE_OBJECT_ENVELOPE_ALG,
      aad: storageObjectAad(released.storageEndpointName, released.objectKey),
      storageEndpointName: released.storageEndpointName,
      bucketOrContainer: released.bucketOrContainer,
      objectKey: released.objectKey,
      subjectRef: released.subjectRef,
      status: released.status,
      auditId: released.auditId,
      recordedAtUtc: released.recordedAtUtc,
    };
  } finally {
    dek.fill(0);
  }
}
