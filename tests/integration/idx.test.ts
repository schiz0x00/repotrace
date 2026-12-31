import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  appendLine,
  cleanupProject,
  createProjectRow,
  gitCommit,
  makeTempRepoCopy,
  randomSuffix,
  requireInfra,
} from "../helpers";

const exec = promisify(execFile);
const run = process.env.RUN_INTEGRATION === "1";

describe.runIf(run)("indexing pipeline", () => {
  let projectId = "";
  let repoDir = "";

  beforeAll(async () => {
    await requireInfra(["db", "qdrant", "embeddings"]);
    // The worker preloads grammars before processing jobs; replicate that here.
    const { preloadGrammars } = await import("@/lib/indexing/parser");
    await preloadGrammars();
    repoDir = await makeTempRepoCopy();
    const project = await createProjectRow(`test-${randomSuffix()}`, `file://${repoDir}`);
    projectId = project.id;
  });

  afterAll(async () => {
    if (projectId) await cleanupProject(projectId);
    if (repoDir) await rm(repoDir, { recursive: true, force: true });
  });

  it("indexes every file with symbols, chunks and qdrant vectors", async () => {
    const { runIndexJob } = await import("@/lib/indexing/pipeline");
    const { prisma } = await import("@/lib/prisma");
    const { collectionFor, countVectors } = await import("@/lib/qdrant");
    const db = prisma();

    const result = await runIndexJob({ projectId, mode: "initial" });
    expect(result.filesProcessed).toBe(5);
    expect(result.filesFailed).toBe(0);

    const files = await db.file.findMany({ where: { projectId } });
    expect(files).toHaveLength(5);
    for (const f of files) expect(f.status).toBe("indexed");
    const paths = files.map((f) => f.path);
    expect(paths).toContain("src/orders/model.ts");
    expect(paths).toContain("docs/FLOWS.md");

    const symbols = await db.symbol.count({ where: { projectId } });
    expect(symbols).toBeGreaterThanOrEqual(10);

    const chunks = await db.chunk.count({ where: { projectId } });
    expect(chunks).toBeGreaterThan(0);

    const { qdrant } = await import("@/lib/qdrant");
    const exists = await qdrant().collectionExists(collectionFor(projectId));
    expect(exists.exists).toBe(true);
    expect(await countVectors(projectId)).toBe(chunks);

    const project = await db.project.findUnique({ where: { id: projectId } });
    expect(project!.status).toBe("synced");
    const repo = await db.repository.findUnique({ where: { projectId } });
    expect(repo!.lastKnownCommit).not.toBeNull();
  });

  it("reports numeric per-project stats from listProjects", async () => {
    const { listProjects } = await import("@/lib/projects/service");
    const rows = await listProjects({ includeStats: true, projectId });
    expect(rows).toHaveLength(1);
    const stats = (rows[0] as { stats?: Record<string, unknown> }).stats;
    expect(stats).toBeDefined();
    expect(typeof stats!.files).toBe("number");
    expect(typeof stats!.symbols).toBe("number");
    expect(typeof stats!.chunks).toBe("number");
    expect(stats!.files).toBe(5);
    expect(stats!.chunks as number).toBeGreaterThan(0);
  });

  it("indexes an empty repository successfully with zero files", async () => {
    const { runIndexJob } = await import("@/lib/indexing/pipeline");
    const { prisma } = await import("@/lib/prisma");
    const emptyDir = await mkdtemp(join(tmpdir(), "repotrace-empty-"));
    await exec("git", ["-C", emptyDir, "init", "-b", "main", "--quiet"]);
    const project = await createProjectRow(`test-${randomSuffix()}`, `file://${emptyDir}`);
    try {
      const result = await runIndexJob({ projectId: project.id, mode: "initial" });
      expect(result.filesProcessed).toBe(0);
      expect(result.filesFailed).toBe(0);
      expect((await prisma().project.findUnique({ where: { id: project.id } }))!.status).toBe("synced");
      const repo = await prisma().repository.findUnique({ where: { projectId: project.id } });
      expect(repo!.lastKnownCommit).toBeNull();
    } finally {
      await cleanupProject(project.id);
      await rm(emptyDir, { recursive: true, force: true });
    }
  });

  it("resolves an id colliding with another project's slug to the id owner", async () => {
    const { requireProjectByIdOrSlug } = await import("@/lib/projects/service");
    const a = await createProjectRow(`test-${randomSuffix()}`, "https://github.com/example/id-owner");
    let bId = "";
    try {
      const b = await createProjectRow(a.id, "https://github.com/example/slug-collider");
      bId = b.id;
      // slugify(cuid) is the cuid itself, so b's slug is exactly a's id.
      expect(b.slug).toBe(a.id);
      expect((await requireProjectByIdOrSlug(a.id)).id).toBe(a.id);
    } finally {
      await cleanupProject(a.id);
      if (bId) await cleanupProject(bId);
    }
  });

  it("listProjects orders same-named projects by id (stable tie-break)", async () => {
    const { listProjects } = await import("@/lib/projects/service");
    const name = `tiebreak-${randomSuffix()}`;
    const a = await createProjectRow(name, "https://github.com/example/tiebreak-a");
    const b = await createProjectRow(name, "https://github.com/example/tiebreak-b");
    try {
      const rows = await listProjects();
      const ids = [a.id, b.id];
      const inListOrder = rows.map((r) => r.id).filter((id) => ids.includes(id));
      expect(inListOrder).toHaveLength(2);
      expect(inListOrder).toEqual([...ids].sort());
    } finally {
      await cleanupProject(a.id);
      await cleanupProject(b.id);
    }
  });

  it("concurrent creates with the same name get distinct suffixed slugs", async () => {
    const { createProject } = await import("@/lib/projects/service");
    const name = `test-${randomSuffix()}`;
    const created: Array<{ id: string }> = [];
    try {
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          createProject({ name, repoUrl: `https://github.com/example/slug-race-${i}`, defaultBranch: "main" }),
        ),
      );
      created.push(...results);
      const slugs = results.map((p) => p.slug);
      expect(new Set(slugs).size).toBe(6);
      expect(slugs).toContain(name);
    } finally {
      for (const p of created) await cleanupProject(p.id).catch(() => undefined);
    }
  });

  it("treats an unchanged incremental run as a no-op", async () => {
    const { runIndexJob } = await import("@/lib/indexing/pipeline");
    const { prisma } = await import("@/lib/prisma");
    const chunksBefore = await prisma().chunk.count({ where: { projectId } });
    const result = await runIndexJob({ projectId, mode: "incremental" });
    // Diff-based incremental: with no new commits there is no change set at
    // all, so nothing is processed, skipped or deleted.
    expect(result.filesProcessed).toBe(0);
    expect(result.filesSkipped).toBe(0);
    expect(result.filesDeleted).toBe(0);
    expect(await prisma().chunk.count({ where: { projectId } })).toBe(chunksBefore);
  });

  it("picks up a commit made in the source repo on the next incremental run", async () => {
    const { runIndexJob } = await import("@/lib/indexing/pipeline");
    const { prisma } = await import("@/lib/prisma");
    const db = prisma();

    // Commit the change in the SOURCE repo, exactly like a pushed commit:
    // the incremental run must fetch it, not just re-read the workspace.
    await appendLine(join(repoDir, "src/orders/model.ts"), "\n// touched by integration test\n");
    await gitCommit(repoDir, "touch model");
    const sourceHead = (await exec("git", ["-C", repoDir, "rev-parse", "HEAD"])).stdout.trim();

    const result = await runIndexJob({ projectId, mode: "incremental" });
    // Exactly the changed file is in the diff-based change set.
    expect(result.filesProcessed).toBe(1);
    expect(result.filesSkipped).toBe(0);
    expect(result.filesFailed).toBe(0);

    const repository = await db.repository.findUnique({ where: { projectId } });
    expect(repository!.lastKnownCommit).toBe(sourceHead);
    const file = await db.file.findUnique({
      where: {
        repositoryId_path: { repositoryId: repository!.id, path: "src/orders/model.ts" },
      },
    });
    expect(file!.status).toBe("indexed");
    expect(file!.lastIndexedCommit).toBe(sourceHead);
    expect(file!.hash).not.toBe("");
  });

  it("removes excluded files from both indexes and restores them when the list is cleared", async () => {
    const { runIndexJob } = await import("@/lib/indexing/pipeline");
    const { prisma } = await import("@/lib/prisma");
    const { countVectors } = await import("@/lib/qdrant");
    const db = prisma();
    const excluded = { projectId, path: { startsWith: "src/orders/" } };
    const setPatterns = (excludePatterns: string[]) =>
      db.project.update({ where: { id: projectId }, data: { excludePatterns } });
    const chunksBefore = await db.chunk.count({ where: { projectId } });
    const excludedChunks = await db.chunk.count({ where: { file: excluded } });
    expect(excludedChunks).toBeGreaterThan(0);

    const expectExcluded = async () => {
      expect(await db.file.count({ where: excluded })).toBe(0);
      expect(await db.chunk.count({ where: { projectId } })).toBe(chunksBefore - excludedChunks);
      expect(await countVectors(projectId)).toBe(chunksBefore - excludedChunks);
    };
    const expectRestored = async () => {
      expect(await db.file.count({ where: excluded })).toBe(2);
      expect(await db.chunk.count({ where: { projectId } })).toBe(chunksBefore);
      expect(await countVectors(projectId)).toBe(chunksBefore);
    };

    await setPatterns(["src/orders"]);
    const removal = await runIndexJob({ projectId, mode: "initial" });
    expect(removal.filesDeleted).toBe(2);
    expect(removal.filesProcessed).toBe(0);
    expect(removal.filesSkipped).toBe(3);
    await expectExcluded();

    await setPatterns([]);
    const restored = await runIndexJob({ projectId, mode: "initial" });
    expect(restored.filesProcessed).toBe(2);
    expect(restored.filesSkipped).toBe(3);
    await expectRestored();

    // With no new commits, an incremental run still finishes a missed cleanup.
    await setPatterns(["src/orders/**"]);
    const incremental = await runIndexJob({ projectId, mode: "incremental" });
    expect(incremental.filesDeleted).toBe(2);
    expect(incremental.filesProcessed).toBe(0);
    await expectExcluded();

    await setPatterns([]);
    await runIndexJob({ projectId, mode: "initial" });
    await expectRestored();
  });

  it("concurrent embedding-model updates advance the embedding version separately", async () => {
    const { updateProject } = await import("@/lib/projects/service");
    const { prisma } = await import("@/lib/prisma");
    const project = await createProjectRow(`test-${randomSuffix()}`, "https://github.com/example/version-race");
    try {
      // Both updates read the same starting version (null -> env default 1).
      // Serialized correctly, one writes version 2 and the other must then
      // observe version 2 and write 3; unsynchronized, both would write 2
      // and mix two models' vectors under a single version.
      const [a, b] = await Promise.all([
        updateProject(project.id, { embedding: { model: "model-a" } }),
        updateProject(project.id, { embedding: { model: "model-b" } }),
      ]);
      expect(new Set([a.embeddingVersion, b.embeddingVersion])).toEqual(new Set([2, 3]));
      const after = await prisma().project.findUniqueOrThrow({ where: { id: project.id } });
      expect(after.embeddingVersion).toBe(3);
    } finally {
      await cleanupProject(project.id);
    }
  });
});
