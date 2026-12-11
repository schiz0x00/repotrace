import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const API_KEY_PREFIX = "rt_";
/** Leading characters stored in clear to look a key up before hashing. */
export const API_KEY_PREFIX_LENGTH = 10;

/**
 * Machine credentials for MCP/API access. Keys are shown once at creation;
 * only a SHA-256 hash is stored, so a leaked database never exposes usable
 * keys. (A fast hash is appropriate here: keys carry 256 bits of entropy.)
 */
export function generateApiKey(): { plaintext: string; prefix: string; hash: string } {
  const plaintext = `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { plaintext, prefix: plaintext.slice(0, API_KEY_PREFIX_LENGTH), hash: hashApiKey(plaintext) };
}

export function hashApiKey(plaintext: string): string {
  return createHash("sha256").update(plaintext).digest("hex");
}

export function verifyApiKey(plaintext: string, storedHash: string): boolean {
  const a = Buffer.from(hashApiKey(plaintext), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
