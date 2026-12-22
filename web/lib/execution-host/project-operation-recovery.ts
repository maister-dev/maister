import "server-only";
import { settleDependencySetup } from "./project-setup-authority";
import { holdProtectedSetup, retireUnsentProtectedSetup } from "./project-setup-isolation";
import {
  compactConfigReceipts,
  rejectConfig,
} from "./project-config-authority";
import { projectConfigPushIntents as pushes } from "@/lib/db/schema";

import type { Db } from "./db";
import type { ProjectOperationRelay } from "../../../runtime/execution-host-project-operation";

import { and, eq, isNull, lte, sql } from "drizzle-orm";
import pino from "pino";

import { failInspection } from "@/lib/project-registration-result";
import {
  projectHostOperations as ops,
  projectRegistrationIntents as intents,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { dispatchProjectOperation } from "./client";
import { transportForSelectedHostId } from "./default-transport";
import { databaseNow } from "./enrollment/invitations";
import {
  hasActiveDeliveryLease,
  readActiveDeliveryLease,
} from "./enrollment/session-lease";
import {
  applyStoredResult,
  claimProjectOperation,
  projectWorkloadControl,
  recordProjectReply,
  renewProjectClaim,
} from "./project-operations";
import { purgeExpiredProjectTransfers } from "./project-transfers";

const log = pino({ name: "project-operation-recovery" });

async function deferDelivery(
  db: Db,
  request: ProjectOperationRelay,
  stage: "before_send" | "possibly_sent",
  error: unknown,
) {
  const [id, digest, claimToken] = request.arguments;
  const reason = isMaisterError(error) ? error.code : "effect_unconfirmed";
  log.warn(
    { operationId: id, method: request.operation, reason, stage },
    "project operation deferred on original host",
  );
  if (request.operation === "retireProjectOperation") {
    await db
      .update(ops)
      .set({ updatedAt: sql`statement_timestamp()` })
      .where(
        and(
          eq(ops.id, id),
          eq(ops.receiptDigest, claimToken),
          isNull(ops.retiredAt),
        ),
      );
    return;
  }
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(ops)
      .where(
        and(
          eq(ops.id, id),
          eq(ops.claimToken, claimToken),
          eq(ops.requestDigest, digest),
        ),
      )
      .for("update");
    if (!row) return;
    const now = await databaseNow(tx);
    const unsent =
      !row.acceptedAt &&
      stage === "before_send" &&
      (request.operation === "manageProjectRemotes" ||
        request.operation === "probeProjectMcp" ||
        request.operation === "runProjectSetup" ||
        request.operation === "persistProjectConfig" ||
        request.operation === "pushProjectConfig" ||
        request.operation === "disposeProjectCheckout" ||
        request.operation === "inspectRegistrationSource");
    if (!unsent && row.purpose === "config_push" && !row.completedAt) {
      await tx
        .update(pushes)
        .set({ state: "unknown", errorReason: "push_failed", updatedAt: now })
        .where(
          and(eq(pushes.hostOperationId, row.id), eq(pushes.state, "pending")),
        );
    }
    const withdrawn =
      isMaisterError(error) &&
      (error.code === "UNAUTHORIZED" ||
        error.code === "CONFLICT" ||
        error.details?.reason === "source_not_visible");
    // Once an effect is known, a withdrawn grant allows settlement without reading the private result.
    const withheld =
      withdrawn &&
      row.purpose !== "config_commit" &&
      row.purpose !== "config_push" &&
      row.purpose !== "checkout_disposal" &&
      row.purpose !== "dependency_setup" &&
      stage === "before_send" &&
      request.operation === "transferProjectWindow" &&
      row.completedAt &&
      row.receiptDigest;
    if (withheld && row.registrationIntentId)
      await failInspection(tx, row, {
        errorCode: "UNAUTHORIZED",
        errorReason: "source_access_revoked",
      });
    const state = withheld
      ? "failed"
      : unsent
        ? "queued"
        : "reconciliation_required";
    await tx
      .update(ops)
      .set({
        state,
        leaseExpiresAt: null,
        claimToken: null,
        updatedAt: now,
        ...(withheld
          ? {
              appliedAt: now,
              errorCode: "UNAUTHORIZED",
              errorReason: "source_access_revoked",
            }
          : {}),
        nextAttemptAt: new Date(now.getTime() + 5000),
      })
      .where(eq(ops.id, id));
    if (state === "reconciliation_required") await holdProtectedSetup(tx, row);
    if (state === "failed" && row.purpose === "dependency_setup") {
      await settleDependencySetup(tx, row, "failed", now);
    }
  });
}

async function deliver(
  db: Db,
  transport: Parameters<typeof dispatchProjectOperation>[0],
  request: ProjectOperationRelay,
) {
  if (request.operation === "retireProjectOperation")
    return dispatchProjectOperation(transport, request);
  const timer = setInterval(() => {
    void renewProjectClaim(db, request)
      .then((renewed) => {
        if (!renewed) clearInterval(timer);
      })
      .catch((error) => {
        clearInterval(timer);
        log.warn(
          {
            operationId: request.arguments[0],
            errorType: error instanceof Error ? error.name : "unknown",
          },
          "project worker renewal failed",
        );
      });
  }, 25_000);
  timer.unref();
  try {
    return await dispatchProjectOperation(transport, request);
  } finally {
    clearInterval(timer);
  }
}

export async function reconcileProjectOperation(
  db: Db,
  id: string,
): Promise<void> {
  // A single pass can apply a completed result and retire its receipt. No I/O is done under the worker claim transaction.
  for (let step = 0; step < 3; step++) {
    const [row] = await db
      .select()
      .from(ops)
      .where(and(eq(ops.id, id), isNull(ops.retiredAt)));
    if (!row) return;
    const lease = await readActiveDeliveryLease(db, row.executionHostId);
    if (!lease || lease.storeId !== row.hostStoreId) return;
    const request = await claimProjectOperation(db, id);
    if (!request) return;
    let stage: "before_send" | "possibly_sent" = "before_send";
    try {
      if (await applyStoredResult(db, request)) continue;
      const transport = await transportForSelectedHostId(db, row.executionHostId);
      if (
        request.operation === "manageProjectRemotes" ||
        request.operation === "probeProjectMcp" ||
        request.operation === "runProjectSetup" ||
        request.operation === "persistProjectConfig" ||
        request.operation === "pushProjectConfig" ||
        request.operation === "disposeProjectCheckout" ||
        request.operation === "inspectRegistrationSource"
      ) {
        // Check current permission here and again when the delivering replica constructs the command.
        await projectWorkloadControl(db, lease, request);
      }
      if (
        request.operation === "persistProjectConfig" ||
        request.operation === "probeProjectMcp" ||
        request.operation === "runProjectSetup"
      ) {
        const input = await deliver(db, transport, {
          operation: "transferProjectWindow",
          arguments: request.arguments,
        });
        if (input.status !== 204 || input.body !== null)
          throw new Error("Sealed project input was not delivered");
      }
      stage = "possibly_sent";
      const result = await deliver(db, transport, request);
      if (
        request.operation === "getProjectOperationReceipt" &&
        result.status === 404 &&
        !row.acceptedAt
      ) {
        // A lookup miss alone cannot exclude delayed delivery. Fence it on the enrolled store.
        const settle = {
          ...request,
          operation: "settleProjectOperation",
        } as const;
        await recordProjectReply(
          db,
          settle,
          await deliver(db, transport, settle),
        );
        continue;
      }
      await recordProjectReply(db, request, result);
      if (request.operation === "retireProjectOperation") return;
    } catch (error) {
      await deferDelivery(db, request, stage, error);
      return;
    }
  }
}

export async function recoverProjectOperations(db: Db): Promise<void> {
  // Expiration cannot turn a possibly delivered command into a cancellation.
  await db
    .update(intents)
    .set({
      state: "expired",
      manifestSnapshot: null,
      errorCode: null,
      errorReason: null,
      updatedAt: sql`statement_timestamp()`,
    })
    .where(
      and(
        sql`${intents.state} in ('pending_consent','inspecting','reviewed','failed')`,
        lte(intents.expiresAt, sql`statement_timestamp()`),
      ),
    );
  await db.transaction(async (tx) => {
    const cancelled = await tx
      .update(ops)
      .set({
        state: "cancelled",
        nextAttemptAt: null,
        errorReason: "project_operation_expired",
        updatedAt: sql`statement_timestamp()`,
      })
      .where(
        and(
          eq(ops.state, "queued"),
          lte(ops.deadlineAt, sql`statement_timestamp()`),
        ),
      )
      .returning();
    for (const row of cancelled) {
      if (row.purpose !== "dependency_setup") continue;
      const now = await databaseNow(tx);
      await retireUnsentProtectedSetup(tx, row, now);
      await settleDependencySetup(tx, row, "failed", now);
    }
    for (const row of cancelled)
      await rejectConfig(tx, row, await databaseNow(tx));
    for (const row of cancelled)
      if (row.registrationIntentId)
        await failInspection(tx, row, {
          errorCode: "EXECUTOR_UNAVAILABLE",
          errorReason: "source_unavailable",
        });
  });
  const due = await db
    .select({ id: ops.id })
    .from(ops)
    .where(
      and(
        isNull(ops.retiredAt),
        hasActiveDeliveryLease(db, ops.executionHostId),
        sql`EXISTS (SELECT FROM execution_host_enrollments e WHERE e.host_id=${ops.executionHostId} AND e.store_id=${ops.hostStoreId})`,
        lte(ops.nextAttemptAt, sql`statement_timestamp()`),
        sql`(${ops.leaseExpiresAt} IS NULL OR ${ops.leaseExpiresAt}<=statement_timestamp())`,
      ),
    )
    .orderBy(sql`greatest(${ops.nextAttemptAt},${ops.updatedAt})`, ops.id)
    .limit(8);
  await Promise.all(
    due.map(async (row) => {
      try {
        await reconcileProjectOperation(db, row.id);
      } catch (error) {
        log.error(
          {
            operationId: row.id,
            errorType: error instanceof Error ? error.name : "unknown",
          },
          "project operation recovery failed",
        );
      }
    }),
  );
  await compactConfigReceipts(db);
  await purgeExpiredProjectTransfers(db);
}
