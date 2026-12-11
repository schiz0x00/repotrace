import { prisma } from "@/lib/prisma";
import type { ChunkType } from "@/generated/prisma/enums";

export interface LexicalHit {
  /** Null for a symbol that has no chunk of its own. */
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
  score: number;
}

export interface LexicalOptions {
  limit: number;
  chunkTypes?: ChunkType[];
  languages?: string[];
}

const MAX_QUERY_TERMS = 32;

/**
 * Builds a `to_tsquery('simple', …)` expression from free text: the terms
 * OR-ed together, so natural-language questions match chunks that contain
 * any of their words and `ts_rank` puts chunks matching more of them first.
 * Tokenization mirrors the `simple` text-search parser (alphanumeric runs).
 * Returns null when the query contains nothing searchable.
 */
export function buildTsQuery(query: string): string | null {
  const terms = new Set<string>();
  for (const term of query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    terms.add(term);
    if (terms.size >= MAX_QUERY_TERMS) break;
  }
  return terms.size ? [...terms].join(" | ") : null;
}

/** Escapes LIKE/ILIKE metacharacters so user input matches literally. */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Lexical search over the PostgreSQL full-text index on chunk content
 * (`simple` config — built for identifiers and code, not prose stemming).
 * The generated tsvector also contains a punctuation-split copy of the
 * content, so `svc.cancelOrder` matches the query term `cancelorder`.
 */
export async function lexicalSearch(
  projectId: string,
  query: string,
  opts: LexicalOptions,
): Promise<LexicalHit[]> {
  const tsquery = buildTsQuery(query);
  if (!tsquery) return [];
  const rows = await prisma().$queryRaw<LexicalHit[]>`
    SELECT
      c.id AS "chunkId", c."fileId" AS "fileId", f.path, f.language,
      s."qualifiedName" AS symbol, s.kind AS "symbolKind",
      c."startLine" AS "startLine", c."endLine" AS "endLine",
      c.content, c."chunkType"::text AS "chunkType",
      ts_rank(c.content_tsv, q)::float8 AS score
    FROM "chunk" c
    JOIN "file" f ON f.id = c."fileId"
    LEFT JOIN "symbol" s ON s.id = c."symbolId"
    CROSS JOIN to_tsquery('simple', ${tsquery}) q
    WHERE c."projectId" = ${projectId}
      AND c.content_tsv @@ q
      AND (${opts.chunkTypes ?? []}::text[] = '{}' OR c."chunkType"::text = ANY(${opts.chunkTypes ?? []}::text[]))
      AND (${opts.languages ?? []}::text[] = '{}' OR f.language = ANY(${opts.languages ?? []}::text[]))
    ORDER BY score DESC, c.id
    LIMIT ${opts.limit}`;
  return rows;
}

/**
 * Symbol-name search: exact, prefix, substring and full-text matches over
 * the symbol table, ranked in that order. Each hit carries the symbol's
 * first chunk so results have content to show.
 */
export async function symbolNameSearch(
  projectId: string,
  query: string,
  opts: LexicalOptions,
): Promise<LexicalHit[]> {
  const q = query.trim();
  const tsquery = buildTsQuery(q);
  if (!q || !tsquery) return [];
  // Identifier-shaped queries also match by prefix/substring; a sentence
  // only matches through its individual words.
  const identifier = /^[\w.$:#-]{1,200}$/.test(q) ? escapeLike(q) : null;
  const rows = await prisma().$queryRaw<LexicalHit[]>`
    SELECT
      c.id AS "chunkId", s."fileId" AS "fileId", f.path, s.language,
      s."qualifiedName" AS symbol, s.kind AS "symbolKind",
      s."startLine" AS "startLine", s."endLine" AS "endLine",
      COALESCE(c.content, '') AS content,
      COALESCE(c."chunkType"::text, 'code') AS "chunkType",
      ( (lower(s.name) = lower(${q}::text))::int * 4
      + (lower(s."qualifiedName") = lower(${q}::text))::int * 4
      + COALESCE((s.name ILIKE ${identifier}::text || '%')::int, 0) * 2
      + COALESCE((s."qualifiedName" ILIKE '%' || ${identifier}::text || '%')::int, 0)
      + ts_rank(s.name_tsv, tq) )::float8 AS score
    FROM "symbol" s
    JOIN "file" f ON f.id = s."fileId"
    CROSS JOIN to_tsquery('simple', ${tsquery}) tq
    LEFT JOIN LATERAL (
      SELECT ch.id, ch.content, ch."chunkType"
      FROM "chunk" ch
      WHERE ch."symbolId" = s.id
      ORDER BY ch."startLine"
      LIMIT 1
    ) c ON true
    WHERE s."projectId" = ${projectId}
      AND s.kind <> 'module'
      AND ( s.name_tsv @@ tq
         OR s.name ILIKE ${identifier}::text || '%'
         OR s."qualifiedName" ILIKE '%' || ${identifier}::text || '%' )
      AND (${opts.chunkTypes ?? []}::text[] = '{}' OR COALESCE(c."chunkType"::text, 'code') = ANY(${opts.chunkTypes ?? []}::text[]))
      AND (${opts.languages ?? []}::text[] = '{}' OR s.language = ANY(${opts.languages ?? []}::text[]))
    ORDER BY score DESC, s."qualifiedName", s.id
    LIMIT ${opts.limit}`;
  return rows;
}
