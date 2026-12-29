import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { ScratchPromptIntent } from "./prompt-intent";
import type { ScratchPromptOwner, ScratchPromptResult } from "./prompt-owner";

import { and, asc, eq, sql } from "drizzle-orm";

import {
  assembleScratchAmbientContext,
  persistScratchAmbientSnapshotInTx,
} from "./ambient-service";
import { failScratchMessageTurn } from "./crash-and-retry";
import {
  asExecutionDb,
  assertLocalPackageAssistantActor,
  log,
  scratchExecution,
  type ScratchDb,
  type ScratchExecution,
} from "./service-types";

import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { resolvePackageSkillTokens } from "@/lib/capabilities/package-skill-tokens";
import { pgErrorOf } from "@/lib/db/pg-error";
import {
  projects,
  runMessages,
  runs,
  scratchAttachments,
  scratchRuns,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  readProductScratchInitialSource,
  productScratchPrompt,
} from "@/lib/product-workspace/scratch-source";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import {
  promptAttachmentOrder,
  scratchPromptContentBlocks,
} from "@/lib/scratch-runs/attachments";
import { readQueuedBranchLaunchPayload } from "@/lib/scratch-runs/branch-history";
import {
  abandonScratchQuestionRebind,
  commitScratchQuestionRebind,
  isTransientRebindFailure,
  rebindScratchQuestionMediaForEpoch,
  rebindScratchTurnUploadsForEpoch,
  type ScratchQuestionRebind,
} from "@/lib/scratch-runs/epoch-rebind";
import { scratchStepId } from "@/lib/scratch-runs/launch";
import { appendScratchMessage } from "@/lib/scratch-runs/messages";
import { loadScratchSelectedSkills } from "@/lib/scratch-runs/package-skills";
import {
  assembleScratchTurnPrompt,
  resolveScratchWorkspaceSkillsPrompt,
} from "@/lib/scratch-runs/prompt-assembly";
import {
  freezeScratchPromptIntent,
  prepareScratchPromptAuthoring,
  scratchOwnerFromIntent,
} from "@/lib/scratch-runs/prompt-intent";
import { isYieldedScratchTurn } from "@/lib/scratch-runs/prompt-owner";
import { lockScratchRunRows } from "@/lib/scratch-runs/turn-completion";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";

/** ADR-182: messages that were queued when the dialog crashed are sent before
 * the message that recovers it — the recover message joins the queue behind
 * them. Returns whether it did; the caller then leaves the dialog
 * `WaitingForUser` and wakes the dispatcher instead of prompting. */
export async function queueScratchRecoverMessageBehind(
  txInput: ScratchDb,
  runId: string,
  content: string,
  senderUserId?: string,
): Promise<boolean> {
  const tx = asExecutionDb(txInput);

  await lockScratchRunRows(tx, runId);
  const [queuedAhead] = await tx
    .select({ id: runMessages.id })
    .from(runMessages)
    .where(
      and(eq(runMessages.runId, runId), eq(runMessages.delivery, "queued")),
    )
    .limit(1);

  if (!queuedAhead) return false;
  const { sequence } = await appendScratchMessage(tx, {
    runId,
    role: "user",
    content,
    delivery: "queued",
    senderUserId,
  });

  log.info({ runId, sequence }, "scratch-recover-message-queued-behind");

  return true;
}

function isSenderGrantRevokedError(err: unknown): err is MaisterError {
  if (!isMaisterError(err)) return false;
  if (
    err.code === "UNAUTHORIZED" ||
    err.code === "ACCOUNT_INACTIVE" ||
    err.code === "PASSWORD_CHANGE_REQUIRED"
  ) {
    return true;
  }

  return (
    err.code === "PRECONDITION" &&
    (err.details?.reason === "run_unavailable" ||
      err.details?.reason === "knowledge_reference_unavailable")
  );
}

function blockedSenderGrantFields(messageId: string, err: MaisterError) {
  const reason =
    typeof err.details?.reason === "string"
      ? err.details.reason
      : "sender_grant_revoked";

  return {
    reason,
    values: {
      errorCode: err.code,
      errorMessage: "Queued turn blocked because sender authorization changed",
      errorMetadata: { reason, blockedMessageId: messageId },
      updatedAt: new Date(),
    },
  };
}

type QueuedScratchClaim =
  | {
      skipped:
        "not_waiting" | "nothing_queued" | "candidate_changed" | "cas_lost";
    }
  | { skipped: "sender_unauthorized"; error: MaisterError }
  | {
      intent: ScratchPromptIntent;
      message: {
        id: string;
        sequence: number;
        content: string;
        createdAt: Date;
      };
      isLocalPackageAssistant: boolean;
      hostSessionId: string;
      capabilityAgent: string | null;
      remaining: number;
      attachments: ReturnType<typeof promptAttachmentOrder>;
    };

async function runQueuedSenderGrantChecks(args: {
  dbOrTx: ExecutionDb;
  runId: string;
  senderUserId: string;
  projectId: string | null;
  localPackageId: string | null;
  createdByUserId: string | null;
  disclosureNoWait?: boolean;
}): Promise<{ disclosureContended: boolean }> {
  const {
    dbOrTx,
    runId,
    senderUserId,
    projectId,
    localPackageId,
    createdByUserId,
    disclosureNoWait,
  } = args;

  if (projectId) {
    await authorizeProjectScratchRun(
      dbOrTx,
      runId,
      senderUserId,
      "operateScratchRun",
    );
    try {
      await authorizeRunsKnowledgeDisclosure(
        dbOrTx,
        { kind: "user", userId: senderUserId },
        [runId],
        disclosureNoWait ? { noWait: true } : undefined,
      );
    } catch (discErr) {
      if (disclosureNoWait && pgErrorOf(discErr)?.code === "55P03") {
        return { disclosureContended: true };
      }
      throw discErr;
    }
  } else if (localPackageId) {
    await assertLocalPackageAssistantActor(
      { createdByUserId, localPackageId },
      senderUserId,
      { requireLock: true },
      dbOrTx,
    );
  }

  return { disclosureContended: false };
}

async function evaluateQueuedSenderAccess(args: {
  mode: "preflight";
  db: ExecutionDb;
  runId: string;
  messageId: string;
  senderUserId: string;
  projectId: string | null;
  localPackageId: string | null;
  createdByUserId: string | null;
  source?: "redrive";
}): Promise<{ allowed: true } | { allowed: false; skipped: "not_waiting" }>;
async function evaluateQueuedSenderAccess(args: {
  mode: "in_tx";
  tx: ExecutionDb;
  runId: string;
  messageId: string;
  senderUserId: string;
  projectId: string | null;
  localPackageId: string | null;
  createdByUserId: string | null;
}): Promise<
  | { allowed: true }
  | { allowed: false; skipped: "sender_unauthorized"; error: MaisterError }
>;
async function evaluateQueuedSenderAccess(
  args:
    | {
        mode: "preflight";
        db: ExecutionDb;
        runId: string;
        messageId: string;
        senderUserId: string;
        projectId: string | null;
        localPackageId: string | null;
        createdByUserId: string | null;
        source?: "redrive";
      }
    | {
        mode: "in_tx";
        tx: ExecutionDb;
        runId: string;
        messageId: string;
        senderUserId: string;
        projectId: string | null;
        localPackageId: string | null;
        createdByUserId: string | null;
      },
): Promise<
  | { allowed: true }
  | { allowed: false; skipped: "not_waiting" }
  | { allowed: false; skipped: "sender_unauthorized"; error: MaisterError }
> {
  if (args.mode === "in_tx") {
    try {
      await runQueuedSenderGrantChecks({
        dbOrTx: args.tx,
        runId: args.runId,
        senderUserId: args.senderUserId,
        projectId: args.projectId,
        localPackageId: args.localPackageId,
        createdByUserId: args.createdByUserId,
      });

      return { allowed: true };
    } catch (grantErr) {
      if (!isSenderGrantRevokedError(grantErr)) throw grantErr;
      const blocked = blockedSenderGrantFields(args.messageId, grantErr);

      await args.tx
        .update(scratchRuns)
        .set(blocked.values)
        .where(eq(scratchRuns.runId, args.runId));

      return {
        allowed: false,
        skipped: "sender_unauthorized",
        error: grantErr,
      };
    }
  }

  const {
    db,
    runId,
    messageId,
    senderUserId,
    projectId,
    localPackageId,
    createdByUserId,
    source,
  } = args;

  try {
    const check = await runQueuedSenderGrantChecks({
      dbOrTx: db,
      runId,
      senderUserId,
      projectId,
      localPackageId,
      createdByUserId,
      disclosureNoWait: Boolean(projectId),
    });

    if (check.disclosureContended && projectId) {
      const stillWaiting = await db.transaction(async (tx) => {
        await lockScratchRunRows(tx, runId);
        const [s] = await tx
          .select({
            dialogStatus: scratchRuns.dialogStatus,
            errorMetadata: scratchRuns.errorMetadata,
          })
          .from(scratchRuns)
          .where(eq(scratchRuns.runId, runId));

        if (
          s?.dialogStatus !== "WaitingForUser" ||
          s.errorMetadata?.reason === "context_exhausted"
        ) {
          return false;
        }
        await authorizeRunsKnowledgeDisclosure(
          tx,
          { kind: "user", userId: senderUserId },
          [runId],
        );

        return true;
      });

      if (!stillWaiting) {
        log.info(
          { runId, reason: "not_waiting" },
          "scratch-queued-dispatch-skipped",
        );

        return { allowed: false, skipped: "not_waiting" };
      }
    }

    return { allowed: true };
  } catch (grantErr) {
    if (!isSenderGrantRevokedError(grantErr)) throw grantErr;
    const blocked = blockedSenderGrantFields(messageId, grantErr);

    await db.transaction(async (tx) => {
      await lockScratchRunRows(tx, runId);
      const [waiting] = await tx
        .select({ dialogStatus: scratchRuns.dialogStatus })
        .from(scratchRuns)
        .where(eq(scratchRuns.runId, runId));

      if (waiting?.dialogStatus !== "WaitingForUser") return;
      const [head] = await tx
        .select({ id: runMessages.id })
        .from(runMessages)
        .where(
          and(eq(runMessages.runId, runId), eq(runMessages.delivery, "queued")),
        )
        .orderBy(
          sql`CASE WHEN ${runMessages.viaOperationId} LIKE 'scratch-ask:%' THEN 0 ELSE 1 END`,
          asc(runMessages.sequence),
        )
        .limit(1);

      if (head?.id !== messageId) return;
      await tx
        .update(scratchRuns)
        .set(blocked.values)
        .where(eq(scratchRuns.runId, runId));
    });
    if (source === "redrive") {
      log.warn(
        { runId, reason: blocked.reason },
        "scratch-queued-redrive-blocked-unauthorized-sender",
      );

      return { allowed: false, skipped: "not_waiting" };
    }
    throw grantErr;
  }
}

async function prepareQueuedTurnResources(args: {
  db: ExecutionDb;
  runId: string;
  queued: {
    id: string;
    content: string;
    sequence: number;
    senderUserId: string | null;
    viaOperationId: string | null;
  };
  branchSourceRunId: string | null;
  queuedRunMeta:
    | {
        projectId: string | null;
        localPackageId: string | null;
        createdByUserId: string | null;
        brainContext: boolean | null;
      }
    | undefined;
  executionHosts?: ExecutionHosts;
  signal?: AbortSignal;
}) {
  const {
    db,
    runId,
    queued,
    branchSourceRunId,
    queuedRunMeta,
    executionHosts,
    signal,
  } = args;
  let reboundQuestion: ScratchQuestionRebind | null = null;
  const cleanupUncommittedQuestionRebinds = (
    reasonCode: string,
    preserveAvailable = false,
  ) =>
    abandonScratchQuestionRebind(
      db,
      reboundQuestion,
      reasonCode,
      preserveAvailable ? { preserveAvailable: true } : undefined,
    );

  let execution: ScratchExecution;
  let initialSource: Awaited<
    ReturnType<typeof readProductScratchInitialSource>
  >;
  let branchLaunchPayload: Awaited<
    ReturnType<typeof readQueuedBranchLaunchPayload>
  >;

  try {
    execution = await scratchExecution(db, runId, executionHosts);
    await rebindScratchTurnUploadsForEpoch({
      db,
      runId,
      messageId: queued.id,
      client: execution.client,
      executionHosts,
      signal,
    });
    reboundQuestion = await rebindScratchQuestionMediaForEpoch({
      db,
      runId,
      messageId: queued.id,
      operationId: queued.viaOperationId,
      client: execution.client,
      executionHosts,
      signal,
    });

    initialSource = branchSourceRunId
      ? null
      : await readProductScratchInitialSource(db, runId, queued.id);
    branchLaunchPayload = branchSourceRunId
      ? await readQueuedBranchLaunchPayload(db, runId, queued.id)
      : null;
  } catch (err) {
    if (signal?.aborted) {
      await cleanupUncommittedQuestionRebinds(
        "queued_bind_aborted",
        true,
      ).catch(() => undefined);

      return { aborted: true as const };
    }
    if (isYieldedScratchTurn(err)) {
      await cleanupUncommittedQuestionRebinds(
        "queued_bind_yielded",
        true,
      ).catch(() => undefined);
      log.warn(
        {
          runId,
          reason: isMaisterError(err) ? err.details?.reason : undefined,
        },
        "driver-yielded",
      );
      throw err;
    }
    await cleanupUncommittedQuestionRebinds(
      "queued_bind_refused",
      isTransientRebindFailure(err),
    );
    const safeReason =
      isMaisterError(err) && typeof err.details?.reason === "string"
        ? err.details.reason
        : "queued_bind_refused";

    await db.transaction(async (tx) => {
      await lockScratchRunRows(tx, runId);
      const [waiting] = await tx
        .select({ dialogStatus: scratchRuns.dialogStatus })
        .from(scratchRuns)
        .where(eq(scratchRuns.runId, runId));

      if (waiting?.dialogStatus !== "WaitingForUser") return;
      await tx
        .update(scratchRuns)
        .set({
          errorCode: isMaisterError(err) ? err.code : "CRASH",
          errorMessage: "Queued turn could not be prepared for dispatch",
          errorMetadata: { reason: safeReason },
          updatedAt: new Date(),
        })
        .where(eq(scratchRuns.runId, runId));
      log.warn(
        {
          runId,
          code: isMaisterError(err) ? err.code : "CRASH",
          reason: safeReason,
        },
        "scratch-queued-bind-refused",
      );
    });
    throw err;
  }

  const queuedProjectSlug = queuedRunMeta?.projectId
    ? ((
        await db
          .select({ slug: projects.slug })
          .from(projects)
          .where(eq(projects.id, queuedRunMeta.projectId))
      )[0]?.slug ?? null)
    : null;
  let queuedAmbient: Awaited<ReturnType<typeof assembleScratchAmbientContext>>;

  try {
    queuedAmbient = await assembleScratchAmbientContext({
      db,
      runId,
      projectId: queuedRunMeta?.projectId ?? null,
      projectSlug: queuedProjectSlug,
      brainContext: queuedRunMeta?.brainContext ?? null,
      userId: queued.senderUserId,
      queryText: queued.content,
      scratchMessageId: queued.id,
      scratchTurnSeq: queued.sequence,
      persistSnapshot: false,
    });

    await prepareScratchPromptAuthoring(db, runId);
  } catch (err) {
    await cleanupUncommittedQuestionRebinds(
      "queued_authoring_failed",
      isTransientRebindFailure(err),
    );
    throw err;
  }

  return {
    aborted: false as const,
    execution,
    reboundQuestion,
    initialSource,
    branchLaunchPayload,
    queuedAmbient,
    cleanupUncommittedQuestionRebinds,
  };
}

async function claimQueuedScratchMessageTx(args: {
  tx: ExecutionDb;
  runId: string;
  queued: {
    id: string;
    senderUserId: string | null;
  };
  execution: ScratchExecution;
  reboundQuestion: ScratchQuestionRebind | null;
  initialSource: Awaited<ReturnType<typeof readProductScratchInitialSource>>;
  branchLaunchPayload: Awaited<
    ReturnType<typeof readQueuedBranchLaunchPayload>
  >;
  queuedAmbient: Awaited<ReturnType<typeof assembleScratchAmbientContext>>;
}): Promise<QueuedScratchClaim> {
  const {
    tx,
    runId,
    queued,
    execution,
    reboundQuestion,
    initialSource,
    branchLaunchPayload,
    queuedAmbient,
  } = args;

  await lockScratchRunRows(tx, runId);
  const [scratch] = await tx
    .select({
      dialogStatus: scratchRuns.dialogStatus,
      errorMetadata: scratchRuns.errorMetadata,
    })
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, runId));

  if (
    scratch?.dialogStatus !== "WaitingForUser" ||
    scratch.errorMetadata?.reason === "context_exhausted"
  )
    return { skipped: "not_waiting" };
  const [oldest] = await tx
    .select()
    .from(runMessages)
    .where(
      and(eq(runMessages.runId, runId), eq(runMessages.delivery, "queued")),
    )
    .orderBy(
      sql`CASE WHEN ${runMessages.viaOperationId} LIKE 'scratch-ask:%' THEN 0 ELSE 1 END`,
      asc(runMessages.sequence),
    )
    .limit(1);

  if (!oldest) return { skipped: "nothing_queued" };
  if (oldest.id !== queued.id) return { skipped: "candidate_changed" };
  const [owner] = await tx
    .select({
      runStatus: runs.status,
      runKind: runs.runKind,
      localPackageId: runs.localPackageId,
      createdByUserId: runs.createdByUserId,
      projectId: runs.projectId,
      ownershipKind: workspaces.ownershipKind,
      worktreePath: workspaces.worktreePath,
      parentRepoPath: workspaces.parentRepoPath,
      executionHostId: workspaces.executionHostId,
      executionWorkspaceId: workspaces.executionWorkspaceId,
      workspaceGeneration: workspaces.workspaceGeneration,
      removedAt: workspaces.removedAt,
    })
    .from(runs)
    .leftJoin(workspaces, eq(workspaces.runId, runs.id))
    .where(eq(runs.id, runId));

  // ADR-245 T26: recheck original sender and source grants on dequeue before
  // claiming `queued -> prompted` or touching ACP.
  if (oldest.senderUserId) {
    const access = await evaluateQueuedSenderAccess({
      mode: "in_tx",
      tx,
      runId,
      messageId: oldest.id,
      senderUserId: oldest.senderUserId,
      projectId: owner?.projectId ?? null,
      localPackageId: owner?.localPackageId ?? null,
      createdByUserId: owner?.createdByUserId ?? null,
    });

    if (!access.allowed) {
      return { skipped: access.skipped, error: access.error };
    }
  }

  const [moved] = await tx
    .update(runMessages)
    .set({ delivery: "prompted" })
    .where(
      and(eq(runMessages.id, oldest.id), eq(runMessages.delivery, "queued")),
    )
    .returning({ id: runMessages.id });

  if (!moved) return { skipped: "cas_lost" };
  const activeSession = await loadActiveRunSession(tx, runId);

  if (!activeSession?.hostSessionId)
    throw new MaisterError(
      "PRECONDITION",
      `scratch run ${runId} has no live supervisor session`,
    );
  const now = new Date();

  await tx
    .update(scratchRuns)
    .set({
      dialogStatus: "Running",
      updatedAt: now,
      errorCode: null,
      errorMessage: null,
      errorMetadata: null,
    })
    .where(eq(scratchRuns.runId, runId));
  await tx
    .update(runs)
    .set({
      status: "Running",
      currentStepId: scratchStepId(),
      resumeStartedAt: now,
    })
    .where(eq(runs.id, runId));
  const [remaining] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(runMessages)
    .where(
      and(eq(runMessages.runId, runId), eq(runMessages.delivery, "queued")),
    );
  const stored = await tx
    .select()
    .from(scratchAttachments)
    .where(eq(scratchAttachments.messageId, oldest.id))
    .orderBy(
      sql`${scratchAttachments.ordinal} ASC NULLS LAST`,
      asc(scratchAttachments.createdAt),
      asc(scratchAttachments.id),
    );

  if (reboundQuestion) await commitScratchQuestionRebind(tx, reboundQuestion);
  const attachments = [...stored, ...(reboundQuestion?.attachments ?? [])];
  const selectedSkills = await loadScratchSelectedSkills(tx, runId);
  const queuedSkillsPrompt =
    owner?.ownershipKind === "host_owned" || !owner?.worktreePath
      ? ""
      : await resolveScratchWorkspaceSkillsPrompt(
          {
            ownershipKind: "local",
            worktreePath: owner.worktreePath,
            parentRepoPath: owner.parentRepoPath ?? owner.worktreePath,
            removedAt: owner.removedAt ?? null,
          },
          runId,
          selectedSkills,
        );
  const ambientSnapshotId =
    queuedAmbient &&
    (await persistScratchAmbientSnapshotInTx(tx, {
      runId,
      projectId: owner?.projectId ?? null,
      userId: queued.senderUserId,
      scratchMessageId: oldest.id,
      scratchTurnSeq: oldest.sequence,
      bundle: queuedAmbient,
    }));
  const prompt = assembleScratchTurnPrompt({
    rawPrompt: selectedSkills
      ? resolvePackageSkillTokens(oldest.content, selectedSkills)
      : oldest.content,
    capabilityAgent: activeSession.capabilityAgent,
    runId,
    skillsPrompt: queuedSkillsPrompt,
    ambientPromptBlock:
      ambientSnapshotId && queuedAmbient ? queuedAmbient.promptBlock : null,
  });
  const intent = await freezeScratchPromptIntent(tx, {
    client: execution.client,
    hostSessionId: activeSession.hostSessionId,
    owner: {
      variant: "message",
      messageId: oldest.id,
      sequence: oldest.sequence,
    },
    sourceMessageId: oldest.id,
    payload: branchLaunchPayload ?? {
      stepId: scratchStepId(),
      ...productScratchPrompt(
        prompt,
        scratchPromptContentBlocks(prompt, promptAttachmentOrder(attachments), {
          useWorkspaceFileRef: owner?.ownershipKind === "host_owned",
        }),
        initialSource && initialSource.messageId === oldest.id
          ? initialSource.preview
          : null,
      ),
    },
  });

  return {
    intent,
    message: {
      id: oldest.id,
      sequence: oldest.sequence,
      content: oldest.content,
      createdAt: oldest.createdAt,
    },
    isLocalPackageAssistant: !owner?.projectId,
    hostSessionId: activeSession.hostSessionId,
    capabilityAgent: activeSession.capabilityAgent ?? null,
    remaining: remaining?.count ?? 0,
    attachments: promptAttachmentOrder(attachments),
  };
}

type QueuedPromptSender = (
  input: ScratchPromptIntent["payload"] & {
    runId: string;
    sessionId: string;
    execution: ScratchExecution;
    owner: ScratchPromptOwner;
    signal?: AbortSignal;
  },
) => Promise<ScratchPromptResult>;

/** ADR-182 D-D3: send the oldest queued message as the next turn. */
export async function dispatchQueuedScratchTurn(
  sendPrompt: QueuedPromptSender,
  dbInput: ScratchDb,
  runId: string,
  executionHosts?: ExecutionHosts,
  opts: { source?: "redrive"; signal?: AbortSignal } = {},
): Promise<{
  dispatched: boolean;
  skipped?: "not_waiting" | "nothing_queued" | "cas_lost";
}> {
  const db = asExecutionDb(dbInput);
  const [candidate] = await db
    .select({
      dialogStatus: scratchRuns.dialogStatus,
      errorMetadata: scratchRuns.errorMetadata,
      branchSourceRunId: scratchRuns.branchSourceRunId,
    })
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, runId));

  if (
    candidate?.dialogStatus !== "WaitingForUser" ||
    candidate.errorMetadata?.reason === "context_exhausted"
  )
    return { dispatched: false, skipped: "not_waiting" };
  const [queued] = await db
    .select({
      id: runMessages.id,
      content: runMessages.content,
      sequence: runMessages.sequence,
      senderUserId: runMessages.senderUserId,
      viaOperationId: runMessages.viaOperationId,
    })
    .from(runMessages)
    .where(
      and(eq(runMessages.runId, runId), eq(runMessages.delivery, "queued")),
    )
    .orderBy(
      sql`CASE WHEN ${runMessages.viaOperationId} LIKE 'scratch-ask:%' THEN 0 ELSE 1 END`,
      asc(runMessages.sequence),
    )
    .limit(1);

  if (!queued) return { dispatched: false, skipped: "nothing_queued" };
  if (
    opts.source === "redrive" &&
    candidate.errorMetadata?.blockedMessageId === queued.id
  ) {
    return { dispatched: false, skipped: "not_waiting" };
  }
  const [queuedRunMeta] = await db
    .select({
      projectId: runs.projectId,
      localPackageId: runs.localPackageId,
      createdByUserId: runs.createdByUserId,
      brainContext: runs.brainContext,
    })
    .from(runs)
    .where(eq(runs.id, runId));

  // B6: Verify original sender & knowledge disclosure grants BEFORE performing
  // any host-side epoch rebinding or ambient retrieval.
  if (queued.senderUserId) {
    const preflight = await evaluateQueuedSenderAccess({
      mode: "preflight",
      db,
      runId,
      messageId: queued.id,
      senderUserId: queued.senderUserId,
      projectId: queuedRunMeta?.projectId ?? null,
      localPackageId: queuedRunMeta?.localPackageId ?? null,
      createdByUserId: queuedRunMeta?.createdByUserId ?? null,
      source: opts.source,
    });

    if (!preflight.allowed) {
      return { dispatched: false, skipped: preflight.skipped };
    }
  }

  const prep = await prepareQueuedTurnResources({
    db,
    runId,
    queued,
    branchSourceRunId: candidate.branchSourceRunId,
    queuedRunMeta,
    executionHosts,
    signal: opts.signal,
  });

  if (prep.aborted) return { dispatched: false };

  let claim: QueuedScratchClaim;

  try {
    claim = await db.transaction((tx) =>
      claimQueuedScratchMessageTx({
        tx,
        runId,
        queued,
        execution: prep.execution,
        reboundQuestion: prep.reboundQuestion,
        initialSource: prep.initialSource,
        branchLaunchPayload: prep.branchLaunchPayload,
        queuedAmbient: prep.queuedAmbient,
      }),
    );
  } catch (err) {
    await prep.cleanupUncommittedQuestionRebinds(
      "queued_claim_failed",
      isTransientRebindFailure(err),
    );
    throw err;
  }

  if ("skipped" in claim) {
    await prep.cleanupUncommittedQuestionRebinds(
      `queued_claim_${claim.skipped}`,
      claim.skipped === "candidate_changed",
    );
    if (claim.skipped === "candidate_changed") {
      return dispatchQueuedScratchTurn(
        sendPrompt,
        db,
        runId,
        executionHosts,
        opts,
      );
    }
    if (claim.skipped === "sender_unauthorized") {
      if (opts.source === "redrive") {
        log.warn(
          { runId, reason: "sender_grant_revoked" },
          "scratch-queued-redrive-blocked-unauthorized-sender",
        );

        return { dispatched: false, skipped: "not_waiting" };
      }
      throw claim.error;
    }
    log.info(
      { runId, reason: claim.skipped },
      "scratch-queued-dispatch-skipped",
    );

    return { dispatched: false, skipped: claim.skipped };
  }
  const { message } = claim;

  log.info(
    {
      runId,
      messageId: message.id,
      sequence: message.sequence,
      remaining: claim.remaining,
      ...(opts.source === "redrive"
        ? { queuedForMs: Date.now() - new Date(message.createdAt).getTime() }
        : {}),
    },
    opts.source === "redrive"
      ? "scratch-queued-message-redriven"
      : "scratch-queued-message-dispatched",
  );
  try {
    await sendPrompt({
      runId,
      sessionId: claim.hostSessionId,
      ...claim.intent.payload,
      execution: prep.execution,
      owner: scratchOwnerFromIntent(claim.intent),
      signal: opts.signal,
    });
  } catch (err) {
    if (opts.signal?.aborted) return { dispatched: true };
    await failScratchMessageTurn({
      db,
      runId,
      messageId: message.id,
      hostSessionId: claim.hostSessionId,
      isLocalPackageAssistant: claim.isLocalPackageAssistant,
      executionHosts,
      err,
    });
    throw err;
  }

  return { dispatched: true };
}
