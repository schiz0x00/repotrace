# Repotrace

Repotrace is a self-hosted code-intelligence platform. It clones Git repositories into isolated workspaces, indexes their files, symbols, and chunks in PostgreSQL and Qdrant, and serves hybrid semantic, lexical, and structural search over a REST API, an MCP server, and a web dashboard. A project is configuration and data in one shared instance — adding a repository does not require code changes.

## Architecture

```text
AI agent / dashboard ──▶ Next.js app (web UI + REST API + MCP server, /mcp)
                              │
                              ├──▶ PostgreSQL (metadata, lexical full-text index)
                              ├──▶ Qdrant (one vector collection per project)
                              └──▶ Redis + BullMQ queue ──▶ worker process
                                                                 │
                              Git sync ◀─────────────────────────┤
                              tree-sitter parsing                │
                              embedding provider (OpenAI-compatible /embeddings)
```

- **Web app** (`src/app`): dashboard, the REST API under `/api/v1/*`, Better Auth under `/api/auth/*`, and the MCP streamable-HTTP endpoint at `/mcp` (`src/app/mcp/route.ts`). HTTP handlers validate and authenticate requests and enqueue long-running work; read endpoints (search, health, metrics) query directly.
- **Worker** (`src/worker/index.ts`, `npm run worker`): runs indexing, sync, and project-deletion jobs from the BullMQ queue. PostgreSQL is the job source of truth; Redis carries queue mechanics and the worker heartbeat.
- **PostgreSQL**: projects, repositories, files, symbols, chunks (with a generated `tsvector` column for lexical search), commits, jobs, API keys, webhook deliveries, and metric events.
- **Qdrant**: one collection per project (`proj_<id>`), so project isolation for vectors is structural.
- **Embedding provider**: any OpenAI-compatible `POST /embeddings` endpoint, configured per project with environment defaults.

## Requirements

- Node.js `>=22` (see `engines` in `package.json`; `.nvmrc` pins Node 24 for development and CI, and the Docker image uses Node 24).
- Docker with Docker Compose v2 for the containerised setup, or:
- PostgreSQL, Qdrant, and Redis reachable from the app and worker, plus the `git` CLI (the worker shells out to it), for local development.
- An embedding endpoint speaking the OpenAI-compatible embeddings API (or the bundled deterministic mock for local development — its vectors are hash-derived, not semantic).

## Quickstart (Docker Compose)

```bash
cp .env.example .env
```

Then edit `.env` and set at least:

- `BETTER_AUTH_SECRET` — required, at least 32 characters: `openssl rand -base64 32`. The app refuses to start without it.
- `REPO_CREDENTIALS_KEY` — `openssl rand -base64 32`; required before any repository credential can be stored (encrypted at rest with AES-256-GCM).
- `POSTGRES_PASSWORD` — Compose-only variable for the database container. Required: Compose refuses to start without it. Generate URL-safe hex (`openssl rand -hex 24`), not base64: the value is interpolated into `DATABASE_URL`, where a base64 `/` would corrupt the URL.
- `EMBEDDING_API_URL`, `EMBEDDING_MODEL`, `EMBEDDING_DIMENSIONS` — an endpoint reachable **from inside the containers**. The example file ships the host-based mock values (`http://localhost:11435`, model `mock-embed-64`, 64 dimensions), but inside Compose `localhost` is the container itself, so those values cannot reach a mock (or anything else) on the Docker host. Two working paths:
  - **Real deployment:** point `EMBEDDING_API_URL` at a real OpenAI-compatible endpoint reachable from inside the containers, with matching model/dimensions. A server running on the Docker host (e.g. Ollama) is reached as `http://host.docker.internal:<port>/v1` — Compose maps `host.docker.internal` to the host gateway — and the host server must listen on a non-loopback interface for this to work (Ollama: `OLLAMA_HOST=0.0.0.0:11434`).
  - **No-setup trial:** keep the mock model/dimensions, set `EMBEDDING_API_URL=http://mock-embeddings:11435` in `.env`, and start the opt-in mock profile (below). Mock vectors are deterministic but meaningless (hash-derived), so semantic ranking under the mock is not representative — use the trial only to verify plumbing, not search quality.
- `BETTER_AUTH_URL` — the public URL of the instance (used for webhook URLs, password-reset links, cookie derivation, and the same-origin check). It must also be **reachable from inside the app container/process itself**: dashboard server components fetch the REST API at this origin (`src/components/dashboard/data.ts`, forwarding your session cookie, with a 30s timeout), so if the public hostname does not resolve and connect from inside the container — e.g. a proxy-only public `https://` name with no hairpin or split-horizon DNS — dashboard pages fail to load (error boundary, after up to ~30s) even though the API and MCP endpoint work fine for external clients. Make the name resolvable from the container (split-horizon DNS or a proxy that accepts loopback/hairpin connections, with a certificate valid for that name), rather than pointing `BETTER_AUTH_URL` at an internal address, which would also change cookie/`Secure` derivation and generated links.
- `NODE_ENV=production` for host-based server deployments (the example ships `development`); Compose containers always run production regardless of `.env`.

```bash
docker compose up -d
```

Compose builds one image for the app and the worker, starts PostgreSQL, Qdrant, and Redis (their ports bind to `127.0.0.1` only), then runs the one-shot `migrate` service (`prisma migrate deploy`). The app and worker start only after migrations succeed. The app is published on `127.0.0.1:3000` only — reach it from this host, or put a TLS reverse proxy in front (see `SECURITY.md`); drop the `127.0.0.1:` prefix in `docker-compose.yml` only if you intend direct network exposure.

For a **no-setup trial** instead of a real embedding endpoint, set these exact values in `.env` and start with the opt-in `mock` profile:

```bash
# in .env:
# EMBEDDING_API_URL=http://mock-embeddings:11435
# EMBEDDING_MODEL=mock-embed-64
# EMBEDDING_DIMENSIONS=64
docker compose --profile mock up -d
```

This adds a `mock-embeddings` container (the bundled `scripts/mock-embeddings.mjs`, shipped in the app image, listening on `0.0.0.0:11435` inside the Compose network only — it publishes no host port and runs as the image's non-root `nextjs` user). The app and worker reach it by its service name, `http://mock-embeddings:11435`. Remember: mock vectors are deterministic but meaningless, so anything that depends on semantic similarity (semantic/hybrid ranking quality) is not representative under the mock; lexical and symbol search still work.

Open `http://localhost:3000` and register the first account. With the default `SIGNUP_MODE=first-user`, registration is allowed only while no account exists; after you create the operator account, set `SIGNUP_MODE=closed` in `.env` and recreate the app service (`docker compose up -d app`) so the new environment is loaded — a plain container restart does not re-read `.env`. Then create a project (dashboard or API, below) and trigger indexing; watch progress on the Jobs page.

## Local development

```bash
cp .env.example .env        # set BETTER_AUTH_SECRET, REPO_CREDENTIALS_KEY, and POSTGRES_PASSWORD (openssl rand -hex 24); the last must match the password in DATABASE_URL for host-based dev
docker compose up -d postgres qdrant redis   # infrastructure only
npm install                  # postinstall runs `prisma generate`
npm run db:deploy            # apply migrations
npm run mock-embeddings      # optional: POST /embeddings on :11435, 64 dims (another terminal)
npm run dev                  # http://localhost:3000
npm run worker               # indexing worker (another terminal)
```

The generated Prisma client lives in `src/generated` and is **not** tracked in git; `npm install` regenerates it via the `postinstall` script (`prisma generate`). If you ever need to regenerate manually: `npm run db:generate`.

With the shipped `.env.example` values the app talks to the mock embedding server at `http://localhost:11435` with model `mock-embed-64` and 64 dimensions (host-based development only; for Compose use the real-endpoint or `--profile mock` trial paths in the Quickstart). Mock vectors are deterministic but meaningless, so semantic ranking is not representative under the mock. For a real provider, set `EMBEDDING_API_URL` (the provider appends `/embeddings`; do not include a trailing `/embeddings`), `EMBEDDING_MODEL`, and matching `EMBEDDING_DIMENSIONS` — e.g. Ollama: `http://localhost:11434/v1`, model `nomic-embed-text`, 768 dimensions.

## Environment variables

All configuration is validated at startup by `src/lib/env.ts`; the process refuses to start on invalid values. `.env.example` documents the same variables. Compose-only: `POSTGRES_PASSWORD` (above). In Compose, `DATABASE_URL`, `REDIS_URL`, and `QDRANT_URL` for the containers come from `docker-compose.yml` and override whatever `.env` contains for those three names.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `NODE_ENV` | no | `development` | `development` \| `test` \| `production`. Production denies `file://` repos by default and drops password-reset email instead of logging it. Compose containers always run with `production`. |
| `DATABASE_URL` | **yes** | — | PostgreSQL connection string. |
| `REDIS_URL` | no | `redis://localhost:6379` | BullMQ job queue. |
| `QDRANT_URL` | no | `http://localhost:6333` | Qdrant REST endpoint. |
| `QDRANT_API_KEY` | no | empty | Qdrant API key, when Qdrant auth is enabled. |
| `BETTER_AUTH_SECRET` | **yes** | — | Session signing secret, minimum 32 characters. `.env.example` placeholders are rejected at startup. Generate with `openssl rand -base64 32`. Also derives per-project webhook secrets. |
| `BETTER_AUTH_URL` | no | `http://localhost:3000` | Public base URL: webhook URLs, password-reset links, cookie derivation, same-origin check. Must also be reachable from inside the app container/process itself (dashboard server components fetch the API at this origin) — see the Quickstart. |
| `USE_SECURE_COOKIES` | no | derived | `true`/`false`; when unset, secure cookies follow `BETTER_AUTH_URL` being `https://`. |
| `SIGNUP_MODE` | no | `first-user` | `first-user` (register only while no account exists), `open` (anyone), `closed` (nobody). Set to `closed` after bootstrap. |
| `EMBEDDING_PROVIDER` | no | `openai-compatible` | Provider identifier recorded with per-project config. |
| `EMBEDDING_API_URL` | no | empty | Base URL of the OpenAI-compatible embeddings endpoint (`/embeddings` is appended). From inside Compose containers, a host-local server is reached at `http://host.docker.internal:<port>/v1` (it must listen on a non-loopback interface), or the bundled mock at `http://mock-embeddings:11435` with `docker compose --profile mock` (trial only — mock vectors are meaningless). |
| `EMBEDDING_API_KEY` | no | empty | Bearer token for the system-default endpoint. Never sent to a per-project endpoint that has its own key or a different URL. |
| `EMBEDDING_MODEL` | no | empty | System-default embedding model. |
| `EMBEDDING_DIMENSIONS` | no | `1024` | Vector dimensions; must match the model's output (1–8192). |
| `EMBEDDING_BATCH_SIZE` | no | `32` | Chunks per embedding request (1–512). |
| `EMBEDDING_VERSION` | no | `1` | System-default embedding version; vectors of other versions are ignored by search. |
| `EMBEDDING_TIMEOUT_MS` | no | `120000` | Per-request embedding timeout (minimum 1000, maximum 86400000 — 24h). |
| `EMBEDDING_MAX_RETRIES` | no | `3` | Retries for transient embedding failures (429/5xx/network/timeout), exponential backoff (0–10). |
| `GITHUB_WEBHOOK_SECRET` | no | empty | Global webhook secret for all projects. When set it takes precedence over per-project derived secrets. |
| `WORKSPACE_DIR` | no | `data/workspaces` | Directory holding per-project repository clones. |
| `WORKSPACE_RETENTION_DAYS` | no | `7` | Prune workspaces unused for this many days at the end of indexing runs (`0` disables). |
| `ALLOW_LOCAL_REPOS` | no | derived | Allow `file://` repository URLs. When unset: allowed outside production, denied in production. |
| `REPO_CREDENTIALS_KEY` | no* | empty | Base64-encoded 32-byte AES-256-GCM key for repository credentials and per-project embedding API keys at rest. *Required as soon as a credential is stored. |
| `SMTP_HOST` | no | empty | SMTP server for password-reset email. Unset: logged in development, dropped in production. |
| `SMTP_PORT` | no | `587` | SMTP port (465 enables implicit TLS). |
| `SMTP_USER` | no | empty | SMTP username. |
| `SMTP_PASS` | no | empty | SMTP password. |
| `SMTP_FROM` | no | `repotrace@localhost` | From address for password-reset mail. |
| `WORKER_CONCURRENCY` | no | `2` | Jobs a worker process runs in parallel (1–64). Scale by running more worker processes. |
| `JOB_MAX_ATTEMPTS` | no | `3` | BullMQ attempts per job (1–10). |
| `JOB_RETRY_BACKOFF_MS` | no | `5000` | Base exponential backoff for job retries. |
| `MAX_FILE_SIZE_BYTES` | no | `1000000` | Files larger than this are skipped during indexing. |
| `GIT_TIMEOUT_MS` | no | `3600000` | Hard bound on any single git subprocess (clone/fetch/diff), in milliseconds (minimum 1000, maximum 86400000 — 24h). Generous enough for a large first clone on a slow link. |
| `METRICS_RETENTION_DAYS` | no | `30` | Metric events and webhook deliveries older than this are pruned by worker maintenance (`0` disables). |

Per-project embedding settings (provider, URL, key, model, dimensions, batch size) can override these defaults per project.

## Authentication and trust model

There are two credential types, and no roles: every dashboard account can reach every project.

- **Session (dashboard login)** — an administrator. Better Auth email/password; password 8–128 characters. Cookies are `httpOnly`, `SameSite=Strict`, and `Secure` when the public URL is `https://` (or `USE_SECURE_COOKIES=true`). The dashboard layout and `src/proxy.ts` redirect unauthenticated page visits to `/login`.
- **API key** (`Authorization: Bearer rt_...`) — a machine credential; only its SHA-256 hash is stored, and the plaintext is shown once at creation. Created and revoked by a session (`POST`/`DELETE /api/v1/api-keys*`); API keys cannot manage other API keys.
  - **Unscoped key** (`projectId` null): an administrator for project operations — create/update/delete projects, trigger jobs — except the session-only endpoints (API-key management and the project webhook-secret endpoint).
  - **Project-scoped key**: read-only retrieval for its one project. Writes return `403 read_only_credential` — checked before project resolution, so a scoped-key write to *another* project also returns `403 read_only_credential`, not `404`. Reads of other projects return `404 project_not_found` (indistinguishable from missing, so scoped keys cannot probe project existence via reads). Job lists and metrics are forced to its project.
- **Registration**: governed by `SIGNUP_MODE` (above). With `first-user`, the first registered account becomes the operator and registration then closes by itself; concurrent signups racing the bootstrap window are reduced to a single surviving account by post-commit cleanup in `src/lib/auth.ts` (see "Known limitations" for the exact guarantee).
- **Auth rate limiting**: Better Auth's built-in limiter is left at its defaults (no `rateLimit` is configured in `src/lib/auth.ts`): enabled only when `NODE_ENV=production` (the Docker image and Compose force production; host development runs unlimited), it allows 100 requests per 10 seconds per client IP + path generally, 3 per 10 seconds on sign-in/sign-up/change-password/change-email paths, and 3 per 60 seconds on password-reset request paths, answering `429` with `X-Retry-After` when exceeded. The client IP is resolved from `X-Forwarded-For` only: a single trusted value is honoured, while a multi-value chain (or no header) resolves to no IP and all such clients share one bucket per path — so a reverse proxy in front must forward a correct single client IP (or `trustedProxies`/`ipAddressHeaders` must be configured, which Repotrace does not do). Counters are in-memory per app process (no secondary storage is configured): they reset on restart and are **not** shared between replicas, so running more than one app replica multiplies the effective limit — enforce limits at the proxy instead, or run a single app replica.
- **`ALLOW_LOCAL_REPOS`**: when enabled, anyone who can create a project can index any Git repository readable by the worker process via `file://`. Keep it off on any instance others can reach.
- **Same-origin rule for cookie writes**: a state-changing request authenticated by session cookie must have an `Origin` that matches `BETTER_AUTH_URL`, the request URL's origin, or the `Host` header (`X-Forwarded-Host` when a proxy sets one); otherwise `403 cross_origin_forbidden`. Requests without an `Origin` header (curl, server-to-server) are not treated as browser CSRF and are allowed. API-key requests are not subject to this rule.

Errors use `{ "error": { "code", "message", "details"? } }`. Validation failures are `400 validation_error` (with per-field `details`); malformed JSON is `400 invalid_json`; unknown failures are an opaque `500 internal_error`.

## REST API

Base path `/api/v1`. "Admin" = session or unscoped API key. "Scoped" = any principal that can reach the project (session, unscoped key, or the project's own scoped key); writes additionally require admin.

| Method | Path | Credential | Purpose |
|---|---|---|---|
| `GET` | `/api/v1/health` | none (full checks with any principal) | Anonymous: `{status}` only, 200 healthy / 503 degraded (PostgreSQL + Qdrant + queue). Sessions and unscoped keys: full check payload (error strings, versions, embedding probe), always HTTP 200. Project-scoped keys: statuses/counts only — `checks.*` carry no `error` strings and no Qdrant `version`. |
| `GET` | `/api/v1/projects` | principal (scoped key: own project only) | List projects; `?includeStats=true` adds per-project counts. |
| `POST` | `/api/v1/projects` | admin | Create project + repository. Accepts `http://`/`https://`, `ssh://`, scp-style `git@host:path`, `github.com/owner/repo` shorthand, and `file://` (when allowed). Credentials in the URL are rejected; use the `credentials` field. Optional `excludePatterns` (see [Indexing behaviour](#indexing-behaviour)). |
| `GET` | `/api/v1/projects/:idOrSlug` | scoped | Project detail. |
| `PATCH` | `/api/v1/projects/:idOrSlug` | admin, scoped | Update name, description, branch, URL, credentials, exclude patterns, or per-project embedding config. Changing embedding model/dimensions bumps the embedding version. `excludePatterns` replaces the whole list (`[]` clears it); a changed list queues an `initial_index` job, returned as `indexJobId` next to `project` (otherwise `null`). |
| `DELETE` | `/api/v1/projects/:idOrSlug` | admin, scoped | Enqueues asynchronous teardown (vectors, workspace, rows); responds `{deleted: true, jobQueued: true}`. |
| `GET` | `/api/v1/projects/:idOrSlug/files` | scoped | Paginated files (`path`, `status`, `language`, `page`, `pageSize`). |
| `GET` | `/api/v1/projects/:idOrSlug/stats` | scoped | Counts (files, symbols, chunks, commits, failed files + samples, jobs, languages). |
| `GET` | `/api/v1/projects/:idOrSlug/index-status` | scoped | Counts, vector count (current embedding version; `null` if Qdrant unreachable), failed files, active/last job, effective embedding config. |
| `GET` | `/api/v1/projects/:idOrSlug/search` | scoped | `q` (required), `mode=hybrid\|lexical\|semantic\|symbol`, `limit` (max 50), `chunkTypes`, `languages`. |
| `POST` | `/api/v1/projects/:idOrSlug/search/context` | scoped | `{query, limit?}` → context bundle (symbols, related symbols, tests, docs, relationships). |
| `GET` | `/api/v1/projects/:idOrSlug/symbols` | scoped | Symbol search (`q`, `kind`, `language`, `limit`). |
| `GET` | `/api/v1/projects/:idOrSlug/symbols/:name/references` | scoped | Symbols that call/import/extend/implement `:name`. |
| `GET` | `/api/v1/projects/:idOrSlug/symbols/:name/dependencies` | scoped | What `:name` calls/imports/extends/implements. |
| `GET` | `/api/v1/projects/:idOrSlug/tests` | scoped | Test files (`?symbol=` filters by content mention). |
| `POST` | `/api/v1/projects/:idOrSlug/reindex` | admin, scoped | `{type: initial\|incremental\|full\|reembed}` (default `incremental`) → `202 {jobId, type}`. |
| `POST` | `/api/v1/projects/:idOrSlug/sync` | admin, scoped | Enqueue a repository sync → `202 {jobId}`. |
| `GET` | `/api/v1/projects/:idOrSlug/webhook` | **session only** | Webhook URL, signing secret, and secret source for the project. Never served to API keys. |
| `GET` | `/api/v1/search` | scoped | Cross-project form of project search: `project` (id or slug) plus the search parameters. |
| `POST` | `/api/v1/search/context` | scoped | `{project, query, limit?}` → context bundle. |
| `GET` | `/api/v1/jobs` | principal (scoped key forced to its project) | Job list (`project` id or slug, `status`, `type`, `limit`); for non-scoped callers an unknown project is a 404. A project-scoped key ignores the `project` parameter entirely (it is not even resolved), so it always gets its own project's jobs with HTTP 200 — no existence oracle. |
| `GET` | `/api/v1/jobs/:id` | principal (visible jobs only) | Job detail, including the stored result on completion. |
| `POST` | `/api/v1/jobs/:id/cancel` | admin (visible jobs only) | Cooperative cancellation; returns the job's actual status. |
| `POST` | `/api/v1/jobs/:id/retry` | admin (visible jobs only) | Re-enqueue a failed/cancelled job; returns the job's actual status. |
| `GET` | `/api/v1/metrics` | principal (scoped key: own project only) | Metric summaries (`?hours=1..720`, default 24), job status counts for the window, and current queue counts. |
| `GET` | `/api/v1/api-keys` | **session only** | List key metadata (never secrets). |
| `POST` | `/api/v1/api-keys` | **session only** | Create a key: `{name, projectId?}` (id or slug; omit/null for unscoped). Plaintext returned once. |
| `DELETE` | `/api/v1/api-keys/:id` | **session only** | Revoke a key (idempotent). |
| `POST` | `/api/v1/webhooks/github` | HMAC signature | GitHub push → incremental index job. Also served at the legacy `/api/webhooks/github`. |
| `GET`/`POST` | `/mcp` | API key only (sessions rejected with 403) | MCP streamable-HTTP endpoint. |

Authentication itself (sign-up, sign-in, sign-out, password reset) is handled by Better Auth at `/api/auth/*`.

Create a project and start indexing:

```bash
curl -s -X POST http://localhost:3000/api/v1/projects \
  -H "Authorization: Bearer rt_<unscoped-api-key>" \
  -H "Content-Type: application/json" \
  -d '{"name":"order-service","repoUrl":"https://github.com/owner/order-service","defaultBranch":"main"}'
# 201 -> {"project":{"id":"...","slug":"order-service","status":"created","embedding":{...},"repository":{...}}}

curl -s -X POST http://localhost:3000/api/v1/projects/order-service/reindex \
  -H "Authorization: Bearer rt_<unscoped-api-key>" \
  -H "Content-Type: application/json" \
  -d '{"type":"initial"}'
# 202 -> {"jobId":"...","type":"initial_index"}
```

Search:

```bash
curl -s "http://localhost:3000/api/v1/projects/order-service/search?q=how+does+order+expiry+work&limit=5" \
  -H "Authorization: Bearer rt_<api-key>"
# -> {"mode":"hybrid","query":"...","project":{"id":"...","slug":"order-service","name":"..."},
#     "items":[{"path":"src/orders/service.ts","startLine":142,"endLine":188,"symbol":"OrderService.cancelOrder",
#               "chunkType":"code","score":0.91,"hybridScore":1.23,"provenance":["vector","lexical"], ...}],
#     "sources":{"vector":3,"lexical":4,"symbol":1},"warnings":[],"tookMs":42}
```

## MCP

Endpoint: `/mcp` (streamable HTTP over POST, stateless; a GET returns server info). Authentication is by API key only (`Authorization: Bearer rt_...`); dashboard sessions are rejected. Project-scoped keys are locked to their project (the `project` argument may be omitted, and must match if given); unscoped keys must pass `project` (id or slug) on every project-scoped tool. The dashboard's **Install** page (`/install`) generates a ready-to-paste client configuration.

Tools:

| Tool | Purpose |
|---|---|
| `list_projects` | Projects visible to this credential, with slug and status. |
| `search_code` | Hybrid/lexical/semantic/symbol search returning ranked chunks; `mode` and `chunkTypes` filters available. |
| `search_docs` | Search documentation chunks only. |
| `find_symbol` | Symbol by exact or partial name, with definition location and structural metadata. |
| `find_references` | Symbols that call, import, extend, or implement the given symbol. |
| `find_dependencies` | What a symbol calls, imports, extends, or implements. |
| `find_tests` | Test files covering a symbol or topic. |
| `get_file` | Indexed content of a file (reconstructed from chunks; may not be byte-identical), optionally a line range, capped at 60,000 characters. |
| `get_project` | Project metadata, repository state, and counts. |
| `get_index_status` | Indexing status: progress, embedding model/version, vector count. |
| `get_context` | Curated context bundle for a question: relevant symbols with code, related symbols, tests, docs, and relationships. |

Example client configuration (for clients that accept remote MCP servers):

```json
{
  "mcpServers": {
    "repotrace": {
      "url": "http://localhost:3000/mcp",
      "headers": { "Authorization": "Bearer rt_<your-api-key>" }
    }
  }
}
```

## Indexing behaviour

- **Sync**: blobless clone (`--filter=blob:none`, single branch) into `WORKSPACE_DIR/<projectId>`; later syncs fetch and check out the branch tip. Workspaces are disposable — PostgreSQL and Qdrant hold the index — and stale ones are pruned after `WORKSPACE_RETENTION_DAYS`. An empty repository (no commits on the branch) indexes successfully to zero files.
- **AST languages** (tree-sitter symbol extraction): TypeScript `.ts/.mts/.cts`, TSX `.tsx`, JavaScript `.js/.mjs/.cjs/.jsx`, Python `.py`, Go `.go`, Rust `.rs`, Java `.java`, C `.c/.h`, C++ `.cc/.cpp/.cxx/.hpp/.hh/.hxx`, C# `.cs`, PHP `.php`, Ruby `.rb`, Bash `.sh/.bash/.zsh`. One chunk per declaration (capped at 150 lines / 24,000 chars) plus gap blocks between declarations; a file-level module symbol carries top-level calls/imports. Symbols record `calls`, `imports`, `extends`, and `implements`.
- **Fallback languages**: JSON, CSS/SCSS/Sass/Less, HTML/Vue/Svelte, YAML, TOML, SQL, Dockerfile, Makefile, and any other text file are block-chunked (no symbols, except Markdown, which is split into sections by heading). A missing grammar or malformed file never aborts a job: parsing falls back to block chunking and the parse note is stored on the file row.
- **Skipped entirely**: `.git`, `node_modules`, `dist`, `build`, `target`, `.next`, `vendor`, `.venv`/`venv`, `__pycache__`, `.cache`, `coverage`, `.pytest_cache`, `bower_components`, `.terraform`, `Pods`, `.gradle`, `.idea`, `.vscode`; binaries, archives, media, lockfiles, and minified bundles by extension; symlinks and non-regular files; empty files; files over `MAX_FILE_SIZE_BYTES`; non-UTF-8 content.
- **Excluded paths**: each project can list patterns (`excludePatterns`, or **Settings → Excluded paths**) that apply on top of the rules above. Matching files are not read, parsed, embedded or stored by any index mode.
  - Patterns are case-sensitive, use `/`, and start at the repository root: `*.ts` matches only root files, `**/*.ts` matches at any depth, the root included.
  - `*` matches within one path segment, `?` one character other than `/`, and `**` as a whole segment zero or more segments. Every other character is literal (`src/app/[slug]/page.tsx` works as written).
  - A pattern that matches a folder excludes everything below it: `docs/archive`, `docs/archive/` and `docs/archive/**` are equivalent for the folder's contents.
  - Negation (`!`), backslashes, `.`/`..` segments and `**` as part of a segment are rejected. At most 100 patterns of 500 characters each.
  - Changing the list queues an `initial_index` job that removes newly excluded files and indexes re-included ones, without re-embedding unchanged files.
  - Limits: excluded files cannot be opened with `get_file`; the clone in the workspace still contains them; and a job already running when the list changes finishes under the old list, so it may still send those files to the embedding provider before the follow-up job removes them.
- **Incremental vs full**: `initial`/`incremental` skip files whose SHA-256 content hash is unchanged (and previously failed files are retried). Incremental runs diff the last indexed commit against HEAD when ancestry holds, otherwise fall back to a full scan. Deleted files are removed from PostgreSQL and Qdrant. `full` reprocesses everything and may recreate the Qdrant collection if dimensions changed; `reembed` additionally deletes vectors of other embedding versions. Commit metadata (SHA, message, author, timestamp) is recorded for the indexed range but is not searchable.
- **Failure semantics**: a per-file failure (e.g. embedding error) marks that file `failed` with the error and the job continues; failed files are retried on the next incremental run. If *every* file fails, the job fails so it is retried as a job. Jobs are idempotent (content-hash based), retried with exponential backoff (`JOB_MAX_ATTEMPTS`), and at most one job per project runs at a time across all workers. Configuration errors that retries cannot fix — embedding provider not configured, Qdrant dimension mismatch on an incremental job — fail the job permanently instead of retrying.
- **Embedding changes**: changing a project's embedding model or dimensions (via `PATCH`) automatically increments its embedding version, and search only considers vectors of the current version. Run a `reembed` job to rebuild the index under the new model. Changing only the environment defaults does not bump any project's version — bump `EMBEDDING_VERSION` (or set per-project values) and reembed, otherwise incremental jobs fail with a dimension mismatch. Embedding requests are batched and retried on transient errors; request bodies are never logged.

## GitHub webhook

- **URL**: from the project's webhook settings (`GET /api/v1/projects/:idOrSlug/webhook`, session only) — `BETTER_AUTH_URL + /api/v1/webhooks/github`. The legacy path `/api/webhooks/github` is also served. Configure the GitHub webhook with content type `application/json`.
- **Secret precedence**: if `GITHUB_WEBHOOK_SECRET` is set it is the secret for all projects; otherwise each project has a derived secret (HMAC of `BETTER_AUTH_SECRET` and the project id) shown in its dashboard settings. Signatures are `X-Hub-Signature-256` (HMAC-SHA256 over the raw body, 5 MiB body cap). Rotating `BETTER_AUTH_SECRET` changes derived secrets.
- **Events**: `push` enqueues a debounced (2s) `incremental_index` job for each project tracking that repository on the pushed branch. `ping` answers `pong`; other events, branch deletions, and pushes to untracked branches are recorded as ignored. Deliveries are deduplicated by `X-GitHub-Delivery`. Nothing is recorded and no job is enqueued until a signature verifies for a matching project; failures answer `401 invalid_signature` without revealing whether the repository matched.

## Search modes

All modes are project-scoped and support `chunkTypes` (`code`, `test`, `documentation`, `configuration`) and `languages` filters where applicable; queries are capped at 2,000 characters and `limit` at 50.

- `hybrid` (default): semantic + lexical + symbol-name retrieval merged with reciprocal-rank fusion and a deterministic reranker; every item carries `provenance` (`vector`/`lexical`/`symbol`). If the embedding leg is unavailable, results degrade to lexical+symbol with an entry in `warnings`.
- `lexical`: PostgreSQL full-text search (`simple` configuration — identifier-oriented, no stemming) over chunk content; query terms are OR-ed, so natural-language questions match chunks containing any of their words. The indexed `tsvector` also contains a punctuation-split copy of the content, so the term `cancelOrder` matches call sites written as `svc.cancelOrder` (the `simple` parser alone would tokenise that as the single lexeme `svc.cancelorder`).
- `semantic`: embeds the query and searches Qdrant, restricted to the project's current embedding version. Explicitly requesting this mode when no embedding provider is configured (or it fails) is a `503 semantic_unavailable`, not a degraded result.
- `symbol`: exact/prefix/substring/full-text search over symbol names.
- Context bundles (`POST .../search/context`, MCP `get_context`): hybrid results curated into top symbols with code, related symbols, tests, documentation, and relationships — the recommended retrieval shape for agents.

## Operations

- **Health**: `GET /api/v1/health`. Anonymous callers (Docker healthchecks, load balancers) receive only `{ "status": "healthy" | "degraded" }` with HTTP 200/503, based on PostgreSQL, Qdrant, and queue reachability — no embedding call is made. Sessions and unscoped keys additionally receive the full per-check detail (error strings, versions, a live embedding probe, repository sync failures, and worker heartbeat) with HTTP 200; project-scoped keys receive the same shapes reduced to statuses/counts only (no `error` strings, no Qdrant `version`). Read `checks`/`status` for readiness.
- **Metrics**: `GET /api/v1/metrics?hours=N` (1–720, default 24) returns summaries (count/sum/avg/min/p95) for embedding latency/failures, Qdrant latency, search latency, indexing duration, and job failures, plus job counts created in the window and current queued/running counts. The worker additionally records a global `queue_depth` sample every 60s whenever Redis is reachable (the unreachable sentinel is never recorded), so `queue_depth` summaries are available alongside the live counts; project-scoped summaries exclude it because the samples carry no project. Worker maintenance runs every 6 hours and prunes metric events and webhook deliveries older than `METRICS_RETENTION_DAYS`.
- **Worker heartbeat**: each worker refreshes a Redis key with a 60s TTL every 20s; the health endpoint reports `workers.alive` and the last heartbeat. A missing heartbeat means no worker is processing jobs.
- **Orphaned queued jobs**: a crash between writing the PostgreSQL job row and enqueuing it in Redis would otherwise strand the job `queued` forever, so each worker reconciles at startup and every 60s — `queued` rows older than 60s with no BullMQ job are re-enqueued (at most 100 per pass).
- **Worker shutdown**: on `SIGINT`/`SIGTERM` the worker stops fetching new jobs and drains active ones for up to 30s (Compose gives the worker service 45s to exit); a second signal forces immediate exit. Jobs still running at the deadline are left `running` and recovered as stalled on the next start.
- **App container exit code on stop**: `docker stop` on the app service exits with code `143`, not `0`. This is expected, not a crash: Next.js's production server installs its own `SIGTERM` handler that closes the HTTP server and Next server gracefully and then deliberately exits with `128 + 15` (`process.exit(143)` in `start-server`), so the process reports as signal-terminated. Do not set `NEXT_MANUAL_SIG_HANDLE` to "fix" it — that disables Next's graceful-close handler entirely. The worker, by contrast, exits `0` because it installs its own handler.
- **Backups**: back up the PostgreSQL volume (`pg_dump`) and the Qdrant volume (or use Qdrant snapshots) together. Redis holds only queue mechanics — PostgreSQL job rows remain authoritative, but queued BullMQ jobs themselves live only in Redis (the Compose `redisdata` volume persists them across restarts, yet they are not part of a PostgreSQL backup). Workspaces (in the `appdata` volume) are re-clonable and need no backup. If you restore PostgreSQL without Qdrant, run a `full` reindex per project to rebuild vectors.
- **Upgrading**: pull the new revision, rebuild (`docker compose up -d --build`), and let the `migrate` service apply migrations before app and worker start; for host-based installs run `npm install` (regenerates the Prisma client) and `npm run db:deploy`. Changing the embedding model or dimensions is an upgrade-time decision — see "Embedding changes" above.

## Testing and evaluation

```bash
npm test                    # unit tests (hermetic: no services, no .env needed)
npm run check               # typecheck + lint + unit tests
npm run test:integration    # needs PostgreSQL, Qdrant, Redis, migrations, and the mock embedding server
npm run eval                # offline retrieval evaluation against an indexed instance
```

Integration tests (`tests/integration/`) run against live services: start the infrastructure (`docker compose up -d postgres qdrant redis`), apply migrations (`npm run db:deploy`), start `npm run mock-embeddings`, then run the command. In CI (`.github/workflows/ci.yml`) a `check` job runs typecheck, lint, and unit tests, and an `integration` job provides the services and runs the integration suite. Test fixtures (a small fixture repository and eval questions) live under `tests/fixtures/`.

The eval harness (`scripts/eval.ts`) replays questions from `tests/fixtures/evals/*.json` against the same search the API serves and reports file/symbol recall@5 and recall@10 plus a context-bundle hit rate, exiting non-zero if aggregate file recall@10 falls below `--floor` (default 0.5) or any question fails to run:

```bash
npm run eval                              # all questions
npm run eval -- --project order-service   # one project slug
npm run eval -- --limit 20 --json         # wider retrieval, machine-readable report
```

## Troubleshooting

- **`Invalid environment configuration: ...`** — startup validation (`src/lib/env.ts`) failed, e.g. `DATABASE_URL` missing, `BETTER_AUTH_SECRET` shorter than 32 characters or still a placeholder, or `REPO_CREDENTIALS_KEY` not a base64-encoded 32-byte key. Fix `.env` and restart.
- **"Registration is disabled on this instance"** — `SIGNUP_MODE=closed`, or `first-user` after the first account exists. The operator account is the first one registered; there is no other bootstrap path.
- **Jobs stay `queued`, `workers.alive` is `false`** — no worker is running (`npm run worker`, or the Compose `worker` service) or Redis is unreachable. Enqueueing while Redis is down fails with `503 queue_unavailable`.
- **Job fails permanently with "Embedding provider is not configured"** — `EMBEDDING_API_URL`/`EMBEDDING_MODEL` (or the per-project equivalents) are empty. Set them, then retry the job; retries cannot fix this class of error.
- **Files marked `failed` with "Embedding dimension mismatch: expected N, got M"** — `EMBEDDING_DIMENSIONS` does not match the model, or the model changed. Correct the configuration and run a `full` or `reembed` job. If every file fails this way the job itself fails.
- **Incremental job fails after a model/dimensions change** — the existing Qdrant collection has different dimensions. Run `reembed` (or `full`), which may recreate the collection; incremental jobs refuse to mix dimensions.
- **`local_repos_disabled` / clone failures** — `file://` URLs are denied when `ALLOW_LOCAL_REPOS` is off (and by default in production). Clone/sync errors are stored on the repository row (`syncError`, surfaced via `GET .../projects/:idOrSlug`) and fail the job with the git error.
- **Webhook returns `401 invalid_signature`** — the GitHub secret does not match the project's effective secret (environment secret takes precedence over the per-project one), the payload was not `application/json`, or no project tracks that repository. Compare against the secret shown in the project's webhook settings.
- **`401` / `403` / `404` surprises with API keys** — a project-scoped key is read-only (`403 read_only_credential` on writes, checked before project resolution, so writes to other projects are also `403`, not `404`) and reads of other projects return `404 project_not_found` by design; API-key management endpoints require a dashboard session (`403 session_required`).

## Known limitations

- **First-user bootstrap guarantee (and its limit)**: the pre-signup `first-user` check is advisory only — racing signups on an empty database can all pass it, because Better Auth commits each signup through its adapter while the count is read elsewhere. A post-commit `create.after` cleanup in `src/lib/auth.ts` then enforces a single survivor: it keeps the earliest account by `(createdAt, id)`, deletes the rest (sessions/accounts cascade), and rejects each deleted signup with `403`; the last racer to commit runs its cleanup against the full set, so under normal operation exactly one account survives concurrent bootstrap signups (covered by the concurrent-signup integration test in `tests/integration/auth.test.ts`). What this cannot do is distinguish a racer that commits *first* from the operator's own bootstrap — that racer becomes the one surviving full-access account. So still bootstrap immediately after first deploy (ideally before the instance is reachable by strangers), then set `SIGNUP_MODE=closed`. There is likewise **no email-verification flow**: `emailVerified` stays `false` for every account, so a registered email address is not proof of ownership — password reset (when SMTP is configured) is the only email-based flow.
- **Single-operator trust model**: every dashboard account is a full administrator over all projects. There are no roles, organizations, OAuth/SSO, or per-user project permissions. Registration must not be left `open` on a reachable instance.
- **Name-based structure**: relationships (`calls`, `imports`, `extends`, `implements`) are extracted from syntax, not resolved semantically. Dynamic dispatch, re-exports, and cross-language calls can be missed or over-matched. `reads_from`/`writes_to`/`routes_to` relationships are not implemented (see `docs/spec.md`).
- **Lexical search** uses PostgreSQL's `simple` text-search configuration: no stemming or stopword handling, tuned for identifiers rather than prose. Identifier parts split on punctuation are indexed too (so `cancelOrder` matches `svc.cancelOrder`), but camelCase compounds are not split (`cancelOrder` does not match `cancelorders` or the separate words `cancel` + `order` as one term).
- **Commit history** is stored (SHA, message, author, timestamp) but is not searchable.
- **`get_file` reconstruction** is best-effort from indexed chunks and may not be byte-identical to the source file.
- **Provider labels are not integrations**: `github`/`gitlab`/`bitbucket`/`generic` only describe how the repository URL is interpreted; cloning is plain `git` over https/ssh/`file://`.
- **Embedding lock-in per index**: vectors from different models are never mixed; switching models requires a `reembed` run, and old-version vectors are only purged by that run.
- The `eval_question` table is reserved for a future eval UI; the eval harness reads JSON files.

## Project layout

```text
src/
  app/
    api/v1/…          REST API (projects, search, jobs, api-keys, webhooks, metrics, health)
    api/auth/…        Better Auth handlers
    mcp/              MCP streamable-HTTP transport
    (dashboard)/      overview, projects (+ detail tabs), search, jobs, embeddings, health, install, settings
    (auth)/           login, signup, forgot/reset password
  lib/
    search/           hybrid, lexical, semantic, structural search + context bundles
    indexing/         pipeline, tree-sitter parser, language registry
    embedding/        OpenAI-compatible provider (batching, retries)
    git/              git CLI wrapper + workspaces
    github/           webhook signature validation
    jobs/             BullMQ queue
    mcp/              MCP tool registry
    projects/         project lifecycle
  worker/             BullMQ worker (indexing, sync, delete jobs)
  components/         shadcn/ui components + dashboard widgets
scripts/              eval harness, mock embedding server
tests/                unit tests, tests/integration/, tests/fixtures/ (fixture repo + eval questions)
prisma/               schema + migrations
docs/                 spec.md (design intent), status.md (implementation status)
```

## License

Repotrace is licensed under the GNU Affero General Public License v3 (SPDX: `AGPL-3.0-only`); see `LICENSE`. In practical terms: you may run, copy, and modify Repotrace freely, including for commercial purposes. If you modify Repotrace and let users interact with the modified version over a network (for example, hosting it as a service), AGPLv3 requires you to offer those users access to the corresponding source code of the modified version. Unmodified copies may be redistributed under the same terms.
