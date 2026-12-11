import { auth } from "@/lib/auth";
import { API_KEY_PREFIX, API_KEY_PREFIX_LENGTH, verifyApiKey } from "@/lib/api-keys";
import { forbidden, unauthorized } from "@/lib/errors";
import { prisma } from "@/lib/prisma";

export interface ApiKeyPrincipal {
  type: "api_key";
  apiKeyId: string;
  /** null = unscoped (operator-level) key; otherwise locked to one project. */
  projectId: string | null;
}

export interface SessionPrincipal {
  type: "session";
  userId: string;
}

export type Principal = ApiKeyPrincipal | SessionPrincipal;

/** `lastUsedAt` is informational; refresh it at most this often per key. */
const LAST_USED_REFRESH_MS = 60_000;

/**
 * Authenticates a request through either:
 *  1. `Authorization: Bearer rt_...` — machine/agent credential (hashed at rest)
 *  2. Better Auth session cookie — human dashboard user
 *
 * Returns null when the request carries no credentials; throws 401 when it
 * carries an invalid API key.
 */
export async function authenticateRequest(request: Request): Promise<Principal | null> {
  const header = request.headers.get("authorization");
  if (header && /^bearer\s/i.test(header)) {
    const token = header.replace(/^bearer\s+/i, "").trim();
    const key = token.startsWith(API_KEY_PREFIX) ? await findApiKey(token) : null;
    if (!key) throw unauthorized("invalid_api_key", "Invalid or revoked API key");
    if (!key.lastUsedAt || Date.now() - key.lastUsedAt.getTime() > LAST_USED_REFRESH_MS) {
      // Best effort: a failed bookkeeping write must never reject a valid key.
      void prisma()
        .apiKey.updateMany({ where: { id: key.id }, data: { lastUsedAt: new Date() } })
        .catch(() => undefined);
    }
    return { type: "api_key", apiKeyId: key.id, projectId: key.projectId };
  }
  const session = await auth.api.getSession({ headers: request.headers });
  if (session) {
    return { type: "session", userId: session.user.id };
  }
  return null;
}

async function findApiKey(token: string) {
  const candidates = await prisma().apiKey.findMany({
    where: { keyPrefix: token.slice(0, API_KEY_PREFIX_LENGTH), revokedAt: null },
    select: { id: true, keyHash: true, projectId: true, lastUsedAt: true },
  });
  return candidates.find((key) => verifyApiKey(token, key.keyHash)) ?? null;
}

/**
 * True when the principal may read the project. Session users and unscoped
 * API keys reach every project; a scoped key reaches only its own.
 */
export function canAccessProject(principal: Principal, projectId: string): boolean {
  if (principal.type === "session") return true;
  return principal.projectId === null || principal.projectId === projectId;
}

/** Throws 403 unless the principal may read the project. */
export function assertProjectAccess(principal: Principal, projectId: string): void {
  if (!canAccessProject(principal, projectId)) {
    throw forbidden("project_forbidden", "This API key cannot access the requested project");
  }
}

/**
 * True for principals allowed to change state (create/update/delete projects,
 * trigger jobs): dashboard sessions and unscoped API keys. Project-scoped
 * keys are retrieval credentials handed to agents and are read-only.
 */
export function isAdmin(principal: Principal): boolean {
  return principal.type === "session" || principal.projectId === null;
}
