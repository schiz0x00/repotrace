import { authenticateRequest, canAccessProject, isAdmin, type Principal, type SessionPrincipal } from "@/lib/authn";
import { env } from "@/lib/env";
import { forbidden, notFound, unauthorized } from "@/lib/errors";
import { requireProjectByIdOrSlug } from "@/lib/projects/service";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Cookie-authenticated state changes must originate from the app itself.
 * SameSite=Strict already blocks cross-site cookies; this is defence in depth
 * for browsers or proxies that do not honour it. Requests without an Origin
 * header (curl, server-to-server) are not browser CSRF vectors.
 */
function assertSameOrigin(request: Request): void {
  if (SAFE_METHODS.has(request.method)) return;
  const origin = request.headers.get("origin");
  if (!origin) return;
  const allowed = new Set([new URL(env().BETTER_AUTH_URL).origin, new URL(request.url).origin]);
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  let originHost: string | null = null;
  try {
    originHost = new URL(origin).host;
  } catch {
    // Malformed Origin: falls through to the rejection below.
  }
  if (allowed.has(origin) || (originHost !== null && originHost === host)) return;
  throw forbidden("cross_origin_forbidden", "Cross-origin requests cannot use a session cookie");
}

/**
 * Authenticates an API v1 request and returns the principal (session or API
 * key). Endpoints may be reached by the dashboard (session cookie) or by
 * machine clients (Bearer API key).
 */
export async function requirePrincipal(request: Request): Promise<Principal> {
  const principal = await authenticateRequest(request);
  if (!principal) {
    throw unauthorized(
      "authentication_required",
      "Authenticate with a session cookie or an API key (Authorization: Bearer rt_...)",
    );
  }
  if (principal.type === "session") assertSameOrigin(request);
  return principal;
}

/** Requires a principal allowed to change state (session or unscoped key). */
export async function requireAdmin(request: Request): Promise<Principal> {
  const principal = await requirePrincipal(request);
  if (!isAdmin(principal)) {
    throw forbidden("read_only_credential", "Project-scoped API keys are read-only");
  }
  return principal;
}

/** Requires a dashboard session (API-key and secret management). */
export async function requireSession(request: Request): Promise<SessionPrincipal> {
  const principal = await requirePrincipal(request);
  if (principal.type !== "session") {
    throw forbidden("session_required", "This endpoint requires a dashboard session");
  }
  return principal;
}

/**
 * Resolves a project for the caller, enforcing project isolation. A project
 * the credential cannot reach is reported exactly like a missing one, so
 * scoped keys cannot probe which slugs exist. Pass `write` for endpoints that
 * change state.
 */
export async function requireScopedProject(
  request: Request,
  idOrSlug: string,
  opts: { write?: boolean } = {},
) {
  const principal = opts.write ? await requireAdmin(request) : await requirePrincipal(request);
  const project = await requireProjectByIdOrSlug(idOrSlug);
  if (!canAccessProject(principal, project.id)) {
    throw notFound("project_not_found", "Project not found");
  }
  return { principal, project };
}
