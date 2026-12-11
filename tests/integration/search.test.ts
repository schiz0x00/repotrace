import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cleanupProject,
  createProjectRow,
  gitCommit,
  makeTempRepoCopy,
  randomSuffix,
  requireInfra,
} from "../helpers";

const run = process.env.RUN_INTEGRATION === "1";

const CLOSED_EMBEDDING_URL = "http://127.0.0.1:59999";

const CHECKS_TEST_FILE = `import { OrderService } from '../orders/service';

describe('checks', () => {
  it('cancels an order through the service', () => {
    const svc = new OrderService();
    svc.cancelOrder('o-9');
  });
});
`;

function callersFile(count: number): string {
  return Array.from({ length: count }, (_, i) => `export function caller${i}() { return Order.findById("o1"); }`).join(
    "\n",
  );
}

describe.runIf(run)("search: natural language, filters and degradation", () => {
  let projectId = "";
  let repoDir = "";
  let degradedProjectId = "";
  let degradedRepoDir = "";

  beforeAll(async () => {
    await requireInfra(["db", "qdrant", "embeddings"]);
    const { preloadGrammars } = await import("@/lib/indexing/parser");
    await preloadGrammars();
    repoDir = await makeTempRepoCopy();
    await mkdir(join(repoDir, "src/verify"), { recursive: true });
    await writeFile(join(repoDir, "src/verify/checks.test.ts"), CHECKS_TEST_FILE);
    await mkdir(join(repoDir, "src/generated"), { recursive: true });
    await writeFile(join(repoDir, "src/generated/callers.ts"), `${callersFile(650)}\n`);
    await gitCommit(repoDir, "add checks test and generated callers");
    const project = await createProjectRow(`test-${randomSuffix()}`, `file://${repoDir}`);
    projectId = project.id;
    const { runIndexJob } = await import("@/lib/indexing/pipeline");
    await runIndexJob({ projectId, mode: "initial" });
  });

  afterAll(async () => {
    if (projectId) await cleanupProject(projectId);
    if (repoDir) await rm(repoDir, { recursive: true, force: true });
    if (degradedProjectId) await cleanupProject(degradedProjectId);
    if (degradedRepoDir) await rm(degradedRepoDir, { recursive: true, force: true });
  });

  it("finds results for multi-word natural-language lexical queries", async () => {
    const { searchProject } = await import("@/lib/search/search");
    const res = await searchProject(projectId, "when a pickup reservation expires customer notified", {
      mode: "lexical",
      limit: 10,
    });
    expect(res.items.length).toBeGreaterThan(0);
    expect(res.items.map((i) => i.path)).toContain("docs/FLOWS.md");
  });

  it("finds results for multi-word natural-language hybrid queries", async () => {
    const { searchProject } = await import("@/lib/search/search");
    const res = await searchProject(projectId, "list all pending orders by state", {
      mode: "hybrid",
      limit: 10,
    });
    expect(res.items.length).toBeGreaterThan(0);
    expect(res.items.map((i) => i.path)).toContain("src/orders/service.ts");
    expect(res.sources.lexical).toBeGreaterThan(0);
  });

  it("applies the languages filter to lexical, semantic, symbol and hybrid search", async () => {
    const { searchProject } = await import("@/lib/search/search");

    const lexicalPy = await searchProject(projectId, "cancelled", {
      mode: "lexical",
      languages: ["python"],
      limit: 10,
    });
    expect(lexicalPy.items.length).toBeGreaterThan(0);
    expect(lexicalPy.items.every((i) => i.language === "python")).toBe(true);

    const semanticPy = await searchProject(projectId, "cancelled order notification", {
      mode: "semantic",
      languages: ["python"],
      limit: 5,
    });
    expect(semanticPy.items.length).toBeGreaterThan(0);
    expect(semanticPy.items.every((i) => i.language === "python")).toBe(true);

    const symbolPy = await searchProject(projectId, "Order", {
      mode: "symbol",
      languages: ["python"],
      limit: 20,
    });
    expect(symbolPy.items.every((i) => i.language === "python")).toBe(true);

    const hybridPy = await searchProject(projectId, "notify expiring customer", {
      mode: "hybrid",
      languages: ["python"],
      limit: 10,
    });
    expect(hybridPy.items.length).toBeGreaterThan(0);
    expect(hybridPy.items.every((i) => i.language === "python")).toBe(true);
  });

  it("applies the chunkTypes filter to lexical, semantic, symbol and hybrid search", async () => {
    const { searchProject } = await import("@/lib/search/search");

    const lexicalTest = await searchProject(projectId, "cancelOrder checks", {
      mode: "lexical",
      chunkTypes: ["test"],
      limit: 10,
    });
    expect(lexicalTest.items.length).toBeGreaterThan(0);
    expect(lexicalTest.items.every((i) => i.chunkType === "test")).toBe(true);

    const semanticDocs = await searchProject(projectId, "expiry flow notification", {
      mode: "semantic",
      chunkTypes: ["documentation"],
      limit: 5,
    });
    expect(semanticDocs.items.length).toBeGreaterThan(0);
    expect(semanticDocs.items.every((i) => i.chunkType === "documentation")).toBe(true);

    const symbolCode = await searchProject(projectId, "OrderRepository", {
      mode: "symbol",
      chunkTypes: ["code"],
      limit: 5,
    });
    expect(symbolCode.items.length).toBeGreaterThan(0);
    expect(symbolCode.items.every((i) => i.chunkType === "code")).toBe(true);

    const symbolDocs = await searchProject(projectId, "Expiry", {
      mode: "symbol",
      chunkTypes: ["documentation"],
      limit: 5,
    });
    expect(symbolDocs.items.length).toBeGreaterThan(0);
    expect(symbolDocs.items.every((i) => i.chunkType === "documentation")).toBe(true);
    expect(symbolDocs.items.map((i) => i.path)).toContain("docs/FLOWS.md");

    const hybridDocs = await searchProject(projectId, "pickup reservation expires notification", {
      mode: "hybrid",
      chunkTypes: ["documentation"],
      limit: 10,
    });
    expect(hybridDocs.items.length).toBeGreaterThan(0);
    expect(hybridDocs.items.every((i) => i.chunkType === "documentation")).toBe(true);
  });

  it("matches a bare identifier against a dotted call site in lexical mode", async () => {
    const { searchProject } = await import("@/lib/search/search");
    // The only occurrence in this chunk is the call site `svc.cancelOrder`:
    // PostgreSQL tokenises that as one lexeme, so this only matches because
    // the index also contains the punctuation-split copy of the content.
    const res = await searchProject(projectId, "cancelOrder", {
      mode: "lexical",
      chunkTypes: ["test"],
      limit: 10,
    });
    expect(res.items.map((i) => i.path)).toContain("src/verify/checks.test.ts");
    expect(res.items.every((i) => i.chunkType === "test")).toBe(true);
  });

  it("returns symbol hits with content and a real chunk id", async () => {
    const { searchProject } = await import("@/lib/search/search");
    const res = await searchProject(projectId, "OrderRepository", { mode: "symbol", limit: 5 });
    expect(res.items.length).toBeGreaterThan(0);
    expect(res.items.map((i) => i.symbol)).toContain("OrderRepository");
    const hit = res.items.find((i) => i.symbol === "OrderRepository")!;
    expect(hit.chunkId).not.toBeNull();
    expect(hit.chunkId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(hit.content).toContain("OrderRepository");
  });

  it("findReferences still finds the caller beyond 600 synthetic symbols", async () => {
    const { findReferences } = await import("@/lib/search/structural");
    const refs = await findReferences(projectId, "Order.findById", 700);
    const names = refs.map((r) => r.qualifiedName);
    expect(names).toContain("caller0");
    expect(names).toContain("caller649");
    expect(names).toContain("OrderService.cancelOrder");
    expect(refs.length).toBeGreaterThanOrEqual(651);
  });

  it("findTests finds a test file whose path does not contain the symbol name", async () => {
    const { findTests } = await import("@/lib/search/structural");
    const hits = await findTests(projectId, "cancelOrder");
    const paths = hits.map((h) => h.path);
    expect(paths).toContain("src/verify/checks.test.ts");
    expect("src/verify/checks.test.ts").not.toContain("cancelOrder");
  });

  it("hybrid search degrades to lexical+symbol with a warning when embeddings are down", async () => {
    const { runIndexJob } = await import("@/lib/indexing/pipeline");
    const { searchProject } = await import("@/lib/search/search");
    const { prisma } = await import("@/lib/prisma");
    degradedRepoDir = await makeTempRepoCopy();
    const project = await createProjectRow(`test-${randomSuffix()}`, `file://${degradedRepoDir}`);
    degradedProjectId = project.id;
    await runIndexJob({ projectId: degradedProjectId, mode: "initial" });
    // Point embeddings at a closed port only AFTER indexing succeeded.
    await prisma().project.update({
      where: { id: degradedProjectId },
      data: { embeddingApiUrl: CLOSED_EMBEDDING_URL },
    });

    const res = await searchProject(degradedProjectId, "cancelled order notification", {
      mode: "hybrid",
      limit: 10,
    });
    expect(res.items.length).toBeGreaterThan(0);
    expect(res.sources.vector).toBe(0);
    expect(res.sources.lexical).toBeGreaterThan(0);
    expect(res.warnings.some((w) => w.includes("Semantic search unavailable"))).toBe(true);

    // Explicit semantic mode must fail loudly instead of degrading.
    await expect(
      searchProject(degradedProjectId, "cancelled order", { mode: "semantic", limit: 5 }),
    ).rejects.toThrow(/Could not embed|Semantic|embedding/i);
  });
});
