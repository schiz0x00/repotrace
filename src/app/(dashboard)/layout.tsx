import { cookies, headers } from "next/headers"
import { redirect } from "next/navigation"
import { auth } from "@/lib/auth"
import { DashboardShell } from "@/components/dashboard/shell"
import { loginRedirectFor } from "@/components/dashboard/safe-next-path"

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const requestHeaders = await headers()
  const session = await auth.api.getSession({ headers: requestHeaders })
  if (!session) {
    // A stale cookie passed the proxy, which forwarded the requested
    // path+query in x-repotrace-next; keep the deep link across login.
    redirect(loginRedirectFor(requestHeaders.get("x-repotrace-next")))
  }
  // The sidebar writes its state to this cookie on toggle; honour it here so
  // the preference survives reloads instead of always starting expanded.
  const sidebarState = (await cookies()).get("sidebar_state")?.value
  return <DashboardShell defaultSidebarOpen={sidebarState !== "false"}>{children}</DashboardShell>
}
