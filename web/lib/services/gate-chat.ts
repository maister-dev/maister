import "server-only";

import type { ExecutionAssignment, Run } from "@/lib/db/schema";
import type { ActiveRunSession } from "@/lib/runs/active-run-session";

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { and, asc, eq, lt, sql } from "drizzle-orm";
import pino from "pino";

import {
  mergeRunnerAdapterLaunch,
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { getDb } from "@/lib/db/client";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { assertNativeRunKnowledgeInputs } from "@/lib/brain/knowledge-execution-access";
import { usesStructuredKnowledgeContext } from "@/lib/run-results/contract";
import * as schemaModule from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  prepareHostGateChat,
  releaseGateChatRollback,
  rollbackHostGateChat,
} from "@/lib/execution-host/gate-chat-workspace";
import { FlowWorkloadContinuationPending } from "@/lib/flows/addressed-workload";
import {
  captureCheckpoint,
  checkpointRefName,
} from "@/lib/flows/graph/workspace-checkpoint";
import {
  failGateChatTurn,
  senseAndRestore,
} from "@/lib/services/gate-chat-turn-completion";
import {
  admitGateChatPrompt,
  loadAppliedGateChatReply,
  reconcileOwnedGateChatTurn,
  waitForGateChatPrompt,
} from "@/lib/services/gate-chat-prompt-owner";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import {
  bumpKeepalive,
  markResumed,
  rollbackResumedRun,
} from "@/lib/runs/state-transitions";
import {
  type PromptResult,
  type SupervisorEvent,
  type SupervisorSessionRecord,
} from "@/lib/execution-host";
import {
  createExecutionHosts,
  isFencedError,
  type BoundClient,
  type ExecutionHosts,
  type HostAdminClient,
} from "@/lib/execution-host";
import { isUniqueViolation } from "@/lib/db/pg-error";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import {
  lockCurrentSessionAssignment,
  staleSessionBinding,
} from "@/lib/execution-host/session-binding";
import {
  insertDialogueAttachments,
  listDialogueAttachmentsByOwners,
  materializeDialogueAttachmentsToHost,
  toDialogueAttachmentSummaries,
  type DialogueAttachmentSummary,
  type ValidatedDialogueImage,
} from "@/lib/attachments/dialogue-attachments";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import { lockGateChatCreateOwner } from "@/lib/services/gate-chat-create-owner";

// FIXME(any): dual drizzle-orm peer-dep variants.
const {
  executionCommands,
  gateChatMessages,
  gateChatTurns,
  hitlRequests,
  runSessions,
  runs,
  workspaces,
} = schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const log = pino({
  name: "gate-chat",
  level: process.env.LOG_LEVEL ?? "info",
});

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;

// The coordinator lease must outlive the bounded supervisor handoff and leave
// enough recovery room for the post-prompt transcript write. It is deliberately
// server-owned: clients cannot extend an in-flight turn by retrying requests.
export const GATE_CHAT_TURN_LEASE_MS = 180_000;

// Recovery runs outside the request that owned the prompt. Its lease prevents a
// second web process from restoring the same workspace while the first recovery
// is still bounded by supervisor cancellation and the L3 git probe.
const GATE_CHAT_RECOVERY_LEASE_MS = 15 * 60_000;
const GATE_CHAT_RECOVERY_BATCH_SIZE = 50;

type GateChatTurnState = "pending" | "completed" | "failed" | "aborted";

type GateChatTurnRow = {
  id: string;
  state: GateChatTurnState;
  leaseExpiresAt: Date | null;
};

type GateChatTurnDeadline = {
  clear: () => void;
  expired: () => boolean;
};

// M30 (ADR-078 L1): the instruct layer — server-side constant prepended to
// every chat prompt, never user text. L2/L3 back it up.
export const GATE_CHAT_READONLY_PREAMBLE =
  "You are answering a reviewer's question at a review pause. This is a " +
  "READ-ONLY Q&A turn: do NOT modify, create, move, or delete any file in " +
  "the workspace, do not run commands that write, and do not commit. " +
  "Reading files to ground your answer is fine.\n\n";

// M30 (ADR-078 DD4): server-derived stepId marker — dash, never a colon
// (supervisor SAFE_PATH_SEGMENT); also names the per-step log file.
export function gateChatStepId(hitlRequestId: string): string {
  return `gate-chat-${hitlRequestId}`;
}

// A concurrent turn at the same pause raced this one onto the same
// UNIQUE(hitl_request_id, seq) slot. Surface it as CONFLICT instead of leaking
// the raw Postgres 23505 — the loser re-asks once the transcript settles.
function rethrowSeqConflict(err: unknown): never {
  if (isUniqueViolation(err)) {
    throw new MaisterError(
      "CONFLICT",
      "concurrent gate-chat turn in progress for this pause — retry once it settles",
      { cause: err instanceof Error ? err : undefined },
    );
  }

  throw err;
}

// M30 (ADR-078 DD2): session-presence-driven, answer-only availability.
export function gateChatAvailability(input: {
  runStatus: string;
  hitlKind: string | null;
  hitlResponse?: unknown;
  hitlRespondedAt: Date | null;
  acpSessionId: string | null;
}): { available: boolean; reason?: string } {
  if (
    input.runStatus !== "NeedsInput" &&
    input.runStatus !== "NeedsInputIdle"
  ) {
    return {
      available: false,
      reason: `run not paused at a gate (status=${input.runStatus})`,
    };
  }
  if (input.hitlKind !== "human" && input.hitlKind !== "form") {
    return {
      available: false,
      reason: `chat is available at human/form pauses only (kind=${input.hitlKind ?? "none"})`,
    };
  }
  if (input.hitlRespondedAt !== null) {
    return { available: false, reason: "the pause already resolved" };
  }
  if (input.hitlResponse !== null && input.hitlResponse !== undefined) {
    return {
      available: false,
      reason: "the pause response is being delivered",
    };
  }
  if (!input.acpSessionId) {
    return {
      available: false,
      reason: "no agent session to ask — the run has no resumable session",
    };
  }

  return { available: true };
}

function turnLeaseExpiresAt(now: Date): Date {
  return new Date(now.getTime() + GATE_CHAT_TURN_LEASE_MS);
}

function recoveryLeaseExpiresAt(now: Date): Date {
  return new Date(now.getTime() + GATE_CHAT_RECOVERY_LEASE_MS);
}

function armGateChatTurnDeadline(args: {
  client: BoundClient;
  hitlRequestId: string;
  runId: string;
  sessionId: string;
  leaseExpiresAt: Date;
}): GateChatTurnDeadline {
  const delayMs = Math.max(0, args.leaseExpiresAt.getTime() - Date.now());
  let leaseExpired = false;
  const timer = setTimeout(() => {
    leaseExpired = true;
    void args.client
      .cancelPrompt(args.sessionId)
      .then(({ cancelled }) => {
        log.warn(
          {
            runId: args.runId,
            hitlRequestId: args.hitlRequestId,
            sessionId: args.sessionId,
            cancelled,
          },
          "[FIX:gate-chat-lease] cancellation requested after lease expiry",
        );
      })
      .catch((err: unknown) => {
        log.error(
          {
            runId: args.runId,
            hitlRequestId: args.hitlRequestId,
            sessionId: args.sessionId,
            err: err instanceof Error ? err.message : String(err),
          },
          "[FIX:gate-chat-lease] cancellation request failed",
        );
      });
  }, delayMs);

  timer.unref?.();

  return {
    clear: () => clearTimeout(timer),
    expired: () => leaseExpired,
  };
}

// This helper is intentionally called while the HITL row is already locked.
// Both response claim and chat admission take locks hitl_request → turn, which
// keeps a response fenced from the ACP prompt without retaining a transaction
// across the prompt or its mandatory L3 restore. Expired rows stay fenced until
// reconcile owns their cancellation and restore; lease expiry is never a claim
// permission by itself.
export async function requireNoLiveGateChatTurn(
  tx: Db,
  hitlRequestId: string,
): Promise<void> {
  const [workspaceDecision] = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .innerJoin(hitlRequests, eq(hitlRequests.runId, workspaces.runId))
    .where(
      and(
        eq(hitlRequests.id, hitlRequestId),
        sql`${workspaces.gitRecoveryClaim}->'recovery'->>'claimId'=${hitlRequestId}`,
      ),
    )
    .limit(1);
  if (workspaceDecision)
    throw new MaisterError(
      "CONFLICT",
      "A review workspace operation is still pending",
    );
  const rows = (await tx
    .select({
      id: gateChatTurns.id,
      state: gateChatTurns.state,
      leaseExpiresAt: gateChatTurns.leaseExpiresAt,
    })
    .from(gateChatTurns)
    .where(
      and(
        eq(gateChatTurns.hitlRequestId, hitlRequestId),
        eq(gateChatTurns.state, "pending"),
      ),
    )
    .for("update")) as GateChatTurnRow[];

  if (rows[0]) {
    throw new MaisterError(
      "PRECONDITION",
      "a gate-chat turn is still in progress; retry after it completes",
    );
  }
}

// Preview is deliberately read-only: it neither expires nor mutates a chat
// coordinator. It rejects every active coordinator because a preview that
// cannot be confirmed would be misleading to the reviewer.
export async function assertNoActiveGateChatTurn(
  db: Db,
  hitlRequestId: string,
): Promise<void> {
  const [workspaceDecision] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .innerJoin(hitlRequests, eq(hitlRequests.runId, workspaces.runId))
    .where(
      and(
        eq(hitlRequests.id, hitlRequestId),
        sql`${workspaces.gitRecoveryClaim}->'recovery'->>'claimId'=${hitlRequestId}`,
      ),
    )
    .limit(1);
  if (workspaceDecision) {
    throw new MaisterError(
      "CONFLICT",
      "A review workspace operation is still pending",
      { details: { reason: "review_workspace_dirty" } },
    );
  }
  const rows = (await db
    .select({ id: gateChatTurns.id })
    .from(gateChatTurns)
    .where(
      and(
        eq(gateChatTurns.hitlRequestId, hitlRequestId),
        eq(gateChatTurns.state, "pending"),
      ),
    )
    .limit(1)) as Array<{ id: string }>;

  if (rows[0]) {
    throw new MaisterError(
      "PRECONDITION",
      "a gate-chat turn is still in progress; retry after it completes",
    );
  }
}

// ADR-166: the chat turn rides the client bound to the run's assignment — the
// live driver's epoch on a NeedsInput run, a fresh `gate_chat` generation on
// an idle one (D2). Host-scoped reads (session list, stream) go through the
// admin client.

type ExpiredGateChatCandidate = {
  id: string;
  runId: string;
  hitlRequestId: string;
};

type ClaimedGateChatRecovery = ExpiredGateChatCandidate & {
  worktreePath: string | null;
  baselineRef: string;
  recoveryLeaseExpiresAt: Date;
};

async function claimExpiredGateChatRecovery(args: {
  db: Db;
  candidate: ExpiredGateChatCandidate;
  now: Date;
}): Promise<ClaimedGateChatRecovery | null> {
  return await args.db.transaction(async (tx: Db) => {
    // Expiry needs only HITL -> turn; it never acquires the Run afterwards.
    const hitlRows = await tx
      .select({ id: hitlRequests.id })
      .from(hitlRequests)
      .where(eq(hitlRequests.id, args.candidate.hitlRequestId))
      .for("update");

    if (!hitlRows[0]) return null;

    const turnRows = await tx
      .select({
        id: gateChatTurns.id,
        state: gateChatTurns.state,
        leaseExpiresAt: gateChatTurns.leaseExpiresAt,
      })
      .from(gateChatTurns)
      .where(eq(gateChatTurns.id, args.candidate.id))
      .for("update");
    const turn = turnRows[0] as GateChatTurnRow | undefined;

    if (
      !turn ||
      turn.state !== "pending" ||
      turn.leaseExpiresAt === null ||
      turn.leaseExpiresAt.getTime() >= args.now.getTime()
    ) {
      return null;
    }
    const [pendingCreate] = await tx
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, args.candidate.runId),
          eq(executionCommands.kind, "session.create"),
          sql`${executionCommands.createIntent}->'owner'->>'variant' = 'gate_chat'`,
          sql`${executionCommands.createIntent}->'owner'->>'turnId' = ${turn.id}`,
          sql`not exists (select 1 from execution_commands prompt
          where prompt.run_id = ${args.candidate.runId}
            and prompt.kind = 'session.prompt'
            and prompt.owner_kind = 'gate_chat'
            and prompt.owner_ref->>'turnId' = ${turn.id})`,
        ),
      )
      .limit(1);

    if (pendingCreate) return null;

    const workspaceRows = await tx
      .select({
        worktreePath: workspaces.worktreePath,
        ownershipKind: workspaces.ownershipKind,
        removedAt: workspaces.removedAt,
      })
      .from(workspaces)
      .where(eq(workspaces.runId, args.candidate.runId))
      .limit(1);
    const workspace = workspaceRows[0];

    if (
      !workspace ||
      (!workspace.worktreePath && workspace.ownershipKind !== "host_owned") ||
      workspace.removedAt !== null
    ) {
      throw new MaisterError(
        "CHECKPOINT",
        `gate-chat recovery cannot restore workspace for run ${args.candidate.runId}`,
      );
    }

    const recoveryLease = recoveryLeaseExpiresAt(args.now);

    await tx
      .update(gateChatTurns)
      .set({ leaseExpiresAt: recoveryLease })
      .where(
        and(
          eq(gateChatTurns.id, turn.id),
          eq(gateChatTurns.state, "pending"),
          eq(gateChatTurns.leaseExpiresAt, turn.leaseExpiresAt),
        ),
      );

    return {
      ...args.candidate,
      worktreePath:
        workspace.ownershipKind === "host_owned"
          ? null
          : workspace.worktreePath,
      baselineRef: checkpointRefName(
        "chat-checkpoints",
        args.candidate.runId,
        args.candidate.hitlRequestId,
      ),
      recoveryLeaseExpiresAt: recoveryLease,
    };
  });
}

async function completeExpiredGateChatRecovery(args: {
  db: Db;
  recovery: ClaimedGateChatRecovery;
}): Promise<boolean> {
  return await args.db.transaction(async (tx: Db) => {
    // The response path locks this row first. Retain that order before taking
    // the turn lock so recovery never deadlocks with a concurrent claim.
    const hitlRows = await tx
      .select({ id: hitlRequests.id })
      .from(hitlRequests)
      .where(eq(hitlRequests.id, args.recovery.hitlRequestId))
      .for("update");

    if (!hitlRows[0]) return false;

    const turnRows = await tx
      .select({
        id: gateChatTurns.id,
        state: gateChatTurns.state,
        leaseExpiresAt: gateChatTurns.leaseExpiresAt,
      })
      .from(gateChatTurns)
      .where(eq(gateChatTurns.id, args.recovery.id))
      .for("update");
    const turn = turnRows[0] as GateChatTurnRow | undefined;

    if (
      !turn ||
      turn.state !== "pending" ||
      turn.leaseExpiresAt?.getTime() !==
        args.recovery.recoveryLeaseExpiresAt.getTime()
    ) {
      return false;
    }

    if (args.recovery.worktreePath === null)
      await releaseGateChatRollback(tx, { ...args.recovery, turnId: turn.id });
    await tx
      .update(gateChatTurns)
      .set({
        state: "aborted",
        leaseExpiresAt: null,
        completedAt: new Date(),
        errorCode: "LEASE_EXPIRED",
      })
      .where(eq(gateChatTurns.id, turn.id));

    return true;
  });
}

// Process death clears the in-memory deadline, not the database coordinator.
/** Resume only turns with a durable create owner; an absent model command is
 * not permission to discard the accepted reviewer request or restore its tree. */
async function recoverPendingGateChatCreates(
  db: Db,
  hosts: ExecutionHosts,
): Promise<
  Readonly<{ protectedTurnIds: ReadonlySet<string>; completed: number }>
> {
  const rows = await db
    .select({
      turn: gateChatTurns,
      userMessage: gateChatMessages,
      run: runs,
      session: runSessions,
      commandId: executionCommands.id,
    })
    .from(gateChatTurns)
    .innerJoin(
      gateChatMessages,
      eq(gateChatMessages.id, gateChatTurns.userMessageId),
    )
    .innerJoin(runs, eq(runs.id, gateChatTurns.runId))
    .innerJoin(
      executionCommands,
      and(
        eq(executionCommands.runId, gateChatTurns.runId),
        eq(executionCommands.kind, "session.create"),
        sql`${executionCommands.createIntent}->'owner'->>'variant' = 'gate_chat'`,
        sql`${executionCommands.createIntent}->'owner'->>'turnId' = ${gateChatTurns.id}`,
      ),
    )
    .innerJoin(
      runSessions,
      sql`${runSessions.runId} = ${gateChatTurns.runId}
        and ${runSessions.sessionName} = ${executionCommands.payload}->>'sessionName'
        and ${runSessions.runnerSnapshot} is not null
        and (
          ${runSessions.acpSessionId} = ${executionCommands.payload}->>'resumeSessionId'
          or (${runSessions.hostSessionId} = ${executionCommands.result}->>'sessionId'
            and ${runSessions.acpSessionId} = ${executionCommands.result}->>'acpSessionId')
        )`,
    )
    .where(
      and(
        eq(gateChatTurns.state, "pending"),
        sql`not exists (select 1 from execution_commands prompt
        where prompt.run_id = ${gateChatTurns.runId}
          and prompt.kind = 'session.prompt'
          and prompt.owner_kind = 'gate_chat'
          and prompt.owner_ref->>'turnId' = ${gateChatTurns.id})`,
      ),
    )
    .orderBy(asc(gateChatTurns.createdAt))
    .limit(GATE_CHAT_RECOVERY_BATCH_SIZE);
  const protectedTurnIds = new Set<string>();
  let completed = 0;

  for (const row of rows) {
    if (protectedTurnIds.has(row.turn.id)) continue;
    protectedTurnIds.add(row.turn.id);
    if (!row.turn.leaseExpiresAt) continue;
    try {
      const leaseExpiresAt = turnLeaseExpiresAt(new Date());
      const renewed = await db
        .update(gateChatTurns)
        .set({ leaseExpiresAt })
        .where(
          and(
            eq(gateChatTurns.id, row.turn.id),
            eq(gateChatTurns.state, "pending"),
          ),
        )
        .returning({ id: gateChatTurns.id });

      if (renewed.length === 0) continue;
      await driveGateChatTurn({
        runId: row.run.id,
        hitlRequestId: row.turn.hitlRequestId,
        message: row.userMessage.body,
        db,
        hosts,
        runStatus: row.run.status,
        source: { ...row.run, authorUserId: row.userMessage.authorUserId },
        activeSession: row.session,
        admitted: {
          turnId: row.turn.id,
          leaseExpiresAt,
          userMessage: {
            ...row.userMessage,
            role: "user",
            mutationReverted: false,
          },
        },
        createCommandId: row.commandId,
      });
      completed += 1;
    } catch (error) {
      log.warn(
        {
          runId: row.run.id,
          turnId: row.turn.id,
          commandId: row.commandId,
          reason: error instanceof MaisterError ? error.details?.reason : null,
          errorType: error instanceof Error ? error.name : typeof error,
        },
        "gate-chat owned create recovery deferred",
      );
    }
  }

  return { protectedTurnIds, completed };
}

// Reconcile owns this durable recovery: claim the expired turn by extending its
// fence, cancel any still-live supervisor prompt, run L3 restore, and only then
// release response admission by terminalizing it. A failed cancellation or
// restore intentionally leaves the turn pending for the next recovery lease.
export async function recoverExpiredGateChatTurns(args: {
  db?: Db;
  sessions: SupervisorSessionRecord[];
  executionHosts?: ExecutionHosts;
  now?: () => Date;
}): Promise<number> {
  const d = args.db ?? getDb();
  const hosts = args.executionHosts ?? createExecutionHosts({ db: d });
  const now = args.now ?? (() => new Date());
  const observedAt = now();
  const recoverySignal = new AbortController().signal;
  const createRecovery = await recoverPendingGateChatCreates(d, hosts);
  const candidates = (await d
    .select({
      id: gateChatTurns.id,
      runId: gateChatTurns.runId,
      hitlRequestId: gateChatTurns.hitlRequestId,
    })
    .from(gateChatTurns)
    .where(
      and(
        eq(gateChatTurns.state, "pending"),
        lt(gateChatTurns.leaseExpiresAt, observedAt),
      ),
    )
    .orderBy(asc(gateChatTurns.leaseExpiresAt))
    .limit(GATE_CHAT_RECOVERY_BATCH_SIZE)) as ExpiredGateChatCandidate[];
  let recovered = createRecovery.completed;

  for (const candidate of candidates) {
    if (createRecovery.protectedTurnIds.has(candidate.id)) continue;
    let claim: ClaimedGateChatRecovery | null;

    try {
      claim = await claimExpiredGateChatRecovery({
        db: d,
        candidate,
        // Claim time, not scan time: a bounded batch is processed serially,
        // so a later turn must receive a full recovery lease of its own.
        now: now(),
      });
    } catch (err) {
      log.error(
        {
          runId: candidate.runId,
          hitlRequestId: candidate.hitlRequestId,
          turnId: candidate.id,
          err: err instanceof Error ? err.message : String(err),
        },
        "[FIX:gate-chat-recovery] could not claim expired turn; response remains fenced",
      );
      continue;
    }

    if (!claim) continue;

    try {
      const records = await hosts.inventoryForRun(claim.runId);
      const liveSession = records.find((session) => session.status === "live");

      // D2: reconcile this turn's own command evidence BEFORE treating an
      // expired lease as a failure. A completed turn lands its reply here.
      const reconciled = await reconcileOwnedGateChatTurn(
        d,
        claim.id,
        recoverySignal,
      );

      if (reconciled === "applied") {
        recovered += 1;
        log.info(
          {
            runId: claim.runId,
            hitlRequestId: claim.hitlRequestId,
            turnId: claim.id,
          },
          "[FIX:gate-chat-recovery] expired lease resolved from durable command evidence",
        );
        continue;
      }
      if (reconciled === "deferred_terminal") {
        log.warn(
          {
            runId: claim.runId,
            hitlRequestId: claim.hitlRequestId,
            turnId: claim.id,
          },
          "[FIX:gate-chat-recovery] terminal prompt owner deferred; keeping turn pending for retry",
        );
        continue;
      }
      const cancellation = liveSession
        ? await (
            await hosts.forRun(claim.runId, { teardown: true })
          ).cancelPrompt(liveSession.sessionId)
        : null;
      const sensed =
        claim.worktreePath === null
          ? await rollbackHostGateChat(d, { ...claim, turnId: claim.id })
          : await senseAndRestore({
              worktreePath: claim.worktreePath,
              baselineRef: claim.baselineRef,
            });
      const terminalized = await completeExpiredGateChatRecovery({
        db: d,
        recovery: claim,
      });

      if (!terminalized) {
        log.warn(
          {
            runId: claim.runId,
            hitlRequestId: claim.hitlRequestId,
            turnId: claim.id,
          },
          "[FIX:gate-chat-recovery] expired turn changed while restoring; fence remains owned elsewhere",
        );
        continue;
      }

      recovered += 1;
      log.warn(
        {
          runId: claim.runId,
          hitlRequestId: claim.hitlRequestId,
          turnId: claim.id,
          sessionId: liveSession?.sessionId ?? null,
          cancelled: cancellation?.cancelled ?? false,
          reverted: sensed.reverted,
        },
        "[FIX:gate-chat-recovery] expired turn cancelled, restored, and terminalized",
      );
    } catch (err) {
      log.error(
        {
          runId: claim.runId,
          hitlRequestId: claim.hitlRequestId,
          turnId: claim.id,
          err: err instanceof Error ? err.message : String(err),
        },
        "[FIX:gate-chat-recovery] cancellation or restore failed; response remains fenced",
      );
    }
  }

  return recovered;
}

export interface GateChatMessageView {
  id: string;
  role: "user" | "agent";
  authorLabel: string;
  body: string;
  seq: number;
  mutationReverted: boolean;
  createdAt: Date;
  attachments?: DialogueAttachmentSummary[];
}

function buildGateChatAttachmentUrls(runId: string, hitlRequestId: string) {
  return (id: string) => ({
    previewUrl: `/api/runs/${runId}/hitl/${hitlRequestId}/chat/attachments/${id}`,
    downloadUrl: `/api/runs/${runId}/hitl/${hitlRequestId}/chat/attachments/${id}?view=original`,
  });
}

export async function listGateChatMessages(args: {
  runId: string;
  hitlRequestId: string;
  db?: Db;
}): Promise<GateChatMessageView[]> {
  const d = args.db ?? getDb();

  const rows = (await d
    .select({
      id: gateChatMessages.id,
      role: gateChatMessages.role,
      authorLabel: gateChatMessages.authorLabel,
      body: gateChatMessages.body,
      seq: gateChatMessages.seq,
      mutationReverted: gateChatMessages.mutationReverted,
      createdAt: gateChatMessages.createdAt,
    })
    .from(gateChatMessages)
    .where(
      and(
        eq(gateChatMessages.runId, args.runId),
        eq(gateChatMessages.hitlRequestId, args.hitlRequestId),
      ),
    )
    .orderBy(gateChatMessages.seq)) as GateChatMessageView[];

  if (rows.length === 0) return rows;

  const byOwner = await listDialogueAttachmentsByOwners(d, {
    ownerKind: "gate_chat_message",
    gateChatMessageIds: rows.map((row) => row.id),
  });
  const buildUrls = buildGateChatAttachmentUrls(args.runId, args.hitlRequestId);

  return rows.map((row) => ({
    ...row,
    attachments: toDialogueAttachmentSummaries(byOwner.get(row.id), buildUrls),
  }));
}

export interface SendGateChatTurnResult {
  userMessage: GateChatMessageView;
  agentMessage: GateChatMessageView & { mutationReverted: boolean };
  resumed: boolean;
}

// The local ref is created before writing the transcript. Host-owned workspaces
// require a durable turn fence before retiring the live session and sealing the
// baseline. Neither path admits a prompt until the baseline is verified.
async function ensureLocalGateChatBaseline(
  worktreePath: string | null,
  args: { runId: string; hitlRequestId: string },
): Promise<void> {
  if (!worktreePath) {
    throw new MaisterError(
      "PRECONDITION",
      "Gate chat requires a workspace with local checkpoint support",
      { details: { reason: "workspace_protocol_unsupported" } },
    );
  }

  // (2) L3 baseline — ONE per pause, anchored to the FIRST turn, reused on
  // every later turn. Fail-closed: capture/verify failure refuses the turn.
  const baselineRef = checkpointRefName(
    "chat-checkpoints",
    args.runId,
    args.hitlRequestId,
  );
  const baselineExists = await execFileAsync(
    "git",
    ["-C", worktreePath, "rev-parse", "--verify", `${baselineRef}^{commit}`],
    { timeout: GIT_TIMEOUT_MS },
  ).then(
    () => true,
    () => false,
  );

  if (!baselineExists) {
    try {
      await captureCheckpoint({
        worktreePath,
        namespace: "chat-checkpoints",
        runId: args.runId,
        id: args.hitlRequestId,
      });
    } catch (err) {
      throw new MaisterError(
        "CHECKPOINT",
        `gate-chat refused — the L3 neutrality baseline cannot be captured: ${
          err instanceof Error ? err.message : String(err)
        }`,
        { cause: err instanceof Error ? err : undefined },
      );
    }
  }
}

export async function sendGateChatTurn(args: {
  runId: string;
  hitlRequestId: string;
  message: string;
  attachments?: readonly ValidatedDialogueImage[];
  actorUserId?: string | null;
  actorLabel?: string;
  db?: Db;
  executionHosts?: ExecutionHosts;
}): Promise<SendGateChatTurnResult> {
  const d = args.db ?? getDb();
  const hosts = args.executionHosts ?? createExecutionHosts({ db: d });
  const attachments = args.attachments ?? [];

  if (
    typeof args.message !== "string" ||
    (args.message.trim() === "" && attachments.length === 0)
  ) {
    throw new MaisterError("CONFIG", "chat message must be a non-empty string");
  }
  if (attachments.length > 0 && !args.actorUserId) {
    throw new MaisterError(
      "UNAUTHORIZED",
      "gate-chat attachments require an authenticated actor",
    );
  }

  const [runRows, hitlRows, workspaceRows] = await Promise.all([
    d.select().from(runs).where(eq(runs.id, args.runId)),
    d
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.id, args.hitlRequestId)),
    d.select().from(workspaces).where(eq(workspaces.runId, args.runId)),
  ]);
  const baseRun = runRows[0];
  const hitl = hitlRows[0];
  const workspace = workspaceRows[0];

  if (!baseRun) {
    throw new MaisterError("PRECONDITION", `run not found: ${args.runId}`);
  }

  // M42 (ADR-114): the resume handle + runner snapshot come from the run's
  // ACTIVE session (run_sessions), not the dropped runs columns. A multi-session
  // run delivers the turn to the active (paused) session.
  const activeSession = await loadActiveRunSession(d, args.runId);
  const activeAcpSessionId = activeSession?.acpSessionId ?? null;

  // X-IDENT: both ids are url-params; the hitl row must belong to the run.
  if (!hitl || hitl.runId !== args.runId) {
    throw new MaisterError(
      "PRECONDITION",
      `hitl request ${args.hitlRequestId} not found for run ${args.runId}`,
    );
  }
  const nativeContext = usesStructuredKnowledgeContext(baseRun);

  if (nativeContext) {
    if (!args.actorUserId)
      throw new MaisterError(
        "UNAUTHORIZED",
        "Native gate chat requires its current human recipient",
      );
    await assertRunKnowledgeDisclosure(
      d,
      { kind: "user", userId: args.actorUserId },
      args.runId,
    );
    await assertNativeRunKnowledgeInputs(d, args.runId);
  }

  const availability = gateChatAvailability({
    runStatus: baseRun.status,
    hitlKind: hitl.kind,
    hitlResponse: hitl.response,
    hitlRespondedAt: hitl.respondedAt,
    acpSessionId: activeAcpSessionId,
  });

  if (!availability.available) {
    throw new MaisterError(
      "PRECONDITION",
      `gate-chat unavailable: ${availability.reason}`,
    );
  }
  if (!activeSession?.runnerSnapshot) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Gate chat requires an active logical session with a runner snapshot",
      {
        details: { runId: args.runId, sessionName: activeSession?.sessionName },
      },
    );
  }
  if (!workspace || workspace.removedAt) {
    throw new MaisterError(
      "PRECONDITION",
      `workspace missing/removed for run ${args.runId}`,
    );
  }
  const hostOwned = workspace.ownershipKind === "host_owned";
  if (hostOwned && !args.actorUserId)
    throw new MaisterError("UNAUTHORIZED", "Gate chat requires a reviewer");
  if (!hostOwned)
    await ensureLocalGateChatBaseline(workspace.worktreePath, args);

  // Admission locks the exact HITL row shared with response claim, then persists the
  // user transcript row and its pending coordinator together. Nothing below
  // this point holds a database transaction across ACP.
  const userLabel = args.actorLabel ?? "user";
  let admitted: {
    turnId: string;
    nodeId: string;
    gateAttempt: number;
    leaseExpiresAt: Date;
    userMessage: GateChatMessageView;
  };

  try {
    admitted = await d.transaction(async (tx: Db) => {
      const lockedRunRows = await tx
        .select()
        .from(runs)
        .where(eq(runs.id, args.runId))
        .for("update");
      const lockedRun = lockedRunRows[0];
      const lockedHitlRows = await tx
        .select()
        .from(hitlRequests)
        .where(eq(hitlRequests.id, args.hitlRequestId))
        .for("update");
      const lockedHitl = lockedHitlRows[0];

      if (!lockedRun || !lockedHitl || lockedHitl.runId !== args.runId) {
        throw new MaisterError(
          "PRECONDITION",
          "gate-chat source is no longer available",
        );
      }

      const lockedAvailability = gateChatAvailability({
        runStatus: lockedRun.status,
        hitlKind: lockedHitl.kind,
        hitlResponse: lockedHitl.response,
        hitlRespondedAt: lockedHitl.respondedAt,
        acpSessionId: activeAcpSessionId,
      });

      if (!lockedAvailability.available) {
        throw new MaisterError(
          "PRECONDITION",
          `gate-chat unavailable: ${lockedAvailability.reason}`,
        );
      }

      await requireNoLiveGateChatTurn(tx, args.hitlRequestId);

      const gateAttempt =
        typeof (lockedHitl.schema as { gateAttempt?: unknown } | null)
          ?.gateAttempt === "number"
          ? (lockedHitl.schema as { gateAttempt: number }).gateAttempt
          : 1;
      const seqRows = await tx
        .select({ max: sql<number>`coalesce(max(${gateChatMessages.seq}), 0)` })
        .from(gateChatMessages)
        .where(eq(gateChatMessages.hitlRequestId, args.hitlRequestId));
      const baseSeq = Number(seqRows[0]?.max ?? 0);
      const insertedUserRows = await tx
        .insert(gateChatMessages)
        .values({
          runId: args.runId,
          hitlRequestId: args.hitlRequestId,
          nodeId: lockedHitl.stepId,
          gateAttempt,
          role: "user",
          authorUserId: args.actorUserId ?? null,
          authorLabel: userLabel,
          body: args.message,
          acpSessionId: activeAcpSessionId,
          seq: baseSeq + 1,
        })
        .returning({
          id: gateChatMessages.id,
          createdAt: gateChatMessages.createdAt,
        });
      const userMessage = insertedUserRows[0];

      if (!userMessage) {
        throw new MaisterError(
          "PRECONDITION",
          "gate-chat user turn was not written",
        );
      }

      const storedAttachments =
        attachments.length > 0 && args.actorUserId
          ? await insertDialogueAttachments(tx, {
              owner: {
                ownerKind: "gate_chat_message",
                gateChatMessageId: userMessage.id,
              },
              images: attachments,
              createdByUserId: args.actorUserId,
            })
          : [];

      log.debug(
        {
          runId: args.runId,
          hitlRequestId: args.hitlRequestId,
          userMessageId: userMessage.id,
          attachmentCount: storedAttachments.length,
        },
        "[gate-chat] admitted user turn",
      );

      const leaseExpiresAt = turnLeaseExpiresAt(new Date());
      const turnRows = await tx
        .insert(gateChatTurns)
        .values({
          runId: args.runId,
          hitlRequestId: args.hitlRequestId,
          userMessageId: userMessage.id,
          state: "pending",
          leaseExpiresAt,
        })
        .returning({ id: gateChatTurns.id });
      const turn = turnRows[0];

      if (!turn) {
        throw new MaisterError(
          "PRECONDITION",
          "gate-chat turn was not admitted",
        );
      }

      return {
        turnId: turn.id,
        nodeId: lockedHitl.stepId,
        gateAttempt,
        leaseExpiresAt,
        userMessage: {
          id: userMessage.id,
          role: "user" as const,
          authorLabel: userLabel,
          body: args.message,
          seq: baseSeq + 1,
          mutationReverted: false,
          createdAt: userMessage.createdAt,
          attachments: toDialogueAttachmentSummaries(
            storedAttachments,
            buildGateChatAttachmentUrls(args.runId, args.hitlRequestId),
          ),
        },
      };
    });
  } catch (err) {
    // The partial unique index is a final backstop if an application-level
    // transaction is bypassed or a future writer forgets the HITL row lock.
    rethrowSeqConflict(err);
  }

  if (hostOwned) {
    try {
      await prepareHostGateChat(d, {
        runId: args.runId,
        hitlRequestId: args.hitlRequestId,
        turnId: admitted.turnId,
      });
    } catch (error) {
      // Leave pending baseline commands for asynchronous recovery instead of
      // synchronously waiting a second 20s timeout in failGateChatTurn.
      if (!(error instanceof FlowWorkloadContinuationPending)) {
        await failGateChatTurn({
          db: d,
          turnId: admitted.turnId,
          hitlRequestId: args.hitlRequestId,
          errorCode: "CHECKPOINT",
          skipBaselineRetry: true,
        });
      }
      throw error;
    }
  }
  return driveGateChatTurn({
    runId: args.runId,
    hitlRequestId: args.hitlRequestId,
    message: args.message,
    db: d,
    hosts,
    runStatus: baseRun.status,
    source: { ...baseRun, authorUserId: args.actorUserId ?? null },
    activeSession,
    admitted,
    createCommandId: null,
  });
}

type AdmittedGateChatTurn = Readonly<{
  turnId: string;
  leaseExpiresAt: Date;
  userMessage: GateChatMessageView;
}>;

async function driveGateChatTurn(
  args: Readonly<{
    runId: string;
    hitlRequestId: string;
    message: string;
    db: Db;
    hosts: ExecutionHosts;
    runStatus: string;
    source: Pick<Run, "knowledgeAccess" | "resultContract"> &
      Readonly<{ authorUserId: string | null }>;
    activeSession: ActiveRunSession;
    admitted: AdmittedGateChatTurn;
    createCommandId: string | null;
  }>,
): Promise<SendGateChatTurnResult> {
  const { db: d, hosts, runStatus, activeSession, admitted } = args;
  // (4) resolve the session: live (NeedsInput) vs chat-resume (Idle).
  const stepId = gateChatStepId(args.hitlRequestId);
  let supervisorSessionId: string;
  let resumed = false;
  // Assigned on every non-throwing branch below (live lookup or chat resume).
  let client!: BoundClient;
  let admin!: HostAdminClient;

  try {
    if (runStatus === "NeedsInput" && args.createCommandId === null) {
      // The live driver's epoch: the chat turn reuses the run's ACTIVE
      // assignment (Q5) and its live session.
      client = await hosts.forRun(args.runId);
      const sessions = await client.sessionsForRun();
      const live = sessions.find(
        (s) =>
          s.status === "live" && s.sessionId === activeSession.hostSessionId,
      );

      if (live) {
        supervisorSessionId = live.sessionId;
      } else {
        // The pause says live but no session exists (crash window) — treat as
        // idle-style resume rather than refusing the reviewer.
        supervisorSessionId = await chatResume();
      }
    } else {
      supervisorSessionId = await chatResume();
    }
  } catch (err) {
    // ADR-166 E-EH-11: a fenced spawn means a newer generation owns the run —
    // the turn is that driver's to settle; write nothing.
    if (isFencedError(err)) {
      log.warn(
        { runId: args.runId, hitlRequestId: args.hitlRequestId },
        "driver-yielded",
      );
      throw err;
    }
    if (err instanceof SessionCreatePending) throw err;
    await failGateChatTurn({
      db: d,
      turnId: admitted.turnId,
      hitlRequestId: args.hitlRequestId,
      errorCode: "ACP_PROTOCOL",
    });
    throw err;
  }

  async function chatResume(): Promise<string> {
    // DD3: respawn + ACP session/resume on the stored handle. MUST NOT call
    // the resumed-session driver and MUST NOT touch the hitl row — the run
    // re-idles via the sweeper.
    // Claim BEFORE spawn (same order as resumeRun): a concurrent /respond
    // resume or second chat turn serializes on the markResumed CAS — the
    // loser must not spawn a duplicate supervisor session or prompt a pause
    // it no longer owns.
    const idleClaim = runStatus === "NeedsInputIdle";
    let claimed: ExecutionAssignment | undefined;

    if (idleClaim) {
      // The idle resume is a new driver generation minted as `gate_chat`.
      const claim = await markResumed(args.runId, {
        db: d,
        placement: { reason: "gate_chat", transport: hosts.transport },
      });

      if (!claim.ok) {
        throw new MaisterError(
          "CONFLICT",
          "concurrent resume in progress for this run — retry once it settles",
        );
      }
      claimed = claim.assignment;
    }

    let created: { sessionId: string };

    try {
      // Bound to the generation the idle claim minted; a crash-window respawn
      // on a still-live pause reuses the run's active assignment (Q5).
      client = claimed
        ? await hosts.forAssignment(claimed)
        : await hosts.forRun(args.runId);
      created = await client.createOwnedSession(
        {
          variant: "gate_chat",
          turnId: admitted.turnId,
          hitlRequestId: args.hitlRequestId,
          userMessageId: admitted.userMessage.id,
        },
        async () => {
          const { acpSessionId, runnerSnapshot, sessionName } = activeSession;

          if (!acpSessionId || !runnerSnapshot)
            throw new MaisterError(
              "EXECUTOR_UNAVAILABLE",
              "Gate chat resume requires a retained ACP session and runner snapshot",
              { details: { runId: args.runId, sessionName } },
            );

          return {
            stepId,
            sessionName,
            executor: runnerExecutorInput(runnerSnapshot),
            runner: runnerSupervisorInput({ snapshot: runnerSnapshot }),
            resumeSessionId: acpSessionId,
            adapterLaunch: mergeRunnerAdapterLaunch(runnerSnapshot),
          };
        },
        {
          assertCommit: async (tx) => {
            const owner = {
              variant: "gate_chat" as const,
              turnId: admitted.turnId,
              hitlRequestId: args.hitlRequestId,
              userMessageId: admitted.userMessage.id,
            };
            const assignment = await lockCurrentSessionAssignment(tx, {
              runId: args.runId,
              assignmentId: client.assignment.id,
            });

            if (
              !assignment ||
              !(await lockGateChatCreateOwner(tx, {
                runId: args.runId,
                owner,
              }))
            )
              throw staleSessionBinding(args.runId, client.assignment.id);
            const [turn] = await tx
              .select({ leaseExpiresAt: gateChatTurns.leaseExpiresAt })
              .from(gateChatTurns)
              .where(eq(gateChatTurns.id, admitted.turnId));

            if (
              turn?.leaseExpiresAt?.getTime() !==
              admitted.leaseExpiresAt.getTime()
            )
              throw staleSessionBinding(args.runId, client.assignment.id);
          },
        },
      );
    } catch (err) {
      // A fenced create means a newer generation owns the run — its claim is
      // not ours to roll back (E-EH-11).
      if (
        idleClaim &&
        !isFencedError(err) &&
        !(err instanceof SessionCreatePending)
      ) {
        try {
          await rollbackResumedRun(args.runId, { db: d });
          log.warn(
            { runId: args.runId, hitlRequestId: args.hitlRequestId },
            "[gate-chat] spawn failed — resume claim rolled back to NeedsInputIdle",
          );
        } catch (rollbackErr) {
          log.warn(
            {
              runId: args.runId,
              err:
                rollbackErr instanceof Error
                  ? rollbackErr.message
                  : String(rollbackErr),
            },
            "[gate-chat] resume-claim rollback failed",
          );
        }
      }
      throw err;
    }

    resumed = true;
    log.info(
      {
        runId: args.runId,
        hitlRequestId: args.hitlRequestId,
        sessionName: activeSession.sessionName,
        hostSessionId: created.sessionId,
      },
      "gate-chat session resumed",
    );

    return created.sessionId;
  }

  // A run-bound reader reconstructs canonical sessions from Postgres. The
  // host-global admin client remains reserved for host operational reads.
  admin = (
    await hosts.executionFor(args.runId, {
      assignmentId: client.assignment.id,
    })
  ).admin;

  // (4b) prompt — L1 preamble + verbatim reviewer text (NEVER templated),
  // L2 readOnlyTurn flag, DD4 stepId marker. The reply itself is decoded by the
  // owner from this command's durable output, not from this stack; the consumer
  // remains only to drain the session stream for the duration of the turn.
  const abort = new AbortController();
  const consumer = (async () => {
    try {
      for await (const ev of admin.streamSession(supervisorSessionId, {
        signal: abort.signal,
      }) as AsyncGenerator<SupervisorEvent>) {
        if (ev.type === "session.exited" || ev.type === "session.crashed") {
          break;
        }
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        log.warn(
          { runId: args.runId, err: (err as Error).message },
          "[gate-chat] stream consumer error",
        );
      }
    }
  })();

  const deadline = armGateChatTurnDeadline({
    client,
    hitlRequestId: args.hitlRequestId,
    runId: args.runId,
    sessionId: supervisorSessionId,
    leaseExpiresAt: admitted.leaseExpiresAt,
  });
  // Null when the owner already settled this command durably, so there is no
  // live outcome to report.
  let promptResult: PromptResult | null;

  try {
    if (usesStructuredKnowledgeContext(args.source)) {
      if (!args.source.authorUserId)
        throw new MaisterError(
          "UNAUTHORIZED",
          "Native gate chat requires its current retained human recipient",
        );
      await assertRunKnowledgeDisclosure(
        d,
        { kind: "user", userId: args.source.authorUserId },
        args.runId,
      );
      await assertNativeRunKnowledgeInputs(d, args.runId);
    }
    const promptText = GATE_CHAT_READONLY_PREAMBLE + args.message;
    const messageMedia = await materializeDialogueAttachmentsToHost(d, {
      client,
      owner: {
        ownerKind: "gate_chat_message",
        gateChatMessageId: admitted.userMessage.id,
      },
      scopeKey: `gate-chat:${args.runId}:${admitted.turnId}:${client.assignment.id}`,
      existingBlockCount: 1,
    });

    if (messageMedia.contentBlocks.length > 0) {
      log.info(
        {
          runId: args.runId,
          hitlRequestId: args.hitlRequestId,
          turnId: admitted.turnId,
          attachmentCount: messageMedia.contentBlocks.length,
          recovered: args.createCommandId !== null,
        },
        "[gate-chat] materialized message attachments",
      );
    }

    const handle = await client.prompt(
      supervisorSessionId,
      {
        stepId,
        prompt: promptText,
        ...(messageMedia.contentBlocks.length > 0
          ? {
              contentBlocks: [
                { type: "text", text: promptText },
                ...messageMedia.contentBlocks,
              ],
            }
          : {}),
        readOnlyTurn: true,
      },
      {
        admitOwner: async (tx: Db) => {
          if (messageMedia.objectIds.length > 0) {
            await assertRuntimeObjectsReferenceable(tx, messageMedia.objectIds);
          }

          return admitGateChatPrompt(tx, client, supervisorSessionId, {
            hitlRequestId: args.hitlRequestId,
            turnId: admitted.turnId,
            userMessageId: admitted.userMessage.id,
            leaseGeneration: admitted.leaseExpiresAt.toISOString(),
          });
        },
      },
    );

    // The owner decodes the reply from this command's own verified output,
    // performs the L3 restore and commits both with the application marker, so
    // a death anywhere after the host finished the turn still lands the same
    // reply instead of expiring the lease.
    promptResult = await waitForGateChatPrompt(d, client, handle);
  } catch (err) {
    // X-DEFER: release the stream consumer on EVERY failure path.
    abort.abort();
    await consumer;
    // ADR-166 E-EH-11: a fenced prompt means a newer generation owns the run
    // — the turn is that driver's to settle; write nothing.
    if (isFencedError(err)) {
      log.warn(
        { runId: args.runId, hitlRequestId: args.hitlRequestId },
        "driver-yielded",
      );
      throw err;
    }
    await failGateChatTurn({
      db: d,
      turnId: admitted.turnId,
      hitlRequestId: args.hitlRequestId,
      errorCode: err instanceof MaisterError ? err.code : "ACP_PROTOCOL",
    });
    // A typed refusal keeps its own code and details: callers and the UI branch
    // on the taxonomy, and flattening every failure to ACP_PROTOCOL destroys it.
    if (err instanceof MaisterError) throw err;
    throw new MaisterError(
      "ACP_PROTOCOL",
      `gate-chat prompt failed: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err instanceof Error ? err : undefined },
    );
  } finally {
    deadline.clear();
  }

  abort.abort();
  await consumer;
  // The pause stays warm while the reviewer is asking questions.
  await bumpKeepalive(args.runId, { db: d });

  if (promptResult?.stopReason === "cancelled") {
    throw new MaisterError(
      "PRECONDITION",
      "gate-chat turn was cancelled; retry after the workspace restore completes",
    );
  }
  const agentMessage = await loadAppliedGateChatReply(d, admitted.turnId);

  if (!agentMessage) {
    throw new MaisterError(
      "PRECONDITION",
      "gate-chat turn became stale before its agent reply could be stored",
    );
  }

  log.debug(
    {
      runId: args.runId,
      hitlRequestId: args.hitlRequestId,
      live: !resumed,
      reverted: agentMessage.mutationReverted,
      replyLen: agentMessage.body.length,
    },
    "[gate-chat] turn complete",
  );

  return {
    userMessage: admitted.userMessage,
    agentMessage,
    resumed,
  };
}
