/**
 * Shared `next` redirect sanitiser (no "use client" — the server layout
 * applies the same rules as the client auth pages).
 */
const AUTH_PAGE_PATHS = new Set(["/login", "/signup", "/forgot-password", "/reset-password"]);

export function safeNextPath(value: string | null | undefined): string {
  if (!value) return "/";
  // The WHATWG URL parser strips tabs/newlines and treats backslashes as
  // slashes, so "/\t/evil.example" resolves protocol-relative — and Next's
  // router hard-navigates to external URLs. Reject control characters,
  // whitespace and backslashes anywhere before requiring a plain path.
  if (/[\u0000- \u007f\\]/.test(value)) return "/";
  if (!value.startsWith("/") || value.startsWith("//")) return "/";
  // An auth page is never a valid post-login target: honouring e.g.
  // /login?next=/login would push the just-authenticated user straight back
  // onto the page they are already on (AuthRedirect keys its effect on the
  // pathname, so the query-only change may not even re-run it).
  // Trailing slashes don't change the route ("/login/" is still the login
  // page), so they must not slip past the auth-page check.
  const pathPart = value.split("?")[0].replace(/\/+$/, "");
  if (AUTH_PAGE_PATHS.has(pathPart)) return "/";
  return value;
}

/**
 * Builds the /login redirect for a requested-path header forwarded by the
 * proxy. The deep link survives only when it sanitises to a non-root,
 * non-auth-page path; anything else is a plain /login.
 */
export function loginRedirectFor(nextHeader: string | null | undefined): string {
  const next = safeNextPath(nextHeader);
  const pathPart = next.split("?")[0];
  if (next === "/" || AUTH_PAGE_PATHS.has(pathPart)) return "/login";
  return `/login?next=${encodeURIComponent(next)}`;
}
