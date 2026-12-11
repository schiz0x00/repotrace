import { describe, expect, it } from "vitest";
import { shouldSkipPath } from "@/lib/indexing/pipeline";

describe("shouldSkipPath", () => {
  it("skips dependency/build/cache directory segments anywhere in the path", () => {
    for (const path of [
      "node_modules/pkg/index.js",
      "src/node_modules/pkg/index.js",
      ".git/config",
      "src/.venv/lib/x.py",
      "dist/bundle.js",
      "build/output.js",
      "target/debug/app",
      ".next/server/page.js",
      "src/__pycache__/mod.pyc",
      "vendor/lib/foo.go",
      ".cache/data.json",
      "coverage/lcov.info",
    ]) {
      expect(shouldSkipPath(path), path).toBe(true);
    }
  });

  it("skips binaries, archives, lockfiles and minified bundles", () => {
    for (const path of [
      "assets/logo.png",
      "assets/photo.JPG",
      "fonts/icon.woff2",
      "media/clip.mp4",
      "archive.zip",
      "package-lock.json",
      "pnpm-lock.yaml",
      "src/bundle.min.js",
      "src/bundle.min.css",
      "deps/libfoo.so",
      "obj/program.pyc",
      "vendor.jar",
    ]) {
      expect(shouldSkipPath(path), path).toBe(true);
    }
  });

  it("keeps ordinary source, docs and tests", () => {
    for (const path of [
      "src/orders/service.ts",
      "src/notify/service.py",
      "docs/FLOWS.md",
      "README.md",
      "tests/parser.test.ts",
      "src/main.go",
      "src/lib/run.rs",
    ]) {
      expect(shouldSkipPath(path), path).toBe(false);
    }
  });
});
