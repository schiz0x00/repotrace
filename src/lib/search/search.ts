import type { ChunkType } from "@/generated/prisma/enums";
import { notFound, unavailable } from "@/lib/errors";
import { prisma } from "@/lib/prisma";
import { recordMetric } from "@/lib/metrics";
import { hybridSearch, type SearchResultItem } from "@/lib/search/hybrid";
import { lexicalSearch, symbolNameSearch, type LexicalHit } from "@/lib/search/lexical";
import { semanticSearch, SemanticUnavailableError } from "@/lib/search/semantic";

export const SEARCH_MODES = ["hybrid", "lexical", "semantic", "symbol"] as const;
export type SearchMode = (typeof SEARCH_MODES)[number];

/** Chunk types a search can be restricted to. */
export const SEARCHABLE_CHUNK_TYPES = ["code", "test", "documentation", "configuration"] as const;

export const MAX_SEARCH_LIMIT = 50;
export const MAX_QUERY_LENGTH = 2000;

export interface SearchOptions {
  mode?: SearchMode;
  limit?: number;
  chunkTypes?: ChunkType[];
  languages?: string[];
  lexicalWeight?: number;
}

export interface SearchResponse {
  mode: SearchMode;
  query: string;
  project: { id: string; slug: string; name: string };
  items: SearchResultItem[];
  sources: { vector: number; lexical: number; symbol: number };
  /** Present when part of the retrieval could not run. */
  warnings: string[];
  tookMs: number;
}

/** The single search entry point behind the REST API, MCP and the eval harness. */
export async function searchProject(
  projectId: string,
  query: string,
  opts: SearchOptions = {},
): Promise<SearchResponse> {
  const started = Date.now();
  const project = await prisma().project.findUnique({
    where: { id: projectId },
    select: { id: true, slug: true, name: true },
  });
  if (!project) throw notFound("project_not_found", "Project not found");

  const mode = opts.mode ?? "hybrid";
  const limit = Math.min(MAX_SEARCH_LIMIT, Math.max(1, opts.limit ?? 10));
  const filters = { chunkTypes: opts.chunkTypes, languages: opts.languages };

  let items: SearchResultItem[] = [];
  let warnings: string[] = [];
  const sources = { vector: 0, lexical: 0, symbol: 0 };
  if (mode === "lexical") {
    items = (await lexicalSearch(projectId, query, { limit, ...filters })).map((hit) => fromHit(hit, "lexical"));
    sources.lexical = items.length;
  } else if (mode === "symbol") {
    items = (await symbolNameSearch(projectId, query, { limit, ...filters })).map((hit) => fromHit(hit, "symbol"));
    sources.symbol = items.length;
  } else if (mode === "semantic") {
    try {
      const hits = await semanticSearch(projectId, query, { limit, ...filters });
      items = hits.map((h) => ({
        chunkId: h.payload.chunk_id,
        fileId: h.payload.file_id,
        path: h.payload.path,
        language: h.payload.language,
        symbol: h.payload.symbol,
        symbolKind: h.payload.symbol ? h.payload.kind : null,
        startLine: h.payload.start_line,
        endLine: h.payload.end_line,
        content: h.payload.content,
        chunkType: h.payload.chunk_type as ChunkType,
        score: h.score,
        hybridScore: h.score,
        provenance: ["vector"],
      }));
    } catch (err) {
      // Explicitly requested semantic search cannot degrade to something else.
      if (err instanceof SemanticUnavailableError) throw unavailable("semantic_unavailable", err.message);
      throw err;
    }
    sources.vector = items.length;
  } else {
    const result = await hybridSearch(projectId, query, { limit, ...filters, lexicalWeight: opts.lexicalWeight });
    items = result.items;
    warnings = result.warnings;
    Object.assign(sources, result.sources);
  }

  const tookMs = Date.now() - started;
  void recordMetric("search_latency_ms", tookMs, projectId);
  return { mode, query, project, items, sources, warnings, tookMs };
}

function fromHit(hit: LexicalHit, source: "lexical" | "symbol"): SearchResultItem {
  const { score, ...rest } = hit;
  return { ...rest, score, hybridScore: score, provenance: [source] };
}
