import "server-only";

import { isProjectControl, isProjectRelay } from "../../../../runtime/execution-host-project-operation";
import { currentProjectLease } from "../project-operation-authority";
import { projectWorkloadControl, checkedProjectRelayReply } from "../project-operations";
import type { ActiveDeliveryLease } from "../enrollment/session-lease";

import type { ExecutionHostControlCommand } from "../../../../runtime/execution-host-control";
import type {
  ObjectTransferOffer,
  ObjectWindowOffer,
} from "../../../../runtime/execution-host-object-transfer";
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
  permitsExecutionHostControl,
  readWssCommand,
  readLedgerFault,
  readWssReply,
} from "../../../../runtime/execution-host-control";
import {
  MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
  readObjectWindowAck,
} from "../../../../runtime/execution-host-object-transfer";

import {
  executionHostLedgerRelaySchema,
  readLedgerControl,
  reservationFenceRelayResult,
} from "./ledger-control";
import {
  assertExecutionHostReadOwner,
  validateExecutionHostReadResult,
} from "./read-authority";
import {
  readHttpsInputOffer,
  readHttpsMultiWindowOffer,
  readHttpsObjectTransfer,
} from "./https-object-data";
import { workspaceCaptureControl } from "../workspace-capture-control";
import { workspaceOutputVerificationControl } from "../workspace-output-verification-control";
import { bindingControl } from "../project-binding-delivery";
import {
  companyBindingControl,
  companyFacadeProbeControl,
  companyRunnerCheckControl,
} from "../company-bindings";
import {
  readCompanyBindingResponse,
  readCompanyFacadeProbeResponse,
  readCompanyRunnerCheckResponse,
} from "../../../../runtime/execution-host-company-binding";
import { acknowledgeRelayWindow } from "./wss-read-relay";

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
const maxReceiveFrames = 32;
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
type DeliveryFrame =
  | ExecutionHostControlCommand
  | ObjectTransferOffer
  | ObjectWindowOffer;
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
                sql`(${executionHostReadRelays.windowExpiresAt} IS NULL OR ${executionHostReadRelays.windowExpiresAt} > statement_timestamp())`,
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
          const startedIds: string[] = [];
          const offeredWindows: Array<{ relayId: string; transferId: string }> = [];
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
              const multiWindowTransfer = readHttpsMultiWindowOffer(row);
              const offer =
                transfer?.offer ??
                inputTransfer?.offer ??
                multiWindowTransfer?.offer;
              const ledger = executionHostLedgerRelaySchema.safeParse(
                inputTransfer?.relay ??
                  multiWindowTransfer?.relay ??
                  row.request,
              );
              const eventAck = executionHostEventAckRelaySchema.safeParse(
                row.request,
              );
              const control = transfer
                ? transfer.command.payload
                : ledger.success
                  ? await readLedgerControl(tx, lease.hostId, ledger.data)
                  : row.request.operation === "captureWorkspaceAttachment"
                    ? await workspaceCaptureControl(tx, lease.hostId, row.request)
                  : row.request.operation === "verifyWorkspaceOutputs"
                    ? await workspaceOutputVerificationControl(
                        tx,
                        lease.hostId,
                        row.request,
                      )
                  : eventAck.success
                    ? {
                        operation: eventAck.data.operation,
                        arguments: eventAck.data.arguments,
                      }
                    : row.request.operation === "applyProjectBinding"
                      ? await bindingControl(tx, lease.hostId, row.request)
                      : row.request.operation === "applyCompanyBinding"
                        ? await companyBindingControl(tx, lease.hostId, row.request)
                        : row.request.operation === "probeCompanyFacade"
                          ? await companyFacadeProbeControl(tx, lease.hostId, row.request)
                          : row.request.operation === "checkCompanyRunner"
                            ? await companyRunnerCheckControl(tx, lease.hostId, row.request)
                      : isProjectRelay(row.request)
                        ? await projectWorkloadControl(tx, await currentProjectLease(tx, lease), row.request, row.id)
                      : row.request.operation === "checkProjectRunner"
                        ? await runnerCheckWorkloadControl(tx, lease, row.request)
                        : readCommand({ ...frameContext, payload: row.request }).payload;

              if (
                !permitsExecutionHostControl(lease.effectiveOperations, control) ||
                (multiWindowTransfer &&
                  !lease.effectiveOperations.includes(
                    MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
                  ))
              )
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
                control.operation !== "captureWorkspaceAttachment" &&
                control.operation !== "verifyWorkspaceOutputs" &&
                control.operation !== "applyProjectBinding" &&
                control.operation !== "applyCompanyBinding" &&
                control.operation !== "probeCompanyFacade" &&
                control.operation !== "checkCompanyRunner" &&
                !isProjectControl(control) &&
                control.operation !== "checkProjectRunner" &&
                control.operation !== "streamRuntimeEvents"
              ) {
                await assertExecutionHostReadOwner(
                  tx,
                  lease.hostId,
                  readCommand({ ...frameContext, payload: control }).payload,
                  lease.effectiveOperations,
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
              const frameCount = offer ? 2 : 1;
              if (
                bytes + frameBytes > maxReceiveBytes ||
                frames.length + frameCount > maxReceiveFrames
              )
                break;
              bytes += frameBytes;
              if (offer) frames.push(offer);
              frames.push(command);
              startedIds.push(row.id);
              if (multiWindowTransfer) {
                offeredWindows.push({
                  relayId: row.id,
                  transferId: multiWindowTransfer.offer.payload.transferId,
                });
              }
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
              const refusedBeforeDispatch = row.request.operation === "reserveRuntimeObject"
                ? reservationFenceRelayResult(error, row.request.arguments[0]) : null;
              await tx
                .update(executionHostReadRelays)
                .set({
                  state: refusedBeforeDispatch ? "done" : "failed",
                  result: refusedBeforeDispatch,
                  transferBytes: null,
                  transferClaimed: false,
                  windowLength: null,
                  windowSha256: null,
                })
                .where(eq(executionHostReadRelays.id, row.id));
              await tx.execute(
                sql`SELECT pg_notify(${EXECUTION_HOST_READ_WAKE_CHANNEL}, ${row.requesterGatewayId})`,
              );
            }
          }
          if (startedIds.length > 0)
            await tx
              .update(executionHostReadRelays)
              .set({ state: "running" })
              .where(inArray(executionHostReadRelays.id, startedIds));
          for (const offered of offeredWindows) {
            await tx
              .update(executionHostReadRelays)
              .set({
                request: sql`jsonb_set(${executionHostReadRelays.request}, '{multiWindow,offeredTransferId}', to_jsonb(${offered.transferId}::text), true)`,
              })
              .where(eq(executionHostReadRelays.id, offered.relayId));
          }

          // ADR-245: Emit continuation window_offer frames for running multi-window relays
          // whose next window is ready and not yet offered (no paired command frame).
          const continuationOffered: Array<{ relayId: string; transferId: string }> = [];
          const remainingFrames = maxReceiveFrames - frames.length;
          if (
            remainingFrames > 0 &&
            lease.effectiveOperations.includes(
              MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
            )
          ) {
            const continuations = await tx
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
                  eq(executionHostReadRelays.state, "running"),
                  eq(executionHostReadRelays.windowState, "window_ready"),
                  sql`${executionHostReadRelays.expiresAt} > statement_timestamp()`,
                  sql`(${executionHostReadRelays.windowExpiresAt} IS NULL OR ${executionHostReadRelays.windowExpiresAt} > statement_timestamp())`,
                  sql`${executionHostReadRelays.request}->'multiWindow'->>'offeredTransferId' IS DISTINCT FROM ${executionHostReadRelays.request}->'multiWindow'->'windowOffer'->>'transferId'`,
                ),
              )
              .orderBy(asc(executionHostReadRelays.windowExpiresAt))
              .limit(Math.min(8, remainingFrames))
              .for("update", { skipLocked: true });

            for (const row of continuations) {
              if (frames.length >= maxReceiveFrames) break;
              let mw;
              try {
                mw = readHttpsMultiWindowOffer(row);
              } catch (error) {
                log.warn(
                  {
                    hostId: lease.hostId,
                    relayId: row.id,
                    errorType: error instanceof Error ? error.name : "unknown",
                  },
                  "HTTPS delivery refused an invalid continuation window offer",
                );
                await tx
                  .update(executionHostReadRelays)
                  .set({
                    state: "failed",
                    result: null,
                    transferBytes: null,
                    transferClaimed: false,
                    windowLength: null,
                    windowSha256: null,
                  })
                  .where(eq(executionHostReadRelays.id, row.id));
                await tx.execute(
                  sql`SELECT pg_notify(${EXECUTION_HOST_READ_WAKE_CHANNEL}, ${row.requesterGatewayId})`,
                );
                continue;
              }
              if (!mw) continue;
              const frameBytes = Buffer.byteLength(JSON.stringify(mw.offer)) + 1;
              if (bytes + frameBytes > maxReceiveBytes) break;
              bytes += frameBytes;
              frames.push(mw.offer);
              continuationOffered.push({
                relayId: row.id,
                transferId: mw.offer.payload.transferId,
              });
            }
          }

          for (const offered of continuationOffered) {
            await tx
              .update(executionHostReadRelays)
              .set({
                request: sql`jsonb_set(${executionHostReadRelays.request}, '{multiWindow,offeredTransferId}', to_jsonb(${offered.transferId}::text), true)`,
              })
              .where(eq(executionHostReadRelays.id, offered.relayId));
          }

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
      if (
        frame &&
        typeof frame === "object" &&
        "kind" in frame &&
        frame.kind === "window_ack"
      ) {
        let ack;
        try {
          ack = readObjectWindowAck(frame);
        } catch {
          throw new EnrollmentProblem(
            400,
            "invalid_delivery_frame",
            "Send a valid window acknowledgement frame",
          );
        }
        if (
          ack.sessionId !== input.sessionId ||
          ack.generation !== input.generation ||
          !lease.effectiveOperations.includes(
            MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
          )
        ) {
          throw new EnrollmentProblem(
            409,
            "stale_delivery_generation",
            "The window ack is outside the active session or profile",
          );
        }
        const [mwRelay] = await tx
          .select({
            id: executionHostReadRelays.id,
            request: executionHostReadRelays.request,
            windowState: executionHostReadRelays.windowState,
            windowIndex: executionHostReadRelays.windowIndex,
            windowOffset: executionHostReadRelays.windowOffset,
            windowLength: executionHostReadRelays.windowLength,
            windowSha256: executionHostReadRelays.windowSha256,
            requesterGatewayId: executionHostReadRelays.requesterGatewayId,
            expiresAt: executionHostReadRelays.expiresAt,
          })
          .from(executionHostReadRelays)
          .where(
            and(
              eq(executionHostReadRelays.id, ack.correlationId),
              eq(executionHostReadRelays.hostId, lease.hostId),
              eq(executionHostReadRelays.sessionId, lease.sessionId),
              eq(executionHostReadRelays.generation, lease.generation),
              eq(executionHostReadRelays.ownerGatewayId, lease.gatewayId),
              eq(executionHostReadRelays.attemptId, ack.payload.attemptId),
              sql`${executionHostReadRelays.windowExpiresAt} > statement_timestamp()`,
              eq(executionHostReadRelays.state, "running"),
              sql`${executionHostReadRelays.expiresAt} > statement_timestamp()`,
            ),
          )
          .for("update");
        if (!mwRelay) continue;
        if (
          mwRelay.request.operation !== "uploadRuntimeObject" ||
          !("multiWindow" in mwRelay.request) ||
          !mwRelay.request.multiWindow.windowOffer ||
          mwRelay.windowState !== "window_claimed" ||
          mwRelay.windowIndex !== ack.payload.windowIndex ||
          mwRelay.windowOffset !== BigInt(ack.payload.offset) ||
          mwRelay.windowLength !== ack.payload.length ||
          mwRelay.windowSha256 !== ack.payload.windowSha256 ||
          mwRelay.request.multiWindow.windowOffer.transferId !==
            ack.payload.transferId
        ) {
          // Neither a stale success nor a stale refusal owns the current window.
          continue;
        }
        if (ack.payload.status === "failed") {
          await tx
            .update(executionHostReadRelays)
            .set({
              state: "failed",
              transferBytes: null,
              transferClaimed: false,
              windowLength: null,
              windowSha256: null,
            })
            .where(eq(executionHostReadRelays.id, mwRelay.id));
          await tx.execute(
            sql`SELECT pg_notify(${EXECUTION_HOST_READ_WAKE_CHANNEL}, ${mwRelay.requesterGatewayId})`,
          );
          continue;
        }
        const totalLength = mwRelay.request.multiWindow.totalLength;
        const offsetNum = Number(ack.payload.offset);
        const isFinal =
          totalLength === 0
            ? ack.payload.windowIndex === 0 && ack.payload.length === 0
            : offsetNum + ack.payload.length === totalLength;
        await acknowledgeRelayWindow(
          tx,
          {
            ...mwRelay,
            request: mwRelay.request,
            hostId: lease.hostId,
            ownerGatewayId: lease.gatewayId,
          },
          {
            windowIndex: ack.payload.windowIndex,
            nextOffset: offsetNum + ack.payload.length,
            isFinal,
          },
          {
            mode: "httpsPoll",
            sessionId: lease.sessionId,
            generation: lease.generation,
            gatewayId: lease.gatewayId,
          },
        );
        continue;
      }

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
        sql`(${executionHostReadRelays.windowExpiresAt} IS NULL OR ${executionHostReadRelays.windowExpiresAt} > statement_timestamp())`,
        sql`${executionHostReadRelays.expiresAt} > statement_timestamp()`,
      );
      const [relay] = await tx
        .select({
          request: executionHostReadRelays.request,
          windowState: executionHostReadRelays.windowState,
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
      const relayIdentity = {
        id: reply.correlationId,
        sessionId: lease.sessionId,
        generation: lease.generation,
        request: relay.request,
      };
      const inputTransfer = readHttpsInputOffer(relayIdentity);
      const multiWindowTransfer = readHttpsMultiWindowOffer(relayIdentity);
      const ledger = executionHostLedgerRelaySchema.safeParse(
        inputTransfer?.relay ?? multiWindowTransfer?.relay ?? relay.request,
      );
      const faultCommandId = ledger.success
        ? ledger.data.arguments[0]
        : (relay.request.operation === "uploadRuntimeObject" ||
              relay.request.operation === "captureWorkspaceAttachment" ||
              relay.request.operation === "verifyWorkspaceOutputs") &&
            Array.isArray(relay.request.arguments) &&
            typeof relay.request.arguments[0] === "string"
          ? relay.request.arguments[0]
          : undefined;
      try {
        readLedgerFault(
          result,
          lease.effectiveOperations,
          reply.correlationId,
          faultCommandId,
        );
      } catch {
        throw new EnrollmentProblem(
          400,
          "invalid_delivery_reply",
          "The ledger disposition does not match its command",
        );
      }
      if (relay.request.operation === "applyCompanyBinding" && result.status === 200) {
        if (!readCompanyBindingResponse(result.body)) {
          throw new EnrollmentProblem(
            400,
            "invalid_delivery_reply",
            "The company binding reply does not match the contract",
          );
        }
      }
      if (relay.request.operation === "probeCompanyFacade" && result.status === 200) {
        if (!readCompanyFacadeProbeResponse(result.body)) {
          throw new EnrollmentProblem(
            400,
            "invalid_delivery_reply",
            "The company facade probe reply does not match the contract",
          );
        }
      }
      if (relay.request.operation === "checkCompanyRunner" && result.status === 200) {
        if (!readCompanyRunnerCheckResponse(result.body)) {
          throw new EnrollmentProblem(
            400,
            "invalid_delivery_reply",
            "The company runner check reply does not match the contract",
          );
        }
      }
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
      if (isProjectRelay(relay.request)) {
        let projectLease: ActiveDeliveryLease;
        try {
          projectLease = await currentProjectLease(tx, lease);
        } catch (error) {
          if (isMaisterError(error) && error.code === "CONFLICT")
            throw new EnrollmentProblem(
              409,
              "stale_delivery_generation",
              "The delivery lease changed before recording the project reply",
            );
          throw error;
        }
        try {
          result = checkedProjectRelayReply(
            projectLease,
            relay.request,
            result,
          );
        } catch (error) {
          if (isMaisterError(error) || error instanceof Error)
            throw new EnrollmentProblem(
              400,
              "invalid_delivery_reply",
              "The project operation reply does not match its request",
            );
          throw error;
        }
      } else if (relay.request.operation === "openRuntimeObjectContent") {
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
        if (relay.windowState !== "single") {
          if (
            reply.payload.result.status < 300 &&
            relay.windowState !== "awaiting_final_reply"
          )
            throw new EnrollmentProblem(
              409,
              "object_transfer_incomplete",
              "Finish all signed upload windows before confirming the upload",
            );
        } else if (reply.payload.result.status < 300 && !relay.transferClaimed)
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
        relay.request.operation !== "captureWorkspaceAttachment" &&
        relay.request.operation !== "verifyWorkspaceOutputs" &&
        relay.request.operation !== "applyProjectBinding" &&
        relay.request.operation !== "applyCompanyBinding" &&
        relay.request.operation !== "probeCompanyFacade" &&
        relay.request.operation !== "checkCompanyRunner" &&
        relay.request.operation !== "checkProjectRunner" &&
        !ledger.success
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
            ? {
                transferBytes: null,
                transferClaimed: false,
                ...(relay.windowState !== "single"
                  ? { windowLength: null, windowSha256: null }
                  : {}),
              }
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
