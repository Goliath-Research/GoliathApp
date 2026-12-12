import { randomBytes, randomUUID } from "node:crypto";
import {
  decryptRestrictedFields,
  encryptRestrictedFields,
  isEncryptedEnvelope,
} from "./field-encryption";
import type { KeyProvider } from "./key-provider";
import { keyProviderFromEnv } from "./key-provider-registry";

export type DataKeyRecord = {
  dataKeyId: string;
  providerKind: string;
  providerRef: string;
  kekVersion: string;
  wrappedKeyB64: string | null;
  status: string;
};

export type RegisterDataKeyInput = {
  dataKeyId: string;
  subjectRef: string | null;
  purpose: string;
  providerKind: string;
  providerRef: string;
  kekVersion: string;
  wrappedKeyB64: string;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function resolveProviderRef(provider: KeyProvider, env: NodeJS.ProcessEnv = process.env): string {
  if (provider.providerKind === "openbao") {
    const mount = (env.GOLIATH_OPENBAO_TRANSIT_MOUNT ?? "transit").trim().replace(/^\/+|\/+$/g, "") || "transit";
    const key = (env.GOLIATH_OPENBAO_TRANSIT_KEY ?? "goliath-kek").trim() || "goliath-kek";
    return `${mount}/${key}`;
  }
  return String(provider.providerKind);
}

export function hasPlaintextRestrictedField(
  document: unknown,
  restrictedFields: ReadonlySet<string>,
): boolean {
  if (restrictedFields.size === 0 || !isPlainRecord(document)) {
    return false;
  }
  for (const field of restrictedFields) {
    const val = document[field];
    if (val !== undefined && val !== null && !isEncryptedEnvelope(val)) {
      return true;
    }
  }
  return false;
}

export function hasAnyRestrictedFieldValue(
  document: unknown,
  restrictedFields: ReadonlySet<string>,
): boolean {
  if (restrictedFields.size === 0 || !isPlainRecord(document)) {
    return false;
  }
  for (const field of restrictedFields) {
    const val = document[field];
    if (val !== undefined && val !== null) {
      return true;
    }
  }
  return false;
}

/**
 * Encrypt any plaintext restricted fields in a Meta object document before writing to PostgreSQL.
 * Fails closed if the KeyProvider is missing, prohibited, or fails while wrapping a DEK.
 */
export async function encryptMetaDocumentRestrictedFields(
  document: unknown,
  opts: {
    className: string;
    restrictedFields: Set<string>;
    registerDataKey: (input: RegisterDataKeyInput) => Promise<void>;
    getKeyProvider?: () => KeyProvider;
    subjectRef?: string | null;
    providerRef?: string;
    env?: NodeJS.ProcessEnv;
  },
): Promise<{ document: unknown; dataKeyRegistered: boolean }> {
  if (!hasPlaintextRestrictedField(document, opts.restrictedFields) || !isPlainRecord(document)) {
    return { document, dataKeyRegistered: false };
  }

  const env = opts.env ?? process.env;
  const provider = opts.getKeyProvider ? opts.getKeyProvider() : keyProviderFromEnv(env);
  const dataKeyId = `dk-${randomUUID()}`;
  const dek = randomBytes(32);

  try {
    const wrapped = await provider.wrapKey(dek, Buffer.from(dataKeyId, "utf8"));
    await opts.registerDataKey({
      dataKeyId,
      subjectRef: opts.subjectRef ?? null,
      purpose: "meta_field",
      providerKind: String(provider.providerKind),
      providerRef: opts.providerRef ?? resolveProviderRef(provider, env),
      kekVersion: wrapped.kekVersion,
      wrappedKeyB64: wrapped.wrappedKeyB64,
    });
    const encrypted = encryptRestrictedFields(document, {
      restrictedFields: opts.restrictedFields,
      dataKey: dek,
      dataKeyId,
      className: opts.className,
    });
    return { document: encrypted, dataKeyRegistered: true };
  } finally {
    dek.fill(0);
  }
}

/**
 * Decrypt restricted fields in a Meta object document on authorized read, or redact them when
 * unauthorized. Fails closed on KeyProvider errors (never returns ciphertext or partial plaintext).
 */
export async function decryptMetaDocumentRestrictedFields(
  document: unknown,
  opts: {
    className: string;
    restrictedFields: Set<string>;
    authorized: boolean;
    getDataKeyRecord: (dataKeyId: string) => Promise<DataKeyRecord | null>;
    getKeyProvider?: (providerKind: string) => KeyProvider;
    env?: NodeJS.ProcessEnv;
  },
): Promise<unknown> {
  if (!hasAnyRestrictedFieldValue(document, opts.restrictedFields) || !isPlainRecord(document)) {
    return document;
  }

  if (!opts.authorized) {
    return decryptRestrictedFields(document, {
      restrictedFields: opts.restrictedFields,
      className: opts.className,
      authorized: false,
      resolveDataKey: async () => null,
    });
  }

  const env = opts.env ?? process.env;
  const unwrappedCache = new Map<string, Buffer | null>();

  try {
    return await decryptRestrictedFields(document, {
      restrictedFields: opts.restrictedFields,
      className: opts.className,
      authorized: true,
      resolveDataKey: async (dataKeyId: string): Promise<Buffer | null> => {
        if (unwrappedCache.has(dataKeyId)) {
          return unwrappedCache.get(dataKeyId) ?? null;
        }
        const record = await opts.getDataKeyRecord(dataKeyId);
        if (!record || record.status === "DESTROYED" || !record.wrappedKeyB64) {
          unwrappedCache.set(dataKeyId, null);
          return null;
        }
        const provider = opts.getKeyProvider
          ? opts.getKeyProvider(record.providerKind)
          : keyProviderFromEnv(env, record.providerKind);
        const key = await provider.unwrapKey(
          record.wrappedKeyB64,
          record.kekVersion,
          record.dataKeyId,
          Buffer.from(record.dataKeyId, "utf8"),
        );
        unwrappedCache.set(dataKeyId, key);
        return key;
      },
    });
  } finally {
    for (const buf of unwrappedCache.values()) {
      if (buf) {
        buf.fill(0);
      }
    }
    unwrappedCache.clear();
  }
}
