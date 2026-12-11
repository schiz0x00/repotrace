import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { appendFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cleanupProject,
  createProjectDirect,
  createProjectRow,
  gitCommit,
  makeTempRepoCopy,
  randomSuffix,
  requireInfra,
} from "../helpers";
import type { AddressInfo } from "node:net";

const exec = promisify(execFile);
const run = process.env.RUN_INTEGRATION === "1";

/** Closed port: nothing listens here, embedding calls fail fast (ECONNREFUSED). */
const CLOSED_EMBEDDING_URL = "http://127.0.0.1:59999";

interface EmbeddingStub {
  url: string;
  dims: number;
  authHeaders: Array<string | null>;
  close: () => Promise<void>;
}

/** Tiny OpenAI-compatible embedding server recording Authorization headers. */
async function startEmbeddingStub(dims: number): Promise<EmbeddingStub> {
  const stub = { dims, authHeaders: [] as Array<string | null> };
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      stub.authHeaders.push(req.headers.authorization ?? null);
      let input: string[] = [];
      try {
        const parsed = JSON.parse(body) as { input?: string[] };
        input = Array.isArray(parsed.input) ? parsed.input : [];
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid json" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: input.map((_, index) => ({ embedding: Array.from({ length: stub.dims }, () => 0.25), index })),
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    get dims() {
      return stub.dims;
    },
    set dims(value: number) {
      stub.dims = value;
    },
    authHeaders: stub.authHeaders,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  } as EmbeddingStub;
}

async function fileByPath(projectId: string, path: string) {
  const { prisma } = await import("@/lib/prisma");
  const db = prisma();
  const repository = await db.repository.findUnique({ where: { projectId } });
  if (!repository) return null;
  return db.file.findUnique({
    where: { repositoryId_path: { repositoryId: repository.id, path } },
  });
}

async function chunkAndVectorCounts(projectId: string) {
  const { prisma } = await import("@/lib/prisma");
  const { countVectors } = await import("@/lib/qdrant");
  return {
    chunks: await prisma().chunk.count({ where: { projectId } }),
    vectors: await countVectors(projectId),
  };
}

/**
 * Sequential pipeline scenarios against one evolving source repo: each test
 * builds on the commit/index state the previous one left behind.
 */
describe.runIf(run)("pipeline failure and sweep paths", () => {
  let projectId = "";
  let repoDir = "";
  let outsidePath = "";
  let stub: EmbeddingStub | null = null;

  beforeAll(async () => {
    await requireInfra(["db", "qdrant", "embeddings"]);
    const { preloadGrammars } = await import("@/lib/indexing/parser");
    await preloadGrammars();
    repoDir = await makeTempRepoCopy();
    await writeFile(join(repoDir, "src/extra.ts"), "export function extra() { return 1; }\n");
    await writeFile(join(repoDir, "src/blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    // Invalid UTF-8 without a NUL byte, so the UTF-8 guard (not the binary
    // guard) is what skips it.
    await writeFile(join(repoDir, "src/broken.ts"), Buffer.from([0xff, 0xd8, 0x28, 0x62]));
    outsidePath = join(dirname(repoDir), `outside-${randomSuffix()}.txt`);
    await writeFile(outsidePath, "OUTSIDE-SECRET-MARKER\n");
    await symlink(outsidePath, join(repoDir, "src/link-outside.ts"));
    await gitCommit(repoDir, "add extra, binary, broken and symlink files");
    const project = await createProjectRow(`test-${randomSuffix()}`, `file://${repoDir}`);
    projectId = project.id;
  });

  afterAll(async () => {
    await stub?.close().catch(() => undefined);
    if (projectId) await cleanupProject(projectId);
    if (repoDir) await rm(repoDir, { recursive: true, force: true });
    if (outsidePath) await rm(outsidePath, { force: true });
  });

  it("skips a tracked symlink pointing outside the repo, binary and invalid-UTF-8 files", async () => {
    const { runIndexJob } = await import("@/lib/indexing/pipeline");
    const { prisma } = await import("@/lib/prisma");
    const result = await runIndexJob({ projectId, mode: "initial" });
    expect(result.filesProcessed).toBe(6); // 5 fixture files + src/extra.ts
    expect(result.filesFailed).toBe(0);

    for (const skipped of ["src/link-outside.ts", "src/blob.bin", "src/broken.ts"]) {
      expect(await fileByPath(projectId, skipped), skipped).toBeNull();
    }
    const chunks = await prisma().chunk.findMany({ where: { projectId }, select: { content: true } });
    expect(chunks.map((c) => c.content).join("\n")).not.toContain("OUTSIDE-SECRET-MARKER");
    const { chunks: chunkCount, vectors } = await chunkAndVectorCounts(projectId);
    expect(vectors).toBe(chunkCount);
  });

  it("removes a deleted file from PostgreSQL and Qdrant", async () => {
    const { runIndexJob } = await import("@/lib/indexing/pipeline");
    const before = await chunkAndVectorCounts(projectId);
    await rm(join(repoDir, "src/extra.ts"));
    await gitCommit(repoDir, "delete extra");
    const result = await runIndexJob({ projectId, mode: "incremental" });
    expect(result.filesDeleted).toBe(1);
    expect(await fileByPath(projectId, "src/extra.ts")).toBeNull();
    const after = await chunkAndVectorCounts(projectId);
    expect(after.chunks).toBeLessThan(before.chunks);
    expect(after.vectors).toBe(after.chunks);
  });

  it("leaves no stale path after a rename", async () => {
    const { runIndexJob } = await import("@/lib/indexing/pipeline");
    await writeFile(join(repoDir, "src/extra.ts"), "export function extra() { return 2; }\n");
    await gitCommit(repoDir, "restore extra");
    await runIndexJob({ projectId, mode: "incremental" });
    expect(await fileByPath(projectId, "src/extra.ts")).not.toBeNull();

    await exec("git", ["-C", repoDir, "mv", "src/extra.ts", "src/renamed.ts"]);
    await exec("git", ["-C", repoDir, "commit", "--quiet", "-m", "rename extra"]);
    const result = await runIndexJob({ projectId, mode: "incremental" });
    expect(result.filesDeleted).toBeGreaterThanOrEqual(1);
    expect(await fileByPath(projectId, "src/extra.ts")).toBeNull();
    expect(await fileByPath(projectId, "src/renamed.ts")).not.toBeNull();
    const { chunks, vectors } = await chunkAndVectorCounts(projectId);
    expect(vectors).toBe(chunks);
  });

  it("sweeps files that no longer exist on a full reindex", async () => {
    const { runIndexJob } = await import("@/lib/indexing/pipeline");
    await rm(join(repoDir, "src/renamed.ts"));
    await gitCommit(repoDir, "delete renamed");
    const result = await runIndexJob({ projectId, mode: "full" });
    expect(result.filesDeleted).toBeGreaterThanOrEqual(1);
    expect(await fileByPath(projectId, "src/renamed.ts")).toBeNull();
    const { chunks, vectors } = await chunkAndVectorCounts(projectId);
    expect(vectors).toBe(chunks);
  });

  it("fails the job when embeddings are unreachable, flags the file, then recovers", async () => {
    const { runIndexJob } = await import("@/lib/indexing/pipeline");
    const { prisma } = await import("@/lib/prisma");
    const db = prisma();
    await appendFile(join(repoDir, "src/orders/model.ts"), "\n// recovery probe\n");
    await gitCommit(repoDir, "touch model for outage test");
    await db.project.update({
      where: { id: projectId },
      data: { embeddingApiUrl: CLOSED_EMBEDDING_URL },
    });

    await expect(runIndexJob({ projectId, mode: "incremental" })).rejects.toThrow(
      /Indexing failed for all 1/,
    );
    expect((await db.project.findUnique({ where: { id: projectId } }))!.status).toBe("error");
    expect((await fileByPath(projectId, "src/orders/model.ts"))!.status).toBe("failed");

    await db.project.update({
      where: { id: projectId },
      data: { embeddingApiUrl: null },
    });
    const recovered = await runIndexJob({ projectId, mode: "incremental" });
    expect(recovered.filesProcessed).toBeGreaterThanOrEqual(1);
    expect((await fileByPath(projectId, "src/orders/model.ts"))!.status).toBe("indexed");
    expect((await db.project.findUnique({ where: { id: projectId } }))!.status).toBe("synced");
  });

  it("fails incremental with a reembed hint on dimension change; reembed rebuilds the collection", async () => {
    const { runIndexJob } = await import("@/lib/indexing/pipeline");
    const { prisma } = await import("@/lib/prisma");
    const { collectionDimensions } = await import("@/lib/qdrant");
    const db = prisma();
    stub = await startEmbeddingStub(32);
    try {
      await db.project.update({
        where: { id: projectId },
        data: { embeddingApiUrl: stub.url, embeddingDimensions: 32, embeddingModel: "mock-embed-64" },
      });
      await expect(runIndexJob({ projectId, mode: "incremental" })).rejects.toThrow(/reembed/);

      const result = await runIndexJob({ projectId, mode: "reembed" });
      expect(result.filesFailed).toBe(0);
      expect(await collectionDimensions(projectId)).toBe(32);
      const { chunks, vectors } = await chunkAndVectorCounts(projectId);
      expect(vectors).toBe(chunks);
    } finally {
      await stub.close();
      stub = null;
    }
  });

  it("does not lend a one-line namespace's calls to top-level symbols", async () => {
    const { runIndexJob } = await import("@/lib/indexing/pipeline");
    const { findDependencies } = await import("@/lib/search/structural");
    const nsRepoDir = await makeTempRepoCopy();
    let nsProjectId = "";
    try {
      await writeFile(
        join(nsRepoDir, "src/ns-probe.ts"),
        "namespace NS { export function inner() { return helper(); } }\nexport function topLevel() { return otherHelper(); }\n",
      );
      await gitCommit(nsRepoDir, "add namespace probe");
      const project = await createProjectRow(`test-${randomSuffix()}`, `file://${nsRepoDir}`);
      nsProjectId = project.id;
      await runIndexJob({ projectId: nsProjectId, mode: "initial" });

      const topLevel = await findDependencies(nsProjectId, "topLevel");
      expect(topLevel).not.toBeNull();
      expect(topLevel!.calls).toEqual(["otherHelper"]);
      const inner = await findDependencies(nsProjectId, "NS.inner");
      expect(inner!.calls).toEqual(["helper"]);
    } finally {
      if (nsProjectId) await cleanupProject(nsProjectId);
      await rm(nsRepoDir, { recursive: true, force: true });
    }
  });

  it("sends the per-project embedding API key decrypted", async () => {
    const { runIndexJob } = await import("@/lib/indexing/pipeline");
    const keyStub = await startEmbeddingStub(64);
    const keyRepoDir = await makeTempRepoCopy();
    let keyProjectId = "";
    try {
      const project = await createProjectDirect({
        name: `test-${randomSuffix()}`,
        repoUrl: `file://${keyRepoDir}`,
        embedding: {
          apiUrl: keyStub.url,
          apiKey: "sk-project-secret-987",
          model: "mock-embed-64",
          dimensions: 64,
        },
      });
      keyProjectId = project.id;
      const result = await runIndexJob({ projectId: keyProjectId, mode: "initial" });
      expect(result.filesProcessed).toBe(5);
      expect(keyStub.authHeaders.length).toBeGreaterThan(0);
      for (const header of keyStub.authHeaders) {
        expect(header).toBe("Bearer sk-project-secret-987");
      }
    } finally {
      await keyStub.close();
      if (keyProjectId) await cleanupProject(keyProjectId);
      await rm(keyRepoDir, { recursive: true, force: true });
    }
  });
});
