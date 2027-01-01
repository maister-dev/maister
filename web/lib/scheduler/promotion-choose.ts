import "server-only";

import type {
  Db as HostDb,
  ExecutionDbTransaction,
} from "@/lib/execution-host/db";
import type { C2CandidateRow } from "@/lib/scheduler/c2-eligibility";
import type { AdmissionCandidate } from "@/lib/tasks/admission-selector";
import type { TaskQueueSettings } from "@/lib/tasks/queue-settings";
import type {
  ClaimC1RunFn,
  ConversationPreflight,
  ConversationPreflightState,
  PromotionDecision,
  RevokedAgentResume,
} from "./promotion-claim-types";

import { eq } from "drizzle-orm";
import pino from "pino";

import { projects } from "@/lib/db/schema";
import { readFullyReservedHosts } from "@/lib/execution-host/host-capacity";
import { releasePausedLaunchSlots } from "@/lib/execution-host/project-placement";
import { upgradeMaintenanceEngaged } from "@/lib/maintenance/upgrade-fence";
import { countOutstandingC2Claims } from "@/lib/scheduler/c2-eligibility";
import { countLiveRuns, effectivePoolCap } from "@/lib/scheduler/capacity";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { clearSuppressedAssignedQuestionWakes } from "@/lib/services/hitl/assigned-question-state";
import { orderAdmissions } from "@/lib/tasks/admission-selector";
import { resolveAutoReserve } from "@/lib/tasks/queue-settings";

import {
  createPromotionCandidateReaders,
  freshTaskCandidates,
} from "./promotion-candidates";
import {
  tryClaimContinuationCandidate,
  tryClaimTaskIntentCandidate,
} from "./promotion-choose-c1-c3";
import { tryClaimC2Candidate } from "./promotion-choose-c2";

const log = pino({
  name: "scheduler",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function choosePromotion(
  db: HostDb,
  pool: "flow" | "agent",
  claimC1: ClaimC1RunFn,
  preflight?: ConversationPreflightState,
) {
  const revokedAgentResumes: RevokedAgentResume[] = [];
  const refusedPrivateRunIds = new Set<string>();

  const choose = async (
    tx: ExecutionDbTransaction,
  ): Promise<PromotionDecision | ConversationPreflight | null> => {
    if (upgradeMaintenanceEngaged()) return null;

    const { cap, fence } = await effectivePoolCap(tx, pool);

    if (pool === "agent") {
      await clearSuppressedAssignedQuestionWakes(tx);
    }

    if (fence) {
      log.info(
        { pool, reason: fence },
        "promoteNextPending → host pressured, leaving work queued",
      );

      return null;
    }

    const liveCount = await countLiveRuns(tx, pool);

    if (liveCount >= cap) {
      log.debug(
        { pool, liveCount, cap },
        "promoteNextPending → cap reached, leaving work queued",
      );
    }

    const fullHosts = await readFullyReservedHosts(tx);
    const reservedC2ByPool = {
      flow: await countOutstandingC2Claims(tx, "flow"),
      agent: await countOutstandingC2Claims(tx, "agent"),
    };
    const readers = createPromotionCandidateReaders({
      tx,
      pool,
      fullHosts,
      reservedC2ByPool,
    });

    const continuations = await readers.readContinuations(
      pool,
      cap,
      !preflight
        ? undefined
        : preflight.allowPreflight
          ? { kind: "exclude_ids", runIds: [...preflight.excluded] }
          : preflight.claims.size
            ? { kind: "only_ids", runIds: [...preflight.claims.keys()] }
            : { kind: "exclude_all" },
    );
    const acceptedRows = await readers.acceptedInPool({
      pool,
      live: liveCount,
      cap,
    });
    const c2rows = await freshTaskCandidates(tx, pool);

    if (
      continuations.length === 0 &&
      c2rows.length === 0 &&
      acceptedRows.length === 0
    ) {
      return null;
    }

    const candidates: AdmissionCandidate[] = [
      ...readers.acceptedCandidates(acceptedRows),
      ...continuations,
      ...c2rows,
    ];

    const ordered = orderAdmissions(candidates);
    const reserve = resolveAutoReserve();
    const outstandingClaims = reservedC2ByPool[pool];
    const settingsByProject = new Map<string, TaskQueueSettings | null>();

    async function settingsFor(
      projectId: string,
    ): Promise<{ taskQueueSettings: TaskQueueSettings | null }> {
      if (!settingsByProject.has(projectId)) {
        const rows = await tx
          .select({ taskQueueSettings: projects.taskQueueSettings })
          .from(projects)
          .where(eq(projects.id, projectId));

        settingsByProject.set(
          projectId,
          (rows[0]?.taskQueueSettings as TaskQueueSettings | null) ?? null,
        );
      }

      return { taskQueueSettings: settingsByProject.get(projectId) ?? null };
    }

    const nowMs = Date.now();
    const now = new Date();

    for (const cand of ordered) {
      const ref = cand.ref;

      if (typeof ref.intentId === "string") {
        const intentDecision = await tryClaimTaskIntentCandidate(
          tx,
          cand,
          ref.intentId,
          readers,
        );

        if (intentDecision) return intentDecision;
        continue;
      }
      if (liveCount >= cap) continue;

      if (cand.cls === "C1" || cand.cls === "C3") {
        const continuationDecision = await tryClaimContinuationCandidate({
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
        });

        if (continuationDecision) return continuationDecision;
        continue;
      }

      const c2Decision = await tryClaimC2Candidate({
        tx,
        pool,
        candidate: ref.candidate as C2CandidateRow,
        liveCount,
        outstandingClaims,
        cap,
        reserve,
        nowMs,
        now,
        settingsFor,
      });

      if (c2Decision) return c2Decision;
    }

    return null;
  };

  // A paused debit belongs to another request. Commit its reconciliation
  // before taking the winning task's advisory lock to avoid a lock inversion.
  const first = await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    const released = await releasePausedLaunchSlots(tx, pool);

    if (released > 0) {
      log.info(
        { pool, released },
        "released inactive automatic launch reservations",
      );

      return "released";
    }

    return choose(tx);
  });
  const decision =
    first === "released"
      ? await db.transaction(async (tx) => {
          await takeSchedulerLock(tx);

          return choose(tx);
        })
      : first;

  return {
    decision,
    revokedAgentResumes,
    refusedPrivateRunIds: [...refusedPrivateRunIds],
  };
}
