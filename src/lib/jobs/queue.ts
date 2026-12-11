import { Queue } from "bullmq";
import IORedis from "ioredis";
import type { JobType } from "@/generated/prisma/enums";
import { env } from "@/lib/env";
import { unavailable } from "@/lib/errors";
import { prisma } from "@/lib/prisma";

/**
 * BullMQ-backed job queue over Redis. The PostgreSQL `job` table remains the
 * source of truth; BullMQ tracks queue mechanics (retries, delays, locks).
 */

export const QUEUE_NAME = "repotrace";
/** Redis key each worker refreshes with a short TTL; its presence means a worker is alive. */
export const WORKER_HEARTBEAT_KEY = "repotrace:worker:heartbeat";

/** Payload carried by every BullMQ job; `jobId` is the PostgreSQL row id. */
export interface JobData {
  jobId: string;
  projectId: string | null;
  type: JobType;
}

let queue: Queue<JobData> | null = null;
/**
 * The ioredis connection handed to the queue. BullMQ 6 no longer exposes a
 * public `Queue.client`, so heartbeat reads go through this reference.
 */
let queueConnection: IORedis | null = null;

/**
 * Creates a Redis connection. BullMQ needs separate connections for queues
 * (fail fast when Redis is down, so API requests do not hang) and workers
 * (block and retry forever), so callers own what they create.
 */
export function createRedisConnection(role: "queue" | "worker"): IORedis {
  return new IORedis(env().REDIS_URL, {
    maxRetriesPerRequest: role === "worker" ? null : 1,
    enableOfflineQueue: role === "worker",
  });
}

export function jobQueue(): Queue<JobData> {
  if (queue) return queue;
  const connection = createRedisConnection("queue");
  // Without a listener ioredis prints every reconnect failure as unhandled.
  connection.on("error", () => undefined);
  queueConnection = connection;
  queue = new Queue<JobData>(QUEUE_NAME, { connection });
  queue.on("error", () => undefined);
  return queue;
}

export interface EnqueueJobOptions {
  /** When true, an already-queued/running job of the same type for the
   * project is reused instead of enqueuing a duplicate. */
  dedupe?: boolean;
  /** Job will be delayed by this many milliseconds (webhook debounce). */
  delayMs?: number;
  metadata?: Record<string, unknown>;
}

/** Adds (or re-adds) the BullMQ job backing a PostgreSQL job row. */
export async function addToQueue(data: JobData, delayMs?: number): Promise<void> {
  const q = jobQueue();
  // A finished BullMQ job with the same id would make `add` a silent no-op.
  const existing = await q.getJob(data.jobId);
  if (existing) await existing.remove();
  await q.add(data.type, data, {
    jobId: data.jobId,
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 500 },
    attempts: env().JOB_MAX_ATTEMPTS,
    backoff: { type: "exponential", delay: env().JOB_RETRY_BACKOFF_MS },
    delay: delayMs,
  });
}

/**
 * Creates a job row in PostgreSQL and enqueues it. Idempotent per
 * (project, type) when `dedupe` is set — duplicate webhooks and double
 * clicks never stack up identical work.
 */
export async function enqueueJob(
  projectId: string | null,
  type: JobType,
  opts: EnqueueJobOptions = {},
): Promise<string> {
  const db = prisma();
  // Without the advisory lock, concurrent deduped enqueues (duplicate
  // webhooks, double clicks) could both miss the active-job check and each
  // create a row. The lock is transaction-scoped, so it is released on
  // commit; the BullMQ add below happens after the row is durable.
  const { id: jobId, reused } = await db.$transaction(async (tx) => {
    if (opts.dedupe) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"enqueue:" + (projectId ?? "") + ":" + type}))`;
      const active = await tx.job.findFirst({
        where: { projectId, type, status: { in: ["queued", "running"] } },
        select: { id: true },
      });
      if (active) return { id: active.id, reused: true };
    }
    const created = await tx.job.create({
      data: {
        projectId,
        type,
        status: "queued",
        metadata: (opts.metadata as object) ?? undefined,
      },
      select: { id: true },
    });
    return { id: created.id, reused: false };
  });
  if (reused) return jobId;

  try {
    await addToQueue({ jobId, projectId, type }, opts.delayMs);
  } catch (err) {
    // Redis unavailable: keep the DB row but surface the failure.
    // updateMany, not update: the row may have been cascade-deleted with
    // its project while the enqueue was failing, and that must not mask
    // the queue-unavailable error with a not-found one.
    await db.job.updateMany({
      where: { id: jobId },
      data: {
        status: "failed",
        error: `Could not enqueue job: ${(err as Error).message}`.slice(0, 2000),
        completedAt: new Date(),
      },
    });
    throw unavailable("queue_unavailable", "Job queue is unavailable; try again shortly");
  }
  return jobId;
}

/**
 * Re-enqueues a failed or cancelled job under the same id. Returns false
 * when the job is not in a retryable state.
 */
export async function retryJob(jobId: string): Promise<boolean> {
  const db = prisma();
  const claimed = await db.job.updateMany({
    where: { id: jobId, status: { in: ["failed", "cancelled"] } },
    data: { status: "queued", error: null, progress: 0, stage: null, startedAt: null, completedAt: null },
  });
  if (claimed.count === 0) return false;
  // The row can vanish between the claim and this read when a delete_project
  // teardown cascades; that is "not retryable", not a server error.
  const job = await db.job.findUnique({ where: { id: jobId } });
  if (!job) return false;
  try {
    await addToQueue({ jobId: job.id, projectId: job.projectId, type: job.type });
  } catch (err) {
    // updateMany for the same vanish-race reason as in enqueueJob above.
    await db.job.updateMany({
      where: { id: jobId },
      data: {
        status: "failed",
        error: `Could not enqueue job: ${(err as Error).message}`.slice(0, 2000),
        completedAt: new Date(),
      },
    });
    throw unavailable("queue_unavailable", "Job queue is unavailable; try again shortly");
  }
  return true;
}

/**
 * Cancels a queued or running job. Returns false when the job already
 * finished. A waiting job is removed from the queue; a running one observes
 * the `cancelled` status and stops cooperatively at its next checkpoint.
 */
export async function cancelJob(jobId: string): Promise<boolean> {
  const cancelled = await prisma().job.updateMany({
    where: { id: jobId, status: { in: ["queued", "running"] } },
    data: { status: "cancelled", stage: "cancelled", completedAt: new Date() },
  });
  if (cancelled.count === 0) return false;
  try {
    const bullJob = await jobQueue().getJob(jobId);
    // Throws while a worker holds the job's lock; that worker then sees the
    // cancelled row and stops on its own.
    await bullJob?.remove();
  } catch {
    // Queue unreachable or job active — the database row is authoritative.
  }
  return true;
}

/** Waiting + active + delayed jobs, or -1 when Redis is unreachable. */
export async function queueDepth(): Promise<number> {
  try {
    const q = jobQueue();
    const [waiting, active, delayed] = await Promise.all([
      q.getWaitingCount(),
      q.getActiveCount(),
      q.getDelayedCount(),
    ]);
    return waiting + active + delayed;
  } catch {
    return -1;
  }
}

/** Timestamp of the most recent worker heartbeat, or null when no worker is alive. */
export async function workerHeartbeat(): Promise<Date | null> {
  try {
    jobQueue(); // ensures queueConnection is initialised
    if (!queueConnection) return null;
    const value = await queueConnection.get(WORKER_HEARTBEAT_KEY);
    return value ? new Date(value) : null;
  } catch {
    return null;
  }
}
