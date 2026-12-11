import { hybridSearch, type SearchResultItem } from "@/lib/search/hybrid";
import {
  findReferences,
  findTests,
  findSymbol,
  type SymbolHit,
} from "@/lib/search/structural";

/**
 * Context bundles are the primary retrieval output: a curated, project-scoped
 * answer to a natural-language question, not raw database rows.
 *
 * {
 *   query, symbols: [...], tests: [...], docs: [...], relationships: [...],
 *   warnings: [...]
 * }
 */

export interface ContextRelationship {
  from: string;
  to: string;
  kind: "calls" | "imports" | "extends" | "implements";
}

export interface ContextBundle {
  query: string;
  projectId: string;
  symbols: SearchResultItem[];
  relatedSymbols: SymbolHit[];
  tests: SymbolHit[];
  docs: SearchResultItem[];
  relationships: ContextRelationship[];
  sources: { vector: number; lexical: number; symbol: number };
  warnings: string[];
  tookMs: number;
}

export async function buildContextBundle(
  projectId: string,
  query: string,
  opts: { limit?: number } = {},
): Promise<ContextBundle> {
  const started = Date.now();
  const limit = opts.limit ?? 8;

  const results = await hybridSearch(projectId, query, {
    limit: limit * 3,
    lexicalLimit: limit * 6,
    vectorLimit: limit * 6,
  });

  const symbols = results.items.filter((i) => i.symbol).slice(0, limit);
  const docs = results.items.filter((i) => i.chunkType === "documentation").slice(0, limit);

  // Independent lookups run concurrently; results are merged afterwards in
  // ranked-symbol order so the bundle stays deterministic.
  const [testHitsBySymbol, resolvedSymbols] = await Promise.all([
    Promise.all(
      symbols.slice(0, 4).map(async (item) =>
        item.symbol
          ? findTests(projectId, item.symbol.split(".").pop() ?? item.symbol, 5)
          : [],
      ),
    ),
    Promise.all(
      symbols.slice(0, 6).map(async (item) =>
        item.symbol ? findSymbol(projectId, item.symbol) : null,
      ),
    ),
  ]);

  const tests: SymbolHit[] = [];
  for (const hits of testHitsBySymbol) {
    for (const h of hits) {
      if (!tests.some((t) => t.qualifiedName === h.qualifiedName)) tests.push(h);
    }
  }

  // Callees and referrers of each resolved symbol, fetched concurrently per
  // symbol and merged below in symbol order.
  const perSymbol = await Promise.all(
    resolvedSymbols.map(async (symbol) => {
      if (!symbol) return null;
      const calls = symbol.calls.slice(0, 6);
      const [callees, refs] = await Promise.all([
        Promise.all(calls.map((call) => findSymbol(projectId, call.split(".").pop() ?? call))),
        findReferences(projectId, symbol.name, 5),
      ]);
      return { symbol, calls, callees, refs };
    }),
  );

  const relationships: ContextRelationship[] = [];
  const relatedSymbols: SymbolHit[] = [];
  const addRelated = (hit: SymbolHit) => {
    if (!relatedSymbols.some((r) => r.id === hit.id)) relatedSymbols.push(hit);
  };
  for (const entry of perSymbol) {
    if (!entry) continue;
    const { symbol, calls, callees, refs } = entry;
    calls.forEach((call, i) => {
      relationships.push({ from: symbol.qualifiedName, to: call, kind: "calls" });
      const callee = callees[i];
      if (callee) addRelated(callee);
    });
    for (const imp of symbol.imports.slice(0, 6)) {
      relationships.push({ from: symbol.qualifiedName, to: imp, kind: "imports" });
    }
    for (const ext of symbol.extends.slice(0, 3)) {
      relationships.push({ from: symbol.qualifiedName, to: ext, kind: "extends" });
    }
    for (const impl of symbol.implements.slice(0, 3)) {
      relationships.push({ from: symbol.qualifiedName, to: impl, kind: "implements" });
    }
    refs.forEach(addRelated);
  }

  return {
    query,
    projectId,
    symbols: symbols.slice(0, limit),
    relatedSymbols: relatedSymbols.slice(0, limit),
    tests: tests.slice(0, 8),
    docs,
    relationships: relationships.slice(0, 15),
    sources: results.sources,
    warnings: results.warnings,
    tookMs: Date.now() - started,
  };
}
