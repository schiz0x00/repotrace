import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  order: [] as string[],
  updateMany: vi.fn(),
  enqueueJob: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: () => ({
    job: { updateMany: mocks.updateMany },
  }),
}));

vi.mock("@/lib/jobs/queue", () => ({
  enqueueJob: mocks.enqueueJob,
}));

import { deleteProject } from "@/lib/projects/service";

beforeEach(() => {
  mocks.order.length = 0;
  mocks.updateMany.mockReset().mockImplementation(async () => {
    mocks.order.push("cancel");
    return { count: 0 };
  });
  mocks.enqueueJob.mockReset().mockImplementation(async () => {
    mocks.order.push("enqueue");
    return "delete-job-id";
  });
});

describe("deleteProject", () => {
  it("enqueues the teardown before cancelling other jobs", async () => {
    await expect(deleteProject("proj-1")).resolves.toBe("delete-job-id");
    expect(mocks.order).toEqual(["enqueue", "cancel"]);
    expect(mocks.enqueueJob).toHaveBeenCalledWith("proj-1", "delete_project", { dedupe: true });
  });

  it("cancels nothing when enqueueing fails (Redis down -> 503 with project intact)", async () => {
    mocks.enqueueJob.mockRejectedValue(new Error("queue unavailable"));
    await expect(deleteProject("proj-1")).rejects.toThrow(/queue unavailable/);
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("still reports success when the best-effort cancel fails after enqueue", async () => {
    mocks.updateMany.mockRejectedValue(new Error("db hiccup"));
    await expect(deleteProject("proj-1")).resolves.toBe("delete-job-id");
  });
});
