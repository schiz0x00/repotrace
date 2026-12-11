import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { escapeLike } from "@/lib/search/lexical";

/**
 * Structural search over the symbol index: definitions, references
 * (callers), dependencies (calls/imports of a symbol), and tests.
 * Exact code relationships are the job of this index — never of vector
 * similarity.
 */

export interface SymbolHit {
  id: string;
  fileId: string;
  name: string;
  qualifiedName: string;
  kind: string;
  language: string;
  path: string;
  startLine: number;
  endLine: number;
  parentName: string | null;
  calls: string[];
  imports: string[];
  extends: string[];
  implements: string[];
}

export interface SymbolSearchOptions {
  limit: number;
  kind?: string;
  language?: string;
  path?: string;
}

interface SymbolMetadata {
  calls?: string[];
  imports?: string[];
  extends?: string[];
  implements?: string[];
}

type SymbolWithFile = {
  id: string;
  fileId: string;
  name: string;
  qualifiedName: string;
  kind: string;
  language: string;
  startLine: number;
  endLine: number;
  parentName: string | null;
  metadata: unknown;
  file: { path: string };
};

function toSymbolHit(symbol: SymbolWithFile): SymbolHit {
  const meta = (symbol.metadata ?? {}) as SymbolMetadata;
  return {
    id: symbol.id,
    fileId: symbol.fileId,
    name: symbol.name,
    qualifiedName: symbol.qualifiedName,
    kind: symbol.kind,
    language: symbol.language,
    path: symbol.file.path,
    startLine: symbol.startLine,
    endLine: symbol.endLine,
    parentName: symbol.parentName,
    calls: meta.calls ?? [],
    imports: meta.imports ?? [],
    extends: meta.extends ?? [],
    implements: meta.implements ?? [],
  };
}

/**
 * Finds a symbol by qualified name first, then by bare name. The two-step
 * lookup keeps the result deterministic when several symbols share a name:
 * an exact qualifiedName match always wins over a bare-name match.
 */
export async function findSymbol(
  projectId: string,
  nameOrQualified: string,
): Promise<SymbolHit | null> {
  const db = prisma();
  const include = { file: { select: { path: true } } } as const;
  const byQualified = await db.symbol.findFirst({
    where: { projectId, qualifiedName: nameOrQualified },
    include,
    // Duplicate qualified names (overloads, redeclarations) resolve to the
    // earliest declaration, deterministically.
    orderBy: [{ qualifiedName: "asc" }, { startLine: "asc" }, { id: "asc" }],
  });
  if (byQualified) return toSymbolHit(byQualified);
  const byName = await db.symbol.findFirst({
    where: { projectId, name: nameOrQualified },
    include,
    orderBy: [{ qualifiedName: "asc" }, { startLine: "asc" }, { id: "asc" }],
  });
  return byName ? toSymbolHit(byName) : null;
}

/** Prefix search over symbol names (used by command palette + find_symbol). */
export async function searchSymbols(
  projectId: string,
  query: string,
  opts: SymbolSearchOptions,
): Promise<SymbolHit[]> {
  const q = query.trim();
  // Prisma `contains`/`startsWith` build LIKE patterns from the raw value
  // without escaping (verified against PostgreSQL): escape `%`, `_` and `\`
  // so the caller's text matches literally instead of acting as wildcards.
  const pattern = escapeLike(q);
  const where: Prisma.SymbolWhereInput = {
    projectId,
    ...(opts.kind ? { kind: opts.kind } : {}),
    ...(opts.language ? { language: opts.language } : {}),
    ...(opts.path ? { file: { path: { contains: escapeLike(opts.path), mode: "insensitive" } } } : {}),
    ...(q
      ? {
          OR: [
            { qualifiedName: { startsWith: pattern, mode: "insensitive" } },
            { name: { startsWith: pattern, mode: "insensitive" } },
            { qualifiedName: { contains: pattern, mode: "insensitive" } },
          ],
        }
      : {}),
  };
  const symbols = await prisma().symbol.findMany({
    where,
    include: { file: { select: { path: true } } },
    orderBy: [{ name: "asc" }, { qualifiedName: "asc" }, { id: "asc" }],
    take: opts.limit,
  });
  return symbols.map(toSymbolHit);
}

interface ReferenceRow {
  id: string;
  fileId: string;
  name: string;
  qualifiedName: string;
  kind: string;
  language: string;
  startLine: number;
  endLine: number;
  parentName: string | null;
  metadata: unknown;
  path: string;
}

/**
 * Symbols that call, extend, implement, or otherwise reference a name.
 *
 * Matching runs in SQL over `symbol.metadata` (jsonb) so every symbol in the
 * project is considered, not an arbitrary fetch cap. An entry such as
 * `a.b.c` references `a`, `a.b` and `a.b.c`: it scores 2 when it equals the
 * target or its last segment equals the target's simple name, and 1 when
 * the simple name appears as an inner dot-separated segment.
 */
export async function findReferences(
  projectId: string,
  target: string,
  limit = 50,
): Promise<SymbolHit[]> {
  const simpleName = target.split(".").pop() ?? target;
  const rows = await prisma().$queryRaw<ReferenceRow[]>`
    WITH entries AS (
      SELECT s.id AS symbol_id, e.entry AS entry
      FROM "symbol" s
      CROSS JOIN LATERAL (
        SELECT jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(s.metadata -> 'calls') = 'array' THEN s.metadata -> 'calls' ELSE '[]'::jsonb END
        ) AS entry
        UNION ALL
        SELECT jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(s.metadata -> 'imports') = 'array' THEN s.metadata -> 'imports' ELSE '[]'::jsonb END
        )
        UNION ALL
        SELECT jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(s.metadata -> 'extends') = 'array' THEN s.metadata -> 'extends' ELSE '[]'::jsonb END
        )
        UNION ALL
        SELECT jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(s.metadata -> 'implements') = 'array' THEN s.metadata -> 'implements' ELSE '[]'::jsonb END
        )
      ) e
      WHERE s."projectId" = ${projectId}
    ),
    scored AS (
      SELECT
        symbol_id,
        SUM(
          CASE
            WHEN entry = ${target} OR substring(entry from '[^.]*$') = ${simpleName} THEN 2
            WHEN ${simpleName} = ANY (string_to_array(entry, '.')) THEN 1
            ELSE 0
          END
        )::int AS score
      FROM entries
      GROUP BY symbol_id
    )
    SELECT
      s.id AS id,
      s."fileId" AS "fileId",
      s.name AS name,
      s."qualifiedName" AS "qualifiedName",
      s.kind AS kind,
      s.language AS language,
      s."startLine" AS "startLine",
      s."endLine" AS "endLine",
      s."parentName" AS "parentName",
      s.metadata AS metadata,
      f.path AS path
    FROM scored
    JOIN "symbol" s ON s.id = scored.symbol_id
    JOIN "file" f ON f.id = s."fileId"
    WHERE scored.score > 0
    ORDER BY scored.score DESC, s."qualifiedName" ASC, s.id ASC
    LIMIT ${limit}`;
  return rows.map((row) => toSymbolHit({ ...row, file: { path: row.path } }));
}

/** What a symbol calls/imports/extends/implements — its dependency list. */
export async function findDependencies(
  projectId: string,
  nameOrQualified: string,
): Promise<{ calls: string[]; imports: string[]; extends: string[]; implements: string[] } | null> {
  const symbol = await findSymbol(projectId, nameOrQualified);
  if (!symbol) return null;
  return {
    calls: symbol.calls,
    imports: symbol.imports,
    extends: symbol.extends,
    implements: symbol.implements,
  };
}

interface TestFileRow {
  id: string;
  path: string;
  language: string;
}

/**
 * Test files for a target: files with `test` chunks whose content mentions
 * the target, ranked by the number of matching chunks (then path). Without
 * a target, lists every file that has at least one `test` chunk, by path.
 * Hits are files, returned in the SymbolHit shape with kind `test`.
 */
export async function findTests(
  projectId: string,
  target?: string,
  limit = 25,
): Promise<SymbolHit[]> {
  const db = prisma();
  const rows = target
    ? await db.$queryRaw<TestFileRow[]>`
        SELECT f.id AS id, f.path AS path, f.language AS language
        FROM "file" f
        JOIN "chunk" c
          ON c."fileId" = f.id
          AND c."chunkType"::text = 'test'
          AND c.content LIKE '%' || ${escapeLike(target)} || '%' ESCAPE '\\'
        WHERE f."projectId" = ${projectId}
        GROUP BY f.id, f.path, f.language
        ORDER BY COUNT(c.id) DESC, f.path ASC
        LIMIT ${limit}`
    : await db.$queryRaw<TestFileRow[]>`
        SELECT f.id AS id, f.path AS path, f.language AS language
        FROM "file" f
        WHERE f."projectId" = ${projectId}
          AND EXISTS (
            SELECT 1 FROM "chunk" c
            WHERE c."fileId" = f.id AND c."chunkType"::text = 'test'
          )
        ORDER BY f.path ASC
        LIMIT ${limit}`;
  return rows.map((f) => ({
    id: f.id,
    fileId: f.id,
    name: f.path.split("/").pop() ?? f.path,
    qualifiedName: f.path,
    kind: "test",
    language: f.language,
    path: f.path,
    startLine: 1,
    endLine: 1,
    parentName: null,
    calls: [],
    imports: [],
    extends: [],
    implements: [],
  }));
}
