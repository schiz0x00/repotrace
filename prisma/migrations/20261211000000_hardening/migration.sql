-- Hardening indexes for hot lookup paths. Names match the `map:` entries in
-- schema.prisma so `prisma migrate dev` sees no drift.

-- API-key authentication looks up by prefix on every authenticated request.
CREATE INDEX IF NOT EXISTS "api_key_keyPrefix_idx" ON "api_key"("keyPrefix");

-- The worker polls jobs by status; dedupe queries scope by project + status.
CREATE INDEX IF NOT EXISTS "job_status_idx" ON "job"("status");
CREATE INDEX IF NOT EXISTS "job_projectId_status_idx" ON "job"("projectId", "status");

-- Indexing pipelines filter files by project and lifecycle status.
CREATE INDEX IF NOT EXISTS "file_projectId_status_idx" ON "file"("projectId", "status");

-- Chunks are fetched by owning symbol and reconstructed in line order per file.
CREATE INDEX IF NOT EXISTS "chunk_symbolId_idx" ON "chunk"("symbolId");
CREATE INDEX IF NOT EXISTS "chunk_fileId_startLine_idx" ON "chunk"("fileId", "startLine");
