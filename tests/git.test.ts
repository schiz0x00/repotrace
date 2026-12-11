import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cloneRepository,
  currentHead,
  diffFiles,
  fetchAndCheckout,
  isUsableClone,
  isValidBranchName,
  listFiles,
  parseCommitLog,
  parseNameStatus,
  redactCredentials,
} from "@/lib/git/git";
import { resetEnvCache } from "@/lib/env";

const exec = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  return (await exec("git", ["-C", cwd, ...args])).stdout.trim();
}

async function writeAndCommit(dir: string, files: Record<string, string>, message: string): Promise<string> {
  for (const [rel, content] of Object.entries(files)) {
    const path = join(dir, rel);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, content);
  }
  await exec("git", ["-C", dir, "add", "-A"]);
  await exec("git", ["-C", dir, "commit", "--quiet", "-m", message]);
  return git(dir, ["rev-parse", "HEAD"]);
}

describe("isValidBranchName", () => {
  it("accepts ordinary branch names", () => {
    for (const branch of ["main", "feature/foo-bar_1.2", "release/v1.0", "dependabot/npm/pkg-1.0"]) {
      expect(isValidBranchName(branch), branch).toBe(true);
    }
  });

  it("rejects option-like, malformed and overlong names", () => {
    for (const branch of [
      "",
      "-bad",
      "--upload-pack=x",
      "a..b",
      "..",
      "has space",
      "a//b",
      "trailing/",
      "trailing.",
      "name.lock",
      ".hidden",
      "x".repeat(201),
    ]) {
      expect(isValidBranchName(branch), branch).toBe(false);
    }
  });
});

describe("redactCredentials", () => {
  it("redacts userinfo in URLs", () => {
    expect(redactCredentials("clone https://user:pass@github.com/o/r.git failed")).toBe(
      "clone https://***@github.com/o/r.git failed",
    );
    expect(redactCredentials("https://tok123@github.com/o/r")).toBe("https://***@github.com/o/r");
  });

  it("leaves credential-free text (including scp-style remotes) unchanged", () => {
    expect(redactCredentials("git@github.com:owner/repo.git")).toBe("git@github.com:owner/repo.git");
    expect(redactCredentials("fatal: repository not found")).toBe("fatal: repository not found");
  });
});

describe("parseNameStatus", () => {
  it("parses A/M/D/T records with -z output", () => {
    const stdout = ["A", "src/new.ts", "M", "src/modified.ts", "D", "src/deleted.ts", "T", "src/typechange.ts", ""].join("\0");
    expect(parseNameStatus(stdout)).toEqual([
      { status: "A", path: "src/new.ts" },
      { status: "M", path: "src/modified.ts" },
      { status: "D", path: "src/deleted.ts" },
      { status: "M", path: "src/typechange.ts" },
    ]);
  });

  it("keeps paths with spaces and unicode intact", () => {
    const stdout = ["M", "src/my file café.ts", ""].join("\0");
    expect(parseNameStatus(stdout)).toEqual([{ status: "M", path: "src/my file café.ts" }]);
  });

  it("returns [] for empty output", () => {
    expect(parseNameStatus("")).toEqual([]);
  });
});

describe("parseCommitLog", () => {
  const record = (fields: string[]) => fields.join("\x1f") + "\x1e";

  it("parses sha, author, date, multiple parents and special-character subjects", () => {
    const stdout =
      record(["abc123", "Ada Lovelace", "ada@example.com", "2026-01-02T03:04:05+00:00", "p1 p2", "fix: a|b (c) [d] <e> 'q'"]) +
      record(["def456", "Bob", "bob@example.com", "2026-01-03T00:00:00+00:00", "", "second; commit — done"]);
    const commits = parseCommitLog(stdout);
    expect(commits).toHaveLength(2);
    expect(commits[0].sha).toBe("abc123");
    expect(commits[0].author).toBe("Ada Lovelace");
    expect(commits[0].email).toBe("ada@example.com");
    expect(commits[0].parents).toEqual(["p1", "p2"]);
    expect(commits[0].message).toBe("fix: a|b (c) [d] <e> 'q'");
    expect(commits[0].authoredAt).toBeInstanceOf(Date);
    expect(Number.isNaN(commits[0].authoredAt.getTime())).toBe(false);
    expect(commits[1].parents).toEqual([]);
    expect(commits[1].message).toBe("second; commit — done");
  });

  it("skips empty records", () => {
    expect(parseCommitLog("")).toEqual([]);
    expect(parseCommitLog("\x1e\n\x1e")).toEqual([]);
  });
});

/**
 * Real-git behaviour against a throwaway source repository. Tests in this
 * block share one clone/clone-dir and run sequentially by design: later
 * cases build on the commits earlier ones fetched.
 */
describe("real git operations (local, no network)", () => {
  let root = "";
  let source = "";
  let cloneDir = "";
  let mainTip = "";

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "repotrace-git-test-"));
    source = join(root, "source");
    await mkdir(source, { recursive: true });
    await exec("git", ["-C", source, "init", "-b", "main", "--quiet"]);
    await exec("git", ["-C", source, "config", "user.email", "test@repotrace.local"]);
    await exec("git", ["-C", source, "config", "user.name", "Repotrace Test"]);
    // Local file:// clones go through upload-pack; allow partial clone filters.
    await exec("git", ["-C", source, "config", "uploadpack.allowFilter", "true"]);
    await writeAndCommit(source, { "a.txt": "one\n", "src/file.ts": "export const x = 1;\n" }, "initial");
    await exec("git", ["-C", source, "checkout", "--quiet", "-b", "feature"]);
    await writeAndCommit(source, { "feature.txt": "feature only\n" }, "feature commit");
    await exec("git", ["-C", source, "checkout", "--quiet", "main"]);
    mainTip = await writeAndCommit(source, { "a.txt": "two\n", "b.txt": "main file\n" }, "main second commit");
    cloneDir = join(root, "clone");
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("clones from a file:// URL", async () => {
    await cloneRepository(cloneDir, `file://${source}`, "main");
    expect(await currentHead(cloneDir)).toBe(mainTip);
    await expect(readFile(join(cloneDir, "b.txt"), "utf8")).resolves.toContain("main file");
    expect(await isUsableClone(cloneDir)).toBe(true);
  });

  it("fetchAndCheckout picks up a new commit pushed to the source", async () => {
    const newTip = await writeAndCommit(source, { "c.txt": "third commit\n" }, "main third commit");
    await fetchAndCheckout(cloneDir, `file://${source}`, "main");
    expect(await currentHead(cloneDir)).toBe(newTip);
    await expect(readFile(join(cloneDir, "c.txt"), "utf8")).resolves.toContain("third commit");
    mainTip = newTip;
  });

  it("fetchAndCheckout switches to a different branch on the same clone", async () => {
    const featureTip = await git(source, ["rev-parse", "feature"]);
    await fetchAndCheckout(cloneDir, `file://${source}`, "feature");
    expect(await currentHead(cloneDir)).toBe(featureTip);
    await expect(readFile(join(cloneDir, "feature.txt"), "utf8")).resolves.toContain("feature only");
    await expect(readFile(join(cloneDir, "b.txt"), "utf8")).rejects.toThrow();
    await fetchAndCheckout(cloneDir, `file://${source}`, "main");
    expect(await currentHead(cloneDir)).toBe(mainTip);
  });

  it("diffFiles reports a rename as delete plus add", async () => {
    await exec("git", ["-C", source, "mv", "src/file.ts", "src/renamed.ts"]);
    await exec("git", ["-C", source, "commit", "--quiet", "-m", "rename file"]);
    const renameTip = await git(source, ["rev-parse", "HEAD"]);
    const changes = await diffFiles(source, mainTip, renameTip);
    expect(changes).toContainEqual({ status: "D", path: "src/file.ts" });
    expect(changes).toContainEqual({ status: "A", path: "src/renamed.ts" });
  });

  it("isUsableClone is false for an empty dir inside another git repository", async () => {
    const emptySubdir = join(source, "empty-subdir");
    await mkdir(emptySubdir, { recursive: true });
    expect(await isUsableClone(emptySubdir)).toBe(false);
    expect(await isUsableClone(join(root, "does-not-exist"))).toBe(false);
  });

  it("clones an empty repository as an empty workspace instead of failing", async () => {
    const emptySource = join(root, "empty-source");
    await mkdir(emptySource, { recursive: true });
    await exec("git", ["-C", emptySource, "init", "-b", "main", "--quiet"]);
    const emptyClone = join(root, "empty-clone");
    await cloneRepository(emptyClone, `file://${emptySource}`, "main");
    expect(await isUsableClone(emptyClone)).toBe(false); // unborn HEAD: no commit yet
    expect(await listFiles(emptyClone)).toEqual([]);
  });

  it("never writes credentials into .git/config", async () => {
    const credsDir = join(root, "clone-with-creds");
    await cloneRepository(credsDir, `file://${source}`, "main", {
      token: "SUPERSECRETTOKEN-value",
      username: "bot-user",
    });
    const config = await readFile(join(credsDir, ".git", "config"), "utf8");
    expect(config).not.toContain("SUPERSECRETTOKEN-value");
    expect(config).not.toContain("bot-user");
  });
});

describe("git command timeout", () => {
  it("kills a git subprocess that never answers instead of waiting forever", async () => {
    // A shim `git` that sleeps forever stands in for a remote that accepts
    // the connection but never responds.
    const shimDir = await mkdtemp(join(tmpdir(), "repotrace-git-shim-"));
    const shim = join(shimDir, "git");
    await writeFile(shim, "#!/bin/sh\nexec sleep 30\n");
    await chmod(shim, 0o755);
    const originalPath = process.env.PATH;
    const originalTimeout = process.env.GIT_TIMEOUT_MS;
    process.env.PATH = `${shimDir}:${originalPath ?? ""}`;
    process.env.GIT_TIMEOUT_MS = "1000";
    resetEnvCache();
    const started = Date.now();
    try {
      await expect(cloneRepository(join(shimDir, "clone"), "file:///nonexistent", "main")).rejects.toThrow(
        /git clone failed/,
      );
      // Clone attempt (1s) + ls-remote probe (1s) — bounded, not 30s.
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalTimeout === undefined) delete process.env.GIT_TIMEOUT_MS;
      else process.env.GIT_TIMEOUT_MS = originalTimeout;
      resetEnvCache();
      await rm(shimDir, { recursive: true, force: true });
    }
  });
});
