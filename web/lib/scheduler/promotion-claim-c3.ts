import "server-only";

import type { Db as HostDb } from "@/lib/execution-host/db";
import type { C3ClaimOutcome } from "./promotion-claim-types";

import { eq } from "drizzle-orm";
import pino from "pino";

import { WORKSPACE_INTEGRITY } from "../../../runtime/execution-host-profile";
import { runs } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { getLatestAssignment } from "@/lib/execution-host/assignments";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { loadFlowQuestionCheckpointHost } from "@/lib/execution-host/flow-question-source";
import { findActiveLocalHost, getHostById } from "@/lib/execution-host/hosts";
import {
  claimAgentIdleResumeInTransaction,
  markResumed,
} from "@/lib/runs/state-transitions";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

import { assertPromotedHostCapacity } from "./promotion-candidates";

const log = pino({
  name: "scheduler",
  level: process.env.LOG_LEVEL ?? "info",
});

async function claimC3ScratchRun(
  tx: HostDb,
  runId: string,
): Promise<C3ClaimOutcome> {
  const previous = await getLatestAssignment(tx, runId);
  const host = previous ? await getHostById(tx, previous.executionHostId) : null;

  if (
    !host ||
    host.retiredAt ||
    (host.kind === "outbound"
      ? !(
          await readActiveDeliveryLease(tx, host.id)
        )?.effectiveOperations.includes("createSession")
      : host.readiness !== "ready")
  ) {
    log.warn(
      { runId, assignmentId: previous?.id ?? null },
      "promoteNextPending → queued scratch resume has no ready host; left queued",
    );

    return null;
  }
  const { claimScratchIdleResume } =
    await import("@/lib/scratch-runs/idle-resume");
  const resumed = await claimScratchIdleResume(tx, runId, { host });

  if (resumed.outcome !== "claimed") return null;
  await assertPromotedHostCapacity(tx, runId);
  const [claimed] = await tx
    .select({ projectId: runs.projectId })
    .from(runs)
    .where(eq(runs.id, runId));

  if (claimed?.projectId) {
    await emitWebhookEvent({
      db: tx,
      type: "run.started",
      projectId: claimed.projectId,
      runId,
      data: { trigger: "queue_resume" },
    });
  }

  return {
    kind: "run",
    id: runId,
    isResume: true,
    isAgent: false,
    isScratchResume: true,
    scratchClaim: resumed,
  };
}

async function claimC3AgentRun(
  tx: HostDb,
  runId: string,
): Promise<
  | { kind: "claimed"; projectId: string | null }
  | { kind: "permanent_revocation"; revoked: { runId: string; reason: string; hostId: string } }
  | null
> {
  const previous = await getLatestAssignment(tx, runId);
  const host = previous ? await getHostById(tx, previous.executionHostId) : null;
  const [agentMeta] = await tx
    .select({ agentKind: runs.agentKind })
    .from(runs)
    .where(eq(runs.id, runId));
  const lease =
    host && host.kind === "outbound"
      ? await readActiveDeliveryLease(tx, host.id)
      : null;
  const outboundReady = Boolean(
    lease?.effectiveOperations.includes("createSession") &&
      (agentMeta?.agentKind !== "operational" ||
        (lease.effectiveOperations.includes("sendWorkspaceIntegrityCommand") &&
          lease.effectiveOperations.includes(WORKSPACE_INTEGRITY))),
  );

  if (
    !host ||
    host.retiredAt ||
    (host.kind === "outbound" ? !outboundReady : host.readiness !== "ready")
  ) {
    log.debug(
      {
        runId,
        hostId: host?.id ?? null,
        agentKind: agentMeta?.agentKind ?? null,
      },
      "queued agent resume original host not ready; staying parked on original host",
    );

    return null;
  }
  let resumed: Awaited<ReturnType<typeof claimAgentIdleResumeInTransaction>>;

  try {
    resumed = await tx.transaction((sp) =>
      claimAgentIdleResumeInTransaction(sp, runId, {
        placement: { host },
      }),
    );
  } catch (error) {
    const reason = isMaisterError(error) ? error.details?.reason : null;

    if (
      isMaisterError(error) &&
      error.code === "EXECUTOR_UNAVAILABLE" &&
      typeof reason === "string"
    ) {
      const permanentRevocation =
        reason === "project_binding_required" ||
        reason === "host_project_unauthorized" ||
        reason === "host_project_binding_missing" ||
        reason === "host_project_binding_stale" ||
        reason === "host_retired" ||
        reason === "host_identity_mismatch";

      if (permanentRevocation) {
        log.warn(
          { runId, hostId: host.id, reason },
          "queued agent resume refused: execution host authorization revoked",
        );

        return {
          kind: "permanent_revocation",
          revoked: { runId, reason, hostId: host.id },
        };
      }
      log.debug(
        { runId, hostId: host.id, reason },
        "queued agent resume temporarily blocked on original host; staying parked",
      );

      return null;
    }
    throw error;
  }

  if (!resumed.ok) {
    log.warn(
      { runId, cls: "C3", reason: resumed.reason ?? "status-guard-mismatch" },
      "promoteNextPending → C3 agent idle resume CAS lost",
    );

    return null;
  }
  const [claimed] = await tx
    .select({ projectId: runs.projectId })
    .from(runs)
    .where(eq(runs.id, runId));

  log.info(
    {
      runId,
      hostId: host.id,
      priorEpoch: previous?.epoch ?? null,
      newEpoch: resumed.assignment?.epoch ?? null,
    },
    "resumed agent run on original execution host",
  );

  return { kind: "claimed", projectId: claimed?.projectId ?? null };
}

async function claimC3FlowRun(
  tx: HostDb,
  runId: string,
): Promise<{ kind: "claimed"; projectId: string | null } | null> {
  const question = await loadFlowQuestionCheckpointHost(tx, runId);

  if (question.kind === "blocked") return null;
  const previous =
    question.kind === "not_flow_question"
      ? await getLatestAssignment(tx, runId)
      : null;
  const host =
    question.kind === "ready"
      ? question.host
      : previous
        ? await getHostById(tx, previous.executionHostId)
        : await findActiveLocalHost(tx);

  const ready =
    host &&
    !host.retiredAt &&
    (host.kind === "outbound"
      ? question.kind === "ready" ||
        Boolean(await readActiveDeliveryLease(tx, host.id))
      : host.readiness === "ready");

  if (!host || !ready) {
    log.warn(
      { runId, assignmentId: previous?.id ?? null },
      "queued Flow resume has no ready checkpoint host; left queued",
    );

    return null;
  }
  const resumed = await markResumed(runId, {
    db: tx,
    placement: { host },
  }).catch((error: unknown) => {
    const reason = isMaisterError(error) ? error.details?.reason : null;

    if (
      reason !== "node_question_responder_revoked" &&
      reason !== "node_question_resume_conflict" &&
      reason !== "node_question_checkpoint_unavailable" &&
      reason !== "node_question_closed"
    ) {
      throw error;
    }

    log.info(
      { runId, reason },
      "queued Flow question resume changed before claim",
    );

    return null;
  });

  if (!resumed?.ok) return null;
  const flipped = await tx
    .update(runs)
    .set({ resumeRequestedAt: null })
    .where(eq(runs.id, runId))
    .returning({ projectId: runs.projectId });

  return { kind: "claimed", projectId: flipped[0]?.projectId ?? null };
}

export async function claimC3RunInTx(args: {
  tx: HostDb;
  runId: string;
  runKind: string;
  isAgent: boolean;
}): Promise<C3ClaimOutcome> {
  const { tx, runId, runKind, isAgent } = args;

  if (runKind === "scratch") {
    return claimC3ScratchRun(tx, runId);
  }

  let claimedProjectId: string | null = null;

  if (isAgent) {
    const agentOutcome = await claimC3AgentRun(tx, runId);

    if (!agentOutcome) return null;
    if (agentOutcome.kind === "permanent_revocation") return agentOutcome;
    claimedProjectId = agentOutcome.projectId;
  } else {
    const flowOutcome = await claimC3FlowRun(tx, runId);

    if (!flowOutcome) return null;
    claimedProjectId = flowOutcome.projectId;
  }

  await assertPromotedHostCapacity(tx, runId);
  if (claimedProjectId !== null) {
    await emitWebhookEvent({
      db: tx,
      type: "run.started",
      projectId: claimedProjectId,
      runId,
      data: { trigger: "queue_resume" },
    });
  }

  return {
    kind: "run",
    id: runId,
    isResume: true,
    isAgent,
    isScratchResume: false,
  };
}
