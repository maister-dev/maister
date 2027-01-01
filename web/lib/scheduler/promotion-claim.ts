import "server-only";

import type { ConversationClaim } from "@/lib/agent-conversations/admission";
import type { Db as HostDb } from "@/lib/execution-host/db";
import type {
  ClaimC1RunArgs,
  PromotionDecision,
  RevokedAgentResume,
} from "./promotion-claim-types";

import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import {
  claimConversationTurn,
  preflightConversationClaim,
  preflightConversationPeer,
} from "@/lib/agent-conversations/admission";
import { executionAssignments, runs, scratchRuns } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import { CRASH_RECOVER_BUDGET_RESET } from "@/lib/runs/crash-recover";
import { SCRATCH_PRE_CREATE_LEASE_MS } from "@/lib/scratch-runs/launch-commit";
import { admitConditionWaitResume } from "@/lib/waits/lifecycle";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

import {
  assertPromotedHostCapacity,
  resumeHandleForQueuedRun,
} from "./promotion-candidates";
import { choosePromotion } from "./promotion-choose";

export type {
  ClaimedTaskLaunchIntent,
  PromotionDecision,
  RevokedAgentResume,
} from "./promotion-claim-types";

const log = pino({
  name: "scheduler",
  level: process.env.LOG_LEVEL ?? "info",
});

const MAX_CONVERSATION_PREFLIGHT_PASSES = 3;

export async function claimNextPromotionInTx(
  db: HostDb,
  pool: "flow" | "agent",
): Promise<{
  decision: PromotionDecision | null;
  revokedAgentResumes: RevokedAgentResume[];
}> {
  const claims = new Map<string, ConversationClaim>();
  const probe = pool === "flow" ? preflightConversationPeer : preflightConversationClaim;
  const excluded = new Set<string>();
  const revokedAgentResumes: RevokedAgentResume[] = [];

  // Each supervisor probe window can require one separate claim pass. Keep
  // a final ordinary-only selection when even the last window was refused.
  let probedWindows = 0;
  const ordinaryOnlyPass = 2 * MAX_CONVERSATION_PREFLIGHT_PASSES;
  for (let pass = 0; pass <= ordinaryOnlyPass; pass++) {
    const result = await choosePromotion(
      db,
      pool,
      claimC1RunInTx,
      pass === 0
        ? undefined
        : {
            claims: pass === ordinaryOnlyPass ? new Map() : claims,
            excluded,
            allowPreflight:
              probedWindows < MAX_CONVERSATION_PREFLIGHT_PASSES &&
              pass < ordinaryOnlyPass,
          },
    );

    revokedAgentResumes.push(...result.revokedAgentResumes);
    for (const runId of result.refusedPrivateRunIds) {
      claims.delete(runId);
      excluded.add(runId);
    }
    if (!result.decision && result.refusedPrivateRunIds.length > 0) {
      log.debug(
        { pool, pass, probedWindows, refused: result.refusedPrivateRunIds.length },
        "[FIX:private-c1] reselecting after refused claim window",
      );
      continue;
    }
    if (result.decision?.kind !== "preflight_conversation") {
      return { decision: result.decision, revokedAgentResumes };
    }
    probedWindows++;
    for (const runId of result.decision.runIds) {
      if (claims.has(runId) || excluded.has(runId)) continue;
      const claim = await probe(db, runId);

      if (claim && claim.runId === runId) claims.set(runId, claim);
      else excluded.add(runId);
    }
  }

  return { decision: null, revokedAgentResumes };
}

async function claimC1RunInTx(
  args: ClaimC1RunArgs,
): Promise<PromotionDecision | null> {
  const {
    tx,
    runId,
    runKind,
    isAgent,
    now,
    waitId,
    projectId,
    resumeStartedAt,
  } = args;

  if (runKind === "scratch") {
    const [lockedScratchRun] = await tx
      .select({
        id: runs.id,
        executionAssignmentId: runs.executionAssignmentId,
      })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.status, "Pending")));

    if (!lockedScratchRun) return null;
    if (lockedScratchRun.executionAssignmentId) {
      const [assignment] = await tx
        .select({
          state: executionAssignments.state,
          addressedStopRequestedAt:
            executionAssignments.addressedStopRequestedAt,
        })
        .from(executionAssignments)
        .where(
          eq(executionAssignments.id, lockedScratchRun.executionAssignmentId),
        )
        .for("share");

      if (
        assignment?.state === "active" &&
        assignment.addressedStopRequestedAt !== null
      ) {
        return null;
      }
    }

    const [lockedScratch] = await tx
      .select({
        runId: scratchRuns.runId,
        preCreateStage: scratchRuns.preCreateStage,
        expired: sql<boolean>`(${scratchRuns.preCreateDeadlineAt} IS NOT NULL AND ${scratchRuns.preCreateDeadlineAt} <= clock_timestamp())`,
      })
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, runId))
      .for("update");

    if (
      !lockedScratch ||
      lockedScratch.preCreateStage !== "ready_for_create" ||
      lockedScratch.expired
    ) {
      return null;
    }

    const leaseToken = randomUUID();
    const flipped = await tx
      .update(runs)
      .set({
        status: "Running",
        startedAt: now,
        resumeStartedAt: now,
        ...CRASH_RECOVER_BUDGET_RESET,
      })
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.status, "Pending"),
          workspacePreparationReadySql(sql`runs.id`),
        ),
      )
      .returning({ projectId: runs.projectId });

    if (flipped.length === 0) return null;

    await tx
      .update(scratchRuns)
      .set({
        preCreateStage: "claimed_for_create",
        preCreateLeaseToken: leaseToken,
        preCreateLeaseExpiresAt: sql`clock_timestamp() + ${SCRATCH_PRE_CREATE_LEASE_MS} * interval '1 millisecond'`,
        preCreateAttempts: sql`${scratchRuns.preCreateAttempts} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(scratchRuns.runId, runId),
          eq(scratchRuns.preCreateStage, "ready_for_create"),
        ),
      );
    await assertPromotedHostCapacity(tx, runId);

    if (flipped[0].projectId !== null) {
      await emitWebhookEvent({
        db: tx,
        type: "run.started",
        projectId: flipped[0].projectId,
        runId,
        data: { trigger: "queue_promote" },
      });
    }

    return {
      kind: "scratch_create",
      id: runId,
      leaseToken,
    };
  }

  if (waitId && projectId) {
    const admitted = await admitConditionWaitResume(tx, {
      runId,
      waitId,
      projectId,
    });

    if (!admitted) return null;
    await assertPromotedHostCapacity(tx, runId);

    return {
      kind: "run",
      id: runId,
      isAgent: false,
      isResume: false,
      isScratchResume: false,
    };
  }

  if (args.conversation) {
    const stage = await claimConversationTurn(tx, args.conversation);

    if (stage === "preparing") return { kind: "conversation_preparation" };
  }
  const targetAcpSessionId = isAgent
    ? null
    : await resumeHandleForQueuedRun(tx, runId);
  const isResume =
    !isAgent &&
    (targetAcpSessionId != null ||
      (runKind === "flow" && resumeStartedAt != null));

  const flipped = await tx
    .update(runs)
    .set(
      isResume
        ? {
            status: "Running",
            startedAt: now,
            resumeStartedAt: now,
            ...CRASH_RECOVER_BUDGET_RESET,
          }
        : { status: "Running", startedAt: now },
    )
    .where(and(eq(runs.id, runId), eq(runs.status, "Pending")))
    .returning({ projectId: runs.projectId });

  if (flipped.length === 0) {
    if (args.conversation) {
      throw new MaisterError("CONFLICT", "Private turn lost the C1 claim", {
        details: { reason: "turn_not_active" },
      });
    }
    log.warn(
      { runId, runKind, cls: "C1" },
      "promoteNextPending → C1 Pending → Running CAS lost",
    );

    return null;
  }
  await assertPromotedHostCapacity(tx, runId);

  if (args.conversation) return { kind: "conversation", id: runId };
  if (flipped[0].projectId !== null) {
    await emitWebhookEvent({
      db: tx,
      type: "run.started",
      projectId: flipped[0].projectId,
      runId,
      data: { trigger: "queue_promote" },
    });
  }

  return {
    kind: "run",
    id: runId,
    isResume,
    isAgent,
    isScratchResume: false,
  };
}
