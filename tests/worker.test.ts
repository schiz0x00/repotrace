import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queueDepth: vi.fn(),
  recordMetric: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/jobs/queue", () => ({
  QUEUE_NAME: "repotrace",
  WORKER_HEARTBEAT_KEY: "repotrace:worker:heartbeat",
  addToQueue: vi.fn(),
  createRedisConnection: vi.fn(),
  jobQueue: vi.fn(),
  queueDepth: mocks.queueDepth,
}));

vi.mock("@/lib/metrics", () => ({
  recordMetric: mocks.recordMetric,
  pruneObservabilityData: vi.fn().mockResolvedValue(0),
}));

import { formatWorkerError, recordQueueDepthMetric } from "@/worker/index";

beforeEach(() => {
  mocks.queueDepth.mockReset();
  mocks.recordMetric.mockReset().mockResolvedValue(undefined);
});

describe("formatWorkerError", () => {
  it("renders an empty-message error from its name and code instead of an empty string", () => {
    const err = Object.assign(new Error(""), { code: "ECONNREFUSED" });
    const formatted = formatWorkerError(err);
    expect(formatted).toContain("ECONNREFUSED");
    expect(formatted.length).toBeGreaterThan(0);
  });

  it("keeps the message and error code for ordinary errors", () => {
    const err = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:6379"), { code: "ECONNREFUSED" });
    expect(formatWorkerError(err)).toContain("connect ECONNREFUSED 127.0.0.1:6379");
  });

  it("never leaks credentials embedded in a URL in the message", () => {
    const err = new Error("failed to connect to redis://operator:s3cr3tpass@redis.internal:6379/0");
    const formatted = formatWorkerError(err);
    expect(formatted).not.toContain("s3cr3tpass");
    expect(formatted).not.toContain("operator");
    expect(formatted).toContain("***@redis.internal");
  });

  it("renders non-Error values and falls back for empty ones", () => {
    expect(formatWorkerError("plain failure")).toBe("plain failure");
    expect(formatWorkerError(undefined)).toBe("undefined");
    expect(formatWorkerError(new Error(""))).toBe("unknown error");
  });
});

describe("recordQueueDepthMetric", () => {
  it("records a non-negative queue depth", async () => {
    mocks.queueDepth.mockResolvedValue(7);
    await recordQueueDepthMetric();
    expect(mocks.recordMetric).toHaveBeenCalledWith("queue_depth", 7);
  });

  it("records zero depth (an idle queue is a real sample)", async () => {
    mocks.queueDepth.mockResolvedValue(0);
    await recordQueueDepthMetric();
    expect(mocks.recordMetric).toHaveBeenCalledWith("queue_depth", 0);
  });

  it("does not record the -1 sentinel when Redis is unreachable", async () => {
    mocks.queueDepth.mockResolvedValue(-1);
    await recordQueueDepthMetric();
    expect(mocks.recordMetric).not.toHaveBeenCalled();
  });
});
