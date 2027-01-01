import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  order: [] as string[],
  /** The stored list. */
  patterns: [] as string[],
  jobCreate: vi.fn(),
  projectCreate: vi.fn(),
  addToQueue: vi.fn(),
  enqueueJob: vi.fn(),
}));

vi.mock("@/lib/prisma", () => {
  const tx = {
    $executeRaw: async () => 0,
    project: {
      findUnique: async () => ({ excludePatterns: mocks.patterns }),
      update: async ({ data }: { data: { excludePatterns?: string[] } }) => {
        mocks.patterns = data.excludePatterns ?? mocks.patterns;
        return { id: "p1", excludePatterns: mocks.patterns, embeddingVersion: null, repository: null };
      },
    },
    job: { create: mocks.jobCreate },
  };
  return {
    prisma: () => ({
      project: { create: mocks.projectCreate },
      $transaction: async (run: (client: typeof tx) => Promise<unknown>) => {
        const result = await run(tx);
        mocks.order.push("commit");
        return result;
      },
    }),
  };
});

vi.mock("@/lib/jobs/queue", () => ({
  addToQueue: mocks.addToQueue,
  enqueueJob: mocks.enqueueJob,
}));

import { createProject, updateProject } from "@/lib/projects/service";

beforeEach(() => {
  mocks.order.length = 0;
  mocks.patterns = ["docs", "**/*.snap"];
  let jobs = 0;
  mocks.jobCreate.mockReset().mockImplementation(async () => {
    mocks.order.push("job row");
    return { id: `job-${++jobs}` };
  });
  mocks.addToQueue.mockReset().mockImplementation(async () => {
    mocks.order.push("enqueue");
  });
  mocks.enqueueJob.mockReset();
  mocks.projectCreate.mockReset().mockResolvedValue({ id: "p1" });
});

describe("updateProject exclude patterns", () => {
  it("creates a queued initial_index job in the transaction and enqueues it after commit", async () => {
    const updated = await updateProject("p1", { excludePatterns: ["docs"] });
    expect(updated).toMatchObject({ id: "p1", excludePatterns: ["docs"], indexJobId: "job-1" });
    expect(updated).toHaveProperty("embeddingVersion");
    expect(mocks.order).toEqual(["job row", "commit", "enqueue"]);
    expect(mocks.jobCreate).toHaveBeenCalledTimes(1);
    expect(mocks.jobCreate.mock.calls[0][0].data).toEqual({
      projectId: "p1",
      type: "initial_index",
      status: "queued",
      metadata: { source: "exclude_patterns" },
    });
    expect(mocks.addToQueue).toHaveBeenCalledWith({ jobId: "job-1", projectId: "p1", type: "initial_index" });
  });

  it("queues when the list is cleared", async () => {
    await expect(updateProject("p1", { excludePatterns: [] })).resolves.toMatchObject({ indexJobId: "job-1" });
  });

  it.each([
    ["unchanged", { excludePatterns: ["docs", "**/*.snap"] }],
    ["reordered", { excludePatterns: ["**/*.snap", "docs"] }],
    ["omitted", { name: "Renamed" }],
  ])("queues nothing when the list is %s", async (_, input) => {
    await expect(updateProject("p1", input)).resolves.toMatchObject({ indexJobId: null });
    expect(mocks.jobCreate).not.toHaveBeenCalled();
    expect(mocks.addToQueue).not.toHaveBeenCalled();
  });

  it("saves a reordered list", async () => {
    await updateProject("p1", { excludePatterns: ["**/*.snap", "docs"] });
    expect(mocks.patterns).toEqual(["**/*.snap", "docs"]);
  });

  it("creates a new job for every change, whatever is already queued or running", async () => {
    const first = await updateProject("p1", { excludePatterns: ["a"] });
    const second = await updateProject("p1", { excludePatterns: ["b"] });
    expect([first.indexJobId, second.indexJobId]).toEqual(["job-1", "job-2"]);
    // The deduplicating path could hand back a job that read the old list.
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });

  it("succeeds and leaves the job row queued when Redis is unavailable", async () => {
    mocks.addToQueue.mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(updateProject("p1", { excludePatterns: [] })).resolves.toMatchObject({
      excludePatterns: [],
      indexJobId: "job-1",
    });
    // The mock has no job.update: marking the row failed would throw.
  });

  it("does not hang when the enqueue never settles", async () => {
    // What the real queue does while it has never reached Redis.
    mocks.addToQueue.mockReturnValue(new Promise(() => undefined));
    vi.useFakeTimers();
    try {
      const pending = updateProject("p1", { excludePatterns: [] });
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(pending).resolves.toMatchObject({ indexJobId: "job-1" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("createProject exclude patterns", () => {
  it("stores the list and queues nothing", async () => {
    await createProject({ name: "a", repoUrl: "https://github.com/o/r", excludePatterns: ["secrets"] });
    expect(mocks.projectCreate.mock.calls[0][0].data.excludePatterns).toEqual(["secrets"]);
    expect(mocks.jobCreate).not.toHaveBeenCalled();
    expect(mocks.addToQueue).not.toHaveBeenCalled();
    expect(mocks.enqueueJob).not.toHaveBeenCalled();
  });
});
