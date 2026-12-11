# Security policy

## Supported versions

Only the latest `main` is supported. Repotrace is self-hosted software in `0.x` development: run a current revision, and apply updates by pulling and re-running `docker compose up -d --build` (migrations run automatically via the `migrate` service), or `npm install && npm run db:deploy` for host-based installs.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's private vulnerability reporting (the repository's **Security** tab → **Report a vulnerability**) or by opening a security advisory on the repository. Do not open a public issue and do not attach proof-of-concept exploits to public pages. There is no monitored security email address for this project.

Include, where possible: affected revision/commit, components involved (dashboard, REST API, MCP, worker, webhook), steps to reproduce, and the impact you observed. Reports are handled on a best-effort basis by the maintainers.

## Deployment hardening checklist

Drawn from the shipped configuration (`src/lib/env.ts`, `docker-compose.yml`, `Dockerfile`):

- **Secrets**: set a real `BETTER_AUTH_SECRET` (≥32 chars, `openssl rand -base64 32`) — the app refuses to start with the example placeholder. Set `REPO_CREDENTIALS_KEY` before storing any repository credential. Set `POSTGRES_PASSWORD` to a real secret — Compose refuses to start without one rather than defaulting. Generate it as hex (`openssl rand -hex 24`): it is interpolated into `DATABASE_URL`, where base64's `/` would corrupt the URL (and quietly fail startup in confusing ways).
- **Registration**: immediately after creating the first (operator) account, set `SIGNUP_MODE=closed`. The `first-user` check is not atomic (see "Known limitations" in `README.md`), so the bootstrap window must be as short as possible and the instance should not be reachable by strangers during it. Every dashboard account is a full administrator over all projects; never leave `SIGNUP_MODE=open` on a reachable instance.
- **Local repositories**: keep `ALLOW_LOCAL_REPOS=false` (or unset with `NODE_ENV=production`). When enabled, anyone able to create a project can index any Git repository the worker process can read via `file://`.
- **Production mode**: set `NODE_ENV=production` for server deployments. Password-reset links are then sent only via SMTP and never written to logs; without SMTP they are dropped, so configure `SMTP_HOST` if you need password reset.
- **TLS / reverse proxy**: terminate HTTPS in front of the app and set `BETTER_AUTH_URL` to the public `https://` URL (cookies then default to `Secure`). The app itself serves plain HTTP on port 3000, and the shipped Compose file publishes it on `127.0.0.1` only so a same-host proxy is the intended path in. Only drop that loopback bind if a proxy/firewall still governs access — never expose the plain-HTTP port (with `first-user` bootstrap still open) directly to a network you do not control.
- **Security headers / Content-Security-Policy**: the app itself sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, and a minimal `Permissions-Policy` (camera/microphone/geolocation/payment/usb denied); when `BETTER_AUTH_URL` is `https://` it also sends `Strict-Transport-Security`. It ships no CSP header — set a `Content-Security-Policy` at your reverse proxy (allow `self` for scripts/styles/connect; the dashboard is a same-origin SPA with no third-party assets).
- **Do not expose the data services**: PostgreSQL, Qdrant, and Redis must not be reachable from untrusted networks. The shipped Compose file binds them to `127.0.0.1`; if you change that, add authentication/firewalls first — shipped Qdrant/Redis have no built-in credentials configured. The worker needs outbound access to Git hosts and your embedding endpoint.
- **Embedding provider**: treat it as an external processor of your source code. Configure it explicitly per project, use its API key only where intended (per-project endpoints never receive the system-wide key), and prefer providers/regions whose retention terms you accept.
- **API keys**: create project-scoped keys for agents that only need retrieval. Scoped keys are read-only and locked to one project; unscoped keys are administrators (except for API-key management, which is session-only). Revoke keys you no longer use.
- **Container user**: the image runs as the unprivileged `nextjs` user; keep it that way. Cloned workspaces live in the `appdata` volume — treat its contents as sensitive source code.
