import "server-only";

import type { ExecutionHostControlCommand } from "../../../../runtime/execution-host-control";
import type { ObjectTransferOffer } from "../../../../runtime/execution-host-object-transfer";
import type { Db } from "@/lib/execution-host/db";

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { readProjectRunnerCheckResult, runnerCheckWorkloadControl } from "../project-runner-check";

import {
  HOST_CONTROL_MAX_BYTES,
  readCommand,
} from "../../../../runtime/execution-host-reads";
import {
  readWssCommand,
  readWssReply,
} from "../../../../runtime/execution-host-control";

import {
  executionHostLedgerRelaySchema,
  readLedgerControl,
} from "./ledger-control";
import {
  assertExecutionHostReadOwner,
  validateExecutionHostReadResult,
} from "./read-authority";
import {
  readHttpsInputOffer,
  readHttpsObjectTransfer,
} from "./https-object-data";
import { bindingControl } from "../project-binding-delivery";

import {
  executionHostDelivery,
  executionHostReadRelays,
} from "@/lib/db/schema";
import {
  authorizeDeliveryRequest,
  lockPollLease,
} from "@/lib/execution-host/enrollment/delivery-proof";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/problem";
import {
  EXECUTION_HOST_READ_WAKE_CHANNEL,
  readActiveDeliveryLease,
} from "@/lib/execution-host/enrollment/session-lease";
import {
  executionHostEventAckRelaySchema,
  requireEventAcknowledgementAuthority,
} from "@/lib/execution-host/events/outbound-delivery";
import {
  applicationLifecycle,
  isApplicationStopping,
} from "@/lib/server-lifecycle";
import { isMaisterError, MaisterError } from "@/lib/errors";

const log = pino({ name: "execution-host-https-delivery" });
const maxReceiveBytes = 2 * 1024 * 1024;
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
type DeliveryFrame = ExecutionHostControlCommand | ObjectTransferOffer;
const holdMs = 25_000;

function pollConflict(): EnrollmentProblem {
  return new EnrollmentProblem(
    409,
    "receive_already_held",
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
    await applicationLifecycle()?.ensureHttpsEventConsumer?.(
      target.hostId,
      input.sessionId,
    );
    const expires = performance.now() + holdMs;
    let nextBindingCheck = 0;

    for (;;) {
      assertAcceptingRequests();
      signal.throwIfAborted();
      const seenVersion = version;
      if (performance.now() >= nextBindingCheck) {
        nextBindingCheck = performance.now() + 1_000;
        await applicationLifecycle()?.reconcileHttpsBindings?.(target.hostId, input.sessionId);
      }
      const frames = await db.transaction(
        async (tx): Promise<DeliveryFrame[]> => {
          const { lease } = await lockPollLease(tx, input);

          if (lease.pollNonce !== input.pollNonce) throw pollConflict();
          const queued = await tx
            .select({
              id: executionHostReadRelays.id,
              request: executionHostReadRelays.request,
              sessionId: executionHostReadRelays.sessionId,
              generation: executionHostReadRelays.generation,
              requesterGatewayId: executionHostReadRelays.requesterGatewayId,
            })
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
          const frames: DeliveryFrame[] = [];
          let bytes = 1024;

          for (const row of queued) {
            const frameContext = {
              kind: "command",
              sessionId: row.sessionId,
              generation: row.generation.toString(),
              correlationId: row.id,
            };

            try {
              const transfer = readHttpsObjectTransfer(row);
              const inputTransfer = readHttpsInputOffer(row);
              const offer = transfer?.offer ?? inputTransfer?.offer;
              const ledger = executionHostLedgerRelaySchema.safeParse(
                inputTransfer?.relay ?? row.request,
              );
              const eventAck = executionHostEventAckRelaySchema.safeParse(
                row.request,
              );
              const control = transfer
                ? transfer.command.payload
                : ledger.success
                  ? await readLedgerControl(tx, lease.hostId, ledger.data)
                  : eventAck.success
                    ? {
                        operation: eventAck.data.operation,
                        arguments: eventAck.data.arguments,
                      }
                    : row.request.operation === "applyProjectBinding"
                      ? await bindingControl(tx, lease.hostId, row.request)
                      : row.request.operation === "checkProjectRunner"
                        ? await runnerCheckWorkloadControl(tx, lease, row.request)
                        : readCommand({ ...frameContext, payload: row.request }).payload;

              if (!lease.effectiveOperations.includes(control.operation))
                throw new EnrollmentProblem(
                  409,
                  "delivery_operation_unavailable",
                  "The operation is outside the active profile",
                );
              if (eventAck.success) {
                await requireEventAcknowledgementAuthority(
                  tx,
                  lease.hostId,
                  eventAck.data.arguments[0],
                  eventAck.data.claimOwner,
                );
              } else if (
                !ledger.success &&
                !transfer &&
                control.operation !== "applyProjectBinding" &&
                control.operation !== "checkProjectRunner" &&
                control.operation !== "streamRuntimeEvents"
              ) {
                await assertExecutionHostReadOwner(
                  tx,
                  lease.hostId,
                  readCommand({ ...frameContext, payload: control }).payload,
                );
              }
              const command = readWssCommand({
                ...frameContext,
                payload: control,
              });
              const frameBytes =
                Buffer.byteLength(JSON.stringify(command)) +
                1 +
                (offer ? Buffer.byteLength(JSON.stringify(offer)) + 1 : 0);

              if (frameBytes > HOST_CONTROL_MAX_BYTES)
                throw new MaisterError(
                  "PRECONDITION",
                  "The command is too large for the active channel",
                  { details: { reason: "delivery_frame_too_large" } },
                );
              if (bytes + frameBytes > maxReceiveBytes) break;
              bytes += frameBytes;
              if (offer) frames.push(offer);
              frames.push(command);
            } catch (error) {
              if (
                !isMaisterError(error) &&
                !(error instanceof EnrollmentProblem)
              )
                throw error;
              log.warn(
                {
                  hostId: lease.hostId,
                  relayId: row.id,
                  errorType: error.name,
                },
                "HTTPS delivery refused a pending command",
              );
              await tx
                .update(executionHostReadRelays)
                .set({ state: "failed", result: null, transferBytes: null })
                .where(eq(executionHostReadRelays.id, row.id));
              await tx.execute(
                sql`SELECT pg_notify(${EXECUTION_HOST_READ_WAKE_CHANNEL}, ${row.requesterGatewayId})`,
              );
            }
          }
          if (frames.length > 0)
            await tx
              .update(executionHostReadRelays)
              .set({ state: "running" })
              .where(
                inArray(
                  executionHostReadRelays.id,
                  frames.map((frame) => frame.correlationId),
                ),
              );

          return frames;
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
        reply = readWssReply(frame);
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
      const matching = and(
        eq(executionHostReadRelays.id, reply.correlationId),
        eq(executionHostReadRelays.hostId, lease.hostId),
        eq(executionHostReadRelays.sessionId, lease.sessionId),
        eq(executionHostReadRelays.generation, lease.generation),
        eq(executionHostReadRelays.ownerGatewayId, lease.gatewayId),
        eq(executionHostReadRelays.state, "running"),
        sql`${executionHostReadRelays.request}->>'operation' = ${reply.payload.operation}`,
        sql`${executionHostReadRelays.expiresAt} > statement_timestamp()`,
      );
      const [relay] = await tx
        .select({
          request: executionHostReadRelays.request,
          transferStored: sql<boolean>`${executionHostReadRelays.transferBytes} IS NOT NULL`,
          transferClaimed: executionHostReadRelays.transferClaimed,
        })
        .from(executionHostReadRelays)
        .where(matching);

      if (!relay) continue;
      const eventAck = executionHostEventAckRelaySchema.safeParse(
        relay.request,
      );
      let result = reply.payload.result;
      if (relay.request.operation === "checkProjectRunner") {
        try {
          result = readProjectRunnerCheckResult(relay.request, result);
        } catch (error) {
          if (!isMaisterError(error) || error.details?.reason !== "host_readiness_probe_unavailable") throw error;
          // A local refusal completes this relay. Never persist the raw reply or abort other frames.
          log.warn({ hostId: lease.hostId, status: result.status }, "runner check returned no usable evidence");
          result = { status: 503, body: { reason: "host_readiness_probe_unavailable" } };
        }
      }
      if (relay.request.operation === "openRuntimeObjectContent") {
        if (
          relay.transferClaimed ||
          (reply.payload.result.status < 300 && !relay.transferStored)
        )
          throw new EnrollmentProblem(
            409,
            "object_transfer_incomplete",
            "Finish the signed object transfer before confirming it",
          );
      } else if (relay.request.operation === "uploadRuntimeObject") {
        if (reply.payload.result.status < 300 && !relay.transferClaimed)
          throw new EnrollmentProblem(
            409,
            "object_transfer_incomplete",
            "Fetch the signed input range before confirming the upload",
          );
      } else if (eventAck.success) {
        await requireEventAcknowledgementAuthority(
          tx,
          lease.hostId,
          eventAck.data.arguments[0],
          eventAck.data.claimOwner,
        );
      } else if (
        relay.request.operation !== "applyProjectBinding" &&
        relay.request.operation !== "checkProjectRunner" &&
        !executionHostLedgerRelaySchema.safeParse(relay.request).success
      ) {
        const read = readCommand({
          kind: "command",
          sessionId: reply.sessionId,
          generation: reply.generation,
          correlationId: reply.correlationId,
          payload: relay.request,
        }).payload;

        try {
          await validateExecutionHostReadResult(
            tx,
            lease.hostId,
            read,
            reply.payload.result,
          );
        } catch (error) {
          if (!isMaisterError(error)) throw error;
          throw new EnrollmentProblem(
            400,
            "invalid_delivery_reply",
            "The reply does not match the requested host read",
          );
        }
      }

      const rows = await tx
        .update(executionHostReadRelays)
        .set({
          state: "done",
          result,
          ...(relay.request.operation === "uploadRuntimeObject"
            ? { transferBytes: null, transferClaimed: false }
            : {}),
        })
        .where(matching)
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
