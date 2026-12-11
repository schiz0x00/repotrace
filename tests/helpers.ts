import { appendFile, cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** Tracked fixture repository (plain files, not a nested git repo). */
export const REPO_SOURCE = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "rt-test-repo",
);

/** Random hex suffix, short enough to stay inside a 60-char slug. */
export function randomSuffix(): string {
  return Math.random().toString(16).slice(2, 10);
}

export function testSlug(prefix: string): string {
  return `${prefix}-${randomSuffix()}`;
}

/**
 * Copies the fixture repo into an OS temp dir, initialises it as a git
 * repository on `main`, and makes an initial commit. Returns the copy path;
 * callers remove it in `afterAll`.
 */
export async function makeTempRepoCopy(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "repotrace-test-repo-"));
  for (const entry of await readdir(REPO_SOURCE)) {
    await cp(join(REPO_SOURCE, entry), join(dir, entry), { recursive: true });
  }
  await exec("git", ["-C", dir, "init", "-b", "main", "--quiet"]);
  await exec("git", ["-C", dir, "config", "user.email", "test@repotrace.local"]);
  await exec("git", ["-C", dir, "config", "user.name", "Repotrace Test"]);
  await exec("git", ["-C", dir, "add", "-A"]);
  await exec("git", ["-C", dir, "commit", "--quiet", "-m", "initial fixture commit"]);
  return dir;
}

/** Commits the current working-tree state of a temp repo. */
export async function gitCommit(dir: string, message: string): Promise<void> {
  await exec("git", ["-C", dir, "add", "-A"]);
  await exec("git", ["-C", dir, "commit", "--quiet", "-m", message]);
}

export async function appendLine(path: string, text: string): Promise<void> {
  await appendFile(path, text);
}

/**
 * Verifies the live services an integration test needs. Throws a descriptive
 * error so `RUN_INTEGRATION=1` fails loudly instead of silently skipping when
 * the infra is down.
 */
export async function requireInfra(needs: ("db" | "qdrant" | "redis" | "embeddings")[]): Promise<void> {
  const missing: string[] = [];
  const check = async (name: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch {
      missing.push(name);
    }
  };

  if (needs.includes("db")) {
    await check("postgres", async () => {
      const { prisma } = await import("@/lib/prisma");
      await prisma().$queryRaw`SELECT 1`;
    });
  }
  if (needs.includes("qdrant")) {
    await check("qdrant", async () => {
      const { qdrant } = await import("@/lib/qdrant");
      await qdrant().versionInfo();
    });
  }
  if (needs.includes("redis")) {
    await check("redis", async () => {
      const { env } = await import("@/lib/env");
      const { default: Redis } = await import("ioredis");
      const client = new Redis(env().REDIS_URL);
      try {
        await client.ping();
      } finally {
        await client.quit().catch(() => undefined);
      }
    });
  }
  if (needs.includes("embeddings")) {
    await check("mock embeddings", async () => {
      const base = (process.env.EMBEDDING_API_URL ?? "http://127.0.0.1:11435").replace(/\/+$/, "");
      const res = await fetch(`${base}/embeddings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: process.env.EMBEDDING_MODEL ?? "mock-embed-64", input: ["ping"] }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    });
  }

  if (missing.length > 0) {
    throw new Error(
      `Integration test infra missing: ${missing.join(", ")}. Start docker compose (postgres/qdrant/redis) ` +
        `and 'npm run mock-embeddings' before setting RUN_INTEGRATION=1.`,
    );
  }
}

export async function createProjectRow(name: string, repoUrl: string) {
  const { createProject } = await import("@/lib/projects/service");
  return createProject({ name, repoUrl, defaultBranch: "main" });
}

export async function createProjectDirect(input: {
  name: string;
  repoUrl: string;
  defaultBranch?: string;
  embedding?: {
    provider?: string;
    apiUrl?: string;
    apiKey?: string;
    model?: string;
    dimensions?: number;
    batchSize?: number;
  };
}) {
  const { createProject } = await import("@/lib/projects/service");
  return createProject(input);
}

/** Polls `predicate` until it holds or the timeout elapses (worker/job tests). */
export async function waitUntil(
  predicate: () => Promise<boolean>,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const intervalMs = opts.intervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${opts.label ?? "condition"}`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** Removes every row, vector and workspace a test project created. Tolerant of already-deleted projects. */
export async function cleanupProject(projectId: string): Promise<void> {
  const { prisma } = await import("@/lib/prisma");
  const { deleteProjectVectors } = await import("@/lib/qdrant");
  const { removeWorkspace, workspaceRoot } = await import("@/lib/git/workspace");
  const db = prisma();
  await db.metricEvent.deleteMany({ where: { projectId } }).catch(() => undefined);
  await db.webhookDelivery.deleteMany({ where: { projectId } }).catch(() => undefined);
  await deleteProjectVectors(projectId).catch(() => undefined);
  await removeWorkspace(projectId).catch(() => undefined);
  // removeWorkspace only clears the repo subdir; drop the empty parent too.
  await rm(join(workspaceRoot(), projectId), { recursive: true, force: true });
  await db.project.deleteMany({ where: { id: projectId } });
}
