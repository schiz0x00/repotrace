export interface RepositoryInfo {
  lastKnownCommit: string | null
  lastSuccessfulSync: string | null
  syncStatus: string | null
  syncError: string | null
  hasCredentials: boolean
}

export interface ProjectEmbedding {
  provider: string | null
  apiUrl: string | null
  model: string | null
  dimensions: number | null
  batchSize: number | null
  version: number | null
  hasApiKey: boolean
}

export interface ProjectDto {
  id: string
  name: string
  slug: string
  description: string | null
  provider: string
  repoUrl: string
  defaultBranch: string
  excludePatterns: string[]
  status: string
  createdAt: string
  updatedAt: string
  embedding: ProjectEmbedding
  repository: RepositoryInfo | null
  stats?: { projectId: string; files: number; symbols: number; chunks: number; activeJobs: number }
}

/** Result recorded on a completed index job (`job.metadata.result`). */
export interface JobIndexResult {
  filesProcessed?: number
  filesSkipped?: number
  filesFailed?: number
  filesDeleted?: number
  chunksProcessed?: number
  embeddingsGenerated?: number
  vectorsWritten?: number
  failedFiles?: FailedFileSample[]
}

export interface JobMetadata {
  result?: JobIndexResult
}

export interface JobDto {
  id: string
  projectId: string | null
  type: string
  status: string
  progress: number
  stage: string | null
  error: string | null
  metadata: JobMetadata | null
  attempts: number
  startedAt: string | null
  completedAt: string | null
  createdAt: string
  updatedAt: string
  project: { slug: string; name: string } | null
}

/** One-line summary of an index job's result, or null when it has none. */
export function jobResultSummary(job: Pick<JobDto, "metadata">): string | null {
  const result = job.metadata?.result
  if (!result) return null
  const parts: string[] = []
  if (result.filesProcessed) parts.push(`${formatNumber(result.filesProcessed)} files`)
  if (result.filesSkipped) parts.push(`${formatNumber(result.filesSkipped)} skipped`)
  if (result.filesDeleted) parts.push(`${formatNumber(result.filesDeleted)} deleted`)
  if (result.chunksProcessed) parts.push(`${formatNumber(result.chunksProcessed)} chunks`)
  if (result.vectorsWritten) parts.push(`${formatNumber(result.vectorsWritten)} vectors`)
  else if (result.embeddingsGenerated) parts.push(`${formatNumber(result.embeddingsGenerated)} embeddings`)
  const failed = result.filesFailed ?? result.failedFiles?.length ?? 0
  if (failed > 0) parts.push(`${formatNumber(failed)} failed`)
  return parts.length > 0 ? parts.join(" · ") : null
}

export interface MetricSummary {
  count: number
  sum: number
  avg: number
  min: number
  max: number
  p95: number
}

export interface MetricsResponse {
  metrics: Record<string, MetricSummary>
  jobs: Record<string, number>
  queue: { queued: number; running: number }
  windowHours: number
}

export interface FailedFileSample {
  path: string
  error: string
}

export interface ProjectStats {
  files: number
  symbols: number
  chunks: number
  commits: number
  failedFiles: number
  failedFileSamples: FailedFileSample[]
  activeJobs: number
  failedJobs: number
  languages: { language: string; count: number }[]
  lastKnownCommit: string | null
  lastSuccessfulSync: string | null
}

export interface IndexStatus {
  files: number
  symbols: number
  chunks: number
  /** Vector count for the effective embedding version; null when Qdrant is unreachable. */
  vectors: number | null
  failedFiles: number
  embeddingModel: string | null
  embeddingDimensions: number | null
  embeddingVersion: number | null
  status: string
  lastIndexedCommit: string | null
  lastSuccessfulSync: string | null
  activeJob: JobDto | null
  lastJob: JobDto | null
}

export interface FileDto {
  id: string
  path: string
  language: string
  size: number
  status: string
  error: string | null
  lastIndexedCommit: string | null
  lastIndexedAt: string | null
  _count: { chunks: number; symbols: number }
}

export interface SymbolDto {
  id: string
  fileId: string
  name: string
  qualifiedName: string
  kind: string
  language: string
  path: string
  startLine: number
  endLine: number
  parentName: string | null
  calls: string[]
  imports: string[]
  extends: string[]
  implements: string[]
}

export type SearchMode = "hybrid" | "lexical" | "semantic" | "symbol"

export interface SearchResultItem {
  chunkId: string | null
  fileId: string
  path: string
  language: string
  symbol: string | null
  symbolKind: string | null
  startLine: number
  endLine: number
  content: string
  chunkType: string
  score: number
  hybridScore: number
  provenance: string[]
}

export interface SearchResponse {
  mode: SearchMode
  query: string
  project: { id: string; slug: string; name: string }
  items: SearchResultItem[]
  sources: { vector: number; lexical: number; symbol: number }
  /** Non-fatal retrieval problems (e.g. semantic search unavailable). */
  warnings: string[]
  tookMs: number
}

export interface HealthResponse {
  status: string
  checks: {
    postgres: { healthy: boolean; error?: string }
    qdrant: { healthy: boolean; version?: string; error?: string }
    queue: { healthy: boolean; depth: number; error?: string }
    embedding: { healthy: boolean; configured: boolean; httpStatus?: number; error?: string }
    repositorySync: { healthy: boolean; repositories: number; failures: number }
    workers: { alive: boolean; lastHeartbeatAt: string | null; activeJobs: number; recentCompleted: number; configuredConcurrency: number }
  }
  version: string
  tookMs: number
}

export interface ApiKeyDto {
  id: string
  name: string
  keyPrefix: string
  projectId: string | null
  project: { slug: string; name: string } | null
  lastUsedAt: string | null
  revokedAt: string | null
  createdAt: string
}

export interface WebhookInfo {
  url: string
  secret: string
  secretSource: "environment" | "project"
  events: string[]
  contentType: string
}

/** A textarea with one exclude pattern per line; blank lines are ignored. */
export function parsePatternLines(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter(Boolean)
}

/** An API error's message, spelled out when exclude patterns were rejected. */
export function apiErrorMessage(body: unknown, fallback: string): string {
  const error = (body as { error?: { message?: string; details?: unknown } } | null)?.error
  const details = Array.isArray(error?.details) ? (error.details as { path?: string; message?: string }[]) : []
  const patternErrors = details.filter((d) => d.path?.startsWith("excludePatterns")).map((d) => d.message)
  return patternErrors.length > 0 ? patternErrors.join("; ") : (error?.message ?? fallback)
}

export function formatNumber(n: number): string {
  // 999_950..999_999 would round to "1000.0k"; promote to M instead.
  if (n >= 999_950) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ["KB", "MB", "GB"]
  let v = bytes
  let i = -1
  do {
    v /= 1024
    i++
  } while (v >= 1024 && i < units.length - 1)
  const formatted = v.toFixed(1)
  // Same rounding promotion as formatNumber: "1024.0 KB" → "1.0 MB".
  if (formatted === "1024.0" && i < units.length - 1) return `${(v / 1024).toFixed(1)} ${units[i + 1]}`
  return `${formatted} ${units[i]}`
}

export function formatRelative(value: string | Date | null | undefined): string {
  if (!value) return "—"
  const date = value instanceof Date ? value : new Date(value)
  const diff = Date.now() - date.getTime()
  const abs = Math.abs(diff)
  const suffix = diff >= 0 ? "ago" : "from now"
  const mins = Math.floor(abs / 60_000)
  if (mins < 1) return "just now"
  if (mins < 60) return `${mins}m ${suffix}`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ${suffix}`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d ${suffix}`
  return date.toLocaleDateString()
}

export function shortId(id: string, length = 8): string {
  return id.length > length ? id.slice(0, length) : id
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return "?"
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
}