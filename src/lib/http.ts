import { AppError, badRequest, errorBody, statusOf } from "@/lib/errors";
import { redactCredentials } from "@/lib/git/git";

/**
 * Every JSON body this API accepts is a small configuration object (the
 * largest fields are capped by zod at a few KB), so cap the raw body far
 * above any legitimate payload instead of buffering an unbounded request
 * into memory.
 */
export const MAX_JSON_BODY_BYTES = 1024 * 1024;

/**
 * Reads a request body as text while streaming, cancelling the reader and
 * throwing `413 payload_too_large` as soon as the body exceeds `limitBytes`
 * (default {@link MAX_JSON_BODY_BYTES}) instead of buffering it whole.
 * Shared by the REST JSON parser and the MCP endpoint (which re-wraps the
 * capped text in a fresh Request for its transport).
 */
export async function readCappedBodyText(
  request: Request,
  limitBytes: number = MAX_JSON_BODY_BYTES,
): Promise<string> {
  const body = request.body;
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limitBytes) {
      await reader.cancel().catch(() => undefined);
      throw new AppError(413, "payload_too_large", `Request body exceeds the ${limitBytes}-byte limit`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export type RouteHandler = (request: Request) => Promise<Response>;

/**
 * Wraps a route handler with consistent error serialization and logging.
 * Internal errors are logged server-side; the client receives a generic
 * response (no internals leak).
 */
export function route(handler: RouteHandler): RouteHandler {
  return async (request: Request) => {
    try {
      return await handler(request);
    } catch (err) {
      const status = statusOf(err);
      if (status >= 500) {
        const { pathname } = new URL(request.url);
        // Redact URL userinfo (redis://user:pass@…, https://token@…): driver
        // and client errors can embed connection strings, and logs must
        // never become a credential store (same rule as worker errors).
        console.error(
          `[route:error] ${request.method} ${pathname} -> ${redactCredentials(String((err as Error)?.message ?? err))}`,
        );
      }
      return Response.json(errorBody(err), { status });
    }
  };
}

export function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

/**
 * Parses a JSON body; throws a 400 AppError on malformed input and a 413
 * when the body exceeds {@link MAX_JSON_BODY_BYTES}.
 */
export async function jsonBody(request: Request): Promise<unknown> {
  const text = await readCappedBodyText(request);
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest("invalid_json", "Request body must be valid JSON");
  }
}

/** Like {@link jsonBody}, but an empty body is treated as `{}`. */
export async function optionalJsonBody(request: Request): Promise<unknown> {
  const text = await readCappedBodyText(request);
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest("invalid_json", "Request body must be valid JSON");
  }
}

/** Collects a URL's query string into a plain object for Zod parsing. */
export function queryParams(request: Request): Record<string, string> {
  return Object.fromEntries(new URL(request.url).searchParams);
}
