import type { ChunkType } from "@/generated/prisma/enums";
import { lexicalSearch, symbolNameSearch, type LexicalHit } from "@/lib/search/lexical";
import { semanticSearch, SemanticUnavailableError } from "@/lib/search/semantic";
import type { VectorHit } from "@/lib/qdrant";

/**
 * Hybrid retrieval: lexical + semantic + symbol results are merged and
 * reranked with a deterministic scorer. The reranking stage is a seam:
 * swap the scoring in {@link mergeAndRerank} for a provider reranker without
 * touching retrieval.
 */

export type Provenance = "vector" | "lexical" | "symbol";

export interface SearchResultItem {
  chunkId: string | null;
  fileId: string;
  path: string;
  language: string;
  symbol: string | null;
  symbolKind: string | null;
  startLine: number;
  endLine: number;
  content: string;
  chunkType: ChunkType;
  /** Highest normalized score from any single source (0..1). */
  score: number;
  /** Combined reranked score used for ordering. */
  hybridScore: number;
  /** Which retrievers found this result. */
  provenance: Provenance[];
}

export interface HybridOptions {
  limit: number;
  chunkTypes?: ChunkType[];
  languages?: string[];
  lexicalLimit?: number;
  vectorLimit?: number;
  /** Linear interpolation between lexical and vector scores (0..1). */
  lexicalWeight?: number;
}

export interface HybridResult {
  items: SearchResultItem[];
  /** Number of merged results each retriever contributed to. */
  sources: { vector: number; lexical: number; symbol: number };
  /** Retrievers that could not run (e.g. embedding API down). */
  warnings: string[];
}

/** Reciprocal-rank-fusion constant and per-source weights. */
const RRF_K = 60;
const RRF_WEIGHTS: Record<Provenance, number> = { vector: 1, lexical: 1.1, symbol: 1.3 };
/** Scales the RRF sum (≤ ~0.057 for three first places) into score range. */
const RRF_SCALE = 6;
const EXACT_SYMBOL_BONUS = 0.5;

/**
 * Runs the three retrievers and merges them. Lexical and symbol search only
 * need PostgreSQL; if the semantic leg fails (embedding provider down or not
 * configured) the search degrades to those two and reports a warning.
 */
export async function hybridSearch(
  projectId: string,
  query: string,
  opts: HybridOptions,
): Promise<HybridResult> {
  const limit = Math.max(1, opts.limit);
  const vectorLimit = opts.vectorLimit ?? limit * 4;
  const lexicalLimit = opts.lexicalLimit ?? limit * 4;
  const filters = { chunkTypes: opts.chunkTypes, languages: opts.languages };

  const warnings: string[] = [];
  const [vectorHits, lexicalHits, symbolHits] = await Promise.all([
    semanticSearch(projectId, query, { limit: vectorLimit, ...filters }).catch((err) => {
      if (!(err instanceof SemanticUnavailableError)) {
        console.error(`[search] semantic retrieval failed: ${(err as Error).message}`);
      }
      warnings.push(`Semantic search unavailable: ${err instanceof SemanticUnavailableError ? err.message : "vector store error"}`);
      return [] as VectorHit[];
    }),
    lexicalSearch(projectId, query, { limit: lexicalLimit, ...filters }),
    symbolNameSearch(projectId, query, { limit: lexicalLimit, ...filters }),
  ]);

  const merged = mergeAndRerank(
    { vectorHits, lexicalHits, symbolHits },
    { limit, lexicalWeight: opts.lexicalWeight, query },
  );
  return { ...merged, warnings };
}

interface Merged extends SearchResultItem {
  vectorScore: number;
  lexicalScore: number;
  rrf: number;
  exactSymbol: boolean;
}

export function mergeAndRerank(
  sources: {
    vectorHits: VectorHit[];
    lexicalHits: LexicalHit[];
    symbolHits?: LexicalHit[];
  },
  opts: { limit: number; lexicalWeight?: number; query?: string },
): Omit<HybridResult, "warnings"> {
  const lexicalWeight = Math.min(1, Math.max(0, opts.lexicalWeight ?? 0.45));
  const query = opts.query?.trim().toLowerCase();

  // One entry per chunk: the same chunk found by several retrievers
  // accumulates evidence instead of appearing twice. The chunk id is the
  // merge identity when known — chunks sliced from one over-long line share
  // (path, startLine) but are distinct chunks, and a symbol hit carries its
  // first chunk's id while reporting the symbol's own line span. A symbol
  // with no chunk of its own (chunkId null, e.g. its chunk was deduped away)
  // falls back to the first entry covering its line.
  const byKey = new Map<string, Merged>();
  const byPosition = new Map<string, Merged>();
  const entry = (base: Omit<SearchResultItem, "score" | "hybridScore" | "provenance">): Merged => {
    const positionKey = `${base.path}:${base.startLine}`;
    const key = base.chunkId ? `chunk:${base.chunkId}` : positionKey;
    let item = byKey.get(key);
    if (!item && !base.chunkId) {
      item = byPosition.get(positionKey);
      if (!item) {
        // No entry starts at this line: fall back to the first entry whose
        // span covers it (insertion order is source-rank order), e.g. a class
        // chunk spanning a chunkless symbol's lines.
        for (const candidate of byKey.values()) {
          if (
            candidate.path === base.path &&
            candidate.startLine <= base.startLine &&
            base.startLine <= candidate.endLine
          ) {
            item = candidate;
            break;
          }
        }
      }
    } else if (!item && base.chunkId) {
      // An earlier chunkless hit at this position adopts the id this hit
      // carries instead of duplicating the chunk. Entries that already
      // carry an id — including slices of one over-long line sharing this
      // position — are distinct chunks and never merge.
      const positioned = byPosition.get(positionKey);
      if (positioned && !positioned.chunkId) {
        item = positioned;
        item.chunkId = base.chunkId;
        // Re-key the entry under its chunk id; leaving the position key
        // behind would list the same item twice.
        byKey.delete(positionKey);
        byKey.set(key, item);
      }
    }
    if (!item) {
      item = {
        ...base,
        score: 0,
        hybridScore: 0,
        provenance: [],
        vectorScore: 0,
        lexicalScore: 0,
        rrf: 0,
        exactSymbol: false,
      };
      byKey.set(key, item);
      if (!byPosition.has(positionKey)) byPosition.set(positionKey, item);
    } else {
      // Later sources fill in what earlier ones lacked.
      item.chunkId ??= base.chunkId;
      item.fileId ||= base.fileId;
      item.language ||= base.language;
      item.symbol ??= base.symbol;
      item.symbolKind ??= base.symbolKind;
      item.content ||= base.content;
    }
    return item;
  };
  const credit = (item: Merged, source: Provenance, rank: number) => {
    if (item.provenance.includes(source)) return;
    item.provenance.push(source);
    item.rrf += RRF_WEIGHTS[source] / (RRF_K + rank);
  };

  // Scores are normalized per source so cosine similarity and ts_rank are
  // comparable. Cosine can be ≤ 0; clamp so it never counts against a hit.
  const vectorMax = Math.max(0, ...sources.vectorHits.map((h) => h.score));
  sources.vectorHits.forEach((hit, rank) => {
    const p = hit.payload;
    const item = entry({
      chunkId: p.chunk_id,
      fileId: p.file_id,
      path: p.path,
      language: p.language,
      symbol: p.symbol,
      symbolKind: p.symbol ? p.kind : null,
      startLine: p.start_line,
      endLine: p.end_line,
      content: p.content,
      chunkType: p.chunk_type as ChunkType,
    });
    item.vectorScore = Math.max(item.vectorScore, vectorMax > 0 ? Math.max(0, hit.score) / vectorMax : 0);
    credit(item, "vector", rank);
  });

  const lexicalMax = Math.max(0, ...sources.lexicalHits.map((h) => h.score));
  sources.lexicalHits.forEach((hit, rank) => {
    const item = entry(hit);
    item.lexicalScore = Math.max(item.lexicalScore, lexicalMax > 0 ? hit.score / lexicalMax : 0);
    credit(item, "lexical", rank);
  });

  (sources.symbolHits ?? []).forEach((hit, rank) => {
    const item = entry(hit);
    credit(item, "symbol", rank);
    if (query && hit.symbol) {
      const qualified = hit.symbol.toLowerCase();
      item.exactSymbol ||= qualified === query || qualified.split(".").pop() === query;
    }
  });

  const items = [...byKey.values()];
  for (const item of items) {
    item.score = Math.max(item.vectorScore, item.lexicalScore, item.provenance.includes("symbol") ? 1 : 0);
    item.hybridScore =
      (1 - lexicalWeight) * item.vectorScore +
      lexicalWeight * item.lexicalScore +
      RRF_SCALE * item.rrf +
      (item.exactSymbol ? EXACT_SYMBOL_BONUS : 0);
  }
  // Deterministic: ties break on path then line.
  items.sort(
    (a, b) => b.hybridScore - a.hybridScore || a.path.localeCompare(b.path) || a.startLine - b.startLine,
  );

  const count = (p: Provenance) => items.filter((i) => i.provenance.includes(p)).length;
  return {
    items: items.slice(0, opts.limit).map(toPublicItem),
    sources: { vector: count("vector"), lexical: count("lexical"), symbol: count("symbol") },
  };
}

function toPublicItem(item: Merged): SearchResultItem {
  return {
    chunkId: item.chunkId,
    fileId: item.fileId,
    path: item.path,
    language: item.language,
    symbol: item.symbol,
    symbolKind: item.symbolKind,
    startLine: item.startLine,
    endLine: item.endLine,
    content: item.content,
    chunkType: item.chunkType,
    score: item.score,
    hybridScore: item.hybridScore,
    provenance: item.provenance,
  };
}
