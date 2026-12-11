import { embedTexts, isEmbeddingConfigured, resolveEmbeddingConfig } from "@/lib/embedding/provider";
import { searchVectors, type VectorHit } from "@/lib/qdrant";

export interface SemanticOptions {
  limit: number;
  chunkTypes?: string[];
  languages?: string[];
}

/** Thrown when semantic search is requested without an embedding provider. */
export class SemanticUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SemanticUnavailableError";
  }
}

/**
 * Semantic search: embed the query, then nearest-neighbour over Qdrant,
 * restricted to vectors of the project's current embedding version.
 */
export async function semanticSearch(
  projectId: string,
  query: string,
  opts: SemanticOptions,
): Promise<VectorHit[]> {
  const config = await resolveEmbeddingConfig(projectId);
  if (!isEmbeddingConfigured(config)) {
    throw new SemanticUnavailableError("No embedding provider is configured for this project");
  }
  let vector: number[];
  try {
    [vector] = await embedTexts(config, [query], { projectId });
  } catch (err) {
    throw new SemanticUnavailableError(`Could not embed the query: ${(err as Error).message}`);
  }
  return searchVectors(projectId, vector, opts.limit, {
    embeddingVersion: config.version,
    chunkTypes: opts.chunkTypes,
    languages: opts.languages,
  });
}
