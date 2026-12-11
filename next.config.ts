import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Native/Node-only packages must be loaded by Node at runtime, not bundled
  // into route handlers. bullmq/ioredis back the job queue imported by API
  // routes; tree-sitter and its grammars load native .node bindings in the
  // indexer (worker) path.
  serverExternalPackages: [
    "bullmq",
    "ioredis",
    "tree-sitter",
    "tree-sitter-bash",
    "tree-sitter-c",
    "tree-sitter-c-sharp",
    "tree-sitter-cpp",
    "tree-sitter-css",
    "tree-sitter-go",
    "tree-sitter-html",
    "tree-sitter-java",
    "tree-sitter-javascript",
    "tree-sitter-json",
    "tree-sitter-php",
    "tree-sitter-python",
    "tree-sitter-ruby",
    "tree-sitter-rust",
    "tree-sitter-typescript",
  ],
  async headers() {
    const headers = [
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      // The app uses no camera, microphone, geolocation, payment or USB APIs.
      // Clipboard access stays allowed (copy buttons) by omitting it.
      {
        key: "Permissions-Policy",
        value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
      },
    ];
    // HSTS is only sound when the public URL is HTTPS; on a plain-HTTP
    // deployment it would pin browsers to a scheme the instance may not serve.
    if ((process.env.BETTER_AUTH_URL ?? "").startsWith("https://")) {
      headers.push({
        key: "Strict-Transport-Security",
        value: "max-age=31536000; includeSubDomains",
      });
    }
    return [{ source: "/:path*", headers }];
  },
};

export default nextConfig;
