import type { Client } from "pg";
import type { Db } from "@/lib/execution-host/db";
import type { WssReadRelayHandle } from "./wss-gateway/types";

import { randomUUID } from "node:crypto";

import { createOutboundCapabilityRefresher } from "../capability-refresh";
import { bindingControl } from "../project-binding-delivery";
import { createWssObjectDataGateway } from "./wss-object-data";
import { createWssReadRelay } from "./wss-read-relay";
import { createConnectionMonitor } from "./wss-gateway/connection-monitor";
import { createDomainOperations } from "./wss-gateway/domain-operations";
import { createLedgerDispatcher } from "./wss-gateway/ledger-dispatch";
import { createObjectTransferHandler } from "./wss-gateway/object-transfer";
import { log } from "./wss-gateway/types";

export function createExecutionHostWssGateway(
  db: Db,
  createListener?: () => Client,
) {
  const gatewayId = randomUUID();
  const objectData = createWssObjectDataGateway(db);

  let relayRef: WssReadRelayHandle | undefined;
  let capRefresherRef:
    | ReturnType<typeof createOutboundCapabilityRefresher>
    | undefined;
  let domainOpsRef: ReturnType<typeof createDomainOperations> | undefined;

  const getRelay = (): WssReadRelayHandle => {
    if (!relayRef) throw new Error("WSS gateway relay is not initialized");

    return relayRef;
  };

  const connection = createConnectionMonitor({
    db,
    gatewayId,
    objectData,
    getHooks: () => ({
      forgetCapability: (hostId) => capRefresherRef?.forget(hostId),
      triggerCapabilities: (lease) => capRefresherRef?.trigger(lease),
      reconcileBindings: (lease) => domainOpsRef?.reconcileBindings(lease),
      relay: getRelay(),
    }),
  });

  const ledger = createLedgerDispatcher({
    db,
    gatewayId,
    dispatchLocal: connection.dispatchLocal,
    revalidateLedgerLease: connection.revalidateLedgerLease,
    getRelay,
    read: (hostId, request) => {
      if (!domainOpsRef)
        throw new Error("WSS gateway domain operations are not initialized");

      return domainOpsRef.read(hostId, request);
    },
  });

  const objectTransfer = createObjectTransferHandler({
    db,
    gatewayId,
    objectData,
    readers: connection.readers,
    dispatchLocal: connection.dispatchLocal,
    revalidateLedgerLease: connection.revalidateLedgerLease,
    sendLedgerCommand: ledger.sendLedgerCommand,
    recoverLedgerReply: ledger.recoverLedgerReply,
    handleLedgerFaultReply: ledger.handleLedgerFaultReply,
    getRelay,
  });

  const domainOps = createDomainOperations({
    db,
    gatewayId,
    isDraining: connection.isDraining,
    dispatchLocal: connection.dispatchLocal,
    readLocal: connection.readLocal,
    revalidateLedgerLease: connection.revalidateLedgerLease,
    sendLedgerCommand: ledger.sendLedgerCommand,
    getRelay,
    triggerCapabilities: (lease) => capRefresherRef?.trigger(lease),
  });

  domainOpsRef = domainOps;

  const relay = createWssReadRelay({
    db,
    gatewayId,
    readLocal: connection.readLocal,
    dispatchLedgerCommandLocal: ledger.dispatchLedgerCommandLocal,
    dispatchCaptureLocal: domainOps.dispatchCaptureLocal,
    dispatchOutputVerificationLocal: domainOps.dispatchOutputVerificationLocal,
    dispatchProjectLocal: domainOps.dispatchProjectLocal,
    dispatchRunnerCheckLocal: domainOps.dispatchRunnerCheckLocal,
    dispatchCompanyBindingLocal: domainOps.dispatchCompanyBindingLocal,
    dispatchCompanyFacadeLocal: domainOps.dispatchCompanyFacadeLocal,
    dispatchCompanyRunnerCheckLocal: domainOps.dispatchCompanyRunnerCheckLocal,
    dispatchBindingLocal: async (lease, request) =>
      connection.dispatchLocal(
        lease,
        await bindingControl(db, lease.hostId, request),
      ),
    dispatchObjectReadLocal: objectTransfer.dispatchObjectReadLocal,
    dispatchObjectUploadLocal: objectTransfer.dispatchObjectUploadLocal,
    dispatchMultiWindowUploadLocal:
      objectTransfer.dispatchMultiWindowUploadLocal,
    createListener,
  });

  relayRef = relay;

  const capabilityRefresher = createOutboundCapabilityRefresher({
    db,
    readCapabilities: (lease) =>
      lease.mode === "wss" && lease.gatewayId === gatewayId
        ? connection.readLocal(lease, {
            operation: "capabilities",
            arguments: [],
          })
        : relay.request(lease.hostId, lease, {
            operation: "capabilities",
            arguments: [],
          }),
    isDraining: connection.isDraining,
    logger: log,
  });

  capRefresherRef = capabilityRefresher;

  return {
    upgrade: connection.upgrade,
    shutdown: connection.shutdown,
    read: domainOps.read,
    projectOperation: domainOps.projectOperation,
    checkProjectRunner: domainOps.checkProjectRunner,
    applyCompanyBinding: domainOps.applyCompanyBinding,
    probeCompanyFacade: domainOps.probeCompanyFacade,
    checkCompanyRunner: domainOps.checkCompanyRunner,
    captureWorkspaceAttachment: domainOps.captureWorkspaceAttachment,
    verifyWorkspaceOutputs: domainOps.verifyWorkspaceOutputs,
    openObject: objectTransfer.openObject,
    cancelPrompt: domainOps.cancelPrompt,
    deleteSession: domainOps.deleteSession,
    prepareMcp: domainOps.prepareMcp,
    workspacePublication: domainOps.workspacePublication,
    observeWaitWorkspaceHead: domainOps.observeWaitWorkspaceHead,
    steer: domainOps.steer,
    checkpointSession: domainOps.checkpointSession,
    retireCommand: ledger.retireCommand,
    reserveRuntimeObject: objectTransfer.reserveRuntimeObject,
    deleteRuntimeObject: objectTransfer.deleteRuntimeObject,
    uploadRuntimeObject: objectTransfer.uploadRuntimeObject,
    createSession: domainOps.createSession,
    deliverInput: domainOps.deliverInput,
    stopWorkspacePreparation: (hostId: string, commandId: string) =>
      domainOps.sendAddressedWorkspaceCommand(
        hostId,
        commandId,
        "stopWorkspacePreparation",
      ),
    sendWorkspacePreparation: (hostId: string, commandId: string) =>
      domainOps.sendAddressedWorkspaceCommand(
        hostId,
        commandId,
        "sendWorkspacePreparation",
      ),
    sendWorkspaceMaterialization: (hostId: string, commandId: string) =>
      domainOps.sendAddressedWorkspaceCommand(
        hostId,
        commandId,
        "sendWorkspaceMaterialization",
      ),
    sendRetainedWorkspaceCommand: (hostId: string, commandId: string) =>
      domainOps.sendAddressedWorkspaceCommand(
        hostId,
        commandId,
        "sendRetainedWorkspaceCommand",
      ),
    sendWorkspaceIntegrityCommand: (hostId: string, commandId: string) =>
      domainOps.sendAddressedWorkspaceCommand(
        hostId,
        commandId,
        "sendWorkspaceIntegrityCommand",
      ),
    sendWorkspaceGitCommand: (hostId: string, commandId: string) =>
      domainOps.sendAddressedWorkspaceCommand(
        hostId,
        commandId,
        "sendWorkspaceGitCommand",
      ),
    sendWorkspaceWorkload: (hostId: string, commandId: string) =>
      domainOps.sendAddressedWorkspaceCommand(
        hostId,
        commandId,
        "sendWorkspaceWorkload",
      ),
    cancelWorkspaceWorkload: (hostId: string, commandId: string) =>
      domainOps.sendAddressedWorkspaceCommand(
        hostId,
        commandId,
        "cancelWorkspaceWorkload",
      ),
    startPrompt: domainOps.startPrompt,
    subscribeReceive: relay.subscribeReceive,
    ensureHttpsEventConsumer: connection.ensureHttpsEventConsumer,
    reconcileHttpsBindings: domainOps.reconcileHttpsBindings,
  };
}
