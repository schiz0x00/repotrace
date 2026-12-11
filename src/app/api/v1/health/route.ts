import { authenticateRequest, type Principal } from "@/lib/authn";
import { defaultEmbeddingConfig, isEmbeddingConfigured } from "@/lib/embedding/provider";
import { env } from "@/lib/env";
import { json, route } from "@/lib/http";
import { queueDepth, workerHeartbeat } from "@/lib/jobs/queue";
import { prisma } from "@/lib/prisma";
import { qdrantHealth } from "@/lib/qdrant";
import pkg from "../../../../../package.json";

/**
 * GET /api/v1/health — liveness/readiness probe.
 *
 * Anonymous callers (load balancers, Docker healthchecks) get only
 * `{ status }` from cheap checks, so internal errors, versions and topology
 * never leak and nothing here costs an embedding API call or writes metrics.
 * Authenticated callers get the check payload, always with HTTP 200;
 * project-scoped keys get the same shapes minus diagnostic error strings
 * and the Qdrant version (see below). An invalid credential is treated as anonymous,
 * not an error: a healthcheck must never fail because of a stale key.
 */
export async function GET(request: Request) {
  return route(async (req) => {
    const started = Date.now();
    let principal: Principal | null = null;
    try {
      principal = await authenticateRequest(req);
    } catch {
      principal = null;
    }

    if (!principal) {
      const [postgres, qdrant, queue] = await Promise.all([
        checkPostgres(),
        timedQdrantHealth(),
        checkQueue(),
      ]);
      const healthy = postgres.healthy && qdrant.healthy && queue.healthy;
      return json({ status: healthy ? "healthy" : "degraded" }, healthy ? 200 : 503);
    }

    const [postgres, qdrant, queue, embedding, repositorySync, workers] = await Promise.all([
      checkPostgres(),
      timedQdrantHealth(),
      checkQueue(),
      probeEmbedding(),
      checkRepositorySync(),
      checkWorkers(),
    ]);
    const healthy = postgres.healthy && qdrant.healthy && queue.healthy;
    // A project-scoped key is a semi-trusted agent credential that may be
    // handed to third-party tooling: it receives booleans, counts and status
    // codes, but not diagnostic strings (internal hostnames, provider URLs
    // from driver/fetch errors) or the Qdrant version. Sessions and
    // unscoped (operator-level) keys keep the full detail.
    const scoped = principal.type === "api_key" && principal.projectId !== null;
    const checks = scoped
      ? {
          postgres: { healthy: postgres.healthy },
          qdrant: { healthy: qdrant.healthy },
          queue,
          embedding: {
            healthy: embedding.healthy,
            configured: embedding.configured,
            ...(embedding.httpStatus !== undefined ? { httpStatus: embedding.httpStatus } : {}),
          },
          repositorySync,
          workers,
        }
      : { postgres, qdrant, queue, embedding, repositorySync, workers };
    return json({
      status: healthy ? "healthy" : "degraded",
      checks,
      version: pkg.version,
      tookMs: Date.now() - started,
    });
  })(request);
}

/**
 * The Qdrant client's own timeout is 5 minutes; a health probe must fail
 * fast instead of hanging a load-balancer check (or a dashboard page) on a
 * blackholed Qdrant. The underlying request is not cancelled — it times out
 * on its own in the background while this probe reports unhealthy.
 */
async function timedQdrantHealth(): Promise<{ healthy: boolean; version?: string; error?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      qdrantHealth(),
      new Promise<{ healthy: boolean; error: string }>((resolve) => {
        timer = setTimeout(() => resolve({ healthy: false, error: "Qdrant health check timed out" }), 5_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function checkPostgres(): Promise<{ healthy: boolean; error?: string }> {
  try {
    await prisma().$queryRaw`SELECT 1`;
    return { healthy: true };
  } catch (err) {
    return { healthy: false, error: (err as Error).message };
  }
}

async function checkQueue(): Promise<{ healthy: boolean; depth: number }> {
  const depth = await queueDepth();
  return { healthy: depth >= 0, depth };
}

/**
 * Single-shot live probe of the system-default embedding endpoint.
 * `embedTexts` is deliberately not used: it retries with backoff and records
 * metrics, both wrong for a health check that may run every few seconds.
 */
async function probeEmbedding(): Promise<{
  healthy: boolean;
  configured: boolean;
  httpStatus?: number;
  error?: string;
}> {
  let config: ReturnType<typeof defaultEmbeddingConfig>;
  try {
    config = defaultEmbeddingConfig();
  } catch (err) {
    return { healthy: false, configured: false, error: (err as Error).message };
  }
  if (!isEmbeddingConfigured(config)) return { healthy: false, configured: false };
  try {
    const response = await fetch(`${config.apiUrl.replace(/\/+$/, "")}/embeddings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: config.model, input: ["probe"] }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      return {
        healthy: false,
        configured: true,
        httpStatus: response.status,
        error: `Embedding API returned HTTP ${response.status}`,
      };
    }
    return { healthy: true, configured: true, httpStatus: response.status };
  } catch (err) {
    return { healthy: false, configured: true, error: (err as Error).message };
  }
}

async function checkRepositorySync(): Promise<{ healthy: boolean; repositories: number; failures: number }> {
  try {
    const db = prisma();
    const [repositories, failures] = await Promise.all([
      db.repository.count(),
      db.repository.count({ where: { syncStatus: "error" } }),
    ]);
    return { healthy: failures === 0, repositories, failures };
  } catch {
    return { healthy: false, repositories: 0, failures: 0 };
  }
}

async function checkWorkers(): Promise<{
  alive: boolean;
  lastHeartbeatAt: string | null;
  activeJobs: number;
  recentCompleted: number;
  configuredConcurrency: number;
}> {
  const heartbeat = await workerHeartbeat();
  let activeJobs = 0;
  let recentCompleted = 0;
  try {
    [activeJobs, recentCompleted] = await Promise.all([
      prisma().job.count({ where: { status: { in: ["queued", "running"] } } }),
      prisma().job.count({
        where: { status: "completed", completedAt: { gte: new Date(Date.now() - 15 * 60_000) } },
      }),
    ]);
  } catch {
    // PostgreSQL failure is already reported by the postgres check.
  }
  let configuredConcurrency = 0;
  try {
    configuredConcurrency = env().WORKER_CONCURRENCY;
  } catch {
    configuredConcurrency = 0;
  }
  return {
    alive: heartbeat !== null,
    lastHeartbeatAt: heartbeat?.toISOString() ?? null,
    activeJobs,
    recentCompleted,
    configuredConcurrency,
  };
}
