import { describe, expect, it } from "vitest";
import { safeNextPath } from "@/components/dashboard/auth-client";
import { loginRedirectFor } from "@/components/dashboard/safe-next-path";

describe("safeNextPath", () => {
  it("falls back to / for empty values", () => {
    expect(safeNextPath(null)).toBe("/");
    expect(safeNextPath(undefined)).toBe("/");
    expect(safeNextPath("")).toBe("/");
  });

  it("keeps plain same-origin paths and queries", () => {
    expect(safeNextPath("/")).toBe("/");
    expect(safeNextPath("/projects/order-service")).toBe("/projects/order-service");
    expect(safeNextPath("/search?project=order-service&q=expiry")).toBe(
      "/search?project=order-service&q=expiry",
    );
    // Percent-encoded characters are literal text here, not decoded into
    // separators, so they stay a same-origin path.
    expect(safeNextPath("/search?q=hello%20world")).toBe("/search?q=hello%20world");
  });

  it("rejects absolute and protocol-relative URLs", () => {
    expect(safeNextPath("https://evil.example/phish")).toBe("/");
    expect(safeNextPath("//evil.example/phish")).toBe("/");
    expect(safeNextPath("/\\evil.example/phish")).toBe("/");
    expect(safeNextPath("evil.example")).toBe("/");
  });

  it("rejects auth pages written with trailing slashes", () => {
    expect(safeNextPath("/login/")).toBe("/");
    expect(safeNextPath("/signup/")).toBe("/");
    expect(safeNextPath("/reset-password/?token=abc")).toBe("/");
    // A trailing slash on a real target is left untouched.
    expect(safeNextPath("/projects/order-service/")).toBe("/projects/order-service/");
  });

  it("rejects values the URL parser would turn protocol-relative", () => {
    // WHATWG URL parsing strips tabs/newlines: new URL("/\t/evil.example")
    // resolves to https://evil.example/, and Next hard-navigates there.
    expect(safeNextPath("/\t/evil.example")).toBe("/");
    expect(safeNextPath("/\n/evil.example")).toBe("/");
    expect(safeNextPath("/\r/evil.example")).toBe("/");
    expect(safeNextPath("/ /evil.example")).toBe("/");
    expect(safeNextPath("/projects\t")).toBe("/");
  });
});

describe("loginRedirectFor", () => {
  it("preserves a sanitised dashboard deep link in `next`", () => {
    expect(loginRedirectFor("/projects/order-service?tab=files")).toBe(
      "/login?next=%2Fprojects%2Forder-service%3Ftab%3Dfiles",
    );
    expect(loginRedirectFor("/search?project=x&q=y")).toBe("/login?next=%2Fsearch%3Fproject%3Dx%26q%3Dy");
  });

  it("falls back to a plain /login for missing, root, external or auth-page values", () => {
    expect(loginRedirectFor(null)).toBe("/login");
    expect(loginRedirectFor(undefined)).toBe("/login");
    expect(loginRedirectFor("/")).toBe("/login");
    expect(loginRedirectFor("//evil.example/phish")).toBe("/login");
    expect(loginRedirectFor("https://evil.example/phish")).toBe("/login");
    // An auth page as the deep link would loop the signed-in redirect.
    expect(loginRedirectFor("/login")).toBe("/login");
    expect(loginRedirectFor("/login/")).toBe("/login");
    expect(loginRedirectFor("/login?next=/projects")).toBe("/login");
    expect(loginRedirectFor("/reset-password?token=abc")).toBe("/login");
  });
});
