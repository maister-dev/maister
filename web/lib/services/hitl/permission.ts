import "server-only";

import type { BoundClient, PreparedInput } from "@/lib/execution-host";
import type {
  HandlerArgs,
  PermissionClaim,
  ResponseAssignmentClaim,
} from "./types";

import { and, desc, eq, inArray, isNull, notExists, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import { runIdleResumeForKind } from "./permission-idle-resume";
import {
  authorizeCompanyHitlResponder,
  claimAssignmentForResponse,
  closedAnswerRefusal,
  closedUnansweredRefusal,
  completeResponseAssignment,
  deliveryUnavailableReason,
  lockHitlRow,
  log,
  recordSuccessAuditInTransaction,
  resolveAnswerAttribution,
  retainCompanyPermissionConsent,
} from "./shared";
import {
  PENDING_HITL_RUN_STATUS,
  TERMINAL_RUN_STATUS,
} from "./types";
import {
  acceptedAnswer,
  beginDeliveryRetry,
  markDeliveryFailure,
  recordApiAnswer,
} from "../hitl-answer-receipt";
import {
  authorizePendingReplay,
  authorizeStoredRecovery,
} from "../hitl-delivery-recovery";
import {
  assertAgentPermissionDelivery,
  completeAgentPermissionDelivery,
  prepareAgentPermissionResponse,
} from "@/lib/agents/permission";
import { isCompanyFlowResource } from "@/lib/agents/operational-context";
import { systemCloseActiveAssignmentsForHitlRequest } from "@/lib/assignments/service";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isFencedError } from "@/lib/execution-host";
import { hasFlowPermissionResume } from "@/lib/flows/graph/permission-resume";
import {
  assertFlowPermissionDelivery,
  completeFlowPermissionDelivery,
  prepareFlowPermissionResponse,
} from "@/lib/flows/graph/prompt-permission";
import { closedAnswerReason, closedAnswerResponse } from "@/lib/hitl-closed-answer";
import { markCheckpointed } from "@/lib/runs/state-transitions";
import { assertParkedAssistantAnswerable } from "@/lib/scratch-runs/authorization";
import { lockScratchRunRows } from "@/lib/scratch-runs/turn-completion";
import {
  assertScratchRunVisibleForActor,
  authorizeProjectScratchRun,
} from "@/lib/scratch-runs/visibility";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

// FIXME(any): dual drizzle-orm peer-dep variants.
const {
  hitlRequests,
  runs,
  runSessionIncarnations,
  runSyncAttempts,
  scratchRuns,
} = schemaModule as unknown as Record<string, any>;

type PermissionSchema = {
  requestId: string;
  supervisorSessionId: string;
  options?: Array<{ optionId: string }>;
};

// The answer reached the agent, so the dialog that waited on it runs again —
// only while it still waits on it: `NeedsInput` with no other request open.
export async function markScratchPermissionDelivered(
  db: any,
  runRow: any,
  runId: string,
  hostSessionId: string,
): Promise<void> {
  if (runRow.runKind !== "scratch") return;

  const now = new Date();
  const resumed = await db
    .update(scratchRuns)
    .set({ dialogStatus: "Running", updatedAt: now })
    .where(
      and(
        eq(scratchRuns.runId, runId),
        eq(scratchRuns.dialogStatus, "NeedsInput"),
        notExists(
          db
            .select({ id: hitlRequests.id })
            .from(hitlRequests)
            .where(
              and(
                eq(hitlRequests.runId, runId),
                eq(hitlRequests.kind, "permission"),
                isNull(hitlRequests.respondedAt),
                isNull(hitlRequests.supersededAt),
                sql`${hitlRequests.schema}->>'supervisorSessionId' = ${hostSessionId}`,
              ),
            ),
        ),
      ),
    )
    .returning({ runId: scratchRuns.runId });

  if (resumed.length === 0) return;
  await db
    .update(runs)
    .set({ status: "Running" })
    .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInput")));
}

// ADR-141: a branch-sync AI-resolver run parks in NeedsInput on a resolver
// permission_request; the respond path (NOT the driver) owns NeedsInput → Running
// and re-stamps `agent_running_since`.
export async function markSyncResolverPermissionDelivered(
  db: any,
  runId: string,
): Promise<void> {
  const now = new Date();
  const stamped = await db
    .update(runSyncAttempts)
    .set({ agentRunningSince: now, updatedAt: now })
    .where(
      and(
        eq(runSyncAttempts.runId, runId),
        eq(runSyncAttempts.phase, "agent_running"),
      ),
    )
    .returning({ id: runSyncAttempts.id });

  if (stamped.length === 0) return;

  await db
    .update(runs)
    .set({ status: "Running", keepaliveUntil: null, checkpointAt: null })
    .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInput")));
}

// ADR-177 amendment 2026-09-26 (D-G2): the incarnation states whose session
// can never answer a deferred again — the crash boundary owns their run.
export const DEAD_INCARNATION_STATES: ReadonlySet<string> = new Set([
  "exited",
  "crashed",
  "lost",
  "deleted",
]);

// The state of the incarnation a permission was raised on.
export async function permissionIncarnationState(
  tx: any,
  runId: string,
  hitlSchema: unknown,
): Promise<string | null> {
  const schema = (hitlSchema ?? {}) as {
    supervisorSessionId?: unknown;
    flowPrompt?: { incarnationId?: unknown };
  };
  const incarnationId = schema.flowPrompt?.incarnationId;

  if (typeof incarnationId === "string") {
    const [row] = await tx
      .select({ state: runSessionIncarnations.state })
      .from(runSessionIncarnations)
      .where(
        and(
          eq(runSessionIncarnations.id, incarnationId),
          eq(runSessionIncarnations.runId, runId),
        ),
      );

    if (row) return row.state;
  }
  if (typeof schema.supervisorSessionId !== "string") return null;
  const [row] = await tx
    .select({ state: runSessionIncarnations.state })
    .from(runSessionIncarnations)
    .where(
      and(
        eq(runSessionIncarnations.runId, runId),
        eq(runSessionIncarnations.hostSessionId, schema.supervisorSessionId),
      ),
    )
    .orderBy(desc(runSessionIncarnations.createdAt))
    .limit(1);

  return row?.state ?? null;
}

export function withDeliveryReplayed(
  stored: unknown,
  optionId: string,
): Record<string, unknown> {
  const prior = (stored ?? {}) as Record<string, unknown>;
  const audit = (prior._audit ?? {}) as Record<string, unknown>;

  return { ...prior, optionId, _audit: { ...audit, deliveryReplayed: true } };
}

async function preparePermissionDelivery(args: {
  tx: any;
  lockedRun: any;
  lockedHitl: any;
  handlerArgs: HandlerArgs;
  optionId: string;
}): Promise<{ client: BoundClient; prepared: PreparedInput } | null> {
  const { tx, lockedRun, lockedHitl, handlerArgs, optionId } = args;

  if (lockedRun.status !== "NeedsInput") return null;
  await assertFlowPermissionDelivery(tx, lockedHitl.schema ?? {});
  const deliverySchema = lockedHitl.schema as PermissionSchema;
  const client = await handlerArgs.executionHosts.forRun(handlerArgs.runId);

  if (
    handlerArgs.recovery ||
    (lockedHitl.deliveryCommandId &&
      handlerArgs.actor.kind === "api_token" &&
      handlerArgs.actor.publicCredential === "P")
  ) {
    await assertAgentPermissionDelivery(tx, deliverySchema);
    const prepared = await client.reattachPermissionInput(
      tx,
      lockedHitl.deliveryCommandId,
      deliverySchema.supervisorSessionId,
      {
        kind: "permission",
        action: "select",
        requestId: deliverySchema.requestId,
        optionId,
      },
    );

    return { client, prepared };
  }
  const prepared =
    (await prepareFlowPermissionResponse(
      tx,
      client,
      handlerArgs.hitlRequestId,
    )) ??
    (await prepareAgentPermissionResponse(
      tx,
      client,
      handlerArgs.hitlRequestId,
    )) ??
    (await client.prepareInput(tx, deliverySchema.supervisorSessionId, {
      kind: "permission",
      action: "select",
      requestId: deliverySchema.requestId,
      optionId,
    }));

  return { client, prepared };
}

async function claimPermissionRowInTx(params: {
  args: HandlerArgs;
  optionId: string;
  projectScratch: boolean;
  claimUnderLock: boolean;
  assignmentInput: {
    db: any;
    hitlRequestId: string;
    projectId: string | null;
    actor: HandlerArgs["actor"];
  };
  initialAssignmentClaim: ResponseAssignmentClaim;
}): Promise<{
  claim: PermissionClaim;
  assignmentClaim: ResponseAssignmentClaim;
}> {
  const {
    args,
    optionId,
    projectScratch,
    claimUnderLock,
    assignmentInput,
    initialAssignmentClaim,
  } = params;
  const { db, hitlRow, runId, hitlRequestId } = args;
  let assignmentClaim = initialAssignmentClaim;

  const claim: PermissionClaim = await db.transaction(async (tx: any) => {
    if (projectScratch) {
      await lockScratchRunRows(tx, runId);
      const actor = args.actor;

      if (actor.kind === "user")
        await authorizeProjectScratchRun(
          tx,
          runId,
          actor.userId,
          "answerHitl",
          { authMode: actor.personalTokenId ? "user" : "session" },
        );
      else
        await assertScratchRunVisibleForActor(
          tx,
          runId,
          actor.ownerUserId ?? null,
        );
    }
    const runQuery = tx.select().from(runs).where(eq(runs.id, runId));
    const lockedRunRows = await (projectScratch
      ? runQuery
      : runQuery.for("update"));
    const lockedHitl = await lockHitlRow(tx, hitlRequestId);
    const lockedRun = lockedRunRows[0];

    if (!lockedHitl || !lockedRun) {
      throw new MaisterError("PRECONDITION", "row vanished mid-transaction");
    }
    if (typeof lockedRun.companyId === "string") {
      if (args.actor.kind !== "user")
        throw new MaisterError(
          "UNAUTHORIZED",
          "Company human consent requires a current human responder",
        );
      await authorizeCompanyHitlResponder(
        tx,
        args.actor.userId,
        runId,
        lockedRun.companyId,
      );
    }
    if (lockedHitl.supersededAt)
      throw new MaisterError(
        "CONFLICT",
        "permission was superseded by a checkpoint pause",
        { details: { reason: "not_awaiting_input" } },
      );
    const closed = lockedHitl.respondedAt
      ? closedAnswerReason(lockedHitl.response)
      : null;

    if (closed) return { kind: "closed-undelivered", reason: closed } as const;
    if (TERMINAL_RUN_STATUS.has(lockedRun.status)) {
      throw new MaisterError(
        "CONFLICT",
        `run is terminal (${lockedRun.status}); cannot respond`,
        { details: { reason: "not_awaiting_input" } },
      );
    }
    if (
      lockedRun.runKind === "scratch" &&
      lockedRun.projectId === null &&
      lockedRun.status === "NeedsInputIdle"
    ) {
      const [scratch] = await tx
        .select({
          createdByUserId: scratchRuns.createdByUserId,
          localPackageId: scratchRuns.localPackageId,
        })
        .from(scratchRuns)
        .where(eq(scratchRuns.runId, runId));

      await assertParkedAssistantAnswerable(
        scratch ?? { createdByUserId: null, localPackageId: null },
        args.actor.kind === "user" ? args.actor.userId : null,
        tx,
      );
    }
    if (args.recovery)
      await authorizeStoredRecovery(tx, lockedRun, lockedHitl, args.recovery);
    else if (lockedHitl.response?.optionId === optionId)
      await authorizePendingReplay(
        tx,
        lockedRun,
        lockedHitl,
        hitlRow,
        args.actor,
      );
    if (claimUnderLock)
      assignmentClaim = await claimAssignmentForResponse({
        ...assignmentInput,
        db: tx,
      });
    if (lockedHitl.respondedAt) {
      if (lockedHitl.response === null) throw closedUnansweredRefusal();
      const stored = (lockedHitl.response ?? {}) as { optionId?: string };

      if (stored.optionId === optionId) {
        return {
          kind: "already-delivered",
          runStatus: lockedRun.status as string,
        } as const;
      }
      throw new MaisterError("CONFLICT", "hitl request already delivered", {
        details: { reason: "already_delivered" },
      });
    }
    const stored = lockedHitl.response as { optionId?: string } | null;

    if (stored && stored.optionId && stored.optionId !== optionId) {
      throw new MaisterError(
        "CONFLICT",
        `permission already claimed with optionId="${stored.optionId}"; refusing to overwrite with "${optionId}"`,
        { details: { reason: "option_mismatch" } },
      );
    }

    if (stored && stored.optionId === optionId) {
      await beginDeliveryRetry(tx, lockedHitl);
      const delivery = await preparePermissionDelivery({
        tx,
        lockedRun,
        lockedHitl,
        handlerArgs: args,
        optionId,
      });

      return {
        kind: "noop-idempotent",
        runStatus: lockedRun.status as string,
        prepared: delivery?.prepared ?? null,
        client: delivery?.client ?? null,
      } as const;
    }

    if (!PENDING_HITL_RUN_STATUS.has(lockedRun.status)) {
      throw new MaisterError(
        "CONFLICT",
        `run is not awaiting this response (status=${lockedRun.status}); cannot respond`,
        { details: { reason: "not_awaiting_input" } },
      );
    }

    const companyConsent = isCompanyFlowResource(lockedRun)
      ? retainCompanyPermissionConsent(args.actor, assignmentClaim)
      : null;
    const receipt = acceptedAnswer();

    await tx
      .update(hitlRequests)
      .set({
        ...receipt,
        answerAttribution: await resolveAnswerAttribution(
          tx,
          args.actor,
          lockedRun.projectId,
          lockedRun.companyId,
        ),
        response: {
          optionId,
          ...(companyConsent ? { _audit: { companyConsent } } : {}),
        },
      })
      .where(
        and(
          eq(hitlRequests.id, hitlRequestId),
          isNull(hitlRequests.respondedAt),
          isNull(hitlRequests.response),
        ),
      );

    const delivery = await preparePermissionDelivery({
      tx,
      lockedRun,
      lockedHitl,
      handlerArgs: args,
      optionId,
    });

    if (delivery?.prepared.commandId)
      await tx
        .update(hitlRequests)
        .set({ deliveryCommandId: delivery.prepared.commandId })
        .where(eq(hitlRequests.id, hitlRequestId));
    await recordApiAnswer(
      tx,
      hitlRequestId,
      args.actor,
      receipt.answerAcceptedAt,
      { optionId },
    );

    return {
      kind: "claimed",
      runStatus: lockedRun.status as string,
      prepared: delivery?.prepared ?? null,
      client: delivery?.client ?? null,
    } as const;
  });

  return { claim, assignmentClaim };
}

async function handlePermissionTimeout410(params: {
  args: HandlerArgs;
  err: MaisterError;
  schema: PermissionSchema;
  optionId: string;
  prepared: PreparedInput;
  claim: PermissionClaim;
  assignmentClaim: ResponseAssignmentClaim;
}): Promise<NextResponse> {
  const { args, err, schema, optionId, prepared, claim, assignmentClaim } =
    params;
  const { db, runRow, runId, hitlRequestId, startedAt } = args;
  // ADR-177 amendment 2026-09-26 (D-G2)
  const hostReason =
    typeof err.details?.reason === "string" ? err.details.reason : null;
  const outcome = await db.transaction(async (tx: any) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("no key update");
    const lockedHitl = await lockHitlRow(tx, hitlRequestId);

    if (lockedHitl?.respondedAt) {
      const closed = closedAnswerReason(lockedHitl.response);

      return closed
        ? ({ transition: "closed-undelivered", reason: closed } as const)
        : ({ transition: "already-delivered" } as const);
    }

    const withdrawRefusedDelivery = async (): Promise<void> => {
      const stored = lockedHitl?.response as Record<string, unknown> | null;

      if (stored && stored._delivery !== undefined) {
        const { _delivery: _refused, ...kept } = stored;

        await tx
          .update(hitlRequests)
          .set({ response: kept })
          .where(eq(hitlRequests.id, hitlRequestId));
      }
    };

    if (hostReason === "session_checkpointed") {
      if (runRow.runKind === "scratch") {
        await tx
          .update(runSessionIncarnations)
          .set({
            state: "checkpointed",
            terminalReason: { reason: "checkpoint" },
          })
          .where(
            and(
              eq(runSessionIncarnations.runId, runId),
              eq(
                runSessionIncarnations.hostSessionId,
                schema.supervisorSessionId,
              ),
              inArray(runSessionIncarnations.state, ["created", "active"]),
              sql`EXISTS (
                  SELECT 1 FROM execution_commands c
                  JOIN runs r ON r.id = c.run_id AND r.execution_assignment_id = c.execution_assignment_id
                  WHERE c.id = ${prepared.commandId} AND c.kind = 'session.input'
                    AND c.run_id = ${runId} AND r.status = 'NeedsInput'
                    AND c.execution_assignment_id = ${runSessionIncarnations.executionAssignmentId}
                    AND c.assignment_epoch = ${runSessionIncarnations.assignmentEpoch}
                    AND c.execution_host_id = ${runSessionIncarnations.executionHostId}
                    AND c.target_session_id = ${runSessionIncarnations.hostSessionId}
                )`,
            ),
          );
      }
      await withdrawRefusedDelivery();

      return { transition: "checkpointed-resume" } as const;
    }
    const incarnationState = await permissionIncarnationState(
      tx,
      runId,
      lockedHitl?.schema,
    );

    // Dead session — named by host, dead incarnation, or legacy reasonless 410.
    if (
      hostReason !== "permission_not_pending" ||
      (incarnationState !== null &&
        DEAD_INCARNATION_STATES.has(incarnationState))
    ) {
      await withdrawRefusedDelivery();

      return { transition: "session-ended", incarnationState } as const;
    }
    if (claim.kind === "noop-idempotent") {
      return { transition: "in-flight-resume" } as const;
    }
    const closedAt = new Date();

    await tx
      .update(hitlRequests)
      .set({
        respondedAt: closedAt,
        response: closedAnswerResponse("permission_not_pending", closedAt),
      })
      .where(
        and(
          eq(hitlRequests.id, hitlRequestId),
          isNull(hitlRequests.respondedAt),
        ),
      );
    if (runRow.projectId)
      await systemCloseActiveAssignmentsForHitlRequest({
        db: tx,
        hitlRequestId,
        projectId: runRow.projectId,
        reason: "permission no longer pending on the live session",
      });

    return { transition: "not-pending", incarnationState } as const;
  });

  if (outcome.transition === "checkpointed-resume") {
    const parked = await markCheckpointed(runId, { db });

    log.info(
      {
        runId,
        hitlRequestId,
        kind: "permission",
        phase: "session-checkpointed-resume",
        parked: parked.ok,
        latencyMs: Date.now() - startedAt,
      },
      "answer landed on a checkpointed session — parking and resuming",
    );

    return runIdleResumeForKind(args, claim.kind);
  }

  if (outcome.transition === "in-flight-resume") {
    log.info(
      {
        runId,
        hitlRequestId,
        kind: "permission",
        phase: "in-flight-resume-202",
        latencyMs: Date.now() - startedAt,
      },
      "supervisor 404 on idempotent retry — resume likely in flight; returning 202",
    );

    await recordSuccessAuditInTransaction(args, 202);

    return NextResponse.json(
      {
        ok: true,
        runStatus: "NeedsInput",
        state: "resume-in-progress",
      },
      { status: 202 },
    );
  }

  if (outcome.transition === "closed-undelivered") {
    log.warn(
      {
        runId,
        hitlRequestId,
        kind: "permission",
        phase: "closed-undelivered",
        closedReason: outcome.reason,
        hostReason,
        latencyMs: Date.now() - startedAt,
      },
      "permission answer closed by a boundary while its delivery was in flight",
    );

    return closedAnswerRefusal(outcome.reason);
  }

  if (outcome.transition === "already-delivered") {
    await db.transaction(async (tx: any) => {
      await completeResponseAssignment(tx, assignmentClaim, { optionId });
      await args.recordSuccessAudit?.(tx, 200);
    });

    log.info(
      {
        runId,
        hitlRequestId,
        kind: "permission",
        phase: "concurrent-winner-200",
        latencyMs: Date.now() - startedAt,
      },
      "supervisor 404 raced a concurrent delivery — treating as success",
    );

    return NextResponse.json(
      { ok: true, runStatus: "NeedsInput" },
      { status: 200 },
    );
  }

  if (outcome.transition === "session-ended") {
    log.warn(
      {
        runId,
        hitlRequestId,
        kind: "permission",
        phase: "session-ended-409",
        incarnationState: outcome.incarnationState,
        hostReason,
        latencyMs: Date.now() - startedAt,
      },
      "permission-answer-after-session-ended",
    );

    return closedAnswerRefusal("session_ended");
  }

  log.info(
    {
      runId,
      hitlRequestId,
      kind: "permission",
      phase: "not-pending-410",
      incarnationState: outcome.incarnationState,
      latencyMs: Date.now() - startedAt,
    },
    "permission-answer-not-pending",
  );

  return closedAnswerRefusal("permission_not_pending");
}

async function deliverPermissionChoice(params: {
  args: HandlerArgs;
  schema: PermissionSchema;
  optionId: string;
  claim: Extract<PermissionClaim, { kind: "claimed" | "noop-idempotent" }>;
  assignmentClaim: ResponseAssignmentClaim;
}): Promise<NextResponse> {
  const { args, schema, optionId, claim, assignmentClaim } = params;
  const { db, hitlRow, runRow, runId, hitlRequestId, startedAt } = args;
  let delivered = false;
  const { prepared, client } = claim;

  if (!prepared || !client) {
    throw new MaisterError(
      "PRECONDITION",
      `run is not awaiting this response (status=${claim.runStatus}); no delivery command was queued`,
    );
  }

  try {
    await prepared.deliver({
      onAck: async (tx: any, delivery) => {
        delivered = true;
        const currentHitl = await lockHitlRow(tx, hitlRequestId);
        const stamped = await tx
          .update(hitlRequests)
          .set({
            respondedAt: new Date(),
            ...(delivery.replayed
              ? {
                  response: withDeliveryReplayed(
                    currentHitl?.response,
                    optionId,
                  ),
                }
              : {}),
          })
          .where(
            and(
              eq(hitlRequests.id, hitlRequestId),
              isNull(hitlRequests.respondedAt),
            ),
          )
          .returning({ id: hitlRequests.id });

        await completeFlowPermissionDelivery(
          tx,
          hitlRequestId,
          prepared.commandId,
        );
        await completeAgentPermissionDelivery(
          tx,
          hitlRequestId,
          prepared.commandId,
        );
        await markScratchPermissionDelivered(
          tx,
          runRow,
          runId,
          schema.supervisorSessionId,
        );
        await markSyncResolverPermissionDelivered(tx, runId);
        await completeResponseAssignment(tx, assignmentClaim, { optionId });
        await args.recordSuccessAudit?.(tx, 200);

        if (stamped.length > 0 && runRow.projectId) {
          await emitWebhookEvent({
            db: tx,
            type: "hitl.responded",
            projectId: runRow.projectId,
            runId,
            data: { hitlRequestId, kind: hitlRow.kind, via: "user" },
          });
        }
      },
    });

    log.info(
      {
        runId,
        hitlRequestId,
        kind: "permission",
        phase: "delivered",
        supervisorAck: true,
        idempotent: claim.kind === "noop-idempotent",
        latencyMs: Date.now() - startedAt,
      },
      "permission delivered",
    );

    return NextResponse.json({ ok: true, state: "delivered" }, { status: 200 });
  } catch (err) {
    if (isFencedError(err)) {
      log.warn(
        {
          runId,
          hitlRequestId,
          kind: "permission",
          phase: "fenced",
          assignmentId: client.assignment.id,
          assignmentEpoch: client.assignment.epoch,
          latencyMs: Date.now() - startedAt,
        },
        "permission delivery fenced — another driver owns the run",
      );

      throw err;
    }

    if (
      isMaisterError(err) &&
      err.code === "CONFLICT" &&
      err.details?.commandId === prepared.commandId &&
      (err.details.reason === "permission_ack_superseded" ||
        err.details.reason === "command_not_claimable")
    ) {
      const [current] = await db
        .select({ respondedAt: hitlRequests.respondedAt })
        .from(hitlRequests)
        .where(eq(hitlRequests.id, hitlRequestId));
      const completed =
        current?.respondedAt !== null && current?.respondedAt !== undefined;

      log.info(
        { runId, hitlRequestId, commandId: prepared.commandId, completed },
        "permission-delivery-rejoined",
      );

      return NextResponse.json(
        { ok: true, state: completed ? "delivered" : "delivery-in-progress" },
        { status: completed ? 200 : 202 },
      );
    }

    if (isMaisterError(err) && err.code === "HITL_TIMEOUT") {
      return await handlePermissionTimeout410({
        args,
        err,
        schema,
        optionId,
        prepared,
        claim,
        assignmentClaim,
      });
    }

    if (isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE") {
      await markDeliveryFailure(
        db,
        hitlRequestId,
        deliveryUnavailableReason(err),
      );
      log.warn(
        {
          runId,
          hitlRequestId,
          kind: "permission",
          phase: "retry-503",
          details: { reason: deliveryUnavailableReason(err) },
          latencyMs: Date.now() - startedAt,
        },
        "answer stored — delivery unavailable",
      );

      return NextResponse.json(
        {
          code: "EXECUTOR_UNAVAILABLE",
          message:
            "Your answer is saved; delivery is pending. Retry delivery to send it.",
          details: { reason: deliveryUnavailableReason(err) },
        },
        { status: 503 },
      );
    }

    if (!delivered) {
      const code = isMaisterError(err) ? err.code : "unknown";

      try {
        await client.deliverInput(schema.supervisorSessionId, {
          kind: "permission",
          action: "cancel",
          requestId: schema.requestId,
          reason: `permission delivery failed: ${code}`,
        });
        log.warn(
          {
            runId,
            hitlRequestId,
            kind: "permission",
            phase: "deferred-released",
            code,
          },
          "permission delivery failed terminally — released the live supervisor deferred",
        );
      } catch (cancelErr) {
        log.error(
          {
            runId,
            hitlRequestId,
            kind: "permission",
            phase: "deferred-release-failed",
            err:
              cancelErr instanceof Error
                ? cancelErr.message
                : String(cancelErr),
          },
          "failed to release supervisor permission deferred after delivery failure",
        );
      }
    }

    throw err;
  }
}

export async function handlePermissionResponse(
  args: HandlerArgs,
): Promise<NextResponse> {
  const { db, hitlRow, runRow, body, runId, hitlRequestId, startedAt } = args;
  const optionId = body.optionId;

  if (typeof optionId !== "string" || optionId.length === 0) {
    throw new MaisterError(
      "CONFIG",
      "optionId is required for kind=permission",
    );
  }

  const schema = hitlRow.schema as PermissionSchema;

  if (
    typeof schema?.requestId !== "string" ||
    schema.requestId.length === 0 ||
    typeof schema?.supervisorSessionId !== "string" ||
    schema.supervisorSessionId.length === 0
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "permission HITL row is missing supervisor handles (requestId/supervisorSessionId)",
    );
  }

  if (Array.isArray(schema.options)) {
    const valid = schema.options.some((o) => o.optionId === optionId);

    if (!valid) {
      throw new MaisterError(
        "CONFIG",
        `optionId ${optionId} not in declared options`,
      );
    }
  }

  if (
    runRow.runKind === "flow" &&
    (await hasFlowPermissionResume(db, runId, hitlRequestId))
  ) {
    throw new MaisterError(
      "CONFLICT",
      "this permission answer is already being delivered by a resume",
      {
        details: {
          reason: "permission_resume_in_flight",
          runId,
          hitlRequestId,
        },
      },
    );
  }

  if (hitlRow.respondedAt) {
    const closedBefore = closedAnswerReason(hitlRow.response);

    if (closedBefore) return closedAnswerRefusal(closedBefore);
    if (hitlRow.response === null) throw closedUnansweredRefusal();
  }
  const assignmentInput = {
    db,
    hitlRequestId,
    projectId: runRow.projectId,
    actor: args.actor,
  };
  const projectScratch =
    runRow.runKind === "scratch" && typeof runRow.projectId === "string";
  const claimUnderLock = Boolean(
    projectScratch || args.recovery || hitlRow.acceptedId,
  );
  const initialAssignmentClaim = claimUnderLock
    ? null
    : await claimAssignmentForResponse(assignmentInput);

  const { claim, assignmentClaim } = await claimPermissionRowInTx({
    args,
    optionId,
    projectScratch,
    claimUnderLock,
    assignmentInput,
    initialAssignmentClaim,
  });

  if (claim.kind === "closed-undelivered") {
    log.info(
      {
        runId,
        hitlRequestId,
        kind: "permission",
        phase: "closed-undelivered",
        closedReason: claim.reason,
        latencyMs: Date.now() - startedAt,
      },
      "permission answer closed without delivery — refusing the retry",
    );

    return closedAnswerRefusal(claim.reason);
  }

  if (claim.kind === "already-delivered") {
    await db.transaction(async (tx: any) => {
      await markScratchPermissionDelivered(
        tx,
        runRow,
        runId,
        schema.supervisorSessionId,
      );
      await markSyncResolverPermissionDelivered(tx, runId);
      await completeResponseAssignment(tx, assignmentClaim, { optionId });
      await args.recordSuccessAudit?.(tx, 200);
    });

    log.info(
      {
        runId,
        hitlRequestId,
        kind: "permission",
        phase: "already-delivered",
        latencyMs: Date.now() - startedAt,
      },
      "permission already delivered (idempotent retry)",
    );

    return NextResponse.json(
      { ok: true, runStatus: "NeedsInput" },
      { status: 200 },
    );
  }

  if (claim.runStatus === "NeedsInputIdle")
    return runIdleResumeForKind(args, claim.kind);

  return deliverPermissionChoice({
    args,
    schema,
    optionId,
    claim,
    assignmentClaim,
  });
}
