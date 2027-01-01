import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { PromoteDb } from "./promote/types";
import type { ExecutionHosts } from "@/lib/execution-host/client";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { asExecutionDb } from "./promote/types";
import { projects, runs, workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isLaunchedLineageRun } from "@/lib/evaluations/membership";
import {
  resolveLayeredDeliveryPolicy,
  supportsDirectAgentAutomaticDelivery,
  type DeliveryPolicy,
  type ProjectDeliveryPolicyRestrictions,
  type StoredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import { unheldDeliveryTrigger } from "@/lib/runs/delivery-trigger";
import { autonomousCompletionFromSnapshot } from "@/lib/runs/execution-policy";
import {
  promoteRun,
  promoteRunWithAutonomousEvidence,
} from "@/lib/runs/promote";

const log = pino({
  name: "auto-delivery",
  level: process.env.LOG_LEVEL ?? "info",
});

const SUPPORTED_DIRECT_AGENT_AUTO_STRATEGIES = new Set([
  "publish_branch",
  "pull_request",
]);

async function switchRunToManual(args: {
  db: Db;
  runId: string;
  reason: string;
}): Promise<void> {
  // Patch only the trigger. A reviewer may have changed resolvesTask during preflight.
  const [updated] = await args.db
    .update(runs)
    .set({
      deliveryPolicySnapshot: sql`jsonb_set(${runs.deliveryPolicySnapshot}, '{trigger}', '"manual"'::jsonb)`,
    })
    .where(
      and(
        eq(runs.id, args.runId),
        eq(runs.status, "Review"),
        sql`${runs.deliveryPolicySnapshot}->>'trigger' = 'auto_on_ready'`,
      ),
    )
    .returning({ id: runs.id });

  if (!updated) return;
  log.info(
    {
      runId: args.runId,
      reason: args.reason,
      outcome: "manual_action_required",
    },
    "auto delivery degraded to manual",
  );
}

export async function deliverRunIfAutoReady(
  runId: string,
  database?: PromoteDb,
  promote: typeof promoteRun = promoteRun,
  hosts?: Pick<ExecutionHosts, "forAssignment">,
): Promise<void> {
  const db = asExecutionDb(database);
  const rows = await db
    .select({
      id: runs.id,
      projectId: runs.projectId,
      runKind: runs.runKind,
      status: runs.status,
      createdByUserId: runs.createdByUserId,
      deliveryPolicySnapshot: runs.deliveryPolicySnapshot,
      executionPolicy: runs.executionPolicy,
      promotionHold: runs.promotionHold,
    })
    .from(runs)
    .where(eq(runs.id, runId));
  const run = rows[0] as
    | {
        id: string;
        projectId: string;
        runKind: string;
        status: string;
        createdByUserId: string | null;
        deliveryPolicySnapshot: DeliveryPolicy | null;
        executionPolicy: unknown;
        promotionHold: unknown | null;
      }
    | undefined;

  if (!run || run.status !== "Review") {
    return;
  }

  // ADR-255 (P7/DAD-08 + EDGE-DAD-02): enforce promotion hold on EVERY lane.
  if (run.promotionHold !== null && run.promotionHold !== undefined) {
    log.info(
      { runId, outcome: "manual_action_required", reason: "promotion_hold_active" },
      "auto delivery halted by active promotion hold",
    );

    return;
  }

  // Graph autonomous completion lane is strictly Flow-scoped (zero direct-agent
  // auto-merge; never synthesize a Flow grant for an agent Run).
  if (
    run.runKind === "flow" &&
    autonomousCompletionFromSnapshot(run.executionPolicy) === "evidence_gated"
  ) {
    try {
      await promoteRunWithAutonomousEvidence(runId, db, hosts);
    } catch (error: unknown) {
      if (!isMaisterError(error)) throw error;
      log.debug(
        { runId, code: error.code, details: error.details?.reason },
        "autonomous delivery deferred",
      );
    }

    return;
  }

  if (!run.deliveryPolicySnapshot) {
    return;
  }

  const isDirectAgent = run.runKind === "agent";
  const triggerByDelivery = run.deliveryPolicySnapshot.trigger === "auto_on_ready";

  if (unheldDeliveryTrigger(run) !== "auto_on_ready") return;

  // ADR-132/142/150: a launched-lineage run never auto-delivers.
  if (await isLaunchedLineageRun(db, runId)) {
    return;
  }

  if (
    isDirectAgent &&
    !SUPPORTED_DIRECT_AGENT_AUTO_STRATEGIES.has(
      run.deliveryPolicySnapshot.strategy,
    )
  ) {
    await switchRunToManual({
      db,
      runId,
      reason: "direct_agent_auto_merge_forbidden",
    });

    return;
  }

  // ADR-257 (P9 / T47): existing-branch continuation successors are ALWAYS
  // manual-only, even for branch-only `publish_branch` delivery.
  const [continuationWs] = (await db
    .select({ branchDelivery: workspaces.branchDelivery })
    .from(workspaces)
    .where(eq(workspaces.runId, runId))) as Array<{
    branchDelivery?: { continuationWitness?: unknown } | null;
  }>;

  if (continuationWs?.branchDelivery?.continuationWitness) {
    if (run.deliveryPolicySnapshot.trigger === "auto_on_ready") {
      await switchRunToManual({
        db,
        runId,
        reason: "branch_continuation_manual_only",
      });
    } else {
      log.info(
        {
          runId,
          outcome: "manual_action_required",
          reason: "branch_continuation_manual_only",
        },
        "auto delivery skipped: existing-branch continuation requires manual confirmation",
      );
    }

    return;
  }

  const [project] = (await db
    .select({
      mainBranch: projects.mainBranch,
      sourceKind: projects.sourceKind,
      promotionMode: projects.promotionMode,
      deliveryPolicyDefault: projects.deliveryPolicyDefault,
      deliveryPolicyRestrictions: projects.deliveryPolicyRestrictions,
    })
    .from(projects)
    .where(eq(projects.id, run.projectId))) as Array<{
    mainBranch: string;
    sourceKind: "local" | "remote";
    promotionMode: string | null;
    deliveryPolicyDefault: StoredDeliveryPolicy | null;
    deliveryPolicyRestrictions: ProjectDeliveryPolicyRestrictions | null;
  }>;

  if (!project) {
    await switchRunToManual({
      db,
      runId,
      reason: "project_missing",
    });

    return;
  }

  if (isDirectAgent && !supportsDirectAgentAutomaticDelivery(project.sourceKind)) {
    await switchRunToManual({
      db,
      runId,
      reason: "addressed_automation_unsupported",
    });

    return;
  }

  // Re-verify live mandatory project delivery restrictions at effect time,
  // using the effective automatic trigger even when triggered via executionPolicy.
  const verifyLiveRestrictions = async (queryDb?: Db): Promise<void> => {
    const reader = queryDb ?? db;
    const [liveProject] = (await reader
      .select({
        mainBranch: projects.mainBranch,
        promotionMode: projects.promotionMode,
        deliveryPolicyDefault: projects.deliveryPolicyDefault,
        deliveryPolicyRestrictions: projects.deliveryPolicyRestrictions,
      })
      .from(projects)
      .where(eq(projects.id, run.projectId))) as Array<{
      mainBranch: string;
      promotionMode: string | null;
      deliveryPolicyDefault: StoredDeliveryPolicy | null;
      deliveryPolicyRestrictions: ProjectDeliveryPolicyRestrictions | null;
    }>;

    if (!liveProject) {
      throw new MaisterError("PRECONDITION", "Project missing before delivery", {
        details: { reason: "project_missing" },
      });
    }
    if (liveProject.deliveryPolicyRestrictions) {
      resolveLayeredDeliveryPolicy({
        projectDefault: liveProject.deliveryPolicyDefault,
        projectPromotionMode: liveProject.promotionMode,
        projectMainBranch: liveProject.mainBranch,
        projectRestrictions: liveProject.deliveryPolicyRestrictions,
        launchOverride: {
          strategy: run.deliveryPolicySnapshot!.strategy,
          push: run.deliveryPolicySnapshot!.push,
          trigger: "auto_on_ready",
          targetBranch: run.deliveryPolicySnapshot!.targetBranch,
        },
        isDirectAgent,
      });
    }
  };

  if (project.deliveryPolicyRestrictions) {
    try {
      await verifyLiveRestrictions();
    } catch (err) {
      await switchRunToManual({
        db,
        runId,
        reason: isMaisterError(err)
          ? String(err.details?.reason ?? err.code)
          : "delivery_policy_restricted",
      });

      return;
    }
  }

  if (!run.createdByUserId) {
    await switchRunToManual({
      db,
      runId,
      reason: "missing_durable_actor",
    });

    return;
  }

  const durableActorUserId = run.createdByUserId;
  const projectId = run.projectId;

  // Effect-time reauthorization (ADR-255 P7/DAD-08 + EDGE-DAD-02): verifies
  // current active principal, live promoteRun grant, live mandatory project
  // restrictions, absence of promotion hold, and absence of concurrent
  // switch_to_manual immediately before claim AND before every external Git/PR effect.
  const reauthorizeBeforeEffect = async (
    _projectId?: string,
    queryDb?: Db,
  ): Promise<void> => {
    const reader = queryDb ?? db;
    const [fresh] = (await reader
      .select({
        status: runs.status,
        promotionHold: runs.promotionHold,
        deliveryPolicySnapshot: runs.deliveryPolicySnapshot,
        createdByUserId: runs.createdByUserId,
      })
      .from(runs)
      .where(eq(runs.id, runId))) as Array<{
      status: string;
      promotionHold: unknown | null;
      deliveryPolicySnapshot: DeliveryPolicy | null;
      createdByUserId: string | null;
    }>;

    if (!fresh || fresh.status !== "Review") {
      throw new MaisterError("CONFLICT", "Run is no longer in Review", {
        details: { reason: "run_not_in_review" },
      });
    }
    if (fresh.promotionHold !== null && fresh.promotionHold !== undefined) {
      throw new MaisterError("CONFLICT", "Promotion hold is active on run", {
        details: { reason: "promotion_hold_active" },
      });
    }
    if (
      triggerByDelivery &&
      fresh.deliveryPolicySnapshot?.trigger !== "auto_on_ready"
    ) {
      throw new MaisterError(
        "CONFLICT",
        "Run delivery was switched to manual before publication",
        { details: { reason: "switched_to_manual" } },
      );
    }
    if (fresh.createdByUserId !== durableActorUserId) {
      throw new MaisterError("UNAUTHORIZED", "Run lacks a durable principal", {
        details: { reason: "missing_durable_actor" },
      });
    }
    await verifyLiveRestrictions(reader);
    if (
      !(await lockProjectWriteGrant(
        reader,
        projectId,
        fresh.createdByUserId,
        ["promoteRun"],
      ))
    ) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Project publication access is no longer available",
        { details: { reason: "promote_unauthorized" } },
      );
    }
  };

  try {
    await reauthorizeBeforeEffect();
    log.info(
      {
        runId,
        projectId,
        runKind: run.runKind,
        strategy: run.deliveryPolicySnapshot.strategy,
        outcome: "attempted",
      },
      "auto delivery reauthorized and starting",
    );
    await promote(
      runId,
      {
        // Do NOT pass stale deliveryPolicyOverride here: claimWorkspacePromotion
        // locks `runs FOR UPDATE` and reads live `deliveryPolicySnapshot` so a
        // concurrent `switch_to_manual` is never overwritten by a pre-lock copy.
        targetBranch: run.deliveryPolicySnapshot.targetBranch,
        autoOnReady: true,
      },
      {
        sessionUser: { id: durableActorUserId },
        authorize: reauthorizeBeforeEffect,
        actor: { kind: "system" as const },
      },
      db,
    );
    log.info(
      {
        runId,
        projectId,
        strategy: run.deliveryPolicySnapshot.strategy,
        outcome: "settled",
      },
      "auto delivery settled",
    );
  } catch (err) {
    const reason = isMaisterError(err)
      ? String(err.details?.reason ?? err.code)
      : "CRASH";

    log.warn(
      {
        runId,
        projectId,
        strategy: run.deliveryPolicySnapshot.strategy,
        code: isMaisterError(err) ? err.code : "CRASH",
        reason,
        errorType: err instanceof Error ? err.name : typeof err,
      },
      "auto delivery degraded to manual",
    );
    await switchRunToManual({
      db,
      runId,
      reason,
    });
  }
}
