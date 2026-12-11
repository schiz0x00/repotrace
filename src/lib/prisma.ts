import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import { env } from "@/lib/env";

declare global {
  var __repotracePrisma: PrismaClient | undefined;
}

/**
 * Process-wide PrismaClient. Cached on globalThis so the connection pool is
 * created exactly once — per process in production, and across hot reloads in
 * Next.js dev.
 */
export function prisma(): PrismaClient {
  globalThis.__repotracePrisma ??= new PrismaClient({
    adapter: new PrismaPg({ connectionString: env().DATABASE_URL }),
  });
  return globalThis.__repotracePrisma;
}
