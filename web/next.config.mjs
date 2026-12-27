import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER } from "next/constants.js";
import createNextIntlPlugin from "next-intl/plugin";

import { buildMaxWorkers } from "../scripts/validation-resources.mjs";

const withNextIntl = createNextIntlPlugin("./i18n/request.ts");
// The pnpm workspace root is the module-resolution boundary (web imports
// ../runtime/node-version). Left to inference, Next walks up to the nearest
// lockfile, so a stray lockfile above the checkout (e.g. in $HOME) becomes the
// root instead and every dev boot warns about it.
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const buildWorkers = buildMaxWorkers(process.env);

/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    authInterrupts: true,
    // Persisted compilation data need not occupy RAM throughout an idle dev
    // session. Keep source maps and on-demand rebuilding available.
    turbopackMemoryEviction: "full",
    turbopackLazyDynamicImports: true,
    turbopackLazyDynamicImportsSSR: true,
    ...(buildWorkers === undefined ? {} : { cpus: buildWorkers }),
  },
  // The production wrapper owns the separate tsc pass for cold builds.
  typescript: {
    tsconfigPath: "tsconfig.build.json",
    ignoreBuildErrors:
      process.env.MAISTER_TEST_WEB_BUILD === "1" ||
      process.env.MAISTER_SEPARATE_BUILD_TYPECHECK === "1",
  },
  // These server dependencies already run in Node. Bundling their module graphs
  // again for instrumentation and every route inflates dev compilation memory.
  serverExternalPackages: ["pg", "drizzle-orm", "undici", "yaml", "zod"],
  // Production runs directly from the workspace (`next start` / `server.ts`),
  // never `output: "standalone"`. Keep test harnesses, fixtures, and TypeScript
  // source trees out of per-route NFT manifests so dynamic host-path helpers
  // cannot bloat `.next/server` or build memory.
  outputFileTracingExcludes: {
    "*": [
      "./e2e/**",
      "./test-support/**",
      "./test-fixtures/**",
      "./**/__tests__/**",
      "./**/*.test.*",
      "./app/**/*.ts",
      "./app/**/*.tsx",
      "./components/**/*.ts",
      "./components/**/*.tsx",
      "./lib/**/*.ts",
      "./lib/**/*.tsx",
      "../mcp/**",
    ],
  },
  turbopack: {
    root: repoRoot,
    resolveAlias: {
      // FINDING G (ADR-066): replace git-diff-view's lowlight/highlight.js
      // engine with a grammar-free stub. The diff syntax bundle is built
      // server-side with Shiki and hydrated with `diffViewHighlight={true}` +
      // NO client highlighter, so git-diff-view restores the pre-merged syntax
      // without invoking the default engine — this keeps ~hundreds of KB of
      // highlight.js grammars out of the diff client chunk. See
      // `lib/diff/lowlight-stub.ts`.
      "@git-diff-view/lowlight": "./lib/diff/lowlight-stub.ts",
    },
  },
};

export default function configForPhase(phase) {
  if (
    phase === PHASE_PRODUCTION_SERVER &&
    process.env.MAISTER_TEST_WEB_ON_DEMAND_ROUTES === "1"
  ) {
    // Short-lived isolation fixtures only request a few production routes.
    return withNextIntl({
      ...nextConfig,
      experimental: { ...nextConfig.experimental, preloadEntriesOnStart: false },
    });
  }
  const profile = process.env.MAISTER_BUILD_PROFILE ?? "default";
  if (phase !== PHASE_PRODUCTION_BUILD) {
    return withNextIntl(nextConfig);
  }
  const productionConfig = process.env.MAISTER_STAGE_D_BUILD === "1"
    ? { ...nextConfig, generateBuildId: generateStageDBuildId }
    : nextConfig;
  if (profile === "default") return withNextIntl(productionConfig);
  if (profile !== "cold" && profile !== "cold-no-maps") {
    throw new RangeError(
      "MAISTER_BUILD_PROFILE must be default, cold, or cold-no-maps",
    );
  }
  return withNextIntl({
    ...productionConfig,
    experimental: {
      ...productionConfig.experimental,
      turbopackFileSystemCacheForBuild: false,
      ...(profile === "cold-no-maps" && {
        // Share dynamically imported server code across the isolation routes.
        // Keep the full production route set and the release build unchanged.
        ...(process.env.MAISTER_TEST_WEB_BUILD === "1" &&
          process.env.MAISTER_TEST_WEB_ON_DEMAND_ROUTES === "1" && {
            turbopackServerSideNestedAsyncChunking: true,
            turbopackMinify: { server: false },
            turbopackScopeHoisting: false,
            turbopackMangleExportNames: false,
          }),
        turbopackSourceMaps: false,
        turbopackInputSourceMaps: false,
      }),
    },
  });
}

function generateStageDBuildId() {
  const options = { cwd: repoRoot, encoding: "utf8" };
  const revision = execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], options).trim();
  const changes = execFileSync("git", ["status", "--porcelain=v1", "--untracked-files=normal"], options).trim();
  if (changes) throw new Error("Stage D qualification requires a clean candidate checkout");
  return `stage-d-${revision}-${randomUUID()}`;
}
