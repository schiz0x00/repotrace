import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { env } from "@/lib/env";

/**
 * Thin wrapper over the git CLI. Repos are cloned with
 * `--filter=blob:none` (blobless) so incremental syncs only fetch the blobs
 * needed to diff changed files. Credentials are handed to git through an
 * askpass helper and environment variables: they never appear in argv, in
 * the remote URL, or in .git/config.
 */

const exec = promisify(execFile);

/** Credentials (HTTPS token or similar) supplied by the operator. */
export interface RepoCredentials {
  username?: string;
  token: string;
}

export interface GitChange {
  status: "A" | "M" | "D";
  path: string;
}

export interface GitCommit {
  sha: string;
  author: string;
  email: string;
  message: string;
  authoredAt: Date;
  parents: string[];
}

const ASKPASS = `#!/bin/sh
case "$1" in
  Username*) printf '%s\\n' "$REPOTRACE_GIT_USERNAME" ;;
  Password*) printf '%s\\n' "$REPOTRACE_GIT_PASSWORD" ;;
esac
`;

/** Options applied to every invocation: no prompts, no ambient credentials. */
const BASE_ARGS = ["-c", "credential.helper=", "-c", "core.quotePath=false", "-c", "protocol.ext.allow=never"];

/**
 * A branch name git accepts as a single ref component path and that can
 * never be parsed as a command-line option.
 */
export function isValidBranchName(branch: string): boolean {
  return (
    branch.length > 0 &&
    branch.length <= 200 &&
    /^[A-Za-z0-9_][A-Za-z0-9._\/-]*$/.test(branch) &&
    !branch.includes("..") &&
    !branch.includes("//") &&
    !branch.endsWith("/") &&
    !branch.endsWith(".") &&
    !branch.endsWith(".lock")
  );
}

function assertBranch(branch: string): void {
  if (!isValidBranchName(branch)) throw new Error(`Invalid branch name: ${JSON.stringify(branch)}`);
}

/** Strips credentials embedded in URLs from text destined for logs/job errors. */
export function redactCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, "$1***@");
}

async function runGit(
  args: string[],
  opts: { cwd?: string; creds?: RepoCredentials | null } = {},
): Promise<{ stdout: string; stderr: string }> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  // Never let git discover an enclosing repository (the workspace directory
  // may itself live inside a checkout): commands must act on `cwd` or fail.
  if (opts.cwd) childEnv.GIT_CEILING_DIRECTORIES = dirname(resolve(opts.cwd));
  let askpassDir: string | undefined;
  if (opts.creds) {
    askpassDir = await mkdtemp(join(tmpdir(), "repotrace-askpass-"));
    const askpass = join(askpassDir, "askpass.sh");
    await writeFile(askpass, ASKPASS, { mode: 0o700 });
    childEnv.GIT_ASKPASS = askpass;
    childEnv.REPOTRACE_GIT_USERNAME = opts.creds.username || "x-access-token";
    childEnv.REPOTRACE_GIT_PASSWORD = opts.creds.token;
  }
  try {
    return await exec("git", [...BASE_ARGS, ...args], {
      cwd: opts.cwd,
      env: childEnv,
      maxBuffer: 512 * 1024 * 1024,
      // execFile kills the child when the timeout fires; the error surfaces
      // through the same redacted path as any other git failure.
      timeout: env().GIT_TIMEOUT_MS,
    });
  } catch (err) {
    const e = err as Error & { stderr?: string };
    const detail = (e.stderr || e.message).trim().split("\n").slice(-5).join("\n");
    throw new Error(redactCredentials(`git ${args[0]} failed: ${detail}`).slice(0, 2000));
  } finally {
    if (askpassDir) await rm(askpassDir, { recursive: true, force: true });
  }
}

/** True when the remote advertises no refs at all (an empty repository). */
async function remoteHasNoRefs(url: string, creds?: RepoCredentials | null): Promise<boolean> {
  try {
    const { stdout } = await runGit(["ls-remote", "--", url], { creds });
    return stdout.trim() === "";
  } catch {
    return false;
  }
}

/**
 * Clones the repository into `dir` and checks out `branch`. An empty remote
 * has no branch to clone (`--branch` fails with "Remote branch ... not
 * found"); initialise an empty workspace instead so indexing an empty
 * repository succeeds with zero files instead of failing every sync.
 */
export async function cloneRepository(
  dir: string,
  url: string,
  branch: string,
  creds?: RepoCredentials | null,
): Promise<void> {
  assertBranch(branch);
  try {
    await runGit(
      ["clone", "--filter=blob:none", "--single-branch", "--branch", branch, "--", url, dir],
      { creds },
    );
  } catch (err) {
    if (!(await remoteHasNoRefs(url, creds))) throw err;
    await runGit(["init", "--quiet", dir]);
    await runGit(["remote", "add", "origin", url], { cwd: dir });
  }
}

/** True when `dir` holds a usable clone (not a half-finished one). */
export async function isUsableClone(dir: string): Promise<boolean> {
  try {
    if (!(await stat(join(dir, ".git"))).isDirectory()) return false;
    await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: dir });
    return true;
  } catch {
    return false;
  }
}

/**
 * Fetches the branch tip from `url` and checks it out (detached). The remote
 * URL is re-pointed first so a project whose repository URL or branch was
 * edited keeps working with its existing clone.
 */
export async function fetchAndCheckout(
  dir: string,
  url: string,
  branch: string,
  creds?: RepoCredentials | null,
): Promise<void> {
  assertBranch(branch);
  await runGit(["remote", "set-url", "origin", "--", url], { cwd: dir });
  // An explicit refspec: a --single-branch clone only tracks its original
  // branch, so a plain `fetch origin <other>` would not update origin/<other>.
  await runGit(
    ["fetch", "--filter=blob:none", "--force", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
    { cwd: dir, creds },
  );
  // --force: the workspace is disposable indexing material, never edited.
  await runGit(["checkout", "--quiet", "--force", "--detach", `refs/remotes/origin/${branch}`], {
    cwd: dir,
    creds,
  });
}

/** Returns the current HEAD sha. */
export async function currentHead(dir: string): Promise<string> {
  const { stdout } = await runGit(["rev-parse", "HEAD"], { cwd: dir });
  return stdout.trim();
}

/** Lists tracked files. */
export async function listFiles(dir: string): Promise<string[]> {
  const { stdout } = await runGit(["ls-files", "-z"], { cwd: dir });
  return stdout.split("\0").filter(Boolean);
}

/** True when `ancestor` is an ancestor of (or equal to) `descendant`. */
export async function isAncestor(dir: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await runGit(["merge-base", "--is-ancestor", ancestor, descendant], { cwd: dir });
    return true;
  } catch {
    // Exit 1 (not an ancestor) or an unknown commit after a history rewrite.
    return false;
  }
}

/** Parses `git diff --name-status --no-renames -z` output. Exported for tests. */
export function parseNameStatus(stdout: string): GitChange[] {
  const tokens = stdout.split("\0");
  const changes: GitChange[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const code = tokens[i][0];
    const path = tokens[i + 1];
    if (!path) continue;
    if (code === "D") changes.push({ status: "D", path });
    else if (code === "A") changes.push({ status: "A", path });
    else changes.push({ status: "M", path }); // M, T (type change), U
  }
  return changes;
}

/**
 * Changed files between two commits. Renames are reported as a delete of the
 * old path plus an add of the new one, so the old path leaves the index.
 */
export async function diffFiles(dir: string, from: string, to: string, creds?: RepoCredentials | null): Promise<GitChange[]> {
  // Blobless clones may lazily fetch objects while diffing, hence `creds`.
  const { stdout } = await runGit(["diff", "--name-status", "--no-renames", "-z", from, to], { cwd: dir, creds });
  return parseNameStatus(stdout);
}

const LOG_FORMAT = "--format=%H%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%s%x1e";

/** Commits reachable from `to` but not `from` (newest first, capped). */
export async function commitRange(dir: string, from: string, to: string, max = 500): Promise<GitCommit[]> {
  const { stdout } = await runGit(["log", `--max-count=${max}`, LOG_FORMAT, `${from}..${to}`], { cwd: dir });
  return parseCommitLog(stdout);
}

/** The commit at HEAD (or null for an empty repository). */
export async function latestCommit(dir: string): Promise<GitCommit | null> {
  const { stdout } = await runGit(["log", "-1", LOG_FORMAT], { cwd: dir });
  return parseCommitLog(stdout)[0] ?? null;
}

/** Parses the record/unit-separator log format. Exported for tests. */
export function parseCommitLog(stdout: string): GitCommit[] {
  const out: GitCommit[] = [];
  for (const record of stdout.split("\x1e")) {
    const fields = record.replace(/^\n+/, "").split("\x1f");
    if (fields.length < 6 || !fields[0]) continue;
    const [sha, author, email, authoredAt, parents, message] = fields;
    out.push({
      sha,
      author,
      email,
      authoredAt: new Date(authoredAt),
      parents: parents ? parents.split(" ") : [],
      message,
    });
  }
  return out;
}
