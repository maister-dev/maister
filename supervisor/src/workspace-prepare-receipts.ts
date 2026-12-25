import type {
  WorkspaceAssignmentOwner,
  WorkspaceTerminalPayload,
  WorkspaceWorkloadResult,
} from "../../runtime/workspace-prepare";
import type { FastifyReply } from "fastify";
import type {
  AppendRuntimeEventInput,
  CommandReceiptRow,
  SettledReceiptRow,
} from "./host-state";
import type {
  IsolationApplication,
  IsolationRetirement,
} from "./isolation-store";
import type { CommandFence } from "./types";
import type { PreparedOfflineWorkspaceCommand } from "./workspace-workload-isolation";
import type {
  WorkspaceEffect,
  WorkspacePrepareOptions,
} from "./workspace-prepare-schemas";

import { randomUUID } from "node:crypto";

import { parseWorkspaceWorkloadControlRequest } from "../../runtime/execution-host-control";
import {
  canReconcileWorkspaceCommand,
  isWorkspaceCancelTarget,
  WORKSPACE_COMMAND_SCHEMA,
  WORKSPACE_INTEGRITY_VERIFY_OPERATION,
  WORKSPACE_PRESERVE_OPERATION,
  WORKSPACE_PUBLISH_OPERATION,
  WORKSPACE_RELEASE_OPERATION,
  WORKSPACE_RUN_OPERATION,
  WORKSPACE_SYNC_OPERATION,
  workspaceCommandRequestDigest,
  workspaceEvidenceDigest,
} from "../../runtime/workspace-prepare";

import { REPLAYED_HEADER } from "./command-receipts";
import { applyFence } from "./execution-fence";
import { isUnconfirmedWorkspaceReceipt } from "./host-state";
import { workspaceIsolationKey } from "./isolation-store";
import { isSupervisorError, SupervisorError } from "./types";
import { UnprovenWorkspaceRemoval } from "./workspace-archive";
import { WorkspaceGitEffectUnconfirmed } from "./workspace-git-checkpoint";
import {
  acceptance,
  receiptBinding,
  refusal,
} from "./workspace-prepare-schemas";
import { recoverWorkspaceWorkload } from "./workspace-workload";
import {
  offlineWorkspaceUnavailable,
  prepareOfflineWorkspaceCommand,
} from "./workspace-workload-isolation";

export type WorkspaceReceiptCoordinator = Readonly<{
  inflight: Map<string, Promise<void>>;
  admit: (reply: FastifyReply, effect: WorkspaceEffect) => Promise<FastifyReply>;
  assertCurrent: (row: CommandReceiptRow) => void;
  settleStoppedWorkload: (
    receipt: CommandReceiptRow,
    owner: WorkspaceAssignmentOwner,
    result: WorkspaceWorkloadResult,
  ) => void;
}>;

export function createWorkspaceReceiptCoordinator(
  args: WorkspacePrepareOptions,
): WorkspaceReceiptCoordinator {
  const { state, logger } = args;
  const inflight = new Map<string, Promise<void>>();

  function assertCurrent(row: CommandReceiptRow): void {
    const current = state.getFence(row.runId);

    if (
      !current ||
      current.epoch !== row.epoch ||
      current.assignmentId !== row.assignmentId
    )
      throw new SupervisorError(
        "FENCED",
        "Workspace preparation lost its assignment",
        { details: { reason: "stale_assignment_epoch" } },
      );
  }

  function retainsReconciliationOwner(
    row: CommandReceiptRow,
    effect: WorkspaceEffect,
  ): boolean {
    // An interrupted materialization still owns its private staging directory.
    // The identical request verifies any published bytes under the generation
    // lock. Never reopen an indeterminate terminal receipt.
    if (
      row.kind === "workspace.materialize" &&
      row.phase === "accepted" &&
      effect.binding.target.kind === "workspace"
    ) {
      const { handle, generation } = effect.binding.target;
      const workspace = state.getWorkspace(handle);
      const execution = state.getWorkspaceExecutionState(handle);
      const stagingId = (row.body as { inputStagingId?: unknown })
        .inputStagingId;

      return (
        typeof stagingId === "string" &&
        workspace?.runId === row.runId &&
        workspace.releasedAt === null &&
        execution?.generation === generation
      );
    }
    if (!canReconcileWorkspaceCommand(row.kind)) return false;
    if (row.kind === "workspace.cancel")
      return (
        isWorkspaceCancelTarget(effect.binding.target) &&
        row.assignmentId !== null
      );
    if (effect.binding.target.kind !== "workspace") return false;
    if (row.kind === "workspace.run")
      return "workspaceProcess" in (row.body as Record<string, unknown>);
    if (
      row.kind === "workspace.integrity.capture" ||
      row.kind === "workspace.integrity.advance" ||
      row.kind === "workspace.integrity.verify"
    ) {
      const ws = state.getWorkspace(effect.binding.target.handle);
      const stateRow = state.getWorkspaceExecutionState(
        effect.binding.target.handle,
      );

      return (
        ws?.releasedAt === null &&
        stateRow?.generation === effect.binding.target.generation
      );
    }
    const dispositionId =
      "dispositionId" in effect.request.payload
        ? effect.request.payload.dispositionId
        : row.commandId;
    const stateRow = state.getWorkspaceExecutionState(
      effect.binding.target.handle,
    );

    return (
      stateRow?.generation === effect.binding.target.generation &&
      stateRow.operationClaimId === dispositionId
    );
  }

  function persistTerminal(
    row: SettledReceiptRow,
    payload: WorkspaceTerminalPayload,
    completedAt: string,
    application?: IsolationApplication,
    retirement?: IsolationRetirement,
    workspaceOutputs?: readonly AppendRuntimeEventInput[],
  ): void {
    if (row.assignmentId === null)
      throw new SupervisorError(
        "ACP_PROTOCOL",
        "Workspace receipt has no retained assignment provenance",
      );
    state.putReceiptWithRuntimeEvent(
      { ...row, completedAt },
      {
        terminal: true,
        ...(workspaceOutputs?.length && { workspaceOutputs }),
        draft: {
          runId: row.runId,
          assignmentId: row.assignmentId,
          assignmentEpoch: row.epoch,
          hostSessionId: null,
          eventType: "workspace.command.terminal",
          occurredAt: completedAt,
          payload,
        },
      },
      undefined,
      application,
      retirement,
    );
  }

  function settleStoppedWorkload(
    receipt: CommandReceiptRow,
    owner: WorkspaceAssignmentOwner,
    result: WorkspaceWorkloadResult,
  ): void {
    const scope = state.isolation.getCommand(receipt.commandId);

    if (scope) {
      if (
        scope.phase === "retired" &&
        (receipt.phase === "accepted" || isUnconfirmedWorkspaceReceipt(receipt))
      ) {
        state.recoverIsolatedWorkspaceCommand(receipt.commandId);
      }

      return;
    }
    if (
      receipt.phase !== "completed" ||
      !receipt.eventId ||
      !receipt.requestDigest ||
      !isUnconfirmedWorkspaceReceipt(receipt) ||
      result.quiescence !== "proved" ||
      state.getReceipt(receipt.commandId)?.eventId !== receipt.eventId
    )
      return;
    const binding = receiptBinding(receipt);

    if (binding.operationId !== WORKSPACE_RUN_OPERATION) return;

    assertCurrent(receipt);
    const outcomeSha256 = workspaceEvidenceDigest({ result });

    persistTerminal(
      {
        ...receipt,
        phase: "completed",
        body: {
          ...(receipt.body as object),
          result,
          outcomeSha256,
          workspaceProcessRetired: true,
          priorWorkspaceReceipt: receipt,
        },
      },
      {
        ...binding,
        owner,
        commandId: receipt.commandId,
        requestSha256: receipt.requestDigest,
        phase: "completed",
        outcomeSha256,
      },
      new Date().toISOString(),
    );
  }

  async function finish(
    row: CommandReceiptRow,
    effect: WorkspaceEffect,
    qualification?: PreparedOfflineWorkspaceCommand,
  ): Promise<void> {
    const { request, binding } = effect;
    const reconciling = isUnconfirmedWorkspaceReceipt(row);

    if (row.assignmentId === null)
      throw new SupervisorError(
        "ACP_PROTOCOL",
        "Workspace receipt has no retained assignment provenance",
      );
    let outcome: Record<string, unknown>;
    let phase: "completed" | "rejected" | "indeterminate";

    try {
      // The original owner is reserved before a launch refusal can settle.
      qualification?.assertCapability();
      const assertMayCreate = (): void => {
        assertCurrent(row);
        const witness = state.getReceipt(row.commandId);

        if (
          !witness ||
          witness.phase !== "accepted" ||
          (witness.body as { preparationStopped?: unknown })
            .preparationStopped === true
        )
          throw new SupervisorError(
            "FENCED",
            "The owner stopped workspace preparation",
            { details: { reason: "addressed_stop_before_workspace_delivery" } },
          );
      };
      const result = await effect.run(
        () => assertCurrent(row),
        assertMayCreate,
        qualification,
      );

      if (result === null) return;
      if (
        reconciling &&
        request.command.kind === "workspace.cancel" &&
        (result as { quiescence?: unknown }).quiescence !== "proved"
      )
        return;
      if (qualification) {
        const applied = qualification.applied();

        if (!applied || !qualification.scopeEmpty())
          throw offlineWorkspaceUnavailable();
        outcome = { result: { ...result, isolationApplied: applied } };
      } else outcome = { result };
      phase = "completed";
    } catch (error) {
      const confirmedRefusal =
        isSupervisorError(error) &&
        error.details?.reason === "publication_refused";
      const unconfirmed =
        error instanceof WorkspaceGitEffectUnconfirmed ||
        !isSupervisorError(error);

      if (
        !confirmedRefusal &&
        (reconciling ||
          (unconfirmed &&
            !(error instanceof UnprovenWorkspaceRemoval) &&
            request.command.kind !== "workspace.run" &&
            retainsReconciliationOwner(row, effect)))
      ) {
        logger.warn(
          {
            commandId: row.commandId,
            runId: row.runId,
            kind: row.kind,
            errorType: error instanceof Error ? error.name : typeof error,
            code:
              error instanceof Error &&
              "code" in error &&
              typeof error.code === "string"
                ? error.code
                : undefined,
          },
          "workspace operation awaiting same-command reconciliation",
        );

        return;
      }
      const processReceipt = state.getReceipt(row.commandId)?.body as
        { workspaceProcessRetired?: unknown } | undefined;
      const workloadStopped =
        request.command.kind === "workspace.run" &&
        processReceipt?.workspaceProcessRetired === true;
      const noStart = qualification?.provedNoStart();

      if (
        (!qualification || qualification.hasTerminalProof()) &&
        (noStart || isSupervisorError(error) || workloadStopped)
      ) {
        const failure = isSupervisorError(error)
          ? error
          : noStart
            ? offlineWorkspaceUnavailable()
            : new SupervisorError(
                "EXECUTOR_UNAVAILABLE",
                "The workload ended, but its output could not be recorded",
                {
                  cause: error,
                  details: { reason: "required_output_incomplete" },
                },
              );
        const reason = failure.details?.reason;

        outcome = {
          refusal: refusal(
            failure.code,
            typeof reason === "string" ? reason : "workspace_rejected",
            "Workspace preparation was refused",
          ),
        };
        phase = "rejected";
      } else {
        outcome = { condition: "effect_unconfirmed" };
        phase = "indeterminate";
      }
      logger.warn(
        {
          commandId: row.commandId,
          runId: row.runId,
          phase,
          errorType: error instanceof Error ? error.name : typeof error,
        },
        "workspace-preparation-unsettled",
      );
    }
    const completedAt = new Date().toISOString();
    const outcomeSha256 = workspaceEvidenceDigest(outcome);
    const identity = {
      commandId: row.commandId,
      requestSha256: workspaceCommandRequestDigest(request, binding),
      phase,
      outcomeSha256,
    };
    let payload: WorkspaceTerminalPayload;
    const retained =
      binding.operationId === WORKSPACE_PUBLISH_OPERATION ||
      binding.operationId === WORKSPACE_SYNC_OPERATION ||
      binding.operationId === WORKSPACE_PRESERVE_OPERATION ||
      binding.operationId === WORKSPACE_RELEASE_OPERATION;

    if (
      binding.operationId === WORKSPACE_INTEGRITY_VERIFY_OPERATION &&
      request.owner.kind === "retained"
    ) {
      payload = { ...identity, ...binding, owner: request.owner };
    } else if (retained && request.owner.kind === "workspaceOperation") {
      payload = { ...identity, ...binding, owner: request.owner };
    } else if (!retained && request.owner.kind === "assignment") {
      payload = { ...identity, ...binding, owner: request.owner };
    } else {
      throw new SupervisorError(
        "ACP_PROTOCOL",
        "Workspace command owner and target disagree",
      );
    }
    const checkpoint =
      request.command.kind === "workspace.checkpoint" ||
      request.command.kind === "workspace.restore"
        ? (state.getReceipt(row.commandId)?.body as
            { checkpointCommit?: string } | undefined)
        : undefined;
    const processEvidence =
      request.command.kind === "workspace.run"
        ? (state.getReceipt(row.commandId)?.body as
            | { workspaceProcess?: unknown; workspaceProcessRetired?: unknown }
            | undefined)
        : undefined;
    const removalEvidence =
      request.command.kind === "workspace.release"
        ? (state.getReceipt(row.commandId)?.body as
            { removalProof?: string } | undefined)
        : undefined;
    const projectBindingDigest =
      request.command.kind === "workspace.prepare"
        ? (row.body as { projectBindingDigest?: string }).projectBindingDigest
        : undefined;
    const retirement = qualification?.terminalRetirement();
    const applied =
      phase === "completed" ? qualification?.applied() : undefined;
    const application =
      applied && qualification
        ? {
            executionId: qualification.reservation.executionId,
            requestDigest: qualification.reservation.requestDigest,
            capabilityDigest: qualification.reservation.capabilityDigest,
            policyDigest: qualification.reservation.policyDigest,
            appliedDigest: workspaceEvidenceDigest(applied),
          }
        : undefined;

    persistTerminal(
      {
        ...row,
        phase: phase === "completed" ? "completed" : "rejected",
        body: {
          ...outcome,
          sourceDigest: effect.sourceDigest,
          ...(projectBindingDigest && { projectBindingDigest }),
          ...(checkpoint?.checkpointCommit
            ? { checkpointCommit: checkpoint.checkpointCommit }
            : {}),
          ...(removalEvidence?.removalProof
            ? { removalProof: removalEvidence.removalProof }
            : {}),
          ...("recovery" in request.payload &&
          request.payload.recovery?.action === "gate_chat_baseline"
            ? { gateChatPauseId: request.payload.recovery.claimId }
            : {}),
          ...(reconciling ? { priorWorkspaceReceipt: row } : {}),
          workspacePhase: phase,
          outcomeSha256,
          workspaceTarget: binding.target,
          ...(request.owner.kind === "workspaceOperation"
            ? { workspaceOwner: request.owner }
            : {}),
          ...(request.owner.kind === "retained"
            ? { integrityRetainedOwner: request.owner }
            : {}),
          ...("quiescenceId" in request.payload
            ? { archiveQuiescenceId: request.payload.quiescenceId }
            : {}),
          ...("dispositionId" in request.payload
            ? { archiveDispositionId: request.payload.dispositionId }
            : {}),
          ...(processEvidence
            ? {
                workspaceProcess: processEvidence.workspaceProcess,
                workspaceProcessRetired:
                  qualification?.scopeEmpty() ||
                  processEvidence.workspaceProcessRetired,
              }
            : {}),
        },
      },
      payload,
      completedAt,
      application,
      retirement,
      phase === "completed" ? qualification?.outputEvents : undefined,
    );
    if (
      request.command.kind === "workspace.release" &&
      phase === "completed" &&
      request.owner.kind === "workspaceOperation"
    ) {
      const releasedHandle = request.owner.workspaceHandle;

      await args
        .onWorkspaceReleased?.({
          runId: row.runId,
          workspaceId: releasedHandle,
          generation: request.owner.workspaceGeneration,
        })
        .catch((error) => {
          logger.warn(
            {
              workspaceHandle: releasedHandle,
              err: error instanceof Error ? error.message : String(error),
            },
            "failed to release workspace views after workspace release",
          );
        });
      void state.operationalIntegrity
        .reclaimReleasedWorkspaceSnapshots(releasedHandle)
        .catch((error) => {
          logger.warn(
            {
              workspaceHandle: releasedHandle,
              err: error instanceof Error ? error.message : String(error),
            },
            "failed to reclaim operational integrity snapshots after workspace release",
          );
        });
    }
    if (request.owner.kind === "workspaceOperation")
      logger.info(
        {
          commandId: row.commandId,
          runId: row.runId,
          workspaceHandle: request.owner.workspaceHandle,
          generation: request.owner.workspaceGeneration,
          claimId: request.owner.claimId,
          fence: request.owner.fence,
          receiptKind: binding.operationId,
          ...("disposition" in request.payload && {
            disposition: request.payload.disposition,
          }),
          ...("dispositionId" in request.payload && {
            dispositionId: request.payload.dispositionId,
          }),
          phase,
          outcomeSha256,
          ...("expected" in request.payload && phase === "completed"
            ? {
                verifiedHead: request.payload.expected.head,
                targetRef: request.payload.expected.targetRef,
              }
            : {}),
        },
        "retained-workspace-operation-settled",
      );
  }

  async function admit(
    reply: FastifyReply,
    effect: WorkspaceEffect,
  ): Promise<FastifyReply> {
    const { request, binding, sourceDigest } = effect;

    if (request.owner.hostKey !== state.hostKey)
      return reply
        .status(409)
        .send(
          refusal(
            "EXECUTOR_UNAVAILABLE",
            "host_identity_mismatch",
            "Workspace preparation belongs to another host",
          ),
        );
    const { command, owner } = request;
    const requestDigest = workspaceCommandRequestDigest(request, binding);
    const accept = () =>
      reply
        .header("location", `/v1/commands/${command.id}`)
        .status(202)
        .send(acceptance(command.id));

    const inspectExisting = ():
      | { kind: "reply"; response: FastifyReply }
      | {
          kind: "proceed";
          existing: CommandReceiptRow | null;
          reconcile: boolean;
        } => {
      const existing = state.getReceipt(command.id);
      const historical = existing?.body as
        | {
            workspacePhase?: string;
            sourceDigest?: string | null;
            projectBindingDigest?: string;
          }
        | undefined;
      const reconcile = Boolean(
        existing &&
        isUnconfirmedWorkspaceReceipt(existing) &&
        retainsReconciliationOwner(existing, effect),
      );

      if (
        existing &&
        (existing.requestSchema !== WORKSPACE_COMMAND_SCHEMA ||
          existing.requestDigest !== requestDigest)
      )
        return {
          kind: "reply",
          response: reply
            .status(409)
            .send(
              refusal(
                "CONFLICT",
                "command_digest_mismatch",
                "Command ID already binds a different workspace request",
              ),
            ),
        };
      if (existing) reply.header(REPLAYED_HEADER, "true");
      if (effect.preparationStop && existing?.phase === "accepted") {
        assertCurrent(existing);
        state.recordWorkspacePreparationStop(command.id, requestDigest);
        logger.info(
          {
            commandId: command.id,
            runId: existing.runId,
            assignmentId: existing.assignmentId,
            active: inflight.has(command.id),
          },
          "workspace preparation Stop retained",
        );
      }
      if (
        existing &&
        request.command.kind === "workspace.run" &&
        !inflight.has(command.id) &&
        (existing.phase === "accepted" ||
          isUnconfirmedWorkspaceReceipt(existing)) &&
        state.isolation.getCommand(command.id)?.phase === "retired"
      ) {
        state.recoverIsolatedWorkspaceCommand(command.id);

        return { kind: "reply", response: accept() };
      }
      if (
        existing &&
        ((existing.phase !== "accepted" && !reconcile) ||
          inflight.has(command.id) ||
          (request.command.kind === "workspace.run" &&
            state.isolation.getCommand(command.id)))
      )
        return { kind: "reply", response: accept() };

      if (
        existing &&
        !effect.preparationStop &&
        (!reconcile || historical?.sourceDigest !== undefined) &&
        (historical?.sourceDigest !== sourceDigest ||
          (historical?.projectBindingDigest !== undefined &&
            historical.projectBindingDigest !== effect.projectBindingDigest))
      )
        return {
          kind: "reply",
          response: reply
            .status(409)
            .send(
              refusal(
                "PRECONDITION",
                "source_ref_unapproved",
                "Workspace source approval changed since acceptance",
              ),
            ),
        };

      return { kind: "proceed", existing, reconcile };
    };

    const pre = inspectExisting();

    if (pre.kind === "reply") return pre.response;
    if (!pre.existing) {
      const preRefusal = effect.revalidateBeforeAdmit?.();

      if (preRefusal)
        return reply.status(preRefusal.status).send(preRefusal.body);
    }

    if (owner.kind === "assignment") {
      const { hostKey, runId, assignmentId, assignmentEpoch }: CommandFence =
        owner;

      applyFence({
        state,
        fence: { hostKey, runId, assignmentId, assignmentEpoch },
        logger,
      });
      if (!pre.existing || pre.existing.phase === "accepted") {
        await args.requirePriorEpochRetirement?.({
          hostKey,
          runId,
          assignmentId,
          assignmentEpoch,
        });
      }
    }

    // Revalidate all durable and in-flight ownership synchronously after any
    // async prior-epoch retirement so cancellation, fencing, or duplicate
    // submissions cannot race command reservation and launch.
    const post = inspectExisting();

    if (post.kind === "reply") return post.response;
    const { existing, reconcile } = post;

    if (!existing) {
      const postRefusal = effect.revalidateBeforeAdmit?.();

      if (postRefusal)
        return reply.status(postRefusal.status).send(postRefusal.body);
    }

    if (
      !existing &&
      owner.kind === "assignment" &&
      binding.operationId === WORKSPACE_RUN_OPERATION
    ) {
      const workspace = state.getWorkspace(binding.target.handle);
      const isProtected = "isolationIntent" in request.payload;

      if (workspace?.runId === owner.runId) {
        const physicalKey = workspaceIsolationKey(workspace.realPath);

        if (
          state.isolation.hasWorkspaceHold(physicalKey) ||
          (isProtected &&
            (state.hasActiveWorkspaceWorkload(physicalKey, {
              realPath: workspace.realPath,
            }) ||
              state.hasActiveSessionProcessForWorkspace(workspace.realPath)))
        )
          return reply
            .status(409)
            .send(
              refusal(
                "CONFLICT",
                "workspace_in_use",
                isProtected
                  ? "Another isolated scope, session, or workspace workload already owns this workspace"
                  : "An isolated scope still owns the workspace",
              ),
            );
      }
    }
    let qualification: PreparedOfflineWorkspaceCommand | undefined;

    if (
      !existing &&
      request.command.kind === "workspace.run" &&
      binding.operationId === WORKSPACE_RUN_OPERATION &&
      "isolationIntent" in request.payload
    ) {
      const workload = parseWorkspaceWorkloadControlRequest(
        request,
        binding.target.handle,
      );

      try {
        qualification = prepareOfflineWorkspaceCommand({
          request: workload,
          handle: binding.target.handle,
          requestDigest,
          state,
          driver: args.offlineWorkspaceCommand,
          readCurrentCapability:
            args.readCurrentIsolationCapability ?? (() => undefined),
        });
      } catch (error) {
        if (!isSupervisorError(error)) throw error;

        return reply
          .status(409)
          .send(refusal(error.code, "isolation_unavailable", error.message));
      }
    }
    let provenance: {
      runId: string;
      assignmentId: string;
      assignmentEpoch: number;
    };

    if (owner.kind === "assignment") {
      const { hostKey, runId, assignmentId, assignmentEpoch }: CommandFence =
        owner;

      applyFence({
        state,
        fence: { hostKey, runId, assignmentId, assignmentEpoch },
        logger,
      });
      provenance = owner;
    } else if (owner.kind === "retained") {
      const workspace = state.getWorkspace(owner.workspaceHandle);
      const fence = workspace && state.getFence(workspace.runId);

      if (!workspace || !fence || workspace.runId !== owner.runId)
        return reply
          .status(409)
          .send(
            refusal(
              "FENCED",
              "stale_workspace_generation",
              "Retained integrity ownership is unavailable",
            ),
          );
      if (owner.releasedEpoch < fence.epoch)
        return reply
          .status(409)
          .send(
            refusal(
              "FENCED",
              "assignment_fenced",
              "Retained integrity epoch is below the host high-water epoch",
            ),
          );
      const execution = state.getWorkspaceExecutionState(owner.workspaceHandle);

      if (
        owner.releasedEpoch !== fence.epoch ||
        owner.releasedAssignmentId !== fence.assignmentId ||
        !execution ||
        owner.fence < execution.publicationFence ||
        (existing &&
          (existing.runId !== workspace.runId ||
            existing.assignmentId !== fence.assignmentId ||
            existing.epoch !== fence.epoch))
      )
        return reply
          .status(409)
          .send(
            refusal(
              "FENCED",
              "stale_workspace_generation",
              "Retained integrity assignment provenance disagrees with host state",
            ),
          );
      provenance = {
        runId: workspace.runId,
        assignmentId: fence.assignmentId,
        assignmentEpoch: fence.epoch,
      };
    } else {
      const workspace = state.getWorkspace(owner.workspaceHandle);
      const fence = workspace && state.getFence(workspace.runId);

      if (
        !workspace ||
        !fence ||
        (existing &&
          (existing.runId !== workspace.runId ||
            existing.assignmentId !== fence.assignmentId ||
            existing.epoch !== fence.epoch))
      )
        return reply
          .status(409)
          .send(
            refusal(
              "FENCED",
              "stale_workspace_generation",
              "Retained workspace ownership is unavailable",
            ),
          );
      provenance = {
        runId: workspace.runId,
        assignmentId: fence.assignmentId,
        assignmentEpoch: fence.epoch,
      };
    }
    const row: CommandReceiptRow = existing ?? {
      commandId: command.id,
      runId: provenance.runId,
      kind: command.kind,
      assignmentId: provenance.assignmentId,
      epoch: provenance.assignmentEpoch,
      hostSessionId: null,
      hostKey: owner.hostKey,
      requestVersion: 1,
      requestSchema: WORKSPACE_COMMAND_SCHEMA,
      requestDigest,
      eventId: null,
      phase: "accepted",
      httpStatus: 202,
      body: {
        sourceDigest,
        ...(effect.projectBindingDigest && {
          projectBindingDigest: effect.projectBindingDigest,
        }),
        ...(effect.preparationStop && { preparationStopped: true }),
        ...(command.kind === "workspace.materialize" && {
          inputStagingId: randomUUID(),
        }),
        workspaceTarget: binding.target,
        ...(owner.kind === "workspaceOperation"
          ? { workspaceOwner: owner }
          : {}),
        ...(owner.kind === "retained" ? { integrityRetainedOwner: owner } : {}),
        ...("dispositionId" in request.payload
          ? { archiveDispositionId: request.payload.dispositionId }
          : {}),
      },
      receivedAt: new Date().toISOString(),
      completedAt: null,
    };

    if (!existing) {
      try {
        state.putReceipt(
          row,
          {
            kind:
              effect.preparationStop ||
              command.kind === "workspace.cancel" ||
              command.kind === "workspace.release"
                ? "teardown"
                : command.kind === "workspace.integrity.verify"
                  ? "resolve"
                  : "new_work",
          },
          qualification?.reservation,
        );
      } catch (error) {
        if (
          isSupervisorError(error) &&
          (error.details?.reason === "workspace_workload_cancelled" ||
            error.details?.reason === "workspace_in_use")
        )
          return reply
            .status(409)
            .send(
              refusal("CONFLICT", error.details.reason, error.message),
            );
        throw error;
      }
    }

    const execution = finish(
      row,
      existing &&
        request.command.kind === "workspace.run" &&
        binding.operationId === WORKSPACE_RUN_OPERATION
        ? {
            ...effect,
            async run() {
              const result = await recoverWorkspaceWorkload(
                existing,
                binding.target.generation,
                state.isolation,
              );

              return reconcile && result?.quiescence !== "proved"
                ? null
                : result;
            },
          }
        : effect,
      qualification,
    )
      .catch((error: unknown) => {
        qualification?.holdIfUnretired();
        state.reportRuntimeStorageFailure(error);
        logger.error(
          {
            commandId: row.commandId,
            runId: row.runId,
            errorType: error instanceof Error ? error.name : typeof error,
          },
          "workspace-preparation-terminal-write-failed",
        );
      })
      .finally(() => inflight.delete(command.id));

    inflight.set(command.id, execution);

    return accept();
  }

  return {
    inflight,
    admit,
    assertCurrent,
    settleStoppedWorkload,
  };
}
