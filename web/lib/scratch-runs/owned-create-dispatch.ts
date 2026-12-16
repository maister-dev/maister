import "server-only";

import type { AmbientMemoryBundle } from "@/lib/brain/ambient-context";
import type { AgentMcpServer } from "@/lib/capabilities/agent-map";
import type { Db } from "@/lib/execution-host/db";
import type { ScratchCreateOwner } from "@/lib/execution-host/create-owner-contract";
import type { StoredScratchAttachment } from "@/lib/scratch-runs/types";

import { randomUUID } from "node:crypto";

import { and, asc, eq, isNull, lte, sql } from "drizzle-orm";
import pino from "pino";

import { normalizeWorkspaceRelativeFilePath } from "../../../runtime/repository-path";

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
  scratchAttachments,
  scratchRuns,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { createExecutionHosts, isFencedError } from "@/lib/execution-host";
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
import { idleWorkspaceChecks, requireScratchFileSupport } from "./workspace-files";

import { scratchPromptContentBlocks } from "@/lib/scratch-runs/attachments";
import {
  assertScratchCreateContinuation,
  completeOwnedScratchCreate,
  dispatchOwnedScratchCreatePrompt,
  ScratchCreateHandoffPending,
} from "@/lib/scratch-runs/create-continuation";
import { assembleScratchTurnPrompt } from "@/lib/scratch-runs/prompt-assembly";
import {
  issueScratchKnowledgeFacadeInTx,
  prepareScratchKnowledgeFacade,
  type PreparedScratchKnowledgeFacade,
} from "@/lib/scratch-runs/knowledge-credential";
import { scratchStepId } from "@/lib/scratch-runs/launch";
import {
  SCRATCH_PRE_CREATE_LEASE_MS,
  verifyCurrentScratchSetup,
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
  leaseToken: string | undefined;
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

  const leaseMatches =
    check.leaseToken !== undefined
      ? current?.preCreateLeaseToken === check.leaseToken
      : current?.preCreateLeaseToken === null;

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

async function blockPreCreateRun(args: {
  db: Db;
  runId: string;
  assignmentId: string;
  leaseToken?: string;
  fenceMode: "claimed_for_create" | "create_failed";
  err: unknown;
  terminal?: "crashed" | "failed";
}): Promise<boolean> {
  const { markScratchCrashed } = await import("@/lib/scratch-runs/service");
  const { applied } = await markScratchCrashed({
    db: args.db as never,
    runId: args.runId,
    expectedAssignmentId: args.assignmentId,
    err: args.err,
    terminal: args.terminal ?? "failed",
    preCreateFence: {
      mode: args.fenceMode,
      leaseToken: args.leaseToken,
    },
  });

  return applied;
}

/**
 * Dedicated post-promotion Scratch session-create & initial-prompt owner.
 * Dispatched exclusively by scheduler C1 (`isScratchCreate`) or expired-claim
 * recovery — never via `runFlow`.
 */
export async function dispatchOwnedScratchCreate(
  runId: string,
  opts: {
    db?: Db;
    leaseToken?: string;
    executionHosts?: ReturnType<typeof createExecutionHosts>;
    /** Deterministic test barrier invoked inside payload preparation before admission. */
    onBeforePreparePayload?: () => Promise<void>;
  } = {},
): Promise<OwnedScratchCreateDispatchResult> {
  const db = opts.db ?? (getDb() as unknown as Db);
  const hosts = opts.executionHosts ?? createExecutionHosts({ db });

  const [row] = await db
    .select({
      run: runs,
      scratch: scratchRuns,
      project: projects,
      session: runSessions,
      assignment: executionAssignments,
      leaseValid: sql<boolean>`${scratchRuns.preCreateLeaseExpiresAt} > clock_timestamp()`,
      deadlineValid: sql<boolean>`(${scratchRuns.preCreateDeadlineAt} IS NULL OR ${scratchRuns.preCreateDeadlineAt} > clock_timestamp())`,
    })
    .from(runs)
    .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .innerJoin(projects, eq(projects.id, runs.projectId))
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
    opts.leaseToken !== undefined &&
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

  const activeLeaseToken =
    opts.leaseToken ?? row.scratch.preCreateLeaseToken ?? undefined;
  const leaseCheck: ActivePreCreateLeaseCheck = {
    runId,
    assignmentId: row.assignment.id,
    assignmentEpoch: row.assignment.epoch,
    leaseToken: activeLeaseToken,
  };

  let intent;

  try {
    intent = await verifyScratchPreCreateIntent(db, {
      run: row.run,
      scratch: row.scratch,
      session: row.session,
      assignment: row.assignment,
    });
  } catch (err) {
    const blocked = await blockPreCreateRun({
      db,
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

    return { outcome: "blocked", reason: "pre_create_intent_invalid" };
  }

  try {
    await assertAddressedWorkspaceSessionAuthority(db, runId);
  } catch (err) {
    if (isFencedError(err)) {
      return { outcome: "skipped", reason: "fenced" };
    }
    if (
      isMaisterError(err) &&
      (err.code === "UNAUTHORIZED" || err.code === "PRECONDITION")
    ) {
      const blocked = await blockPreCreateRun({
        db,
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

  const { client, admin } = await hosts.executionFor(runId, {
    assignmentId: row.assignment.id,
  });

  const runnerSnapshot = row.session.runnerSnapshot;

  if (!runnerSnapshot) {
    const blocked = await blockPreCreateRun({
      db,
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
  const supportedEntries = intent.addressedCapability.supportedMcps.map(
    (entry) => ({
      kind: "mcp" as const,
      capabilityRefId: entry.capabilityRefId,
      source: entry.source,
    }),
  );
  const adapter: AdapterId | null = (ADAPTER_IDS as readonly string[]).includes(
    runnerSnapshot.adapter,
  )
    ? (runnerSnapshot.adapter as AdapterId)
    : null;
  const gated = await gateAndOverlayMcpServers({
    db: db as never,
    projectId: row.project.id,
    runId,
    supported: supportedEntries,
    mcpServers: intent.addressedCapability.mcpServers,
    execTrust: "trusted",
    adapter,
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
  try {
    await assertActiveScratchPreCreateLease(db, leaseCheck);
  } catch (err) {
    if (isFencedError(err)) {
      return { outcome: "skipped", reason: "fenced" };
    }
    throw err;
  }

  const capabilityBundle = await publishCapabilityBundleContent(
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
  let ambientBundle: AmbientMemoryBundle | null = null;
  let ambientBlock = "";

  if (intent.hasInitialPrompt && intent.messageId) {
    try {
      await assertActiveScratchPreCreateLease(db, leaseCheck);
    } catch (err) {
      if (isFencedError(err)) {
        return { outcome: "skipped", reason: "fenced" };
      }
      throw err;
    }
    const { assembleScratchAmbientContext } =
      await import("@/lib/scratch-runs/service");

    ambientBundle = await assembleScratchAmbientContext({
      db: db as never,
      runId,
      projectId: row.project.id,
      projectSlug: row.project.slug,
      brainContext: row.run.brainContext,
      userId: row.scratch.createdByUserId,
      queryText: intent.rawPrompt,
      scratchMessageId: intent.messageId,
      scratchTurnSeq: 1,
      persistSnapshot: false,
    });
    ambientBlock = ambientBundle?.promptBlock ?? "";
  }

  // Load ordered attachments for the initial turn (Phase 3 metadata + Phase 4 uploads).
  const attachmentRows = await db
    .select()
    .from(scratchAttachments)
    .where(
      intent.messageId
        ? and(
            eq(scratchAttachments.runId, runId),
            eq(scratchAttachments.messageId, intent.messageId),
          )
        : and(
            eq(scratchAttachments.runId, runId),
            isNull(scratchAttachments.messageId),
          ),
    )
    .orderBy(
      sql`${scratchAttachments.ordinal} ASC NULLS LAST`,
      asc(scratchAttachments.createdAt),
      asc(scratchAttachments.id),
    );

  const storedAttachments: StoredScratchAttachment[] = attachmentRows.map(
    (att) => ({
      kind: att.kind,
      label: att.label,
      value: att.value,
      ordinal: att.ordinal,
      runtimeObjectId: att.runtimeObjectId,
      fileName: att.fileName,
      mimeType: att.mimeType,
      byteSize: att.byteSize,
      sha256: att.sha256,
      storagePath: att.storagePath,
      sourceProvenance: att.sourceProvenance,
    }),
  );

  // ADR-245 T24: validate path-only idle metadata (`hasInitialPrompt === false`)
  // on the owner without prompting ACP.
  if (!intent.hasInitialPrompt) {
    for (const att of storedAttachments) {
      if (
        att.kind === "file_path" &&
        !normalizeWorkspaceRelativeFilePath(att.value)
      ) {
        const invalidErr = new MaisterError(
          "PRECONDITION",
          "Attachment file path is invalid or outside the workspace",
          { details: { reason: "invalid_file_reference" } },
        );
        const blocked = await blockPreCreateRun({
          db,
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
    }
  }

  const launchPrompt = assembleScratchTurnPrompt({
    rawPrompt: intent.prompt,
    capabilityAgent: runnerSnapshot.adapter,
    runId,
    skillsPrompt: "",
    ambientPromptBlock: ambientBlock,
  });
  const launchBlocks = intent.hasInitialPrompt
    ? scratchPromptContentBlocks(launchPrompt, storedAttachments, {
        useWorkspaceFileRef: true,
      })
    : undefined;
  const launchPayload = {
    stepId: scratchStepId(),
    prompt: launchPrompt,
    ...(launchBlocks && launchBlocks.length > 0
      ? { contentBlocks: launchBlocks }
      : {}),
  };

  const createOwner: ScratchCreateOwner = {
    variant: "scratch",
    scratchRunId: runId,
    turnId: client.assignment.id,
    promptOrdinal: 0,
  };
  const createContinuation = {
    version: 1 as const,
    kind: "initial" as const,
    sourceMessageId: intent.messageId,
    payload: intent.hasInitialPrompt ? launchPayload : null,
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
          executor: runnerExecutorInput(runnerSnapshot),
          runner: runnerSupervisorInput({ snapshot: runnerSnapshot }),
          ...(!intent.hasInitialPrompt ? idleWorkspaceChecks(storedAttachments) : {}),
          capabilityProfileObjectId: capabilityBundle.profileObjectId,
          capabilityInstructionsObjectId: capabilityBundle.instructionsObjectId,
          adapterLaunch: mergeRunnerAdapterLaunch(runnerSnapshot, {}),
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
            await requireScratchFileSupport(tx, client.host.id, storedAttachments);
            await assertActiveScratchPreCreateLease(tx, leaseCheck);
            await verifyCurrentScratchSetup(tx, runId, client.assignment.id);
          } else {
            await assertPostAdmittedScratchOwnership(tx, leaseCheck);
          }
        },
        // Runs strictly inside the admission transaction AFTER `assertOwner`
        // and `latestOwnedCreate` confirmed no successor already admitted create.
        bindCredentials: async (tx) => {
          await assertActiveScratchPreCreateLease(tx, leaseCheck);

          if (
            ambientBundle &&
            ambientBundle.facts.length > 0 &&
            intent.messageId
          ) {
            const { persistScratchAmbientSnapshotInTx } =
              await import("@/lib/scratch-runs/service");

            await persistScratchAmbientSnapshotInTx(tx, {
              runId,
              projectId: row.project.id,
              userId: row.scratch.createdByUserId,
              scratchMessageId: intent.messageId,
              scratchTurnSeq: 1,
              bundle: ambientBundle,
            });
          }

          const fence =
            activeLeaseToken !== undefined
              ? { leaseToken: activeLeaseToken }
              : undefined;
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
                activeLeaseToken !== undefined
                  ? eq(scratchRuns.preCreateLeaseToken, activeLeaseToken)
                  : isNull(scratchRuns.preCreateLeaseToken),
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
    const blocked = await blockPreCreateRun({
      db,
      runId,
      assignmentId: row.assignment.id,
      leaseToken: activeLeaseToken,
      fenceMode: admitted ? "create_failed" : "claimed_for_create",
      err,
      terminal:
        isMaisterError(err) &&
        err.code === "CONFLICT" &&
        err.details?.reason === "unsafe_to_retry"
          ? "failed"
          : "crashed",
    });

    if (!blocked && !admitted) {
      return { outcome: "skipped", reason: "lease_mismatch" };
    }
    if (
      !admitted &&
      isMaisterError(err) &&
      err.code === "CONFLICT" &&
      err.details?.reason === "unsafe_to_retry"
    ) {
      return { outcome: "blocked", reason: "pre_create_intent_invalid" };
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
    const { wakeQueuedScratchDispatch } =
      await import("@/lib/scratch-runs/service");

    wakeQueuedScratchDispatch(db as never, runId, hosts);

    return {
      outcome: "dispatched",
      sessionId: session.sessionId,
      prompted: false,
    };
  }

  try {
    await dispatchOwnedScratchCreatePrompt(
      db,
      { client, admin },
      createOwner,
      session.sessionId,
      completedCreate,
    );
  } catch (err) {
    const { failScratchMessageTurn } =
      await import("@/lib/scratch-runs/service");

    await failScratchMessageTurn({
      db: db as never,
      runId,
      messageId:
        completedCreate.kind === "initial"
          ? completedCreate.sourceMessageId
          : null,
      hostSessionId: session.sessionId,
      isLocalPackageAssistant: false,
      err,
    });
    throw err;
  }

  return {
    outcome: "dispatched",
    sessionId: session.sessionId,
    prompted: true,
  };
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
    executionHosts?: ReturnType<typeof createExecutionHosts>;
    runId?: string;
    limit?: number;
    now?: Date;
  } = {},
): Promise<number> {
  const now = opts.now ?? new Date();
  const nextLeaseExpiry = new Date(now.getTime() + SCRATCH_PRE_CREATE_LEASE_MS);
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
    .where(
      and(
        opts.runId ? eq(scratchRuns.runId, opts.runId) : undefined,
        eq(runs.runKind, "scratch"),
        eq(runs.status, "Running"),
        eq(scratchRuns.preCreateStage, "claimed_for_create"),
        lte(scratchRuns.preCreateLeaseExpiresAt, now),
      ),
    )
    .orderBy(asc(scratchRuns.preCreateLeaseExpiresAt), asc(scratchRuns.runId))
    .limit(opts.limit ?? 8);

  let recovered = 0;

  for (const item of candidates) {
    const decision = await db.transaction(async (tx) => {
      // Canonical `runs -> scratch_runs` lock order.
      const [liveRun] = await tx
        .select({
          id: runs.id,
          executionAssignmentId: runs.executionAssignmentId,
        })
        .from(runs)
        .where(and(eq(runs.id, item.runId), eq(runs.status, "Running")))
        .for("update");

      if (!liveRun) return { kind: "skip" as const };

      const [lockedScratch] = await tx
        .select({
          preCreateStage: scratchRuns.preCreateStage,
          preCreateLeaseToken: scratchRuns.preCreateLeaseToken,
          preCreateLeaseExpiresAt: scratchRuns.preCreateLeaseExpiresAt,
          preCreateDeadlineAt: scratchRuns.preCreateDeadlineAt,
          preCreateAttempts: scratchRuns.preCreateAttempts,
        })
        .from(scratchRuns)
        .where(eq(scratchRuns.runId, item.runId))
        .for("update");

      if (
        !lockedScratch ||
        lockedScratch.preCreateStage !== "claimed_for_create" ||
        lockedScratch.preCreateLeaseToken !== item.leaseToken ||
        !lockedScratch.preCreateLeaseExpiresAt ||
        lockedScratch.preCreateLeaseExpiresAt.getTime() > now.getTime()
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
            liveRun.executionAssignmentId
              ? eq(
                  executionCommands.executionAssignmentId,
                  liveRun.executionAssignmentId,
                )
              : undefined,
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

      if (
        lockedScratch.preCreateDeadlineAt &&
        lockedScratch.preCreateDeadlineAt.getTime() <= now.getTime()
      ) {
        return {
          kind: "deadline_expired" as const,
          assignmentId: liveRun.executionAssignmentId ?? "",
          leaseToken: lockedScratch.preCreateLeaseToken ?? undefined,
        };
      }

      const freshToken = randomUUID();
      const updated = await tx
        .update(scratchRuns)
        .set({
          preCreateLeaseToken: freshToken,
          preCreateLeaseExpiresAt: nextLeaseExpiry,
          preCreateAttempts: lockedScratch.preCreateAttempts + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(scratchRuns.runId, item.runId),
            eq(scratchRuns.preCreateStage, "claimed_for_create"),
            item.leaseToken
              ? eq(scratchRuns.preCreateLeaseToken, item.leaseToken)
              : isNull(scratchRuns.preCreateLeaseToken),
            lte(scratchRuns.preCreateLeaseExpiresAt, now),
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
        runId: item.runId,
        assignmentId: decision.assignmentId,
        leaseToken: decision.leaseToken,
        fenceMode: "claimed_for_create",
        err: new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "Scratch pre-create deadline exceeded",
          { details: { reason: "pending_recovery" } },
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
      await dispatchOwnedScratchCreate(item.runId, {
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
