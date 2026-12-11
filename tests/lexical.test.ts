import { describe, expect, it } from "vitest";
import { buildTsQuery, escapeLike } from "@/lib/search/lexical";

describe("buildTsQuery", () => {
  it("ORs the words of a natural-language query", () => {
    expect(buildTsQuery("when a pickup reservation expires")).toBe(
      "when | a | pickup | reservation | expires",
    );
  });

  it("lowercases and dedupes terms", () => {
    expect(buildTsQuery("Order ORDER order")).toBe("order");
  });

  it("strips tsquery operators and punctuation so input cannot inject syntax", () => {
    const query = buildTsQuery("a & b | !c:d <-> e()");
    expect(query).toBe("a | b | c | d | e");
    expect(query).not.toContain("&");
    expect(query).not.toContain("<->");
  });

  it("splits dotted identifiers into searchable terms", () => {
    expect(buildTsQuery("OrderService.cancelOrder")).toBe("orderservice | cancelorder");
  });

  it("keeps unicode letters and digits", () => {
    expect(buildTsQuery("café über2")).toBe("café | über2");
  });

  it("returns null when there is nothing searchable", () => {
    expect(buildTsQuery("")).toBeNull();
    expect(buildTsQuery("   ")).toBeNull();
    expect(buildTsQuery("!!! && ||")).toBeNull();
  });

  it("caps the number of terms", () => {
    const words = Array.from({ length: 60 }, (_, i) => `w${i}`).join(" ");
    const terms = buildTsQuery(words)!.split(" | ");
    expect(terms).toHaveLength(32);
    expect(terms[0]).toBe("w0");
    expect(terms[31]).toBe("w31");
  });
});

describe("escapeLike", () => {
  it("escapes LIKE/ILIKE metacharacters", () => {
    expect(escapeLike("100%_coverage\\done")).toBe("100\\%\\_coverage\\\\done");
    expect(escapeLike("%")).toBe("\\%");
    expect(escapeLike("_")).toBe("\\_");
  });

  it("leaves ordinary text unchanged", () => {
    expect(escapeLike("OrderService.cancelOrder")).toBe("OrderService.cancelOrder");
    expect(escapeLike("")).toBe("");
  });
});
