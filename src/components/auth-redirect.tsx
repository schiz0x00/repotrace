"use client";

import { useEffect } from "react";
import { useRouter, usePathname } from "next/navigation";
import { authClient, safeNextPath } from "@/components/dashboard/auth-client";

export function AuthRedirect({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    let cancelled = false;
    authClient()
      .getSession()
      .then(({ data }) => {
        if (cancelled) return;
        if (data?.user) {
          const authPages = ["/login", "/signup"];
          const isAuthPage =
            pathname &&
            authPages.some((p) => pathname === p || pathname.startsWith(p + "/"));
          if (isAuthPage) {
            const next = safeNextPath(new URLSearchParams(window.location.search).get("next"));
            router.replace(next);
          }
        } else {
          const protectedPaths = ["/", "/projects", "/search", "/jobs", "/embeddings", "/health", "/install", "/settings"];
          const isProtected =
            pathname &&
            protectedPaths.some((p) => pathname === p || pathname.startsWith(p + "/"));
          if (isProtected) {
            const next = safeNextPath(`${pathname}${window.location.search}`);
            router.replace(`/login?next=${encodeURIComponent(next)}`);
          }
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [pathname, router]);

  return <>{children}</>;
}
