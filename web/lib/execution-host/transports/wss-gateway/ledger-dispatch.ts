import type { ExecutionCommand } from "@/lib/db/schema";
import type {
  CommandRetirementAck,
  CommandRetirementRequest,
} from "@/lib/execution-host/contracts";
import type { Db } from "@/lib/execution-host/db";
import type { ActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import type {
  ExecutionHostControl,
  ExecutionHostLedgerOperation,
  ExecutionHostLedgerRelay,
} from "../../../../../runtime/execution-host-control";
import type {
  ExecutionHostRead,
  ExecutionHostReadResult,
} from "../../../../../runtime/execution-host-reads";
import type { WssReadRelayHandle } from "./types";

import { z } from "zod";

import {
  permitsExecutionHostControl,
  readLedgerFault,
} from "../../../../../runtime/execution-host-control";

import {
  readLedgerCommand,
  readLedgerCommandIdentity,
  readLedgerControl,
  renderLedgerControl,
  reservationFenceRelayResult,
  runtimeObjectReservationFence,
} from "../ledger-control";
import { unknownCommandOutcome } from "./types";

import { requiresOrdinaryReceipt } from "@/lib/execution-host/command-authority";
import {
  assertCommandReceipt,
  readTransportCommandReceipt,
} from "@/lib/execution-host/command-receipt";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import {
  OUTBOUND_RECEIPT_UNPROVEN,
  recordOutboundPreflightRefusal,
} from "@/lib/execution-host/outbound-command-continuity";
import { readCommandRetirementProof } from "@/lib/execution-host/retirement";
import { MaisterError } from "@/lib/errors";
import { supervisorErrorToMaister } from "@/lib/supervisor-client";

export function createLedgerDispatcher(input: {
  db: Db;
  gatewayId: string;
  dispatchLocal: (
    lease: ActiveDeliveryLease,
    request: ExecutionHostControl,
  ) => Promise<ExecutionHostReadResult>;
  revalidateLedgerLease: (
    lease: ActiveDeliveryLease,
  ) => Promise<ActiveDeliveryLease>;
  getRelay: () => WssReadRelayHandle;
  read: (
    hostId: string,
    request: ExecutionHostRead,
  ) => Promise<ExecutionHostReadResult>;
}) {
  const { db, gatewayId, dispatchLocal, revalidateLedgerLease, getRelay, read } =
    input;

  async function dispatchLedgerCommandLocal(
    lease: ActiveDeliveryLease,
    request: ExecutionHostLedgerRelay,
  ): Promise<ExecutionHostReadResult> {
    const command = await readLedgerControl(db, lease.hostId, request).catch(
      (error: unknown) => {
        const result =
          request.operation === "reserveRuntimeObject"
            ? reservationFenceRelayResult(error, request.arguments[0])
            : null;

        if (result) return result;
        throw error;
      },
    );

    if ("unsentReservationId" in command) return command;

    return dispatchLocal(await revalidateLedgerLease(lease), command);
  }

  async function handleLedgerFaultReply(
    result: ExecutionHostReadResult,
    effectiveOperations: readonly string[],
    operation: ExecutionHostLedgerOperation,
    commandId: string,
    attempt?: ExecutionCommand,
  ): Promise<void> {
    // Both relay owners have already bound the disposition to their exact frame.
    if (
      result.status !== 503 ||
      !result.body ||
      typeof result.body !== "object" ||
      !("correlationId" in result.body) ||
      typeof result.body.correlationId !== "string"
    )
      return;
    const fault = readLedgerFault(
      result,
      effectiveOperations,
      result.body.correlationId,
      commandId,
    );

    if (fault?.outcome === "unknown")
      throw unknownCommandOutcome(operation, fault.reason);
    if (fault?.outcome === "not_sent") {
      const refusal = new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The connector refused local admission before dispatch",
        {
          details: {
            reason: fault.reason,
            operation,
            transport: "not_sent",
          },
        },
      );

      await recordOutboundPreflightRefusal(db, attempt, refusal);
      throw refusal;
    }
  }

  async function deliverLedgerCommand(
    hostId: string,
    request: ExecutionHostLedgerRelay,
    attempt?: ExecutionCommand,
    control?: ExecutionHostControl,
  ): Promise<ExecutionHostReadResult> {
    const lease = await readActiveDeliveryLease(db, hostId);

    if (!lease) {
      const refusal = new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The original execution host has no active delivery lease",
        {
          details: {
            reason: "execution_host_lease_unavailable",
            transport: "not_sent",
          },
        },
      );

      await recordOutboundPreflightRefusal(db, attempt, refusal);
      throw refusal;
    }
    const permitted = control
      ? permitsExecutionHostControl(lease.effectiveOperations, control)
      : lease.effectiveOperations.includes(request.operation);

    if (!permitted) {
      const refusal = new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The original execution host is waiting for a capable transport",
        {
          details: {
            reason: "waiting_for_transport_capability",
            transport: "not_sent",
            hostId,
            operation: request.operation,
            mode: lease.mode,
          },
        },
      );

      await recordOutboundPreflightRefusal(db, attempt, refusal);
      throw refusal;
    }
    const delivery =
      lease.mode === "wss" && lease.gatewayId === gatewayId
        ? dispatchLedgerCommandLocal(lease, request)
        : getRelay().request(hostId, lease, request);

    const result = await delivery.catch((cause: unknown) => {
      throw unknownCommandOutcome(request.operation, "network", cause);
    });

    if (
      request.operation === "reserveRuntimeObject" &&
      "unsentReservationId" in result &&
      result.unsentReservationId === request.arguments[0]
    )
      throw runtimeObjectReservationFence(request.arguments[0]);
    await handleLedgerFaultReply(
      result,
      lease.effectiveOperations,
      request.operation,
      request.arguments[0],
      attempt,
    );

    return result;
  }

  async function recoverLedgerReply(
    hostId: string,
    request: ExecutionHostLedgerRelay,
    witness: Awaited<ReturnType<typeof readLedgerCommand>>,
  ): Promise<ExecutionHostReadResult | undefined> {
    if (!witness.owner) return;
    const { command, hostKey } = witness.owner;

    if (!requiresOrdinaryReceipt(command)) return;
    let result: ExecutionHostReadResult;

    try {
      result = await read(hostId, {
        operation: "getCommandReceipt",
        arguments: [command.id],
      });
    } catch (error) {
      throw unknownCommandOutcome(
        request.operation,
        "command_receipt_unavailable",
        error,
      );
    }
    if (result.status === 404) {
      // This call has already checked the immutable catalogue binding and the exact
      // size and digest of the bytes. The host's restartable writer fences the same ID.
      if (request.operation === "uploadRuntimeObject") return;
      throw unknownCommandOutcome(request.operation, OUTBOUND_RECEIPT_UNPROVEN);
    }
    if (result.status !== 200)
      throw unknownCommandOutcome(
        request.operation,
        "command_receipt_unavailable",
      );

    try {
      const receipt = readTransportCommandReceipt(result.body);

      assertCommandReceipt(command, hostKey, receipt);
      if (request.operation === "startPrompt" && receipt.phase !== "rejected")
        return {
          status: 202,
          body: { state: "accepted", commandId: receipt.commandId },
        };
      if (
        receipt.phase === "accepted" &&
        request.operation === "uploadRuntimeObject"
      )
        return;
      if (receipt.phase === "accepted")
        throw unknownCommandOutcome(
          request.operation,
          "command_receipt_pending",
        );
      if (
        request.operation === "steer" &&
        receipt.httpStatus === 200 &&
        receipt.body &&
        typeof receipt.body === "object"
      )
        return { status: 200, body: { ...receipt.body, replayed: true } };

      return {
        status: receipt.httpStatus,
        body: receipt.httpStatus === 204 ? null : receipt.body,
      };
    } catch (error) {
      if (error instanceof MaisterError) throw error;
      throw unknownCommandOutcome(
        request.operation,
        "command_receipt_untrusted",
        error,
      );
    }
  }

  async function sendLedgerCommand(
    hostId: string,
    request: ExecutionHostLedgerRelay,
  ) {
    const identity = await readLedgerCommandIdentity(db, hostId, request);
    const recovered =
      identity.owner && requiresOrdinaryReceipt(identity.owner.command)
        ? await recoverLedgerReply(hostId, request, identity)
        : undefined;
    let witness = identity;
    let control: ExecutionHostControl;
    let result: ExecutionHostReadResult;

    if (recovered) {
      control = renderLedgerControl(request, identity);
      result = recovered;
    } else {
      witness = await readLedgerCommand(db, hostId, request);
      control = renderLedgerControl(request, witness);
      result = await deliverLedgerCommand(
        hostId,
        request,
        witness.owner?.command,
        control,
      );
    }
    const { target } = witness;

    if (request.operation === "deleteSession" && result.status === 404)
      return { result, target };
    if (result.status >= 400) {
      const refusal = supervisorErrorToMaister(
        result.status,
        result.body,
        "ACP_PROTOCOL",
      );

      if (request.operation === "deliverInput") {
        if (
          (result.status === 404 || result.status === 410) &&
          refusal.details?.reason !== "assignment_fenced"
        )
          throw new MaisterError("HITL_TIMEOUT", refusal.message, {
            details: refusal.details,
          });
        if (result.status >= 500)
          throw new MaisterError("EXECUTOR_UNAVAILABLE", refusal.message, {
            details: refusal.details,
          });
      }
      throw refusal;
    }

    return { result, target, control };
  }

  async function retireCommand(
    hostId: string,
    commandId: string,
    proof: CommandRetirementRequest,
  ): Promise<CommandRetirementAck> {
    const expected = await readCommandRetirementProof(db, hostId, commandId);

    if (
      expected.assignmentEpoch !== proof.assignmentEpoch ||
      expected.expectedPhase !== proof.expectedPhase ||
      expected.expectedRequestSha256 !== proof.expectedRequestSha256
    )
      throw new MaisterError(
        "CONFLICT",
        "The proposed retirement proof differs from the recorded command witness",
        {
          details: { reason: "invalid_retirement_proof", commandId },
        },
      );
    const result = await deliverLedgerCommand(hostId, {
      operation: "retireCommand",
      arguments: [commandId],
    });

    if (result.status >= 400)
      throw supervisorErrorToMaister(
        result.status,
        result.body,
        "PRECONDITION",
      );
    const ack = z
      .strictObject({
        commandId: z.literal(commandId),
        requestSha256: z.literal(expected.expectedRequestSha256),
        phase: z.literal(expected.expectedPhase),
        retiredAt: z.iso.datetime({ offset: true }),
        compacted: z.boolean(),
      })
      .safeParse(result.body);

    if (result.status !== 200 || !ack.success)
      throw unknownCommandOutcome("retireCommand", "invalid_retirement_reply");

    return ack.data;
  }

  return {
    dispatchLedgerCommandLocal,
    handleLedgerFaultReply,
    deliverLedgerCommand,
    recoverLedgerReply,
    sendLedgerCommand,
    retireCommand,
  };
}
