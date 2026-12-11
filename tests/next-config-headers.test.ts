import { afterEach, describe, expect, it, vi } from "vitest";

async function headerMap(): Promise<Map<string, string>> {
  vi.resetModules();
  const { default: config } = await import("../next.config");
  const result = await config.headers!();
  return new Map(result[0].headers.map((h) => [h.key, h.value]));
}

describe("next.config security headers", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("always sets nosniff, frame denial, referrer policy and a minimal Permissions-Policy", async () => {
    vi.stubEnv("BETTER_AUTH_URL", "http://localhost:3000");
    const headers = await headerMap();
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headers.get("X-Frame-Options")).toBe("DENY");
    expect(headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(headers.get("Permissions-Policy")).toBe(
      "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    );
  });

  it("omits HSTS on plain HTTP but sets it when BETTER_AUTH_URL is HTTPS", async () => {
    vi.stubEnv("BETTER_AUTH_URL", "http://localhost:3000");
    expect((await headerMap()).has("Strict-Transport-Security")).toBe(false);

    vi.stubEnv("BETTER_AUTH_URL", "https://repotrace.example.com");
    const headers = await headerMap();
    expect(headers.get("Strict-Transport-Security")).toContain("max-age=31536000");
  });
});
