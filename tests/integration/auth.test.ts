import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppError } from "@/lib/errors";
import { resetEnvCache } from "@/lib/env";
import {
  cleanupProject,
  createProjectRow,
  randomSuffix,
  requireInfra,
} from "../helpers";

const run = process.env.RUN_INTEGRATION === "1";

describe.runIf(run)("auth + api-key scoping", () => {
  const userIds: string[] = [];
  const apiKeyIds: string[] = [];
  const projectIds: string[] = [];
  const originalSignupMode = process.env.SIGNUP_MODE;

  function setSignupMode(mode: "open" | "closed" | "first-user"): void {
    process.env.SIGNUP_MODE = mode;
    resetEnvCache();
  }

  beforeAll(async () => {
    await requireInfra(["db"]);
    // The shared integration database may already hold accounts, so tests
    // that merely need a user run with registration explicitly open instead
    // of depending on an empty database.
    setSignupMode("open");
  });

  afterAll(async () => {
    const { prisma } = await import("@/lib/prisma");
    for (const id of apiKeyIds) {
      await prisma().apiKey.deleteMany({ where: { id } });
    }
    for (const id of userIds) {
      await prisma().user.deleteMany({ where: { id } });
    }
    for (const id of projectIds) await cleanupProject(id);
    if (originalSignupMode === undefined) delete process.env.SIGNUP_MODE;
    else process.env.SIGNUP_MODE = originalSignupMode;
    resetEnvCache();
  });

  it("concurrent first-user signups leave exactly one account", async (ctx) => {
    const { auth } = await import("@/lib/auth");
    const { prisma } = await import("@/lib/prisma");
    // The race exists only against an empty user table. A shared database
    // that already holds an operator account cannot exercise it without
    // deleting that account, so skip there instead of wiping users.
    if ((await prisma().user.count()) !== 0) {
      ctx.skip("requires an empty user table (fresh database)");
      return;
    }
    setSignupMode("first-user");
    const db = prisma();
    // Emails of every account this test may create, fixed up front so the
    // finally cleanup below can delete by them alone: it can never remove
    // an account that existed before the test (the empty-table guard above
    // means there is none, but the filter keeps that true by construction),
    // and it still runs when an assertion fails before the survivor could
    // be recorded in `userIds` — cleanup must not depend on the test
    // passing, or a failed run leaks a racer account into the shared
    // database and makes every later run skip this test.
    const racerEmails = Array.from({ length: 6 }, (_, i) => `race-${randomSuffix()}-${i}@example.com`);
    try {
      // Force the race window open: without help, each signup's password
      // hash staggers the inserts enough that the before-hook count usually
      // serializes them by accident. A trigger that sleeps before each user
      // row lands guarantees every racer passes the count check before any
      // of them commits — exactly the interleaving the after hook must fix.
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS repotrace_test_delay_trigger ON "user"`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS repotrace_test_delay()`);
      await db.$executeRawUnsafe(
        `CREATE FUNCTION repotrace_test_delay() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.25); RETURN NEW; END; $$`,
      );
      await db.$executeRawUnsafe(
        `CREATE TRIGGER repotrace_test_delay_trigger BEFORE INSERT ON "user" FOR EACH ROW EXECUTE FUNCTION repotrace_test_delay()`,
      );
      const attempts = racerEmails.map((email, i) => ({
        name: `Racer ${i}`,
        email,
        password: "Repotrace-Test-123!",
      }));
      const results = await Promise.allSettled(attempts.map((body) => auth.api.signUpEmail({ body })));
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      expect(fulfilled).toHaveLength(1);
      for (const r of results) {
        if (r.status === "rejected") {
          expect((r.reason as Error).message).toMatch(/Registration is disabled/);
        }
      }
      expect(await prisma().user.count()).toBe(1);
      const survivor = await prisma().user.findFirstOrThrow();
      userIds.push(survivor.id);
    } finally {
      setSignupMode("open");
      try {
        // Remove every racer account still present (the survivor included,
        // and any account an assertion failure stranded before it was
        // recorded above), then drop the trigger/function. Errors here are
        // swallowed so cleanup can never mask the test's own failure.
        await db.user.deleteMany({ where: { email: { in: racerEmails } } }).catch(() => undefined);
      } finally {
        await db
          .$executeRawUnsafe(`DROP TRIGGER IF EXISTS repotrace_test_delay_trigger ON "user"`)
          .catch(() => undefined);
        await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS repotrace_test_delay()`).catch(() => undefined);
      }
    }
  });

  it("signs up, signs in and verifies the session", async () => {
    const { auth } = await import("@/lib/auth");
    const email = `user-${randomSuffix()}@example.com`;
    const password = "Repotrace-Test-123!";

    const created = await auth.api.signUpEmail({ body: { name: "Test User", email, password } });
    userIds.push(created.user.id);
    expect(created.user.email).toBe(email);
    expect(created.token).toBeTruthy();

    // The session cookie value is signed by better-auth, so grab it from the
    // sign-in response's set-cookie header rather than using the raw token.
    const res = await auth.handler(
      new Request("http://localhost:3000/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      }),
    );
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
    expect(cookie).toContain("better-auth.session_token=");

    const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
    expect(session).not.toBeNull();
    expect(session!.user.id).toBe(created.user.id);
  });

  it("rejects registration outright when SIGNUP_MODE=closed", async () => {
    const { auth } = await import("@/lib/auth");
    setSignupMode("closed");
    try {
      await expect(
        auth.api.signUpEmail({
          body: {
            name: "Late User",
            email: `late-${randomSuffix()}@example.com`,
            password: "Repotrace-Test-123!",
          },
        }),
      ).rejects.toThrow(/Registration is disabled/);
    } finally {
      setSignupMode("open");
    }
  });

  it("closes first-user registration once an account exists", async () => {
    const { auth } = await import("@/lib/auth");
    // The signup test above created an account, so the bootstrap window is
    // shut. (The empty-database half of first-user cannot be exercised
    // against a shared database without wiping other accounts.)
    setSignupMode("first-user");
    try {
      await expect(
        auth.api.signUpEmail({
          body: {
            name: "Second User",
            email: `second-${randomSuffix()}@example.com`,
            password: "Repotrace-Test-123!",
          },
        }),
      ).rejects.toThrow(/Registration is disabled/);
    } finally {
      setSignupMode("open");
    }
  });

  it("scopes api keys to their project", async () => {
    const { prisma } = await import("@/lib/prisma");
    const { generateApiKey } = await import("@/lib/api-keys");
    const { authenticateRequest, canAccessProject, assertProjectAccess } = await import("@/lib/authn");

    const projectA = await createProjectRow(`test-${randomSuffix()}`, "https://github.com/example/alpha");
    const projectB = await createProjectRow(`test-${randomSuffix()}`, "https://github.com/example/beta");
    projectIds.push(projectA.id, projectB.id);

    const makeRequest = (plaintext: string) =>
      new Request("http://localhost/api", { headers: { authorization: `Bearer ${plaintext}` } });

    // Owner-level key (no project scope) can reach every project.
    const owner = generateApiKey();
    const ownerRow = await prisma().apiKey.create({
      data: { name: "owner", keyPrefix: owner.prefix, keyHash: owner.hash, projectId: null },
    });
    apiKeyIds.push(ownerRow.id);
    const ownerPrincipal = await authenticateRequest(makeRequest(owner.plaintext));
    expect(ownerPrincipal?.type).toBe("api_key");
    if (!ownerPrincipal) throw new Error("expected an api_key principal");
    expect(canAccessProject(ownerPrincipal, projectA.id)).toBe(true);
    expect(canAccessProject(ownerPrincipal, projectB.id)).toBe(true);
    expect(() => assertProjectAccess(ownerPrincipal, projectA.id)).not.toThrow();

    // Scoped key only reaches its own project.
    const scoped = generateApiKey();
    const scopedRow = await prisma().apiKey.create({
      data: { name: "scoped", keyPrefix: scoped.prefix, keyHash: scoped.hash, projectId: projectA.id },
    });
    apiKeyIds.push(scopedRow.id);
    const scopedPrincipal = await authenticateRequest(makeRequest(scoped.plaintext));
    expect(scopedPrincipal?.type).toBe("api_key");
    if (!scopedPrincipal) throw new Error("expected an api_key principal");
    expect(canAccessProject(scopedPrincipal, projectA.id)).toBe(true);
    expect(canAccessProject(scopedPrincipal, projectB.id)).toBe(false);
    expect(() => assertProjectAccess(scopedPrincipal, projectA.id)).not.toThrow();
    let thrown: unknown;
    try {
      assertProjectAccess(scopedPrincipal, projectB.id);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(AppError);
    expect((thrown as AppError).code).toBe("project_forbidden");

    // Invalid keys are rejected with a 401 rather than a null principal.
    let invalid: unknown;
    try {
      await authenticateRequest(makeRequest("rt_not-a-real-key"));
    } catch (err) {
      invalid = err;
    }
    expect(invalid).toBeInstanceOf(AppError);
    expect((invalid as AppError).code).toBe("invalid_api_key");
    expect((invalid as AppError).status).toBe(401);

    // No credentials at all -> null (anonymous request).
    const anonymous = await authenticateRequest(new Request("http://localhost/api"));
    expect(anonymous).toBeNull();
  });
});
