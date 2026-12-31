# Implementation status

Current-state audit of `docs/spec.md` (V1 design intent) against the code. Statuses: `done` / `partial` / `missing` (not implemented; planned design intent lives in the spec). Where the spec and this document disagree, the code — and this document — win.

## Core architecture & technology (spec §2, §3)

| Requirement | Status | Where | Notes |
|---|---|---|---|
| Next.js + React + TypeScript + Tailwind + shadcn/ui dashboard | done | `src/app`, `src/components/ui`, `components.json` | No separate `chart.tsx` component is shipped. |
| Modular boundaries: App → API → PG/Qdrant/Queue → worker | done | `src/app/api/**`, `src/lib/**`, `src/worker/index.ts`, `docker-compose.yml` | HTTP handlers validate and authenticate requests and enqueue long-running work (read endpoints such as search/health/metrics query directly); the worker does indexing work. |

## Authentication (spec §4)

| Requirement | Status | Where | Notes |
|---|---|---|---|
| Email/password registration, login, logout | done | `src/lib/auth.ts`, `src/app/api/auth/[...all]/route.ts`, `src/app/(auth)/{login,signup}` | Better Auth; password 8–128 chars. Registration gated by `SIGNUP_MODE` (`first-user` default: only while no account exists). The pre-signup check is advisory; a post-commit `create.after` cleanup keeps exactly one survivor (earliest by `(createdAt, id)`) when signups race an empty database — see README "Known limitations" for the guarantee and its limit. |
| Password change / reset | done | `src/lib/auth.ts` (`sendResetPassword`), `src/app/(auth)/{forgot-password,reset-password}`, `src/lib/mailer.ts` | SMTP when configured; reset links logged to console in development, dropped (never logged) in production. |
| Protected dashboard routes | done | `src/proxy.ts`, `src/app/(dashboard)/layout.tsx`, `src/components/auth-redirect.tsx` | Optimistic cookie-presence gate in the proxy redirects cookie-less page visits to `/login?next=<path+query>`; the proxy also forwards the requested path+query in the `x-repotrace-next` request header (always overwritten from the request URL — a client-supplied value is never trusted) so the dashboard layout can preserve deep links through `/login?next=`; auth pages always pass through the proxy (a stale cookie must never bounce `/login` ↔ `/`), signed-in users on auth pages are redirected page-side after real session validation, and the layout performs the authoritative server-side session check. |
| Separate human vs machine credentials | done | `src/lib/api-keys.ts`, `src/lib/authn.ts`, `src/lib/api/guard.ts`, `src/app/mcp/route.ts` | API keys (`rt_…`, SHA-256 hash at rest). Sessions are full admins; unscoped keys are admins except session-only endpoints; scoped keys are read-only for their project — writes return `403 read_only_credential` (checked before project resolution, so writes to other projects are also 403), reads of other projects return 404. MCP accepts API keys only (sessions get 403). Cookie-authenticated writes additionally require a same-origin `Origin` when one is sent. |
| No OAuth/SSO/orgs/RBAC in V1 | done | — | Correctly absent; every dashboard account is an admin (single-operator trust model). |

## PostgreSQL schema (spec §5)

All tables exist in `prisma/schema.prisma`: Better Auth tables (`user`, `session`, `account`, `verification`), `project`, `repository`, `file`, `symbol`, `chunk`, `commit`, `job`, `api_key`, `webhook_delivery`, `metric_event`, `eval_question`. Repository credentials and per-project embedding API keys are AES-256-GCM encrypted at rest (`src/lib/encryption.ts`), never plaintext, and require `REPO_CREDENTIALS_KEY`. `eval_question` is reserved and currently unused (the eval harness reads JSON files). The generated client in `src/generated` is not tracked; `postinstall` regenerates it. **done**, with the `text_pattern_ops` index exception described in `CONTRIBUTING.md`.

## Qdrant (spec §6)

Per-project collection `proj_<id>` (Cosine), rich payloads (path, symbol, kind, language, lines, content hash, embedding model/version, chunk type, content) and payload indexes. `src/lib/qdrant.ts`. Isolation is structural (separate collections), not filter-based. Dimension mismatches fail incremental jobs with `DimensionMismatchError`; `full`/`reembed` may recreate the collection. **done.**

## Repository integration (spec §7)

| Requirement | Status | Where | Notes |
|---|---|---|---|
| Provider abstraction (github/gitlab/bitbucket/generic) | done | `prisma/schema.prisma` (`ProjectProvider`), `src/lib/projects/service.ts` | Providers are URL-interpretation labels; cloning is plain git for all of them. |
| Registration incl. branch + auth config | done | `POST /api/v1/projects` | https/ssh/scp-style/shorthand/`file://` (when allowed); URL-embedded credentials rejected. |
| Clone/sync into isolated workspace | done | `src/lib/git/git.ts`, `src/lib/git/workspace.ts` | Blobless single-branch clone, per-project dir, retention pruning, credentials decrypted only in memory for git. |

## GitHub webhooks (spec §8)

HMAC-SHA256 signature validation over the raw body (5 MiB cap), no writes before verification, delivery-id dedup claimed before enqueueing, branch filter, debounced (2s) incremental job. Secret precedence: `GITHUB_WEBHOOK_SECRET` env wins, otherwise a per-project secret derived from `BETTER_AUTH_SECRET` (served only to sessions). `push` handled; `ping` → `pong`; other events, branch deletions, and untracked branches recorded as ignored. Legacy path `/api/webhooks/github` also served. `src/app/api/v1/webhooks/github/route.ts`, `src/lib/github/webhook.ts`. **done.**

## Indexing pipeline (spec §9, §10, §11)

| Requirement | Status | Where | Notes |
|---|---|---|---|
| Full pipeline: sync → change detection → parse → chunk → embed → upsert → PG | done | `src/lib/indexing/pipeline.ts` | Git-diff change detection when ancestry holds; hash-based full scan otherwise. Files are written `failed` first and promoted to `indexed` only after vectors land in Qdrant. An empty repository (no commits) syncs to an unborn-HEAD workspace and indexes successfully to zero files. |
| Incremental (content hashes, skip unchanged, delete removed) | done | `src/lib/indexing/pipeline.ts` | Previously failed files are retried on incremental runs even without a git change. |
| Per-project exclude patterns | done | `src/lib/indexing/exclude.ts`, `src/lib/indexing/pipeline.ts`, `src/lib/projects/service.ts` | Root-anchored globs applied in every index mode, on top of the built-in skip rules. A changed list queues its own `initial_index` job; if Redis is unreachable the job stays `queued` for the worker to reconcile. A job already running finishes under the old list, and excluded files remain in the workspace clone. |
| Semantic chunking (per-declaration + fallback + markdown sections) | done | `src/lib/indexing/parser.ts`, `src/lib/indexing/languages.ts` | 13 AST languages (TypeScript, TSX, JavaScript, Python, Go, Rust, Java, C, C++, C#, PHP, Ruby, Bash); JSON/CSS/HTML have grammars but no declarations; YAML/TOML/SQL/Dockerfile/Makefile and other text use block chunking; Markdown uses heading sections. Chunks capped at 150 lines / 24,000 chars. Skipped paths, binaries, symlinks, oversized and non-UTF-8 files are enumerated in the README. |
| Symbol index: calls/imports/extends/implements + qualified names | done | `src/lib/indexing/parser.ts`, `src/lib/indexing/pipeline.ts` | A synthesized module symbol carries file-level imports/calls; top-level symbols inherit them. `implements` is persisted (it was previously dropped). |
| `reads_from` / `writes_to` / `routes_to` relationships | missing | — | Planned in spec §11; not extracted anywhere. |
| Unsupported/malformed files never crash a job | done | `src/lib/indexing/parser.ts` | Fallback chunking; the parse note is stored on the (indexed) file row. |
| Parse/embedding failures surfaced | partial | `pipeline.ts`, `/files`, `/stats` | Embedding failures mark the file `failed` with the error and are retried next run. Parse fallbacks mark the file `indexed` with the note in its `error` field, so they are visible via `/files`/`/stats` but do not count as failed files. If every file in a job fails, the job itself fails. |

## Embeddings (spec §12, §13)

| Requirement | Status | Where | Notes |
|---|---|---|---|
| Configurable OpenAI-compatible provider | done | `src/lib/embedding/provider.ts` | Dimension/count validation of responses; request bodies never logged. |
| Per-project config override | done | `project` table fields, `resolveEmbeddingConfig` | Per-project API keys are stored encrypted and decrypted before use; the system key is never sent to a different per-project endpoint. |
| Batching + retries | done | `provider.ts` (`embedTexts`, `embedBatchWithRetry`) | One request per batch; 429/5xx/network/timeout retried with exponential backoff. |
| Versioning: model/version/dimension stored, never mixed | done | `chunk` row + Qdrant payload; search filters to the current version | Changing a project's model/dimensions via `PATCH` auto-increments its embedding version. `reembed` purges other versions' vectors. |
| UI/API shows model/dimension/version/counts | done | `GET …/index-status`, Embeddings dashboard page | |

## Search (spec §14, §15, §16)

| Requirement | Status | Where | Notes |
|---|---|---|---|
| Lexical (PG full-text) | done | `src/lib/search/lexical.ts` | `to_tsquery('simple', …)` built from OR-ed terms (multi-word natural-language queries work; no stemming). The generated `content_tsv` (migration `20261212000000_lexical_identifier_tokens`) also indexes a punctuation-split copy of the content, so `cancelOrder` matches `svc.cancelOrder`. Symbol-name search (exact/prefix/substring/full-text) lives here too. |
| Semantic (Qdrant vector similarity) | done | `src/lib/search/semantic.ts` | Restricted to the project's current embedding version. Explicit semantic mode with no provider is a 503. |
| Structural: symbol / references / dependencies / tests | done | `src/lib/search/structural.ts` | References match in SQL over `symbol.metadata` jsonb across all symbols (no fetch cap); name-segment matching can over-match. Tests are found by test-chunk content mentioning the target. |
| Hybrid merge + rerank | done | `src/lib/search/hybrid.ts` | Weighted reciprocal-rank fusion plus deterministic scoring; semantic-leg failure degrades to lexical+symbol with a `warnings` entry. |
| Provenance preserved in API | done | `SearchResponse.items[].provenance` | `sources` counts are merged result items per source, not raw retriever counts. |
| Reranking seam | done | `hybrid.ts` (`mergeAndRerank`) | Deterministic scorer in place; a provider reranker can replace the scoring step. |

## Context bundles (spec §17)

`buildContextBundle` in `src/lib/search/context.ts`: top symbols + related symbols + tests + docs + relationships, exposed via `POST /api/v1/projects/:idOrSlug/search/context`, `/api/v1/search/context`, and MCP `get_context`. **done.**

## MCP (spec §18)

Streamable HTTP at `/mcp` (`src/app/mcp/route.ts`), API-key only (sessions rejected). Tools: `list_projects`, `search_code`, `search_docs`, `find_symbol`, `find_references`, `find_dependencies`, `find_tests`, `get_file`, `get_project`, `get_index_status`, `get_context` (`src/lib/mcp/server.ts`). Project access enforced per request; scoped keys locked to their project. `get_file` output is a best-effort reconstruction from chunks. **done.**

## REST API (spec §19, §35)

Full surface under `/api/v1/*` (28 route files including `/api/auth/[...all]`, the legacy webhook alias, and `/mcp`; see the README API table for the per-route credential contract). Zod validation on bodies/queries; errors use `{ error: { code, message, details? } }` with validation failures as `400 validation_error` and malformed JSON as `400 invalid_json`. **done.**

## Dashboard (spec §20, §21, §22, §23)

| Requirement | Status | Where | Notes |
|---|---|---|---|
| Overview page (projects/vectors/chunks/files/symbols/jobs/metrics) | done | `src/app/(dashboard)/page.tsx` | Queue cards show current queued/running counts. |
| Projects list + create dialog | done | `src/app/(dashboard)/projects/page.tsx`, `src/components/dashboard/new-project-dialog.tsx` | |
| Per-project page | done | `src/app/(dashboard)/projects/[slug]/page.tsx`, `project-tabs.tsx` | Tabs: Overview, Files, Symbols, Search, Jobs, Settings (incl. excluded paths, and the webhook secret via a session-only API). |
| Search UI with filters + provenance | done | `src/app/(dashboard)/search/page.tsx`, project Search tab | Global page plus per-project tab. |
| Global command palette (Ctrl/Cmd+K) | done | `src/components/dashboard/command-palette.tsx` | Navigation actions target pages that exist. |
| Embeddings / Health / Install / Settings pages | done | `(dashboard)/{embeddings,health,install,settings}` | Health page uses the real worker heartbeat and treats unconfigured embeddings as neutral; Install page builds the MCP origin from `BETTER_AUTH_URL` (which must be reachable from inside the app container itself — dashboard server components fetch the API at that origin; see the README Quickstart). |

## Jobs & worker (spec §24, §25, §26)

| Requirement | Status | Where | Notes |
|---|---|---|---|
| All long ops are jobs (6 types) | done | `src/lib/jobs/queue.ts`, `src/worker/index.ts` | `initial_index`, `incremental_index`, `full_reindex`, `reembed`, `repository_sync`, `delete_project`. |
| Statuses queued/running/completed/failed/cancelled | done | schema + worker | Cooperative cancellation; at most one job per project runs at a time (others are delayed and retried). |
| Progress + stage | done | worker `markJob`/`updateRunning` | |
| Retries (exponential) + idempotency | done | BullMQ attempts/backoff; hash-based re-runs | Permanent configuration errors (embedding unconfigured, dimension mismatch) fail without BullMQ retries. |
| Track files/chunks/embeddings/vectors per job | done | `finishJob` in worker | The `IndexResult` is persisted in `job.metadata.result` and visible via `GET /api/v1/jobs/:id`. |
| Worker separate + horizontally scalable | done | `docker-compose.yml` worker service, `WORKER_CONCURRENCY`, Redis heartbeat key | Jobs whose worker dies are detected as stalled and re-run; rows left `running` by exhausted jobs are marked failed. Orphaned `queued` rows (crash between the PostgreSQL write and the Redis enqueue) are reconciled at worker startup and every 60s; shutdown drains active jobs for up to 30s and a second signal forces exit. |
| Live job status in dashboard | done | `jobs-table.tsx`, overview page | |

## Security (spec §28, §29, §30)

| Requirement | Status | Where | Notes |
|---|---|---|---|
| Session cookies httpOnly/SameSite/secure | done | `src/lib/auth.ts` | `SameSite=Strict`; `Secure` derived from `BETTER_AUTH_URL` or `USE_SECURE_COOKIES`. Security headers in `next.config.ts`: `X-Content-Type-Options: nosniff`, frame denial (`X-Frame-Options: DENY`), `Referrer-Policy`, a minimal `Permissions-Policy` (camera/microphone/geolocation/payment/usb denied), and — only when `BETTER_AUTH_URL` is `https://` — `Strict-Transport-Security`. No `Content-Security-Policy` is shipped; set one at the reverse proxy (see `SECURITY.md`). |
| API keys hashed at rest | done | `src/lib/api-keys.ts` | SHA-256 + timing-safe compare; lookup by prefix. |
| Repo credentials encrypted | done | `src/lib/encryption.ts` (AES-256-GCM) | Requires `REPO_CREDENTIALS_KEY`; decryption failures surface a descriptive error. |
| Webhook signature validation | done | `src/lib/github/webhook.ts` | Verified before any write; see webhooks section above. |
| Strict project isolation | done | `src/lib/api/guard.ts`, `src/lib/authn.ts`, per-project Qdrant collections | Scoped keys get 404 for reads of other projects so existence cannot be probed; writes are rejected earlier with `403 read_only_credential` (before project resolution). |
| Qdrant/PG never exposed publicly | done (deployment) | `docker-compose.yml` binds infra ports (and the app's published port) to `127.0.0.1` | `POSTGRES_PASSWORD` is required from the environment (Compose refuses to start without it); the app port is loopback-only by default — put TLS/a proxy in front for real deployments (see `SECURITY.md`). |
| No source-code / embedding-payload logging | done | embedding bodies never logged (`provider.ts`); route logging is status/message only; reset links are dropped rather than logged in production | |
| CSRF protection | done | `SameSite=Strict` cookies + same-origin guard for cookie-authenticated writes (`src/lib/api/guard.ts`) | No CSRF tokens; requests without an `Origin` header are not browser-expressible and are allowed. |
| Auth endpoint rate limiting | done (Better Auth default) | `src/lib/auth.ts` (no `rateLimit` override), installed `better-auth` defaults | Enabled only in production (`NODE_ENV=production`; Compose/image force it): 100/10s per IP+path generally, 3/10s on sign-in/sign-up/change-password/change-email, 3/60s on password-reset requests; `429` + `X-Retry-After` when exceeded. Client IP comes from a single-value `X-Forwarded-For` only (no trusted-proxy config is shipped; unresolvable IPs share one bucket per path). Storage is in-memory per app process — counters reset on restart and are not shared across replicas. See README "Auth rate limiting". |
| Configurable workspace retention | done | `WORKSPACE_RETENTION_DAYS` | Pruned at the end of indexing runs. |
| External embedding provider treated as explicit processor | done | per-project provider config; no payload logging | Retention terms of the chosen endpoint remain the operator's responsibility. |

## Observability (spec §31, §32)

| Requirement | Status | Where | Notes |
|---|---|---|---|
| Health endpoint (PG/Qdrant/queue/embedding/sync/workers) | done | `GET /api/v1/health` | Anonymous callers get `{status}` only (200/503 from PG+Qdrant+queue, no embedding probe — safe for Docker/LB healthchecks); sessions and unscoped keys get all checks with HTTP 200, including error strings, versions, a single-shot embedding probe, sync failures, and the worker heartbeat; project-scoped keys get the same shapes reduced to statuses/counts only (no `error` strings, no Qdrant `version`). |
| Metric events tracked | done | `src/lib/metrics.ts`, `GET /api/v1/metrics` | Recorded events: embedding/Qdrant/search latency, embedding and job failures, indexing duration; pruned by worker maintenance after `METRICS_RETENTION_DAYS`. Current queue depth is reported live by the metrics endpoint (`queue.queued`/`queue.running`), and the worker also records a global `queue_depth` sample every 60s (from its reconcile loop, whenever Redis is reachable — the `-1` unreachable sentinel is never recorded), so `queue_depth` appears in session/unscoped summaries when samples exist in the window; project-scoped summaries filter by project and exclude it because the samples carry no project. |
| Failed files exposed | done | `/files?status=failed`, `/stats` (`failedFiles` + `failedFileSamples`) | Parse-fallback notes are on indexed rows (see indexing notes). |
| Health page in dashboard | done | `(dashboard)/health/page.tsx` | Worker liveness from the Redis heartbeat, not job activity. |

## Config & DX (spec §33, §34)

Env-validated config (`src/lib/env.ts`), `.env.example`, Docker Compose with a one-shot `migrate` service that applies migrations before the app/worker start, CI (`.github/workflows/ci.yml`: check + integration jobs; `docker-build.yml`: image build/push), README, `CONTRIBUTING.md`, `SECURITY.md`. **done.** Compose also offers an opt-in `mock` profile (`mock-embeddings` service running `scripts/mock-embeddings.mjs` from the app image, unpublished, non-root) for a no-setup trial with `EMBEDDING_API_URL=http://mock-embeddings:11435` — mock vectors are deterministic but meaningless, so semantic ranking is not representative. The app container exits `143` on `docker stop` by Next.js design (graceful close, then `128+SIGTERM`); see README "Operations".

## Testing & eval (spec §36, §37)

| Requirement | Status | Where | Notes |
|---|---|---|---|
| Test suites (auth/projects/indexing/search/webhooks/MCP) | done | `tests/*.test.ts`, `tests/integration/*.test.ts`, CI | Unit suite is hermetic (dummy env in `tests/setup.ts`); integration suite needs live PostgreSQL/Qdrant/Redis + mock embeddings and is gated on `RUN_INTEGRATION=1`. |
| Retrieval evaluation dataset + harness | done | `scripts/eval.ts`, `tests/fixtures/evals/sample.json` | recall@5/@10 + context hit rate against the fixture project; exits non-zero below the recall floor or on any failed question. `eval_question` table remains reserved/unused. With the deterministic mock embedder, semantic scores are not meaningful — use a real embedding endpoint for model comparisons. |

## Acceptance criteria (spec §41)

All implemented criteria hold in code. Criterion #22 (tests cover critical flows) now holds via the unit + integration suites and CI. Remaining spec intent not implemented: `reads_from`/`writes_to`/`routes_to` relationships (§11), searchable commit history (§27), and a provider-backed reranker beyond the deterministic seam (§16) — all recorded above as planned/missing rather than present.

## Known limitations (summary)

Single-operator trust model (no RBAC); first-user bootstrap leaves exactly one surviving account when signups race (post-commit cleanup in `src/lib/auth.ts`), but a racer committing first is indistinguishable from the operator and becomes that survivor, so bootstrap immediately and then set `SIGNUP_MODE=closed` (see `README.md` Known limitations); no email-verification flow (`emailVerified` stays false); name-based (unresolved) structural relationships; `simple`-config lexical search without stemming (punctuation-split identifier parts are indexed, camelCase compounds are not split); commit history stored but not searchable; `get_file` reconstruction is best-effort; embedding-model switches require a `reembed` run; the `text_pattern_ops` index must be preserved by hand in migrations (see `CONTRIBUTING.md`).
