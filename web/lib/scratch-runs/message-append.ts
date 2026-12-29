import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { AmbientMemoryBundle } from "@/lib/brain/ambient-context";
import type { RunStatus, ScratchDialogStatus } from "@/lib/db/schema";
import type { ExecutionHosts, SendPromptInput } from "@/lib/execution-host";
import type { PreparedSteer } from "@/lib/execution-host/client";
import type { ReserveMessage } from "@/lib/tokens/operator-admission";
import type {
  ScratchMessageInput,
  ScratchUploadedFileInput,
} from "@/lib/scratch-runs/types";
import type { ScratchPromptIntent } from "./prompt-intent";
import type { ScratchPromptOwner } from "./prompt-owner";
import type { ScratchExecution } from "./events";

import { randomUUID } from "node:crypto";

import { and, eq, isNull, sql } from "drizzle-orm";

import { MAX_OBJECT_RESPONSE_BYTES } from "../../../runtime/object-transfer-windows";

import {
  assembleScratchAmbientContext,
  persistScratchAmbientSnapshotInTx,
} from "./ambient-service";
import { failScratchMessageTurn } from "./crash-and-retry";
import {
  deliverBusyScratchSteer,
  prepareBusyScratchSteer,
} from "./message-steer";
import {
  assertLocalPackageAssistantActor,
  loadScratchRows,
  log,
  messageResponse,
  scratchExecution,
  storedAttachmentValues,
  uploadedObjectIds,
  type ScratchMessageDelivery,
  type ScratchMessageResponse,
} from "./service-types";

import { requireActiveSession } from "@/lib/authz";
import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import {
  resolvePackageSkillTokens,
  type SelectedSkill,
} from "@/lib/capabilities/package-skill-tokens";
import { getDb } from "@/lib/db/client";
import {
  projects,
  runMessages,
  runs,
  scratchAttachments,
  scratchRuns,
  scratchTurnInputBytes,
  scratchTurnInputCaptures,
  scratchTurnInputItems,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { evaluateHostCapability } from "@/lib/execution-host/capability-decision";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import {
  metadataAttachmentRow,
  promptAttachmentOrder,
  scratchPromptContentBlocks,
  uploadedFileMetadata,
  validateScratchAttachments,
} from "@/lib/scratch-runs/attachments";
import {
  assertScratchMessageIdempotencyKeys,
  compareScratchMessageReplay,
  computeScratchMessageRequestDigest,
  computeScratchTurnManifestDigest,
  normalizeScratchTurnInputs,
} from "@/lib/scratch-runs/canonical-input";
import {
  abandonScratchTurnInputCapture,
  assertScratchPublicationOwner,
  publishScratchTurnInputCaptureById,
} from "@/lib/scratch-runs/input-publication";
import { scratchStepId } from "@/lib/scratch-runs/launch";
import { persistScratchTurnInputCaptureInTx } from "@/lib/scratch-runs/launch-commit";
import { appendScratchMessage } from "@/lib/scratch-runs/messages";
import { loadScratchSelectedSkills } from "@/lib/scratch-runs/package-skills";
import {
  retireScratchCapturesInTx,
  cleanupAbandonedProvisionalObjects,
  type AbandonedProvisionalObjectBatch,
} from "@/lib/scratch-runs/pending-settlement";
import {
  normalizeScratchPrompt,
  sendScratchPromptAndProjectEvents,
  wakeQueuedScratchDispatch,
} from "@/lib/scratch-runs/events";
import {
  assembleScratchTurnPrompt,
  resolveScratchWorkspaceSkillsPrompt,
} from "@/lib/scratch-runs/prompt-assembly";
import {
  freezeScratchPromptIntent,
  prepareScratchPromptAuthoring,
  scratchOwnerFromIntent,
} from "@/lib/scratch-runs/prompt-intent";
import { assertScratchCanAcceptUserMessage } from "@/lib/scratch-runs/state";
import {
  lockScratchRunRows,
  readScratchDialogStatus,
} from "@/lib/scratch-runs/turn-completion";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import {
  requireScratchFileSupport,
  throwScratchFileCapabilityRefusal,
} from "@/lib/scratch-runs/workspace-files";

function assertScratchMessageAdmissible(
  runId: string,
  targetRun: { status: RunStatus; projectId: string | null },
  targetScratch: {
    dialogStatus: ScratchDialogStatus;
    errorMetadata?: { reason?: unknown } | null;
  },
  hostSessionId: string | null,
  acceptWhileBusy?: boolean,
) {
  if (targetScratch.errorMetadata?.reason === "context_exhausted") {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Scratch session context window exhausted",
      { details: { reason: "context_exhausted" } },
    );
  }
  const arm = assertScratchCanAcceptUserMessage({
    runId,
    runStatus: targetRun.status,
    dialogStatus: targetScratch.dialogStatus,
    hostSessionId,
  });

  if (arm === "busy" && (!acceptWhileBusy || !targetRun.projectId)) {
    throw new MaisterError(
      "CONFLICT",
      `scratch run ${runId} is ${targetScratch.dialogStatus}; user input is not accepted now`,
    );
  }

  return arm;
}

async function assertHostOwnedMessageMediaSupport(args: {
  db: ExecutionDb;
  execution: ScratchExecution;
  uploadedFiles: readonly ScratchUploadedFileInput[];
  attachments: ScratchMessageInput["attachments"];
}): Promise<void> {
  const { db, execution, uploadedFiles, attachments } = args;
  const hasFilePathAttachment = attachments.some(
    (attachment) => attachment.kind === "file_path",
  );
  const maxUploadBytes =
    uploadedFiles.length > 0
      ? Math.max(...uploadedFiles.map((f) => f.bytes.byteLength))
      : 0;
  const lease =
    execution.client.host.kind === "outbound"
      ? await readActiveDeliveryLease(db, execution.client.host.id)
      : null;

  if (uploadedFiles.length > 0) {
    const requireMultiWindowUpload =
      execution.client.host.kind === "outbound" &&
      maxUploadBytes > MAX_OBJECT_RESPONSE_BYTES;
    const mediaDecision = evaluateHostCapability(execution.client.host, lease, {
      kind: "data_plane_media",
      ...(requireMultiWindowUpload ? { requireMultiWindowUpload: true } : {}),
    });

    if (!mediaDecision.allowed) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        requireMultiWindowUpload &&
          mediaDecision.reason === "multi_window_upload_unsupported"
          ? "The execution host does not support uploads larger than 8 MiB"
          : "The execution host does not support uploaded file attachments",
        { details: { reason: mediaDecision.reason } },
      );
    }
  }
  if (hasFilePathAttachment) {
    const wfrDecision = evaluateHostCapability(execution.client.host, lease, {
      kind: "data_plane_media",
      requireWorkspaceFileRef: true,
    });

    if (!wfrDecision.allowed) {
      throwScratchFileCapabilityRefusal(wfrDecision.reason);
    }
  }
}

async function lookupMessageReplay(args: {
  txOrDb: ExecutionDb;
  runId: string;
  actorUserId: string;
  requestId: string | undefined;
  requestDigest: string;
}): Promise<{
  replayed: true;
  messageId: string;
  sequence: number;
  delivery: ScratchMessageDelivery;
} | null> {
  if (!args.requestId) return null;
  const [existing] = await args.txOrDb
    .select({
      messageId: runMessages.id,
      sequence: runMessages.sequence,
      delivery: runMessages.delivery,
      requestDigest: scratchTurnInputCaptures.requestDigest,
    })
    .from(scratchTurnInputCaptures)
    .innerJoin(
      runMessages,
      and(
        eq(runMessages.id, scratchTurnInputCaptures.messageId),
        eq(runMessages.runId, scratchTurnInputCaptures.runId),
      ),
    )
    .where(
      and(
        eq(scratchTurnInputCaptures.runId, args.runId),
        eq(scratchTurnInputCaptures.actorUserId, args.actorUserId),
        eq(scratchTurnInputCaptures.requestId, args.requestId),
        eq(scratchTurnInputCaptures.state, "published"),
      ),
    )
    .limit(1);

  if (!existing) return null;
  compareScratchMessageReplay({
    storedDigest: existing.requestDigest,
    incomingDigest: args.requestDigest,
  });
  log.info(
    { runId: args.runId, messageId: existing.messageId },
    "scratch-message-replay",
  );

  return {
    replayed: true as const,
    messageId: existing.messageId,
    sequence: existing.sequence,
    delivery: (existing.delivery ?? "prompted") as ScratchMessageDelivery,
  };
}

type AppendScratchUserMessageArgs = {
  db: ExecutionDb;
  runId: string;
  messageId?: string;
  body: ScratchMessageInput;
  uploadedFiles: readonly ScratchUploadedFileInput[];
  executionHosts?: ExecutionHosts;
  ambientContext?: {
    userId: string | null;
    bundle: AmbientMemoryBundle | null;
  };
  loadAmbientContext?: (ctx: {
    actorUserId: string;
    projectId: string | null;
    brainContext: typeof runs.$inferSelect.brainContext;
    messageId: string;
  }) => Promise<{
    userId: string | null;
    bundle: AmbientMemoryBundle | null;
  }>;
  preparePrompt: (
    input: Readonly<{
      messageId: string;
      sequence: number;
      resolvedContent: string;
      capabilityAgent: string | null;
      ambientPromptBlock: string | null;
      skillsPrompt: string;
      attachments: Parameters<typeof scratchPromptContentBlocks>[1];
      useWorkspaceFileRef: boolean;
    }>,
  ) => Readonly<{ owner: ScratchPromptOwner; payload: SendPromptInput }>;
  acceptWhileBusy?: boolean;
  expectedTurnId?: string;
  reserveMessage?: ReserveMessage;
  operatorUserId?: string;
  viaOperationId?: string;
  recordAccepted?: (
    tx: ExecutionDb,
    messageId: string,
    delivery: ScratchMessageDelivery,
  ) => Promise<void>;
  onBeforeCommitAfterUpload?: () => Promise<void>;
};

async function stageAndPublishProvisionalUploads(args: {
  db: ExecutionDb;
  runId: string;
  messageId: string;
  actorUserId: string;
  execution: ScratchExecution;
  executionHosts?: ExecutionHosts;
  workspaceId: string | null;
  canonicalTurnItems: ReturnType<typeof normalizeScratchTurnInputs>;
  publicationToken: string;
  setProvisionalCaptureId: (id: string) => void;
  abandonProvisional: (
    reason: string,
    allowUnleasedStaged?: boolean,
  ) => Promise<void>;
}): Promise<ReturnType<typeof uploadedFileMetadata>[]> {
  const {
    db,
    runId,
    messageId,
    actorUserId,
    execution,
    executionHosts,
    workspaceId,
    canonicalTurnItems,
    publicationToken,
    setProvisionalCaptureId,
    abandonProvisional,
  } = args;

  const stagedNow = new Date();
  const persisted = await db.transaction(async (tx) =>
    persistScratchTurnInputCaptureInTx(tx, {
      runId,
      messageId: null,
      turnScopeKey: `message:${messageId}`,
      actorUserId,
      executionAssignmentId: execution.client.assignment.id,
      assignmentEpoch: execution.client.assignment.epoch,
      workspaceId,
      requestId: null,
      requestDigest: null,
      items: canonicalTurnItems,
      now: stagedNow,
    }),
  );
  const captureId = persisted.captureId;

  if (!captureId) {
    throw new MaisterError(
      "CONFLICT",
      "Failed to stage scratch upload capture",
    );
  }

  setProvisionalCaptureId(captureId);

  const pubResult = await publishScratchTurnInputCaptureById(db, captureId, {
    client: execution.client,
    executionHosts,
    finalize: "uploads_only",
    leaseToken: publicationToken,
  });

  if (pubResult.outcome !== "published") {
    if (pubResult.reason === "not_claimable") {
      await abandonProvisional("not_claimable", true);
    }
    throw new MaisterError(
      "CONFLICT",
      "Upload publication was preempted before commit",
      { details: { reason: "transfer_interrupted" } },
    );
  }

  return pubResult.uploaded.map((item) => ({
    kind: "uploaded_file" as const,
    label: item.label ?? item.fileName,
    value: item.objectId,
    fileName: item.fileName,
    mimeType: item.mimeType,
    byteSize: item.byteSize,
    sha256: item.sha256,
    storagePath: null,
    ordinal: item.ordinal,
    runtimeObjectId: item.objectId,
    ...(item.sourceProvenance
      ? { sourceProvenance: item.sourceProvenance }
      : {}),
  }));
}

async function finalizeScratchTurnCaptureTx(args: {
  tx: ExecutionDb;
  runId: string;
  messageId: string;
  actorUserId: string;
  requestId: string | undefined;
  requestDigest: string;
  manifestDigest: string;
  executionAssignmentId: string | null;
  assignmentEpoch: number;
  provisionalCaptureId: string | null;
  now: Date;
}): Promise<void> {
  const {
    tx,
    runId,
    messageId,
    actorUserId,
    requestId,
    requestDigest,
    manifestDigest,
    executionAssignmentId,
    assignmentEpoch,
    provisionalCaptureId,
    now,
  } = args;

  if (provisionalCaptureId) {
    await tx
      .update(scratchTurnInputItems)
      .set({ publicationState: "verified", updatedAt: now })
      .where(eq(scratchTurnInputItems.captureId, provisionalCaptureId));
    await tx
      .update(scratchTurnInputCaptures)
      .set({
        messageId,
        requestId: requestId ?? null,
        requestDigest: requestId ? requestDigest : null,
        state: "published",
        leaseToken: null,
        leaseExpiresAt: null,
        nextAttemptAt: null,
        lastErrorCode: null,
        updatedAt: now,
      })
      .where(eq(scratchTurnInputCaptures.id, provisionalCaptureId));
    await tx
      .delete(scratchTurnInputBytes)
      .where(
        sql`${scratchTurnInputBytes.itemId} IN (SELECT id FROM ${scratchTurnInputItems} WHERE capture_id = ${provisionalCaptureId})`,
      );
  } else if (requestId) {
    await tx.insert(scratchTurnInputCaptures).values({
      id: randomUUID(),
      runId,
      messageId,
      turnScopeKey: `message:${messageId}`,
      requestId,
      requestDigest,
      actorUserId,
      executionAssignmentId,
      assignmentEpoch,
      manifestDigest,
      state: "published",
      deadlineAt: now,
      createdAt: now,
      updatedAt: now,
    });
  }
}

async function applyCommittedMessageDeliveryTx(args: {
  tx: ExecutionDb;
  input: AppendScratchUserMessageArgs;
  resolvedContent: string;
  selectedSkills: readonly SelectedSkill[] | undefined;
  messageId: string;
  sequence: number;
  delivery: ScratchMessageDelivery;
  arm: "prompt" | "busy";
  steer: (PreparedSteer & { parentCommandId: string }) | null;
  execution: ScratchExecution;
  hostSessionId: string;
  capabilityAgent: string | null;
  projectId: string | null;
  resolvedAmbient:
    { userId: string | null; bundle: AmbientMemoryBundle | null } | undefined;
  workspace: Awaited<ReturnType<typeof loadScratchRows>>["workspace"];
  orderedTurnAttachments: Parameters<typeof scratchPromptContentBlocks>[1];
  isHostOwned: boolean;
  now: Date;
}): Promise<ScratchPromptIntent | null> {
  const {
    tx,
    input,
    messageId,
    sequence,
    delivery,
    arm,
    steer,
    execution,
    hostSessionId,
    capabilityAgent,
    projectId,
    resolvedAmbient,
    workspace,
    orderedTurnAttachments,
    isHostOwned,
    now,
  } = args;

  if (delivery !== "prompted") {
    await tx
      .update(scratchRuns)
      .set({ lastUserMessageAt: now, updatedAt: now })
      .where(eq(scratchRuns.runId, input.runId));
    log.info(
      steer
        ? {
            runId: input.runId,
            messageId,
            commandId: steer.commandId,
            parentCommandId: steer.parentCommandId,
          }
        : {
            runId: input.runId,
            messageId,
            reason: arm === "prompt" ? "queued_ahead" : "unsupported",
          },
      steer ? "scratch-steer-issued" : "scratch-message-queued",
    );

    return null;
  }

  await tx
    .update(scratchRuns)
    .set({
      dialogStatus: "Running",
      lastUserMessageAt: now,
      updatedAt: now,
      errorCode: null,
      errorMessage: null,
      errorMetadata: null,
    })
    .where(eq(scratchRuns.runId, input.runId));
  await tx
    .update(runs)
    .set({
      status: "Running",
      currentStepId: scratchStepId(),
      resumeStartedAt: now,
    })
    .where(eq(runs.id, input.runId));
  const ambientSnapshotId =
    resolvedAmbient?.bundle &&
    (await persistScratchAmbientSnapshotInTx(tx, {
      runId: input.runId,
      projectId,
      userId: resolvedAmbient.userId,
      scratchMessageId: messageId,
      scratchTurnSeq: sequence,
      bundle: resolvedAmbient.bundle,
    }));
  const prepared = input.preparePrompt({
    messageId,
    sequence,
    resolvedContent: args.resolvedContent,
    capabilityAgent,
    ambientPromptBlock:
      ambientSnapshotId && resolvedAmbient?.bundle
        ? resolvedAmbient.bundle.promptBlock
        : null,
    skillsPrompt: await resolveScratchWorkspaceSkillsPrompt(
      workspace,
      input.runId,
      args.selectedSkills,
    ),
    attachments: orderedTurnAttachments,
    useWorkspaceFileRef: isHostOwned,
  });

  return freezeScratchPromptIntent(tx, {
    client: execution.client,
    hostSessionId,
    ...prepared,
    sourceMessageId: messageId,
  });
}

async function commitScratchUserMessageTx(args: {
  tx: ExecutionDb;
  input: AppendScratchUserMessageArgs;
  messageId: string;
  actorUserId: string;
  authorizeMessage: (db: ExecutionDb) => Promise<void>;
  requestDigest: string;
  manifestDigest: string;
  provisionalCaptureId: string | null;
  publicationToken: string;
  execution: ScratchExecution;
  uploadedAttachments: ReturnType<typeof uploadedFileMetadata>[];
  resolvedAmbient:
    { userId: string | null; bundle: AmbientMemoryBundle | null } | undefined;
  runHasProject: boolean;
}) {
  const {
    tx,
    input,
    messageId,
    actorUserId,
    authorizeMessage,
    requestDigest,
    manifestDigest,
    provisionalCaptureId,
    publicationToken,
    execution,
    uploadedAttachments,
    resolvedAmbient,
    runHasProject,
  } = args;

  const bind = await input.reserveMessage?.(tx);

  await lockScratchRunRows(tx, input.runId);

  if (resolvedAmbient?.userId) {
    await authorizeRunsKnowledgeDisclosure(
      tx,
      { kind: "user", userId: resolvedAmbient.userId },
      [input.runId],
    );
  }

  await authorizeMessage(tx);

  const lockedReplay = await lookupMessageReplay({
    txOrDb: tx,
    runId: input.runId,
    actorUserId,
    requestId: input.body.requestId,
    requestDigest,
  });

  if (lockedReplay) return lockedReplay;

  if (input.expectedTurnId !== undefined) {
    const {
      rows: [turn],
    } = await tx.execute(
      sql`SELECT id FROM run_messages WHERE run_id=${input.runId} AND role='user' ORDER BY sequence DESC LIMIT 1`,
    );

    if (turn?.id !== input.expectedTurnId)
      throw new MaisterError("CONFLICT", "Scratch turn changed", {
        details: { reason: "scratch_turn_changed" },
      });
  }

  if (provisionalCaptureId) {
    await assertScratchPublicationOwner(
      tx,
      provisionalCaptureId,
      publicationToken,
    );
  }

  const {
    run: lockedRun,
    scratch,
    workspace,
  } = await loadScratchRows(tx, input.runId);
  const activeSession = await loadActiveRunSession(tx, input.runId);

  if (lockedRun.executionAssignmentId !== execution.client.assignment.id) {
    throw new MaisterError(
      "CONFLICT",
      "Scratch execution assignment changed while preparing the message",
      { details: { reason: "pending_recovery" } },
    );
  }

  const arm = assertScratchMessageAdmissible(
    input.runId,
    lockedRun,
    scratch,
    activeSession?.hostSessionId ?? null,
    input.acceptWhileBusy,
  );
  const hostSessionId = activeSession?.hostSessionId as string;
  const capabilityAgent = activeSession?.capabilityAgent ?? null;
  const isHostOwned = workspace.ownershipKind === "host_owned";

  if (isHostOwned)
    await requireScratchFileSupport(
      tx,
      execution.client.host.id,
      input.body.attachments,
    );
  const attachments = validateScratchAttachments(
    input.body.attachments,
    {
      projectRepoPath: workspace.parentRepoPath,
      worktreePath: workspace.worktreePath,
    },
    { allowWorkspaceFileRef: isHostOwned },
  );
  const metadataAttachments = attachments.map((att, index) => ({
    ...metadataAttachmentRow(att),
    ordinal: index,
  }));
  const [queuedAhead] =
    arm === "prompt"
      ? await tx
          .select({ id: runMessages.id })
          .from(runMessages)
          .where(
            and(
              eq(runMessages.runId, input.runId),
              eq(runMessages.delivery, "queued"),
            ),
          )
          .limit(1)
      : [];
  const orderedTurnAttachments = promptAttachmentOrder([
    ...metadataAttachments,
    ...uploadedAttachments,
  ]);
  // Validate even queued turns before accepting them. Persist the author's
  // canonical text so replay and the transcript never depend on a wire alias.
  const selectedSkills =
    !isHostOwned || input.body.content.includes("@skill:")
      ? await loadScratchSelectedSkills(tx, input.runId)
      : undefined;
  const resolvedContent = selectedSkills
    ? resolvePackageSkillTokens(input.body.content, selectedSkills)
    : input.body.content;
  const steerPrompt =
    arm === "busy"
      ? normalizeScratchPrompt(resolvedContent, capabilityAgent, {
          runId: input.runId,
        })
      : null;
  const steer =
    steerPrompt !== null
      ? await prepareBusyScratchSteer(tx, {
          runId: input.runId,
          assignmentId: lockedRun.executionAssignmentId,
          hostSessionId,
          client: execution.client,
          contentBlocks: scratchPromptContentBlocks(
            steerPrompt,
            orderedTurnAttachments,
            { useWorkspaceFileRef: isHostOwned },
          ) ?? [{ type: "text", text: steerPrompt }],
        })
      : null;
  const delivery: ScratchMessageDelivery =
    arm === "prompt"
      ? queuedAhead
        ? "queued"
        : "prompted"
      : steer
        ? "steered"
        : "queued";
  const { sequence } = await appendScratchMessage(tx, {
    id: messageId,
    runId: input.runId,
    role: "user",
    content: input.body.content,
    delivery,
    ...(steer ? { steerCommandId: steer.commandId } : {}),
    viaOperationId: input.viaOperationId,
    senderUserId: resolvedAmbient?.userId ?? actorUserId,
  });
  const now = new Date();
  const storedAttachments = storedAttachmentValues({
    metadataAttachments,
    uploadedAttachments,
    runId: input.runId,
    messageId,
  });

  if (storedAttachments.length > 0) {
    await assertRuntimeObjectsReferenceable(
      tx,
      uploadedObjectIds(storedAttachments),
    );
    await tx.insert(scratchAttachments).values(storedAttachments);
  }

  await finalizeScratchTurnCaptureTx({
    tx,
    runId: input.runId,
    messageId,
    actorUserId,
    requestId: input.body.requestId,
    requestDigest,
    manifestDigest,
    executionAssignmentId: lockedRun.executionAssignmentId,
    assignmentEpoch: execution.client.assignment.epoch,
    provisionalCaptureId,
    now,
  });

  const promptIntent = await applyCommittedMessageDeliveryTx({
    tx,
    input,
    resolvedContent,
    selectedSkills,
    messageId,
    sequence,
    delivery,
    arm,
    steer,
    execution,
    hostSessionId,
    capabilityAgent,
    projectId: lockedRun.projectId ?? null,
    resolvedAmbient,
    workspace,
    orderedTurnAttachments,
    isHostOwned,
    now,
  });

  await bind?.(messageId);
  await input.recordAccepted?.(tx, messageId, delivery);

  return {
    replayed: false as const,
    messageId,
    sequence,
    delivery,
    steer,
    promptIntent,
    queuedBehind: arm === "prompt" && delivery === "queued",
    hostSessionId,
    capabilityAgent,
    isLocalPackageAssistant: !runHasProject,
    uploadedAttachments,
    metadataAttachments,
    execution,
  };
}

async function abandonProvisionalScratchUpload(args: {
  db: ExecutionDb;
  runId: string;
  captureId: string;
  publicationToken: string;
  execution: ScratchExecution;
  executionHosts?: ExecutionHosts;
  reason: string;
  allowUnleasedStaged: boolean;
}): Promise<void> {
  const {
    db,
    runId,
    captureId,
    publicationToken,
    execution,
    executionHosts,
    reason,
    allowUnleasedStaged,
  } = args;

  try {
    if (allowUnleasedStaged) {
      const batches = await db.transaction(async (tx) => {
        await lockScratchRunRows(tx, runId);
        const [staged] = await tx
          .select({
            id: scratchTurnInputCaptures.id,
            executionAssignmentId:
              scratchTurnInputCaptures.executionAssignmentId,
          })
          .from(scratchTurnInputCaptures)
          .where(
            and(
              eq(scratchTurnInputCaptures.id, captureId),
              eq(scratchTurnInputCaptures.state, "staged"),
              isNull(scratchTurnInputCaptures.leaseToken),
            ),
          )
          .for("update");

        if (!staged) return [] as AbandonedProvisionalObjectBatch[];

        return retireScratchCapturesInTx(
          tx,
          runId,
          [staged],
          "abandoned",
          reason,
          new Date(),
        );
      });

      if (batches.length > 0) {
        await cleanupAbandonedProvisionalObjects(db, batches, {
          client: execution.client,
          executionHosts,
        });
      }

      return;
    }
    await abandonScratchTurnInputCapture(db, captureId, "abandoned", reason, {
      client: execution.client,
      executionHosts,
      expectedLeaseToken: publicationToken,
    });
  } catch (error) {
    log.warn(
      {
        runId,
        captureId,
        code: isMaisterError(error) ? error.code : "CRASH",
      },
      "scratch-message-upload-cleanup-deferred",
    );
  }
}

export async function appendScratchUserMessage(
  args: AppendScratchUserMessageArgs,
) {
  assertScratchMessageIdempotencyKeys({
    requestId: args.body.requestId,
    viaOperationId: args.viaOperationId,
  });

  const runRows = await args.db
    .select()
    .from(runs)
    .where(eq(runs.id, args.runId));
  const run = runRows[0];

  if (!run || run.runKind !== "scratch") {
    throw unavailableScratchRun();
  }

  const operatorUserId = run.projectId ? args.operatorUserId : undefined;
  const actorUserId = operatorUserId ?? (await requireActiveSession()).id;
  const authorizeMessage = async (db: ExecutionDb): Promise<void> => {
    if (!run.projectId) {
      return assertLocalPackageAssistantActor(
        run,
        actorUserId,
        { requireLock: true },
        db,
      );
    }

    const auth = await authorizeProjectScratchRun(
      db,
      args.runId,
      actorUserId,
      "operateScratchRun",
      operatorUserId ? undefined : { authMode: "session" },
    );

    if (operatorUserId && auth.createdByUserId !== operatorUserId) {
      throw unavailableScratchRun();
    }
  };

  await authorizeMessage(args.db);

  const preRows = await loadScratchRows(args.db, args.runId);
  const preIsHostOwned = preRows.workspace.ownershipKind === "host_owned";
  const preValidatedAttachments = validateScratchAttachments(
    args.body.attachments,
    {
      projectRepoPath: preRows.workspace.parentRepoPath,
      worktreePath: preRows.workspace.worktreePath,
    },
    { allowWorkspaceFileRef: preIsHostOwned },
  );
  const canonicalTurnItems = normalizeScratchTurnInputs({
    attachments: preValidatedAttachments,
    uploadedFiles: args.uploadedFiles,
  });
  const manifestDigest = computeScratchTurnManifestDigest(canonicalTurnItems);
  const requestDigest = computeScratchMessageRequestDigest({
    body: {
      content: args.body.content,
      attachments: preValidatedAttachments,
    },
    uploadedFiles: args.uploadedFiles,
  });
  const preReplay = await lookupMessageReplay({
    txOrDb: args.db,
    runId: args.runId,
    actorUserId,
    requestId: args.body.requestId,
    requestDigest,
  });

  if (preReplay) return preReplay;

  const preSession = await loadActiveRunSession(args.db, args.runId);
  const preArm = assertScratchMessageAdmissible(
    args.runId,
    preRows.run,
    preRows.scratch,
    preSession?.hostSessionId ?? null,
    args.acceptWhileBusy,
  );
  const execution = await scratchExecution(
    args.db,
    args.runId,
    args.executionHosts,
  );

  if (preRows.workspace.ownershipKind === "host_owned") {
    await assertHostOwnedMessageMediaSupport({
      db: args.db,
      execution,
      uploadedFiles: args.uploadedFiles,
      attachments: args.body.attachments,
    });
  }

  const messageId = args.messageId ?? randomUUID();
  let provisionalCaptureId: string | null = null;
  const publicationToken = randomUUID();
  const abandonProvisional = async (
    reason: string,
    allowUnleasedStaged = false,
  ): Promise<void> => {
    const captureId = provisionalCaptureId;

    if (!captureId) return;
    provisionalCaptureId = null;
    await abandonProvisionalScratchUpload({
      db: args.db,
      runId: args.runId,
      captureId,
      publicationToken,
      execution,
      executionHosts: args.executionHosts,
      reason,
      allowUnleasedStaged,
    });
  };

  let uploadedAttachments: ReturnType<typeof uploadedFileMetadata>[] = [];

  try {
    if (args.uploadedFiles.length > 0) {
      uploadedAttachments = await stageAndPublishProvisionalUploads({
        db: args.db,
        runId: args.runId,
        messageId,
        actorUserId,
        execution,
        executionHosts: args.executionHosts,
        workspaceId: preRows.workspaceId,
        canonicalTurnItems,
        publicationToken,
        setProvisionalCaptureId: (id) => {
          provisionalCaptureId = id;
        },
        abandonProvisional,
      });
    }

    if (args.onBeforeCommitAfterUpload) {
      await args.onBeforeCommitAfterUpload();
    }

    const resolvedAmbient =
      args.ambientContext ??
      (preArm === "prompt" && args.loadAmbientContext
        ? await args.loadAmbientContext({
            actorUserId,
            projectId: run.projectId ?? null,
            brainContext: run.brainContext ?? null,
            messageId,
          })
        : undefined);

    await prepareScratchPromptAuthoring(args.db, args.runId);

    const committed = await args.db.transaction((tx) =>
      commitScratchUserMessageTx({
        tx,
        input: args,
        messageId,
        actorUserId,
        authorizeMessage,
        requestDigest,
        manifestDigest,
        provisionalCaptureId,
        publicationToken,
        execution,
        uploadedAttachments,
        resolvedAmbient,
        runHasProject: Boolean(run.projectId),
      }),
    );

    if (committed.replayed) await abandonProvisional("replayed");

    return committed;
  } catch (error) {
    const reason =
      isMaisterError(error) && typeof error.details?.reason === "string"
        ? error.details.reason
        : isMaisterError(error)
          ? error.code
          : "abandoned";

    await abandonProvisional(reason);
    throw error;
  }
}

export async function sendScratchUserMessage(args: {
  onPromptCommitted?: () => void;
  expectedTurnId?: string;
  reserveMessage?: ReserveMessage;
  runId: string;
  body: ScratchMessageInput;
  uploadedFiles?: readonly ScratchUploadedFileInput[];
  executionHosts?: ExecutionHosts;
  operatorUserId?: string;
  viaOperationId?: string;
  recordAccepted?: (
    tx: ExecutionDb,
    messageId: string,
    delivery: ScratchMessageDelivery,
  ) => Promise<void>;
  onBeforeCommitAfterUpload?: () => Promise<void>;
}): Promise<ScratchMessageResponse> {
  const db = getDb();
  const messageId = randomUUID();
  const appended = await appendScratchUserMessage({
    messageId,
    loadAmbientContext: async ({
      actorUserId,
      projectId,
      brainContext,
      messageId: resolvedMessageId,
    }) => {
      const projectSlug = projectId
        ? ((
            await db
              .select({ slug: projects.slug })
              .from(projects)
              .where(eq(projects.id, projectId))
          )[0]?.slug ?? null)
        : null;
      const ambientBundle = await assembleScratchAmbientContext({
        db,
        runId: args.runId,
        projectId,
        projectSlug,
        brainContext,
        userId: actorUserId,
        queryText: args.body.content,
        scratchMessageId: resolvedMessageId,
        scratchTurnSeq: 0,
        persistSnapshot: false,
      });

      return { userId: actorUserId, bundle: ambientBundle };
    },
    preparePrompt: ({
      messageId: resolvedMessageId,
      sequence,
      resolvedContent,
      capabilityAgent,
      ambientPromptBlock,
      attachments,
      skillsPrompt,
      useWorkspaceFileRef,
    }) => {
      const prompt = assembleScratchTurnPrompt({
        rawPrompt: resolvedContent,
        capabilityAgent,
        runId: args.runId,
        skillsPrompt,
        ambientPromptBlock,
      });

      return {
        owner: { variant: "message", messageId: resolvedMessageId, sequence },
        payload: {
          stepId: scratchStepId(),
          prompt,
          contentBlocks: scratchPromptContentBlocks(prompt, attachments, {
            useWorkspaceFileRef,
          }),
        },
      };
    },
    db,
    runId: args.runId,
    body: args.body,
    uploadedFiles: args.uploadedFiles ?? [],
    executionHosts: args.executionHosts,
    acceptWhileBusy: true,
    operatorUserId: args.operatorUserId,
    viaOperationId: args.viaOperationId,
    expectedTurnId: args.expectedTurnId,
    reserveMessage: args.reserveMessage,
    recordAccepted: args.recordAccepted,
    onBeforeCommitAfterUpload: args.onBeforeCommitAfterUpload,
  });

  if (appended.replayed) {
    return messageResponse({
      messageId: appended.messageId,
      sequence: appended.sequence,
      dialogStatus: await readScratchDialogStatus(db, args.runId),
      delivery: appended.delivery,
    });
  }

  if (appended.delivery === "prompted") args.onPromptCommitted?.();
  if (appended.delivery !== "prompted") {
    const delivery = appended.steer
      ? await deliverBusyScratchSteer(
          db,
          args.runId,
          appended.messageId,
          appended.steer,
          args.executionHosts,
        )
      : appended.delivery;

    if (!appended.steer && appended.queuedBehind)
      wakeQueuedScratchDispatch(db, args.runId, args.executionHosts);

    return messageResponse({
      messageId: appended.messageId,
      sequence: appended.sequence,
      dialogStatus: await readScratchDialogStatus(db, args.runId),
      delivery,
    });
  }

  try {
    if (!appended.promptIntent)
      throw new MaisterError(
        "CONFLICT",
        "prompted scratch message has no frozen intent",
      );
    const promptResult = await sendScratchPromptAndProjectEvents({
      runId: args.runId,
      sessionId: appended.hostSessionId,
      ...appended.promptIntent.payload,
      execution: appended.execution,
      owner: scratchOwnerFromIntent(appended.promptIntent),
    });
    const dialogStatus = await readScratchDialogStatus(db, args.runId);

    return messageResponse({
      messageId: appended.messageId,
      sequence: appended.sequence,
      dialogStatus,
      stopReason: promptResult.stopReason,
      delivery: "prompted",
    });
  } catch (err) {
    const { requeued } = await failScratchMessageTurn({
      db,
      runId: args.runId,
      messageId: appended.messageId,
      hostSessionId: appended.hostSessionId,
      isLocalPackageAssistant: appended.isLocalPackageAssistant,
      executionHosts: args.executionHosts,
      err,
    });

    if (requeued)
      return messageResponse({
        messageId: appended.messageId,
        sequence: appended.sequence,
        dialogStatus: await readScratchDialogStatus(db, args.runId),
        delivery: "queued",
      });
    throw err;
  }
}
