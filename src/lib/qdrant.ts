import { createHash } from "node:crypto";
import { QdrantClient, type Schemas } from "@qdrant/js-client-rest";
import { env } from "@/lib/env";
import { recordMetric } from "@/lib/metrics";

/**
 * Qdrant is vector retrieval infrastructure only. Every project gets its own
 * collection (`proj_<id>`), so cross-project retrieval is impossible even if a
 * payload filter were forgotten. Payloads carry rich metadata for hybrid
 * search and filtering.
 */

export const COLLECTION_PREFIX = "proj_";

export function collectionFor(projectId: string): string {
  return `${COLLECTION_PREFIX}${projectId}`;
}

export interface VectorPayload {
  project_id: string;
  file_id: string;
  chunk_id: string;
  path: string;
  symbol: string | null;
  kind: string | null;
  language: string;
  module: string | null;
  start_line: number;
  end_line: number;
  content_hash: string;
  embedding_model: string;
  embedding_version: number;
  chunk_type: string;
  content: string;
}

export interface VectorPoint {
  id: string;
  vector: number[];
  payload: VectorPayload;
}

/** Payload fields that back filters, with the index type each needs. */
const PAYLOAD_INDEXES: Array<[field: string, schema: "keyword" | "integer"]> = [
  ["file_id", "keyword"],
  ["chunk_type", "keyword"],
  ["language", "keyword"],
  ["embedding_version", "integer"],
];

const UPSERT_BATCH = 256;

let client: QdrantClient | null = null;

export function qdrant(): QdrantClient {
  if (client) return client;
  const cfg = env();
  client = new QdrantClient({
    url: cfg.QDRANT_URL,
    apiKey: cfg.QDRANT_API_KEY || undefined,
    // The JS client refuses to talk to a server with a different minor
    // version unless told otherwise; server upgrades should not break search.
    checkCompatibility: false,
    // The client default is 300s per request — far too long for a search or
    // health check to wait on a Qdrant that accepts connections but stalls.
    timeout: 60_000,
  });
  return client;
}

function isNotFound(err: unknown): boolean {
  const e = err as { status?: number; message?: string };
  return e?.status === 404 || /not found|doesn't exist|does not exist/i.test(e?.message ?? "");
}

function isConflict(err: unknown): boolean {
  const e = err as { status?: number; message?: string };
  return e?.status === 409 || /already exists/i.test(e?.message ?? "");
}

/** Deterministic point id for a chunk, so re-embedding replaces the same point. */
export function pointIdFor(chunkId: string): string {
  const hash = createHash("sha256").update(`chunk:${chunkId}`).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50; // version 5
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Vector size of the project's collection, or null when it does not exist. */
export async function collectionDimensions(projectId: string): Promise<number | null> {
  try {
    const info = await qdrant().getCollection(collectionFor(projectId));
    const vectors = info.config?.params?.vectors as { size?: number } | undefined;
    return typeof vectors?.size === "number" ? vectors.size : null;
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

/** Thrown when a collection's vector size no longer matches the embedding config. */
export class DimensionMismatchError extends Error {
  constructor(existing: number, wanted: number) {
    super(
      `The vector index was built with ${existing}-dimensional embeddings but the project is now configured for ${wanted}. Run a "reembed" job to rebuild it.`,
    );
    this.name = "DimensionMismatchError";
  }
}

/**
 * Ensures the project's collection exists with the configured vector size.
 * With `recreateOnMismatch` (re-embed / full re-index, which rewrite every
 * vector anyway) a collection of the wrong size is dropped and rebuilt;
 * otherwise a mismatch is an error.
 */
export async function ensureCollection(
  projectId: string,
  dimensions: number,
  opts: { recreateOnMismatch?: boolean } = {},
): Promise<void> {
  const name = collectionFor(projectId);
  const existing = await collectionDimensions(projectId);
  if (existing !== null && existing !== dimensions) {
    if (!opts.recreateOnMismatch) throw new DimensionMismatchError(existing, dimensions);
    try {
      await qdrant().deleteCollection(name);
    } catch (err) {
      if (!isNotFound(err)) throw err; // a concurrent worker already dropped it
    }
  }
  if (existing === null || existing !== dimensions) {
    try {
      await qdrant().createCollection(name, { vectors: { size: dimensions, distance: "Cosine" } });
    } catch (err) {
      if (!isConflict(err)) throw err; // a concurrent worker created it first
    }
  }
  // Idempotent, so collections created by older versions gain new indexes.
  for (const [field, schema] of PAYLOAD_INDEXES) {
    await qdrant().createPayloadIndex(name, { field_name: field, field_schema: schema, wait: true });
  }
}

export async function upsertVectors(projectId: string, points: VectorPoint[]): Promise<void> {
  if (points.length === 0) return;
  const started = Date.now();
  for (let i = 0; i < points.length; i += UPSERT_BATCH) {
    await qdrant().upsert(collectionFor(projectId), {
      wait: true,
      points: points.slice(i, i + UPSERT_BATCH).map((p) => ({
        id: p.id,
        vector: p.vector,
        payload: p.payload as unknown as Record<string, unknown>,
      })),
    });
  }
  await recordMetric("qdrant_latency_ms", Date.now() - started, projectId);
}

/** Deletes every vector for a file. A missing collection is not an error. */
export async function deleteVectorsForFile(projectId: string, fileId: string): Promise<void> {
  try {
    await qdrant().delete(collectionFor(projectId), {
      filter: { must: [{ key: "file_id", match: { value: fileId } }] },
      wait: true,
    });
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

/** Deletes a file's vectors except the given point ids (the fresh ones). */
export async function deleteStaleVectorsForFile(
  projectId: string,
  fileId: string,
  keepPointIds: string[],
): Promise<void> {
  const filter: Schemas["Filter"] = {
    must: [{ key: "file_id", match: { value: fileId } }],
    ...(keepPointIds.length ? { must_not: [{ has_id: keepPointIds }] } : {}),
  };
  try {
    await qdrant().delete(collectionFor(projectId), { filter, wait: true });
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

/** Deletes vectors whose embedding version is not `currentVersion`. */
export async function deleteOtherVersions(projectId: string, currentVersion: number): Promise<void> {
  try {
    await qdrant().delete(collectionFor(projectId), {
      filter: { must_not: [{ key: "embedding_version", match: { value: currentVersion } }] },
      wait: true,
    });
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

/** Deletes every vector belonging to a project (used on project delete). */
export async function deleteProjectVectors(projectId: string): Promise<void> {
  try {
    await qdrant().deleteCollection(collectionFor(projectId));
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

export interface VectorHit {
  score: number;
  payload: VectorPayload;
}

/** Nearest-neighbour search. A project that was never indexed has no hits. */
export async function searchVectors(
  projectId: string,
  vector: number[],
  limit: number,
  filters?: {
    embeddingVersion?: number;
    chunkTypes?: string[];
    languages?: string[];
  },
): Promise<VectorHit[]> {
  const started = Date.now();
  const must: NonNullable<Schemas["Filter"]["must"]> = [];
  if (filters?.embeddingVersion !== undefined) {
    must.push({ key: "embedding_version", match: { value: filters.embeddingVersion } });
  }
  if (filters?.chunkTypes?.length) {
    must.push({ key: "chunk_type", match: { any: filters.chunkTypes } });
  }
  if (filters?.languages?.length) {
    must.push({ key: "language", match: { any: filters.languages } });
  }
  let points: Schemas["ScoredPoint"][];
  try {
    const result = await qdrant().query(collectionFor(projectId), {
      query: vector,
      limit,
      with_payload: true,
      filter: must.length ? { must } : undefined,
    });
    points = result.points;
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
  await recordMetric("qdrant_latency_ms", Date.now() - started, projectId);
  return points.map((h) => ({
    score: h.score,
    payload: (h.payload ?? {}) as unknown as VectorPayload,
  }));
}

/** Exact vector count; 0 for a project that was never indexed. */
export async function countVectors(projectId: string, embeddingVersion?: number): Promise<number> {
  const filter: Schemas["Filter"] | undefined =
    embeddingVersion !== undefined
      ? { must: [{ key: "embedding_version", match: { value: embeddingVersion } }] }
      : undefined;
  try {
    const result = await qdrant().count(collectionFor(projectId), { filter, exact: true });
    return result.count;
  } catch (err) {
    if (isNotFound(err)) return 0;
    throw err;
  }
}

export async function qdrantHealth(): Promise<{ healthy: boolean; version?: string; error?: string }> {
  try {
    const info = await qdrant().versionInfo();
    return { healthy: true, version: info.version };
  } catch (err) {
    return { healthy: false, error: (err as Error).message };
  }
}
