import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AppError, badRequest, notFound, toAppError } from "@/lib/errors";
import { jsonBody, MAX_JSON_BODY_BYTES, optionalJsonBody, queryParams, route } from "@/lib/http";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("toAppError", () => {
  it("passes AppError through unchanged", () => {
    const err = badRequest("some_code", "Nope");
    expect(toAppError(err)).toBe(err);
  });

  it("maps ZodError to 400 validation_error with per-field details", () => {
    let thrown: unknown;
    try {
      z.object({ name: z.string().min(1), count: z.number() }).parse({ name: "", count: "x" });
    } catch (err) {
      thrown = err;
    }
    const mapped = toAppError(thrown);
    expect(mapped).toBeInstanceOf(AppError);
    expect(mapped.status).toBe(400);
    expect(mapped.code).toBe("validation_error");
    const details = mapped.details as Array<{ path: string; message: string }>;
    expect(Array.isArray(details)).toBe(true);
    expect(details.map((d) => d.path)).toContain("name");
    expect(details.map((d) => d.path)).toContain("count");
    for (const d of details) expect(d.message.length).toBeGreaterThan(0);
  });

  it("maps unknown errors to an opaque 500 without leaking the message", () => {
    const mapped = toAppError(new Error("postgres password=hunter2 at db.internal:5432"));
    expect(mapped.status).toBe(500);
    expect(mapped.code).toBe("internal_error");
    expect(mapped.message).toBe("Internal server error");
    expect(mapped.message).not.toContain("hunter2");
  });

  it("maps non-Error thrown values to an opaque 500", () => {
    expect(toAppError("boom").status).toBe(500);
    expect(toAppError(undefined).code).toBe("internal_error");
  });
});

describe("route", () => {
  it("serializes AppError with its status and code", async () => {
    const handler = route(async () => {
      throw notFound("project_not_found", "Project not found");
    });
    const res = await handler(new Request("http://localhost/api/v1/projects/x"));
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({
      error: { code: "project_not_found", message: "Project not found" },
    });
  });

  it("serializes unknown errors as opaque 500s and logs server-side", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const handler = route(async () => {
      throw new Error("secret-internal-detail");
    });
    const res = await handler(new Request("http://localhost/api/v1/projects"));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error.code).toBe("internal_error");
    expect(JSON.stringify(body)).not.toContain("secret-internal-detail");
    expect(spy).toHaveBeenCalled();
  });

  it("redacts URL credentials from the server-side log line", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const handler = route(async () => {
      throw new Error("connect failed: redis://operator:s3cr3tpass@redis.internal:6379/0");
    });
    const res = await handler(new Request("http://localhost/api/v1/projects"));
    expect(res.status).toBe(500);
    const logged = spy.mock.calls.flat().join("\n");
    expect(logged).not.toContain("s3cr3tpass");
    expect(logged).not.toContain("operator");
    expect(logged).toContain("***@redis.internal");
  });

  it("passes successful responses through untouched", async () => {
    const handler = route(async () => Response.json({ ok: true }, { status: 201 }));
    const res = await handler(new Request("http://localhost/api"));
    expect(res.status).toBe(201);
    await expect(res.json()).resolves.toEqual({ ok: true });
  });
});

describe("jsonBody / optionalJsonBody", () => {
  const post = (body: string) =>
    new Request("http://localhost/api", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });

  it("jsonBody parses valid JSON", async () => {
    await expect(jsonBody(post('{"a":1}'))).resolves.toEqual({ a: 1 });
  });

  it("jsonBody rejects malformed JSON with 400 invalid_json", async () => {
    await expect(jsonBody(post("{not json"))).rejects.toMatchObject({
      status: 400,
      code: "invalid_json",
    });
  });

  it("optionalJsonBody treats an empty body as {}", async () => {
    await expect(optionalJsonBody(post(""))).resolves.toEqual({});
    await expect(optionalJsonBody(post("   \n"))).resolves.toEqual({});
    await expect(
      optionalJsonBody(new Request("http://localhost/api", { method: "POST" })),
    ).resolves.toEqual({});
  });

  it("optionalJsonBody parses a present body and rejects malformed JSON", async () => {
    await expect(optionalJsonBody(post('{"x":"y"}'))).resolves.toEqual({ x: "y" });
    await expect(optionalJsonBody(post("{oops"))).rejects.toMatchObject({
      status: 400,
      code: "invalid_json",
    });
  });

  it("rejects bodies over the size limit with 413 instead of buffering them", async () => {
    const oversized = JSON.stringify({ data: "x".repeat(MAX_JSON_BODY_BYTES) });
    await expect(jsonBody(post(oversized))).rejects.toMatchObject({
      status: 413,
      code: "payload_too_large",
    });
    await expect(optionalJsonBody(post(oversized))).rejects.toMatchObject({
      status: 413,
      code: "payload_too_large",
    });
  });

  it("accepts a body just under the size limit", async () => {
    const filler = "x".repeat(MAX_JSON_BODY_BYTES - 64);
    await expect(jsonBody(post(JSON.stringify({ data: filler })))).resolves.toEqual({ data: filler });
  });
});

describe("queryParams", () => {
  it("queryParams collects the query string", () => {
    const req = new Request("http://localhost/api?q=hello%20world&limit=5");
    expect(queryParams(req)).toEqual({ q: "hello world", limit: "5" });
  });
});
