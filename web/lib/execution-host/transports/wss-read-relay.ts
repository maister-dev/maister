import "server-only";

import type { ActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import type { ExecutionHostRelayOperation } from "../../../../runtime/execution-host-control";
import type { ExecutionHostReadResult } from "../../../../runtime/execution-host-reads";
import type { ObjectDataCommand } from "../../../../runtime/execution-host-object-transfer";
import type {
  ClaimedRelayWindow,
  MultiWindowRelayConsumerHelpers,
  MultiWindowUploadSource,
  RelayResult,
  RelayWindowAckLease,
  TransferWindow,
  UploadCommand,
  WssReadRelayInput,
} from "./wss-read-relay/lease-and-ack";

import {
  acknowledgeRelayWindow,
  databaseNowMs,
  databaseRemainingMs,
} from "./wss-read-relay/lease-and-ack";
import { createMultiWindowUploadRequester } from "./wss-read-relay/multi-window";
import { createRelayDispatcher } from "./wss-read-relay/relay-dispatcher";

export {
  acknowledgeRelayWindow,
  databaseNowMs,
  databaseRemainingMs,
  type ClaimedRelayWindow,
  type MultiWindowRelayConsumerHelpers,
  type MultiWindowUploadSource,
  type RelayWindowAckLease,
};

export function createWssReadRelay(input: WssReadRelayInput) {
  const dispatcher = createRelayDispatcher(input);
  const requestMultiWindowUploadImpl = createMultiWindowUploadRequester({
    db: input.db,
    gatewayId: input.gatewayId,
    isStopping: dispatcher.isStopping,
    getWakeVersion: dispatcher.getWakeVersion,
    waitForWake: dispatcher.waitForWake,
    expireStaleWindowRelays: dispatcher.expireStaleWindowRelays,
    admitRelay: dispatcher.admitRelay,
  });

  async function request(
    hostId: string,
    scope: ActiveDeliveryLease,
    read: ExecutionHostRelayOperation,
  ): Promise<ExecutionHostReadResult> {
    return (await dispatcher.track(dispatcher.readAcrossGateways(hostId, scope, read))).reply;
  }

  function requestObjectRead(
    hostId: string,
    scope: ActiveDeliveryLease,
    read: ObjectDataCommand,
    range: TransferWindow,
    signal?: AbortSignal,
  ): Promise<RelayResult> {
    return dispatcher.track(
      dispatcher.readAcrossGateways(hostId, scope, read, range, signal),
    );
  }

  async function requestObjectUpload(
    hostId: string,
    scope: ActiveDeliveryLease,
    read: UploadCommand,
    sha256: string,
    bytes: Uint8Array,
  ): Promise<ExecutionHostReadResult> {
    return (
      await dispatcher.track(
        dispatcher.readAcrossGateways(hostId, scope, read, {
          length: bytes.byteLength,
          start: 0,
          sha256,
          bytes,
        }),
      )
    ).reply;
  }

  return {
    request,
    requestObjectRead,
    requestObjectUpload,
    requestMultiWindowUpload: (
      ...args: Parameters<typeof requestMultiWindowUploadImpl>
    ) => dispatcher.track(requestMultiWindowUploadImpl(...args)),
    expireStaleWindowRelays: dispatcher.expireStaleWindowRelays,
    shutdown: dispatcher.shutdown,
    subscribeReceive: dispatcher.subscribeReceive,
  };
}
