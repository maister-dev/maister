import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import pino from "pino";
import { describe, expect, it } from "vitest";

import { loadFlowManifest } from "@/lib/config";
import type {
  FlowYamlV1,
  NodeDef,
  SessionPolicy,
  WorkspacePolicy,
} from "@/lib/config.schema";
import {
  compileManifest,
  verifyOutputRepairAndFreshAttempt,
} from "@/lib/flows/graph/compile";
import {
  manifestSupportsOutputRepair,
  resolveEffectiveRepairPolicy,
} from "@/lib/flows/graph/output-repair";
import { resolveSessionPolicy } from "@/lib/flows/graph/session-policy";
import {
  isSessionPolicyLocked,
  resolveReworkSessionDefaults,
  resolveRunnerReworkSessionPolicy,
} from "@/lib/runs/rework-session-types";
import { validatePackageCompatibility } from "@/scripts/validate-package-compatibility";

const log = pino({
  name: "output-repair-compat-test",
  level: process.env.LOG_LEVEL ?? "info",
});

const here = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(here, "../../../..");
const REPO_FIXTURE_ROOTS = [
  resolve(WEB_ROOT, "test-fixtures"),
  resolve(WEB_ROOT, "lib/flows/__tests__/_fixtures"),
];

const AI_NODE_TYPES = new Set(["ai_coding", "judge", "orchestrator"]);

function discoverFlowManifests(rootDir: string): string[] {
  if (!existsSync(rootDir)) return [];

  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);

      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (
        entry.isFile() &&
        (entry.name === "flow.yaml" || entry.name.endsWith(".flow.yaml"))
      ) {
        found.push(fullPath);
      }
    }
  };

  walk(rootDir);

  return found.sort();
}

function discoverPackageNames(pluginsRoot: string): string[] {
  const packagesDir = join(pluginsRoot, "packages");

  if (!existsSync(packagesDir)) return [];

  return readdirSync(packagesDir)
    .filter((name) => {
      const pkgDir = join(packagesDir, name);

      return (
        statSync(pkgDir).isDirectory() &&
        existsSync(join(pkgDir, "maister-package.yaml"))
      );
    })
    .sort();
}

type CompatibilityStats = {
  flowsValidated: number;
  onMismatchRetryNodes: number;
  newSessionReworkTransitions: number;
  aifNewSessionPreserved: number;
};

async function validateManifestCompatibility(
  filePath: string,
  stats: CompatibilityStats,
  opts: { allowLegacyReviewFeedbackGap?: boolean } = {},
): Promise<FlowYamlV1> {
  const manifest = await loadFlowManifest(filePath);
  const nodes = (manifest.nodes ?? []) as NodeDef[];
  const nodesById = new Map(nodes.map((node) => [node.id, node]));

  for (const node of nodes) {
    verifyOutputRepairAndFreshAttempt(
      node,
      nodesById,
      manifest.defaults?.output_repair,
      manifest.execution?.workspace,
      manifest.name,
    );
  }
  try {
    const compiled = compileManifest(manifest);

    expect(compiled.nodes.size).toBeGreaterThan(0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);

    if (
      opts.allowLegacyReviewFeedbackGap &&
      msg.includes("must render commentsVar")
    ) {
      log.debug(
        { filePath: relative(WEB_ROOT, filePath), reason: msg },
        "legacy test fixture skips pre-existing commentsVar compile check",
      );
    } else {
      throw err;
    }
  }
  stats.flowsValidated += 1;

  const isLegacy = !manifestSupportsOutputRepair(manifest.compat?.engine_min);

  for (const node of nodes) {
    const isAiNode = AI_NODE_TYPES.has(node.type);

    if (isAiNode && isLegacy) {
      const effectiveRepair = resolveEffectiveRepairPolicy({
        isAiNode: true,
        hasVerifiableOutput: true,
        nodePolicy: node.output?.repair,
        defaultsPolicy: manifest.defaults?.output_repair,
        envCeiling: 5,
      });

      expect(effectiveRepair.enabled).toBe(false);
    }

    if (isAiNode && node.output?.result?.on_mismatch === "retry") {
      stats.onMismatchRetryNodes += 1;
    }

    if (node.type === "human" && node.rework) {
      const allowedPolicies = (node.rework.workspacePolicies ?? [
        "keep",
      ]) as WorkspacePolicy[];

      for (const targetId of node.rework.allowedTargets ?? []) {
        const targetNode = nodesById.get(targetId);
        const resolved = resolveSessionPolicy({
          reworkPolicy: node.rework.session_policy,
          nodePolicy: (
            targetNode as { session_policy?: SessionPolicy } | undefined
          )?.session_policy,
          flowDefault: manifest.defaults?.session_policy,
        });

        const allowOverride = node.rework.allow_session_override === true;

        if (resolved.policy === "new_session" && !allowOverride) {
          stats.newSessionReworkTransitions += 1;
          if (
            filePath.includes("/packages/aif/flows/dev/") ||
            filePath.includes("/packages/aif/flows/dev-light/")
          ) {
            stats.aifNewSessionPreserved += 1;
          }

          const defaultsByWs = resolveReworkSessionDefaults({
            resolvedSessionPolicy: resolved.policy,
            eligible: true,
          });

          for (const wsPolicy of allowedPolicies) {
            expect(defaultsByWs[wsPolicy]).toBe("new_session");
            expect(
              isSessionPolicyLocked({
                workspacePolicy: wsPolicy,
                resolvedSessionPolicy: resolved.policy,
                allowSessionOverride: false,
                eligible: true,
              }),
            ).toBe(true);
            expect(
              resolveRunnerReworkSessionPolicy({
                workspacePolicy: wsPolicy,
                persistedSessionPolicy: null,
                resolved,
                engineMin: manifest.compat?.engine_min,
              }).policy,
            ).toBe("new_session");
          }
        }
      }
    }
  }

  return manifest;
}

describe("Phase 6 T27 — Flow backward compatibility and plugin corpus (RWS-09)", () => {
  it("IT-RWS-09 validates all in-repo fixtures and external maister-plugins flows without breaking legacy manifests or rewriting deliberate new_session transitions", async () => {
    const startedAt = Date.now();
    const repoManifests = REPO_FIXTURE_ROOTS.flatMap((root) =>
      discoverFlowManifests(root),
    );

    expect(repoManifests.length).toBeGreaterThanOrEqual(10);

    const stats: CompatibilityStats = {
      flowsValidated: 0,
      onMismatchRetryNodes: 0,
      newSessionReworkTransitions: 0,
      aifNewSessionPreserved: 0,
    };

    for (const filePath of repoManifests) {
      await validateManifestCompatibility(filePath, stats, {
        allowLegacyReviewFeedbackGap: filePath.includes(
          "/test-fixtures/rah/flows/",
        ),
      });
    }

    const pluginsDir = process.env.MAISTER_PLUGINS_DIR?.trim();
    const hasExternalPlugins = Boolean(pluginsDir && existsSync(pluginsDir));
    let externalFlowsValidated = 0;
    let packagesValidated = 0;

    if (hasExternalPlugins && pluginsDir) {
      const externalManifests = discoverFlowManifests(
        join(pluginsDir, "packages"),
      );

      expect(externalManifests.length).toBeGreaterThanOrEqual(49);

      for (const filePath of externalManifests) {
        const before = stats.flowsValidated;

        await validateManifestCompatibility(filePath, stats);
        externalFlowsValidated += stats.flowsValidated - before;
      }

      const packageNames = discoverPackageNames(pluginsDir);

      expect(packageNames.length).toBeGreaterThanOrEqual(10);

      for (const packageName of packageNames) {
        const result = await validatePackageCompatibility({
          mode: "ci",
          source: pluginsDir,
          tag: `${packageName}/v0.0.0-compat`,
        });

        expect(result.packageName).toBe(packageName);
        packagesValidated += 1;
      }

      expect(stats.onMismatchRetryNodes).toBeGreaterThanOrEqual(40);
      expect(stats.newSessionReworkTransitions).toBeGreaterThan(0);
      expect(stats.aifNewSessionPreserved).toBeGreaterThan(0);
    }

    log.info(
      {
        flowsValidated: stats.flowsValidated,
        repoFixturesValidated: repoManifests.length,
        externalFlowsValidated,
        packagesValidated,
        onMismatchRetryNodes: stats.onMismatchRetryNodes,
        newSessionReworkTransitions: stats.newSessionReworkTransitions,
        aifNewSessionPreserved: stats.aifNewSessionPreserved,
        skippedExternal: !hasExternalPlugins,
        repoRoots: REPO_FIXTURE_ROOTS.map((r) => relative(WEB_ROOT, r)),
        durationMs: Date.now() - startedAt,
      },
      "output-repair backward compatibility corpus validated",
    );
  });
});
