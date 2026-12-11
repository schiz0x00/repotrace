import "dotenv/config";
import { pathToFileURL } from "node:url";
import { DelayedError, UnrecoverableError, Worker, type Job } from "bullmq";
import type IORedis from "ioredis";
import { env } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import {
  addToQueue,
  createRedisConnection,
  jobQueue,
  queueDepth,
  QUEUE_NAME,
  WORKER_HEARTBEAT_KEY,
  type JobData,
} from "@/lib/jobs/queue";
import { redactCredentials } from "@/lib/git/git";
import { runIndexJob, syncProjectRepository, CancelledError, type IndexMode } from "@/lib/indexing/pipeline";
import { EmbeddingNotConfiguredError } from "@/lib/embedding/provider";
import { AppError } from "@/lib/errors";
import { deleteProjectVectors, DimensionMismatchError } from "@/lib/qdrant";
import { removeWorkspace } from "@/lib/git/workspace";
import { pruneObservabilityData, recordMetric } from "@/lib/metrics";
import { preloadGrammars, TreeSitterUnavailableError } from "@/lib/indexing/parser";
import type { Prisma } from "@/generated/prisma/client";
import type { JobType } from "@/generated/prisma/enums";

/**
 * Worker process — runs long operations (indexing, sync, delete) outside the
 * web process. Horizontally scalable: more worker processes = more capacity.
 * Jobs are idempotent (content-hash based), retryable, and cancellable; at
 * most one job per project runs at a time, across all workers.
 */

/** A running job refreshes its row this often; see {@link STALE_AFTER_MS}. */
const HEARTBEAT_MS = 20_000;
/** A `running` row not refreshed for this long belongs to a dead worker. */
const STALE_AFTER_MS = 5 * 60_000;
/** How long a job waits before re-checking a project that is busy. */
const BUSY_RETRY_MS = 5_000;
const CANCEL_POLL_MS = 1_000;
const SHUTDOWN_GRACE_MS = 30_000;
const MAINTENANCE_INTERVAL_MS = 6 * 3600_000;
const RECONCILE_INTERVAL_MS = 60_000;
/** A `queued` row older than this with no BullMQ job was orphaned by a crash between the row write and the enqueue. */
const QUEUED_STALE_MS = 60_000;
/** Upper bound for each disconnect step during shutdown, so a dead Redis/PostgreSQL cannot hang the exit. */
const SHUTDOWN_STEP_TIMEOUT_MS = 5_000;

const INDEX_MODES: Partial<Record<JobType, IndexMode>> = {
  initial_index: "initial",
  incremental_index: "incremental",
  full_reindex: "full",
  reembed: "reembed",
};

type Claim = "run" | "skip" | "busy";

/**
 * One-line, credential-free rendering of an error for worker logs and job
 * rows. Redis/ioredis connection errors often carry an empty `message`, so
 * the error name and `code` (e.g. ECONNREFUSED) are included; any URL
 * userinfo in the message is redacted so credentials from REDIS_URL or a
 * repository URL can never reach the logs.
 */
export function formatWorkerError(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    const head = [err.name !== "Error" ? err.name : null, typeof code === "string" && code ? code : null]
      .filter(Boolean)
      .join(" ");
    const detail = redactCredentials(err.message).trim();
    return [head, detail].filter(Boolean).join(": ") || "unknown error";
  }
  const text = redactCredentials(String(err)).trim();
  return text || "unknown error";
}

/**
 * Atomically moves the job row to `running`, unless it was cancelled or
 * deleted (skip) or another job for the same project is running (busy). A
 * per-project advisory lock makes the check-and-set safe across workers.
 */
async function claimJob(job: Job<JobData>): Promise<Claim> {
  const { jobId, projectId } = job.data;
  return prisma().$transaction(async (tx) => {
    // $executeRaw, not $queryRaw: pg_advisory_xact_lock returns void, which
    // Prisma cannot deserialize from a raw query result.
    if (projectId) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${projectId}))`;
    const row = await tx.job.findUnique({ where: { id: jobId }, select: { status: true } });
    if (!row || (row.status !== "queued" && row.status !== "running")) return "skip";
    if (projectId) {
      const busy = await tx.job.findFirst({
        where: {
          projectId,
          id: { not: jobId },
          status: "running",
          updatedAt: { gte: new Date(Date.now() - STALE_AFTER_MS) },
        },
        select: { id: true },
      });
      if (busy) return "busy";
    }
    await tx.job.update({
      where: { id: jobId },
      data: {
        status: "running",
        progress: 0,
        stage: "starting",
        error: null,
        startedAt: new Date(),
        completedAt: null,
        attempts: job.attemptsMade + 1,
      },
    });
    return "run";
  });
}

/** Updates the job row only while it is still running (never un-cancels). */
async function updateRunning(jobId: string, data: Prisma.JobUpdateManyMutationInput): Promise<void> {
  await prisma().job.updateMany({ where: { id: jobId, status: "running" }, data });
}

async function finishJob(jobId: string, result: unknown): Promise<void> {
  const db = prisma();
  const row = await db.job.findUnique({ where: { id: jobId }, select: { metadata: true } });
  if (!row) return; // delete_project removes its own row with the project
  const metadata = { ...((row.metadata as Record<string, unknown> | null) ?? {}), result };
  await updateRunning(jobId, {
    status: "completed",
    progress: 100,
    stage: "completed",
    error: null,
    completedAt: new Date(),
    metadata: metadata as Prisma.InputJsonValue,
  });
}

/** Errors a retry cannot fix: configuration the operator has to change. */
function isPermanent(err: unknown): boolean {
  return (
    err instanceof EmbeddingNotConfiguredError ||
    err instanceof DimensionMismatchError ||
    err instanceof TreeSitterUnavailableError ||
    // e.g. stored credentials but REPO_CREDENTIALS_KEY was removed: only an
    // operator action (restore the key, restart) can fix it.
    (err instanceof AppError && err.code === "encryption_not_configured")
  );
}

async function runHandler(
  job: Job<JobData>,
  isCancelled: () => Promise<boolean>,
  signal?: AbortSignal,
): Promise<unknown> {
  const { jobId, projectId, type } = job.data;
  if (!projectId) throw new UnrecoverableError(`${type} requires a project`);

  const mode = INDEX_MODES[type];
  if (mode) {
    return runIndexJob({
      projectId,
      mode,
      isCancelled,
      signal,
      onProgress: (progress, stage) => {
        void job.updateProgress(progress).catch(() => undefined);
        void updateRunning(jobId, { progress, stage }).catch(() => undefined);
      },
    });
  }

  if (type === "repository_sync") {
    await syncProjectRepository(projectId);
    // A sync that succeeds clears an earlier sync error; index state is unchanged.
    const repo = await prisma().repository.findUnique({
      where: { projectId },
      select: { lastKnownCommit: true },
    });
    await prisma().project.updateMany({
      where: { id: projectId, status: { in: ["error", "syncing"] } },
      data: { status: repo?.lastKnownCommit ? "synced" : "created" },
    });
    return { synced: true };
  }

  if (type === "delete_project") {
    await deleteProjectVectors(projectId);
    await removeWorkspace(projectId);
    const db = prisma();
    await db.$transaction([
      db.metricEvent.deleteMany({ where: { projectId } }),
      db.webhookDelivery.deleteMany({ where: { projectId } }),
      // Cascades to repository, files, symbols, chunks, commits, jobs
      // (including this one), API keys and eval questions.
      db.project.deleteMany({ where: { id: projectId } }),
    ]);
    return { deleted: true };
  }

  throw new UnrecoverableError(`No handler for job type ${type}`);
}

async function processJob(job: Job<JobData>, token?: string, signal?: AbortSignal): Promise<unknown> {
  const { jobId, projectId } = job.data;

  const claim = await claimJob(job);
  if (claim === "skip") return { skipped: true };
  if (claim === "busy") {
    await job.moveToDelayed(Date.now() + BUSY_RETRY_MS, token);
    throw new DelayedError();
  }

  const started = Date.now();
  const heartbeat = setInterval(() => {
    void updateRunning(jobId, { updatedAt: new Date() }).catch(() => undefined);
  }, HEARTBEAT_MS);

  let lastCancelCheck = 0;
  let cancelled = false;
  const isCancelled = async () => {
    if (cancelled || signal?.aborted) return true;
    if (Date.now() - lastCancelCheck < CANCEL_POLL_MS) return false;
    lastCancelCheck = Date.now();
    const row = await prisma().job.findUnique({ where: { id: jobId }, select: { status: true } });
    cancelled = !row || row.status === "cancelled";
    return cancelled;
  };

  try {
    const result = await runHandler(job, isCancelled, signal);
    await finishJob(jobId, result);
    await recordMetric("indexing_duration_ms", Date.now() - started, projectId ?? undefined);
    return result;
  } catch (err) {
    if (err instanceof CancelledError) {
      // The API already marked the row; cover cancellation by abort signal.
      await updateRunning(jobId, { status: "cancelled", stage: "cancelled", completedAt: new Date() });
      return { cancelled: true };
    }
    const message = formatWorkerError(err).slice(0, 4000);
    const permanent = isPermanent(err) || err instanceof UnrecoverableError;
    const lastAttempt = permanent || job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    await recordMetric("job_failures", 1, projectId ?? undefined);
    await updateRunning(
      jobId,
      lastAttempt
        ? { status: "failed", stage: "failed", error: message, completedAt: new Date() }
        : // Back to `queued` so the project is not blocked during the backoff.
          { status: "queued", stage: "retrying", error: message },
    );
    throw permanent && !(err instanceof UnrecoverableError) ? new UnrecoverableError(message) : err;
  } finally {
    clearInterval(heartbeat);
  }
}

export function startWorker(connection: IORedis): Worker<JobData> {
  const worker = new Worker<JobData>(QUEUE_NAME, processJob, {
    connection,
    concurrency: env().WORKER_CONCURRENCY,
  });

  worker.on("failed", (job, err) => {
    console.error(`[worker] job ${job?.id} (${job?.name}) failed: ${formatWorkerError(err)}`);
    // Jobs that fail outside the processor (stalled too often after a worker
    // crash) would otherwise stay `running` in PostgreSQL forever.
    const exhausted = !!job && (job.attemptsMade >= (job.opts.attempts ?? 1) || err instanceof UnrecoverableError);
    if (exhausted) {
      void prisma()
        .job.updateMany({
          where: { id: job.data.jobId, status: { in: ["queued", "running"] } },
          data: { status: "failed", stage: "failed", error: formatWorkerError(err).slice(0, 4000), completedAt: new Date() },
        })
        .catch(() => undefined);
    }
  });
  worker.on("error", (err) => {
    console.error(`[worker] error: ${formatWorkerError(err)}`);
  });
  return worker;
}

async function runMaintenance(): Promise<void> {
  try {
    const removed = await pruneObservabilityData(env().METRICS_RETENTION_DAYS);
    if (removed > 0) console.log(`[worker] pruned ${removed} expired metric/webhook rows`);
  } catch (err) {
    console.error(`[worker] maintenance failed: ${formatWorkerError(err)}`);
  }
}

/**
 * Re-enqueues `queued` rows that never reached BullMQ — a crash between the
 * PostgreSQL row write and the Redis enqueue in `enqueueJob`/`retryJob`
 * otherwise strands the job forever. Rows younger than QUEUED_STALE_MS are
 * left alone (their enqueue may still be in flight); rows already known to
 * BullMQ (waiting, delayed for debounce/backoff, or active) are skipped.
 * Returns the number of jobs re-enqueued.
 */
export async function reconcileQueuedJobs(now: Date = new Date()): Promise<number> {
  const stale = await prisma().job.findMany({
    where: { status: "queued", createdAt: { lt: new Date(now.getTime() - QUEUED_STALE_MS) } },
    select: { id: true, projectId: true, type: true },
    orderBy: { createdAt: "asc" },
    take: 100,
  });
  let reenqueued = 0;
  for (const row of stale) {
    try {
      if (await jobQueue().getJob(row.id)) continue;
      await addToQueue({ jobId: row.id, projectId: row.projectId, type: row.type });
      reenqueued += 1;
    } catch (err) {
      // Redis unreachable: nothing later in the batch can succeed either.
      console.error(`[worker] queued-job reconciliation stopped: ${formatWorkerError(err)}`);
      break;
    }
  }
  if (reenqueued > 0) console.log(`[worker] re-enqueued ${reenqueued} orphaned queued job(s)`);
  return reenqueued;
}

/**
 * Records the current queue depth as a metric sample. `queueDepth()` returns
 * -1 when Redis is unreachable; that sentinel is not a depth and is never
 * recorded. Called from the 60s reconcile loop so the `queue_depth` metric
 * has a usable time series.
 */
export async function recordQueueDepthMetric(): Promise<void> {
  const depth = await queueDepth();
  if (depth >= 0) await recordMetric("queue_depth", depth);
}

async function runReconcile(): Promise<void> {
  try {
    await reconcileQueuedJobs();
    await recordQueueDepthMetric();
  } catch (err) {
    console.error(`[worker] queued-job reconciliation failed: ${formatWorkerError(err)}`);
  }
}

/** Awaits `promise`, giving up (without error) after `ms`. */
async function bounded(promise: Promise<unknown> | undefined, ms: number): Promise<void> {
  if (!promise) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function main(): Promise<void> {
  const concurrency = env().WORKER_CONCURRENCY; // validates the environment up front
  // Filled in as startup progresses; the shutdown handler (registered first)
  // reads whatever exists at signal time.
  const state: {
    worker?: Worker<JobData>;
    connection?: IORedis;
    heartbeat?: NodeJS.Timeout;
    maintenance?: NodeJS.Timeout;
    reconcile?: NodeJS.Timeout;
  } = {};

  // Registered before any awaited startup work so a signal during grammar
  // preload still gets a clean exit instead of the default termination.
  // A second signal forces immediate exit; the first drains gracefully:
  // BullMQ `close()` stops fetching new jobs and waits for active ones, but
  // a later `close(true)` cannot force it (the first close wins), so the
  // drain is raced against the grace deadline explicitly. Jobs still
  // running at the deadline are left `running` in PostgreSQL and detected
  // as stalled by BullMQ on the next start.
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      console.log(`[worker] second ${signal} received, forcing exit`);
      process.exit(0);
    }
    shuttingDown = true;
    console.log(`[worker] ${signal} received, finishing active jobs (up to ${SHUTDOWN_GRACE_MS / 1000}s)...`);
    if (state.heartbeat) clearInterval(state.heartbeat);
    if (state.maintenance) clearInterval(state.maintenance);
    if (state.reconcile) clearInterval(state.reconcile);
    void (async () => {
      let graceTimer: NodeJS.Timeout | undefined;
      const expired = await Promise.race([
        (state.worker?.close() ?? Promise.resolve()).then(() => false),
        new Promise<boolean>((resolve) => {
          graceTimer = setTimeout(() => resolve(true), SHUTDOWN_GRACE_MS);
        }),
      ]);
      if (graceTimer) clearTimeout(graceTimer);
      if (expired) {
        console.log("[worker] shutdown grace expired; releasing in-flight jobs (stalled recovery will re-run them)");
      }
      await bounded(state.connection?.quit(), SHUTDOWN_STEP_TIMEOUT_MS);
      await bounded(prisma().$disconnect(), SHUTDOWN_STEP_TIMEOUT_MS);
      process.exit(0);
    })();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await preloadGrammars();
  state.connection = createRedisConnection("worker");
  state.worker = startWorker(state.connection);
  console.log(`[worker] started with concurrency ${concurrency}, waiting for jobs...`);

  // Liveness signal for the health endpoint.
  const conn = state.connection;
  const beat = () =>
    void conn
      .set(WORKER_HEARTBEAT_KEY, new Date().toISOString(), "EX", Math.ceil((HEARTBEAT_MS * 3) / 1000))
      .catch(() => undefined);
  beat();
  state.heartbeat = setInterval(beat, HEARTBEAT_MS);

  void runMaintenance();
  state.maintenance = setInterval(() => void runMaintenance(), MAINTENANCE_INTERVAL_MS);
  void runReconcile();
  state.reconcile = setInterval(() => void runReconcile(), RECONCILE_INTERVAL_MS);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[worker] fatal: ${formatWorkerError(err)}`);
    process.exit(1);
  });
}
