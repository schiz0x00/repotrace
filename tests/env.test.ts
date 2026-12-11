import { describe, expect, it } from "vitest";
import { parseEnv } from "@/lib/env";

const VALID_SECRET = "s".repeat(48);

function base(overrides: Record<string, string | undefined> = {}) {
  return {
    DATABASE_URL: "postgresql://test:test@localhost:5432/repotrace_test",
    BETTER_AUTH_SECRET: VALID_SECRET,
    ...overrides,
  };
}

describe("parseEnv defaults", () => {
  it("fills in safe defaults for optional variables", () => {
    const parsed = parseEnv(base());
    expect(parsed.NODE_ENV).toBe("development");
    expect(parsed.REDIS_URL).toBe("redis://localhost:6379");
    expect(parsed.QDRANT_URL).toBe("http://localhost:6333");
    expect(parsed.BETTER_AUTH_URL).toBe("http://localhost:3000");
    expect(parsed.EMBEDDING_DIMENSIONS).toBe(1024);
    expect(parsed.EMBEDDING_BATCH_SIZE).toBe(32);
    expect(parsed.WORKER_CONCURRENCY).toBe(2);
    expect(parsed.GIT_TIMEOUT_MS).toBe(3600_000);
  });

  it("accepts an explicit GIT_TIMEOUT_MS above the minimum", () => {
    expect(parseEnv(base({ GIT_TIMEOUT_MS: "60000" })).GIT_TIMEOUT_MS).toBe(60_000);
    expect(() => parseEnv(base({ GIT_TIMEOUT_MS: "5" }))).toThrow(/Invalid environment configuration/);
  });

  it("caps timeouts at 24h so they always fit AbortSignal/timer delays", () => {
    expect(parseEnv(base({ GIT_TIMEOUT_MS: "86400000" })).GIT_TIMEOUT_MS).toBe(86_400_000);
    expect(() => parseEnv(base({ GIT_TIMEOUT_MS: "86400001" }))).toThrow(
      /GIT_TIMEOUT_MS: Too big/,
    );
    expect(parseEnv(base({ EMBEDDING_TIMEOUT_MS: "86400000" })).EMBEDDING_TIMEOUT_MS).toBe(86_400_000);
    expect(() => parseEnv(base({ EMBEDDING_TIMEOUT_MS: "9999999999" }))).toThrow(
      /EMBEDDING_TIMEOUT_MS: Too big/,
    );
  });

  it("defaults SIGNUP_MODE to first-user", () => {
    expect(parseEnv(base()).SIGNUP_MODE).toBe("first-user");
    expect(parseEnv(base({ SIGNUP_MODE: "open" })).SIGNUP_MODE).toBe("open");
    expect(parseEnv(base({ SIGNUP_MODE: "closed" })).SIGNUP_MODE).toBe("closed");
  });
});

describe("parseEnv secret validation", () => {
  it("rejects the .env.example placeholder secret even when long enough", () => {
    expect(() =>
      parseEnv(base({ BETTER_AUTH_SECRET: "replace-with-a-long-random-secret-value-123456" })),
    ).toThrow(/BETTER_AUTH_SECRET.*placeholder/);
  });

  it("rejects a short secret", () => {
    expect(() => parseEnv(base({ BETTER_AUTH_SECRET: "too-short" }))).toThrow(
      /BETTER_AUTH_SECRET.*at least 32 characters/,
    );
  });

  it("rejects a missing secret", () => {
    expect(() => parseEnv(base({ BETTER_AUTH_SECRET: undefined }))).toThrow(
      /Invalid environment configuration/,
    );
  });
});

describe("parseEnv REPO_CREDENTIALS_KEY", () => {
  it("accepts an empty key (credentials simply cannot be stored)", () => {
    expect(parseEnv(base({ REPO_CREDENTIALS_KEY: "" })).REPO_CREDENTIALS_KEY).toBe("");
    expect(parseEnv(base()).REPO_CREDENTIALS_KEY).toBe("");
  });

  it("accepts a base64-encoded 32-byte key", () => {
    const key = Buffer.alloc(32, 0x6b).toString("base64");
    expect(parseEnv(base({ REPO_CREDENTIALS_KEY: key })).REPO_CREDENTIALS_KEY).toBe(key);
  });

  it("rejects a key that does not decode to 32 bytes", () => {
    const short = Buffer.from("short").toString("base64");
    expect(() => parseEnv(base({ REPO_CREDENTIALS_KEY: short }))).toThrow(
      /REPO_CREDENTIALS_KEY.*32-byte/,
    );
  });

  it("rejects the placeholder key", () => {
    expect(() => parseEnv(base({ REPO_CREDENTIALS_KEY: "replace-with-your-32-byte-key" }))).toThrow(
      /REPO_CREDENTIALS_KEY.*placeholder/,
    );
  });
});

describe("parseEnv derived booleans", () => {
  it("derives USE_SECURE_COOKIES from the BETTER_AUTH_URL scheme", () => {
    expect(parseEnv(base({ BETTER_AUTH_URL: "https://example.com" })).USE_SECURE_COOKIES).toBe(true);
    // URL schemes are case-insensitive; an uppercase HTTPS must still count.
    expect(parseEnv(base({ BETTER_AUTH_URL: "HTTPS://example.com" })).USE_SECURE_COOKIES).toBe(true);
    expect(parseEnv(base({ BETTER_AUTH_URL: "http://localhost:3000" })).USE_SECURE_COOKIES).toBe(false);
  });

  it("lets USE_SECURE_COOKIES be overridden explicitly", () => {
    expect(
      parseEnv(base({ BETTER_AUTH_URL: "https://example.com", USE_SECURE_COOKIES: "false" }))
        .USE_SECURE_COOKIES,
    ).toBe(false);
    expect(
      parseEnv(base({ BETTER_AUTH_URL: "http://localhost:3000", USE_SECURE_COOKIES: "true" }))
        .USE_SECURE_COOKIES,
    ).toBe(true);
  });

  it("defaults ALLOW_LOCAL_REPOS to true outside production and false in production", () => {
    expect(parseEnv(base({ NODE_ENV: "development" })).ALLOW_LOCAL_REPOS).toBe(true);
    expect(parseEnv(base({ NODE_ENV: "test" })).ALLOW_LOCAL_REPOS).toBe(true);
    expect(parseEnv(base({ NODE_ENV: "production" })).ALLOW_LOCAL_REPOS).toBe(false);
  });

  it("lets ALLOW_LOCAL_REPOS be overridden explicitly in production", () => {
    expect(parseEnv(base({ NODE_ENV: "production", ALLOW_LOCAL_REPOS: "true" })).ALLOW_LOCAL_REPOS).toBe(true);
    expect(parseEnv(base({ NODE_ENV: "development", ALLOW_LOCAL_REPOS: "false" })).ALLOW_LOCAL_REPOS).toBe(false);
  });
});
