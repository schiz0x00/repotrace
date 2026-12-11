import { z } from "zod";
import { jsonBody, queryParams } from "@/lib/http";
import { buildContextBundle } from "@/lib/search/context";
import {
  MAX_QUERY_LENGTH,
  MAX_SEARCH_LIMIT,
  SEARCH_MODES,
  SEARCHABLE_CHUNK_TYPES,
  searchProject,
} from "@/lib/search/search";

/**
 * Shared search/context request handling for the project-scoped and global
 * endpoints. Both surfaces validate identically; only project resolution
 * differs (route segment vs. `project` parameter), so it stays in the routes.
 */

const splitList = (value: string | undefined) =>
  value
    ?.split(",")
    .map((item) => item.trim())
    .filter(Boolean);

export const searchQuerySchema = z.object({
  q: z.string().trim().min(1, "q must not be blank").max(MAX_QUERY_LENGTH),
  mode: z.enum(SEARCH_MODES).default("hybrid"),
  limit: z.coerce.number().int().min(1).max(MAX_SEARCH_LIMIT).default(10),
  // Unknown chunk types are a client error, never silently dropped: the pipe
  // validates each comma-separated value against the searchable set.
  chunkTypes: z
    .string()
    .optional()
    .transform(splitList)
    .pipe(z.array(z.enum(SEARCHABLE_CHUNK_TYPES)).optional()),
  languages: z
    .string()
    .optional()
    .transform(splitList)
    .pipe(z.array(z.string().trim().min(1).max(40)).max(20).optional()),
});

export type SearchQuery = z.infer<typeof searchQuerySchema>;

/** Global search additionally names its project by id or slug. */
export const globalSearchQuerySchema = searchQuerySchema.extend({
  project: z.string().trim().min(1).max(200),
});

export type GlobalSearchQuery = z.infer<typeof globalSearchQuerySchema>;

export function parseSearchQuery(request: Request): SearchQuery {
  return searchQuerySchema.parse(queryParams(request));
}

export function executeSearch(projectId: string, parsed: SearchQuery) {
  return searchProject(projectId, parsed.q, {
    mode: parsed.mode,
    limit: parsed.limit,
    chunkTypes: parsed.chunkTypes,
    languages: parsed.languages,
  });
}

export const contextBodySchema = z.object({
  query: z.string().trim().min(1, "query must not be blank").max(MAX_QUERY_LENGTH),
  limit: z.number().int().min(1).max(12).default(8),
});

export type ContextBody = z.infer<typeof contextBodySchema>;

/** Global context additionally names its project by id or slug. */
export const globalContextBodySchema = contextBodySchema.extend({
  project: z.string().trim().min(1).max(200),
});

export type GlobalContextBody = z.infer<typeof globalContextBodySchema>;

export async function parseContextBody(request: Request): Promise<ContextBody> {
  return contextBodySchema.parse(await jsonBody(request));
}

export function executeContext(projectId: string, parsed: ContextBody) {
  return buildContextBundle(projectId, parsed.query, { limit: parsed.limit });
}
