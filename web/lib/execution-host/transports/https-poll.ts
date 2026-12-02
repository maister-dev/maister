import "server-only";

import type { ExecutionHostReadCommand } from "../../../../runtime/execution-host-reads";
import type { Db } from "@/lib/execution-host/db";

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import {
  readCommand,
  readReply,
} from "../../../../runtime/execution-host-reads";
import {
  executionHostDelivery,
  executionHostReadRelays,
} from "@/lib/db/schema";
import {
  authorizeDeliveryRequest,
  lockPollLease,
} from "@/lib/execution-host/enrollment/delivery-proof";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/redemption";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import {
  applicationLifecycle,
  isApplicationStopping,
} from "@/lib/server-lifecycle";

import { EXECUTION_HOST_READ_WAKE_CHANNEL } from "./wss-read-relay";

const deliveryScope = {
  sessionId: z.uuid(),
  generation: z.string().regex(/^[1-9][0-9]{0,18}$/u),
};
export const receiveInput = z.strictObject({
  ...deliveryScope,
  pollNonce: z.uuid(),
  previousPollNonce: z.uuid().optional(),
});
export const sendInput = z.strictObject({
  ...deliveryScope,
  frames: z.array(z.unknown()).max(64),
});
type Receive = z.infer<typeof receiveInput>;
type Send = z.infer<typeof sendInput>;
const holdMs = 25_000;

function pollConflict(): EnrollmentProblem {
  return new EnrollmentProblem(
    409,
    "duplicate_receive",
    "A different receive request owns this delivery session",
  );
}

function assertAcceptingRequests(): void {
  if (isApplicationStopping())
    throw new EnrollmentProblem(
      503,
      "gateway_draining",
      "Retry after the Web gateway restarts",
    );
}

export async function receiveHttpsFrames(
  db: Db,
  header: string | null,
  input: Receive,
  signal: AbortSignal,
) {
  assertAcceptingRequests();
  const target = await db.transaction(async (tx) => {
    const { lease } = await authorizeDeliveryRequest(
      tx,
      header,
      "receive",
      input,
    );
    if (
      lease.pollNonce &&
      (lease.pollNonce !== input.previousPollNonce ||
        lease.pollNonce === input.pollNonce)
    )
      throw pollConflict();
    await tx
      .update(executionHostDelivery)
      .set({ pollNonce: input.pollNonce })
      .where(eq(executionHostDelivery.hostId, lease.hostId));
    return { gatewayId: lease.gatewayId, hostId: lease.hostId };
  });
  let version = 0;
  let waking: (() => void) | undefined;
  const unsubscribe = applicationLifecycle()?.subscribeExecutionHostReceive?.(
    target.gatewayId,
    () => {
      version++;
      waking?.();
    },
  );
  try {
    const expires = performance.now() + holdMs;
    for (;;) {
      assertAcceptingRequests();
      signal.throwIfAborted();
      const seenVersion = version;
      const frames = await db.transaction(
        async (tx): Promise<ExecutionHostReadCommand[]> => {
          const { lease } = await lockPollLease(tx, input);
          if (lease.pollNonce !== input.pollNonce) throw pollConflict();
          const queued = await tx
            .select()
            .from(executionHostReadRelays)
            .where(
              and(
                eq(executionHostReadRelays.hostId, lease.hostId),
                eq(executionHostReadRelays.sessionId, lease.sessionId),
                eq(executionHostReadRelays.generation, lease.generation),
                eq(executionHostReadRelays.ownerGatewayId, lease.gatewayId),
                eq(executionHostReadRelays.state, "queued"),
                sql`${executionHostReadRelays.expiresAt} > statement_timestamp()`,
              ),
            )
            .orderBy(
              asc(executionHostReadRelays.createdAt),
              asc(executionHostReadRelays.id),
            )
            .limit(16)
            .for("update", { skipLocked: true });
          if (queued.length > 0)
            await tx
              .update(executionHostReadRelays)
              .set({ state: "running" })
              .where(
                inArray(
                  executionHostReadRelays.id,
                  queued.map((row) => row.id),
                ),
              );
          return queued.map((row) =>
            readCommand({
              kind: "command",
              sessionId: row.sessionId,
              generation: row.generation.toString(),
              correlationId: row.id,
              payload: row.request,
            }),
          );
        },
      );
      if (frames.length > 0 || performance.now() >= expires) {
        const authority = await readActiveDeliveryLease(db, target.hostId);
        if (
          !authority ||
          authority.sessionId !== input.sessionId ||
          authority.generation.toString() !== input.generation
        )
          throw new EnrollmentProblem(
            409,
            "stale_delivery_generation",
            "Delivery authority changed while the request was held",
          );
        return { pollNonce: input.pollNonce, frames };
      }
      if (seenVersion === version) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            waking = undefined;
            resolve();
          };
          const timer = setTimeout(
            done,
            Math.max(0, Math.min(750, expires - performance.now())),
          );
          waking = done;
          signal.addEventListener("abort", done, { once: true });
          if (signal.aborted) done();
        });
      }
    }
  } finally {
    unsubscribe?.();
    await db
      .update(executionHostDelivery)
      .set({ pollNonce: null })
      .where(
        and(
          eq(executionHostDelivery.sessionId, input.sessionId),
          eq(executionHostDelivery.pollNonce, input.pollNonce),
        ),
      );
  }
}

export async function acceptHttpsFrames(
  db: Db,
  header: string | null,
  input: Send,
): Promise<void> {
  assertAcceptingRequests();
  await db.transaction(async (tx) => {
    const { lease } = await authorizeDeliveryRequest(tx, header, "send", input);
    for (const frame of input.frames) {
      let reply;
      try {
        reply = readReply(frame);
      } catch {
        throw new EnrollmentProblem(
          400,
          "invalid_delivery_frame",
          "Send a negotiated execution host reply",
        );
      }
      if (
        reply.sessionId !== input.sessionId ||
        reply.generation !== input.generation ||
        !lease.effectiveOperations.includes(reply.payload.operation)
      )
        throw new EnrollmentProblem(
          409,
          "stale_delivery_generation",
          "The reply is outside the active session or profile",
        );
      const rows = await tx
        .update(executionHostReadRelays)
        .set({ state: "done", result: reply.payload.result })
        .where(
          and(
            eq(executionHostReadRelays.id, reply.correlationId),
            eq(executionHostReadRelays.hostId, lease.hostId),
            eq(executionHostReadRelays.sessionId, lease.sessionId),
            eq(executionHostReadRelays.generation, lease.generation),
            eq(executionHostReadRelays.ownerGatewayId, lease.gatewayId),
            eq(executionHostReadRelays.state, "running"),
            sql`${executionHostReadRelays.request}->>'operation' = ${reply.payload.operation}`,
            sql`${executionHostReadRelays.expiresAt} > statement_timestamp()`,
          ),
        )
        .returning({
          requesterGatewayId: executionHostReadRelays.requesterGatewayId,
        });
      for (const row of rows)
        await tx.execute(
          sql`SELECT pg_notify(${EXECUTION_HOST_READ_WAKE_CHANNEL}, ${row.requesterGatewayId})`,
        );
    }
  });
}
