import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Fault-injection switch for the webhook enqueue-failure test: when set,
// enqueueJob throws instead of touching Redis, while every other queue
// export keeps its real implementation.
const queueFault = vi.hoisted(() => ({ failEnqueue: false }));
vi.mock("@/lib/jobs/queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/jobs/queue")>();
  return {
    ...actual,
    enqueueJob: async (...args: Parameters<typeof actual.enqueueJob>) => {
      if (queueFault.failEnqueue) throw new Error("queue unavailable (fault injection)");
      return actual.enqueueJob(...args);
    },
  };
});
import { resetEnvCache } from "@/lib/env";
import { GET as listApiKeys, POST as createApiKeyRoute } from "@/app/api/v1/api-keys/route";
import { GET as getProjectWebhook } from "@/app/api/v1/projects/[idOrSlug]/webhook/route";
import { GET as health } from "@/app/api/v1/health/route";
import { GET as listProjects, POST as createProjectRoute } from "@/app/api/v1/projects/route";
import {
  GET as getProject,
  PATCH as patchProject,
  DELETE as deleteProjectRoute,
} from "@/app/api/v1/projects/[idOrSlug]/route";
import { POST as reindexProject } from "@/app/api/v1/projects/[idOrSlug]/reindex/route";
import { GET as getIndexStatus } from "@/app/api/v1/projects/[idOrSlug]/index-status/route";
import { GET as listFiles } from "@/app/api/v1/projects/[idOrSlug]/files/route";
import { GET as listJobs } from "@/app/api/v1/jobs/route";
import { GET as getDependencies } from "@/app/api/v1/projects/[idOrSlug]/symbols/[name]/dependencies/route";
import { POST as webhookGithub } from "@/app/api/v1/webhooks/github/route";
import { POST as mcpPost } from "@/app/mcp/route";
import { cleanupProject, createProjectRow, randomSuffix, requireInfra } from "../helpers";

const run = process.env.RUN_INTEGRATION === "1";
const BASE = "http://localhost";

function jsonRequest(url: string, token: string, method: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const params = (idOrSlug: string) => ({ params: Promise.resolve({ idOrSlug }) });

describe.runIf(run)("HTTP layer via direct route-handler calls", () => {
  let projectA = { id: "", slug: "" };
  let projectB = { id: "", slug: "" };
  let scopedKey = "";
  let unscopedKey = "";
  const projectIds: string[] = [];
  const apiKeyIds: string[] = [];
  const jobIds: string[] = [];
  const sessionUserIds: string[] = [];
  const originalSignupMode = process.env.SIGNUP_MODE;
  let sessionCookie = "";

  function setSignupMode(mode: "open" | "closed" | "first-user"): void {
    process.env.SIGNUP_MODE = mode;
    resetEnvCache();
  }

  async function makeApiKey(projectId: string | null): Promise<string> {
    const { prisma } = await import("@/lib/prisma");
    const { generateApiKey } = await import("@/lib/api-keys");
    const key = generateApiKey();
    const row = await prisma().apiKey.create({
      data: { name: `http-test-${randomSuffix()}`, keyPrefix: key.prefix, keyHash: key.hash, projectId },
    });
    apiKeyIds.push(row.id);
    return key.plaintext;
  }

  beforeAll(async () => {
    await requireInfra(["db", "redis", "qdrant"]);
    const a = await createProjectRow(`http-a-${randomSuffix()}`, "https://github.com/example/http-alpha");
    const b = await createProjectRow(`http-b-${randomSuffix()}`, "https://github.com/example/http-beta");
    projectA = { id: a.id, slug: a.slug };
    projectB = { id: b.id, slug: b.slug };
    projectIds.push(a.id, b.id);
    scopedKey = await makeApiKey(a.id);
    unscopedKey = await makeApiKey(null);

    // A real dashboard session for the session-only endpoints, created with
    // registration explicitly open (the shared database may already hold
    // accounts), and removed again in afterAll.
    setSignupMode("open");
    const { auth } = await import("@/lib/auth");
    const email = `http-session-${randomSuffix()}@example.com`;
    const password = "Repotrace-Test-123!";
    const createdUser = await auth.api.signUpEmail({
      body: { name: "HTTP Session User", email, password },
    });
    sessionUserIds.push(createdUser.user.id);
    // The session cookie value is signed by better-auth, so grab it from the
    // sign-in response's set-cookie header rather than using the raw token.
    const signIn = await auth.handler(
      new Request("http://localhost:3000/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      }),
    );
    sessionCookie = (signIn.headers.get("set-cookie") ?? "").split(";")[0];
    expect(sessionCookie).toContain("better-auth.session_token=");
  });

  afterAll(async () => {
    const { prisma } = await import("@/lib/prisma");
    const { cancelJob, jobQueue } = await import("@/lib/jobs/queue");
    for (const jobId of jobIds) await cancelJob(jobId).catch(() => undefined);
    for (const id of apiKeyIds) await prisma().apiKey.deleteMany({ where: { id } });
    for (const id of sessionUserIds) await prisma().user.deleteMany({ where: { id } });
    if (originalSignupMode === undefined) delete process.env.SIGNUP_MODE;
    else process.env.SIGNUP_MODE = originalSignupMode;
    resetEnvCache();
    for (const id of projectIds) await cleanupProject(id);
    await jobQueue().close().catch(() => undefined);
    await prisma().$disconnect().catch(() => undefined);
  });

  it("returns 401 without credentials", async () => {
    const res = await listProjects(new Request(`${BASE}/api/v1/projects`));
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error.code).toBe("authentication_required");
  });

  it("returns 400 validation_error for an invalid body and 400 invalid_json for malformed JSON", async () => {
    const invalid = await createProjectRoute(
      jsonRequest(`${BASE}/api/v1/projects`, unscopedKey, "POST", { name: "", repoUrl: 42 }),
    );
    expect(invalid.status).toBe(400);
    const invalidBody = await invalid.json();
    expect(invalidBody.error.code).toBe("validation_error");
    expect(Array.isArray(invalidBody.error.details)).toBe(true);

    const malformed = await createProjectRoute(
      new Request(`${BASE}/api/v1/projects`, {
        method: "POST",
        headers: { authorization: `Bearer ${unscopedKey}`, "content-type": "application/json" },
        body: "{not json",
      }),
    );
    expect(malformed.status).toBe(400);
    expect((await malformed.json()).error.code).toBe("invalid_json");
  });

  it("hides other projects from a project-scoped key (404) and lists only its own", async () => {
    const hidden = await getProject(
      new Request(`${BASE}/api/v1/projects/${projectB.slug}`, {
        headers: { authorization: `Bearer ${scopedKey}` },
      }),
      params(projectB.slug),
    );
    expect(hidden.status).toBe(404);
    expect((await hidden.json()).error.code).toBe("project_not_found");

    const own = await getProject(
      new Request(`${BASE}/api/v1/projects/${projectA.slug}`, {
        headers: { authorization: `Bearer ${scopedKey}` },
      }),
      params(projectA.slug),
    );
    expect(own.status).toBe(200);

    const list = await listProjects(
      new Request(`${BASE}/api/v1/projects`, { headers: { authorization: `Bearer ${scopedKey}` } }),
    );
    expect(list.status).toBe(200);
    const listBody = await list.json();
    expect(listBody.projects).toHaveLength(1);
    expect(listBody.projects[0].id).toBe(projectA.id);
  });

  it("rejects scoped-key writes with 403 (PATCH, DELETE, reindex, api-keys)", async () => {
    const patch = await patchProject(
      jsonRequest(`${BASE}/api/v1/projects/${projectA.slug}`, scopedKey, "PATCH", { name: "Renamed" }),
      params(projectA.slug),
    );
    expect(patch.status).toBe(403);
    expect((await patch.json()).error.code).toBe("read_only_credential");

    const del = await deleteProjectRoute(
      new Request(`${BASE}/api/v1/projects/${projectA.slug}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${scopedKey}` },
      }),
      params(projectA.slug),
    );
    expect(del.status).toBe(403);
    expect((await del.json()).error.code).toBe("read_only_credential");

    const reindex = await reindexProject(
      jsonRequest(`${BASE}/api/v1/projects/${projectA.slug}/reindex`, scopedKey, "POST", { type: "incremental" }),
      params(projectA.slug),
    );
    expect(reindex.status).toBe(403);

    const keys = await listApiKeys(
      new Request(`${BASE}/api/v1/api-keys`, { headers: { authorization: `Bearer ${scopedKey}` } }),
    );
    expect(keys.status).toBe(403);
    expect((await keys.json()).error.code).toBe("session_required");

    const createKey = await createApiKeyRoute(
      jsonRequest(`${BASE}/api/v1/api-keys`, scopedKey, "POST", { name: "nope" }),
    );
    expect(createKey.status).toBe(403);
  });

  it("session-only secret endpoints send cache-control: private, no-store", async () => {
    // POST /api/v1/api-keys returns a plaintext key exactly once.
    const createdKey = await createApiKeyRoute(
      new Request(`${BASE}/api/v1/api-keys`, {
        method: "POST",
        headers: { cookie: sessionCookie, "content-type": "application/json" },
        body: JSON.stringify({ name: `http-cache-test-${randomSuffix()}` }),
      }),
    );
    expect(createdKey.status).toBe(201);
    expect(createdKey.headers.get("cache-control")).toBe("private, no-store");
    const createdKeyBody = await createdKey.json();
    expect(typeof createdKeyBody.apiKey.key).toBe("string");
    apiKeyIds.push(createdKeyBody.apiKey.id);

    // GET /api/v1/projects/:slug/webhook returns the signing secret.
    const webhook = await getProjectWebhook(
      new Request(`${BASE}/api/v1/projects/${projectA.slug}/webhook`, {
        headers: { cookie: sessionCookie },
      }),
      params(projectA.slug),
    );
    expect(webhook.status).toBe(200);
    expect(webhook.headers.get("cache-control")).toBe("private, no-store");
    const webhookBody = await webhook.json();
    expect(typeof webhookBody.webhook.secret).toBe("string");
  });

  it("lets an unscoped key create a project and trigger a reindex job", async () => {
    const { prisma } = await import("@/lib/prisma");
    const { cancelJob } = await import("@/lib/jobs/queue");
    const created = await createProjectRoute(
      jsonRequest(`${BASE}/api/v1/projects`, unscopedKey, "POST", {
        name: `http-created-${randomSuffix()}`,
        repoUrl: `https://github.com/example/http-created-${randomSuffix()}`,
      }),
    );
    expect(created.status).toBe(201);
    const createdBody = await created.json();
    const createdProject = createdBody.project as { id: string; slug: string };
    projectIds.push(createdProject.id);

    const reindex = await reindexProject(
      jsonRequest(`${BASE}/api/v1/projects/${createdProject.slug}/reindex`, unscopedKey, "POST", {
        type: "incremental",
      }),
      params(createdProject.slug),
    );
    expect(reindex.status).toBe(202);
    const reindexBody = await reindex.json();
    expect(typeof reindexBody.jobId).toBe("string");
    jobIds.push(reindexBody.jobId);
    const job = await prisma().job.findUnique({ where: { id: reindexBody.jobId } });
    expect(job).not.toBeNull();
    expect(job!.type).toBe("incremental_index");
    expect(job!.projectId).toBe(createdProject.id);

    await cancelJob(reindexBody.jobId);
    expect((await prisma().job.findUnique({ where: { id: reindexBody.jobId } }))!.status).toBe("cancelled");
  });

  it("health anonymous returns only {status}", async () => {
    const res = await health(new Request(`${BASE}/api/v1/health`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body)).toEqual(["status"]);
    expect(body.status).toBe("healthy");
  });

  it("health with a project-scoped key returns 200 with statuses/counts only (no error strings, no qdrant version)", async () => {
    const res = await health(
      new Request(`${BASE}/api/v1/health`, { headers: { authorization: `Bearer ${scopedKey}` } }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.checks).toBeDefined();
    const errorKeys: string[] = [];
    const collect = (value: unknown, path: string): void => {
      if (typeof value !== "object" || value === null) return;
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        if (key === "error") errorKeys.push(`${path}.${key}`);
        collect(val, `${path}.${key}`);
      }
    };
    collect(body.checks, "checks");
    expect(errorKeys).toEqual([]);
    expect(body.checks.qdrant).not.toHaveProperty("version");
    expect(Object.keys(body.checks.qdrant)).toEqual(["healthy"]);
    expect(Object.keys(body.checks.postgres)).toEqual(["healthy"]);
    expect(typeof body.checks.postgres.healthy).toBe("boolean");
    expect(body.checks.embedding).not.toHaveProperty("error");
  });

  it("POST /mcp with a valid key and a body over 1 MiB returns 413 payload_too_large", async () => {
    const padded = {
      jsonrpc: "2.0",
      id: 99,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "repotrace-test", version: "1.0.0" },
        padding: "x".repeat(1024 * 1024 + 1024),
      },
    };
    const raw = JSON.stringify(padded);
    expect(Buffer.byteLength(raw)).toBeGreaterThan(1024 * 1024);
    const res = await mcpPost(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${unscopedKey}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: raw,
      }),
    );
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.error.code).toBe("payload_too_large");
  });

  it("MCP rejects a missing key with 401 and lists tools for a valid key", async () => {
    const initPayload = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "repotrace-test", version: "1.0.0" },
      },
    };
    const anonymous = await mcpPost(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify(initPayload),
      }),
    );
    expect(anonymous.status).toBe(401);

    const mcpCall = async (payload: unknown): Promise<Response> =>
      mcpPost(
        new Request(`${BASE}/mcp`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${unscopedKey}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify(payload),
        }),
      );

    const parseSse = async (res: Response): Promise<Array<Record<string, unknown>>> => {
      const text = await res.text();
      return text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice("data:".length).trim()) as Record<string, unknown>);
    };

    const initRes = await mcpCall(initPayload);
    expect(initRes.status).toBe(200);
    const initMessages = await parseSse(initRes);
    const initResult = initMessages.find((m) => m.id === 1)?.result as
      | { serverInfo?: { name?: string } }
      | undefined;
    expect(initResult?.serverInfo?.name).toBe("repotrace");

    await mcpCall({ jsonrpc: "2.0", method: "notifications/initialized" });

    const listRes = await mcpCall({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(listRes.status).toBe(200);
    const listMessages = await parseSse(listRes);
    const listResult = listMessages.find((m) => m.id === 2)?.result as
      | { tools?: Array<{ name: string }> }
      | undefined;
    const toolNames = (listResult?.tools ?? []).map((t) => t.name);
    expect(toolNames).toContain("search_code");
    expect(toolNames).toContain("list_projects");
    expect(toolNames).toContain("find_symbol");
  });

  it("webhook: bad signature writes no delivery row; valid signature processes and dedupes redelivery", async () => {
    const { prisma } = await import("@/lib/prisma");
    const { webhookSecretFor } = await import("@/lib/github/webhook");
    const { cancelJob } = await import("@/lib/jobs/queue");
    const suffix = randomSuffix();
    const repoName = `repo-${suffix}`;
    const project = await createProjectRow(
      `http-webhook-${suffix}`,
      `https://github.com/webhook-owner/${repoName}`,
    );
    projectIds.push(project.id);
    const secret = webhookSecretFor(project.id).secret;
    const rawBody = JSON.stringify({
      ref: "refs/heads/main",
      after: "a".repeat(40),
      repository: {
        full_name: `webhook-owner/${repoName}`,
        html_url: `https://github.com/webhook-owner/${repoName}`,
        clone_url: `https://github.com/webhook-owner/${repoName}.git`,
        ssh_url: `git@github.com:webhook-owner/${repoName}.git`,
      },
    });
    const sign = (value: string) =>
      `sha256=${createHmac("sha256", value).update(rawBody).digest("hex")}`;
    const webhookRequest = (deliveryId: string, signature: string) =>
      new Request(`${BASE}/api/v1/webhooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signature,
          "x-github-delivery": deliveryId,
          "x-github-event": "push",
        },
        body: rawBody,
      });

    const badDelivery = `bad-${suffix}`;
    const bad = await webhookGithub(webhookRequest(badDelivery, `sha256=${"0".repeat(64)}`));
    expect(bad.status).toBe(401);
    expect((await bad.json()).error.code).toBe("invalid_signature");
    expect(await prisma().webhookDelivery.count({ where: { deliveryId: badDelivery } })).toBe(0);

    const goodDelivery = `good-${suffix}`;
    const good = await webhookGithub(webhookRequest(goodDelivery, sign(secret)));
    expect(good.status).toBe(200);
    const goodBody = await good.json();
    expect(goodBody.status).toBe("processed");
    expect(goodBody.jobs).toHaveLength(1);
    expect(goodBody.jobs[0].projectId).toBe(project.id);
    jobIds.push(goodBody.jobs[0].jobId);
    const job = await prisma().job.findUnique({ where: { id: goodBody.jobs[0].jobId } });
    expect(job?.type).toBe("incremental_index");
    expect(await prisma().webhookDelivery.count({ where: { deliveryId: goodDelivery } })).toBe(1);

    const redelivered = await webhookGithub(webhookRequest(goodDelivery, sign(secret)));
    expect(redelivered.status).toBe(200);
    expect((await redelivered.json()).status).toBe("duplicate");
    expect(await prisma().webhookDelivery.count({ where: { deliveryId: goodDelivery } })).toBe(1);
    expect(
      await prisma().job.count({ where: { projectId: project.id, type: "incremental_index" } }),
    ).toBe(1);

    await cancelJob(goodBody.jobs[0].jobId).catch(() => undefined);
  });

  it("index-status: embeddingModel is null or non-empty and lastJob carries the project slug", async () => {
    const { prisma } = await import("@/lib/prisma");
    const job = await prisma().job.create({
      data: { projectId: projectA.id, type: "initial_index", status: "completed" },
    });
    jobIds.push(job.id);

    const res = await getIndexStatus(
      new Request(`${BASE}/api/v1/projects/${projectA.slug}/index-status`, {
        headers: { authorization: `Bearer ${scopedKey}` },
      }),
      params(projectA.slug),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    const status = body.indexStatus as {
      embeddingModel: string | null;
      activeJob: { project: { slug: string } } | null;
      lastJob: { id: string; project: { slug: string } } | null;
    };
    expect(
      status.embeddingModel === null ||
        (typeof status.embeddingModel === "string" && status.embeddingModel.length > 0),
    ).toBe(true);
    expect(status.lastJob).not.toBeNull();
    expect(status.lastJob!.project.slug).toBe(projectA.slug);
    if (status.activeJob) expect(status.activeJob.project.slug).toBe(projectA.slug);
  });

  it("GET /api/v1/jobs with a project-scoped key ignores the project parameter (no 404 oracle)", async () => {
    const { prisma } = await import("@/lib/prisma");
    const ownJob = await prisma().job.create({
      data: { projectId: projectA.id, type: "incremental_index", status: "completed" },
    });
    const otherJob = await prisma().job.create({
      data: { projectId: projectB.id, type: "incremental_index", status: "completed" },
    });
    jobIds.push(ownJob.id, otherJob.id);

    for (const projectParam of [projectB.slug, `nonexistent-${randomSuffix()}`]) {
      const res = await listJobs(
        new Request(`${BASE}/api/v1/jobs?project=${encodeURIComponent(projectParam)}`, {
          headers: { authorization: `Bearer ${scopedKey}` },
        }),
      );
      expect(res.status, projectParam).toBe(200);
      const body = await res.json();
      expect(body.jobs.length).toBeGreaterThan(0);
      expect(body.jobs.every((j: { projectId: string }) => j.projectId === projectA.id)).toBe(true);
      expect(body.jobs.some((j: { id: string }) => j.id === ownJob.id)).toBe(true);
      expect(body.jobs.some((j: { id: string }) => j.id === otherJob.id)).toBe(false);
    }
  });

  it("files path filter treats % and _ literally", async () => {
    const { prisma } = await import("@/lib/prisma");
    const repository = await prisma().repository.findUniqueOrThrow({
      where: { projectId: projectA.id },
    });
    const suffix = randomSuffix();
    await prisma().file.createMany({
      data: [
        {
          projectId: projectA.id,
          repositoryId: repository.id,
          path: "100%_coverage.ts",
          language: "typescript",
          hash: `pct-${suffix}`,
          size: 1,
          status: "indexed",
        },
        {
          projectId: projectA.id,
          repositoryId: repository.id,
          path: "100X_coverage.ts",
          language: "typescript",
          hash: `pct-x-${suffix}`,
          size: 1,
          status: "indexed",
        },
      ],
    });

    const percent = await listFiles(
      new Request(
        `${BASE}/api/v1/projects/${projectA.slug}/files?path=${encodeURIComponent("100%")}`,
        { headers: { authorization: `Bearer ${unscopedKey}` } },
      ),
      params(projectA.slug),
    );
    expect(percent.status).toBe(200);
    const percentBody = await percent.json();
    expect(percentBody.total).toBe(1);
    expect(percentBody.files.map((f: { path: string }) => f.path)).toEqual(["100%_coverage.ts"]);

    // Literal "100_" occurs in neither path; as a wildcard it would match both.
    const underscore = await listFiles(
      new Request(
        `${BASE}/api/v1/projects/${projectA.slug}/files?path=${encodeURIComponent("100_")}`,
        { headers: { authorization: `Bearer ${unscopedKey}` } },
      ),
      params(projectA.slug),
    );
    expect(underscore.status).toBe(200);
    const underscoreBody = await underscore.json();
    expect(underscoreBody.total).toBe(0);
  });

  it("webhook: enqueue failure after the claim releases the delivery so redelivery succeeds", async () => {
    const { prisma } = await import("@/lib/prisma");
    const { webhookSecretFor } = await import("@/lib/github/webhook");
    const { cancelJob } = await import("@/lib/jobs/queue");
    const suffix = randomSuffix();
    const repoName = `fault-${suffix}`;
    const project = await createProjectRow(
      `http-webhook-fault-${suffix}`,
      `https://github.com/webhook-owner/${repoName}`,
    );
    projectIds.push(project.id);
    const secret = webhookSecretFor(project.id).secret;
    const deliveryId = `fault-${suffix}`;
    const rawBody = JSON.stringify({
      ref: "refs/heads/main",
      after: "b".repeat(40),
      repository: {
        full_name: `webhook-owner/${repoName}`,
        html_url: `https://github.com/webhook-owner/${repoName}`,
        clone_url: `https://github.com/webhook-owner/${repoName}.git`,
        ssh_url: `git@github.com:webhook-owner/${repoName}.git`,
      },
    });
    const signature = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
    const webhookRequest = () =>
      new Request(`${BASE}/api/v1/webhooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signature,
          "x-github-delivery": deliveryId,
          "x-github-event": "push",
        },
        body: rawBody,
      });

    // First delivery: the queue is down, so enqueueing fails after the
    // delivery row was claimed. The claim must be released and the error
    // surfaced (non-2xx) instead of answering "duplicate" forever.
    queueFault.failEnqueue = true;
    try {
      const failed = await webhookGithub(webhookRequest());
      expect(failed.status).toBeGreaterThanOrEqual(500);
      expect(JSON.stringify(await failed.clone().json())).not.toContain("duplicate");
    } finally {
      queueFault.failEnqueue = false;
    }
    expect(await prisma().webhookDelivery.count({ where: { deliveryId } })).toBe(0);
    expect(
      await prisma().job.count({ where: { projectId: project.id, type: "incremental_index" } }),
    ).toBe(0);

    // GitHub redelivers the identical payload: now it must process and queue.
    const retried = await webhookGithub(webhookRequest());
    expect(retried.status).toBe(200);
    const retriedBody = await retried.json();
    expect(retriedBody.status).toBe("processed");
    expect(retriedBody.jobs).toHaveLength(1);
    expect(retriedBody.jobs[0].projectId).toBe(project.id);
    jobIds.push(retriedBody.jobs[0].jobId);
    expect(await prisma().webhookDelivery.count({ where: { deliveryId } })).toBe(1);
    const job = await prisma().job.findUnique({ where: { id: retriedBody.jobs[0].jobId } });
    expect(job?.status).toBe("queued");
    await cancelJob(retriedBody.jobs[0].jobId).catch(() => undefined);
  });

  it("dependencies for an unknown symbol returns definition and dependencies null", async () => {
    const unknown = "NoSuchSymbolXYZ";
    const res = await getDependencies(
      new Request(`${BASE}/api/v1/projects/${projectA.slug}/symbols/${encodeURIComponent(unknown)}/dependencies`, {
        headers: { authorization: `Bearer ${unscopedKey}` },
      }),
      { params: Promise.resolve({ idOrSlug: projectA.slug, name: unknown }) },
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      symbol: unknown,
      definition: null,
      dependencies: null,
    });
  });
});
