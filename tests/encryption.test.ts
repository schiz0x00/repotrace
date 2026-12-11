import { afterEach, describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, encryptionConfigured } from "@/lib/encryption";
import { resetEnvCache } from "@/lib/env";
import { AppError } from "@/lib/errors";

const VALID_KEY = Buffer.alloc(32, 0x6b).toString("base64");

function setKey(value: string): void {
  process.env.REPO_CREDENTIALS_KEY = value;
  resetEnvCache();
}

afterEach(() => {
  setKey(VALID_KEY);
});

describe("encryptSecret / decryptSecret", () => {
  it("round-trips a secret", () => {
    const secret = "ghp_token_1234567890abcdef";
    expect(decryptSecret(encryptSecret(secret))).toBe(secret);
  });

  it("round-trips unicode and empty plaintexts", () => {
    expect(decryptSecret(encryptSecret("héllo→世界"))).toBe("héllo→世界");
    expect(decryptSecret(encryptSecret(""))).toBe("");
  });

  it("does not store the plaintext", () => {
    const encoded = encryptSecret("super-secret-value");
    expect(encoded).not.toContain("super-secret-value");
    expect(encoded).toMatch(/^[A-Za-z0-9+/]+=*$/);
  });

  it("uses a fresh IV so identical inputs produce different ciphertexts", () => {
    const a = encryptSecret("same-input");
    const b = encryptSecret("same-input");
    expect(a).not.toBe(b);
    expect(decryptSecret(a)).toBe("same-input");
    expect(decryptSecret(b)).toBe("same-input");
  });

  it("detects tampering with a ciphertext byte", () => {
    const raw = Buffer.from(encryptSecret("tamper-me"));
    raw[12] ^= 0xff; // first ciphertext byte, just after the 12-byte IV
    expect(() => decryptSecret(raw.toString("base64"))).toThrow();
  });

  it("detects tampering with the auth tag", () => {
    const raw = Buffer.from(encryptSecret("tamper-me"));
    raw[raw.length - 1] ^= 0xff;
    expect(() => decryptSecret(raw.toString("base64"))).toThrow();
  });

  it("rejects malformed input instead of returning garbage", () => {
    expect(() => decryptSecret("")).toThrowError(/malformed/);
    expect(() => decryptSecret(Buffer.from("hello").toString("base64"))).toThrowError(/malformed/);
    expect(() => decryptSecret("not base64 at all!!!")).toThrow();
  });
});

describe("key configuration", () => {
  it("reports configured when a valid key is present", () => {
    setKey(VALID_KEY);
    expect(encryptionConfigured()).toBe(true);
    expect(decryptSecret(encryptSecret("x"))).toBe("x");
  });

  it("throws a 503 encryption_not_configured when the key is missing", () => {
    setKey("");
    expect(encryptionConfigured()).toBe(false);
    let thrown: unknown;
    try {
      encryptSecret("x");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(AppError);
    expect((thrown as AppError).status).toBe(503);
    expect((thrown as AppError).code).toBe("encryption_not_configured");
  });

  it("rejects a wrong-length key at env validation", () => {
    setKey(Buffer.from("short").toString("base64"));
    expect(() => encryptSecret("x")).toThrowError(/REPO_CREDENTIALS_KEY.*32-byte/);
  });
});
