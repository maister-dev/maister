import "server-only";

import type {
  OperationalIntegrityBaseline,
  OperationalResourceKind,
} from "@/lib/run-results/operational-types";
import type {
  OperationalProbeContext,
  WorkspaceIntegrityLimit,
} from "@/lib/agents/operational-diagnostics";
import type { WorktreeIgnoreWrite } from "@/lib/capabilities/materialize-bundle";
import type { Db } from "@/lib/execution-host/db";

import pino from "pino";

import {
  captureOperationalBaselineCore,
  captureOperationalGenerationCore,
  createNodeOperationalIntegrityFs,
  verifyOperationalIntegrityCore,
  type OperationalIntegrityGitAdapter,
  type OperationalIntegrityLimits,
  type OperationalIntegrityLogger,
  type OperationalIntegrityResult,
  type OperationalRefEvidence,
} from "../../../runtime/operational-integrity";

import { reportPreparationCleanupFailure } from "@/lib/agents/preparation-trace";
import { readIntegrityCheckSettings } from "@/lib/workspace-integrity/settings";
import {
  executeRepositoryGit,
  GitExecutionTimeout,
} from "@/lib/project-config-persistence/git-process";

const log = pino({ name: "operational-integrity" });

const coreLogger: OperationalIntegrityLogger = {
  debug: (payload, msg) => log.debug(payload, msg),
  warn: (payload, msg) => log.warn(payload, msg),
  error: (payload, msg) => log.error(payload, msg),
};

const webGitAdapter: OperationalIntegrityGitAdapter = {
  exec: (cwd, args, options) =>
    executeRepositoryGit(cwd, [...args], {
      env: options.env,
      timeout: options.timeoutMs,
      maxBuffer: options.maxBufferBytes,
    }),
  isTimeoutError: (error) => error instanceof GitExecutionTimeout,
};

type ProbeOptions = {
  clock?: () => number;
  stage?: WorkspaceIntegrityLimit["stage"];
  resource?: WorkspaceIntegrityLimit["resource"];
  context?: OperationalProbeContext;
  legacyEphemeral?: boolean;
};

export type { OperationalIntegrityResult, OperationalRefEvidence };

async function loadCoreLimits(
  db: Pick<Db, "select">,
): Promise<OperationalIntegrityLimits> {
  const settings = await readIntegrityCheckSettings(db);

  return {
    maxEntries: settings.maxEntries.value,
    maxSizeBytes: settings.maxSizeMiB.value * 1024 * 1024,
    maxDurationMs: settings.maxDurationSeconds.value * 1000,
  };
}

export async function captureOperationalBaseline(
  db: Pick<Db, "select">,
  cwd: string,
  resourceKind: OperationalResourceKind,
  limits: ProbeOptions = {},
): Promise<OperationalIntegrityBaseline> {
  const coreLimits = await loadCoreLimits(db);
  const baseline = await captureOperationalBaselineCore({
    cwd,
    resourceKind,
    limits: coreLimits,
    fs: createNodeOperationalIntegrityFs(),
    git: webGitAdapter,
    clock: limits.clock,
    stage: limits.stage,
    resource: limits.resource,
    context: limits.context,
    legacyEphemeral: limits.legacyEphemeral,
    logger: coreLogger,
    onCleanupFailure: reportPreparationCleanupFailure,
  });

  return {
    ...baseline,
    version: baseline.version === 2 ? 2 : 1,
  };
}

/** Only trusted generation writes may extend expected bytes; no directory exemptions survive. */
export async function captureOperationalGeneration(
  db: Pick<Db, "select">,
  cwd: string,
  baseline: OperationalIntegrityBaseline,
  ownedPaths: readonly string[],
  limits: ProbeOptions & { gitignoreWrite?: WorktreeIgnoreWrite } = {},
): Promise<OperationalIntegrityBaseline> {
  const coreLimits = await loadCoreLimits(db);

  // The adapter checked the preimage. Require its exact output in the same
  // scan as the leased files. The repository file is never a cleanup lease.
  const write = limits.gitignoreWrite;

  return captureOperationalGenerationCore({
    cwd,
    baseline: write
      ? {
          ...baseline,
          platform: [
            ...baseline.platform,
            {
              path: ".gitignore",
              type: "file",
              sha256: write.sha256,
              mode: write.mode,
            },
          ],
        }
      : baseline,
    ownedPaths,
    limits: coreLimits,
    fs: createNodeOperationalIntegrityFs(),
    git: webGitAdapter,
    clock: limits.clock,
    stage: limits.stage,
    resource: limits.resource,
    context: limits.context,
    logger: coreLogger,
    onCleanupFailure: reportPreparationCleanupFailure,
  });
}

export async function verifyOperationalIntegrity(
  db: Pick<Db, "select">,
  cwd: string,
  baseline: OperationalIntegrityBaseline | null,
  refEvidence: readonly OperationalRefEvidence[] = [],
  limits: ProbeOptions = {},
): Promise<OperationalIntegrityResult> {
  if (!baseline || (baseline.version !== 1 && baseline.version !== 2)) {
    return {
      verdict: "indeterminate",
      reasonCodes: ["operational_baseline_missing"],
      changedPaths: [],
    };
  }
  const coreLimits = await loadCoreLimits(db);

  return verifyOperationalIntegrityCore({
    cwd,
    baseline,
    refEvidence,
    limits: coreLimits,
    fs: createNodeOperationalIntegrityFs(),
    git: webGitAdapter,
    clock: limits.clock,
    stage: limits.stage,
    resource: limits.resource,
    context: limits.context,
    logger: coreLogger,
    onCleanupFailure: reportPreparationCleanupFailure,
  });
}
