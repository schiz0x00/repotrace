import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { POST as webhookPost } from "@/app/api/v1/webhooks/github/route";
import { resetEnvCache } from "@/lib/env";
import {
  generateWebhookSecret,
  githubEventSchema,
  repoIdentity,
  verifyWebhookSignature,
  webhookSecretFor,
} from "@/lib/github/webhook";

function signature(secret: string, body: Buffer | string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

describe("verifyWebhookSignature", () => {
  const secret = "test-secret";
  const body = Buffer.from('{"ref":"refs/heads/main","after":"abc123"}');

  it("accepts a valid sha256 signature", () => {
    expect(verifyWebhookSignature(secret, body, signature(secret, body))).toBe(true);
  });

  it("rejects a tampered body", () => {
    const tampered = Buffer.from('{"ref":"refs/heads/evil","after":"abc123"}');
    expect(verifyWebhookSignature(secret, tampered, signature(secret, body))).toBe(false);
  });

  it("rejects a signature produced with the wrong secret", () => {
    expect(verifyWebhookSignature("wrong-secret", body, signature(secret, body))).toBe(false);
  });

  it("rejects legacy sha1 (x-hub-signature) headers", () => {
    const sha1 = `sha1=${createHmac("sha1", secret).update(body).digest("hex")}`;
    expect(verifyWebhookSignature(secret, body, sha1)).toBe(false);
  });

  it("rejects a missing header", () => {
    expect(verifyWebhookSignature(secret, body, null)).toBe(false);
  });

  it("verifies the same body as a utf8 string", () => {
    const asString = body.toString("utf8");
    expect(verifyWebhookSignature(secret, asString, signature(secret, asString))).toBe(true);
  });

  it("rejects everything when the secret is empty", () => {
    expect(verifyWebhookSignature("", body, signature(secret, body))).toBe(false);
    expect(verifyWebhookSignature("", body, `sha256=${"0".repeat(64)}`)).toBe(false);
  });

  it("rejects a truncated or malformed signature header", () => {
    expect(verifyWebhookSignature(secret, body, "sha256=abc")).toBe(false);
    expect(verifyWebhookSignature(secret, body, "")).toBe(false);
  });
});

describe("githubEventSchema bounds", () => {
  // The payload is parsed and its repository names reach a database query
  // before signature verification, so oversized fields must be rejected.
  it("accepts an ordinary push payload", () => {
    const parsed = githubEventSchema.safeParse({
      ref: "refs/heads/main",
      after: "a".repeat(40),
      repository: {
        full_name: "owner/repo",
        html_url: "https://github.com/owner/repo",
        clone_url: "https://github.com/owner/repo.git",
        ssh_url: "git@github.com:owner/repo.git",
      },
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects oversized ref, after and repository URL fields", () => {
    const huge = "x".repeat(5000);
    expect(githubEventSchema.safeParse({ ref: huge }).success).toBe(false);
    expect(githubEventSchema.safeParse({ after: huge }).success).toBe(false);
    expect(
      githubEventSchema.safeParse({ repository: { full_name: huge } }).success,
    ).toBe(false);
    expect(
      githubEventSchema.safeParse({ repository: { clone_url: huge } }).success,
    ).toBe(false);
    expect(
      githubEventSchema.safeParse({ repository: { html_url: huge } }).success,
    ).toBe(false);
    expect(
      githubEventSchema.safeParse({ repository: { ssh_url: huge } }).success,
    ).toBe(false);
  });
});

describe("generateWebhookSecret", () => {
  it("is deterministic per project id", () => {
    expect(generateWebhookSecret("proj-1")).toBe(generateWebhookSecret("proj-1"));
  });

  it("differs across project ids", () => {
    expect(generateWebhookSecret("proj-1")).not.toBe(generateWebhookSecret("proj-2"));
  });

  it("produces a hex sha256 digest", () => {
    expect(generateWebhookSecret("proj-1")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("repoIdentity", () => {
  it("treats https, .git, ssh and scp spellings of one repo as equal", () => {
    const expected = "github.com/owner/repo";
    for (const url of [
      "https://github.com/Owner/Repo",
      "https://github.com/owner/repo.git",
      "https://github.com/owner/repo/",
      "ssh://git@github.com/owner/repo.git",
      "git@github.com:owner/repo.git",
      "git@GITHUB.COM:Owner/Repo",
    ]) {
      expect(repoIdentity(url), url).toBe(expected);
    }
  });

  it("keeps distinct repositories distinct", () => {
    expect(repoIdentity("https://github.com/owner/other")).not.toBe(
      repoIdentity("https://github.com/owner/repo"),
    );
    expect(repoIdentity("https://gitlab.com/owner/repo")).not.toBe(
      repoIdentity("https://github.com/owner/repo"),
    );
  });

  it("returns null for file:// URLs and other host-less input", () => {
    expect(repoIdentity("file:///tmp/repo")).toBeNull();
    expect(repoIdentity("not a url")).toBeNull();
    expect(repoIdentity("https://github.com/")).toBeNull();
    expect(repoIdentity("")).toBeNull();
  });
});

describe("webhookSecretFor", () => {
  const original = process.env.GITHUB_WEBHOOK_SECRET;

  afterEach(() => {
    if (original === undefined) delete process.env.GITHUB_WEBHOOK_SECRET;
    else process.env.GITHUB_WEBHOOK_SECRET = original;
    resetEnvCache();
  });

  it("uses the per-project secret when no environment secret is set", () => {
    delete process.env.GITHUB_WEBHOOK_SECRET;
    resetEnvCache();
    const resolved = webhookSecretFor("proj-1");
    expect(resolved.source).toBe("project");
    expect(resolved.secret).toBe(generateWebhookSecret("proj-1"));
    expect(verifyWebhookSignature(resolved.secret, "body", signature(resolved.secret, "body"))).toBe(true);
  });

  it("prefers the environment secret when one is configured", () => {
    process.env.GITHUB_WEBHOOK_SECRET = "global-env-secret";
    resetEnvCache();
    const resolved = webhookSecretFor("proj-1");
    expect(resolved.source).toBe("environment");
    expect(resolved.secret).toBe("global-env-secret");
  });
});
describe("webhook route body limit", () => {
  it("refuses a streamed body over 5 MiB with 413 and cancels the reader", async () => {
    let cancelled = false;
    const chunk = new TextEncoder().encode("x".repeat(1024 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Six chunks with no Content-Length: only a streaming cap (not the
        // declared-length fast path) can stop this before full buffering.
        for (let i = 0; i < 6; i++) controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = new Request("http://localhost/api/v1/webhooks/github", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      // Required by undici for stream bodies; not in the DOM RequestInit type.
      duplex: "half",
    } as RequestInit);
    const res = await webhookPost(request);
    expect(res.status).toBe(413);
    expect(cancelled).toBe(true);
  });
});
