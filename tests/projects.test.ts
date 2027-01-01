import { afterEach, describe, expect, it } from "vitest";
import {
  createProject,
  createProjectSchema,
  normalizeRepoUrl,
  slugify,
  updateProjectSchema,
} from "@/lib/projects/service";
import { resetEnvCache } from "@/lib/env";
import { AppError } from "@/lib/errors";

const ORIGINAL_ENV = {
  NODE_ENV: process.env.NODE_ENV,
  ALLOW_LOCAL_REPOS: process.env.ALLOW_LOCAL_REPOS,
};

/** `process.env.NODE_ENV` is typed read-only; tests still need to mutate it. */
function setEnv(key: string, value: string | undefined): void {
  const env = process.env as Record<string, string | undefined>;
  if (value === undefined) delete env[key];
  else env[key] = value;
}

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) setEnv(key, value);
  resetEnvCache();
});

describe("slugify", () => {
  it("lowercases and collapses whitespace/punctuation to dashes", () => {
    expect(slugify("My Cool Project")).toBe("my-cool-project");
    expect(slugify("  Hello   World  ")).toBe("hello-world");
    expect(slugify("user/api-server")).toBe("user-api-server");
  });

  it("strips leading and trailing separators", () => {
    expect(slugify("-hello-")).toBe("hello");
    expect(slugify("hello-")).toBe("hello");
  });

  it("falls back to 'project' for empty or non-alphanumeric names", () => {
    expect(slugify("")).toBe("project");
    expect(slugify("   ")).toBe("project");
    expect(slugify("你好")).toBe("project");
    expect(slugify("!!!")).toBe("project");
  });

  it("truncates to 60 characters", () => {
    const long = slugify("x".repeat(80));
    expect(long).toHaveLength(60);
  });

  it("strips unicode but keeps ascii letters and digits", () => {
    expect(slugify("café")).toBe("caf");
    expect(slugify("React 18")).toBe("react-18");
  });
});

describe("normalizeRepoUrl", () => {
  it("passes through supported URL schemes", () => {
    for (const url of [
      "https://github.com/owner/repo.git",
      "http://example.com/repo",
      "git@github.com:owner/repo.git",
      "ssh://git@example.com/repo",
      "file:///tmp/repo",
    ]) {
      expect(normalizeRepoUrl(url)).toBe(url);
    }
  });

  it("trims surrounding whitespace", () => {
    expect(normalizeRepoUrl("  https://github.com/owner/repo  ")).toBe("https://github.com/owner/repo");
  });

  it("canonicalises http(s) URLs through the URL parser", () => {
    expect(normalizeRepoUrl("https://github.com/owner/my repo")).toBe("https://github.com/owner/my%20repo");
    // Tabs are stripped by WHATWG URL parsing; storing the raw string would
    // hand git a different URL than the one that was validated.
    expect(normalizeRepoUrl("https://github.com/owner/re\tpo")).toBe("https://github.com/owner/repo");
  });

  it("expands provider shorthand", () => {
    expect(normalizeRepoUrl("github.com/owner/repo")).toBe("https://github.com/owner/repo");
    expect(normalizeRepoUrl("gitlab.com/owner/repo")).toBe("https://gitlab.com/owner/repo");
    expect(normalizeRepoUrl("bitbucket.org/owner/repo")).toBe("https://bitbucket.org/owner/repo");
  });

  it("rejects credentials embedded in http(s) URLs", () => {
    for (const url of [
      "https://user:password@github.com/owner/repo.git",
      "https://ghp_token123@github.com/owner/repo.git",
      "http://admin@132.1.1.1/repo",
    ]) {
      let thrown: unknown;
      try {
        normalizeRepoUrl(url);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AppError);
      expect((thrown as AppError).code).toBe("invalid_repo_url");
      expect((thrown as AppError).message).toMatch(/Do not embed credentials/);
    }
  });

  it("rejects garbage, unknown schemes and option-like strings", () => {
    for (const url of [
      "not a url",
      "garbage!",
      "",
      "ftp://example.com/repo",
      "ext::sh -c evil",
      "--upload-pack=touch /tmp/pwned",
      "-oProxyCommand=evil",
      "https://",
      "github.com/only-owner",
    ]) {
      expect(() => normalizeRepoUrl(url), url).toThrowError(AppError);
    }
  });

  it("allows file:// only when ALLOW_LOCAL_REPOS permits it", () => {
    // Default outside production (unit tests run with NODE_ENV=test).
    setEnv("NODE_ENV", "production");
    setEnv("ALLOW_LOCAL_REPOS", undefined);
    resetEnvCache();
    let thrown: unknown;
    try {
      normalizeRepoUrl("file:///tmp/repo");
    } catch (err) {
      thrown = err;
    }
    expect((thrown as AppError).code).toBe("local_repos_disabled");

    setEnv("ALLOW_LOCAL_REPOS", "true");
    resetEnvCache();
    expect(normalizeRepoUrl("file:///tmp/repo")).toBe("file:///tmp/repo");
  });
});

describe("branch name validation in project schemas", () => {
  const project = { name: "Demo", repoUrl: "https://github.com/owner/repo" };

  it("accepts ordinary branch names", () => {
    for (const branch of ["main", "feature/foo-bar_1.2", "release/v1.0", "dependabot/npm/pkg-1.0"]) {
      expect(createProjectSchema.safeParse({ ...project, defaultBranch: branch }).success, branch).toBe(true);
    }
  });

  it("rejects leading-dash, dotdot, spaced and empty branch names", () => {
    for (const branch of ["-evil", "--upload-pack=x", "a..b", "..", "has space", "trailing/", "x.lock", ""]) {
      const parsed = createProjectSchema.safeParse({ ...project, defaultBranch: branch });
      expect(parsed.success, branch).toBe(false);
    }
  });

  it("validates branch names on update too", () => {
    expect(updateProjectSchema.safeParse({ defaultBranch: "-bad" }).success).toBe(false);
    expect(updateProjectSchema.safeParse({ defaultBranch: "develop" }).success).toBe(true);
  });
});

describe("embedding apiUrl validation in project schemas", () => {
  const project = { name: "Demo", repoUrl: "https://github.com/owner/repo" };

  it("accepts http(s) embedding URLs", () => {
    for (const apiUrl of ["https://api.openai.com/v1", "http://localhost:11435"]) {
      expect(
        createProjectSchema.safeParse({ ...project, embedding: { apiUrl } }).success,
        apiUrl,
      ).toBe(true);
    }
  });

  it("rejects non-http(s) embedding URLs", () => {
    for (const apiUrl of ["ftp://example.com", "javascript:alert(1)", "not a url", "git@github.com:x/y"]) {
      expect(
        createProjectSchema.safeParse({ ...project, embedding: { apiUrl } }).success,
        apiUrl,
      ).toBe(false);
    }
  });

  it("rejects embedding URLs with embedded credentials (stored plaintext, echoed in responses)", () => {
    for (const apiUrl of ["https://user:pass@api.example.com/v1", "https://token@api.example.com"]) {
      expect(
        createProjectSchema.safeParse({ ...project, embedding: { apiUrl } }).success,
        apiUrl,
      ).toBe(false);
    }
  });

  it("allows clearing an embedding override with null on update", () => {
    expect(updateProjectSchema.safeParse({ embedding: { apiUrl: null } }).success).toBe(true);
    expect(updateProjectSchema.safeParse({ embedding: { apiUrl: "ftp://x" } }).success).toBe(false);
  });
});

describe("exclude patterns in project schemas", () => {
  const project = { name: "Demo", repoUrl: "https://github.com/owner/repo" };
  const schemas = [
    (excludePatterns: unknown) => createProjectSchema.safeParse({ ...project, excludePatterns }),
    (excludePatterns: unknown) => updateProjectSchema.safeParse({ excludePatterns }),
  ];

  it("normalises patterns and drops duplicates, keeping order", () => {
    for (const parse of schemas) {
      const result = parse([" /docs/ ", "./src/gen", "**/*.snap", "docs"]);
      expect(result.data?.excludePatterns).toEqual(["docs", "src/gen", "**/*.snap"]);
    }
  });

  it("accepts an empty list and leaves an omitted one out", () => {
    for (const parse of schemas) expect(parse([]).data?.excludePatterns).toEqual([]);
    expect(createProjectSchema.parse(project)).not.toHaveProperty("excludePatterns");
    expect(updateProjectSchema.parse({ name: "x" })).not.toHaveProperty("excludePatterns");
  });

  it("rejects invalid patterns with a message naming the pattern", () => {
    for (const parse of schemas) {
      for (const pattern of ["", "  ", "/", "./", "!a", "a\\b", "a\tb", "a//b", "//a", "../a", "foo**"]) {
        expect(parse([pattern]).success, JSON.stringify(pattern)).toBe(false);
      }
      expect(parse(["!keep"]).error?.issues[0].message).toMatch(/"!keep".*negated/);
    }
  });

  it("enforces the size limits", () => {
    const many = (count: number) => Array.from({ length: count }, (_, i) => `dir-${i}`);
    for (const parse of schemas) {
      expect(parse(many(100)).success).toBe(true);
      expect(parse(many(101)).success).toBe(false);
      expect(parse(["a".repeat(500)]).success).toBe(true);
      expect(parse(["a".repeat(501)]).success).toBe(false);
      expect(parse("docs").success).toBe(false);
    }
  });
});

describe("createProject validation", () => {
  it("rejects an invalid repository URL before touching the database", async () => {
    try {
      await createProject({ name: "invalid", repoUrl: "garbage!" });
      expect.unreachable("createProject should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe("invalid_repo_url");
      expect((err as AppError).status).toBe(400);
    }
  });
});
