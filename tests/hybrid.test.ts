import { describe, expect, it } from "vitest";
import { mergeAndRerank, type SearchResultItem } from "@/lib/search/hybrid";
import type { VectorHit } from "@/lib/qdrant";
import type { LexicalHit } from "@/lib/search/lexical";

function payload(
  path: string,
  startLine: number,
  symbol: string | null = null,
  opts: { chunkId?: string; content?: string; endLine?: number } = {},
): VectorHit["payload"] {
  return {
    project_id: "p1",
    file_id: "f1",
    chunk_id: opts.chunkId ?? `${path}:${startLine}`,
    path,
    symbol,
    kind: symbol ? "function" : null,
    language: "typescript",
    module: null,
    start_line: startLine,
    end_line: opts.endLine ?? startLine + 4,
    content_hash: "hash",
    embedding_model: "mock",
    embedding_version: 1,
    chunk_type: "code",
    content: opts.content ?? "chunk",
  };
}

function lexicalHit(
  path: string,
  startLine: number,
  score: number,
  symbol: string | null = null,
  opts: { chunkId?: string | null; content?: string; endLine?: number } = {},
): LexicalHit {
  return {
    chunkId: opts.chunkId !== undefined ? opts.chunkId : `${path}:${startLine}`,
    fileId: "f1",
    path,
    language: "typescript",
    symbol,
    symbolKind: symbol ? "function" : null,
    startLine,
    endLine: opts.endLine ?? startLine + 4,
    content: opts.content ?? "chunk",
    chunkType: "code",
    score,
  };
}

function names(items: SearchResultItem[]) {
  return items.map((i) => `${i.path}:${i.startLine}`);
}

describe("mergeAndRerank", () => {
  it("normalizes a single lexical hit to a score of 1", () => {
    const result = mergeAndRerank(
      { vectorHits: [], lexicalHits: [lexicalHit("a.ts", 1, 2)], symbolHits: [] },
      { limit: 5 },
    );
    expect(result.items).toHaveLength(1);
    expect(result.items[0].score).toBe(1);
    expect(result.items[0].provenance).toEqual(["lexical"]);
    expect(result.sources).toEqual({ vector: 0, lexical: 1, symbol: 0 });
  });

  it("dedupes vector and lexical hits for the same chunk and boosts provenance", () => {
    const result = mergeAndRerank(
      {
        vectorHits: [{ score: 0.8, payload: payload("a.ts", 1) }],
        lexicalHits: [lexicalHit("a.ts", 1, 0.5)],
        symbolHits: [],
      },
      { limit: 5 },
    );
    expect(result.items).toHaveLength(1);
    const item = result.items[0];
    expect(item.provenance).toEqual(["vector", "lexical"]);
    expect(item.score).toBe(1);
    expect(result.sources.vector).toBe(1);
    expect(result.sources.lexical).toBe(1);
    expect(item.hybridScore).toBeGreaterThan(item.score);
  });

  it("ranks an item found by both retrievers above single-source items of equal scores", () => {
    const result = mergeAndRerank(
      {
        vectorHits: [
          { score: 0.9, payload: payload("shared.ts", 10) },
          { score: 0.9, payload: payload("vector-only.ts", 1) },
        ],
        lexicalHits: [lexicalHit("shared.ts", 10, 1), lexicalHit("lexical-only.ts", 1, 1)],
        symbolHits: [],
      },
      { limit: 5 },
    );
    expect(names(result.items)[0]).toBe("shared.ts:10");
    const vectorOnly = result.items.find((i) => i.path === "vector-only.ts")!;
    expect(vectorOnly.score).toBe(1);
    expect(result.items[0].hybridScore).toBeGreaterThan(vectorOnly.hybridScore);
  });

  it("orders a shared hit above a higher-scoring vector-only hit", () => {
    const result = mergeAndRerank(
      {
        vectorHits: [
          { score: 0.9, payload: payload("vector-only.ts", 1) },
          { score: 0.6, payload: payload("shared.ts", 10) },
        ],
        lexicalHits: [lexicalHit("shared.ts", 10, 0.5)],
        symbolHits: [],
      },
      { limit: 5, lexicalWeight: 0.45 },
    );
    expect(names(result.items)).toEqual(["shared.ts:10", "vector-only.ts:1"]);
  });

  it("does not conflate per-source scores (vector 0.1 + lexical 1.0 is not 1.0 from both)", () => {
    const result = mergeAndRerank(
      {
        vectorHits: [
          { score: 1, payload: payload("vector-top.ts", 1) },
          { score: 0.1, payload: payload("mixed.ts", 1) },
        ],
        lexicalHits: [lexicalHit("mixed.ts", 1, 1)],
        symbolHits: [],
      },
      { limit: 5 },
    );
    const mixed = result.items.find((i) => i.path === "mixed.ts")!;
    expect(mixed.provenance).toEqual(["vector", "lexical"]);
    // Weighted sum, not 1.0*0.55 + 1.0*0.45 + RRF: the weak vector leg counts weakly.
    expect(mixed.hybridScore).toBeLessThan(0.85);
    expect(mixed.hybridScore).toBeGreaterThan(0.5);
    // The public (max) score is still driven by the strong lexical leg.
    expect(mixed.score).toBe(1);
  });

  it("normalizes each source by its own maximum", () => {
    const result = mergeAndRerank(
      {
        vectorHits: [{ score: 0.2, payload: payload("weak-vector.ts", 1) }],
        lexicalHits: [lexicalHit("weak-lexical.ts", 1, 5)],
        symbolHits: [],
      },
      { limit: 5 },
    );
    // Each is the best in its own source, so each normalizes to 1 in that source.
    expect(result.items.find((i) => i.path === "weak-vector.ts")!.score).toBe(1);
    expect(result.items.find((i) => i.path === "weak-lexical.ts")!.score).toBe(1);
  });

  it("clamps negative cosine scores so they never produce negative or NaN scores", () => {
    const result = mergeAndRerank(
      {
        vectorHits: [
          { score: 1, payload: payload("positive.ts", 1) },
          { score: -0.5, payload: payload("negative.ts", 1) },
        ],
        lexicalHits: [],
        symbolHits: [],
      },
      { limit: 5 },
    );
    const negative = result.items.find((i) => i.path === "negative.ts")!;
    expect(Number.isFinite(negative.hybridScore)).toBe(true);
    expect(negative.hybridScore).toBeGreaterThan(0); // RRF only; cosine clamped to 0
    expect(negative.score).toBe(0);
    for (const item of result.items) {
      expect(Number.isFinite(item.hybridScore)).toBe(true);
      expect(Number.isFinite(item.score)).toBe(true);
    }
  });

  it("handles an all-negative vector result set without NaN", () => {
    const result = mergeAndRerank(
      {
        vectorHits: [
          { score: -0.5, payload: payload("a.ts", 1) },
          { score: -0.1, payload: payload("b.ts", 1) },
        ],
        lexicalHits: [],
        symbolHits: [],
      },
      { limit: 5 },
    );
    expect(result.items).toHaveLength(2);
    for (const item of result.items) {
      expect(Number.isFinite(item.hybridScore)).toBe(true);
      expect(item.hybridScore).toBeGreaterThanOrEqual(0);
      expect(item.score).toBe(0);
    }
  });

  it("ranks an exact symbol-name match first", () => {
    const result = mergeAndRerank(
      {
        vectorHits: [],
        lexicalHits: [lexicalHit("other.ts", 1, 1)],
        symbolHits: [lexicalHit("target.ts", 1, 1, "OrderService.cancelOrder")],
      },
      { limit: 5, query: "cancelOrder" },
    );
    expect(result.items[0].path).toBe("target.ts");
    expect(result.items[0].provenance).toContain("symbol");
    expect(result.items[0].symbol).toBe("OrderService.cancelOrder");
  });

  it("matches a fully-qualified exact symbol name too", () => {
    const result = mergeAndRerank(
      {
        vectorHits: [],
        lexicalHits: [lexicalHit("other.ts", 1, 1)],
        symbolHits: [lexicalHit("target.ts", 1, 1, "OrderService.cancelOrder")],
      },
      { limit: 5, query: "OrderService.cancelOrder" },
    );
    expect(result.items[0].path).toBe("target.ts");
  });

  it("breaks hybrid-score ties deterministically by path, repeatably", () => {
    // lexicalWeight 0.495 makes a lexical-only rank-0 hit and a vector-only
    // rank-0 hit tie: w + 6*1.1/60 === (1-w) + 6/60.
    const build = () =>
      mergeAndRerank(
        {
          vectorHits: [{ score: 1, payload: payload("a.ts", 1) }],
          lexicalHits: [lexicalHit("b.ts", 1, 1)],
          symbolHits: [],
        },
        { limit: 5, lexicalWeight: 0.495 },
      );
    const first = build();
    const second = build();
    expect(first.items.map((i) => i.hybridScore)).toEqual(second.items.map((i) => i.hybridScore));
    expect(names(first.items)).toEqual(names(second.items));
    // Tie falls back to ascending path order.
    expect(names(first.items)).toEqual(["a.ts:1", "b.ts:1"]);
  });

  it("keeps chunks sliced from one over-long line as separate results", () => {
    // The parser slices a >MAX_CHUNK_CHARS line into several chunks that all
    // share (path, startLine); keying the merge on that pair collapsed them
    // into one item and lost all but the first slice's content/score.
    const result = mergeAndRerank(
      {
        vectorHits: [
          { score: 0.9, payload: payload("minified.blob", 1, null, { chunkId: "slice-1", content: "alphaunique slice" }) },
          { score: 0.8, payload: payload("minified.blob", 1, null, { chunkId: "slice-2", content: "betaunique slice" }) },
        ],
        lexicalHits: [
          lexicalHit("minified.blob", 1, 1, null, { chunkId: "slice-1", content: "alphaunique slice" }),
          lexicalHit("minified.blob", 1, 0.5, null, { chunkId: "slice-2", content: "betaunique slice" }),
        ],
        symbolHits: [],
      },
      { limit: 5 },
    );
    expect(result.items).toHaveLength(2);
    expect(result.items.map((i) => i.chunkId)).toEqual(expect.arrayContaining(["slice-1", "slice-2"]));
    expect(result.items.map((i) => i.content).join("\n")).toContain("alphaunique");
    expect(result.items.map((i) => i.content).join("\n")).toContain("betaunique");
    expect(result.sources).toEqual({ vector: 2, lexical: 2, symbol: 0 });
  });

  it("merges a symbol hit into the chunk it carries even when the symbol's line span differs", () => {
    // symbolNameSearch reports the symbol's start/end lines but carries its
    // first chunk's id and content, so the chunk id is the merge identity.
    const result = mergeAndRerank(
      {
        vectorHits: [
          { score: 0.9, payload: payload("a.ts", 10, null, { chunkId: "chunk-1", content: "chunk body", endLine: 20 }) },
        ],
        lexicalHits: [],
        symbolHits: [lexicalHit("a.ts", 5, 1, "Foo.bar", { chunkId: "chunk-1", content: "chunk body", endLine: 25 })],
      },
      { limit: 5, query: "bar" },
    );
    expect(result.items).toHaveLength(1);
    expect(result.items[0].provenance).toEqual(["vector", "symbol"]);
    expect(result.items[0].symbol).toBe("Foo.bar");
    expect(result.items[0].startLine).toBe(10);
  });

  it("merges a chunkless symbol hit into the covering chunk at its line", () => {
    // A symbol whose chunk was deduped away has chunkId null and empty
    // content; it should ride on the chunk covering its line rather than
    // becoming a separate empty result.
    const result = mergeAndRerank(
      {
        vectorHits: [
          { score: 0.9, payload: payload("a.ts", 10, null, { chunkId: "chunk-1", content: "chunk body" }) },
        ],
        lexicalHits: [],
        symbolHits: [lexicalHit("a.ts", 10, 1, "Foo", { chunkId: null, content: "" })],
      },
      { limit: 5, query: "Foo" },
    );
    expect(result.items).toHaveLength(1);
    expect(result.items[0].content).toBe("chunk body");
    expect(result.items[0].provenance).toEqual(["vector", "symbol"]);
  });

  it("merges a chunkless symbol hit into a covering chunk that starts earlier", () => {
    // The covering chunk starts before the symbol (e.g. a class chunk spanning
    // the symbol's lines), so exact start-line equality cannot find it; the
    // symbol must still ride on that chunk instead of becoming a separate
    // empty result.
    const result = mergeAndRerank(
      {
        vectorHits: [
          { score: 0.9, payload: payload("a.ts", 10, null, { chunkId: "chunk-1", content: "chunk body", endLine: 30 }) },
        ],
        lexicalHits: [],
        symbolHits: [lexicalHit("a.ts", 12, 1, "Foo.bar", { chunkId: null, content: "", endLine: 20 })],
      },
      { limit: 5, query: "bar" },
    );
    expect(result.items).toHaveLength(1);
    expect(result.items[0].content).toBe("chunk body");
    expect(result.items[0].symbol).toBe("Foo.bar");
    expect(result.items[0].provenance).toEqual(["vector", "symbol"]);
  });

  it("adopts a chunk id carried by a later hit into an earlier chunkless entry", () => {
    const result = mergeAndRerank(
      {
        vectorHits: [],
        lexicalHits: [lexicalHit("a.ts", 1, 1, null, { chunkId: null })],
        symbolHits: [lexicalHit("a.ts", 1, 1, "Foo", { chunkId: "chunk-1" })],
      },
      { limit: 5, query: "Foo" },
    );
    expect(result.items).toHaveLength(1);
    expect(result.items[0].chunkId).toBe("chunk-1");
    expect(result.items[0].provenance).toEqual(["lexical", "symbol"]);
    expect(result.items[0].symbol).toBe("Foo");
  });

  it("respects the limit while counting sources across all merged items", () => {
    const result = mergeAndRerank(
      {
        vectorHits: [
          { score: 1, payload: payload("a.ts", 1) },
          { score: 0.5, payload: payload("b.ts", 1) },
          { score: 0.2, payload: payload("c.ts", 1) },
        ],
        lexicalHits: [lexicalHit("a.ts", 1, 1), lexicalHit("d.ts", 5, 1)],
        symbolHits: [lexicalHit("e.ts", 1, 1, "Thing")],
      },
      { limit: 2 },
    );
    expect(result.items).toHaveLength(2);
    expect(result.sources).toEqual({ vector: 3, lexical: 2, symbol: 1 });
  });
});
