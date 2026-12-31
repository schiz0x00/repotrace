import { z } from "zod";
import { env } from "@/lib/env";
import { badRequest, conflict, notFound } from "@/lib/errors";
import { isValidBranchName } from "@/lib/git/git";
import { encryptRepoCredentials } from "@/lib/git/workspace";
import { excludePatternError, normalizeExcludePattern } from "@/lib/indexing/exclude";
import { addToQueue, enqueueJob } from "@/lib/jobs/queue";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import type { ProjectProvider } from "@/generated/prisma/enums";

/**
 * Project lifecycle: CRUD + repository configuration. Projects are data, not
 * applications — one platform instance serves arbitrarily many repositories.
 */

// ── Input schemas (shared by the REST routes) ───────────────────────────────

const branchSchema = z
  .string()
  .max(200)
  .refine(isValidBranchName, "must be a valid git branch name");

const credentialsSchema = z.object({
  token: z.string().min(1).max(4096),
  username: z.string().min(1).max(255).optional(),
});

const httpUrl = z
  .url({ protocol: /^https?$/ })
  .max(2048)
  // Credentials belong in the apiKey field (encrypted at rest), never in the
  // URL — the URL is stored in plaintext and echoed in project responses.
  .refine((value) => {
    try {
      const url = new URL(value);
      return !url.username && !url.password;
    } catch {
      return false; // the z.url check above already reports the malformed URL
    }
  }, "must not embed credentials in the URL");

const embeddingFields = {
  provider: z.string().min(1).max(100),
  apiUrl: httpUrl,
  apiKey: z.string().min(1).max(4096),
  model: z.string().min(1).max(200),
  dimensions: z.number().int().positive().max(8192),
  batchSize: z.number().int().min(1).max(512),
};

const excludePatternSchema = z
  .string()
  .trim()
  .max(500, "exclude patterns are limited to 500 characters")
  .transform((raw, ctx) => {
    const pattern = normalizeExcludePattern(raw);
    const error = excludePatternError(pattern);
    if (error) ctx.addIssue({ code: "custom", message: `Invalid exclude pattern ${JSON.stringify(raw)}: ${error}` });
    return pattern;
  });

const excludePatternsSchema = z
  .array(excludePatternSchema)
  .max(100, "at most 100 exclude patterns are allowed")
  .transform((patterns) => [...new Set(patterns)]);

export const createProjectSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).nullish(),
  repoUrl: z.string().min(1).max(2048),
  provider: z.enum(["github", "gitlab", "bitbucket", "generic"]).optional(),
  defaultBranch: branchSchema.optional(),
  credentials: credentialsSchema.nullish(),
  embedding: z.object(embeddingFields).partial().optional(),
  excludePatterns: excludePatternsSchema.optional(),
});

export const updateProjectSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().max(2000).nullable(),
    defaultBranch: branchSchema,
    repoUrl: z.string().min(1).max(2048),
    /** null removes stored credentials. */
    credentials: credentialsSchema.nullable(),
    /** Replaces the whole list; [] clears it. */
    excludePatterns: excludePatternsSchema,
    /** A null field clears that per-project override (falls back to env). */
    embedding: z
      .object({
        provider: embeddingFields.provider.nullable(),
        apiUrl: embeddingFields.apiUrl.nullable(),
        apiKey: embeddingFields.apiKey.nullable(),
        model: embeddingFields.model.nullable(),
        dimensions: embeddingFields.dimensions.nullable(),
        batchSize: embeddingFields.batchSize.nullable(),
      })
      .partial(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: "No fields to update" });

export type ProjectInput = z.infer<typeof createProjectSchema>;
export type ProjectUpdate = z.infer<typeof updateProjectSchema>;

// ── Helpers ─────────────────────────────────────────────────────────────────

export function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60)
      .replace(/-+$/g, "") || "project"
  );
}

/**
 * Validates and canonicalizes a repository URL. Accepts http(s), ssh,
 * scp-style (`git@host:path`), provider shorthand (`github.com/owner/repo`)
 * and — when ALLOW_LOCAL_REPOS permits — file:// URLs.
 */
export function normalizeRepoUrl(url: string): string {
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw badRequest("invalid_repo_url", "Repository URL is not a valid URL");
    }
    if (parsed.username || parsed.password) {
      throw badRequest(
        "invalid_repo_url",
        "Do not embed credentials in the repository URL; supply them in the credentials field (encrypted at rest)",
      );
    }
    // Store the canonicalised form: WHATWG URL parsing strips tabs/newlines
    // and encodes spaces, which git's own URL parser would read differently.
    return parsed.href;
  }
  if (/^ssh:\/\/[\w.@:-]+\/\S+$/i.test(trimmed) || /^[\w.-]+@[\w.-]+:[\w./~-]+$/.test(trimmed)) {
    return trimmed;
  }
  if (/^file:\/\/\/\S+$/i.test(trimmed)) {
    if (!env().ALLOW_LOCAL_REPOS) {
      throw badRequest(
        "local_repos_disabled",
        "file:// repositories are disabled on this instance (set ALLOW_LOCAL_REPOS=true to enable)",
      );
    }
    return trimmed;
  }
  // github.com/owner/repo shorthand
  const match = trimmed.match(/^(github\.com|gitlab\.com|bitbucket\.org)\/[\w.-]+\/[\w.-]+$/);
  if (match) return `https://${match[0]}`;
  throw badRequest("invalid_repo_url", "Repository URL must be http(s), ssh, file, or provider shorthand");
}

function guessProvider(url: string): ProjectProvider {
  if (/[/@]github\.com[/:]/i.test(url)) return "github";
  if (/[/@]gitlab\.com[/:]/i.test(url)) return "gitlab";
  if (/[/@]bitbucket\.org[/:]/i.test(url)) return "bitbucket";
  return "generic";
}

function isUniqueViolation(err: unknown, field: string): boolean {
  const e = err as {
    code?: string;
    meta?: {
      target?: unknown;
      // Prisma 7 with a driver adapter reports the constraint here instead
      // of `target`: meta.driverAdapterError.cause.constraint.index is the
      // Postgres index name (e.g. "project_slug_key").
      driverAdapterError?: { cause?: { constraint?: { index?: string } } };
    };
  };
  if (e?.code !== "P2002") return false;
  const index = e.meta?.driverAdapterError?.cause?.constraint?.index;
  if (index) return index.includes(field);
  const target = e.meta?.target;
  if (Array.isArray(target)) return target.includes(field);
  return typeof target === "string" && target.includes(field);
}

// ── CRUD ────────────────────────────────────────────────────────────────────

export async function createProject(input: ProjectInput) {
  const db = prisma();
  const url = normalizeRepoUrl(input.repoUrl);
  const provider = input.provider ?? guessProvider(url);
  const branch = input.defaultBranch || "main";
  if (!isValidBranchName(branch)) throw badRequest("invalid_branch", "Invalid branch name");
  const credentialsEncrypted = input.credentials?.token
    ? encryptRepoCredentials({ token: input.credentials.token, username: input.credentials.username })
    : null;
  const embeddingApiKeyEnc = input.embedding?.apiKey
    ? encryptRepoCredentials({ token: input.embedding.apiKey })
    : null;

  const base = slugify(input.name);
  // The unique index on slug arbitrates concurrent creates; retry with a suffix.
  for (let attempt = 1; attempt <= 50; attempt++) {
    const slug = attempt === 1 ? base : `${base.slice(0, 56)}-${attempt}`;
    try {
      return await db.project.create({
        data: {
          name: input.name.trim(),
          slug,
          description: input.description ?? null,
          provider,
          repoUrl: url,
          defaultBranch: branch,
          excludePatterns: input.excludePatterns,
          embeddingProvider: input.embedding?.provider,
          embeddingApiUrl: input.embedding?.apiUrl,
          embeddingApiKeyEnc,
          embeddingModel: input.embedding?.model,
          embeddingDimensions: input.embedding?.dimensions,
          embeddingBatchSize: input.embedding?.batchSize,
          repository: {
            create: { provider, url, branch, credentialsEncrypted },
          },
        },
        include: { repository: true },
      });
    } catch (err) {
      if (!isUniqueViolation(err, "slug")) throw err;
    }
  }
  throw conflict("slug_exhausted", "Could not generate a unique project slug");
}

export async function updateProject(projectId: string, input: ProjectUpdate) {
  const db = prisma();
  // The REST schema validates this too; direct callers get the same guard
  // createProject applies.
  if (input.defaultBranch !== undefined && !isValidBranchName(input.defaultBranch)) {
    throw badRequest("invalid_branch", "Invalid branch name");
  }
  const url = input.repoUrl !== undefined ? normalizeRepoUrl(input.repoUrl) : undefined;

  // Serialize updates per project. The embedding-version decision below is
  // a read-check-write against the current row: two concurrent model
  // changes would otherwise both read the same version and both write
  // version+1, mixing vectors from different models under one version.
  // The advisory lock is transaction-scoped (the pattern enqueueJob and
  // the worker's claimJob use), so it is held until the update commits.
  const { project, indexJobId } = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"project-embedding:" + projectId}))`;

    const data: Prisma.ProjectUpdateInput = {};
    if (input.name !== undefined) data.name = input.name.trim();
    if (input.description !== undefined) data.description = input.description;
    if (input.defaultBranch !== undefined) data.defaultBranch = input.defaultBranch;
    if (url !== undefined) {
      data.repoUrl = url;
      data.provider = guessProvider(url);
    }
    const embedding = input.embedding;
    if (embedding) {
      if (embedding.provider !== undefined) data.embeddingProvider = embedding.provider;
      if (embedding.apiUrl !== undefined) data.embeddingApiUrl = embedding.apiUrl;
      if (embedding.apiKey !== undefined) {
        data.embeddingApiKeyEnc = embedding.apiKey ? encryptRepoCredentials({ token: embedding.apiKey }) : null;
      }
      if (embedding.model !== undefined) data.embeddingModel = embedding.model;
      if (embedding.dimensions !== undefined) data.embeddingDimensions = embedding.dimensions;
      if (embedding.batchSize !== undefined) data.embeddingBatchSize = embedding.batchSize;

      // Vectors from different models are not comparable. A model or dimension
      // change starts a new embedding version: search ignores the old vectors
      // and a `reembed` job replaces them.
      const current = await tx.project.findUnique({
        where: { id: projectId },
        select: { embeddingModel: true, embeddingDimensions: true, embeddingVersion: true },
      });
      if (!current) throw notFound("project_not_found", "Project not found");
      const modelChanged = embedding.model !== undefined && embedding.model !== current.embeddingModel;
      const dimensionsChanged =
        embedding.dimensions !== undefined && embedding.dimensions !== current.embeddingDimensions;
      if (modelChanged || dimensionsChanged) {
        data.embeddingVersion = (current.embeddingVersion ?? env().EMBEDDING_VERSION) + 1;
      }
    }

    // The repository row mirrors branch / url / credentials.
    const repo: Prisma.RepositoryUpdateInput = {};
    if (input.defaultBranch !== undefined) repo.branch = input.defaultBranch;
    if (url !== undefined) {
      repo.url = url;
      repo.provider = guessProvider(url);
      // A different repository shares no history with the indexed commit.
      repo.lastKnownCommit = null;
    }
    if (input.credentials !== undefined) {
      repo.credentialsEncrypted = input.credentials
        ? encryptRepoCredentials({ token: input.credentials.token, username: input.credentials.username })
        : null;
    }
    if (Object.keys(repo).length > 0) data.repository = { update: repo };

    let excludesChanged = false;
    if (input.excludePatterns !== undefined) {
      data.excludePatterns = input.excludePatterns;
      const current = await tx.project.findUnique({
        where: { id: projectId },
        select: { excludePatterns: true },
      });
      if (!current) throw notFound("project_not_found", "Project not found");
      // Order has no effect on what is excluded.
      excludesChanged = !sameMembers(current.excludePatterns, input.excludePatterns);
    }

    let project;
    try {
      project = await tx.project.update({
        where: { id: projectId },
        data,
        include: { repository: true },
      });
    } catch (err) {
      if ((err as { code?: string })?.code === "P2025") throw notFound("project_not_found", "Project not found");
      throw err;
    }
    if (!excludesChanged) return { project, indexJobId: null };

    // Always a new job, never a deduplicated one: a running job has already
    // read the old list, and a queued one could be claimed before this
    // commits. Jobs of a project run one at a time, so this one has the last
    // word, and it is cheap because unchanged files are skipped by hash.
    const job = await tx.job.create({
      data: { projectId, type: "initial_index", status: "queued", metadata: { source: "exclude_patterns" } },
      select: { id: true },
    });
    return { project, indexJobId: job.id };
  });

  if (indexJobId) await tryEnqueueIndexJob(projectId, indexJobId);
  return { ...project, indexJobId };
}

/** How long a saved update waits for Redis before answering without it. */
const ENQUEUE_TIMEOUT_MS = 3_000;

/**
 * Unlike enqueueJob, leaves the row `queued` when Redis cannot be reached: the
 * worker's reconciliation picks it up later. Failing the request would lose
 * the cleanup, because a retried update sees no change. The wait is bounded
 * because a queue that has never connected does not reject, it stays pending.
 */
async function tryEnqueueIndexJob(projectId: string, jobId: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      addToQueue({ jobId, projectId, type: "initial_index" }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ENQUEUE_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // Reconciliation covers this too.
  } finally {
    clearTimeout(timer);
  }
}

function sameMembers(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((item) => right.has(item));
}

/** Enqueues asynchronous teardown (vectors, workspace, rows) in the worker. */
export async function deleteProject(projectId: string): Promise<string> {
  // Enqueue the teardown FIRST. If Redis is down, enqueueJob throws (503)
  // with the project — and every other job — untouched. Cancelling first
  // would leave the project's jobs cancelled with no teardown enqueued.
  const jobId = await enqueueJob(projectId, "delete_project", { dedupe: true });
  try {
    // Stop work that would otherwise race the teardown. Best effort: the
    // worker serialises jobs per project (a running job finishes or stops
    // at its next cancellation checkpoint before the teardown is claimed,
    // and a queued job whose row was cascade-deleted is skipped), so a
    // failed cancel can waste work but cannot corrupt the teardown.
    await prisma().job.updateMany({
      where: { projectId, status: { in: ["queued", "running"] }, type: { not: "delete_project" } },
      data: { status: "cancelled", stage: "cancelled", completedAt: new Date() },
    });
  } catch {
    // The teardown is already enqueued; still report success.
  }
  return jobId;
}

export async function listProjects(opts: { includeStats?: boolean; projectId?: string } = {}) {
  const db = prisma();
  const projects = await db.project.findMany({
    where: opts.projectId ? { id: opts.projectId } : undefined,
    // id tie-break: projects sharing a name must list in a stable order.
    orderBy: [{ name: "asc" }, { id: "asc" }],
    include: { repository: true },
  });
  if (!opts.includeStats) return projects.map((p) => projectToDto(p));

  const ids = projects.map((p) => p.id);
  const byProject = { by: ["projectId"] as ["projectId"], _count: true as const };
  const [files, symbols, chunks, jobs] = await Promise.all([
    db.file.groupBy({ ...byProject, where: { projectId: { in: ids }, status: "indexed" } }),
    db.symbol.groupBy({ ...byProject, where: { projectId: { in: ids } } }),
    db.chunk.groupBy({ ...byProject, where: { projectId: { in: ids } } }),
    db.job.groupBy({ ...byProject, where: { projectId: { in: ids }, status: { in: ["queued", "running"] } } }),
  ]);
  const count = (rows: { projectId: string | null; _count: number }[], id: string) =>
    rows.find((r) => r.projectId === id)?._count ?? 0;
  return projects.map((p) => ({
    ...projectToDto(p),
    stats: {
      projectId: p.id,
      files: count(files, p.id),
      symbols: count(symbols, p.id),
      chunks: count(chunks, p.id),
      activeJobs: count(jobs, p.id),
    },
  }));
}

export async function requireProjectByIdOrSlug(idOrSlug: string) {
  const db = prisma();
  // IDs are primary: a slug crafted to equal another project's id must not
  // make the lookup nondeterministic (findFirst over an OR has no order).
  const byId = await db.project.findUnique({
    where: { id: idOrSlug },
    include: { repository: true },
  });
  if (byId) return byId;
  const bySlug = await db.project.findUnique({
    where: { slug: idOrSlug },
    include: { repository: true },
  });
  if (!bySlug) throw notFound("project_not_found", "Project not found");
  return bySlug;
}

export type ProjectWithRepository = Awaited<ReturnType<typeof requireProjectByIdOrSlug>>;

/** Public representation of a project. Never includes secrets. */
export function projectToDto(project: ProjectWithRepository) {
  return {
    id: project.id,
    name: project.name,
    slug: project.slug,
    description: project.description,
    provider: project.provider,
    repoUrl: project.repoUrl,
    defaultBranch: project.defaultBranch,
    excludePatterns: project.excludePatterns,
    status: project.status,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    embedding: {
      provider: project.embeddingProvider,
      apiUrl: project.embeddingApiUrl,
      model: project.embeddingModel,
      dimensions: project.embeddingDimensions,
      batchSize: project.embeddingBatchSize,
      version: project.embeddingVersion,
      hasApiKey: !!project.embeddingApiKeyEnc,
    },
    repository: project.repository
      ? {
          lastKnownCommit: project.repository.lastKnownCommit,
          lastSuccessfulSync: project.repository.lastSuccessfulSync,
          syncStatus: project.repository.syncStatus,
          syncError: project.repository.syncError,
          hasCredentials: !!project.repository.credentialsEncrypted,
        }
      : null,
  };
}
