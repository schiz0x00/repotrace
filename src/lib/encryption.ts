import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { env } from "@/lib/env";
import { unavailable } from "@/lib/errors";

const ALGO = "aes-256-gcm";
const IV_LEN = 12;
const TAG_LEN = 16;

/**
 * Encrypts a secret (e.g. repository credentials) at rest.
 * Format: base64(iv | ciphertext | tag) with a fresh 96-bit IV per message.
 */
export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, encryptionKey(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, ct, cipher.getAuthTag()]).toString("base64");
}

/** Decrypts a value produced by {@link encryptSecret}; throws when tampered. */
export function decryptSecret(encoded: string): string {
  const raw = Buffer.from(encoded, "base64");
  if (raw.length < IV_LEN + TAG_LEN) throw new Error("Encrypted value is malformed");
  const iv = raw.subarray(0, IV_LEN);
  const tag = raw.subarray(raw.length - TAG_LEN);
  const ct = raw.subarray(IV_LEN, raw.length - TAG_LEN);
  const decipher = createDecipheriv(ALGO, encryptionKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

/** True when REPO_CREDENTIALS_KEY is set, i.e. secrets can be stored. */
export function encryptionConfigured(): boolean {
  return env().REPO_CREDENTIALS_KEY !== "";
}

function encryptionKey(): Buffer {
  const b64 = env().REPO_CREDENTIALS_KEY;
  if (!b64) {
    throw unavailable(
      "encryption_not_configured",
      "Storing credentials requires REPO_CREDENTIALS_KEY (a base64-encoded 32-byte key: openssl rand -base64 32)",
    );
  }
  // Length is validated by env(); a wrong size cannot reach this point.
  return Buffer.from(b64, "base64");
}
