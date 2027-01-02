import "server-only";

import type { Db } from "./db";

import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  executionAssignments,
  executionHostDelivery,
  executionHostEnrollments,
  executionHostLosses,
  executionHostObservations,
  executionHosts,
  runs,
  taskLaunchIntents,
  taskLaunchHostReservations,
  users,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  ABANDONABLE_STATUSES,
  abandonRunInTransaction,
} from "@/lib/runs/state-transitions";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { emitTaskLaunchChanged } from "@/lib/tasks/launch-events";
import { declareExecutionHostRegistryWriter, lockHostByKey } from "./hosts";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { databaseNow } from "./enrollment/invitations";
import { recordHostRevocation } from "./enrollment/revoke";
import { releaseUnboundTaskLaunchReservation } from "./project-placement";
import { EXECUTION_HOST_PERMANENTLY_LOST } from "./types";
import { EXECUTION_HOST_KEY_PATTERN } from "../../../runtime/execution-host-address";

const log = pino({ name: "execution-host-loss" });

export const executionHostLossSchema = z.strictObject({
  hostKey: z.string().regex(EXECUTION_HOST_KEY_PATTERN),
  observedBootId: z.string().uuid(),
  operatorId: z.string().min(1).max(256),
  isolationEvidenceRef: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{2,159}$/u),
});

type LossRequest = z.infer<typeof executionHostLossSchema>;
type LossResult = Readonly<{
  executionHostId: string;
  abandonedRuns: readonly string[];
  heldIntents: readonly string[];
  replayed: boolean;
}>;

/** Record an operator's external isolation decision. Retain all physical obligations. */
export async function declareExecutionHostLoss(
  db: Db,
  request: LossRequest,
): Promise<LossResult> {
  const parsed = executionHostLossSchema.safeParse(request);
  if (!parsed.success)
    throw new MaisterError("PRECONDITION", "Invalid host isolation evidence");

  const { hostKey, observedBootId, operatorId, isolationEvidenceRef } =
    parsed.data;
  const result = await db.transaction(async (tx): Promise<LossResult> => {
    await takeSchedulerLock(tx);
    const [operator] = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.id, operatorId),
          eq(users.role, "admin"),
          eq(users.accountStatus, "active"),
        ),
      )
      .for("share");
    if (!operator)
      throw new MaisterError(
        "UNAUTHORIZED",
        "An active global administrator must record host isolation",
      );

    // Activation locks the enrollment before writing the registry row.
    const [registered] = await tx.select({ id: executionHosts.id, kind: executionHosts.kind })
      .from(executionHosts).where(eq(executionHosts.hostKey, hostKey));
    const [enrollment] = registered?.kind === "outbound"
      ? await tx.select().from(executionHostEnrollments)
        .where(eq(executionHostEnrollments.hostId, registered.id)).for("update")
      : [];
    const host = await lockHostByKey(tx, hostKey);
    if (
      !host ||
      host.id !== registered?.id ||
      host.kind !== registered.kind ||
      host.lastBootId !== observedBootId ||
      (host.kind !== "outbound" &&
        !Array.isArray(host.capabilities.workspaceProtocol) &&
        host.capabilities.conversationWorkspace !== 1)
    )
      throw new MaisterError(
        "CONFLICT",
        "The observed addressed host or boot changed",
      );
    const [existing] = await tx
      .select()
      .from(executionHostLosses)
      .where(eq(executionHostLosses.executionHostId, host.id));
    if (existing) {
      if (
        existing.isolationEvidenceRef !== isolationEvidenceRef ||
        existing.operatorId !== operatorId
      )
        throw new MaisterError(
          "CONFLICT",
          "This host already has a permanent loss record",
        );

      return {
        executionHostId: host.id,
        abandonedRuns: [],
        heldIntents: [],
        replayed: true,
      };
    }
    const now = await databaseNow(tx);
    if (host.kind === "outbound") {
      const [observed] = await tx.select().from(executionHostObservations)
        .where(eq(executionHostObservations.hostId, host.id));
      const [delivery] = await tx.select().from(executionHostDelivery)
        .where(eq(executionHostDelivery.hostId, host.id)).for("update");
      if (!enrollment?.storeId || observed?.bootId !== observedBootId ||
        observed.descriptor.source !== "enrolled" ||
        !observed.descriptor.capabilities?.includes("getWorkspaceCommandReceipt") ||
        delivery?.bootId !== observedBootId)
        throw new MaisterError("CONFLICT", "The authenticated store, boot or addressed profile changed");
      if (!delivery.closedAt && delivery.expiresAt > now)
        throw new MaisterError("PRECONDITION", "Isolate the enrolled supervisor and wait for its delivery lease to close", {
          details: { reason: "execution_host_delivery_still_live" },
        });
      await declareStageDHostRegistryWriter(tx);
      if (!enrollment.credentialRevokedAt)
        await recordHostRevocation(tx, host.id, enrollment.revision, now);
    } else {
      if (host.readiness !== "unavailable" && host.retiredAt === null)
        throw new MaisterError("PRECONDITION", "The supervisor is still registered as available");
      await declareExecutionHostRegistryWriter(tx);
    }
    await tx
      .update(executionHosts)
      .set({
        readiness: "unavailable",
        readinessReason: EXECUTION_HOST_PERMANENTLY_LOST,
        retiredAt: host.retiredAt ?? now,
        updatedAt: now,
      })
      .where(eq(executionHosts.id, host.id));
    await tx.insert(executionHostLosses).values({
      executionHostId: host.id,
      hostKey,
      observedBootId,
      operatorId,
      isolationEvidenceRef,
      recordedAt: now,
    });

    const occupied = await tx
      .select({ id: runs.id })
      .from(runs)
      .leftJoin(
        executionAssignments,
        eq(executionAssignments.id, runs.executionAssignmentId),
      )
      .where(
        and(
          inArray(runs.status, [...ABANDONABLE_STATUSES, "HumanWorking"]),
          or(
            eq(executionAssignments.executionHostId, host.id),
            sql`${runs.executionAssignmentId} IS NULL AND EXISTS (SELECT 1 FROM ${workspaces} w WHERE w.run_id=${runs.id}
          AND w.execution_host_id=${host.id} AND w.ownership_kind='host_owned' AND w.removed_at IS NULL)`,
          ),
        ),
      )
      .orderBy(asc(runs.id))
      .for("update", { of: runs });
    const abandonedRuns: string[] = [];
    for (const { id } of occupied)
      if (
        await abandonRunInTransaction(tx, id, {
          code: "EXECUTOR_UNAVAILABLE",
          reason: EXECUTION_HOST_PERMANENTLY_LOST,
          source: "operator",
        })
      )
        abandonedRuns.push(id);

    const held = await tx
      .update(taskLaunchIntents)
      .set({
        state: "held",
        reason: EXECUTION_HOST_PERMANENTLY_LOST,
        stateVersion: sql`${taskLaunchIntents.stateVersion} + 1`,
        leaseToken: null,
        leaseExpiresAt: null,
        dueAt: null,
        updatedAt: now,
      })
      .where(
        and(
          or(
            eq(taskLaunchIntents.effectiveExecutionHostId, host.id),
            sql`${taskLaunchIntents.preparationIdentity}->>'executionHostId' = ${host.id}`,
            sql`EXISTS (SELECT 1 FROM ${taskLaunchHostReservations} reservation
              WHERE reservation.intent_id=${taskLaunchIntents.id} AND reservation.host_id=${host.id}
              AND reservation.state='provisional')`,
          ),
          inArray(taskLaunchIntents.state, ["queued", "preparing"]),
          isNull(taskLaunchIntents.runId),
        ),
      )
      .returning();
    for (const intent of held) {
      await releaseUnboundTaskLaunchReservation(tx, intent.id);
      await emitTaskLaunchChanged(tx, intent, { type: "user", id: operatorId });
    }

    return {
      executionHostId: host.id,
      abandonedRuns,
      heldIntents: held.map(({ id }) => id),
      replayed: false,
    };
  });
  log.warn(
    { hostKey, observedBootId, operatorId, isolationEvidenceRef, ...result },
    "execution-host-permanent-loss-recorded",
  );

  return result;
}
