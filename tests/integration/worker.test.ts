import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Worker } from "bullmq";
import type IORedis from "ioredis";
import {
  cleanupProject,
  createProjectRow,
  gitCommit,
  makeTempRepoCopy,
  randomSuffix,
  requireInfra,
  waitUntil,
} from "../helpers";
import type { JobData } from "@/lib/jobs/queue";

const run = process.env.RUN_INTEGRATION === "1";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface ResultMeta {
  filesProcessed?: number;
}

function resultOf(metadata: unknown): ResultMeta {
  return ((metadata as { result?: ResultMeta } | null)?.result ?? {}) as ResultMeta;
}

describe.runIf(run)("worker end-to-end", () => {
  let worker: Worker<JobData> | null = null;
  let connection: IORedis | null = null;
  const cleanups: Array<{ projectId: string; repoDir: string }> = [];

  async function makeProject(): Promise<{ projectId: string; repoDir: string }> {
    const repoDir = await makeTempRepoCopy();
    const project = await createProjectRow(`worker-${randomSuffix()}`, `file://${repoDir}`);
    cleanups.push({ projectId: project.id, repoDir });
    return { projectId: project.id, repoDir };
  }

  beforeAll(async () => {
    await requireInfra(["db", "qdrant", "redis", "embeddings"]);
    const { preloadGrammars } = await import("@/lib/indexing/parser");
    await preloadGrammars();
    const { startWorker } = await import("@/worker/index");
    const { createRedisConnection } = await import("@/lib/jobs/queue");
    connection = createRedisConnection("worker");
    worker = startWorker(connection);
  });

  afterAll(async () => {
    await worker?.close().catch(() => undefined);
    await connection?.quit().catch(() => undefined);
    const { jobQueue } = await import("@/lib/jobs/queue");
    await jobQueue().close().catch(() => undefined);
    for (const { projectId, repoDir } of cleanups) {
      await cleanupProject(projectId).catch(() => undefined);
      await rm(repoDir, { recursive: true, force: true });
    }
    const { prisma } = await import("@/lib/prisma");
    await prisma().$disconnect().catch(() => undefined);
  });

  it("processes an initial_index job end to end", async () => {
    const { enqueueJob } = await import("@/lib/jobs/queue");
    const { prisma } = await import("@/lib/prisma");
    const { projectId } = await makeProject();
    const jobId = await enqueueJob(projectId, "initial_index");

    await waitUntil(
      async () => (await prisma().job.findUnique({ where: { id: jobId } }))?.status === "completed",
      { label: "initial_index completion", timeoutMs: 90_000 },
    );
    const job = await prisma().job.findUnique({ where: { id: jobId } });
    expect(resultOf(job!.metadata).filesProcessed).toBe(5);
    expect((await prisma().project.findUnique({ where: { id: projectId } }))!.status).toBe("synced");
    expect(await prisma().file.count({ where: { projectId } })).toBe(5);
  });

  it("leaves a job cancelled when cancelled before the worker picks it up", async () => {
    const { enqueueJob, cancelJob } = await import("@/lib/jobs/queue");
    const { prisma } = await import("@/lib/prisma");
    const { projectId } = await makeProject();
    await worker!.pause();
    try {
      const jobId = await enqueueJob(projectId, "initial_index");
      expect(await cancelJob(jobId)).toBe(true);
    } finally {
      await worker!.resume();
    }
    await sleep(3_000);
    // The job id is the one just cancelled; re-read via a fresh job listing.
    const jobs = await prisma().job.findMany({ where: { projectId } });
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe("cancelled");
    expect(await prisma().file.count({ where: { projectId } })).toBe(0);
  });

  it("never runs two jobs for the same project concurrently", async () => {
    const { enqueueJob } = await import("@/lib/jobs/queue");
    const { prisma } = await import("@/lib/prisma");
    const { projectId, repoDir } = await makeProject();
    await mkdir(join(repoDir, "src/bulk"), { recursive: true });
    for (let i = 0; i < 40; i++) {
      const lines = Array.from({ length: 30 }, (_, l) => `  const v${l} = ${l};`).join("\n");
      await writeFile(join(repoDir, `src/bulk/f${i}.ts`), `export function bulk${i}(): number {\n${lines}\n  return v0;\n}\n`);
    }
    await gitCommit(repoDir, "add bulk files");

    const first = await enqueueJob(projectId, "initial_index");
    const second = await enqueueJob(projectId, "incremental_index");
    await waitUntil(
      async () => {
        const rows = await prisma().job.findMany({ where: { id: { in: [first, second] } } });
        return rows.length === 2 && rows.every((j) => j.status === "completed");
      },
      { label: "both project jobs completion", timeoutMs: 90_000 },
    );

    const [a, b] = await Promise.all([
      prisma().job.findUnique({ where: { id: first } }),
      prisma().job.findUnique({ where: { id: second } }),
    ]);
    // The advisory-lock claim serializes per project: execution intervals
    // [startedAt, completedAt] must be disjoint, whichever ran first.
    expect(a!.startedAt).not.toBeNull();
    expect(b!.startedAt).not.toBeNull();
    const disjoint =
      a!.startedAt!.getTime() >= b!.completedAt!.getTime() ||
      b!.startedAt!.getTime() >= a!.completedAt!.getTime();
    expect(disjoint).toBe(true);
    const processed = [resultOf(a!.metadata).filesProcessed, resultOf(b!.metadata).filesProcessed].sort();
    expect(processed).toEqual([0, 45]);
  });

  it("delete_project removes project, collection and job rows without leaving a failed job", async () => {
    const { deleteProject } = await import("@/lib/projects/service");
    const { runIndexJob } = await import("@/lib/indexing/pipeline");
    const { prisma } = await import("@/lib/prisma");
    const { collectionFor, qdrant } = await import("@/lib/qdrant");
    const { workspaceForProject } = await import("@/lib/git/workspace");
    const { projectId } = await makeProject();
    await runIndexJob({ projectId, mode: "initial" });
    expect((await qdrant().collectionExists(collectionFor(projectId))).exists).toBe(true);

    await deleteProject(projectId);
    await waitUntil(
      async () => (await prisma().project.findUnique({ where: { id: projectId } })) === null,
      { label: "project deletion", timeoutMs: 90_000 },
    );
    expect(await prisma().job.count({ where: { projectId } })).toBe(0);
    expect(
      await prisma().job.count({ where: { projectId, status: "failed" } }),
    ).toBe(0);
    expect((await qdrant().collectionExists(collectionFor(projectId))).exists).toBe(false);
    await expect(stat(workspaceForProject(projectId))).rejects.toThrow();
  });

  it("concurrent deduped enqueues converge on a single job row", async () => {
    const { enqueueJob } = await import("@/lib/jobs/queue");
    const { prisma } = await import("@/lib/prisma");
    const { projectId } = await makeProject();
    const ids = await Promise.all(
      Array.from({ length: 8 }, () => enqueueJob(projectId, "initial_index", { dedupe: true })),
    );
    expect(new Set(ids).size).toBe(1);
    expect(await prisma().job.count({ where: { projectId } })).toBe(1);
  });

  it("reconcileQueuedJobs re-enqueues a queued row that never reached BullMQ", async () => {
    const { prisma } = await import("@/lib/prisma");
    const { reconcileQueuedJobs } = await import("@/worker/index");
    const { projectId } = await makeProject();
    // Simulates a crash between the PostgreSQL row write and the BullMQ add.
    const orphan = await prisma().job.create({
      data: {
        projectId,
        type: "initial_index",
        status: "queued",
        createdAt: new Date(Date.now() - 120_000),
      },
    });
    expect(await reconcileQueuedJobs()).toBeGreaterThanOrEqual(1);
    await waitUntil(
      async () => (await prisma().job.findUnique({ where: { id: orphan.id } }))?.status === "completed",
      { label: "reconciled job completion", timeoutMs: 90_000 },
    );
  });

  function spawnWorkerProcess(): { child: ChildProcess; output: () => string; exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> } {
    const child = spawn(process.execPath, ["--import", "tsx", "src/worker/index.ts"], {
      cwd: process.cwd(),
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let text = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    return { child, output: () => text, exited };
  }

  async function awaitExit(
    spawned: ReturnType<typeof spawnWorkerProcess>,
  ): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    const outcome = await Promise.race([
      spawned.exited,
      sleep(30_000).then(() => {
        spawned.child.kill("SIGKILL");
        throw new Error(`worker did not exit within 30s; output:\n${spawned.output()}`);
      }),
    ]);
    return outcome;
  }

  it("a spawned worker exits 0 and logs shutdown on SIGTERM (direct node --import tsx, no npm wrapper)", async () => {
    const spawned = spawnWorkerProcess();
    try {
      await waitUntil(async () => spawned.output().includes("[worker] started"), {
        label: "spawned worker startup",
        timeoutMs: 60_000,
        intervalMs: 100,
      });
      spawned.child.kill("SIGTERM");
      const { code, signal } = await awaitExit(spawned);
      expect(signal).toBeNull();
      expect(code).toBe(0);
      expect(spawned.output()).toContain("[worker] SIGTERM received");
    } finally {
      if (spawned.child.exitCode === null) spawned.child.kill("SIGKILL");
    }
  });

  it("a second SIGTERM forces a spawned worker to exit promptly with code 0", async () => {
    const spawned = spawnWorkerProcess();
    try {
      await waitUntil(async () => spawned.output().includes("[worker] started"), {
        label: "spawned worker startup (double signal)",
        timeoutMs: 60_000,
        intervalMs: 100,
      });
      spawned.child.kill("SIGTERM");
      spawned.child.kill("SIGTERM");
      const { code, signal } = await awaitExit(spawned);
      expect(signal).toBeNull();
      expect(code).toBe(0);
    } finally {
      if (spawned.child.exitCode === null) spawned.child.kill("SIGKILL");
    }
  });
});
