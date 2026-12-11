import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";

function request(path: string, opts: { cookie?: boolean } = {}): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    headers: opts.cookie ? { cookie: "better-auth.session_token=stale-or-forged-value" } : {},
  });
}

describe("proxy", () => {
  it("never redirects an auth page to the dashboard on cookie presence alone (redirect-loop regression)", () => {
    // A stale/expired/forged session cookie must not bounce /login -> /:
    // the dashboard layout rejects the session and redirects back to
    // /login, which looped forever when the proxy redirected on presence.
    for (const page of ["/login", "/signup", "/forgot-password", "/reset-password"]) {
      const res = proxy(request(page, { cookie: true }));
      expect(res.status, page).toBe(200);
      expect(res.headers.get("location"), page).toBeNull();
    }
  });

  it("lets anonymous users reach auth pages", () => {
    for (const page of ["/login", "/signup"]) {
      const res = proxy(request(page));
      expect(res.status, page).toBe(200);
      expect(res.headers.get("location"), page).toBeNull();
    }
  });

  it("redirects anonymous dashboard requests to /login preserving path and query in `next`", () => {
    const res = proxy(request("/projects?tab=files&q=order"));
    expect(res.status).toBe(307);
    const location = new URL(res.headers.get("location")!);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("next")).toBe("/projects?tab=files&q=order");
  });

  it("passes requests with a session cookie through to the real session check", () => {
    const res = proxy(request("/", { cookie: true }));
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });

  it("forwards the requested path+query in x-repotrace-next for the layout's deep-link redirect", () => {
    const res = proxy(request("/projects/order-service?tab=files", { cookie: true }));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-request-x-repotrace-next")).toBe(
      "/projects/order-service?tab=files",
    );
    // Existing request headers must survive the override (the layout still
    // needs the session cookie).
    expect(res.headers.get("x-middleware-request-cookie")).toContain("better-auth.session_token=");
  });

  it("overwrites any client-supplied x-repotrace-next header", () => {
    const req = new NextRequest("http://localhost/search?q=orders", {
      headers: {
        cookie: "better-auth.session_token=stale-or-forged-value",
        "x-repotrace-next": "https://evil.example/phish",
      },
    });
    const res = proxy(req);
    expect(res.headers.get("x-middleware-request-x-repotrace-next")).toBe("/search?q=orders");
  });

  it("leaves API and MCP routes to their own authentication", () => {
    for (const path of ["/api/v1/projects", "/mcp"]) {
      const res = proxy(request(path));
      expect(res.status, path).toBe(200);
      expect(res.headers.get("location"), path).toBeNull();
    }
  });
});
