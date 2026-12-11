import type { Metadata } from "next"
import { env } from "@/lib/env"
import { MCPInstall } from "@/components/dashboard/mcp-install"

export const metadata: Metadata = {
  title: "Install MCP — Repotrace",
}

export default function InstallPage() {
  const origin = env().BETTER_AUTH_URL.replace(/\/+$/, "")
  return <MCPInstall origin={origin} />
}
