import { afterEach, describe, expect, it, vi } from "vitest";

// embedTexts records a latency/failure metric per batch; metrics write to the
// database, which unit tests must not touch.
vi.mock("@/lib/metrics", () => ({
  recordMetric: vi.fn().mockResolvedValue(undefined),
}));

import {
  EmbeddingNotConfiguredError,
  embedTexts,
  isEmbeddingConfigured,
  type EmbeddingConfig,
} from "@/lib/embedding/provider";

const DIMS = 4;

function config(overrides: Partial<EmbeddingConfig> = {}): EmbeddingConfig {
  return {
    provider: "openai-compatible",
    apiUrl: "http://embed.test",
    apiKey: "",
    model: "mock-embed-64",
    dimensions: DIMS,
    batchSize: 2,
    version: 1,
    ...overrides,
  };
}

function vectorFor(text: string): number[] {
  return [text.length, text.charCodeAt(0) || 0, 0, 0];
}

function okResponse(input: string[], opts: { shuffle?: boolean } = {}): Response {
  const data = input.map((text, index) => ({ embedding: vectorFor(text), index }));
  const ordered = opts.shuffle ? [...data].reverse() : data;
  return new Response(JSON.stringify({ data: ordered }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function stubFetch(impl: (input: string[], call: number) => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
    void url;
    const body = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
    return impl(body.input, fetchMock.mock.calls.length - 1);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function bodies(fetchMock: ReturnType<typeof stubFetch>): string[][] {
  return fetchMock.mock.calls.map((call) => {
    const init = call[1] as RequestInit;
    return (JSON.parse(String(init.body)) as { input: string[] }).input;
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("isEmbeddingConfigured", () => {
  it("requires both apiUrl and model", () => {
    expect(isEmbeddingConfigured(config())).toBe(true);
    expect(isEmbeddingConfigured(config({ apiUrl: "" }))).toBe(false);
    expect(isEmbeddingConfigured(config({ model: "" }))).toBe(false);
  });
});

describe("embedTexts", () => {
  it("returns [] for no texts without calling fetch", async () => {
    const fetchMock = stubFetch((input) => okResponse(input));
    await expect(embedTexts(config(), [])).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws EmbeddingNotConfiguredError when unconfigured and never calls fetch", async () => {
    const fetchMock = stubFetch((input) => okResponse(input));
    await expect(embedTexts(config({ apiUrl: "" }), ["x"])).rejects.toBeInstanceOf(
      EmbeddingNotConfiguredError,
    );
    await expect(embedTexts(config({ model: "" }), ["x"])).rejects.toBeInstanceOf(
      EmbeddingNotConfiguredError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("batches by batchSize and preserves input order", async () => {
    const fetchMock = stubFetch((input) => okResponse(input));
    const texts = ["a", "bb", "ccc", "dddd", "eeeee"];
    const vectors = await embedTexts(config({ batchSize: 2 }), texts);
    expect(bodies(fetchMock)).toEqual([["a", "bb"], ["ccc", "dddd"], ["eeeee"]]);
    expect(vectors).toEqual(texts.map(vectorFor));
  });

  it("reorders results by the response index field", async () => {
    stubFetch((input) => okResponse(input, { shuffle: true }));
    const vectors = await embedTexts(config({ batchSize: 10 }), ["alpha", "b"]);
    expect(vectors).toEqual([vectorFor("alpha"), vectorFor("b")]);
  });

  it("sends no Authorization header when the api key is empty", async () => {
    const fetchMock = stubFetch((input) => okResponse(input));
    await embedTexts(config({ apiKey: "" }), ["x"]);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(Object.keys(headers).some((k) => k.toLowerCase() === "authorization")).toBe(false);
  });

  it("sends a Bearer Authorization header when an api key is configured", async () => {
    const fetchMock = stubFetch((input) => okResponse(input));
    await embedTexts(config({ apiKey: "sk-test-123" }), ["x"]);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sk-test-123");
  });

  it("does not retry a 400 response", async () => {
    const fetchMock = stubFetch(() => new Response("bad request", { status: 400 }));
    await expect(embedTexts(config(), ["x"])).rejects.toThrowError(/HTTP 400/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries 429 and 5xx responses then succeeds", async () => {
    vi.useFakeTimers();
    const statuses = [429, 503];
    const fetchMock = stubFetch((input, call) =>
      call < statuses.length ? new Response("busy", { status: statuses[call] }) : okResponse(input),
    );
    const promise = embedTexts(config(), ["hello"]);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(promise).resolves.toEqual([vectorFor("hello")]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retries network errors then succeeds", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) throw new TypeError("fetch failed");
      const body = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
      return okResponse(body.input);
    });
    vi.stubGlobal("fetch", fetchMock);
    const promise = embedTexts(config(), ["hello"]);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(promise).resolves.toEqual([vectorFor("hello")]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects a wrong vector count", async () => {
    stubFetch(() => new Response(JSON.stringify({ data: [{ embedding: vectorFor("x"), index: 0 }] }), { status: 200 }));
    await expect(embedTexts(config({ batchSize: 10 }), ["x", "y"])).rejects.toThrowError(
      /vectors for a batch of 2/,
    );
  });

  it("rejects duplicate or out-of-range result indices instead of misaligning vectors", async () => {
    stubFetch(
      () =>
        new Response(
          JSON.stringify({
            data: [
              { embedding: vectorFor("a"), index: 0 },
              { embedding: vectorFor("b"), index: 0 },
            ],
          }),
          { status: 200 },
        ),
    );
    await expect(embedTexts(config({ batchSize: 10 }), ["alpha", "b"])).rejects.toThrowError(
      /invalid result indices/,
    );

    stubFetch(
      () =>
        new Response(
          JSON.stringify({
            data: [
              { embedding: vectorFor("a"), index: 0 },
              { embedding: vectorFor("b"), index: 5 },
            ],
          }),
          { status: 200 },
        ),
    );
    await expect(embedTexts(config({ batchSize: 10 }), ["alpha", "b"])).rejects.toThrowError(
      /invalid result indices/,
    );
  });

  it("rejects immediately when the signal is already aborted, without calling fetch", async () => {
    const fetchMock = stubFetch((input) => okResponse(input));
    const controller = new AbortController();
    controller.abort();
    await expect(embedTexts(config(), ["x"], { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not retry when the signal aborts during the backoff sleep", async () => {
    vi.useFakeTimers();
    const fetchMock = stubFetch(() => new Response("busy", { status: 503 }));
    const controller = new AbortController();
    const promise = embedTexts(config(), ["hello"], { signal: controller.signal });
    const assertion = expect(promise).rejects.toMatchObject({ name: "AbortError" });
    // Let the first attempt fail and settle into the backoff sleep.
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts the in-flight fetch and does not classify the abort as a transient provider error", async () => {
    const fetchMock = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const promise = embedTexts(config(), ["hello"], { signal: controller.signal });
    const assertion = expect(promise).rejects.toMatchObject({ name: "AbortError" });
    // Let the fetch start, then cancel it.
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    controller.abort();
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a non-positive batch size instead of looping forever", async () => {
    const fetchMock = stubFetch((input) => okResponse(input));
    await expect(embedTexts(config({ batchSize: 0 }), ["x"])).rejects.toThrowError(/batchSize/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects malformed result entries instead of crashing on a null entry", async () => {
    stubFetch(() => new Response(JSON.stringify({ data: [null] }), { status: 200 }));
    await expect(embedTexts(config({ batchSize: 10 }), ["x"])).rejects.toThrowError(
      /invalid result entries/,
    );
  });

  it("rejects vectors with non-numeric or non-finite values", async () => {
    stubFetch(
      () =>
        new Response(JSON.stringify({ data: [{ embedding: ["x", 0, 0, 0], index: 0 }] }), {
          status: 200,
        }),
    );
    await expect(embedTexts(config({ batchSize: 10 }), ["x"])).rejects.toThrowError(
      /non-numeric or non-finite/,
    );

    // JSON numbers such as 1e999 parse to Infinity in JS.
    stubFetch(
      () => new Response('{"data":[{"embedding":[1e999,0,0,0],"index":0}]}', { status: 200 }),
    );
    await expect(embedTexts(config({ batchSize: 10 }), ["x"])).rejects.toThrowError(
      /non-numeric or non-finite/,
    );
  });

  it("rejects vectors with wrong dimensions", async () => {
    stubFetch(
      (input) =>
        new Response(JSON.stringify({ data: input.map((t) => ({ embedding: [t.length], index: 0 })) }), {
          status: 200,
        }),
    );
    await expect(embedTexts(config(), ["x"])).rejects.toThrowError(/dimension mismatch/);
  });
});
