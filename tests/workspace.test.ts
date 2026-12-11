import { afterEach, describe, expect, it } from "vitest";
import { encryptSecret } from "@/lib/encryption";
import { AppError } from "@/lib/errors";
import { resetEnvCache } from "@/lib/env";
import {
  decryptRepoCredentials,
  encryptRepoCredentials,
  workspaceForProject,
} from "@/lib/git/workspace";

const VALID_KEY = Buffer.alloc(32, 0x6b).toString("base64");

afterEach(() => {
  process.env.REPO_CREDENTIALS_KEY = VALID_KEY;
  resetEnvCache();
});

describe("workspaceForProject", () => {
  it("accepts ordinary database-generated project ids", () => {
    expect(workspaceForProject("cmk123abcXYZ_-9")).toMatch(/repo$/);
  });

  it("rejects ids that could escape the workspace root", () => {
    for (const bad of ["../etc", "..", "a/b", "a\\b", "", "/absolute", "a/../b"]) {
      expect(() => workspaceForProject(bad), JSON.stringify(bad)).toThrow(/Invalid project id/);
    }
  });
});

describe("decryptRepoCredentials", () => {
  it("round-trips stored credentials", () => {
    const encrypted = encryptRepoCredentials({ token: "tok", username: "bot" });
    expect(decryptRepoCredentials(encrypted)).toEqual({ token: "tok", username: "bot" });
    expect(decryptRepoCredentials(null)).toBeNull();
  });

  it("keeps the 503 encryption_not_configured error when the key was removed", () => {
    const encrypted = encryptRepoCredentials({ token: "tok" });
    process.env.REPO_CREDENTIALS_KEY = "";
    resetEnvCache();
    let thrown: unknown;
    try {
      decryptRepoCredentials(encrypted);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(AppError);
    expect((thrown as AppError).code).toBe("encryption_not_configured");
    expect((thrown as AppError).status).toBe(503);
  });

  it("reports decryptable plaintext that is not a credentials object as a decrypt failure", () => {
    // A hand-edited or corrupt row can decrypt to valid JSON of the wrong
    // shape; that must surface the same friendly error, not a TypeError
    // from reading `.token` on null.
    for (const plaintext of ["null", JSON.stringify("just-a-string"), JSON.stringify(42), JSON.stringify([1, 2])]) {
      const encrypted = encryptSecret(plaintext);
      expect(() => decryptRepoCredentials(encrypted), plaintext).toThrowError(/could not be decrypted/);
    }
  });

  it("treats a missing or non-string token as no credentials and drops a non-string username", () => {
    expect(decryptRepoCredentials(encryptSecret(JSON.stringify({ token: 123 })))).toBeNull();
    expect(decryptRepoCredentials(encryptSecret(JSON.stringify({ username: "bot" })))).toBeNull();
    expect(decryptRepoCredentials(encryptSecret(JSON.stringify({ token: "tok", username: 7 })))).toEqual({
      token: "tok",
    });
  });

  it("reports tampered ciphertext as a generic decrypt failure, not a 503", () => {
    const raw = Buffer.from(encryptSecret(JSON.stringify({ token: "tok" })), "base64");
    raw[12] ^= 0xff;
    let thrown: unknown;
    try {
      decryptRepoCredentials(raw.toString("base64"));
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(AppError);
    expect((thrown as Error).message).toMatch(/could not be decrypted/);
  });
});
