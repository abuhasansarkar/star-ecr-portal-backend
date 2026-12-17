import crypto from "node:crypto";
import { env } from "../config/env.js";

/** AES-256-GCM for secrets that must be read back (access tokens). Format: v1.<iv>.<tag>.<data>, base64url. */
const decodeKey = (value) => (/^[A-Za-z0-9+/_-]{43}=?$/.test(value || "") ? Buffer.from(value, "base64") : null);

export const isEncryptionKey = (value) => decodeKey(value)?.length === 32;

function key() {
  const bytes = decodeKey(env.ACCOUNTING_ENCRYPTION_KEY);
  if (bytes?.length !== 32) throw new Error("ACCOUNTING_ENCRYPTION_KEY must be 32 bytes, base64 encoded.");
  return bytes;
}

/** `owner` (the merchant id) is bound to the value: a token copied to another merchant's row does not decrypt. */
export function seal(plain, owner) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv).setAAD(Buffer.from(owner));
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}

export function open(sealed, owner) {
  const [version, iv, tag, data] = String(sealed).split(".");
  if (version !== "v1" || !data) throw new Error("Unknown secret format.");
  const decipher = crypto
    .createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64url"), { authTagLength: 16 })
    .setAAD(Buffer.from(owner))
    .setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}
