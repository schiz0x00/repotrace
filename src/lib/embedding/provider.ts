import { env } from "@/lib/env";
import { decryptRepoCredentials } from "@/lib/git/workspace";
import { recordMetric } from "@/lib/metrics";
import { prisma } from "@/lib/prisma";

/**
 * Embedding generation via configurable external, OpenAI-compatible APIs.
 * Providers are treated as configurable external processors — configuration
 * is explicit per project, and request payloads are never logged.
 */

export interface EmbeddingConfig {
  provider: string;
  apiUrl: string;
  apiKey: string;
  model: string;
  dimensions: number;
  batchSize: number;
  version: number;
}

/** System-wide embedding configuration from the environment. */
export function defaultEmbeddingConfig(): EmbeddingConfig {
  const cfg = env();
  return {
    provider: cfg.EMBEDDING_PROVIDER,
    apiUrl: cfg.EMBEDDING_API_URL,
    apiKey: cfg.EMBEDDING_API_KEY,
    model: cfg.EMBEDDING_MODEL,
    dimensions: cfg.EMBEDDING_DIMENSIONS,
    batchSize: cfg.EMBEDDING_BATCH_SIZE,
    version: cfg.EMBEDDING_VERSION,
  };
}

/**
 * Resolves the effective embedding configuration for a project.
 * Project-level settings override the system defaults field by field.
 */
export async function resolveEmbeddingConfig(projectId: string): Promise<EmbeddingConfig> {
  const project = await prisma().project.findUnique({
    where: { id: projectId },
    select: {
      embeddingProvider: true,
      embeddingApiUrl: true,
      embeddingApiKeyEnc: true,
      embeddingModel: true,
      embeddingDimensions: true,
      embeddingBatchSize: true,
      embeddingVersion: true,
    },
  });
  const defaults = defaultEmbeddingConfig();
  if (!project) return defaults;
  // A project that points at its own endpoint must never receive the
  // system-wide API key: that would leak it to a third-party URL.
  const ownEndpoint = !!project.embeddingApiUrl && project.embeddingApiUrl !== defaults.apiUrl;
  const projectKey = decryptRepoCredentials(project.embeddingApiKeyEnc)?.token;
  return {
    provider: project.embeddingProvider || defaults.provider,
    apiUrl: project.embeddingApiUrl || defaults.apiUrl,
    apiKey: projectKey ?? (ownEndpoint ? "" : defaults.apiKey),
    model: project.embeddingModel || defaults.model,
    dimensions: project.embeddingDimensions || defaults.dimensions,
    batchSize: project.embeddingBatchSize || defaults.batchSize,
    version: project.embeddingVersion || defaults.version,
  };
}

export function isEmbeddingConfigured(config: Pick<EmbeddingConfig, "apiUrl" | "model">): boolean {
  return !!config.apiUrl && !!config.model;
}

/** Thrown when no embedding endpoint/model is configured. */
export class EmbeddingNotConfiguredError extends Error {
  constructor() {
    super(
      "Embedding provider is not configured: set EMBEDDING_API_URL/EMBEDDING_MODEL in the environment or per project",
    );
    this.name = "EmbeddingNotConfiguredError";
  }
}

/** A failure worth retrying: rate limit, server error, network error, timeout. */
export class EmbeddingTransientError extends Error {}

interface EmbeddingResponse {
  data: { embedding: number[]; index?: number }[];
}

/** Backoff sleep that rejects promptly when `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Embeds texts in batches. One network request per batch, never per chunk.
 * Retries transient failures with exponential backoff. Stops between batches
 * when `signal` aborts.
 */
export async function embedTexts(
  config: EmbeddingConfig,
  texts: string[],
  opts: { signal?: AbortSignal; projectId?: string } = {},
): Promise<number[][]> {
  if (texts.length === 0) return [];
  // Defence in depth: env and project schemas already bound batchSize to
  // 1..512, but a config assembled any other way (legacy row, direct caller)
  // must not send the loop below into a non-advancing spin.
  if (!Number.isInteger(config.batchSize) || config.batchSize < 1) {
    throw new Error(`Invalid embedding batchSize: ${config.batchSize} (must be a positive integer)`);
  }
  if (!isEmbeddingConfigured(config)) throw new EmbeddingNotConfiguredError();
  const maxRetries = env().EMBEDDING_MAX_RETRIES;
  const results: number[][] = [];
  for (let i = 0; i < texts.length; i += config.batchSize) {
    opts.signal?.throwIfAborted();
    const batch = texts.slice(i, i + config.batchSize);
    results.push(
      ...(await embedBatchWithRetry(config, batch, maxRetries, opts.projectId, opts.signal)),
    );
  }
  return results;
}

async function embedBatchWithRetry(
  config: EmbeddingConfig,
  batch: string[],
  maxRetries: number,
  projectId?: string,
  signal?: AbortSignal,
): Promise<number[][]> {
  for (let attempt = 0; ; attempt++) {
    const started = Date.now();
    try {
      const vectors = await embedBatch(config, batch, signal);
      await recordMetric("embedding_latency_ms", Date.now() - started, projectId);
      return vectors;
    } catch (err) {
      // A caller abort is not a provider failure: never retry, never record
      // it as an embedding failure.
      if (signal?.aborted) throw signal.reason ?? err;
      if (err instanceof EmbeddingTransientError && attempt < maxRetries) {
        await sleep(Math.min(30_000, 1000 * 2 ** attempt), signal);
        continue;
      }
      await recordMetric("embedding_failures", 1, projectId);
      throw err;
    }
  }
}

async function embedBatch(
  config: EmbeddingConfig,
  batch: string[],
  signal?: AbortSignal,
): Promise<number[][]> {
  let response: Response;
  const timeout = AbortSignal.timeout(env().EMBEDDING_TIMEOUT_MS);
  try {
    response = await fetch(`${config.apiUrl.replace(/\/+$/, "")}/embeddings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: config.model, input: batch }),
      // Whichever fires first ends the request: the per-call provider
      // timeout, or the caller's cancellation (job cancelled / worker
      // shutting down).
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
  } catch (err) {
    if (signal?.aborted) throw signal.reason ?? err;
    // Connection refused/reset, DNS failure, or timeout. Never log the body.
    const reason = (err as Error).name === "TimeoutError" ? "timed out" : "could not be reached";
    throw new EmbeddingTransientError(`Embedding API ${reason}`);
  }
  if (response.status === 429 || response.status >= 500) {
    throw new EmbeddingTransientError(`Embedding API returned HTTP ${response.status}`);
  }
  if (!response.ok) {
    throw new Error(`Embedding API returned HTTP ${response.status}`);
  }
  let payload: EmbeddingResponse;
  try {
    payload = (await response.json()) as EmbeddingResponse;
  } catch {
    throw new Error("Embedding API returned a non-JSON response");
  }
  if (!Array.isArray(payload?.data) || payload.data.length !== batch.length) {
    throw new Error(
      `Embedding API returned ${Array.isArray(payload?.data) ? payload.data.length : 0} vectors for a batch of ${batch.length}`,
    );
  }
  if (payload.data.some((d) => !d || typeof d !== "object" || !Array.isArray(d.embedding))) {
    throw new Error(
      `Embedding API returned invalid result entries for a batch of ${batch.length}`,
    );
  }
  // The API contract orders results by `index`; do not rely on array order.
  // When indices are present they must be a permutation of the batch: a
  // duplicate or out-of-range index would silently misalign vectors with
  // the texts they were embedded from.
  let ordered = payload.data;
  if (payload.data.every((d) => typeof d.index === "number")) {
    const seen = new Set<number>();
    for (const d of payload.data) {
      const index = d.index!;
      if (!Number.isInteger(index) || index < 0 || index >= batch.length || seen.has(index)) {
        throw new Error(
          `Embedding API returned invalid result indices for a batch of ${batch.length}`,
        );
      }
      seen.add(index);
    }
    ordered = [...payload.data].sort((a, b) => a.index! - b.index!);
  }
  const vectors = ordered.map((d) => d.embedding);
  for (const v of vectors) {
    if (!Array.isArray(v) || v.length !== config.dimensions) {
      throw new Error(
        `Embedding dimension mismatch: expected ${config.dimensions}, got ${Array.isArray(v) ? v.length : "none"}`,
      );
    }
    if (v.some((n) => typeof n !== "number" || !Number.isFinite(n))) {
      throw new Error("Embedding API returned vectors with non-numeric or non-finite values");
    }
  }
  return vectors;
}
