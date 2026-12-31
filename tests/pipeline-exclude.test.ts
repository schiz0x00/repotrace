import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  workspace: "",
  excludePatterns: [] as string[],
  known: [] as { id: string; path: string; hash: string; status: string; lastIndexedAt: Date | null }[],
  tracked: [] as string[],
  diff: [] as { status: "A" | "M" | "D"; path: string }[],
  /** Every path the pipeline stats or reads. */
  accessed: [] as string[],
  deleted: [] as string[],
  parsed: [] as string[],
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: (path: string) => {
      mocks.accessed.push(path);
      return actual.lstat(path);
    },
    readFile: (path: string) => {
      mocks.accessed.push(path);
      return actual.readFile(path);
    },
  };
});

vi.mock("@/lib/prisma", () => ({
  prisma: () => ({
    project: {
      findUnique: async () => ({ id: "p1", excludePatterns: mocks.excludePatterns, repository: repository() }),
      update: async () => ({}),
      updateMany: async () => ({}),
    },
    repository: { findUnique: async () => repository(), update: async () => ({}) },
    file: {
      findMany: async () => mocks.known,
      upsert: async () => ({}),
      update: async () => ({}),
      deleteMany: async ({ where }: { where: { id: string } }) => {
        mocks.deleted.push(where.id);
      },
    },
    chunk: { deleteMany: async () => ({}), createMany: async () => ({}) },
    symbol: { deleteMany: async () => ({}), createMany: async () => ({}) },
    commit: { createMany: async () => ({}) },
    $transaction: async (operations: Promise<unknown>[]) => Promise.all(operations),
  }),
}));

const repository = () => ({ id: "r1", url: "u", branch: "main", lastKnownCommit: "old", credentialsEncrypted: null });

vi.mock("@/lib/git/git", () => ({
  cloneRepository: async () => undefined,
  fetchAndCheckout: async () => undefined,
  isUsableClone: async () => true,
  isAncestor: async () => true,
  currentHead: async () => "new",
  commitRange: async () => [],
  latestCommit: async () => null,
  listFiles: async () => mocks.tracked,
  diffFiles: async () => mocks.diff,
}));

vi.mock("@/lib/git/workspace", () => ({
  ensureWorkspace: async () => mocks.workspace,
  pruneWorkspaces: async () => 0,
  decryptRepoCredentials: () => null,
}));

vi.mock("@/lib/embedding/provider", () => ({
  EmbeddingNotConfiguredError: class extends Error {},
  isEmbeddingConfigured: () => true,
  resolveEmbeddingConfig: async () => ({ model: "m", dimensions: 2, version: 1 }),
  embedTexts: async (_config: unknown, texts: string[]) => texts.map(() => [0, 0]),
}));

vi.mock("@/lib/indexing/parser", () => ({
  preloadGrammars: async () => undefined,
  parseFile: (path: string) => {
    mocks.parsed.push(path);
    return { language: "text", symbols: [], chunks: [], error: null };
  },
}));

vi.mock("@/lib/qdrant", () => ({
  ensureCollection: async () => undefined,
  upsertVectors: async () => undefined,
  deleteStaleVectorsForFile: async () => undefined,
  deleteVectorsForFile: async () => undefined,
  deleteOtherVersions: async () => undefined,
  pointIdFor: (id: string) => id,
}));

import { runIndexJob } from "@/lib/indexing/pipeline";

const FILES = ["src/a.ts", "docs/old.md", "docs/new.md"];
const indexed = (path: string, status = "indexed") => ({
  id: path,
  path,
  hash: "stale",
  status,
  lastIndexedAt: new Date(),
});

beforeAll(async () => {
  mocks.workspace = await mkdtemp(join(tmpdir(), "repotrace-exclude-"));
  for (const path of FILES) {
    await mkdir(dirname(join(mocks.workspace, path)), { recursive: true });
    await writeFile(join(mocks.workspace, path), `${path}\n`);
  }
});

afterAll(async () => {
  await rm(mocks.workspace, { recursive: true, force: true });
});

beforeEach(() => {
  mocks.excludePatterns = ["docs"];
  mocks.known = [];
  mocks.tracked = FILES;
  mocks.diff = [];
  mocks.accessed.length = 0;
  mocks.deleted.length = 0;
  mocks.parsed.length = 0;
});

const touchedDocs = () => mocks.accessed.filter((path) => path.includes("docs"));

describe("runIndexJob with exclude patterns", () => {
  it.each(["initial", "incremental", "full", "reembed"] as const)(
    "never reads excluded files and drops indexed ones (%s)",
    async (mode) => {
      // The failed file must be removed, not retried.
      mocks.known = [indexed("docs/old.md", "failed")];
      mocks.diff = [
        { status: "M", path: "src/a.ts" },
        { status: "A", path: "docs/new.md" },
      ];
      const result = await runIndexJob({ projectId: "p1", mode });
      expect(touchedDocs()).toEqual([]);
      expect(mocks.parsed).toEqual(["src/a.ts"]);
      expect(mocks.deleted).toEqual(["docs/old.md"]);
      expect(result.filesDeleted).toBe(1);
      expect(result.filesProcessed).toBe(1);
    },
  );

  it("removes an indexed path on an incremental run that does not touch it", async () => {
    mocks.known = [indexed("docs/old.md")];
    const result = await runIndexJob({ projectId: "p1", mode: "incremental" });
    expect(mocks.deleted).toEqual(["docs/old.md"]);
    expect(result.filesDeleted).toBe(1);
    expect(mocks.accessed).toEqual([]);
  });

  it("handles renames into and out of an excluded folder", async () => {
    // Git reports a rename as a delete plus an add.
    mocks.known = [indexed("src/moved.ts")];
    mocks.diff = [
      { status: "D", path: "src/moved.ts" },
      { status: "A", path: "docs/new.md" },
      { status: "D", path: "docs/gone.md" },
      { status: "A", path: "src/a.ts" },
    ];
    const result = await runIndexJob({ projectId: "p1", mode: "incremental" });
    expect(mocks.deleted).toEqual(["src/moved.ts"]);
    expect(mocks.parsed).toEqual(["src/a.ts"]);
    expect(touchedDocs()).toEqual([]);
    expect(result.filesProcessed).toBe(1);
  });

  it("succeeds with zero files when everything is excluded", async () => {
    mocks.excludePatterns = ["**"];
    const result = await runIndexJob({ projectId: "p1", mode: "initial" });
    expect(mocks.accessed).toEqual([]);
    expect(result.filesProcessed).toBe(0);
    expect(result.filesFailed).toBe(0);
  });
});
