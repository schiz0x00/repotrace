import { headers } from "next/headers"

const BASE = (process.env.BETTER_AUTH_URL ?? "http://localhost:3000").replace(/\/+$/, "")

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const requestHeaders = await headers()
  const cookie = requestHeaders.get("cookie")
  // Headers accepts every RequestInit header form (plain object, Headers
  // instance, or tuples); spreading a non-plain-object form would drop it.
  const headersToSend = new Headers(init?.headers)
  if (cookie) headersToSend.set("cookie", cookie)
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    // A server component has no caller-imposed deadline: without a signal a
    // hung route (or a dependency behind it) would stall the page load
    // indefinitely instead of surfacing the error boundary.
    signal: init?.signal ?? AbortSignal.timeout(30_000),
    headers: headersToSend,
  })
  if (!res.ok) {
    let message = `Request failed (${res.status})`
    try {
      const body = await res.json()
      message = (body as { error?: { message?: string } }).error?.message ?? message
    } catch {
    }
    const error = new Error(message) as Error & { status: number }
    error.status = res.status
    throw error
  }
  return res.json() as Promise<T>
}