import { describe, expect, it } from "vitest";
import { compileExcludePatterns, excludePatternError, normalizeExcludePattern } from "@/lib/indexing/exclude";

const matches = (pattern: string, path: string) => compileExcludePatterns([pattern])(path);

describe("compileExcludePatterns", () => {
  it("excludes nothing without patterns", () => {
    expect(compileExcludePatterns([])("src/a.ts")).toBe(false);
  });

  it("anchors patterns at the repository root", () => {
    expect(matches("*.ts", "a.ts")).toBe(true);
    expect(matches("*.ts", "src/a.ts")).toBe(false);
    expect(matches("docs", "src/docs/a.md")).toBe(false);
  });

  it("matches **/ at any depth, the root included", () => {
    expect(matches("**/*.generated.ts", "api.generated.ts")).toBe(true);
    expect(matches("**/*.generated.ts", "src/deep/api.generated.ts")).toBe(true);
    expect(matches("**/*.generated.ts", "src/api.ts")).toBe(false);
  });

  it("lets ** in the middle match zero or more segments", () => {
    expect(matches("src/**/test.ts", "src/test.ts")).toBe(true);
    expect(matches("src/**/test.ts", "src/a/b/test.ts")).toBe(true);
    expect(matches("src/**/test.ts", "lib/test.ts")).toBe(false);
    expect(matches("a/**/b/**/c", "a/x/b/y/z/c")).toBe(true);
    expect(matches("a/**/b/**/c", "a/x/c")).toBe(false);
  });

  it("excludes everything below a matched directory, but not near-miss names", () => {
    for (const pattern of ["docs/archive", "docs/archive/**", normalizeExcludePattern("docs/archive/")]) {
      expect(matches(pattern, "docs/archive/x.md"), pattern).toBe(true);
      expect(matches(pattern, "docs/archive/old/y.md"), pattern).toBe(true);
      expect(matches(pattern, "docs/archive-2/x.md"), pattern).toBe(false);
      expect(matches(pattern, "docs/x.md"), pattern).toBe(false);
    }
  });

  it("keeps * and ? within one segment", () => {
    expect(matches("src/*.ts", "src/a.ts")).toBe(true);
    expect(matches("src/*.ts", "src/a/b.ts")).toBe(false);
    expect(matches("src/a*c", "src/ac")).toBe(true);
    expect(matches("file?.md", "file1.md")).toBe(true);
    expect(matches("file?.md", "file.md")).toBe(false);
    expect(matches("file?.md", "file12.md")).toBe(false);
    expect(matches("a?b", "a/b")).toBe(false);
    expect(matches("file?.md", "file😀.md")).toBe(true);
  });

  it("treats every other character literally", () => {
    expect(matches("src/app/[slug]/page.tsx", "src/app/[slug]/page.tsx")).toBe(true);
    expect(matches("src/app/[slug]/page.tsx", "src/app/s/page.tsx")).toBe(false);
    for (const name of ["a.b", "{x,y}", "(group)", "c++"]) {
      expect(matches(name, name), name).toBe(true);
    }
    expect(matches("a.b", "axb")).toBe(false);
    expect(matches("{x,y}", "x")).toBe(false);
    expect(matches("c++", "cc")).toBe(false);
  });

  it("is case-sensitive and gives leading dots no special treatment", () => {
    expect(matches("Docs", "docs/a.md")).toBe(false);
    expect(matches("*", ".env")).toBe(true);
    expect(matches("**/*.yml", ".config/ci.yml")).toBe(true);
  });

  it("allows match-everything patterns", () => {
    expect(matches("**", "a")).toBe(true);
    expect(matches("**", "a/b/c.ts")).toBe(true);
  });

  it("excludes a path when any pattern matches", () => {
    const excluded = compileExcludePatterns(["docs", "**/*.snap"]);
    expect(excluded("docs/a.md")).toBe(true);
    expect(excluded("tests/x.snap")).toBe(true);
    expect(excluded("src/a.ts")).toBe(false);
  });

  it("stays fast on patterns that would make a backtracking regex explode", () => {
    const name = "a".repeat(5000);
    const excluded = compileExcludePatterns([
      "*a*a*a*a*a*a*a*a*b",
      "**/*a*a*a*a*b",
      "**/a*/**/a*/**/a*/**/b",
    ]);
    const started = performance.now();
    expect(excluded(`${"aaaa/".repeat(200)}${name}`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("normalizeExcludePattern", () => {
  it("trims and strips one leading / or ./ and a trailing /", () => {
    expect(normalizeExcludePattern("  /docs/  ")).toBe("docs");
    expect(normalizeExcludePattern("./src/gen")).toBe("src/gen");
    expect(normalizeExcludePattern(".github")).toBe(".github");
  });
});

describe("excludePatternError", () => {
  it("accepts ordinary patterns", () => {
    for (const pattern of ["docs/archive/**", "**/*.generated.ts", "src/app/[slug]", ".env", "a!b", "**"]) {
      expect(excludePatternError(pattern), pattern).toBeNull();
    }
  });

  it("rejects unsupported patterns", () => {
    for (const pattern of ["", "!keep", "a\\b", "a\u0000b", "a\nb", "a//b", "/a", "a/", ".", "a/./b", "../a", "foo**", "a/**b"]) {
      expect(excludePatternError(pattern), JSON.stringify(pattern)).not.toBeNull();
    }
  });
});
