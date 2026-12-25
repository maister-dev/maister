import type {
  DeleteSessionOutcome,
  InputDeliveryResult,
} from "@/lib/execution-host/contracts";
import type { Db } from "@/lib/execution-host/db";
import type { ActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import type {
  CreateSessionResult,
  PromptAccepted,
} from "@/lib/supervisor-client";
import type {
  CompanyBindingRelay,
  CompanyBindingRequest,
  CompanyFacadeProbeRelay,
  CompanyFacadeProbeRequest,
  CompanyRunnerCheckRelay,
  CompanyRunnerCheckRequest,
} from "../../../../../runtime/execution-host-company-binding";
import type {
  ExecutionHostControl,
  ExecutionHostLedgerRelay,
  WorkspaceCaptureControl,
  WorkspaceCaptureRelay,
  WorkspaceOutputVerificationControl,
  WorkspaceOutputVerificationRelay,
} from "../../../../../runtime/execution-host-control";
import type { ProjectOperationRelay } from "../../../../../runtime/execution-host-project-operation";
import type {
  ExecutionHostRead,
  ExecutionHostReadResult,
} from "../../../../../runtime/execution-host-reads";
import type { ProjectRunnerCheckRelay } from "../../../../../runtime/execution-host-runner-check";
import type { WssReadRelayHandle } from "./types";

import { z } from "zod";

import { COMPANY_EXECUTION_CAPABILITY } from "../../../../../runtime/execution-host-company-binding";
import { permitsExecutionHostControl } from "../../../../../runtime/execution-host-control";
import { GIT_OBJECT_ID } from "../../../../../runtime/wait-head";
import { workspaceEvidenceDigest } from "../../../../../runtime/workspace-prepare";
import {
  matchesPublicationPullRequest,
  PUBLICATION_REPO_IDENTITY,
} from "../../../../../runtime/workspace-publication";

import {
  acknowledgeCompanyBinding,
  companyBindingControl,
  companyFacadeProbeControl,
  companyRunnerCheckControl,
  pendingCompanyBindings,
  pendingCompanyRunnerReadiness,
  refreshCompanyRunnerReadiness,
} from "../../company-bindings";
import {
  acknowledgeBinding,
  bindingControl,
  pendingBindings,
} from "../../project-binding-delivery";
import {
  checkedProjectRelayReply,
  projectWorkloadControl,
} from "../../project-operations";
import {
  pendingProjectRunnerReadiness,
  refreshProjectRunnerReadiness,
} from "../../project-run-readiness";
import {
  readProjectRunnerCheckResult,
  runnerCheckWorkloadControl,
  supportsProjectRunnerCheck,
} from "../../project-runner-check";
import { workspaceCaptureControl } from "../../workspace-capture-control";
import { workspaceOutputVerificationControl } from "../../workspace-output-verification-control";
import { assertExecutionHostReadOwner } from "../read-authority";
import {
  log,
  permitsProjectRelayOperation,
  unavailable,
  unknownCommandOutcome,
} from "./types";

import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { WorkspacePrepareAcceptanceSchema } from "@/lib/execution-host/workspace-prepare-schema";
import { MaisterError } from "@/lib/errors";

export function createDomainOperations(input: {
  db: Db;
  gatewayId: string;
  isDraining: () => boolean;
  dispatchLocal: (
    lease: ActiveDeliveryLease,
    request: ExecutionHostControl,
  ) => Promise<ExecutionHostReadResult>;
  readLocal: (
    lease: ActiveDeliveryLease,
    request: ExecutionHostRead,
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
  getRelay: () => WssReadRelayHandle;
  triggerCapabilities: (lease: ActiveDeliveryLease) => void;
}) {
  const {
    db,
    gatewayId,
    isDraining,
    dispatchLocal,
    readLocal,
    revalidateLedgerLease,
    sendLedgerCommand,
    getRelay,
    triggerCapabilities,
  } = input;
  const reconcilingBindings = new Set<string>();

  async function read(
    hostId: string,
    request: ExecutionHostRead,
  ): Promise<ExecutionHostReadResult> {
    if (request.operation === "streamRuntimeEvents")
      throw unavailable(
        "execution_host_event_lane_required",
        "Runtime event pages require the live delivery owner",
      );
    if (isDraining())
      throw unavailable(
        "execution_host_gateway_draining",
        "Execution host gateway is shutting down",
      );
    const lease = await readActiveDeliveryLease(db, hostId);

    if (!lease)
      throw unavailable(
        "execution_host_gateway_unavailable",
        "The host has no live read channel",
      );
    if (!permitsExecutionHostControl(lease.effectiveOperations, request))
      throw unavailable(
        "execution_host_operation_unavailable",
        "The host did not negotiate this read operation",
      );
    if (lease.gatewayId !== gatewayId)
      await assertExecutionHostReadOwner(db, hostId, request);

    return lease.gatewayId === gatewayId
      ? readLocal(lease, request)
      : getRelay().request(hostId, lease, request);
  }

  async function cancelPrompt(
    hostId: string,
    commandId: string,
  ): Promise<{ cancelled: boolean }> {
    const { result, target } = await sendLedgerCommand(hostId, {
      operation: "cancelPrompt",
      arguments: [commandId],
    });
    const body = result.body;

    if (
      result.status !== 200 ||
      !body ||
      typeof body !== "object" ||
      !("sessionId" in body) ||
      body.sessionId !== target ||
      !("cancelled" in body) ||
      typeof body.cancelled !== "boolean"
    ) {
      throw unknownCommandOutcome("cancelPrompt", "invalid_cancellation_reply");
    }

    return { cancelled: body.cancelled };
  }

  async function deleteSession(
    hostId: string,
    commandId: string,
  ): Promise<{ outcome: DeleteSessionOutcome }> {
    const { result } = await sendLedgerCommand(hostId, {
      operation: "deleteSession",
      arguments: [commandId],
    });

    if (result.status === 204 && result.body === null)
      return { outcome: "terminated" };
    if (
      result.status === 404 &&
      result.body &&
      typeof result.body === "object" &&
      "code" in result.body &&
      result.body.code === "PRECONDITION"
    )
      return { outcome: "gone" };
    throw unknownCommandOutcome(
      "deleteSession",
      "invalid_session_delete_reply",
    );
  }

  async function observeWaitWorkspaceHead(hostId: string, commandId: string) {
    const { result, control } = await sendLedgerCommand(hostId, {
      operation: "observeWaitWorkspaceHead",
      arguments: [commandId],
    });
    const receipt = z
      .strictObject({ headSha: z.string().regex(GIT_OBJECT_ID) })
      .safeParse(result.body);

    if (
      control?.operation !== "observeWaitWorkspaceHead" ||
      result.status !== 200 ||
      !receipt.success
    )
      throw unknownCommandOutcome(
        "observeWaitWorkspaceHead",
        "invalid_wait_head_receipt",
      );

    return receipt.data;
  }

  async function workspacePublication(hostId: string, commandId: string) {
    const { result, control } = await sendLedgerCommand(hostId, {
      operation: "workspacePublication",
      arguments: [commandId],
    });

    if (control?.operation !== "workspacePublication" || result.status !== 200)
      throw unknownCommandOutcome(
        "workspacePublication",
        "invalid_publication_receipt",
      );
    const payloadInput = control.arguments[1].payload;
    const sha = z.string().regex(GIT_OBJECT_ID);
    const path = z
      .string()
      .min(1)
      .max(4096)
      .regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\0]+$/u);
    const receipt = z
      .strictObject({
        headSha: sha,
        remoteHeadSha: sha.nullable(),
        repoIdentity: z.string().max(512).regex(PUBLICATION_REPO_IDENTITY),
        pullRequest: z
          .strictObject({
            number: z.int().positive(),
            url: z.string().max(2048),
            reused: z.boolean(),
          })
          .optional(),
        evidence: z
          .strictObject({
            baseSha: sha,
            clean: z.boolean(),
            files: z
              .array(
                z.strictObject({
                  path,
                  oldPath: path.optional(),
                  status: z.enum(["M", "R"]),
                  binary: z.boolean(),
                  additions: z.int().nonnegative(),
                  deletions: z.int().nonnegative(),
                }),
              )
              .max(4096),
          })
          .optional(),
      })
      .safeParse(result.body);

    if (!receipt.success)
      throw unknownCommandOutcome(
        "workspacePublication",
        "invalid_publication_receipt",
      );
    const observed = receipt.data;
    const pr = observed.pullRequest;

    if (
      (payloadInput.action === "open_pr") !== !!pr ||
      (payloadInput.action === "evidence") !== !!observed.evidence ||
      ("expectedHead" in payloadInput &&
        (observed.headSha !== payloadInput.expectedHead ||
          observed.remoteHeadSha !== payloadInput.expectedHead ||
          observed.repoIdentity !== payloadInput.repoIdentity)) ||
      (pr &&
        !matchesPublicationPullRequest(
          observed.repoIdentity,
          pr.url,
          pr.number,
        ))
    )
      throw unknownCommandOutcome(
        "workspacePublication",
        "mismatched_publication_receipt",
      );

    return observed;
  }

  async function prepareMcp(hostId: string, commandId: string) {
    const { result, control } = await sendLedgerCommand(hostId, {
      operation: "prepareMcp",
      arguments: [commandId],
    });

    if (control?.operation !== "prepareMcp" || result.status !== 200)
      throw unknownCommandOutcome("prepareMcp", "invalid_mcp_receipt");
    const [mcpInput] = control.arguments;
    const receipt = z
      .strictObject({
        commandId: z.literal(commandId),
        hostId: z.literal(mcpInput.fence.hostKey),
        assignmentEpoch: z.literal(mcpInput.fence.assignmentEpoch),
        artifactDigest: z.literal(mcpInput.payload.artifactDigest),
        runtime: z
          .string()
          .regex(/^v\d+\.\d+\.\d+(?:[-+].*)?$/u)
          .max(128),
        cacheHit: z.boolean(),
      })
      .safeParse(result.body);

    if (!receipt.success)
      throw unknownCommandOutcome("prepareMcp", "invalid_mcp_receipt");

    return receipt.data;
  }

  async function steer(hostId: string, commandId: string) {
    const { result, control } = await sendLedgerCommand(hostId, {
      operation: "steer",
      arguments: [commandId],
    });

    if (control?.operation !== "steer" || result.status !== 200)
      throw unknownCommandOutcome("steer", "invalid_steer_receipt");
    const reply = z
      .strictObject({
        outcome: z.literal("injected"),
        parentCommandId: z.literal(
          control.arguments[1].payload.parentCommandId,
        ),
        latencyMs: z.int().nonnegative(),
        replayed: z.boolean(),
      })
      .safeParse(result.body);

    if (!reply.success)
      throw unknownCommandOutcome("steer", "invalid_steer_receipt");

    return reply.data;
  }

  async function checkpointSession(hostId: string, commandId: string) {
    const { result, target } = await sendLedgerCommand(hostId, {
      operation: "checkpointSession",
      arguments: [commandId],
    });
    const body = z
      .strictObject({
        sessionId: z.string(),
        alreadyCheckpointed: z.boolean(),
        monotonicId: z.int().nonnegative(),
      })
      .safeParse(result.body);

    if (
      result.status !== 200 ||
      !body.success ||
      body.data.sessionId !== target
    )
      throw unknownCommandOutcome(
        "checkpointSession",
        "invalid_checkpoint_reply",
      );

    return body.data;
  }

  async function startPrompt(
    hostId: string,
    commandId: string,
  ): Promise<PromptAccepted> {
    const { result } = await sendLedgerCommand(hostId, {
      operation: "startPrompt",
      arguments: [commandId],
    });
    const body = result.body;

    if (
      result.status !== 202 ||
      !body ||
      typeof body !== "object" ||
      !("commandId" in body) ||
      body.commandId !== commandId ||
      !("state" in body) ||
      body.state !== "accepted"
    ) {
      throw unknownCommandOutcome("startPrompt", "invalid_prompt_reply");
    }

    return { commandId, state: "accepted" };
  }

  async function createSession(
    hostId: string,
    commandId: string,
  ): Promise<CreateSessionResult> {
    const { result } = await sendLedgerCommand(hostId, {
      operation: "createSession",
      arguments: [commandId],
    });
    const body = result.body;

    if (
      result.status !== 201 ||
      !body ||
      typeof body !== "object" ||
      !("sessionId" in body) ||
      typeof body.sessionId !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/u.test(body.sessionId) ||
      !("pid" in body) ||
      typeof body.pid !== "number" ||
      !Number.isSafeInteger(body.pid) ||
      body.pid < 1 ||
      !("acpSessionId" in body) ||
      typeof body.acpSessionId !== "string" ||
      body.acpSessionId.length === 0 ||
      ("steeringSupported" in body &&
        typeof body.steeringSupported !== "boolean")
    )
      throw unknownCommandOutcome(
        "createSession",
        "invalid_session_create_reply",
      );

    return {
      sessionId: body.sessionId,
      pid: body.pid,
      acpSessionId: body.acpSessionId,
      ...("steeringSupported" in body &&
      typeof body.steeringSupported === "boolean"
        ? { steeringSupported: body.steeringSupported }
        : {}),
    };
  }

  async function deliverInput(
    hostId: string,
    commandId: string,
  ): Promise<InputDeliveryResult> {
    const { result } = await sendLedgerCommand(hostId, {
      operation: "deliverInput",
      arguments: [commandId],
    });
    const body = result.body;

    if (
      result.status !== 200 ||
      !body ||
      typeof body !== "object" ||
      !("ok" in body) ||
      body.ok !== true ||
      !("replayed" in body) ||
      typeof body.replayed !== "boolean"
    )
      throw unknownCommandOutcome("deliverInput", "invalid_input_reply");

    return { ok: true, replayed: body.replayed };
  }

  async function sendAddressedWorkspaceCommand(
    hostId: string,
    commandId: string,
    operation:
      | "stopWorkspacePreparation"
      | "sendWorkspacePreparation"
      | "sendWorkspaceMaterialization"
      | "sendRetainedWorkspaceCommand"
      | "sendWorkspaceIntegrityCommand"
      | "sendWorkspaceGitCommand"
      | "sendWorkspaceWorkload"
      | "cancelWorkspaceWorkload",
  ): Promise<void> {
    const { result } = await sendLedgerCommand(hostId, {
      operation,
      arguments: [commandId],
    });
    const accepted = WorkspacePrepareAcceptanceSchema.safeParse(result.body);

    if (
      result.status !== 202 ||
      !accepted.success ||
      accepted.data.commandId !== commandId
    )
      throw unknownCommandOutcome(operation, "invalid_workspace_acceptance");
  }

  async function dispatchProjectLocal(
    lease: ActiveDeliveryLease,
    request: ProjectOperationRelay,
  ) {
    const current = await revalidateLedgerLease(lease);
    const control = await projectWorkloadControl(db, current, request);
    const result = await dispatchLocal(current, control);

    return checkedProjectRelayReply(lease, request, result);
  }

  async function projectOperation(
    hostId: string,
    request: ProjectOperationRelay,
  ): Promise<ExecutionHostReadResult> {
    const lease = await readActiveDeliveryLease(db, hostId);

    if (
      !lease ||
      !permitsProjectRelayOperation(lease.effectiveOperations, request.operation)
    )
      throw unavailable(
        "execution_host_operation_unavailable",
        "Project operation unavailable on this host",
      );

    return lease.mode === "wss" && lease.gatewayId === gatewayId
      ? dispatchProjectLocal(lease, request)
      : getRelay().request(hostId, lease, request);
  }

  async function dispatchRunnerCheckLocal(
    lease: ActiveDeliveryLease,
    request: ProjectRunnerCheckRelay,
  ) {
    const control = await runnerCheckWorkloadControl(db, lease, request);

    return readProjectRunnerCheckResult(
      request,
      await dispatchLocal(lease, control),
    );
  }

  async function checkProjectRunner(
    hostId: string,
    request: ProjectRunnerCheckRelay,
  ): Promise<ExecutionHostReadResult> {
    const lease = await readActiveDeliveryLease(db, hostId);

    if (!lease || !supportsProjectRunnerCheck(lease))
      throw unavailable(
        "runner_check_unsupported",
        "Upgrade the enrolled connector to run a named check",
      );

    return lease.mode === "wss" && lease.gatewayId === gatewayId
      ? dispatchRunnerCheckLocal(lease, request)
      : getRelay().request(hostId, lease, request);
  }

  async function dispatchCompanyBindingLocal(
    lease: ActiveDeliveryLease,
    request: CompanyBindingRelay,
  ): Promise<ExecutionHostReadResult> {
    return dispatchLocal(
      lease,
      await companyBindingControl(db, lease.hostId, request),
    );
  }

  async function dispatchCompanyFacadeLocal(
    lease: ActiveDeliveryLease,
    request: CompanyFacadeProbeRelay,
  ): Promise<ExecutionHostReadResult> {
    return dispatchLocal(
      lease,
      await companyFacadeProbeControl(db, lease.hostId, request),
    );
  }

  async function dispatchCompanyRunnerCheckLocal(
    lease: ActiveDeliveryLease,
    request: CompanyRunnerCheckRelay,
  ): Promise<ExecutionHostReadResult> {
    return dispatchLocal(
      lease,
      await companyRunnerCheckControl(db, lease.hostId, request),
    );
  }

  async function applyCompanyBinding(
    hostId: string,
    request: CompanyBindingRequest,
  ): Promise<ExecutionHostReadResult> {
    const lease = await readActiveDeliveryLease(db, hostId);

    if (
      !lease ||
      !lease.effectiveOperations.includes("applyCompanyBinding") ||
      !lease.effectiveOperations.includes(COMPANY_EXECUTION_CAPABILITY)
    ) {
      throw unavailable(
        "workspace_protocol_unsupported",
        "The execution host does not support company bindings",
      );
    }
    const relayReq: CompanyBindingRelay = {
      operation: "applyCompanyBinding",
      arguments: [request.companyId, request.grantRevision],
    };

    return lease.mode === "wss" && lease.gatewayId === gatewayId
      ? dispatchCompanyBindingLocal(lease, relayReq)
      : getRelay().request(hostId, lease, relayReq);
  }

  async function probeCompanyFacade(
    hostId: string,
    request: CompanyFacadeProbeRequest,
  ): Promise<ExecutionHostReadResult> {
    const lease = await readActiveDeliveryLease(db, hostId);

    if (
      !lease ||
      !lease.effectiveOperations.includes("probeCompanyFacade") ||
      !lease.effectiveOperations.includes(COMPANY_EXECUTION_CAPABILITY)
    ) {
      throw unavailable(
        "workspace_protocol_unsupported",
        "The execution host does not support company facade probes",
      );
    }
    const relayReq: CompanyFacadeProbeRelay = {
      operation: "probeCompanyFacade",
      arguments: [request],
    };

    return lease.mode === "wss" && lease.gatewayId === gatewayId
      ? dispatchCompanyFacadeLocal(lease, relayReq)
      : getRelay().request(hostId, lease, relayReq);
  }

  async function checkCompanyRunner(
    hostId: string,
    request: CompanyRunnerCheckRequest,
  ): Promise<ExecutionHostReadResult> {
    const lease = await readActiveDeliveryLease(db, hostId);

    if (
      !lease ||
      !lease.effectiveOperations.includes("checkCompanyRunner") ||
      !lease.effectiveOperations.includes(COMPANY_EXECUTION_CAPABILITY)
    ) {
      throw unavailable(
        "workspace_protocol_unsupported",
        "The execution host does not support company runner checks",
      );
    }
    const relayReq: CompanyRunnerCheckRelay = {
      operation: "checkCompanyRunner",
      arguments: [request],
    };

    return lease.mode === "wss" && lease.gatewayId === gatewayId
      ? dispatchCompanyRunnerCheckLocal(lease, relayReq)
      : getRelay().request(hostId, lease, relayReq);
  }

  async function dispatchCaptureLocal(
    lease: ActiveDeliveryLease,
    request: WorkspaceCaptureRelay,
  ) {
    const current = await revalidateLedgerLease(lease);
    const control = await workspaceCaptureControl(db, current.hostId, request);

    return dispatchLocal(current, control);
  }

  async function captureWorkspaceAttachment(
    hostId: string,
    captureInput: WorkspaceCaptureControl,
  ) {
    const lease = await readActiveDeliveryLease(db, hostId);

    if (
      !lease ||
      !permitsExecutionHostControl(lease.effectiveOperations, captureInput)
    )
      throw unavailable(
        "execution_host_operation_unavailable",
        "The assigned host cannot capture workspace attachments",
      );
    const request: WorkspaceCaptureRelay = {
      operation: captureInput.operation,
      arguments: [captureInput.arguments[1].commandId],
    };
    const expected = await workspaceCaptureControl(db, hostId, request);

    if (workspaceEvidenceDigest(expected) !== workspaceEvidenceDigest(captureInput))
      throw new MaisterError(
        "CONFLICT",
        "Workspace attachment request differs from its publication",
        {
          details: { reason: "stale_witness" },
        },
      );

    return lease.mode === "wss" && lease.gatewayId === gatewayId
      ? dispatchCaptureLocal(lease, request)
      : getRelay().request(hostId, lease, request);
  }

  async function dispatchOutputVerificationLocal(
    lease: ActiveDeliveryLease,
    request: WorkspaceOutputVerificationRelay,
  ) {
    const current = await revalidateLedgerLease(lease);
    const control = await workspaceOutputVerificationControl(
      db,
      current.hostId,
      request,
    );

    return dispatchLocal(current, control);
  }

  async function verifyWorkspaceOutputs(
    hostId: string,
    verifyInput: WorkspaceOutputVerificationControl,
  ) {
    const lease = await readActiveDeliveryLease(db, hostId);

    if (
      !lease ||
      !permitsExecutionHostControl(lease.effectiveOperations, verifyInput)
    ) {
      throw unavailable(
        "execution_host_operation_unavailable",
        "The assigned host cannot verify workspace outputs",
      );
    }
    const request: WorkspaceOutputVerificationRelay = {
      operation: verifyInput.operation,
      arguments: [verifyInput.arguments[1].commandId],
    };
    const expected = await workspaceOutputVerificationControl(
      db,
      hostId,
      request,
    );

    if (workspaceEvidenceDigest(expected) !== workspaceEvidenceDigest(verifyInput)) {
      throw new MaisterError(
        "CONFLICT",
        "Output verification request differs from pinned revision state",
        { details: { reason: "command_digest_mismatch" } },
      );
    }

    return lease.mode === "wss" && lease.gatewayId === gatewayId
      ? dispatchOutputVerificationLocal(lease, request)
      : getRelay().request(hostId, lease, request);
  }

  function reconcileBindings(lease: ActiveDeliveryLease): void {
    const supportsProjectBindings = lease.effectiveOperations.includes(
      "applyProjectBinding",
    );
    const supportsCompanyBindings =
      lease.effectiveOperations.includes("applyCompanyBinding") &&
      lease.effectiveOperations.includes(COMPANY_EXECUTION_CAPABILITY);

    if (
      isDraining() ||
      (!supportsProjectBindings && !supportsCompanyBindings) ||
      reconcilingBindings.has(lease.hostId) ||
      reconcilingBindings.size >= 8
    )
      return;
    reconcilingBindings.add(lease.hostId);
    void (async () => {
      const relay = getRelay();

      if (supportsProjectBindings) {
        for (const request of await pendingBindings(db, lease)) {
          if (isDraining()) return;
          const result =
            lease.mode === "wss"
              ? await dispatchLocal(
                  lease,
                  await bindingControl(db, lease.hostId, request),
                )
              : await relay.request(lease.hostId, lease, request);

          await acknowledgeBinding(db, lease, request, result);
        }
      }
      if (supportsCompanyBindings) {
        for (const request of await pendingCompanyBindings(db, lease)) {
          if (isDraining()) return;
          const result =
            lease.mode === "wss"
              ? await dispatchCompanyBindingLocal(lease, request)
              : await relay.request(lease.hostId, lease, request);

          await acknowledgeCompanyBinding(db, lease, request, result);
        }
      }
      if (isDraining()) return;
      if (supportsProjectBindings) {
        const candidate = await pendingProjectRunnerReadiness(db, lease);

        if (candidate)
          await refreshProjectRunnerReadiness(db, lease, candidate, (request) =>
            read(lease.hostId, request),
          );
      }
      if (isDraining()) return;
      if (
        supportsCompanyBindings &&
        lease.effectiveOperations.includes("checkCompanyRunner")
      ) {
        for (const candidate of await pendingCompanyRunnerReadiness(db, lease)) {
          if (isDraining()) return;
          await refreshCompanyRunnerReadiness(db, lease, candidate, (request) =>
            checkCompanyRunner(lease.hostId, request),
          );
        }
      }
    })()
      .catch((error: unknown) => {
        log.warn(
          { hostId: lease.hostId, ...queryErrorDiagnostics(error) },
          "execution host binding reconciliation deferred",
        );
      })
      .finally(() => reconcilingBindings.delete(lease.hostId));
  }

  async function reconcileHttpsBindings(
    hostId: string,
    sessionId: string,
  ): Promise<void> {
    if (isDraining()) return;
    const lease = await readActiveDeliveryLease(db, hostId);

    if (lease?.mode === "httpsPoll" && lease.sessionId === sessionId) {
      triggerCapabilities(lease);
      reconcileBindings(lease);
    }
  }

  return {
    read,
    cancelPrompt,
    deleteSession,
    observeWaitWorkspaceHead,
    workspacePublication,
    prepareMcp,
    steer,
    checkpointSession,
    startPrompt,
    createSession,
    deliverInput,
    sendAddressedWorkspaceCommand,
    dispatchProjectLocal,
    projectOperation,
    dispatchRunnerCheckLocal,
    checkProjectRunner,
    dispatchCompanyBindingLocal,
    dispatchCompanyFacadeLocal,
    dispatchCompanyRunnerCheckLocal,
    applyCompanyBinding,
    probeCompanyFacade,
    checkCompanyRunner,
    dispatchCaptureLocal,
    captureWorkspaceAttachment,
    dispatchOutputVerificationLocal,
    verifyWorkspaceOutputs,
    reconcileBindings,
    reconcileHttpsBindings,
  };
}
