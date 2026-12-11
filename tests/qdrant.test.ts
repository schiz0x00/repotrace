import { beforeEach, describe, expect, it, vi } from "vitest";

interface FakeClientOptions {
  timeout?: number;
}

const state = vi.hoisted(() => ({
  instances: [] as Array<{ opts: FakeClientOptions }>,
  deleteError: null as unknown,
}));

vi.mock("@qdrant/js-client-rest", () => ({
  QdrantClient: class FakeQdrantClient {
    opts: FakeClientOptions;
    constructor(opts: FakeClientOptions) {
      this.opts = opts;
      state.instances.push(this);
    }
    async delete(): Promise<void> {
      if (state.deleteError) throw state.deleteError;
    }
  },
}));

beforeEach(() => {
  vi.resetModules();
  state.instances.length = 0;
  state.deleteError = null;
});

describe("qdrant client", () => {
  it("uses an explicit 60s request timeout instead of the client default of 300s", async () => {
    const { qdrant } = await import("@/lib/qdrant");
    qdrant();
    expect(state.instances).toHaveLength(1);
    expect(state.instances[0].opts.timeout).toBe(60_000);
  });

  it("treats a missing collection as success when deleting stale vectors", async () => {
    const { deleteStaleVectorsForFile } = await import("@/lib/qdrant");
    state.deleteError = { status: 404, message: "collection not found" };
    await expect(deleteStaleVectorsForFile("p1", "f1", ["point-1"])).resolves.toBeUndefined();
  });

  it("treats a missing collection as success when deleting other embedding versions", async () => {
    const { deleteOtherVersions } = await import("@/lib/qdrant");
    state.deleteError = { status: 404, message: "collection not found" };
    await expect(deleteOtherVersions("p1", 2)).resolves.toBeUndefined();
  });

  it("still surfaces non-404 delete failures", async () => {
    const { deleteStaleVectorsForFile } = await import("@/lib/qdrant");
    state.deleteError = Object.assign(new Error("qdrant exploded"), { status: 500 });
    await expect(deleteStaleVectorsForFile("p1", "f1", [])).rejects.toThrow(/qdrant exploded/);
  });
});
