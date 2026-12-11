import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { DestroyedKeyError } from "./key-provider";

export const ENVELOPE_VERSION = "v1";
export const ENVELOPE_ALG = "AES-256-GCM";
export const SHREDDED_PLACEHOLDER = "[SHREDDED]";
export const REDACTED_PLACEHOLDER = "[REDACTED]";

export type EncryptedFieldEnvelope = {
  $goliath_enc: typeof ENVELOPE_VERSION;
  alg: typeof ENVELOPE_ALG;
  data_key_id: string;
  nonce_b64: string;
  ciphertext_b64: string;
};

export function isEncryptedEnvelope(value: unknown): value is EncryptedFieldEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    rec.$goliath_enc === ENVELOPE_VERSION &&
    rec.alg === ENVELOPE_ALG &&
    typeof rec.data_key_id === "string" &&
    rec.data_key_id.trim().length > 0 &&
    typeof rec.nonce_b64 === "string" &&
    typeof rec.ciphertext_b64 === "string"
  );
}

export function encryptFieldValue(
  value: unknown,
  opts: { dataKey: Buffer; dataKeyId: string; aad?: string },
): EncryptedFieldEnvelope {
  if (opts.dataKey.length !== 32) {
    throw new Error("dataKey must be 32 bytes for AES-256-GCM");
  }
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", opts.dataKey, nonce);
  if (opts.aad) {
    cipher.setAAD(Buffer.from(opts.aad, "utf8"));
  }
  const plaintext = Buffer.from(JSON.stringify(value), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    $goliath_enc: ENVELOPE_VERSION,
    alg: ENVELOPE_ALG,
    data_key_id: opts.dataKeyId,
    nonce_b64: nonce.toString("base64"),
    ciphertext_b64: Buffer.concat([encrypted, tag]).toString("base64"),
  };
}

export function decryptFieldValue(
  envelope: EncryptedFieldEnvelope,
  opts: { dataKey: Buffer; aad?: string },
): unknown {
  const nonce = Buffer.from(envelope.nonce_b64, "base64");
  const combined = Buffer.from(envelope.ciphertext_b64, "base64");
  if (combined.length < 16) {
    throw new Error("Malformed encrypted envelope ciphertext");
  }
  const tag = combined.subarray(combined.length - 16);
  const ct = combined.subarray(0, combined.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", opts.dataKey, nonce);
  if (opts.aad) {
    decipher.setAAD(Buffer.from(opts.aad, "utf8"));
  }
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  return JSON.parse(plaintext);
}

export function encryptRestrictedFields(
  document: Record<string, unknown>,
  opts: {
    restrictedFields: Set<string>;
    dataKey: Buffer;
    dataKeyId: string;
    className: string;
  },
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...document };
  for (const field of opts.restrictedFields) {
    const val = out[field];
    if (val === undefined || val === null || isEncryptedEnvelope(val)) {
      continue;
    }
    out[field] = encryptFieldValue(val, {
      dataKey: opts.dataKey,
      dataKeyId: opts.dataKeyId,
      aad: `${opts.className}:${field}`,
    });
  }
  return out;
}

export async function decryptRestrictedFields(
  document: Record<string, unknown>,
  opts: {
    restrictedFields: Set<string>;
    className: string;
    authorized: boolean;
    resolveDataKey: (dataKeyId: string) => Promise<Buffer | null>;
  },
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = { ...document };
  for (const field of opts.restrictedFields) {
    const val = out[field];
    if (val === undefined || val === null) {
      continue;
    }
    if (!opts.authorized) {
      out[field] = REDACTED_PLACEHOLDER;
      continue;
    }
    if (!isEncryptedEnvelope(val)) {
      continue;
    }
    let key: Buffer | null = null;
    try {
      key = await opts.resolveDataKey(val.data_key_id);
    } catch (err) {
      if (err instanceof DestroyedKeyError) {
        key = null;
      } else {
        throw err;
      }
    }
    if (!key) {
      out[field] = SHREDDED_PLACEHOLDER;
      continue;
    }
    out[field] = decryptFieldValue(val, {
      dataKey: key,
      aad: `${opts.className}:${field}`,
    });
  }
  return out;
}

export function computeBlindIndex(
  plaintext: string,
  opts: { blindIndexKey: Buffer; className: string; fieldName: string },
): string {
  const msg = `${opts.className}:${opts.fieldName}:${plaintext.trim().toLowerCase()}`;
  return createHmac("sha256", opts.blindIndexKey).update(msg, "utf8").digest("hex");
}
