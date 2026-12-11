import { mkdir, readdir, rm, stat, utimes } from "node:fs/promises";
import { join, resolve } from "node:path";
import { env } from "@/lib/env";
import { decryptSecret, encryptSecret } from "@/lib/encryption";
import { AppError } from "@/lib/errors";
import type { RepoCredentials } from "@/lib/git/git";

/**
 * Repository workspaces: isolated clone directories, one per project.
 * Workspace contents are temporary indexing material, never the source of
 * truth — PostgreSQL and Qdrant are. Stale workspaces are pruned after
 * WORKSPACE_RETENTION_DAYS and re-cloned on demand.
 */

export function workspaceRoot(): string {
  return resolve(env().WORKSPACE_DIR);
}

function projectDir(projectId: string): string {
  // Project ids are database-generated (cuids). Anything else — a value
  // containing a path separator or `..` — must never reach the filesystem
  // operations below (workspace removal is recursive).
  if (!/^[A-Za-z0-9_-]+$/.test(projectId)) {
    throw new Error("Invalid project id for workspace path");
  }
  return join(workspaceRoot(), projectId);
}

export function workspaceForProject(projectId: string): string {
  return join(projectDir(projectId), "repo");
}

/** Decrypts stored credentials; throws when the ciphertext cannot be read. */
export function decryptRepoCredentials(encrypted: string | null): RepoCredentials | null {
  if (!encrypted) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decryptSecret(encrypted)) as unknown;
  } catch (err) {
    // A missing key is an operator-configuration failure (503), distinct
    // from corrupt ciphertext: keep it so callers do not retry it as a
    // transient sync/embedding error.
    if (err instanceof AppError) throw err;
    // Failing loudly beats silently cloning without credentials.
    throw new Error(
      "Stored credentials could not be decrypted; check REPO_CREDENTIALS_KEY or re-enter the credentials",
    );
  }
  // Decryptable but not the object shape encryptRepoCredentials writes
  // (corrupt or hand-edited row): report it like any other unreadable
  // stored credential instead of crashing on a missing field downstream.
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      "Stored credentials could not be decrypted; check REPO_CREDENTIALS_KEY or re-enter the credentials",
    );
  }
  const { token, username } = parsed as { token?: unknown; username?: unknown };
  if (typeof token !== "string" || !token) return null;
  const creds: RepoCredentials = { token };
  if (typeof username === "string" && username) creds.username = username;
  return creds;
}

export function encryptRepoCredentials(creds: RepoCredentials): string {
  return encryptSecret(JSON.stringify(creds));
}

/**
 * Ensures the project's workspace parent exists and marks it as in use, so
 * {@link pruneWorkspaces} never removes a workspace a job is working in.
 * Returns the clone directory (which may not exist yet).
 */
export async function ensureWorkspace(projectId: string): Promise<string> {
  const dir = projectDir(projectId);
  await mkdir(dir, { recursive: true });
  const now = new Date();
  await utimes(dir, now, now);
  return workspaceForProject(projectId);
}

/** Removes a project's workspace (used by delete_project jobs). */
export async function removeWorkspace(projectId: string): Promise<void> {
  await rm(projectDir(projectId), { recursive: true, force: true });
}

/** Prunes workspaces unused for WORKSPACE_RETENTION_DAYS. Returns the count removed. */
export async function pruneWorkspaces(): Promise<number> {
  const days = env().WORKSPACE_RETENTION_DAYS;
  if (days <= 0) return 0;
  const cutoff = Date.now() - days * 24 * 3600_000;
  const root = workspaceRoot();
  let removed = 0;
  let entries: string[] = [];
  try {
    entries = await readdir(root);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = join(root, entry);
    try {
      const info = await stat(full);
      if (info.isDirectory() && info.mtimeMs < cutoff) {
        await rm(full, { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      // A racing delete or permission issue; skip.
    }
  }
  return removed;
}
