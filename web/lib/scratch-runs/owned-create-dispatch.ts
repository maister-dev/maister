import "server-only";

import type { AmbientMemoryBundle } from "@/lib/brain/ambient-context";
import type { AgentMcpServer } from "@/lib/capabilities/agent-map";
import type { ScratchExecution } from "./events";
import type { ScratchCreateContinuation } from "./create-continuation";
import type { Db } from "@/lib/execution-host/db";
import type { ScratchCreateOwner } from "@/lib/execution-host/create-owner-contract";
import type { ExecutionHosts } from "@/lib/execution-host/client";

import { randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { MAX_OBJECT_RESPONSE_BYTES } from "../../../runtime/object-transfer-windows";
import { normalizeWorkspaceRelativeFilePath } from "../../../runtime/repository-path";

import {
  assembleScratchAmbientContext,
  persistScratchAmbientSnapshotInTx,
} from "./ambient-service";
import { publishScratchBranchHistory } from "./branch-publish";
import { failScratchMessageTurn, markScratchCrashed } from "./crash-and-retry";
import { wakeQueuedScratchDispatch } from "./events";
import { lockScratchRunRows } from "./turn-completion";
import { throwScratchFileCapabilityRefusal } from "./workspace-files";

import { ADAPTER_IDS, type AdapterId } from "@/lib/acp-runners/adapter-support";
import {
  mergeRunnerAdapterLaunch,
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { getDb } from "@/lib/db/client";
import {
  executionAssignments,
  executionCommands,
  projects,
  runs,
  runSessions,
  scratchCapabilityProfiles,
  workspaces,
  scratchRuns,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { createExecutionHosts, isFencedError } from "@/lib/execution-host";
import { evaluateAssignmentCapability } from "@/lib/execution-host/capability-decision";
import { publishCapabilityBundleContent } from "@/lib/execution-host/capability-profile";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import { staleSessionBinding } from "@/lib/execution-host/session-binding";
import { assertAddressedWorkspaceSessionAuthority } from "@/lib/execution-host/workspace-input-authority";
import { gateAndOverlayMcpServers } from "@/lib/mcp/materialization-gate";
import {
  issueProductScratchFacadeInTx,
  prepareProductScratchFacade,
  type PreparedProductScratchFacade,
} from "@/lib/product-workspace/scratch-publication-capability";

import {
  assertProductScratchSourceAccess,
  productScratchPrompt,
} from "@/lib/product-workspace/scratch-source";
import { readProductArtifactTarget } from "@/lib/product-workspace/artifact-target";
import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { scratchPromptContentBlocks } from "@/lib/scratch-runs/attachments";
import {
  assertScratchCreateContinuation,
  completeOwnedScratchCreate,
  dispatchOwnedScratchCreatePrompt,
  ScratchCreateHandoffPending,
} from "@/lib/scratch-runs/create-continuation";
import { resolveScratchPackageTokens } from "@/lib/scratch-runs/package-skills";
import { assembleScratchTurnPrompt } from "@/lib/scratch-runs/prompt-assembly";
import {
  issueScratchKnowledgeFacadeInTx,
  prepareScratchKnowledgeFacade,
  type PreparedScratchKnowledgeFacade,
} from "@/lib/scratch-runs/knowledge-credential";
import { scratchStepId } from "@/lib/scratch-runs/launch";
import {
  SCRATCH_PRE_CREATE_LEASE_MS,
  verifyScratchPreCreateIntent,
} from "@/lib/scratch-runs/launch-commit";
import {
  issueScratchQuestionFacadeInTx,
  prepareScratchQuestionFacade,
  type PreparedScratchQuestionFacade,
} from "@/lib/scratch-runs/question-facade";

const log = pino({
  name: "scratch-owned-create-dispatch",
  level: process.env.LOG_LEVEL ?? "info",
});

export type OwnedScratchCreateDispatchResult =
  | { outcome: "dispatched"; sessionId: string; prompted: boolean }
  | { outcome: "skipped"; reason: string }
  | { outcome: "pending"; reason: string }
  | { outcome: "blocked"; reason: string };

type ActivePreCreateLeaseCheck = Readonly<{
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
  leaseToken: string;
}>;

/**
 * Verify that this worker still owns the active `claimed_for_create` lease,
 * assignment, epoch, and deadline. Throws a fenced `staleSessionBinding` error
 * when ownership has moved or expired.
 */
async function assertActiveScratchPreCreateLease(
  txOrDb: Db,
  check: ActivePreCreateLeaseCheck,
): Promise<void> {
  const [current] = await txOrDb
    .select({
      runStatus: runs.status,
      runKind: runs.runKind,
      executionAssignmentId: runs.executionAssignmentId,
      assignmentState: executionAssignments.state,
      assignmentEpoch: executionAssignments.epoch,
      assignmentStoppedAt: executionAssignments.addressedStopRequestedAt,
      preCreateStage: scratchRuns.preCreateStage,
      preCreateLeaseToken: scratchRuns.preCreateLeaseToken,
      leaseValid: sql<boolean>`${scratchRuns.preCreateLeaseExpiresAt} > clock_timestamp()`,
      deadlineValid: sql<boolean>`(${scratchRuns.preCreateDeadlineAt} IS NULL OR ${scratchRuns.preCreateDeadlineAt} > clock_timestamp())`,
    })
    .from(runs)
    .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .innerJoin(
      executionAssignments,
      eq(executionAssignments.id, runs.executionAssignmentId),
    )
    .where(eq(runs.id, check.runId))
    .limit(1);

  const leaseMatches = current?.preCreateLeaseToken === check.leaseToken;

  if (
    !current ||
    current.runKind !== "scratch" ||
    current.runStatus !== "Running" ||
    current.executionAssignmentId !== check.assignmentId ||
    current.assignmentState !== "active" ||
    current.assignmentEpoch !== check.assignmentEpoch ||
    current.assignmentStoppedAt !== null ||
    current.preCreateStage !== "claimed_for_create" ||
    !leaseMatches ||
    !current.leaseValid ||
    !current.deadlineValid
  ) {
    throw staleSessionBinding(check.runId, check.assignmentId);
  }
}

async function assertPostAdmittedScratchOwnership(
  txOrDb: Db,
  check: Readonly<{
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
  }>,
): Promise<void> {
  const [current] = await txOrDb
    .select({
      runStatus: runs.status,
      executionAssignmentId: runs.executionAssignmentId,
      assignmentState: executionAssignments.state,
      assignmentEpoch: executionAssignments.epoch,
      assignmentStoppedAt: executionAssignments.addressedStopRequestedAt,
      preCreateStage: scratchRuns.preCreateStage,
    })
    .from(runs)
    .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .innerJoin(
      executionAssignments,
      eq(executionAssignments.id, runs.executionAssignmentId),
    )
    .where(eq(runs.id, check.runId))
    .limit(1);

  if (
    !current ||
    current.runStatus !== "Running" ||
    current.executionAssignmentId !== check.assignmentId ||
    current.assignmentState !== "active" ||
    current.assignmentEpoch !== check.assignmentEpoch ||
    current.assignmentStoppedAt !== null ||
    current.preCreateStage !== "create_issued"
  ) {
    throw staleSessionBinding(check.runId, check.assignmentId);
  }
}

const SAFE_REASON_RE = /^[a-z0-9_]{1,128}$/u;
const TRANSIENT_PRECONDITION_REASONS = new Set<string>([
  "runtime_storage_pressure",
  "host_pressured",
  "pending_recovery",
  "transfer_interrupted",
  "multi_window_upload_unsupported",
  "data_plane_unsupported",
  "evidence_stale_or_missing",
  "outbound_lease_inactive",
  "decoder_busy",
]);

function sanitizePreCreateError(err: unknown): MaisterError {
  const code = isMaisterError(err) ? err.code : "CRASH";
  const rawReason =
    isMaisterError(err) && typeof err.details?.reason === "string"
      ? err.details.reason
      : null;
  const reason =
    rawReason && SAFE_REASON_RE.test(rawReason) ? rawReason : undefined;

  return new MaisterError(
    code,
    reason ?? "scratch_pre_create_failed",
    reason ? { details: { reason } } : undefined,
  );
}

async function blockPreCreateRun(args: {
  db: Db;
  executionHosts: ExecutionHosts | undefined;
  runId: string;
  assignmentId: string;
  leaseToken: string | null;
  fenceMode: "claimed_for_create" | "create_failed";
  err: unknown;
  terminal?: "crashed" | "failed";
}): Promise<boolean> {
  if (args.assignmentId.length === 0) return false;
  const [assignment] = await args.db
    .select({
      addressedStopRequestedAt: executionAssignments.addressedStopRequestedAt,
    })
    .from(executionAssignments)
    .where(
      and(
        eq(executionAssignments.id, args.assignmentId),
        eq(executionAssignments.runId, args.runId),
      ),
    )
    .limit(1);

  if (!assignment || assignment.addressedStopRequestedAt !== null) {
    return false;
  }
  const { applied } = await markScratchCrashed({
    db: args.db,
    executionHosts: args.executionHosts,
    runId: args.runId,
    expectedAssignmentId: args.assignmentId,
    err: sanitizePreCreateError(args.err),
    terminal: args.terminal ?? "failed",
    preCreateFence: {
      mode: args.fenceMode,
      leaseToken: args.leaseToken,
    },
  });

  return applied;
}

/** Only the publishing foreground owner, or recovery after its expiry, can
 * hand the complete local upload turn to the common create driver. */
export async function claimLocalScratchCreate(
  db: Db,
  runId: string,
  foregroundToken?: string,
): Promise<string | null> {
  return db.transaction(async (tx) => {
    await lockScratchRunRows(tx, runId);
    const token = randomUUID();
    const [claimed] = await tx
      .update(scratchRuns)
      .set({
        preCreateStage: "claimed_for_create",
        preCreateLeaseToken: token,
        preCreateLeaseExpiresAt: sql`clock_timestamp() + ${SCRATCH_PRE_CREATE_LEASE_MS} * interval '1 millisecond'`,
        preCreateAttempts: sql`${scratchRuns.preCreateAttempts} + 1`,
        preCreateNextAttemptAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(scratchRuns.runId, runId),
          eq(scratchRuns.preCreateStage, "ready_for_create"),
          foregroundToken
            ? and(
                eq(scratchRuns.preCreateLeaseToken, foregroundToken),
                sql`${scratchRuns.preCreateLeaseExpiresAt} > clock_timestamp()`,
              )
            : sql`(${scratchRuns.preCreateLeaseExpiresAt} IS NULL OR ${scratchRuns.preCreateLeaseExpiresAt} <= clock_timestamp())`,
          sql`${scratchRuns.preCreateDeadlineAt} > clock_timestamp()`,
          sql`EXISTS (
        SELECT 1 FROM ${runs} r JOIN ${executionAssignments} a ON a.id=r.execution_assignment_id
        JOIN ${workspaces} w ON w.run_id=r.id AND w.removed_at IS NULL
        WHERE r.id=${runId} AND r.status='Running' AND r.run_kind='scratch'
          AND w.ownership_kind='legacy_path' AND a.state='active' AND a.addressed_stop_requested_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM ${executionCommands} c WHERE c.run_id=r.id AND c.kind='session.create')
      )`,
        ),
      )
      .returning({ token: scratchRuns.preCreateLeaseToken });

    return claimed?.token ?? null;
  });
}

type CreateOptions = Readonly<{
  db?: Db;
  leaseToken: string;
  executionHosts?: ExecutionHosts;
  /** Deterministic test barrier invoked inside payload preparation before admission. */
  onBeforePreparePayload?: () => Promise<void>;
}>;

type PreparedScratchPrompt = Readonly<{
  outcome: "prepared";
  execution: ScratchExecution;
  executionHosts: ExecutionHosts;
  createOwner: ScratchCreateOwner;
  sessionId: string;
  continuation: ScratchCreateContinuation;
}>;

/** One fenced session-create owner for C1, local uploads and their recovery. */
export async function prepareOwnedScratchCreate(
  runId: string,
  opts: CreateOptions,
): Promise<OwnedScratchCreateDispatchResult | PreparedScratchPrompt> {
  const db = opts.db ?? (getDb() as unknown as Db);
  const hosts = opts.executionHosts ?? createExecutionHosts({ db });

  const [row] = await db
    .select({
      run: runs,
      scratch: scratchRuns,
      project: projects,
      session: runSessions,
      assignment: executionAssignments,
      adapterLaunch: scratchCapabilityProfiles.adapterLaunch,
      worktreePath: workspaces.worktreePath,
      parentRepoPath: workspaces.parentRepoPath,
      leaseValid: sql<boolean>`${scratchRuns.preCreateLeaseExpiresAt} > clock_timestamp()`,
      deadlineValid: sql<boolean>`(${scratchRuns.preCreateDeadlineAt} IS NULL OR ${scratchRuns.preCreateDeadlineAt} > clock_timestamp())`,
    })
    .from(runs)
    .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .leftJoin(
      scratchCapabilityProfiles,
      eq(scratchCapabilityProfiles.runId, runs.id),
    )
    .leftJoin(
      workspaces,
      and(eq(workspaces.runId, runs.id), isNull(workspaces.removedAt)),
    )
    .innerJoin(
      runSessions,
      and(
        eq(runSessions.runId, runs.id),
        eq(runSessions.sessionName, "default"),
      ),
    )
    .innerJoin(
      executionAssignments,
      eq(executionAssignments.id, runs.executionAssignmentId),
    )
    .where(eq(runs.id, runId))
    .limit(1);

  if (!row) {
    return { outcome: "skipped", reason: "run_not_found" };
  }
  if (row.run.runKind !== "scratch" || row.run.status !== "Running") {
    return { outcome: "skipped", reason: "run_not_running" };
  }
  if (row.scratch.preCreateStage !== "claimed_for_create") {
    return {
      outcome: "skipped",
      reason: `stage_${row.scratch.preCreateStage ?? "null"}`,
    };
  }
  if (
    opts.leaseToken.length === 0 ||
    row.scratch.preCreateLeaseToken !== opts.leaseToken
  ) {
    return { outcome: "skipped", reason: "lease_mismatch" };
  }
  if (
    row.assignment.state !== "active" ||
    row.assignment.addressedStopRequestedAt !== null
  ) {
    return { outcome: "skipped", reason: "assignment_stopped_or_inactive" };
  }
  if (!row.leaseValid || !row.deadlineValid) {
    return { outcome: "skipped", reason: "lease_expired" };
  }

  const activeLeaseToken = opts.leaseToken;
  const leaseCheck: ActivePreCreateLeaseCheck = {
    runId,
    assignmentId: row.assignment.id,
    assignmentEpoch: row.assignment.epoch,
    leaseToken: activeLeaseToken,
  };

  let accepted: Awaited<ReturnType<typeof verifyScratchPreCreateIntent>>;

  try {
    accepted = await verifyScratchPreCreateIntent(db, {
      run: row.run,
      scratch: row.scratch,
      session: row.session,
      assignment: row.assignment,
    });
  } catch (err) {
    if (isFencedError(err)) {
      return { outcome: "skipped", reason: "fenced" };
    }
    if (
      isMaisterError(err) &&
      err.code === "CONFLICT" &&
      err.details?.reason === "unsafe_to_retry"
    ) {
      const blocked = await blockPreCreateRun({
        db,
        executionHosts: hosts,
        runId,
        assignmentId: row.assignment.id,
        leaseToken: activeLeaseToken,
        fenceMode: "claimed_for_create",
        err: new MaisterError("CONFLICT", "pre_create_intent_invalid", {
          details: { reason: "unsafe_to_retry" },
        }),
        terminal: "failed",
      });

      if (!blocked) {
        return { outcome: "skipped", reason: "lease_mismatch" };
      }

      return { outcome: "blocked", reason: "pre_create_intent_invalid" };
    }
    throw err;
  }

  const { intent, attachments: storedAttachments } = accepted;

  try {
    if (intent.local) {
      await assertTaskLaunchUserAuthority(
        db,
        intent.projectId,
        intent.createdByUserId,
        ["launchRun"],
      );
      if (row.scratch.productSource || row.scratch.branchSourceRunId)
        await assertProductScratchSourceAccess(db, runId);
    } else {
      await assertAddressedWorkspaceSessionAuthority(db, runId);
    }
  } catch (err) {
    if (isFencedError(err)) {
      return { outcome: "skipped", reason: "fenced" };
    }
    if (
      isMaisterError(err) &&
      (err.code === "UNAUTHORIZED" ||
        err.code === "ACCOUNT_INACTIVE" ||
        err.code === "PASSWORD_CHANGE_REQUIRED" ||
        err.code === "PRECONDITION")
    ) {
      const blocked = await blockPreCreateRun({
        db,
        executionHosts: hosts,
        runId,
        assignmentId: row.assignment.id,
        leaseToken: activeLeaseToken,
        fenceMode: "claimed_for_create",
        err,
        terminal: "failed",
      });

      if (!blocked) {
        return { outcome: "skipped", reason: "lease_mismatch" };
      }

      return { outcome: "blocked", reason: "session_authority_refused" };
    }
    throw err;
  }

  const runnerSnapshot = row.session.runnerSnapshot;

  if (!runnerSnapshot) {
    const blocked = await blockPreCreateRun({
      db,
      executionHosts: hosts,
      runId,
      assignmentId: row.assignment.id,
      leaseToken: activeLeaseToken,
      fenceMode: "claimed_for_create",
      err: new MaisterError("PRECONDITION", "runner_snapshot_missing", {
        details: { reason: "unsafe_to_retry" },
      }),
      terminal: "failed",
    });

    if (!blocked) {
      return { outcome: "skipped", reason: "lease_mismatch" };
    }

    return { outcome: "blocked", reason: "runner_snapshot_missing" };
  }

  let client: ScratchExecution["client"];
  let admin: ScratchExecution["admin"];
  let gated: Awaited<ReturnType<typeof gateAndOverlayMcpServers>>;
  let capabilityBundle: Awaited<
    ReturnType<typeof publishCapabilityBundleContent>
  >;
  let ambientBundle: AmbientMemoryBundle | null = null;
  let ambientBlock = "";
  let policyPrompt: string;
  let assertCreateCapability: (tx: Db) => Promise<void>;
  const validateWorkspaceFiles: string[] = [];
  let productSource: Awaited<
    ReturnType<typeof readProductArtifactTarget>
  > | null = null;

  try {
    const execution = await hosts.executionFor(runId, {
      assignmentId: row.assignment.id,
    });

    client = execution.client;
    admin = execution.admin;

    const uploadedFiles = storedAttachments.filter(
      (att) => att.kind === "uploaded_file",
    );
    const maxUploadBytes =
      uploadedFiles.length > 0
        ? Math.max(...uploadedFiles.map((att) => att.byteSize ?? 0))
        : 0;
    const requiresWorkspaceFileRef = storedAttachments.some(
      (att) =>
        att.kind === "file_path" &&
        (!intent.local || !path.isAbsolute(att.value)),
    );
    const capabilityRequest = {
      kind: "data_plane_media" as const,
      ...(client.host.kind === "outbound" &&
      maxUploadBytes > MAX_OBJECT_RESPONSE_BYTES
        ? { requireMultiWindowUpload: true }
        : {}),
      ...(requiresWorkspaceFileRef ? { requireWorkspaceFileRef: true } : {}),
    };

    assertCreateCapability = async (tx: Db): Promise<void> => {
      const decision = await evaluateAssignmentCapability(
        tx,
        row.assignment.id,
        capabilityRequest,
      );

      if (decision.allowed) return;
      if (decision.reason === "assignment_inactive") {
        throw staleSessionBinding(runId, row.assignment.id);
      }
      if (decision.reason === "workspace_file_ref_unsupported") {
        throwScratchFileCapabilityRefusal(decision.reason);
      }
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Selected execution host cannot currently satisfy Scratch media capability requirements",
        { details: { reason: decision.reason } },
      );
    };

    const supportedEntries = intent.addressedCapability.supportedMcps.map(
      (entry) => ({
        kind: "mcp" as const,
        capabilityRefId: entry.capabilityRefId,
        source: entry.source,
      }),
    );
    const adapter: AdapterId | null = (
      ADAPTER_IDS as readonly string[]
    ).includes(runnerSnapshot.adapter)
      ? (runnerSnapshot.adapter as AdapterId)
      : null;

    gated = await db.transaction(async (tx) => {
      await lockScratchRunRows(tx, runId);
      await assertActiveScratchPreCreateLease(tx, leaseCheck);
      await assertCreateCapability(tx);

      return gateAndOverlayMcpServers({
        db: tx as never,
        projectId: row.project.id,
        runId,
        supported: supportedEntries,
        mcpServers: intent.addressedCapability.mcpServers,
        execTrust: "trusted",
        adapter,
      });
    });

    if (gated.withheld.length > 0) {
      log.warn(
        {
          runId,
          withheld: gated.withheld.map((w) => `${w.refId}:${w.reason}`),
        },
        "scratch MCP servers withheld (trust/transport) on host-owned create",
      );
    }

    // Revalidate active lease before publishing capability runtime objects or reading ambient context.
    await assertActiveScratchPreCreateLease(db, leaseCheck);
    policyPrompt = assembleScratchTurnPrompt({
      rawPrompt: await resolveScratchPackageTokens(db, runId, intent.prompt),
      capabilityAgent: runnerSnapshot.adapter,
      runId,
      skillsPrompt: intent.local?.skillsPrompt ?? "",
    });

    if (intent.local?.branchContext && row.worktreePath && row.parentRepoPath) {
      await publishScratchBranchHistory({
        db,
        client,
        runId,
        branchContext: intent.local.branchContext,
        worktreePath: row.worktreePath,
        projectRepoPath: row.parentRepoPath,
        assertOwner: async (tx) =>
          assertActiveScratchPreCreateLease(tx, leaseCheck),
      });
    }

    capabilityBundle = await publishCapabilityBundleContent(
      {
        client,
        runId,
        sourceId: "scratch-session",
        profileLogicalName: "scratch-capability-profile.json",
        instructionsLogicalName: "scratch-capability-instructions.md",
      },
      intent.addressedCapability.capabilityContent,
    );

    // Assemble authorized ambient memory bundle without persisting yet; snapshot
    // persistence runs atomically inside the fenced admission transaction.
    if (intent.hasInitialPrompt && intent.messageId) {
      await assertActiveScratchPreCreateLease(db, leaseCheck);
      ambientBundle = await assembleScratchAmbientContext({
        db: db as never,
        runId,
        projectId: row.project.id,
        projectSlug: row.project.slug,
        brainContext: row.run.brainContext,
        userId: row.scratch.createdByUserId,
        queryText: intent.rawPrompt,
        scratchMessageId: intent.messageId,
        scratchTurnSeq: intent.local?.turnSeq ?? 1,
        persistSnapshot: false,
      });
      ambientBlock = ambientBundle?.promptBlock ?? "";
    }

    // ADR-245 T24: validate path-only idle metadata (`hasInitialPrompt === false`)
    // on the owner without prompting ACP.
    if (!intent.hasInitialPrompt) {
      for (const att of storedAttachments) {
        if (att.kind !== "file_path") continue;
        const relativePath = normalizeWorkspaceRelativeFilePath(att.value);

        if (!relativePath) {
          const invalidErr = new MaisterError(
            "PRECONDITION",
            "Attachment file path is invalid or outside the workspace",
            { details: { reason: "invalid_file_reference" } },
          );
          const blocked = await blockPreCreateRun({
            db,
            executionHosts: hosts,
            runId,
            assignmentId: row.assignment.id,
            leaseToken: activeLeaseToken,
            fenceMode: "claimed_for_create",
            err: invalidErr,
            terminal: "failed",
          });

          if (!blocked) {
            return { outcome: "skipped", reason: "lease_mismatch" };
          }

          return { outcome: "blocked", reason: "invalid_file_reference" };
        }
        validateWorkspaceFiles.push(relativePath);
      }
    }

    productSource =
      intent.local && row.scratch.productSource
        ? await readProductArtifactTarget({
            ...row.scratch.productSource,
            actorId: intent.createdByUserId,
            projectId: intent.projectId,
          })
        : null;
  } catch (err) {
    if (isFencedError(err)) {
      return { outcome: "skipped", reason: "fenced" };
    }
    const errReason =
      isMaisterError(err) && typeof err.details?.reason === "string"
        ? err.details.reason
        : null;

    if (
      isMaisterError(err) &&
      (err.code === "EXECUTOR_UNAVAILABLE" ||
        (err.code === "PRECONDITION" &&
          errReason !== null &&
          TRANSIENT_PRECONDITION_REASONS.has(errReason)))
    ) {
      return { outcome: "pending", reason: "pre_create_retryable" };
    }
    if (
      isMaisterError(err) &&
      (err.code === "UNAUTHORIZED" ||
        err.code === "ACCOUNT_INACTIVE" ||
        err.code === "PASSWORD_CHANGE_REQUIRED" ||
        err.code === "CONFIG" ||
        err.code === "PRECONDITION" ||
        (err.code === "CONFLICT" && errReason === "unsafe_to_retry"))
    ) {
      const blocked = await blockPreCreateRun({
        db,
        executionHosts: hosts,
        runId,
        assignmentId: row.assignment.id,
        leaseToken: activeLeaseToken,
        fenceMode: "claimed_for_create",
        err,
        terminal: "failed",
      });

      if (!blocked) {
        return { outcome: "skipped", reason: "lease_mismatch" };
      }

      return {
        outcome: "blocked",
        reason:
          errReason && SAFE_REASON_RE.test(errReason)
            ? errReason
            : "pre_create_refused",
      };
    }
    throw err;
  }

  const branch = intent.local?.branchContext;
  const branchNotes = branch
    ? storedAttachments
        .filter(({ kind }) => kind === "text_note" || kind === "issue_url")
        .map(({ kind, label, value }) =>
          JSON.stringify({ kind, label: label ?? undefined, value }),
        )
    : [];
  const initialStepId = scratchStepId();
  const buildLaunchPayload = (includeAmbient: boolean) => {
    const launchPrompt = [
      policyPrompt,
      ...branchNotes,
      branch?.prompt,
      includeAmbient ? ambientBlock : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    const launchBlocks = intent.hasInitialPrompt
      ? scratchPromptContentBlocks(launchPrompt, storedAttachments, {
          useWorkspaceFileRef: !intent.local,
        })
      : undefined;

    return {
      stepId: initialStepId,
      ...productScratchPrompt(launchPrompt, launchBlocks, productSource),
    };
  };

  const createOwner: ScratchCreateOwner = {
    variant: "scratch",
    scratchRunId: runId,
    turnId: client.assignment.id,
    promptOrdinal: 0,
  };
  const createContinuation: {
    version: 1;
    kind: "initial";
    sourceMessageId: string | null;
    payload: ReturnType<typeof buildLaunchPayload> | null;
  } = {
    version: 1,
    kind: "initial",
    sourceMessageId: intent.messageId,
    payload: intent.hasInitialPrompt ? buildLaunchPayload(false) : null,
  };

  let preparedFacades: {
    product: PreparedProductScratchFacade | null;
    question: PreparedScratchQuestionFacade | null;
    knowledge: PreparedScratchKnowledgeFacade | null;
  } = {
    product: null,
    question: null,
    knowledge: null,
  };

  let session;
  let admitted = false;

  try {
    session = await client.createOwnedSession(
      createOwner,
      async () => {
        if (opts.onBeforePreparePayload) {
          await opts.onBeforePreparePayload();
        }
        await assertActiveScratchPreCreateLease(db, leaseCheck);

        // Prepare MCP facade credentials in memory ONLY (zero DB token
        // revocations or inserts outside the fenced admission transaction).
        preparedFacades = {
          product: row.scratch.launchKey
            ? await prepareProductScratchFacade(db, client)
            : null,
          question: await prepareScratchQuestionFacade(db, client),
          knowledge: await prepareScratchKnowledgeFacade(db, client),
        };

        return {
          stepId: scratchStepId(),
          ...(validateWorkspaceFiles.length ? { validateWorkspaceFiles } : {}),
          executor: runnerExecutorInput(runnerSnapshot),
          runner: runnerSupervisorInput({ snapshot: runnerSnapshot }),
          capabilityProfileObjectId: capabilityBundle.profileObjectId,
          capabilityInstructionsObjectId: capabilityBundle.instructionsObjectId,
          adapterLaunch: mergeRunnerAdapterLaunch(
            runnerSnapshot,
            intent.local ? (row.adapterLaunch ?? {}) : {},
          ),
          ...(intent.addressedCapability.claudePermissions
            ? {
                claudePermissions: intent.addressedCapability.claudePermissions,
              }
            : {}),
          mcpServers: [...gated.mcpServers],
        };
      },
      {
        prepareContinuation: async () => createContinuation,
        // Runs in initial lookup tx, admission tx (before and after issueCommand),
        // and later receipt/requeue transactions.
        assertCommit: async (tx) => {
          await assertScratchCreateContinuation(
            tx,
            client,
            createOwner,
            createContinuation,
            {
              expectedRawPrompt: intent.hasInitialPrompt
                ? intent.rawPrompt
                : undefined,
            },
          );
          if (!admitted) {
            await assertActiveScratchPreCreateLease(tx, leaseCheck);
            await assertCreateCapability(tx);
            const [locked] = await tx
              .select({
                run: runs,
                scratch: scratchRuns,
                session: runSessions,
                assignment: executionAssignments,
              })
              .from(runs)
              .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
              .innerJoin(
                runSessions,
                and(
                  eq(runSessions.runId, runs.id),
                  eq(runSessions.sessionName, "default"),
                ),
              )
              .innerJoin(
                executionAssignments,
                eq(executionAssignments.id, runs.executionAssignmentId),
              )
              .where(eq(runs.id, runId))
              .limit(1);

            if (!locked) {
              throw staleSessionBinding(runId, client.assignment.id);
            }
            const verified = await verifyScratchPreCreateIntent(tx, locked);

            if (
              verified.intent.intentDigest !== intent.intentDigest ||
              !isDeepStrictEqual(verified.attachments, storedAttachments)
            )
              throw new MaisterError(
                "CONFLICT",
                "The Scratch launch intent changed during admission",
                {
                  details: { reason: "unsafe_to_retry" },
                },
              );
            if (intent.local) {
              await assertTaskLaunchUserAuthority(
                tx,
                intent.projectId,
                intent.createdByUserId,
                ["launchRun"],
              );
              if (row.scratch.productSource || row.scratch.branchSourceRunId)
                await authorizeRunsKnowledgeDisclosure(
                  tx,
                  { kind: "user", userId: intent.createdByUserId },
                  [runId],
                );
            }
          } else {
            await assertPostAdmittedScratchOwnership(tx, leaseCheck);
          }
        },
        // Runs strictly inside the admission transaction AFTER `assertOwner`
        // and `latestOwnedCreate` confirmed no successor already admitted create.
        bindCredentials: async (tx) => {
          await assertActiveScratchPreCreateLease(tx, leaseCheck);

          let ambientPersisted = false;

          if (
            ambientBundle &&
            ambientBundle.facts.length > 0 &&
            intent.messageId
          ) {
            const snapshotId = await persistScratchAmbientSnapshotInTx(tx, {
              runId,
              projectId: row.project.id,
              userId: row.scratch.createdByUserId,
              scratchMessageId: intent.messageId,
              scratchTurnSeq: intent.local?.turnSeq ?? 1,
              bundle: ambientBundle,
            });

            ambientPersisted = snapshotId !== null;
          }
          if (intent.hasInitialPrompt) {
            createContinuation.payload = buildLaunchPayload(ambientPersisted);
          }

          const fence = { leaseToken: activeLeaseToken };
          const issuedServers: AgentMcpServer[] = [];

          if (preparedFacades.product) {
            const server = await issueProductScratchFacadeInTx(
              tx,
              client,
              preparedFacades.product,
              fence,
            );

            if (server) issuedServers.push(server);
          }
          if (preparedFacades.question) {
            const server = await issueScratchQuestionFacadeInTx(
              tx,
              client,
              preparedFacades.question,
              runnerSnapshot,
              fence,
            );

            if (server) issuedServers.push(server);
          }
          if (preparedFacades.knowledge) {
            const server = await issueScratchKnowledgeFacadeInTx(
              tx,
              client,
              preparedFacades.knowledge,
              fence,
            );

            if (server) issuedServers.push(server);
          }

          return issuedServers;
        },
        // Atomic handoff inside the admission transaction immediately after
        // `issueCommand` persists `session.create` and before COMMIT.
        afterIssueCommand: async (tx) => {
          const updated = await tx
            .update(scratchRuns)
            .set({
              preCreateStage: "create_issued",
              preCreateLeaseToken: null,
              preCreateLeaseExpiresAt: null,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(scratchRuns.runId, runId),
                eq(scratchRuns.preCreateStage, "claimed_for_create"),
                eq(scratchRuns.preCreateLeaseToken, activeLeaseToken),
                sql`${scratchRuns.preCreateLeaseExpiresAt} > clock_timestamp()`,
                sql`(${scratchRuns.preCreateDeadlineAt} IS NULL OR ${scratchRuns.preCreateDeadlineAt} > clock_timestamp())`,
              ),
            )
            .returning({ runId: scratchRuns.runId });

          if (updated.length !== 1) {
            throw staleSessionBinding(runId, client.assignment.id);
          }
        },
        // Runs strictly AFTER the admission transaction has durably committed.
        onAdmitted: async () => {
          admitted = true;
        },
      },
    );
  } catch (err) {
    if (
      err instanceof SessionCreatePending ||
      err instanceof ScratchCreateHandoffPending
    ) {
      return { outcome: "pending", reason: "create_handoff_pending" };
    }
    if (isFencedError(err)) {
      return { outcome: "skipped", reason: "fenced" };
    }
    // A retryable pre-admission outage before `issueCommand` committed leaves
    // `claimed_for_create` intact so lease-expiry recovery can retry cleanly.
    if (
      !admitted &&
      isMaisterError(err) &&
      err.code === "EXECUTOR_UNAVAILABLE"
    ) {
      return { outcome: "pending", reason: "pre_create_retryable" };
    }
    const errReason =
      isMaisterError(err) && typeof err.details?.reason === "string"
        ? err.details.reason
        : null;
    const isDefinitivePreAdmissionRefusal =
      !admitted &&
      isMaisterError(err) &&
      (err.code === "UNAUTHORIZED" ||
        err.code === "ACCOUNT_INACTIVE" ||
        err.code === "PASSWORD_CHANGE_REQUIRED" ||
        err.code === "CONFIG" ||
        (err.code === "PRECONDITION" &&
          (errReason === null ||
            !TRANSIENT_PRECONDITION_REASONS.has(errReason))) ||
        (err.code === "CONFLICT" && errReason === "unsafe_to_retry"));

    const blocked = await blockPreCreateRun({
      db,
      executionHosts: hosts,
      runId,
      assignmentId: row.assignment.id,
      leaseToken: activeLeaseToken,
      fenceMode: admitted ? "create_failed" : "claimed_for_create",
      err,
      terminal: isDefinitivePreAdmissionRefusal ? "failed" : "crashed",
    });

    if (!blocked && !admitted) {
      return { outcome: "skipped", reason: "lease_mismatch" };
    }
    if (isDefinitivePreAdmissionRefusal) {
      return {
        outcome: "blocked",
        reason:
          errReason === "unsafe_to_retry"
            ? "pre_create_intent_invalid"
            : (errReason ?? "pre_create_refused"),
      };
    }
    throw err;
  }

  let completedCreate: Awaited<ReturnType<typeof completeOwnedScratchCreate>>;

  try {
    completedCreate = await completeOwnedScratchCreate(
      db,
      { client, admin },
      createOwner,
      session,
    );
  } catch (err) {
    if (err instanceof ScratchCreateHandoffPending) {
      return { outcome: "pending", reason: "create_handoff_pending" };
    }
    if (isFencedError(err)) {
      return { outcome: "skipped", reason: "fenced" };
    }
    throw err;
  }

  if (!intent.hasInitialPrompt || !completedCreate?.payload) {
    wakeQueuedScratchDispatch(db, runId, hosts);

    return {
      outcome: "dispatched",
      sessionId: session.sessionId,
      prompted: false,
    };
  }

  return {
    outcome: "prepared",
    execution: { client, admin },
    executionHosts: hosts,
    createOwner,
    sessionId: session.sessionId,
    continuation: completedCreate,
  };
}

async function drivePreparedPrompt(
  db: Db,
  ready: PreparedScratchPrompt,
): Promise<void> {
  const { execution, createOwner, sessionId, continuation } = ready;

  try {
    await dispatchOwnedScratchCreatePrompt(
      db,
      execution,
      createOwner,
      sessionId,
      continuation,
    );
  } catch (err) {
    await failScratchMessageTurn({
      db,
      runId: createOwner.scratchRunId,
      messageId:
        continuation.kind === "initial" ? continuation.sourceMessageId : null,
      hostSessionId: sessionId,
      isLocalPackageAssistant: false,
      executionHosts: ready.executionHosts,
      err,
    });
    throw err;
  }
}

export async function dispatchOwnedScratchCreate(
  runId: string,
  opts: CreateOptions,
): Promise<OwnedScratchCreateDispatchResult> {
  const ready = await prepareOwnedScratchCreate(runId, opts);

  if (ready.outcome !== "prepared") return ready;
  await drivePreparedPrompt(opts.db ?? getDb(), ready);

  return { outcome: "dispatched", sessionId: ready.sessionId, prompted: true };
}

/** The durable first-turn handoff is committed. A permission wait belongs
 * to the prompt driver, never to a recovery sweep or worker shutdown. */
export async function recoverOwnedScratchCreate(
  runId: string,
  opts: CreateOptions & { db: Db; leaseToken: string },
): Promise<void> {
  const ready = await prepareOwnedScratchCreate(runId, opts);

  if (ready.outcome !== "prepared") return;
  void drivePreparedPrompt(opts.db, ready).catch((error: unknown) => {
    log.warn(
      { runId, code: isMaisterError(error) ? error.code : "CRASH" },
      "recovered scratch prompt dispatch failed",
    );
  });
}

/**
 * Reclaim expired `claimed_for_create` leases when a worker crashed after C1
 * claimed the Scratch Run (`Pending` -> `Running`) and before `session.create`
 * committed (`create_issued`).
 *
 * B3: Inspects durable `session.create` command and bound session evidence
 * BEFORE applying any pre-create deadline or reclaiming ownership. If a create
 * command or bound session already exists, hands off atomically to
 * `create_issued` so owned-session-create / receipt / continuation recovery
 * remains the sole owner.
 */
export async function recoverExpiredScratchPreCreateClaims(
  db: Db,
  opts: {
    executionHosts?: ExecutionHosts;
    runId?: string;
    limit?: number;
    now?: Date;
    signal?: AbortSignal;
  } = {},
): Promise<number> {
  const now = opts.now ?? new Date();
  const nowExpr = opts.now ? sql`${opts.now}` : sql`clock_timestamp()`;
  const nextLeaseExpiry = opts.now
    ? new Date(opts.now.getTime() + SCRATCH_PRE_CREATE_LEASE_MS)
    : sql`clock_timestamp() + ${SCRATCH_PRE_CREATE_LEASE_MS} * interval '1 millisecond'`;
  const candidates = await db
    .select({
      runId: scratchRuns.runId,
      leaseToken: scratchRuns.preCreateLeaseToken,
      deadlineAt: scratchRuns.preCreateDeadlineAt,
      attempts: scratchRuns.preCreateAttempts,
      assignmentId: runs.executionAssignmentId,
    })
    .from(scratchRuns)
    .innerJoin(runs, eq(runs.id, scratchRuns.runId))
    .innerJoin(
      executionAssignments,
      and(
        eq(executionAssignments.id, runs.executionAssignmentId),
        eq(executionAssignments.runId, runs.id),
      ),
    )
    .where(
      and(
        opts.runId ? eq(scratchRuns.runId, opts.runId) : undefined,
        eq(runs.runKind, "scratch"),
        eq(runs.status, "Running"),
        isNotNull(runs.executionAssignmentId),
        sql`char_length(${runs.executionAssignmentId}) > 0`,
        eq(executionAssignments.state, "active"),
        isNull(executionAssignments.addressedStopRequestedAt),
        eq(scratchRuns.preCreateStage, "claimed_for_create"),
        sql`${scratchRuns.preCreateLeaseExpiresAt} IS NOT NULL AND ${scratchRuns.preCreateLeaseExpiresAt} <= ${nowExpr}`,
      ),
    )
    .orderBy(asc(scratchRuns.preCreateLeaseExpiresAt), asc(scratchRuns.runId))
    .limit(opts.limit ?? 8);

  let recovered = 0;

  for (const item of candidates) {
    if (opts.signal?.aborted) break;
    const decision = await db.transaction(async (tx) => {
      // Canonical `runs -> scratch_runs -> execution_assignments` lock order.
      const [liveRun] = await tx
        .select({
          id: runs.id,
          executionAssignmentId: runs.executionAssignmentId,
        })
        .from(runs)
        .where(and(eq(runs.id, item.runId), eq(runs.status, "Running")))
        .for("update");

      if (!liveRun || !liveRun.executionAssignmentId)
        return { kind: "skip" as const };
      const assignmentId = liveRun.executionAssignmentId;

      const [lockedScratch] = await tx
        .select({
          preCreateStage: scratchRuns.preCreateStage,
          preCreateLeaseToken: scratchRuns.preCreateLeaseToken,
          preCreateLeaseExpiresAt: scratchRuns.preCreateLeaseExpiresAt,
          preCreateDeadlineAt: scratchRuns.preCreateDeadlineAt,
          preCreateAttempts: scratchRuns.preCreateAttempts,
          leaseExpired: sql<boolean>`${scratchRuns.preCreateLeaseExpiresAt} IS NOT NULL AND ${scratchRuns.preCreateLeaseExpiresAt} <= ${nowExpr}`,
          deadlineExpired: sql<boolean>`${scratchRuns.preCreateDeadlineAt} IS NOT NULL AND ${scratchRuns.preCreateDeadlineAt} <= ${nowExpr}`,
        })
        .from(scratchRuns)
        .where(eq(scratchRuns.runId, item.runId))
        .for("update");

      if (
        !lockedScratch ||
        lockedScratch.preCreateStage !== "claimed_for_create" ||
        lockedScratch.preCreateLeaseToken !== item.leaseToken ||
        !lockedScratch.leaseExpired
      ) {
        return { kind: "skip" as const };
      }

      const [lockedAssignment] = await tx
        .select({
          state: executionAssignments.state,
          addressedStopRequestedAt:
            executionAssignments.addressedStopRequestedAt,
        })
        .from(executionAssignments)
        .where(
          and(
            eq(executionAssignments.id, assignmentId),
            eq(executionAssignments.runId, item.runId),
          ),
        )
        .for("share");

      if (
        !lockedAssignment ||
        lockedAssignment.state !== "active" ||
        lockedAssignment.addressedStopRequestedAt !== null
      ) {
        return { kind: "skip" as const };
      }

      // B3: Inspect existing `session.create` command or bound host session
      // BEFORE enforcing any pre-create deadline or reclaiming lease.
      const [existingCreate] = await tx
        .select({ id: executionCommands.id, state: executionCommands.state })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, item.runId),
            eq(executionCommands.executionAssignmentId, assignmentId),
            eq(executionCommands.kind, "session.create"),
          ),
        )
        .limit(1);

      const [boundSession] = await tx
        .select({ hostSessionId: runSessions.hostSessionId })
        .from(runSessions)
        .where(
          and(
            eq(runSessions.runId, item.runId),
            eq(runSessions.sessionName, "default"),
          ),
        )
        .limit(1);

      if (existingCreate || boundSession?.hostSessionId) {
        const reconciled = await tx
          .update(scratchRuns)
          .set({
            preCreateStage: "create_issued",
            preCreateLeaseToken: null,
            preCreateLeaseExpiresAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(scratchRuns.runId, item.runId),
              eq(scratchRuns.preCreateStage, "claimed_for_create"),
            ),
          )
          .returning({ runId: scratchRuns.runId });

        if (reconciled.length !== 1) return { kind: "skip" as const };

        log.info(
          {
            runId: item.runId,
            commandId: existingCreate?.id ?? null,
            commandState: existingCreate?.state ?? null,
            sessionBound: Boolean(boundSession?.hostSessionId),
          },
          "scratch pre-create reconciled to create_issued from existing create evidence",
        );

        return { kind: "handed_off" as const };
      }

      if (lockedScratch.deadlineExpired) {
        return {
          kind: "deadline_expired" as const,
          assignmentId,
          leaseToken: lockedScratch.preCreateLeaseToken ?? null,
        };
      }

      const freshToken = randomUUID();
      const updated = await tx
        .update(scratchRuns)
        .set({
          preCreateLeaseToken: freshToken,
          preCreateLeaseExpiresAt: nextLeaseExpiry,
          preCreateAttempts: sql`${scratchRuns.preCreateAttempts} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(scratchRuns.runId, item.runId),
            eq(scratchRuns.preCreateStage, "claimed_for_create"),
            lockedScratch.preCreateLeaseToken !== null
              ? eq(
                  scratchRuns.preCreateLeaseToken,
                  lockedScratch.preCreateLeaseToken,
                )
              : isNull(scratchRuns.preCreateLeaseToken),
            sql`${scratchRuns.preCreateLeaseExpiresAt} IS NOT NULL AND ${scratchRuns.preCreateLeaseExpiresAt} <= ${nowExpr}`,
          ),
        )
        .returning({ runId: scratchRuns.runId });

      if (updated.length !== 1) {
        return { kind: "skip" as const };
      }

      await tx
        .update(runs)
        .set({ resumeStartedAt: now })
        .where(eq(runs.id, item.runId));

      return { kind: "claimed" as const, freshToken };
    });

    if (decision.kind === "skip") continue;

    if (decision.kind === "handed_off") {
      recovered += 1;
      runEventWakeBus.wakeProjection();
      continue;
    }

    if (decision.kind === "deadline_expired") {
      const blocked = await blockPreCreateRun({
        db,
        executionHosts: opts.executionHosts,
        runId: item.runId,
        assignmentId: decision.assignmentId,
        leaseToken: decision.leaseToken,
        fenceMode: "claimed_for_create",
        err: new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "Scratch pre-create deadline exceeded",
          { details: { reason: "pre_create_deadline_exceeded" } },
        ),
        terminal: "failed",
      });

      if (blocked) {
        recovered += 1;
      }
      continue;
    }

    recovered += 1;
    try {
      await recoverOwnedScratchCreate(item.runId, {
        db,
        leaseToken: decision.freshToken,
        executionHosts: opts.executionHosts,
      });
    } catch (err) {
      log.warn(
        {
          runId: item.runId,
          code: isMaisterError(err) ? err.code : undefined,
        },
        "expired scratch pre-create recovery attempt failed",
      );
    }
  }

  return recovered;
}
