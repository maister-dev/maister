import "server-only";

import type { AgentMcpServer } from "@/lib/capabilities/agent-map";
import type { ScratchCapabilityProfile, ScratchRun } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import {
  ADAPTER_IDS,
  type AdapterId,
} from "@/lib/acp-runners/adapter-support";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { ExecutionHosts } from "@/lib/execution-host/client";
import type { ScratchCreateOwner } from "@/lib/execution-host/create-owner-contract";
import type { ScratchCreateContinuation } from "./create-continuation";

import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { and, eq } from "drizzle-orm";
import pino from "pino";

import { assertScratchCreateContinuation } from "./create-continuation";
import {
  abandonScratchQuestionRebind,
  commitScratchQuestionRebind,
  type ScratchQuestionRebind,
} from "./epoch-rebind";
import {
  issueScratchQuestionFacadeInTx,
  prepareScratchQuestionFacade,
  type PreparedScratchQuestionFacade,
} from "./question-facade";
import {
  issueScratchKnowledgeFacadeInTx,
  prepareScratchKnowledgeFacade,
  type PreparedScratchKnowledgeFacade,
} from "./knowledge-credential";

import {
  mergeRunnerAdapterLaunch,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import * as schemaModule from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { projectPrivateCreateFailure } from "@/lib/execution-host/private-create-failure";
import {
  isFencedError,
  publishCapabilityBundle,
  releaseAssignmentForRun,
} from "@/lib/execution-host";
import { publishCapabilityBundleContent } from "@/lib/execution-host/capability-profile";
import { mapProfileToAgentArtifacts } from "@/lib/capabilities/agent-map";
import { resolveCapabilityProfile } from "@/lib/capabilities/resolver";
import { loadScratchCapabilityCatalog } from "@/lib/capabilities/scratch-catalog";
import { gateAndOverlayMcpServers } from "@/lib/mcp/materialization-gate";
import {
  computeScratchRunnerSnapshotDigest,
  parseScratchPreCreateIntent,
  verifyCurrentScratchSetup,
} from "@/lib/scratch-runs/launch-commit";
import {
  issueProductScratchFacadeInTx,
  prepareProductScratchFacade,
  type PreparedProductScratchFacade,
} from "@/lib/product-workspace/scratch-publication-capability";
import { assertProductScratchSourceAccess } from "@/lib/product-workspace/scratch-source";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { scratchStepId } from "@/lib/scratch-runs/launch";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";

const {
  localPackages,
  platformAcpRunners,
  projects,
  runs,
  scratchCapabilityProfiles,
  scratchRuns,
  workspaces,
} = schemaModule as unknown as Record<string, any>;

const log = pino({
  name: "scratch-respawn",
  level: process.env.LOG_LEVEL ?? "info",
});

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = {
  select: any;
  update: any;
  transaction: any;
};

export type ScratchLaunchExecutor = {
  agent: AdapterId;
  model: string;
  env?: Record<string, string>;
};

type ScratchRecoveredRunner = {
  executor: ScratchLaunchExecutor;
  snapshot: RunnerSnapshot;
};

type ScratchRecoveryCreateContinuation = Extract<
  ScratchCreateContinuation,
  { kind: "recovery" | "package_recovery" }
>;

export type ScratchRespawnRows = Awaited<
  ReturnType<typeof loadScratchRecoveryRows>
>;

/** Everything a respawn of the run's `default` session needs, read from
 * server state only: the run, its dialog, the workspace (or, for a project-less
 * assistant, the local package's working dir), the runner snapshot and the ACP
 * resume handle. Shared by Recover and the idle resume after a host park. */
export async function loadScratchRecoveryRows(db: Db, runId: string) {
  const runRows = await db.select().from(runs).where(eq(runs.id, runId));
  const run = runRows[0];

  if (!run) {
    throw new MaisterError("PRECONDITION", `run not found: ${runId}`);
  }
  if (run.runKind !== "scratch") {
    throw new MaisterError("PRECONDITION", `run is not scratch: ${runId}`);
  }

  const [scratchRows, workspaceRows, profileRows] = await Promise.all([
    db.select().from(scratchRuns).where(eq(scratchRuns.runId, runId)),
    db.select().from(workspaces).where(eq(workspaces.runId, runId)),
    db
      .select()
      .from(scratchCapabilityProfiles)
      .where(eq(scratchCapabilityProfiles.runId, runId)),
  ]);
  const scratch = scratchRows[0];
  const activeSession = await loadActiveRunSession(db, runId);
  const recoveredRunner = await loadScratchLaunchExecutor(
    db,
    activeSession,
    runId,
  );

  if (!scratch) {
    throw new MaisterError(
      "PRECONDITION",
      `scratch metadata not found: ${runId}`,
    );
  }

  // ADR-097: a project-less local-package assistant run has NO workspace row and
  // NO project — its cwd + sole confinement root is the local package's
  // git-backed working_dir. Resolve a workspace-/project-SHAPED view (and carry
  // confineRoot) so the resume path stays uniform; a project run keeps its rows.
  let worktreePath: string | null;
  let workspaceOwnershipKind: "local" | "host_owned";
  let workspaceInputDigest: string | null = null;
  let workspaceRemoved: boolean;
  let projectSlug: string;
  let confineRoot: string | undefined;

  if (run.localPackageId) {
    const pkgRows = await db
      .select()
      .from(localPackages)
      .where(eq(localPackages.id, run.localPackageId));
    const pkg = pkgRows[0];

    if (!pkg) {
      throw new MaisterError(
        "PRECONDITION",
        `local package not found for assistant run: ${runId}`,
      );
    }
    worktreePath = pkg.workingDir;
    workspaceOwnershipKind = "local";
    workspaceRemoved = false;
    projectSlug = pkg.slug;
    confineRoot = pkg.workingDir;
  } else {
    const workspace = workspaceRows[0];
    const projectRows = await db
      .select()
      .from(projects)
      .where(eq(projects.id, run.projectId));
    const project = projectRows[0];

    if (!workspace) {
      throw new MaisterError("PRECONDITION", `workspace not found: ${runId}`);
    }
    if (!project) {
      throw new MaisterError(
        "PRECONDITION",
        `project not found: ${run.projectId}`,
      );
    }
    workspaceOwnershipKind =
      workspace.ownershipKind === "host_owned" ? "host_owned" : "local";
    workspaceInputDigest = workspace.ownershipKind === "host_owned" ? workspace.workspaceInputDigest : null;
    worktreePath =
      workspaceOwnershipKind === "host_owned" ? null : workspace.worktreePath;
    workspaceRemoved = Boolean(workspace.removedAt);
    projectSlug = project.slug;
    confineRoot = undefined;
  }

  return {
    run,
    scratch,
    worktreePath,
    workspaceOwnershipKind,
    workspaceInputDigest,
    workspaceRemoved,
    projectSlug,
    confineRoot,
    acpSessionId: activeSession?.acpSessionId ?? null,
    hostSessionId: activeSession?.hostSessionId ?? null,
    executor: recoveredRunner.executor,
    runnerSnapshot: recoveredRunner.snapshot,
    profile: profileRows[0] ?? null,
  };
}

async function loadScratchLaunchExecutor(
  db: Db,
  active: {
    runnerSnapshot: RunnerSnapshot | null;
    runnerId: string | null;
  } | null,
  runId: string,
): Promise<ScratchRecoveredRunner> {
  if (active?.runnerSnapshot) {
    return {
      executor: {
        agent: active.runnerSnapshot.capabilityAgent as AdapterId,
        model: active.runnerSnapshot.model,
      },
      snapshot: active.runnerSnapshot,
    };
  }

  if (active?.runnerId) {
    const runnerRows = await db
      .select()
      .from(platformAcpRunners)
      .where(eq(platformAcpRunners.id, active.runnerId));
    const runner = runnerRows[0];

    if (!runner) {
      throw new MaisterError(
        "PRECONDITION",
        `ACP runner not found: ${active.runnerId}`,
      );
    }

    return {
      executor: {
        agent: runner.capabilityAgent,
        model: runner.model,
      },
      snapshot: {
        id: runner.id,
        adapter: runner.adapter,
        capabilityAgent: runner.capabilityAgent,
        model: runner.model,
        provider: runner.provider,
        providerKind: runner.provider.kind,
        permissionPolicy: runner.permissionPolicy,
      },
    };
  }

  throw new MaisterError(
    "PRECONDITION",
    `no ACP runner snapshot found for run ${runId}`,
  );
}

/** The pre-claim state a failed respawn restores. `resumeRequestedAt` is the
 * queue key an idle-resume claim cleared (absent for Recover, which never
 * touches it). */
export type ScratchClaimObserved = {
  status: "Crashed" | "NeedsInputIdle";
  currentStepId: string | null;
  resumeRequestedAt?: Date | null;
};

/** A failed respawn after a claim: `Running` → the observed pre-claim status
 * (predicated on `Running` so a concurrent transition is never clobbered) and
 * the never-driven generation released, in ONE tx — mirrors rollbackResumedRun.
 * A private create may already have marked the dialog Starting; restore that
 * unacknowledged handoff while preserving the previous session binding. */
export async function rollbackScratchClaim(
  db: Db,
  runId: string,
  assignmentId: string,
  observed: ScratchClaimObserved,
  releaseReason: string,
  failure?: Readonly<{
    commandId: string;
    error: unknown;
    assignmentEpoch?: number;
  }>,
): Promise<void> {
  const projectedFailure = failure
    ? projectPrivateCreateFailure(failure.error, {
        runId,
        assignmentId,
        ...(failure.assignmentEpoch === undefined
          ? {}
          : { assignmentEpoch: failure.assignmentEpoch }),
        stage: "session_create",
      })
    : null;

  await db.transaction(async (tx: Db) => {
    const rows = await tx
      .update(runs)
      .set({
        status: observed.status,
        currentStepId: observed.currentStepId,
        resumeStartedAt: null,
        ...(observed.resumeRequestedAt === undefined
          ? {}
          : { resumeRequestedAt: observed.resumeRequestedAt }),
      })
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.status, "Running"),
          eq(runs.executionAssignmentId, assignmentId),
        ),
      )
      .returning({ id: runs.id });

    if (rows.length === 0) return;

    await tx
      .update(scratchRuns)
      .set({
        dialogStatus: observed.status === "Crashed" ? "Crashed" : "NeedsInput",
        updatedAt: new Date(),
        ...(failure && projectedFailure
          ? {
              errorCode: projectedFailure.code,
              errorMessage: projectedFailure.message,
              errorMetadata: {
                ...projectedFailure.details,
                diagnosticStage: projectedFailure.details?.stage ?? null,
                stage: "session_create",
                commandId: failure.commandId,
                assignmentId,
              },
            }
          : {}),
      })
      .where(
        and(
          eq(scratchRuns.runId, runId),
          eq(scratchRuns.dialogStatus, "Starting"),
        ),
      );

    await releaseAssignmentForRun(
      tx as unknown as ExecutionDb,
      runId,
      releaseReason,
    );
  });
  log.info(
    { runId, restoredStatus: observed.status },
    "scratch-claim-rolled-back",
  );
}

function selectedIds(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
    throw new MaisterError("CONFLICT", "The Scratch capability selection is incomplete", {
      details: { reason: "unsafe_to_retry" },
    });
  return value;
}

/** Local launches retain the exact selection and profile digest instead of a host setup. */
async function restoreLocalMcp(
  db: ExecutionDb,
  scratch: ScratchRun,
  saved: ScratchCapabilityProfile,
  agent: AdapterId,
) {
  if (!scratch.projectId || !saved.selectedMcpIds.length) return [];
  const { catalog: live, mcpBindings } = await loadScratchCapabilityCatalog(
    scratch.projectId,
    db,
  );
  // A pre-0551 home can retain a bare attachment ID. The full saved profile
  // digest below still has to match, including record IDs and release pins.
  const catalog =
    saved.restrictions.packageSkillRefs === undefined
      ? live.map((record) => {
          if (
            record.kind !== "skill" ||
            record.material.origin !== "package-attachment" ||
            !saved.selectedSkillIds.includes(record.label) ||
            saved.selectedSkillIds.includes(record.capabilityRefId)
          )
            return record;
          return { ...record, capabilityRefId: record.label };
        })
      : live;
  const profile = resolveCapabilityProfile({
    projectId: scratch.projectId, executorAgent: agent, catalog, mcpBindings,
    selectedMcpIds: saved.selectedMcpIds,
    selectedSkillIds: saved.selectedSkillIds,
    selectedRuleIds: saved.selectedRuleIds,
    selectedAgentDefinitionIds: selectedIds(saved.restrictions.selectedAgentDefinitionIds),
    selectedRestrictionIds: selectedIds(saved.restrictions.selectedRestrictionIds),
    planMode: scratch.planMode, workMode: scratch.workMode, reasoningEffort: scratch.reasoningEffort,
  });
  if (saved.profileDigest !== profile.profileDigest)
    throw new MaisterError("CONFLICT", "The Scratch capability profile changed before recovery", {
      details: { reason: "unsafe_to_retry" },
    });
  const { mcpServers } = mapProfileToAgentArtifacts({ agent, profile });
  const gated = await gateAndOverlayMcpServers({
    db, projectId: scratch.projectId, runId: scratch.runId, supported: profile.supported,
    mcpServers, execTrust: "trusted", adapter: agent,
  });
  return gated.mcpServers;
}

/** Respawns the run's `default` session with `session/resume` on the ACP
 * handle, through the client bound to the placement the caller's claim minted.
 * A failed create rolls the claim back to `observed` — except a fenced one,
 * whose run belongs to a newer generation (ADR-166 E-EH-11). */
export async function respawnScratchSession(args: {
  db: Db;
  hosts: ExecutionHosts;
  runId: string;
  assignmentId: string;
  // The conversation to restore. Required: a respawn without it would be a
  // `session/new` that silently orphans the dialog.
  acpSessionId: string;
  rows: Pick<
    ScratchRespawnRows,
    "executor" | "runnerSnapshot" | "profile" | "run" | "scratch" | "workspaceOwnershipKind" | "workspaceInputDigest"
  >;
  continuation: ScratchRecoveryCreateContinuation;
  recordSuccessAudit?: (tx: ExecutionDb) => Promise<void>;
  questionRebind?: ScratchQuestionRebind | null;
  observed: ScratchClaimObserved;
  releaseReason: string;
}) {
  const { db, runId, rows } = args;
  const execution = await args.hosts.executionFor(runId, {
    assignmentId: args.assignmentId,
  });

  const packageId = rows.run.localPackageId as string | null;
  const [pkg] = packageId
    ? await db
        .select()
        .from(localPackages)
        .where(eq(localPackages.id, packageId))
    : [];
  const owner: ScratchCreateOwner = packageId
    ? {
        variant: "package_scratch",
        scratchRunId: runId,
        turnId: args.assignmentId,
        promptOrdinal: 0,
        localPackageId: packageId,
        postprocessActionId: randomUUID(),
        lockGeneration: pkg?.lockedBySession ?? "",
      }
    : {
        variant: "scratch",
        scratchRunId: runId,
        turnId: args.assignmentId,
        promptOrdinal: 0,
      };
  const continuation: ScratchRecoveryCreateContinuation = {
    ...args.continuation,
    kind: packageId ? "package_recovery" : "recovery",
  };

  try {
    await assertProductScratchSourceAccess(db as unknown as ExecutionDb, runId);
    if (packageId && !pkg?.lockedBySession)
      throw new MaisterError(
        "CONFLICT",
        "Reopen the local package and acquire its edit lock before recovering the assistant",
        { details: { reason: "assistant_edit_lock_required", runId } },
      );
    if (rows.workspaceOwnershipKind === "host_owned") {
      const retained = parseScratchPreCreateIntent(rows.scratch.preCreateIntent);
      if (!retained)
        throw new MaisterError("CONFLICT", "Missing or invalid Scratch recovery intent", {
          details: { reason: "unsafe_to_retry" },
        });
      if (rows.workspaceInputDigest !== retained.workspaceInputDigest)
        throw new MaisterError("CONFLICT", "The Scratch workspace inputs changed before recovery", {
          details: { reason: "workspace_input_changed" },
        });
    }
    const setup = rows.workspaceOwnershipKind === "host_owned"
      ? await verifyCurrentScratchSetup(db as unknown as ExecutionDb, runId, args.assignmentId)
      : null;
    if (setup && (setup.runnerSnapshotDigest !== computeScratchRunnerSnapshotDigest(rows.runnerSnapshot) ||
        setup.profileDigest !== rows.profile?.profileDigest))
      throw new MaisterError("CONFLICT", "The Scratch recovery settings changed", {
        details: { reason: "unsafe_to_retry" },
      });
    const resolvedAdapter: AdapterId = (
      ADAPTER_IDS as readonly string[]
    ).includes(rows.runnerSnapshot.adapter)
      ? (rows.runnerSnapshot.adapter as AdapterId)
      : rows.executor.agent;
    const setupAdapter: AdapterId | null = (
      ADAPTER_IDS as readonly string[]
    ).includes(rows.runnerSnapshot.adapter)
      ? (rows.runnerSnapshot.adapter as AdapterId)
      : null;

    let preparedProjectMcpServers: AgentMcpServer[] = [];
    let preparedFacades: {
      product: PreparedProductScratchFacade | null;
      question: PreparedScratchQuestionFacade | null;
      knowledge: PreparedScratchKnowledgeFacade | null;
    } = {
      product: null,
      question: null,
      knowledge: null,
    };
    let payloadPrepared = false;

    const session = await execution.client.createOwnedSession(
      owner,
      async () => {
        let capabilityBundle:
          | { profileObjectId: string; instructionsObjectId: string }
          | undefined;
        let projectMcpServers: AgentMcpServer[] = [];
        let addressedClaudePermissions:
          | { allow?: string[]; deny?: string[] }
          | undefined;

        if (!setup && rows.profile?.materializedPath) {
          projectMcpServers = await restoreLocalMcp(
            db as unknown as ExecutionDb,
            rows.scratch,
            rows.profile,
            resolvedAdapter,
          );
          capabilityBundle = await publishCapabilityBundle({
            client: execution.client,
            runId,
            sourceId: "scratch-session",
            profileLogicalName: "scratch-capability-profile.json",
            profilePath: join(rows.profile.materializedPath, "profile.json"),
            instructionsLogicalName: "scratch-capability-instructions.md",
            instructionsPath: join(
              rows.profile.materializedPath,
              "instructions.md",
            ),
          });
        } else if (setup) {
          capabilityBundle = await publishCapabilityBundleContent(
            {
              client: execution.client,
              runId,
              sourceId: "scratch-session",
              profileLogicalName: "scratch-capability-profile.json",
              instructionsLogicalName: "scratch-capability-instructions.md",
            },
            setup.addressedCapability.capabilityContent,
          );
          if (rows.scratch.projectId) {
            const gated = await gateAndOverlayMcpServers({
              db: db as never,
              projectId: rows.scratch.projectId,
              runId,
              supported: setup.addressedCapability.supportedMcps.map(
                (entry) => ({
                  kind: "mcp" as const,
                  capabilityRefId: entry.capabilityRefId,
                  source: entry.source,
                }),
              ),
              mcpServers: setup.addressedCapability.mcpServers,
              execTrust: "trusted",
              adapter: setupAdapter,
            });
            projectMcpServers = gated.mcpServers;
          }
          addressedClaudePermissions =
            setup.addressedCapability.claudePermissions;
        }

        preparedProjectMcpServers = [...projectMcpServers];
        // Prepare facade credentials in memory ONLY; revoke/insert strictly
        // inside `bindCredentials(tx)` so failed/fenced admissions never leak
        // unrevoked tokens.
        preparedFacades = {
          product: rows.scratch.launchKey
            ? await prepareProductScratchFacade(
                db as unknown as ExecutionDb,
                execution.client,
              )
            : null,
          question: rows.scratch.projectId
            ? await prepareScratchQuestionFacade(
                db as unknown as ExecutionDb,
                execution.client,
              )
            : null,
          knowledge: await prepareScratchKnowledgeFacade(
            db as unknown as ExecutionDb,
            execution.client,
          ),
        };
        payloadPrepared = true;

        return {
          ...(projectMcpServers.length > 0
            ? { mcpServers: projectMcpServers }
            : {}),
          ...(addressedClaudePermissions
            ? { claudePermissions: addressedClaudePermissions }
            : {}),
          ...(packageId ? { readOnlySession: true } : {}),
          stepId: scratchStepId(),
          executor: rows.executor,
          runner: runnerSupervisorInput({ snapshot: rows.runnerSnapshot }),
          resumeSessionId: args.acpSessionId,
          capabilityProfileObjectId: capabilityBundle?.profileObjectId,
          capabilityInstructionsObjectId:
            capabilityBundle?.instructionsObjectId,
          adapterLaunch: mergeRunnerAdapterLaunch(
            rows.runnerSnapshot,
            rows.profile?.adapterLaunch ?? undefined,
          ),
        };
      },
      {
        prepareContinuation: async () => continuation,
        assertCommit: async (tx) => {
          await assertScratchCreateContinuation(
            tx,
            execution.client,
            owner,
            continuation,
          );
          if (setup) {
            const current = await verifyCurrentScratchSetup(
              tx,
              runId,
              args.assignmentId,
            );
            if (current.intentDigest !== setup.intentDigest)
              throw new MaisterError(
                "CONFLICT",
                "The Scratch recovery setup changed before admission",
                {
                  details: { reason: "unsafe_to_retry" },
                },
              );
            if (payloadPrepared && rows.scratch.projectId) {
              const rechecked = await gateAndOverlayMcpServers({
                db: tx as never,
                projectId: rows.scratch.projectId,
                runId,
                supported: current.addressedCapability.supportedMcps.map(
                  (entry) => ({
                    kind: "mcp" as const,
                    capabilityRefId: entry.capabilityRefId,
                    source: entry.source,
                  }),
                ),
                mcpServers: current.addressedCapability.mcpServers,
                execTrust: "trusted",
                adapter: setupAdapter,
              });
              if (
                !isDeepStrictEqual(
                  rechecked.mcpServers,
                  preparedProjectMcpServers,
                )
              ) {
                throw new MaisterError(
                  "CONFLICT",
                  "The Scratch MCP configuration changed before admission",
                  { details: { reason: "unsafe_to_retry" } },
                );
              }
            }
          } else if (payloadPrepared && rows.profile?.materializedPath) {
            const recheckedLocal = await restoreLocalMcp(
              tx,
              rows.scratch,
              rows.profile,
              resolvedAdapter,
            );
            if (
              !isDeepStrictEqual(recheckedLocal, preparedProjectMcpServers)
            ) {
              throw new MaisterError(
                "CONFLICT",
                "The Scratch MCP configuration changed before admission",
                { details: { reason: "unsafe_to_retry" } },
              );
            }
          }
          await args.recordSuccessAudit?.(tx);
        },
        bindCredentials: async (tx) => {
          const issuedServers: AgentMcpServer[] = [];

          if (preparedFacades.product) {
            const server = await issueProductScratchFacadeInTx(
              tx,
              execution.client,
              preparedFacades.product,
            );

            if (server) issuedServers.push(server);
          }
          if (preparedFacades.question) {
            const server = await issueScratchQuestionFacadeInTx(
              tx,
              execution.client,
              preparedFacades.question,
              rows.runnerSnapshot,
            );

            if (server) issuedServers.push(server);
          }
          if (preparedFacades.knowledge) {
            const server = await issueScratchKnowledgeFacadeInTx(
              tx,
              execution.client,
              preparedFacades.knowledge,
            );

            if (server) issuedServers.push(server);
          }

          return issuedServers;
        },
        // assertCommit also runs for lookups and retries. Publish answer
        // objects exactly once, in the transaction issuing the new create.
        afterIssueCommand: async (tx, issued) => {
          if (args.questionRebind)
            await commitScratchQuestionRebind(
              tx,
              args.questionRebind,
              issued.id,
            );
        },
      },
    );

    log.info(
      {
        runId,
        assignmentId: args.assignmentId,
        hostSessionId: session.sessionId,
      },
      "scratch-session-respawned",
    );

    return { execution, session, createOwner: owner };
  } catch (err) {
    if (err instanceof SessionCreatePending) throw err;
    if (isFencedError(err)) {
      log.warn({ runId, assignmentId: args.assignmentId }, "driver-yielded");
      throw err;
    }
    if (args.questionRebind) {
      await abandonScratchQuestionRebind(
        db as unknown as ExecutionDb,
        args.questionRebind,
        "idle_create_failed",
        { preserveAvailable: false },
      ).catch(() => undefined);
    }
    await rollbackScratchClaim(
      db,
      runId,
      args.assignmentId,
      args.observed,
      args.releaseReason,
    );
    throw err;
  }
}
