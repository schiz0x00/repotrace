import { describe, expect, it } from "vitest";
import { apiErrorMessage, parsePatternLines } from "@/components/dashboard/types";
import { errorBody } from "@/lib/errors";
import { updateProjectSchema } from "@/lib/projects/service";

describe("parsePatternLines", () => {
  it("takes one pattern per line and ignores blank lines", () => {
    expect(parsePatternLines(" docs \r\n\n  \n**/*.snap\n")).toEqual(["docs", "**/*.snap"]);
    expect(parsePatternLines("")).toEqual([]);
  });
});

describe("apiErrorMessage", () => {
  it("shows why patterns were rejected", () => {
    const { error } = updateProjectSchema.safeParse({ excludePatterns: ["!a", "b\\c"] });
    const message = apiErrorMessage(errorBody(error), "fallback");
    expect(message).toContain('"!a": negated patterns');
    expect(message).toContain("backslashes are not allowed");
  });

  it("otherwise keeps the API message, or the fallback", () => {
    expect(apiErrorMessage({ error: { message: "Project not found" } }, "fallback")).toBe("Project not found");
    expect(apiErrorMessage(null, "fallback")).toBe("fallback");
  });
});
