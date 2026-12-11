import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { authenticateRequest, type Principal } from "@/lib/authn";
import { createMcpServer } from "@/lib/mcp/server";
import { errorBody, forbidden, statusOf, unauthorized } from "@/lib/errors";
import { readCappedBodyText } from "@/lib/http";
import pkg from "../../../package.json";

/**
 * MCP endpoint over streamable HTTP. Machine authentication only: agents
 * authenticate with an API key (Authorization: Bearer rt_...), never with a
 * browser session. Each request gets a fresh server+transport (stateless).
 */

/** Serializes any failure (including auth) instead of leaking a bare 500. */
function errorResponse(err: unknown): Response {
  const status = statusOf(err);
  return Response.json(errorBody(err), {
    status,
    headers: status === 401 ? { "WWW-Authenticate": "Bearer" } : undefined,
  });
}

/** Authenticates the request as a machine client; sessions are rejected. */
async function requireApiKeyPrincipal(request: Request): Promise<Principal> {
  const principal = await authenticateRequest(request);
  if (!principal) {
    throw unauthorized(
      "authentication_required",
      "Authentication required: provide an API key via Authorization: Bearer",
    );
  }
  if (principal.type === "session") {
    throw forbidden(
      "api_key_required",
      "This endpoint requires an API key (Authorization: Bearer rt_...), not a dashboard session",
    );
  }
  return principal;
}

/**
 * MCP messages are small JSON-RPC payloads; cap the raw body (enforced
 * while streaming, via the shared `readCappedBodyText` 1 MiB bound) before
 * handing over to the transport, whose `req.json()` would otherwise buffer
 * an unbounded request from any API-key holder. The capped text is
 * re-wrapped in a fresh Request so the transport still parses it (and
 * produces its own JSON-RPC errors) exactly as before.
 */

export async function POST(request: Request): Promise<Response> {
  try {
    const principal = await requireApiKeyPrincipal(request);
    const bodyText = await readCappedBodyText(request);
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    const cappedRequest = new Request(request.url, { method: "POST", headers, body: bodyText });
    const server = createMcpServer(principal);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await server.connect(transport);
    const response = await transport.handleRequest(cappedRequest);
    return closeOnDone(response, () => {
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    });
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * The transport arms per-stream keep-alive timers that only its cleanup (via
 * `close()`) clears — the SDK's stateless example closes server+transport
 * when the response finishes. Here the response body is wrapped so cleanup
 * runs exactly when the stream completes or the client disconnects, never
 * while the runtime is still streaming it to the client.
 */
function closeOnDone(response: Response, cleanup: () => void): Response {
  const body = response.body;
  if (!body) {
    cleanup();
    return response;
  }
  const reader = body.getReader();
  let cleaned = false;
  const done = () => {
    if (cleaned) return;
    cleaned = true;
    cleanup();
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done: ended, value } = await reader.read();
        if (ended) {
          controller.close();
          done();
        } else {
          controller.enqueue(value);
        }
      } catch (err) {
        controller.error(err);
        done();
      }
    },
    async cancel() {
      await reader.cancel().catch(() => undefined);
      done();
    },
  });
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export async function GET(request: Request): Promise<Response> {
  try {
    await requireApiKeyPrincipal(request);
    return Response.json({
      name: "repotrace",
      version: pkg.version,
      transport: "streamable-http",
    });
  } catch (err) {
    return errorResponse(err);
  }
}
