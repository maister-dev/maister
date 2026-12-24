import type { WorkspaceWorkloadResult } from "../../runtime/workspace-prepare";
import type { WorkspaceReceiptCoordinator } from "./workspace-prepare-receipts";
import type { WorkspacePrepareOptions } from "./workspace-prepare-schemas";

import { z } from "zod";

import { parseWorkspaceWorkloadControlRequest } from "../../runtime/execution-host-control";
import {
  isWorkspaceGenerationTarget,
  WORKSPACE_CANCEL_OPERATION,
  WORKSPACE_CHECKPOINT_OPERATION,
  WORKSPACE_MATERIALIZE_OPERATION,
  WORKSPACE_PREPARE_OPERATION,
  WORKSPACE_PREPARE_TARGET,
  WORKSPACE_RESTORE_OPERATION,
  WORKSPACE_RUN_OPERATION,
  workspaceEvidenceDigest,
} from "../../runtime/workspace-prepare";

import {
  isUnconfirmedWorkspaceReceipt,
  workspaceProjectBindingDigest,
} from "./host-state";
import { prepareOwnedWorkspace } from "./prepare-owned-workspace";
import { SupervisorError } from "./types";
import {
  checkpointOwnedWorkspace,
  restoreOwnedWorkspace,
  WorkspaceGitEffectUnconfirmed,
} from "./workspace-git-checkpoint";
import { materializeWorkspaceInputs } from "./workspace-input-materialization";
import { registerRetainedWorkspaceRoutes } from "./workspace-prepare-retained";
import {
  cancelSchema,
  checkpointSchema,
  getSource,
  materializeSchema,
  readDirectoryProfiles,
  refusal,
  requestSchema,
  restoreSchema,
  workloadSchema,
  workspaceHandle,
} from "./workspace-prepare-schemas";
import {
  recoverWorkspaceWorkload,
  runWorkspaceWorkload,
} from "./workspace-workload";

export function registerWorkspaceCommandRoutes(
  args: WorkspacePrepareOptions,
  coordinator: WorkspaceReceiptCoordinator,
  workloads: Map<string, AbortController>,
): void {
  const {
    app,
    state,
    registry,
    objects,
    events,
    runtimeRoot,
    sources,
    logger,
  } = args;
  const directories = readDirectoryProfiles();
  const { admit, inflight, settleStoppedWorkload } = coordinator;

  for (const route of ["/v1/workspaces/prepare", "/v1/workspaces/prepare/stop"])
    app.post(route, async (req, reply) => {
      if (
        req.body &&
        typeof req.body === "object" &&
        "workspaceProtocol" in req.body &&
        req.body.workspaceProtocol !== 1
      )
        return reply
          .status(503)
          .send(
            refusal(
              "EXECUTOR_UNAVAILABLE",
              "workspace_protocol_unsupported",
              "Workspace protocol 1 is required",
            ),
          );
      const parsed = requestSchema.safeParse(req.body);

      if (!parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace preparation request",
            ),
          );
      const request = parsed.data;
      const source = getSource(sources, directories, request);
      const repositoryId =
        request.payload.mode === "ownWorktree" ||
        request.payload.mode === "readOnlyCheckout"
          ? request.payload.repositoryId
          : undefined;
      const projectBinding =
        repositoryId === undefined
          ? undefined
          : state.getActiveProjectBinding(repositoryId);
      const projectBindingDigest =
        repositoryId && projectBinding && projectBinding.locator === source
          ? workspaceProjectBindingDigest(repositoryId, projectBinding)
          : undefined;

      return admit(reply, {
        request,
        binding: {
          operationId: WORKSPACE_PREPARE_OPERATION,
          target: WORKSPACE_PREPARE_TARGET,
        },
        sourceDigest: source === null ? null : workspaceEvidenceDigest(source),
        ...(projectBindingDigest && { projectBindingDigest }),
        ...(route.endsWith("/stop") && { preparationStop: true as const }),
        run: (assertOwner, assertMayCreate) =>
          prepareOwnedWorkspace({
            assertMayCreate,
            request,
            source,
            state,
            registry,
            runtimeRoot,
            assertOwner,
            logger,
          }),
      });
    });

  for (const route of [
    "/v1/workspaces/:id/materialization",
    "/v1/workspaces/:id/materialization/stop",
  ])
    app.post<{ Params: { id: string } }>(route, async (req, reply) => {
      const parsed = materializeSchema.safeParse(req.body);
      const handle = workspaceHandle.safeParse(req.params.id);

      if (!parsed.success || !handle.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace input request",
            ),
          );
      const request = parsed.data;

      return admit(reply, {
        request,
        binding: {
          operationId: WORKSPACE_MATERIALIZE_OPERATION,
          target: {
            kind: "workspace",
            handle: handle.data,
            generation: request.payload.generation,
          },
        },
        sourceDigest: null,
        ...(route.endsWith("/stop") && { preparationStop: true as const }),
        run: (_assertOwner, assertMayCreate) =>
          materializeWorkspaceInputs({
            handle: handle.data,
            request,
            state,
            objects,
            runtimeRoot,
            sources,
            assertOwner: assertMayCreate,
          }),
      });
    });

  app.post<{ Params: { id: string } }>(
    "/v1/workspaces/:id/commands",
    async (req, reply) => {
      const handle = workspaceHandle.safeParse(req.params.id);
      let request:
        ReturnType<typeof parseWorkspaceWorkloadControlRequest> | undefined;

      try {
        if (handle.success) {
          const payload = (req.body as { payload?: unknown } | null)?.payload;

          if (
            payload &&
            typeof payload === "object" &&
            Object.hasOwn(payload, "isolationIntent")
          )
            request = parseWorkspaceWorkloadControlRequest(
              req.body,
              handle.data,
            );
          else request = workloadSchema.parse(req.body);
        }
      } catch {
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace workload request",
            ),
          );
      }
      if (!request || !handle.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace workload request",
            ),
          );

      return admit(reply, {
        request,
        binding: {
          operationId: WORKSPACE_RUN_OPERATION,
          target: {
            kind: "workspace",
            handle: handle.data,
            generation: request.payload.generation,
          },
        },
        sourceDigest: null,
        revalidateBeforeAdmit: () =>
          state.isWorkspaceWorkloadCancelled({
            ...request.owner,
            commandId: request.command.id,
            handle: handle.data,
            generation: request.payload.generation,
          })
            ? {
                status: 409,
                body: refusal(
                  "CONFLICT",
                  "workspace_workload_cancelled",
                  "The retained cancellation forbids admitting this workload",
                ),
              }
            : null,
        async run(assertOwner, _assertMayCreate, qualification) {
          const controller = new AbortController();

          workloads.set(request.command.id, controller);
          try {
            return await runWorkspaceWorkload({
              request,
              handle: handle.data,
              state,
              events,
              objects,
              runtimeRoot,
              signal: controller.signal,
              ...(qualification && {
                qualifiedCommand: qualification.command,
                hasVerifiedScopeRetirement: qualification.scopeEmpty,
                recordQualifiedOutput: qualification.recordOutput,
              }),
              assertOwner,
              logger,
            });
          } finally {
            workloads.delete(request.command.id);
          }
        },
      });
    },
  );

  app.post<{ Params: { id: string; commandId: string } }>(
    "/v1/workspaces/:id/commands/:commandId/cancel",
    async (req, reply) => {
      const parsed = cancelSchema.safeParse(req.body);
      const handle = workspaceHandle.safeParse(req.params.id);
      const targetId = z.string().uuid().safeParse(req.params.commandId);

      if (
        !parsed.success ||
        !handle.success ||
        !targetId.success ||
        parsed.data.command.id === targetId.data
      )
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workload cancellation",
            ),
          );
      const request = parsed.data;
      const resolveCancelTarget = () => {
        const original = state.getReceipt(targetId.data);
        const originalTarget = (
          original?.body as { workspaceTarget?: unknown } | undefined
        )?.workspaceTarget;
        const workspace = state.getWorkspace(handle.data);
        const matchingOriginal = Boolean(
          original &&
          original.kind === "workspace.run" &&
          original.runId === request.owner.runId &&
          original.assignmentId === request.owner.assignmentId &&
          original.epoch === request.owner.assignmentEpoch &&
          isWorkspaceGenerationTarget(originalTarget) &&
          originalTarget.handle === handle.data &&
          originalTarget.generation === request.payload.generation,
        );
        const pendingTarget = Boolean(
          !original &&
          workspace?.runId === request.owner.runId &&
          workspace.releasedAt === null &&
          state.getWorkspaceExecutionState(handle.data)?.generation ===
            request.payload.generation,
        );

        return { original, matchingOriginal, pendingTarget };
      };

      return admit(reply, {
        request,
        binding: {
          operationId: WORKSPACE_CANCEL_OPERATION,
          target: {
            kind: "cancelWorkload",
            handle: handle.data,
            generation: request.payload.generation,
            commandId: targetId.data,
          },
        },
        sourceDigest: null,
        revalidateBeforeAdmit: () => {
          const { matchingOriginal, pendingTarget } = resolveCancelTarget();

          return !matchingOriginal && !pendingTarget
            ? {
                status: 409,
                body: refusal(
                  "FENCED",
                  "stale_workspace_generation",
                  "The cancellation owner differs from the retained workload",
                ),
              }
            : null;
        },
        async run(assertOwner) {
          assertOwner();
          const targetCommandId = targetId.data;
          const { original, matchingOriginal } = resolveCancelTarget();

          if (!original) {
            if (
              !state.isWorkspaceWorkloadCancelled({
                ...request.owner,
                commandId: targetCommandId,
                handle: handle.data,
                generation: request.payload.generation,
              })
            )
              throw new SupervisorError(
                "FENCED",
                "Cancellation no longer owns the missing workload",
                {
                  details: { reason: "stale_workspace_generation" },
                },
              );

            return { targetCommandId, quiescence: "proved", objects: [] };
          }
          if (!matchingOriginal)
            throw new SupervisorError(
              "FENCED",
              "Cancellation no longer owns its workload",
              {
                details: { reason: "stale_workspace_generation" },
              },
            );
          workloads.get(targetCommandId)?.abort();
          await inflight.get(targetCommandId);
          const receipt = state.getReceipt(targetCommandId);

          if (
            receipt &&
            (receipt.phase === "accepted" ||
              isUnconfirmedWorkspaceReceipt(receipt)) &&
            state.isolation.getCommand(targetCommandId)?.phase === "retired"
          ) {
            state.recoverIsolatedWorkspaceCommand(targetCommandId);

            return {
              targetCommandId,
              quiescence: "proved",
              objects: [],
            };
          }
          const completed =
            receipt?.phase === "completed"
              ? (receipt.body as { result?: WorkspaceWorkloadResult }).result
              : undefined;
          const retained =
            completed?.quiescence === "proved" &&
            !state.isolation.hasCommandHold(targetCommandId)
              ? completed
              : receipt
                ? await recoverWorkspaceWorkload(
                    receipt,
                    request.payload.generation,
                    state.isolation,
                  )
                : undefined;

          if (receipt && retained)
            settleStoppedWorkload(receipt, request.owner, retained);

          return {
            targetCommandId,
            quiescence: retained?.quiescence ?? "uncertain",
            objects: retained?.objects ?? [],
          };
        },
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/v1/workspaces/:id/checkpoint",
    async (req, reply) => {
      const parsed = checkpointSchema.safeParse(req.body);
      const handle = workspaceHandle.safeParse(req.params.id);

      if (!parsed.success || !handle.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace checkpoint request",
            ),
          );

      return admit(reply, {
        request: parsed.data,
        binding: {
          operationId: WORKSPACE_CHECKPOINT_OPERATION,
          target: {
            kind: "workspace",
            handle: handle.data,
            generation: parsed.data.payload.generation,
          },
        },
        sourceDigest: null,
        async run(assertOwner) {
          const dirtyResolution =
            parsed.data.payload.recovery?.action === "dirty_resolution";
          const replayingClaim =
            dirtyResolution &&
            state.getWorkspaceExecutionState(handle.data)?.operationClaimId ===
              parsed.data.command.id;

          try {
            return await checkpointOwnedWorkspace(
              { state, handle: handle.data, assertOwner },
              parsed.data,
            );
          } catch (cause) {
            if (
              !replayingClaim ||
              cause instanceof WorkspaceGitEffectUnconfirmed
            )
              throw cause;
            // Once a dirty_resolution may have reached Git, refusal cannot release its writer fence.
            throw new WorkspaceGitEffectUnconfirmed(
              "Retained dirty resolution could not prove its exact resulting tree",
              { cause },
            );
          }
        },
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/v1/workspaces/:id/restore",
    async (req, reply) => {
      const parsed = restoreSchema.safeParse(req.body);
      const handle = workspaceHandle.safeParse(req.params.id);

      if (!parsed.success || !handle.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace restore request",
            ),
          );

      return admit(reply, {
        request: parsed.data,
        binding: {
          operationId: WORKSPACE_RESTORE_OPERATION,
          target: {
            kind: "workspace",
            handle: handle.data,
            generation: parsed.data.payload.generation,
          },
        },
        sourceDigest: null,
        async run(assertOwner) {
          const replayingClaim =
            state.getWorkspaceExecutionState(handle.data)?.operationClaimId ===
            parsed.data.command.id;

          try {
            return await restoreOwnedWorkspace(
              { state, handle: handle.data, assertOwner },
              parsed.data,
            );
          } catch (cause) {
            if (
              !replayingClaim ||
              cause instanceof WorkspaceGitEffectUnconfirmed
            )
              throw cause;
            // Once a restore may have reached Git, refusal cannot release its writer fence.
            throw new WorkspaceGitEffectUnconfirmed(
              "Retained restore could not prove its exact resulting tree",
              { cause },
            );
          }
        },
      });
    },
  );

  registerRetainedWorkspaceRoutes(args, coordinator);
}
