import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { env } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import { escapeLike } from "@/lib/search/lexical";

/**
 * GitHub webhook signature validation. Two secret modes are supported:
 *  - GITHUB_WEBHOOK_SECRET env var (global secret for all repositories)
 *  - per-project deterministic secret (HMAC of BETTER_AUTH_SECRET + project
 *    id), surfaced in the project's webhook settings
 * GitHub computes the signature over the raw request body, so callers must
 * pass the unparsed body bytes.
 */

/** Per-project secret, derived so it never needs to be stored. */
export function generateWebhookSecret(projectId: string): string {
  return createHmac("sha256", env().BETTER_AUTH_SECRET).update(`webhook:${projectId}`).digest("hex");
}

/** The secret deliveries for a project are verified with, and where it comes from. */
export function webhookSecretFor(projectId: string): { secret: string; source: "environment" | "project" } {
  const global = env().GITHUB_WEBHOOK_SECRET;
  return global
    ? { secret: global, source: "environment" }
    : { secret: generateWebhookSecret(projectId), source: "project" };
}

export function verifyWebhookSignature(
  secret: string,
  rawBody: Buffer | string,
  signatureHeader: string | null,
): boolean {
  if (!secret || !signatureHeader) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The subset of a GitHub webhook payload the handler relies on. Every field
 * is length-bounded: the payload is parsed (and repository names from it are
 * used in a database query) before the signature is verified, so an
 * unauthenticated caller must not be able to force oversized patterns into
 * that query. Bounds mirror the repository limits enforced elsewhere
 * (branch names ≤ 200 chars once the `refs/heads/` prefix is stripped,
 * repository URLs ≤ 2048 chars).
 */
export const githubEventSchema = z.object({
  ref: z.string().max(1024).optional(),
  after: z.string().max(128).optional(),
  repository: z
    .object({
      full_name: z.string().max(512).optional(),
      html_url: z.string().max(2048).optional(),
      clone_url: z.string().max(2048).optional(),
      ssh_url: z.string().max(2048).optional(),
    })
    .optional(),
});

export type GithubEvent = z.infer<typeof githubEventSchema>;

/**
 * Canonical `host/path` identity of a repository URL, so the https, ssh and
 * scp-style spellings of one repository compare equal. Returns null for
 * URLs without a host (file://).
 */
export function repoIdentity(url: string): string | null {
  const trimmed = url.trim();
  const scp = trimmed.match(/^[\w.-]+@([\w.-]+):(.+)$/);
  let host: string;
  let path: string;
  if (scp) {
    [, host, path] = scp;
  } else {
    try {
      const parsed = new URL(trimmed);
      if (!parsed.hostname) return null;
      host = parsed.hostname;
      path = parsed.pathname;
    } catch {
      return null;
    }
  }
  const cleanPath = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  return cleanPath ? `${host}/${cleanPath}`.toLowerCase() : null;
}

/**
 * Projects tracking the repository an event came from. Several projects may
 * index the same repository (e.g. different branches); all are returned.
 * Matching is exact on the canonical repository identity.
 */
export async function projectsForEvent(event: GithubEvent): Promise<{ id: string; branch: string }[]> {
  const repo = event.repository;
  const identities = new Set(
    [
      repo?.html_url,
      repo?.clone_url,
      repo?.ssh_url,
      repo?.full_name ? `https://github.com/${repo.full_name}` : undefined,
    ]
      .map((url) => (url ? repoIdentity(url) : null))
      .filter((id): id is string => id !== null),
  );
  if (identities.size === 0) return [];
  // Narrow in SQL by repository name, then compare canonical identities.
  // Prisma `contains` builds an unescaped LIKE pattern, so escape the name:
  // `%`/`_` in an unverified payload must not widen the candidate scan. The
  // exact identity comparison below is what authorises a match.
  const names = [...new Set([...identities].map((id) => id.split("/").pop()!))];
  const candidates = await prisma().project.findMany({
    where: {
      OR: names.map((name) => ({ repoUrl: { contains: escapeLike(name), mode: "insensitive" as const } })),
    },
    select: { id: true, repoUrl: true, defaultBranch: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return candidates
    .filter((p) => {
      const identity = repoIdentity(p.repoUrl);
      return identity !== null && identities.has(identity);
    })
    .map((p) => ({ id: p.id, branch: p.defaultBranch }));
}
