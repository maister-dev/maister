import "server-only";

import type { ExecutionDbTransaction } from "@/lib/execution-host/db";
import type { AdmissionCandidate } from "@/lib/tasks/admission-selector";
import type {
  C3ClaimOutcome,
  ClaimC1RunFn,
  ConversationPreflight,
  ConversationPreflightState,
  PromotionDecision,
  RevokedAgentResume,
} from "./promotion-claim-types";
import type { createPromotionCandidateReaders } from "./promotion-candidates";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import { runs, taskLaunchIntents } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { getLatestAssignment } from "@/lib/execution-host/assignments";
import { probeHostCapacityWaitReason } from "@/lib/execution-host/host-capacity";
import { checkAttachmentCapacityForRun } from "@/lib/scheduler/attachment-capacity";
import { assignmentBudgetAllowsDispatchSql } from "@/lib/specialist-assignments/delegated-budget";
import { isTaskLaunchAdmissionWait } from "@/lib/tasks/launch-contention";
import { claimTaskLaunchIntent } from "@/lib/tasks/launch-dispatch-claim";
import {
  deferQueuedTaskLaunchIntent,
  holdQueuedTaskLaunchIntent,
} from "@/lib/tasks/launch-dispatch-disposition";

import {
  orchestratorActiveChildrenAtCap,
  sharedWriterSiblingActive,
} from "./promotion-candidates";
import { claimC3RunInTx } from "./promotion-claim-c3";

const log = pino({
  name: "scheduler",
  level: process.env.LOG_LEVEL ?? "info",
});

type CandidateReaders = ReturnType<typeof createPromotionCandidateReaders>;

export async function tryClaimTaskIntentCandidate(
  tx: ExecutionDbTransaction,
  cand: AdmissionCandidate,
  intentId: string,
  readers: Pick<CandidateReaders, "previewIntent" | "yieldLastSlotToPeer">,
): Promise<PromotionDecision | ConversationPreflight | null> {
  const [intent] = await tx
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, intentId));
  const owner = intent?.runId
    ? await getLatestAssignment(tx, intent.runId)
    : null;
  const executionHostId =
    owner?.executionHostId ?? intent?.effectiveExecutionHostId;

  if (executionHostId) {
    const reason = await probeHostCapacityWaitReason(
      tx,
      executionHostId,
      owner?.state === "active" ? owner.id : undefined,
    );

    if (reason) {
      log.debug(
        { intentId, executionHostId, reason },
        "promoteNextPending → intent skipped by non-locking host capacity probe",
      );

      return null;
    }
  }

  if (intent?.state === "run_bound") {
    return { kind: "task_bound", intentId: intent.id };
  }
  if (intent?.state === "queued") {
    const arbitration = await readers.yieldLastSlotToPeer(cand, await readers.previewIntent(intent));
    if (arbitration) return arbitration === true ? null : arbitration;
  }
  try {
    const claim = await claimTaskLaunchIntent(tx, intentId);

    if (claim) return { kind: "task_intent", claim };
  } catch (error) {
    if (!isMaisterError(error)) throw error;

    if (isTaskLaunchAdmissionWait(error)) {
      await deferQueuedTaskLaunchIntent(tx, intentId, error);
    } else {
      await holdQueuedTaskLaunchIntent(tx, intentId, error);
    }
  }

  return null;
}

export async function tryClaimContinuationCandidate(args: {
  tx: ExecutionDbTransaction;
  pool: "flow" | "agent";
  cand: AdmissionCandidate;
  continuations: readonly AdmissionCandidate[];
  now: Date;
  preflight?: ConversationPreflightState;
  claimC1: ClaimC1RunFn;
  readers: Pick<CandidateReaders, "previewRetention" | "yieldLastSlotToPeer">;
  revokedAgentResumes: RevokedAgentResume[];
  refusedPrivateRunIds: Set<string>;
}): Promise<PromotionDecision | ConversationPreflight | null> {
  const {
    tx,
    pool,
    cand,
    continuations,
    now,
    preflight,
    claimC1,
    readers,
    revokedAgentResumes,
    refusedPrivateRunIds,
  } = args;
  const ref = cand.ref;
  const runId = ref.runId as string;

  // Every skip below consumes this probe, including SKIP LOCKED and
  // savepoint refusals. A successful claim removes its own entry.
  if (ref.privateTurn && preflight?.claims.has(runId)) {
    refusedPrivateRunIds.add(runId);
  }
  const arbitration = await readers.yieldLastSlotToPeer(cand, await readers.previewRetention(cand));
  if (arbitration) return arbitration === true ? null : arbitration;
  const runKind = ref.runKind as string;

  if (ref.privateTurn && !preflight?.claims.has(runId)) {
    if (!preflight || preflight.allowPreflight) {
      // Release the scheduler lock for supervisor diagnostics. Bound the
      // probes to the current C1 window and reselect under a fresh lock.
      const runIds = continuations.flatMap(({ cls, ref: itemRef }) =>
        cls === "C1" &&
        itemRef.privateTurn &&
        itemRef.runId &&
        !preflight?.claims.has(itemRef.runId) &&
        !preflight?.excluded.has(itemRef.runId)
          ? [itemRef.runId]
          : [],
      );

      if (runIds.length > 0) {
        return { kind: "preflight_conversation", runIds };
      }
    }

    return null;
  }

  // NO KEY UPDATE serializes against other writers on `runs` (e.g.
  // prompt-owner apply, concurrent promotion, idle-resume CAS) without
  // colliding with FOR KEY SHARE locks acquired by concurrent child-row
  // inserts/updates (such as execution_event_consumers during event
  // projection), which would otherwise make SKIP LOCKED silently drop
  // an eligible candidate.
  const [claimedRun] = await tx
    .select({
      id: runs.id,
      runKind: runs.runKind,
      companyId: runs.companyId,
      projectId: runs.projectId,
      agentLinkId: runs.agentLinkId,
      agentConversationId: runs.agentConversationId,
      sourceAgentId: runs.sourceAgentId,
      agentId: runs.agentId,
      taskLaunchIntentId: runs.taskLaunchIntentId,
    })
    .from(runs)
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.status, cand.cls === "C1" ? "Pending" : "NeedsInputIdle"),
        assignmentBudgetAllowsDispatchSql(sql`runs.id`),
      ),
    )
    .for("no key update", { skipLocked: true });

  if (!claimedRun) {
    log.debug(
      { runId: ref.privateTurn ? undefined : runId, cls: cand.cls },
      "promoteNextPending → candidate locked or state changed, skipping",
    );

    return null;
  }
  const privateTurn = claimedRun.agentConversationId != null;
  const conversation = privateTurn ? preflight?.claims.get(runId) : undefined;

  if (
    privateTurn &&
    (!conversation || pool !== "agent" || cand.cls !== "C1" || ref.waitId)
  ) {
    return null;
  }
  if (claimedRun.runKind === "agent") {
    const attachmentCap = await checkAttachmentCapacityForRun(tx, claimedRun);

    if (privateTurn && !attachmentCap) {
      log.warn(
        { cls: cand.cls, reason: "attachment_changed" },
        "Private turn lost attachment before claim",
      );

      return null;
    }
    if (attachmentCap && !attachmentCap.available) {
      log.debug(
        {
          runId: privateTurn ? undefined : runId,
          cls: cand.cls,
          linkId: attachmentCap.linkId,
          used: attachmentCap.used,
          limit: attachmentCap.limit,
        },
        "promoteNextPending → attachment at cap on recheck, skipping candidate",
      );

      return null;
    }
  }
  const placed = await getLatestAssignment(tx, runId);

  if (placed) {
    const hostWait = await probeHostCapacityWaitReason(
      tx,
      placed.executionHostId,
      placed.state === "active" ? placed.id : undefined,
    );

    if (hostWait) {
      log.debug(
        {
          runId: privateTurn ? undefined : runId,
          cls: cand.cls,
          hostId: placed.executionHostId,
          reason: hostWait,
        },
        "promoteNextPending → host capacity wait on probe, skipping candidate",
      );

      return null;
    }
  }

  if (
    ref.workspaceMode === "shared" &&
    ref.rootRunId &&
    (await sharedWriterSiblingActive(tx, ref.rootRunId as string, runId))
  ) {
    log.debug(
      { runId, rootRunId: ref.rootRunId, cls: cand.cls },
      "promoteNextPending → shared-tree writer busy, skipping candidate",
    );

    return null;
  }

  if (ref.parentRunId) {
    const active = await orchestratorActiveChildrenAtCap(
      tx,
      ref.parentRunId as string,
      runId,
    );

    if (active?.atCap) {
      log.debug(
        {
          childRunId: runId,
          parentRunId: ref.parentRunId,
          active: active.active,
          cap: active.cap,
          cls: cand.cls,
        },
        "[delegation.active-cap] skipping candidate — parent at its active-children cap",
      );

      return null;
    }
  }

  const isAgent = runKind === "agent";

  if (cand.cls === "C1") {
    let c1Result: PromotionDecision | null = null;

    try {
      c1Result = await tx.transaction((sp) =>
        claimC1({
          tx: sp,
          runId,
          runKind,
          conversation,
          isAgent,
          now,
          waitId: typeof ref.waitId === "string" ? ref.waitId : null,
          projectId: typeof ref.projectId === "string" ? ref.projectId : null,
          resumeStartedAt:
            ref.resumeStartedAt instanceof Date ? ref.resumeStartedAt : null,
        }),
      );
    } catch (error) {
      if (
        privateTurn &&
        isMaisterError(error) &&
        [
          "CONFLICT",
          "PRECONDITION",
          "EXECUTOR_UNAVAILABLE",
          "UNAUTHORIZED",
          "ACCOUNT_INACTIVE",
          "PASSWORD_CHANGE_REQUIRED",
        ].includes(error.code)
      ) {
        log.warn(
          { code: error.code, cls: cand.cls },
          "Private claim refused, moving to next peer",
        );

        return null;
      }
      if (isMaisterError(error) && error.code === "EXECUTOR_UNAVAILABLE") {
        log.debug(
          {
            runId,
            cls: cand.cls,
            reason: error.details?.reason ?? "host_capacity",
          },
          "promoteNextPending → C1 claim rolled back savepoint on host refusal; advancing to next peer",
        );

        return null;
      }
      throw error;
    }

    if (c1Result) {
      if (privateTurn) refusedPrivateRunIds.delete(runId);

      return c1Result;
    }

    return null;
  }

  let c3Outcome: C3ClaimOutcome = null;

  try {
    c3Outcome = await tx.transaction((sp) =>
      claimC3RunInTx({
        tx: sp,
        runId,
        runKind,
        isAgent,
      }),
    );
  } catch (error) {
    if (isMaisterError(error) && error.code === "EXECUTOR_UNAVAILABLE") {
      log.debug(
        {
          runId,
          cls: cand.cls,
          reason: error.details?.reason ?? "host_capacity",
        },
        "promoteNextPending → C3 claim rolled back savepoint on host refusal; advancing to next peer",
      );

      return null;
    }
    throw error;
  }

  if (c3Outcome?.kind === "permanent_revocation") {
    await tx
      .update(runs)
      .set({ resumeRequestedAt: null })
      .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
    revokedAgentResumes.push(c3Outcome.revoked);

    return null;
  }

  return c3Outcome;
}
