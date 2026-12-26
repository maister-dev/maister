import type { ExecutionCommand } from "@/lib/db/schema";
import type {
  RuntimeObjectContentStream,
  RuntimeObjectMetadata,
  RuntimeObjectReadOptions,
} from "@/lib/execution-host/contracts";
import type { Db } from "@/lib/execution-host/db";
import type { ActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import type { ImmutableObjectReference } from "../../../../../runtime/command-evidence";
import type {
  ExecutionHostControl,
  ExecutionHostLedgerOperation,
  ExecutionHostLedgerRelay,
} from "../../../../../runtime/execution-host-control";
import type {
  ObjectDataCommand,
  ObjectTransferOffer,
  ObjectWindowAck,
  ObjectWindowOffer,
} from "../../../../../runtime/execution-host-object-transfer";
import type { ExecutionHostReadResult } from "../../../../../runtime/execution-host-reads";
import type { createWssObjectDataGateway } from "../wss-object-data";
import type {
  MultiWindowRelayConsumerHelpers,
  MultiWindowUploadRelayRow,
  MultiWindowUploadSource,
  UploadCommand,
} from "../wss-read-relay/lease-and-ack";
import type { ReaderEntry, WssReadRelayHandle } from "./types";

import { createHash } from "node:crypto";

import { WebSocket } from "ws";

import {
  MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS,
  MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
} from "../../../../../runtime/execution-host-object-transfer";
import {
  MAX_LOGICAL_OBJECT_BYTES,
  MAX_OBJECT_RESPONSE_BYTES,
  objectDigest,
  objectEtag,
} from "../../../../../runtime/object-integrity";

import {
  readLedgerCommand,
  readLedgerCommandIdentity,
  renderLedgerControl,
} from "../ledger-control";
import { databaseNowMs, databaseRemainingMs } from "../wss-read-relay";
import {
  objectResponseHeaders,
  unavailable,
  unknownCommandOutcome,
} from "./types";

import { requiresOrdinaryReceipt } from "@/lib/execution-host/command-authority";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import {
  OUTBOUND_RECEIPT_UNPROVEN,
  recordOutboundPreflightRefusal,
} from "@/lib/execution-host/outbound-command-continuity";
import {
  findAvailableRuntimeObjectSeal,
  readRuntimeObjectMetadata,
} from "@/lib/execution-host/runtime-object-metadata";
import { runtimeObjectResponseIntegrityError } from "@/lib/execution-host/runtime-object-response";
import { MaisterError } from "@/lib/errors";
import { supervisorErrorToMaister } from "@/lib/supervisor-client";

export function createObjectTransferHandler(input: {
  db: Db;
  gatewayId: string;
  objectData: ReturnType<typeof createWssObjectDataGateway>;
  readers: Map<string, ReaderEntry>;
  dispatchLocal: (
    lease: ActiveDeliveryLease,
    request: ExecutionHostControl,
    transfer?: ObjectTransferOffer | ObjectWindowOffer,
    onWindowAck?: (ack: ObjectWindowAck) => void,
    timeoutMsOverride?: number,
  ) => Promise<ExecutionHostReadResult>;
  revalidateLedgerLease: (
    lease: ActiveDeliveryLease,
  ) => Promise<ActiveDeliveryLease>;
  sendLedgerCommand: (
    hostId: string,
    request: ExecutionHostLedgerRelay,
  ) => Promise<{
    result: ExecutionHostReadResult;
    target: string | null;
    control?: ExecutionHostControl;
  }>;
  recoverLedgerReply: (
    hostId: string,
    request: ExecutionHostLedgerRelay,
    witness: Awaited<ReturnType<typeof readLedgerCommand>>,
  ) => Promise<ExecutionHostReadResult | undefined>;
  handleLedgerFaultReply: (
    result: ExecutionHostReadResult,
    effectiveOperations: readonly string[],
    operation: ExecutionHostLedgerOperation,
    commandId: string,
    attempt?: ExecutionCommand,
  ) => Promise<void>;
  getRelay: () => WssReadRelayHandle;
}) {
  const {
    db,
    gatewayId,
    objectData,
    readers,
    dispatchLocal,
    revalidateLedgerLease,
    sendLedgerCommand,
    recoverLedgerReply,
    handleLedgerFaultReply,
    getRelay,
  } = input;

  async function reserveRuntimeObject(
    hostId: string,
    commandId: string,
  ): Promise<RuntimeObjectMetadata> {
    const { result, target } = await sendLedgerCommand(hostId, {
      operation: "reserveRuntimeObject",
      arguments: [commandId],
    });
    let metadata: RuntimeObjectMetadata;

    try {
      metadata = readRuntimeObjectMetadata(result.body);
    } catch (error) {
      throw unknownCommandOutcome(
        "reserveRuntimeObject",
        "invalid_object_reservation_reply",
        error,
      );
    }
    if (
      result.status !== 201 ||
      metadata.objectId !== target ||
      (metadata.state !== "pending" && metadata.state !== "available")
    )
      throw unknownCommandOutcome(
        "reserveRuntimeObject",
        "invalid_object_reservation_reply",
      );

    return metadata;
  }

  async function deleteRuntimeObject(
    hostId: string,
    commandId: string,
  ): Promise<void> {
    const { result } = await sendLedgerCommand(hostId, {
      operation: "deleteRuntimeObject",
      arguments: [commandId],
    });

    if (result.status !== 204 || result.body !== null)
      throw unknownCommandOutcome(
        "deleteRuntimeObject",
        "invalid_object_delete_reply",
      );
  }

  function checkedUpload(
    witness: Awaited<ReturnType<typeof readLedgerCommand>>,
    bytes: Uint8Array,
    opts?: { multiWindowV2?: boolean },
  ) {
    const { owner, target } = witness;

    if (!owner)
      throw unavailable(
        "execution_host_command_not_owned",
        "The upload command has no committed owner",
      );
    const { command } = owner;
    const { generation, sizeBytes, sha256 } = command.payload;

    if (
      !target ||
      typeof generation !== "number" ||
      !Number.isSafeInteger(generation) ||
      generation < 1 ||
      typeof sha256 !== "string" ||
      sizeBytes !== bytes.byteLength ||
      createHash("sha256").update(bytes).digest("hex") !== sha256
    )
      throw new MaisterError(
        "CONFLICT",
        "Runtime object upload differs from its committed declaration",
        {
          details: { reason: "runtime_object_integrity_mismatch" },
        },
      );
    const maxBytes = opts?.multiWindowV2
      ? MAX_LOGICAL_OBJECT_BYTES
      : MAX_OBJECT_RESPONSE_BYTES;

    if (bytes.byteLength > maxBytes)
      throw new MaisterError(
        "PRECONDITION",
        "Runtime object upload exceeds the transfer window",
        {
          details: { reason: "runtime_object_too_large" },
        },
      );

    return { target, generation, sizeBytes, sha256 };
  }

  async function assertUploadWitnessCurrent(
    hostId: string,
    upload: ExecutionHostLedgerRelay,
    expected: Awaited<ReturnType<typeof readLedgerCommand>>,
  ): Promise<void> {
    const observed = await readLedgerCommand(db, hostId, upload);

    if (
      !observed.owner ||
      !expected.owner ||
      observed.owner.command.attempts !== expected.owner.command.attempts ||
      observed.owner.command.executionAssignmentId !==
        expected.owner.command.executionAssignmentId ||
      observed.owner.command.assignmentEpoch !==
        expected.owner.command.assignmentEpoch
    ) {
      throw unavailable(
        "execution_host_command_not_owned",
        "The upload command attempt or assignment changed before the next window",
      );
    }
  }

  async function sendWssObjectUpload(
    lease: ActiveDeliveryLease,
    upload: ExecutionHostLedgerRelay,
    witness: Awaited<ReturnType<typeof readLedgerCommand>>,
    sha256: string,
    bytes: Uint8Array,
  ): Promise<ExecutionHostReadResult> {
    const current = await revalidateLedgerLease(lease);
    const ticket = objectData.offerUpload(
      current,
      sha256,
      bytes,
      await databaseNowMs(db),
    );

    try {
      const [result] = await Promise.all([
        dispatchLocal(
          current,
          renderLedgerControl(upload, witness),
          ticket.offer,
        ),
        ticket.attached,
      ]);

      return result;
    } finally {
      ticket.cancel();
    }
  }

  async function sendWssMultiWindowUpload(
    lease: ActiveDeliveryLease,
    upload: ExecutionHostLedgerRelay,
    witness: Awaited<ReturnType<typeof readLedgerCommand>>,
    relayConsumer: {
      correlationId: string;
      attemptId: string;
      attemptExpiresAtMs: number;
      helpers: MultiWindowRelayConsumerHelpers;
    },
  ): Promise<ExecutionHostReadResult> {
    const current = await revalidateLedgerLease(lease);

    if (
      !current.effectiveOperations.includes(
        MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
      )
    ) {
      throw unavailable(
        "execution_host_operation_unavailable",
        "The execution host did not negotiate multi-window runtime object upload",
      );
    }
    const reader = current.attachmentId
      ? readers.get(current.attachmentId)
      : undefined;

    if (
      current.gatewayId !== gatewayId ||
      !reader ||
      reader.socket.readyState !== WebSocket.OPEN
    ) {
      throw unavailable(
        "execution_host_gateway_unavailable",
        "The host has no live WSS channel on this Web instance",
      );
    }

    const { attemptId, correlationId, attemptExpiresAtMs, helpers } =
      relayConsumer;
    let onAck: ((ack: ObjectWindowAck) => void) | undefined;
    let finalReply: Promise<ExecutionHostReadResult> | undefined;
    const earlyError = Promise.withResolvers<ExecutionHostReadResult>();
    const abort = new AbortController();

    try {
      for (let index = 0; ; index++) {
        const claimed =
          index === 0
            ? await helpers.claimWindow(0)
            : await Promise.race([
                helpers.waitAndClaimWindow(index, abort.signal),
                earlyError.promise,
              ]);

        if ("status" in claimed) return claimed;
        const claimedAt = performance.now();

        if (index > 0) {
          const liveLease = await revalidateLedgerLease(current);

          if (liveLease.attachmentId !== current.attachmentId) {
            throw unavailable(
              "execution_host_lease_changed",
              "Execution host attachment changed before the next window",
            );
          }
          await assertUploadWitnessCurrent(current.hostId, upload, witness);
        }
        const elapsedSinceClaimMs = performance.now() - claimedAt;
        const payload = claimed.windowOffer;
        const offer: ObjectWindowOffer = {
          kind: "window_offer",
          sessionId: current.sessionId,
          generation: current.generation.toString(),
          correlationId,
          payload,
        };
        const remaining =
          (claimed.windowRemainingMs ?? 0) - elapsedSinceClaimMs;
        const ticketMs =
          Date.parse(payload.expiresAt) -
          claimed.dbNowMs -
          elapsedSinceClaimMs;
        const attemptRemaining =
          claimed.attemptRemainingMs - elapsedSinceClaimMs;

        if (
          !Number.isFinite(remaining) ||
          !Number.isFinite(ticketMs) ||
          !Number.isFinite(attemptRemaining) ||
          remaining <= 0 ||
          ticketMs <= 0 ||
          attemptRemaining <= 0
        )
          throw unavailable(
            "execution_host_read_timeout",
            "Upload window expired before dispatch",
          );

        const ticket = objectData.offerUploadWindow(
          current,
          offer,
          claimed.bytes,
          ticketMs,
        );
        const ack = Promise.withResolvers<void>();

        onAck = ({ payload: incoming }) => {
          if (
            incoming.attemptId !== attemptId ||
            incoming.windowIndex !== index ||
            incoming.transferId !== payload.transferId ||
            incoming.offset !== payload.offset ||
            incoming.length !== payload.length ||
            incoming.windowSha256 !== payload.windowSha256
          )
            return;
          if (incoming.status === "accepted") ack.resolve();
          else
            ack.reject(
              unavailable(
                "object_transfer_window_failed",
                "Execution host rejected upload window",
              ),
            );
        };
        const timer = setTimeout(
          () =>
            ack.reject(
              unavailable(
                "execution_host_read_timeout",
                "Execution host window ack timed out",
              ),
            ),
          Math.max(1, Math.floor(remaining)),
        );

        timer.unref();
        try {
          let sending: Promise<void> | undefined;

          if (!finalReply) {
            finalReply = dispatchLocal(
              current,
              renderLedgerControl(upload, witness),
              offer,
              (frame) => onAck?.(frame),
              Math.max(1, Math.floor(attemptRemaining)),
            );
            // A refusal may arrive before the data socket attaches. A success
            // can race the last ACK transaction and must wait for that proof.
            void finalReply.then((result) => {
              if (result.status >= 400) {
                earlyError.resolve(result);
              }
            }, earlyError.reject);
          } else {
            sending = new Promise<void>((resolve, reject) =>
              reader.socket.send(JSON.stringify(offer), (error) =>
                error ? reject(error) : resolve(),
              ),
            );
          }
          const refusal = await Promise.race([
            Promise.all([ticket.attached, ack.promise, sending]).then(
              () => undefined,
            ),
            earlyError.promise,
          ]);

          if (refusal) return refusal;
          const advanced = await helpers.acknowledgeWindow({
            windowIndex: index,
            nextOffset: claimed.offset + payload.length,
            isFinal: claimed.isFinal,
            lease: {
              mode: "wss",
              sessionId: current.sessionId,
              generation: current.generation,
              gatewayId: current.gatewayId,
              attachmentId: current.attachmentId,
            },
          });

          if (!advanced)
            throw unavailable(
              "execution_host_read_timeout",
              "Upload window expired before acknowledgement",
            );
        } finally {
          onAck = undefined;
          clearTimeout(timer);
          ticket.cancel();
        }
        if (claimed.isFinal) break;
      }

      if (!finalReply)
        throw unavailable(
          "execution_host_read_timeout",
          "Execution host final upload reply was never initiated",
        );
      const finalAttemptRemainingMs = await databaseRemainingMs(
        db,
        new Date(attemptExpiresAtMs),
      );
      const finalReplyBudgetMs = Math.floor(
        Math.min(MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS, finalAttemptRemainingMs),
      );

      if (finalReplyBudgetMs <= 0)
        throw unavailable(
          "execution_host_read_timeout",
          "Execution host final upload reply timed out",
        );
      const timeout = Promise.withResolvers<never>();
      const timer = setTimeout(
        () =>
          timeout.reject(
            unavailable(
              "execution_host_read_timeout",
              "Execution host final upload reply timed out",
            ),
          ),
        finalReplyBudgetMs,
      );

      timer.unref();
      try {
        return await Promise.race([finalReply, timeout.promise]);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      abort.abort();
      const pendingEntry = reader.pending.get(correlationId);

      if (pendingEntry) {
        clearTimeout(pendingEntry.deadline);
        reader.pending.delete(correlationId);
      }
    }
  }

  async function uploadRuntimeObject(
    hostId: string,
    commandId: string,
    bytes?: Uint8Array,
    readWindow?: (offset: number, length: number) => Promise<Uint8Array>,
  ): Promise<RuntimeObjectMetadata> {
    const upload = {
      operation: "uploadRuntimeObject",
      arguments: [commandId],
    } satisfies ExecutionHostLedgerRelay;
    const identity = await readLedgerCommandIdentity(db, hostId, upload);

    if (!identity.owner)
      throw unavailable(
        "execution_host_command_not_owned",
        "The upload command has no committed owner",
      );
    const recovered = requiresOrdinaryReceipt(identity.owner.command)
      ? await (async () => {
          try {
            return await recoverLedgerReply(hostId, upload, identity);
          } catch (error) {
            if (
              error instanceof MaisterError &&
              (error.details?.reason === OUTBOUND_RECEIPT_UNPROVEN ||
                error.details?.reason === "runtime_object_integrity_mismatch" ||
                error.details?.reason === "runtime_object_upload_interrupted")
            )
              throw error;
            throw unknownCommandOutcome("uploadRuntimeObject", "network", error);
          }
        })()
      : undefined;

    let target: string;
    let generation: number;
    let sizeBytes: number;
    let sha256: string;
    let result: ExecutionHostReadResult;

    if (recovered) {
      const declaredSize = identity.owner.command.payload.sizeBytes;
      const declaredGen = identity.owner.command.payload.generation;
      const declaredSha = identity.owner.command.payload.sha256;

      if (
        !identity.target ||
        typeof declaredGen !== "number" ||
        !Number.isSafeInteger(declaredGen) ||
        declaredGen < 1 ||
        typeof declaredSize !== "number" ||
        !Number.isSafeInteger(declaredSize) ||
        declaredSize < 0 ||
        typeof declaredSha !== "string"
      ) {
        throw new MaisterError(
          "CONFLICT",
          "Runtime object upload differs from its committed declaration",
          { details: { reason: "runtime_object_integrity_mismatch" } },
        );
      }
      target = identity.target;
      generation = declaredGen;
      sizeBytes = declaredSize;
      sha256 = declaredSha;
      result = recovered;
    } else {
      const witness = await readLedgerCommand(db, hostId, upload);

      if (!witness.owner)
        throw unavailable(
          "execution_host_command_not_owned",
          "The upload command has no committed owner",
        );
      const lease = await readActiveDeliveryLease(db, hostId);

      if (!lease || !lease.effectiveOperations.includes("uploadRuntimeObject")) {
        if (requiresOrdinaryReceipt(witness.owner.command))
          throw unknownCommandOutcome(
            "uploadRuntimeObject",
            "runtime_object_upload_interrupted",
          );
        const refusal = new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "The Web socket owner cannot upload this runtime object",
          {
            details: {
              reason: !lease
                ? "execution_host_lease_unavailable"
                : "execution_host_operation_unavailable",
              transport: "not_sent",
            },
          },
        );

        await recordOutboundPreflightRefusal(db, witness.owner.command, refusal);
        throw refusal;
      }
      const supportsMultiWindow = lease.effectiveOperations.includes(
        MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
      );
      const declaredSize = witness.owner.command.payload.sizeBytes;
      const declaredGen = witness.owner.command.payload.generation;
      const declaredSha = witness.owner.command.payload.sha256;

      let singleWindowBytes: Uint8Array | undefined = bytes;
      let baseReadWindow: (offset: number, length: number) => Promise<Uint8Array>;

      if (bytes !== undefined) {
        ({ target, generation, sizeBytes, sha256 } = checkedUpload(
          witness,
          bytes,
          { multiWindowV2: supportsMultiWindow },
        ));
        const fixedBytes = bytes;

        baseReadWindow =
          readWindow ??
          (async (offset: number, length: number) =>
            fixedBytes.subarray(offset, offset + length));
      } else {
        if (
          !readWindow ||
          !witness.target ||
          typeof declaredGen !== "number" ||
          !Number.isSafeInteger(declaredGen) ||
          declaredGen < 1 ||
          typeof declaredSize !== "number" ||
          !Number.isSafeInteger(declaredSize) ||
          declaredSize < 0 ||
          typeof declaredSha !== "string"
        ) {
          throw new MaisterError(
            "CONFLICT",
            "Runtime object upload differs from its committed declaration",
            { details: { reason: "runtime_object_integrity_mismatch" } },
          );
        }
        const maxBytes = supportsMultiWindow
          ? MAX_LOGICAL_OBJECT_BYTES
          : MAX_OBJECT_RESPONSE_BYTES;

        if (declaredSize > maxBytes) {
          throw new MaisterError(
            "PRECONDITION",
            "Runtime object upload exceeds the transfer window",
            { details: { reason: "runtime_object_too_large" } },
          );
        }
        target = witness.target;
        generation = declaredGen;
        sizeBytes = declaredSize;
        sha256 = declaredSha;
        baseReadWindow = readWindow;
      }

      const useMultiWindow =
        supportsMultiWindow &&
        (sizeBytes > MAX_OBJECT_RESPONSE_BYTES || sizeBytes === 0);
      let preSendReadError: MaisterError | null = null;
      const source: MultiWindowUploadSource = {
        totalLength: sizeBytes,
        objectSha256: sha256,
        generation,
        assignmentId: witness.owner.command.executionAssignmentId,
        commandAttempts: witness.owner.command.attempts,
        readWindow: async (offset, length) => {
          if (offset > 0) {
            await assertUploadWitnessCurrent(hostId, upload, witness);
          }
          try {
            return await baseReadWindow(offset, length);
          } catch (error) {
            if (offset === 0 && error instanceof MaisterError) {
              preSendReadError = error;
            }
            throw error;
          }
        },
      };
      const runUploadTransport = async <T>(
        step: () => Promise<T>,
      ): Promise<T> => {
        try {
          return await step();
        } catch (error) {
          if (
            error instanceof MaisterError &&
            (error.details?.reason === OUTBOUND_RECEIPT_UNPROVEN ||
              error.details?.reason === "runtime_object_integrity_mismatch" ||
              error.details?.reason === "runtime_object_upload_interrupted" ||
              error === preSendReadError)
          )
            throw error;
          throw unknownCommandOutcome("uploadRuntimeObject", "network", error);
        }
      };
      const relay = getRelay();

      if (useMultiWindow) {
        result = await runUploadTransport(() =>
          relay.requestMultiWindowUpload(hostId, lease, upload, source),
        );
      } else {
        if (singleWindowBytes === undefined) {
          singleWindowBytes = await baseReadWindow(0, sizeBytes);
          checkedUpload(witness, singleWindowBytes, {
            multiWindowV2: supportsMultiWindow,
          });
        }
        const uploadBytes = singleWindowBytes;

        result = await runUploadTransport(() =>
          relay.requestObjectUpload(hostId, lease, upload, sha256, uploadBytes),
        );
      }
      await handleLedgerFaultReply(
        result,
        lease.effectiveOperations,
        "uploadRuntimeObject",
        commandId,
        witness.owner.command,
      );
    }
    if (result.status >= 400) {
      const error = supervisorErrorToMaister(
        result.status,
        result.body,
        "ACP_PROTOCOL",
      );

      // Older connectors put their synthetic 502 reason at the top level.
      // Preserve the command ID for an interruption on either wire version.
      if (
        error.details?.reason === "runtime_object_upload_interrupted" ||
        (result.status === 502 &&
          result.body &&
          typeof result.body === "object" &&
          !("code" in result.body) &&
          "reason" in result.body &&
          typeof result.body.reason === "string" &&
          /^[a-z][a-z0-9_]{0,63}$/u.test(result.body.reason))
      )
        throw unknownCommandOutcome(
          "uploadRuntimeObject",
          "runtime_object_upload_interrupted",
          error,
        );
      if (error.details?.reason === "command_in_progress")
        throw unknownCommandOutcome(
          "uploadRuntimeObject",
          "command_receipt_pending",
          error,
        );
      throw error;
    }
    try {
      const metadata = readRuntimeObjectMetadata(result.body);

      if (
        result.status !== 200 ||
        metadata.state !== "available" ||
        metadata.objectId !== target ||
        metadata.generation !== generation ||
        metadata.sizeBytes !== sizeBytes ||
        metadata.sha256 !== sha256
      )
        throw runtimeObjectResponseIntegrityError();

      return metadata;
    } catch (error) {
      throw unknownCommandOutcome(
        "uploadRuntimeObject",
        "invalid_object_upload_reply",
        error,
      );
    }
  }

  async function describeObjectTransfer(
    lease: ActiveDeliveryLease,
    objectId: string,
    opts: RuntimeObjectReadOptions,
  ) {
    const hostId = lease.hostId;
    const reference = opts.expectedReference;

    if (reference && reference.objectId !== objectId)
      throw runtimeObjectResponseIntegrityError();
    const object =
      reference ?? (await findAvailableRuntimeObjectSeal(db, hostId, objectId));

    if (!object || object.sizeBytes === null || !object.sha256)
      throw new MaisterError(
        "PRECONDITION",
        "The host has no available runtime object",
        {
          details: { reason: "runtime_object_missing", objectId },
        },
      );
    const size = Number(object.sizeBytes);
    const start = opts.range?.start ?? 0;
    const end = opts.range?.end ?? size - 1;
    const length = end - start + 1;

    if (
      !Number.isSafeInteger(size) ||
      start < 0 ||
      end >= size ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      length < 0 ||
      length > MAX_OBJECT_RESPONSE_BYTES ||
      (opts.range && length === 0)
    )
      throw new MaisterError(
        "PRECONDITION",
        "The runtime object range exceeds the transfer window",
        {
          details: { reason: "runtime_object_range_invalid" },
        },
      );
    const reprDigest = objectDigest(object.sha256);
    const etag = objectEtag(object.generation, object.sha256);
    const operation = {
      operation: "openRuntimeObjectContent",
      arguments: [objectId, opts.range ? { start, end } : null],
    } satisfies Extract<
      ExecutionHostControl,
      { operation: "openRuntimeObjectContent" }
    >;
    const verifyTransfer = (result: ExecutionHostReadResult) => {
      if (result.status !== (opts.range ? 206 : 200)) {
        if (
          result.body &&
          typeof result.body === "object" &&
          "reason" in result.body &&
          result.body.reason === "runtime_object_integrity_mismatch"
        )
          throw runtimeObjectResponseIntegrityError();
        throw supervisorErrorToMaister(
          result.status,
          result.body,
          "ACP_PROTOCOL",
        );
      }
      const parsed = objectResponseHeaders.safeParse(result.body);

      if (
        !parsed.success ||
        parsed.data.contentLength !== length ||
        parsed.data.reprDigest !== reprDigest ||
        parsed.data.etag !== etag ||
        parsed.data.contentRange !==
          (opts.range ? `bytes ${start}-${end}/${size}` : null)
      )
        throw runtimeObjectResponseIntegrityError();

      return parsed.data;
    };

    return {
      operation,
      range: {
        start,
        length,
        sha256: object.sha256,
        expectedReference: reference,
      },
      verifyTransfer,
    };
  }

  async function openWssObject(
    lease: ActiveDeliveryLease,
    objectId: string,
    opts: RuntimeObjectReadOptions,
  ): Promise<RuntimeObjectContentStream> {
    const { operation, range, verifyTransfer } = await describeObjectTransfer(
      lease,
      objectId,
      opts,
    );
    const ticket = objectData.offerRead(lease, {
      ...range,
      signal: opts.signal,
      nowMs: await databaseNowMs(db),
    });

    try {
      const headers = verifyTransfer(
        await dispatchLocal(lease, operation, ticket.offer),
      );
      const body = await ticket.body;

      return { body, ...headers };
    } catch (error) {
      ticket.cancel();
      throw error;
    }
  }

  async function openObject(
    hostId: string,
    objectId: string,
    opts: RuntimeObjectReadOptions,
  ): Promise<RuntimeObjectContentStream> {
    const lease = await readActiveDeliveryLease(db, hostId);

    if (
      !lease ||
      !lease.effectiveOperations.includes("openRuntimeObjectContent")
    )
      throw unavailable(
        "execution_host_operation_unavailable",
        "The Web socket owner cannot serve this object transfer",
      );

    const { operation, range, verifyTransfer } = await describeObjectTransfer(
      lease,
      objectId,
      opts,
    );
    const { reply, transferBytes } = await getRelay().requestObjectRead(
      hostId,
      lease,
      operation,
      range,
      opts.signal,
    );
    const headers = verifyTransfer(reply);

    if (!transferBytes || transferBytes.byteLength !== range.length)
      throw runtimeObjectResponseIntegrityError();

    return {
      ...headers,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          if (transferBytes.byteLength > 0) controller.enqueue(transferBytes);
          controller.close();
        },
      }),
    };
  }

  async function dispatchObjectReadLocal(
    lease: ActiveDeliveryLease,
    request: ObjectDataCommand,
    expectedReference?: ImmutableObjectReference,
  ): Promise<RuntimeObjectContentStream> {
    const current = await revalidateLedgerLease(lease);

    return openWssObject(current, request.arguments[0], {
      range: request.arguments[1] ?? undefined,
      expectedReference,
    });
  }

  async function dispatchObjectUploadLocal(
    lease: ActiveDeliveryLease,
    request: UploadCommand,
    bytes: Buffer,
  ): Promise<ExecutionHostReadResult> {
    const witness = await readLedgerCommand(db, lease.hostId, request);
    const { sha256 } = checkedUpload(witness, bytes);

    return sendWssObjectUpload(lease, request, witness, sha256, bytes);
  }

  async function dispatchMultiWindowUploadLocal(
    lease: ActiveDeliveryLease,
    row: MultiWindowUploadRelayRow,
    helpers: MultiWindowRelayConsumerHelpers,
  ): Promise<ExecutionHostReadResult> {
    const upload: ExecutionHostLedgerRelay = {
      operation: "uploadRuntimeObject",
      arguments: row.request.arguments,
    };
    const witness = await readLedgerCommand(db, lease.hostId, upload);

    if (!witness.owner)
      throw unavailable(
        "execution_host_command_not_owned",
        "The upload command has no committed owner",
      );
    const { attemptId, assignmentId, commandAttempts } =
      row.request.multiWindow;

    if (
      (commandAttempts !== undefined &&
        witness.owner.command.attempts !== commandAttempts) ||
      (assignmentId !== undefined &&
        witness.owner.command.executionAssignmentId !== assignmentId)
    ) {
      throw unavailable(
        "execution_host_command_not_owned",
        "The upload command attempt or assignment changed before delivery",
      );
    }

    return sendWssMultiWindowUpload(lease, upload, witness, {
      correlationId: row.id,
      attemptId,
      attemptExpiresAtMs: row.expiresAt.getTime(),
      helpers,
    });
  }

  return {
    reserveRuntimeObject,
    deleteRuntimeObject,
    uploadRuntimeObject,
    openObject,
    dispatchObjectReadLocal,
    dispatchObjectUploadLocal,
    dispatchMultiWindowUploadLocal,
  };
}
