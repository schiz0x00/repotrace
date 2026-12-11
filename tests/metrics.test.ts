import { describe, expect, it } from "vitest";
import { summarize } from "@/lib/metrics";

describe("summarize", () => {
  it("returns null for no samples", () => {
    expect(summarize([])).toBeNull();
  });

  it("summarizes a single sample", () => {
    expect(summarize([42])).toEqual({ count: 1, sum: 42, avg: 42, min: 42, max: 42, p95: 42 });
  });

  it("computes p95 by nearest rank (20 samples -> 19th value)", () => {
    const summary = summarize([20, 1, 19, 2, 18, 3, 17, 4, 16, 5, 15, 6, 14, 7, 13, 8, 12, 9, 11, 10]);
    expect(summary).not.toBeNull();
    expect(summary!.count).toBe(20);
    expect(summary!.sum).toBe(210);
    expect(summary!.avg).toBe(10.5);
    expect(summary!.min).toBe(1);
    expect(summary!.max).toBe(20);
    expect(summary!.p95).toBe(19);
  });

  it("does not mutate the input array", () => {
    const input = [3, 1, 2];
    summarize(input);
    expect(input).toEqual([3, 1, 2]);
  });
});
