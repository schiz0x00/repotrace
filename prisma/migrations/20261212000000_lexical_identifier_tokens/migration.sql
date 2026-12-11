-- Lexical search: PostgreSQL's 'simple' parser tokenises dotted calls such
-- as `svc.cancelOrder` as the single lexeme `svc.cancelorder`, so a query
-- for `cancelOrder` (term `cancelorder`) cannot match call-site-only chunks.
-- Index an additional punctuation-split copy of the content alongside the
-- original: every original lexeme is preserved (same text, same positions,
-- it comes first) and split tokens (`cancelorder`, `svc`, `send`,
-- `expiring`, ...) become searchable too. `regexp_replace` is immutable, so
-- the expression is valid in a generated column.
ALTER TABLE "chunk" DROP COLUMN "content_tsv";
ALTER TABLE "chunk" ADD COLUMN "content_tsv" tsvector
  GENERATED ALWAYS AS (
    to_tsvector('simple', "content" || ' ' || regexp_replace("content", '[^[:alnum:]]+', ' ', 'g'))
  ) STORED;
CREATE INDEX "chunk_content_tsv_idx" ON "chunk" USING GIN ("content_tsv");
