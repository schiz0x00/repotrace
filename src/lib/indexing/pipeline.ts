import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { compileExcludePatterns } from "@/lib/indexing/exclude";
import { parseFile, preloadGrammars, type ParsedFile } from "@/lib/indexing/parser";
import {
  EmbeddingNotConfiguredError,
  embedTexts,
  isEmbeddingConfigured,
  resolveEmbeddingConfig,
  type EmbeddingConfig,
} from "@/lib/embedding/provider";
import {
  deleteOtherVersions,
  deleteStaleVectorsForFile,
  deleteVectorsForFile,
  ensureCollection,
  pointIdFor,
  upsertVectors,
  type VectorPoint,
} from "@/lib/qdrant";
import { env } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import {
  cloneRepository,
  commitRange,
  currentHead,
  diffFiles,
  fetchAndCheckout,
  isAncestor,
  isUsableClone,
  latestCommit,
  listFiles,
  type GitChange,
  type GitCommit,
} from "@/lib/git/git";
import { decryptRepoCredentials, ensureWorkspace, pruneWorkspaces } from "@/lib/git/workspace";

export type IndexMode = "initial" | "incremental" | "full" | "reembed";

export interface IndexJobContext {
  projectId: string;
  /**
   * initial / incremental — skip files whose content hash is unchanged;
   * full / reembed — reprocess every file (reembed also drops vectors of
   * other embedding versions).
   */
  mode: IndexMode;
  onProgress?: (progress: number, stage: string) => void;
  isCancelled?: () => Promise<boolean> | boolean;
  /** Aborted when the owning job is cancelled or the worker shuts down; forwarded to embedding calls so a long batch stops promptly. */
  signal?: AbortSignal;
}

export interface IndexResult {
  filesProcessed: number;
  filesSkipped: number;
  filesFailed: number;
  filesDeleted: number;
  chunksProcessed: number;
  embeddingsGenerated: number;
  vectorsWritten: number;
  /** First failures, for the job record (capped). */
  failedFiles: { path: string; error: string }[];
}

export class CancelledError extends Error {
  constructor() {
    super("Job cancelled");
    this.name = "CancelledError";
  }
}

/** Paths never indexed, regardless of repository. */
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "dist",
  "build",
  "target",
  ".next",
  "__pycache__",
  ".cache",
  "coverage",
  ".pytest_cache",
  "vendor",
  "bower_components",
  ".terraform",
  "Pods",
  ".gradle",
  ".idea",
  ".vscode",
]);

/** Files that are obviously not source: binaries, archives, lockfiles, generated bundles. */
const SKIP_FILE_PATTERN =
  /\.(png|jpe?g|gif|svg|ico|webp|bmp|tiff|woff2?|ttf|otf|eot|mp4|mp3|mov|avi|pdf|zip|gz|tar|tgz|bz2|7z|jar|war|class|pyc|o|a|so|dylib|dll|exe|wasm|lock|lockb|map)$|\.min\.(js|css)$|(^|\/)(\.gitignore|\.dockerignore|\.gitmodules|package-lock\.json|pnpm-lock\.yaml)$/i;

const MAX_REPORTED_FAILURES = 50;
const PROGRESS_INTERVAL_MS = 1000;

export function shouldSkipPath(path: string): boolean {
  return path.split("/").some((part) => SKIP_DIRS.has(part)) || SKIP_FILE_PATTERN.test(path);
}

interface KnownFile {
  id: string;
  hash: string;
  status: string;
  lastIndexedAt: Date | null;
}

interface RunState {
  projectId: string;
  repositoryId: string;
  workspace: string;
  commit: string;
  embedding: EmbeddingConfig;
  mode: IndexMode;
  result: IndexResult;
  known: Map<string, KnownFile>;
  /** The project's own exclude patterns, as read when the job started. */
  isExcluded: (path: string) => boolean;
  signal?: AbortSignal;
}

/**
 * Runs an indexing job and keeps the project's status truthful: `synced` on
 * success, `error` on failure, and the pre-run state after a cancellation.
 */
export async function runIndexJob(ctx: IndexJobContext): Promise<IndexResult> {
  const db = prisma();
  try {
    return await indexProject(ctx);
  } catch (err) {
    const repo = await db.repository.findUnique({
      where: { projectId: ctx.projectId },
      select: { lastKnownCommit: true },
    });
    const status = err instanceof CancelledError ? (repo?.lastKnownCommit ? "synced" : "created") : "error";
    await db.project.updateMany({ where: { id: ctx.projectId }, data: { status } });
    throw err;
  }
}

async function indexProject(ctx: IndexJobContext): Promise<IndexResult> {
  const db = prisma();
  const project = await db.project.findUnique({
    where: { id: ctx.projectId },
    include: { repository: true },
  });
  if (!project?.repository) {
    throw new Error(`Project ${ctx.projectId} has no repository configured`);
  }
  const repo = project.repository;
  const isExcluded = compileExcludePatterns(project.excludePatterns);
  const cancelled = async () => {
    if (ctx.isCancelled && (await ctx.isCancelled())) throw new CancelledError();
  };

  const embedding = await resolveEmbeddingConfig(project.id);
  if (!isEmbeddingConfigured(embedding)) throw new EmbeddingNotConfiguredError();
  await preloadGrammars();

  let lastProgress = 0;
  const progress = (pct: number, stage: string, force = false) => {
    if (!force && Date.now() - lastProgress < PROGRESS_INTERVAL_MS) return;
    lastProgress = Date.now();
    ctx.onProgress?.(pct, stage);
  };

  // ── Sync ────────────────────────────────────────────────────────────────
  progress(2, "syncing repository", true);
  await db.project.update({ where: { id: project.id }, data: { status: "syncing" } });
  const workspace = await syncProjectRepository(project.id);
  await cancelled();
  // After a successful sync this only fails for an empty repository (unborn
  // HEAD); the full scan below then indexes zero files.
  const head = await currentHead(workspace).catch(() => "");

  // Full and re-embed runs rewrite every vector, so they may rebuild a
  // collection whose dimensions no longer match the embedding model.
  const rewritesEverything = ctx.mode === "full" || ctx.mode === "reembed";
  await ensureCollection(project.id, embedding.dimensions, { recreateOnMismatch: rewritesEverything });

  // ── Change detection ────────────────────────────────────────────────────
  const known = new Map<string, KnownFile>(
    (
      await db.file.findMany({
        where: { repositoryId: repo.id },
        select: { id: true, path: true, hash: true, status: true, lastIndexedAt: true },
      })
    ).map((f) => [f.path, f]),
  );
  const fromCommit = repo.lastKnownCommit;
  const hasHistory = !!fromCommit && head !== "" && (await isAncestor(workspace, fromCommit, head));
  const creds = decryptRepoCredentials(repo.credentialsEncrypted);

  let changes: GitChange[];
  if (ctx.mode === "incremental" && hasHistory) {
    changes = fromCommit === head ? [] : await diffFiles(workspace, fromCommit!, head, creds);
    // Files that failed last time are retried even when git reports no change.
    const touched = new Set(changes.map((c) => c.path));
    for (const [path, file] of known) {
      if (touched.has(path)) continue;
      // Indexed paths that are excluded by now go, which finishes the work of
      // a cleanup job that was cancelled or failed.
      if (isExcluded(path)) changes.push({ status: "D", path });
      else if (file.status === "failed") changes.push({ status: "M", path });
    }
  } else {
    // Full scan (first index, explicit full/reembed, or rewritten history):
    // every tracked file is a candidate and anything no longer tracked goes.
    const tracked = await listFiles(workspace);
    const trackedSet = new Set(tracked);
    changes = tracked.map((path) => ({ status: "M" as const, path }));
    for (const path of known.keys()) {
      if (!trackedSet.has(path)) changes.push({ status: "D", path });
    }
  }

  if (head) await recordCommits(repo.id, workspace, hasHistory ? fromCommit : null, head);
  progress(10, "changed files detected", true);

  // ── Process files ───────────────────────────────────────────────────────
  const state: RunState = {
    projectId: project.id,
    repositoryId: repo.id,
    workspace,
    commit: head,
    embedding,
    mode: ctx.mode,
    known,
    isExcluded,
    signal: ctx.signal,
    result: {
      filesProcessed: 0,
      filesSkipped: 0,
      filesFailed: 0,
      filesDeleted: 0,
      chunksProcessed: 0,
      embeddingsGenerated: 0,
      vectorsWritten: 0,
      failedFiles: [],
    },
  };
  const { result } = state;

  for (let i = 0; i < changes.length; i++) {
    await cancelled();
    const { path, status } = changes[i];
    if (status === "D") {
      if (await removeFromIndex(state, path)) result.filesDeleted += 1;
    } else {
      let outcome: FileOutcome;
      try {
        outcome = await processFile(state, path);
      } catch (err) {
        // Cancellation is job-level, never a per-file failure.
        if (err instanceof CancelledError) throw err;
        // One bad file must never take the whole job down with it.
        outcome = { failed: (err as Error).message || "Unknown error" };
        await markFileFailed(state, path, outcome.failed).catch(() => undefined);
      }
      if (outcome === "indexed") result.filesProcessed += 1;
      else if (outcome === "skipped") result.filesSkipped += 1;
      else if (outcome === "removed") result.filesDeleted += 1;
      else {
        result.filesFailed += 1;
        if (result.failedFiles.length < MAX_REPORTED_FAILURES) {
          result.failedFiles.push({ path, error: outcome.failed.slice(0, 500) });
        }
      }
    }
    progress(10 + Math.round(((i + 1) / changes.length) * 85), `indexing files (${i + 1}/${changes.length})`);
  }

  // Nothing got through: a systemic problem (embedding API down, bad
  // credentials), not a property of individual files. Fail the job so it is
  // retried instead of reporting an empty index as success.
  if (result.filesFailed > 0 && result.filesProcessed === 0) {
    throw new Error(
      `Indexing failed for all ${result.filesFailed} file(s): ${result.failedFiles[0]?.error ?? "unknown error"}`,
    );
  }

  if (ctx.mode === "reembed") {
    await deleteOtherVersions(project.id, embedding.version);
  }

  // ── Final state ─────────────────────────────────────────────────────────
  // Failed files stay flagged in the file table and are retried by the next
  // incremental run, so the indexed commit can safely advance.
  await db.repository.update({ where: { id: repo.id }, data: { lastKnownCommit: head || null } });
  await db.project.update({ where: { id: project.id }, data: { status: "synced" } });
  await pruneWorkspaces().catch(() => 0);
  progress(100, "completed", true);
  return result;
}

type FileOutcome = "indexed" | "skipped" | "removed" | { failed: string };

/** Drops a path that should no longer be indexed; reports what happened. */
async function dropPath(state: RunState, path: string): Promise<FileOutcome> {
  return (await removeFromIndex(state, path)) ? "removed" : "skipped";
}

async function processFile(state: RunState, path: string): Promise<FileOutcome> {
  const { workspace, repositoryId, projectId, commit, embedding, mode, result, known, signal } = state;
  const db = prisma();

  if (shouldSkipPath(path) || state.isExcluded(path)) return dropPath(state, path);

  const absolute = join(workspace, path);
  let size: number;
  try {
    // lstat: a tracked symlink could point outside the clone; never follow it.
    const info = await lstat(absolute);
    if (!info.isFile()) return dropPath(state, path); // symlink, submodule, …
    size = info.size;
  } catch {
    return dropPath(state, path);
  }
  if (size === 0 || size > env().MAX_FILE_SIZE_BYTES) return dropPath(state, path);

  const buf = await readFile(absolute);
  if (buf.includes(0)) return dropPath(state, path); // binary
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return dropPath(state, path); // not UTF-8 text
  }
  const hash = createHash("sha256").update(buf).digest("hex");

  const existing = known.get(path);
  const unchanged = existing?.hash === hash && existing.status === "indexed" && existing.lastIndexedAt !== null;
  if (unchanged && (mode === "incremental" || mode === "initial")) return "skipped";

  const parsed = parseFile(path, content);

  let vectors: number[][];
  try {
    vectors = await embedTexts(embedding, parsed.chunks.map((c) => c.content), { projectId, signal });
  } catch (err) {
    // An aborted embedding call means the job itself was cancelled; do not
    // flag the file failed for it.
    if (signal?.aborted) throw new CancelledError();
    const message = (err as Error).message;
    await markFileFailed(state, path, message, { hash, size, language: parsed.language });
    return { failed: message };
  }
  // ── PostgreSQL: replace the file's rows atomically ──────────────────────
  // The file is written as `failed` first and only promoted to `indexed`
  // once its vectors are in Qdrant: a crash in between leaves a row the
  // next incremental run retries, never a silently half-indexed file.
  const fileId = existing?.id ?? randomUUID();
  const { symbolRows, chunkRows } = buildRows(parsed, { projectId, fileId, embedding });
  await db.$transaction([
    db.file.upsert({
      where: { repositoryId_path: { repositoryId, path } },
      create: {
        id: fileId,
        projectId,
        repositoryId,
        path,
        language: parsed.language,
        hash,
        size,
        status: "failed",
        error: "Indexing did not complete",
        lastIndexedCommit: commit,
      },
      update: {
        hash,
        size,
        language: parsed.language,
        status: "failed",
        error: "Indexing did not complete",
        lastIndexedCommit: commit,
      },
    }),
    db.chunk.deleteMany({ where: { fileId } }),
    db.symbol.deleteMany({ where: { fileId } }),
    db.symbol.createMany({ data: symbolRows }),
    db.chunk.createMany({ data: chunkRows }),
  ]);
  known.set(path, { id: fileId, hash, status: "failed", lastIndexedAt: null });

  // ── Qdrant: write the new vectors, then drop the file's previous ones ───
  const points: VectorPoint[] = chunkRows.map((row, i) => {
    const chunk = parsed.chunks[i];
    return {
      id: pointIdFor(row.id),
      vector: vectors[i],
      payload: {
        project_id: projectId,
        file_id: fileId,
        chunk_id: row.id,
        path,
        symbol: chunk.symbolName,
        kind: chunk.kind,
        language: parsed.language,
        module: chunk.symbolName ? chunk.symbolName.split(".")[0] : null,
        start_line: chunk.startLine,
        end_line: chunk.endLine,
        content_hash: row.contentHash,
        embedding_model: embedding.model,
        embedding_version: embedding.version,
        chunk_type: row.chunkType,
        content: chunk.content,
      },
    };
  });
  await upsertVectors(projectId, points);
  await deleteStaleVectorsForFile(
    projectId,
    fileId,
    points.map((p) => p.id),
  );
  result.vectorsWritten += points.length;

  const lastIndexedAt = new Date();
  await db.file.update({
    where: { id: fileId },
    // A parse note (fallback chunking) is kept on the row for the dashboard.
    data: { status: "indexed", error: parsed.error, lastIndexedAt },
  });
  known.set(path, { id: fileId, hash, status: "indexed", lastIndexedAt });
  // Counters advance only once the file is fully indexed, so a file that
  // fails part-way does not inflate the job's reported totals.
  result.chunksProcessed += parsed.chunks.length;
  result.embeddingsGenerated += vectors.length;
  return "indexed";
}

/** Builds symbol and chunk rows with client-generated ids so they can reference each other. */
function buildRows(
  parsed: ParsedFile,
  ctx: { projectId: string; fileId: string; embedding: EmbeddingConfig },
) {
  // File-level imports/calls are inherited by top-level symbols so dependency
  // lookups return the module's imports regardless of which symbol is queried.
  // Matched on the parser's explicit marker, not shape: a genuine one-line
  // module declaration at line 1 (e.g. `namespace NS { ... }`) has the same
  // shape and must not lend its calls/imports to top-level symbols.
  const fileSymbol = parsed.symbols.find((s) => s.isFileSymbol);
  const symbolRows = parsed.symbols.map((sym) => {
    const inherit = sym.parentName === null && fileSymbol && sym !== fileSymbol;
    return {
      id: randomUUID(),
      projectId: ctx.projectId,
      fileId: ctx.fileId,
      name: sym.name,
      qualifiedName: sym.qualifiedName,
      kind: sym.kind,
      language: parsed.language,
      startLine: sym.startLine,
      endLine: sym.endLine,
      parentName: sym.parentName,
      metadata: {
        calls: dedupe(inherit ? [...sym.calls, ...fileSymbol.calls] : sym.calls),
        imports: dedupe(inherit ? [...sym.imports, ...fileSymbol.imports] : sym.imports),
        extends: dedupe(sym.extends),
        implements: dedupe(sym.implements),
      },
    };
  });
  const chunkRows = parsed.chunks.map((chunk) => ({
    id: randomUUID(),
    projectId: ctx.projectId,
    fileId: ctx.fileId,
    symbolId: chunk.symbolIndex !== null ? symbolRows[chunk.symbolIndex]?.id : undefined,
    content: chunk.content,
    contentHash: createHash("sha256").update(chunk.content).digest("hex"),
    chunkType: chunk.chunkType,
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    embeddingModel: ctx.embedding.model,
    embeddingVersion: ctx.embedding.version,
    status: "embedded" as const,
  }));
  return { symbolRows, chunkRows };
}

function dedupe(items: string[]): string[] {
  return [...new Set(items.filter(Boolean))];
}

/** Records a file as failed so the dashboard shows it and the next run retries it. */
async function markFileFailed(
  state: RunState,
  path: string,
  error: string,
  meta: { hash?: string; size?: number; language?: string } = {},
): Promise<void> {
  const data = {
    status: "failed" as const,
    error: error.slice(0, 2000),
    lastIndexedCommit: state.commit,
    ...(meta.hash !== undefined ? { hash: meta.hash } : {}),
    ...(meta.size !== undefined ? { size: meta.size } : {}),
    ...(meta.language !== undefined ? { language: meta.language } : {}),
  };
  const file = await prisma().file.upsert({
    where: { repositoryId_path: { repositoryId: state.repositoryId, path } },
    create: {
      projectId: state.projectId,
      repositoryId: state.repositoryId,
      path,
      hash: meta.hash ?? "",
      size: meta.size ?? 0,
      language: meta.language ?? "text",
      ...data,
    },
    update: data,
  });
  state.known.set(path, { id: file.id, hash: file.hash, status: "failed", lastIndexedAt: file.lastIndexedAt });
}

/**
 * Removes a file's vectors, chunks and symbols from every index. Returns
 * false when the path was not indexed.
 */
async function removeFromIndex(state: RunState, path: string): Promise<boolean> {
  const file = state.known.get(path);
  if (!file) return false;
  await deleteVectorsForFile(state.projectId, file.id);
  // Chunks and symbols cascade from the file row.
  await prisma().file.deleteMany({ where: { id: file.id } });
  state.known.delete(path);
  return true;
}

/** Stores commit metadata for the newly indexed range (or just the tip). */
async function recordCommits(
  repositoryId: string,
  workspace: string,
  from: string | null,
  head: string,
): Promise<void> {
  let commits: GitCommit[] = [];
  if (from && from !== head) commits = await commitRange(workspace, from, head);
  else if (!from) {
    const tip = await latestCommit(workspace);
    if (tip) commits = [tip];
  }
  if (commits.length === 0) return;
  await prisma().commit.createMany({
    data: commits.map((c) => ({
      repositoryId,
      sha: c.sha,
      message: c.message.slice(0, 2000),
      author: c.author,
      authoredAt: c.authoredAt,
    })),
    skipDuplicates: true,
  });
}

/**
 * Brings the project's workspace to the tip of its branch and records the
 * outcome on the repository row. Returns the workspace path.
 */
export async function syncProjectRepository(projectId: string): Promise<string> {
  const db = prisma();
  const repo = await db.repository.findUnique({ where: { projectId } });
  if (!repo) throw new Error(`Project ${projectId} has no repository configured`);
  try {
    const workspace = await ensureWorkspace(projectId);
    const creds = decryptRepoCredentials(repo.credentialsEncrypted);
    if (await isUsableClone(workspace)) {
      await fetchAndCheckout(workspace, repo.url, repo.branch, creds);
    } else {
      // Missing, or left half-written by an interrupted clone: start clean.
      await rm(workspace, { recursive: true, force: true });
      await cloneRepository(workspace, repo.url, repo.branch, creds);
    }
    await db.repository.update({
      where: { id: repo.id },
      data: { syncStatus: "synced", syncError: null, lastSuccessfulSync: new Date() },
    });
    return workspace;
  } catch (err) {
    const message = (err as Error).message.slice(0, 2000);
    await db.repository.update({ where: { id: repo.id }, data: { syncStatus: "error", syncError: message } });
    await db.project.update({ where: { id: projectId }, data: { status: "error" } });
    throw err;
  }
}
