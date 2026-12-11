import { NextResponse, type NextRequest } from "next/server";
import { getSessionCookie } from "better-auth/cookies";

/**
 * Route protection (optimistic check only — see the Next.js proxy docs):
 *  - everything except the auth pages and the auth API requires a Better
 *    Auth session cookie to exist
 *  - API and MCP routes handle their own authentication (session OR API key),
 *    so they are excluded here.
 *
 * Cookie *presence* is not a valid session: a stale, expired or forged
 * cookie passes this check and is then rejected by the real session lookup
 * in the dashboard layout, which redirects to /login. The proxy must
 * therefore never redirect an auth page back to the dashboard on cookie
 * presence alone — that bounces /login <-> / forever. Signed-in users who
 * land on /login or /signup are redirected by the page-side
 * AuthRedirect component, which validates the real session.
 */
const AUTH_PAGES = new Set(["/login", "/signup", "/forgot-password", "/reset-password"]);

/**
 * Request header carrying the path+query the user asked for, so server
 * components downstream (the dashboard layout's real session check) can
 * preserve the deep link when they redirect to /login. Always overwritten
 * here from the request URL — a client-supplied value is never trusted.
 */
export const NEXT_PATH_HEADER = "x-repotrace-next";

function next(request: NextRequest): NextResponse {
  const headers = new Headers(request.headers);
  headers.set(NEXT_PATH_HEADER, `${request.nextUrl.pathname}${request.nextUrl.search}`);
  return NextResponse.next({ request: { headers } });
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (AUTH_PAGES.has(pathname)) {
    return next(request);
  }

  const isPublic = pathname.startsWith("/api/") || pathname.startsWith("/mcp");
  if (!isPublic && !getSessionCookie(request)) {
    const login = new URL("/login", request.url);
    // Path + query only (same-origin by construction): the login page
    // sanitises this again before honouring it.
    login.searchParams.set("next", `${pathname}${request.nextUrl.search}`);
    return NextResponse.redirect(login);
  }

  return next(request);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)"],
};
