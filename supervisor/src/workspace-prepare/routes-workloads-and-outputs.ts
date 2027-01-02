import type { FastifyReply } from "fastify";
import type {
  WorkspaceIntegrityBinding,
  WorkspaceWorkloadResult,
} from "../../../runtime/workspace-prepare";
import type {
  StatusRequest,
  WorkspacePrepareContext,
} from "./admission-and-receipts";

import { z } from "zod";

import { parseWorkspaceWorkloadControlRequest } from "../../../runtime/execution-host-control";
import { isUnconfirmedWorkspaceReceipt } from "../host-state";

import {
  isWorkspaceGenerationTarget,
  WORKSPACE_ANSWER_ALIAS,
  WORKSPACE_CANCEL_OPERATION,
  WORKSPACE_INTEGRITY_ADVANCE_OPERATION,
  WORKSPACE_INTEGRITY_CAPTURE_OPERATION,
  WORKSPACE_INTEGRITY_VERIFY_OPERATION,
  WORKSPACE_MAX_ANSWER_FILES,
  WORKSPACE_MAX_ARTIFACTS,
  WORKSPACE_RUN_OPERATION,
  WORKSPACE_WORKLOAD_KINDS,
  workspaceCommandRequestDigest,
  workspaceEvidenceDigest,
} from "../../../runtime/workspace-prepare";
import {
  WorkspaceIntegrityAdvanceRequestSchema,
  WorkspaceIntegrityCaptureRequestSchema,
  WorkspaceIntegrityVerifyRequestSchema,
} from "../../../runtime/operational-workspace";
import { workspaceCaptureIdentity } from "../../../runtime/workspace-change-preview";
import {
  readWorkspaceOutputVerificationRequest,
  workspaceOutputVerificationRequestDigest,
} from "../../../runtime/workspace-output-verification";
import {
  advanceOperationalWorkspaceIntegrity,
  assertIntegrityLimitsNotExpired,
  captureOperationalWorkspaceIntegrity,
  verifyOperationalWorkspaceIntegrity,
} from "../operational-integrity";
import { isSupervisorError, SupervisorError } from "../types";
import {
  isPrivateWorkspace,
  workspaceSafeLogFields,
} from "../private-log-fields";
import { REPLAYED_HEADER } from "../command-receipts";
import {
  sealWorkspaceAttachmentCapture,
  workspaceAttachmentCaptureSchema,
} from "../workspace-attachment-capture";
import { verifyWorkspaceOutputs } from "../workspace-output-verification";
import {
  recoverWorkspaceWorkload,
  runWorkspaceWorkload,
} from "../workspace-workload";

import {
  commandHeaderSchema,
  generation,
  opaqueId,
  ownerSchema,
  refusal,
  sha256,
  workspaceHandle,
} from "./admission-and-receipts";

const workloadSchema = z
  .object({
    workspaceProtocol: z.literal(1),
    owner: ownerSchema,
    command: commandHeaderSchema("workspace.run"),
    payload: z
      .object({
        generation,
        workload: z.enum(WORKSPACE_WORKLOAD_KINDS),
        declarationId: opaqueId,
        inputGeneration: generation,
        inputDigest: sha256,
        templateContext: z
          .object({ objectId: z.string().uuid(), sha256 })
          .strict()
          .optional(),
        artifactKeys: z
          .array(sha256)
          .min(1)
          .max(WORKSPACE_MAX_ARTIFACTS)
          .optional(),
        answerFiles: z
          .array(
            z.strictObject({
              alias: z.string().regex(WORKSPACE_ANSWER_ALIAS),
              objectId: z.string().uuid(),
              sha256,
            }),
          )
          .min(1)
          .max(WORKSPACE_MAX_ANSWER_FILES)
          .optional(),
      })
      .strict(),
  })
  .strict();

const cancelSchema = z
  .object({
    workspaceProtocol: z.literal(1),
    owner: ownerSchema,
    command: commandHeaderSchema("workspace.cancel"),
    payload: z.object({ generation }).strict(),
  })
  .strict();

function unsupportedProtocolReply(
  body: unknown,
  reply: FastifyReply,
): FastifyReply | null {
  if (
    body &&
    typeof body === "object" &&
    "workspaceProtocol" in body &&
    body.workspaceProtocol !== 1
  ) {
    return reply
      .status(503)
      .send(
        refusal(
          "EXECUTOR_UNAVAILABLE",
          "workspace_protocol_unsupported",
          "Workspace protocol 1 is required",
        ),
      );
  }

  return null;
}

function expiredIntegrityLimitsReply(
  ctx: WorkspacePrepareContext,
  commandId: string,
  limits: Parameters<typeof assertIntegrityLimitsNotExpired>[0],
  reply: FastifyReply,
): FastifyReply | null {
  if (ctx.state.getReceipt(commandId)) return null;
  try {
    assertIntegrityLimitsNotExpired(limits, Date.now());

    return null;
  } catch (error) {
    if (isSupervisorError(error)) {
      return reply
        .status(409)
        .send(
          refusal(
            error.code,
            String(
              error.details?.reason ?? "operational_integrity_limits_expired",
            ),
            error.message,
          ),
        );
    }
    throw error;
  }
}

export function registerWorkspaceWorkloadAndOutputRoutes(
  ctx: WorkspacePrepareContext,
): void {
  const {
    app,
    state,
    sessions,
    objects,
    events,
    runtimeRoot,
    inflight,
    captures,
    verifications,
    workloads,
    settleStoppedWorkload,
    admit,
    logger,
  } = ctx;

  app.post<StatusRequest>(
    "/v1/workspaces/:id/attachment-captures",
    async (req, reply) => {
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = workspaceAttachmentCaptureSchema.safeParse(req.body);

      if (!handle.success || !parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace capture selector",
            ),
          );

      const input = parsed.data;
      const digest = workspaceEvidenceDigest({
        handle: handle.data,
        ...workspaceCaptureIdentity(input),
      });
      const active = captures.get(input.commandId);
      const replayed = Boolean(active || state.getReceipt(input.commandId));

      if (active && active.digest !== digest)
        return reply
          .status(409)
          .send(
            refusal(
              "CONFLICT",
              "command_digest_mismatch",
              "Capture command already binds a different request",
            ),
          );
      const work =
        active?.work ??
        sealWorkspaceAttachmentCapture(
          { state, objects, events },
          handle.data,
          input,
        ).finally(() => captures.delete(input.commandId));

      if (!active) captures.set(input.commandId, { digest, work });

      const isPrivateCaptureWorkspace = () => {
        const ws = state.getWorkspace(handle.data);
        const exec = state.getWorkspaceExecutionState(handle.data);

        return isPrivateWorkspace({
          kind: ws?.kind,
          preparationMode: exec?.preparationMode,
        });
      };

      try {
        const receipt = await work;

        if (replayed) reply.header(REPLAYED_HEADER, "true");
        logger.info(
          workspaceSafeLogFields(isPrivateCaptureWorkspace(), {
            commandId: input.commandId,
            side: input.payload.side,
            generation: receipt.generation,
            replayed,
          }),
          "workspace-attachment-capture-sealed",
        );

        return receipt;
      } catch (error) {
        if (!isSupervisorError(error)) throw error;
        const reason = String(error.details?.reason ?? "capture_unavailable");
        const status =
          reason === "resource_unavailable"
            ? 404
            : reason === "workspace_released"
              ? 410
              : 409;

        logger.warn(
          workspaceSafeLogFields(isPrivateCaptureWorkspace(), {
            commandId: input.commandId,
            side: input.payload.side,
            reason,
          }),
          "workspace-attachment-capture-refused",
        );
        const receipt = state.getReceipt(input.commandId);
        const problem = refusal(error.code, reason, error.message);

        if (
          input.retained &&
          receipt?.kind === "workspace.attachment-capture" &&
          receipt.phase === "rejected" &&
          receipt.requestDigest === digest
        )
          return reply.status(status).send({
            ...problem,
            details: {
              reason,
              rejectedCaptureId: input.commandId,
              rejectedCaptureDigest: digest,
            },
          });

        return reply.status(status).send(problem);
      }
    },
  );

  app.post<StatusRequest>(
    "/v1/workspaces/:id/output-verifications",
    async (req, reply) => {
      const handle = workspaceHandle.safeParse(req.params.id);
      const input = readWorkspaceOutputVerificationRequest(req.body);

      if (!handle.success || !input) {
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace output verification request",
            ),
          );
      }

      const digest = workspaceOutputVerificationRequestDigest(
        handle.data,
        input,
      );
      const active = verifications.get(input.commandId);
      const alreadyCompleted =
        state.getReceipt(input.commandId)?.phase === "completed";

      if (active && active.digest !== digest) {
        return reply
          .status(409)
          .send(
            refusal(
              "CONFLICT",
              "command_digest_mismatch",
              "Output verification command already binds a different request",
            ),
          );
      }
      const work =
        active?.work ??
        verifyWorkspaceOutputs(
          { state, objects, events, logger },
          handle.data,
          input,
        ).finally(() => verifications.delete(input.commandId));

      if (!active) verifications.set(input.commandId, { digest, work });

      try {
        const result = await work;
        const replayed = result.replayed || Boolean(active) || alreadyCompleted;

        if (replayed) reply.header(REPLAYED_HEADER, "true");

        return reply
          .status(200)
          .send(replayed ? { ...result, replayed: true } : result);
      } catch (error) {
        if (!isSupervisorError(error)) throw error;
        const reason = String(error.details?.reason ?? "invalid_request");
        const status =
          error.code === "EXECUTOR_UNAVAILABLE"
            ? 503
            : reason === "workspace_released"
              ? 404
              : reason === "invalid_request"
                ? 400
                : 409;

        const ws = state.getWorkspace(handle.data);
        const exec = state.getWorkspaceExecutionState(handle.data);

        logger.warn(
          workspaceSafeLogFields(
            isPrivateWorkspace({
              kind: ws?.kind,
              preparationMode: exec?.preparationMode,
            }),
            { commandId: input.commandId, runId: input.runId, reason, status },
          ),
          "supervisor.output_verification.refused",
        );

        return reply
          .status(status)
          .send(refusal(error.code, reason, error.message));
      }
    },
  );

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
          state.hasWorkspaceCancelFence(request.command.id)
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
    "/v1/workspaces/:id/integrity/capture",
    async (req, reply) => {
      const protocolFailure = unsupportedProtocolReply(req.body, reply);

      if (protocolFailure) return protocolFailure;
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = WorkspaceIntegrityCaptureRequestSchema.safeParse(req.body);

      if (!handle.success || !parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace integrity capture request",
            ),
          );
      const request = parsed.data;
      const expired = expiredIntegrityLimitsReply(
        ctx,
        request.command.id,
        request.payload.limits,
        reply,
      );

      if (expired) return expired;
      const binding: WorkspaceIntegrityBinding = {
        operationId: WORKSPACE_INTEGRITY_CAPTURE_OPERATION,
        target: {
          kind: "workspace",
          handle: handle.data,
          generation: request.payload.workspaceGeneration,
        },
      };
      const requestSha256 = workspaceCommandRequestDigest(request, binding);

      return admit(reply, {
        request,
        binding,
        sourceDigest: null,
        run: (assertOwner) =>
          captureOperationalWorkspaceIntegrity({
            state,
            sessions,
            runtimeRoot,
            handle: handle.data,
            request,
            requestSha256,
            assertOwner,
            logger,
          }),
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/v1/workspaces/:id/integrity/advance",
    async (req, reply) => {
      const protocolFailure = unsupportedProtocolReply(req.body, reply);

      if (protocolFailure) return protocolFailure;
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = WorkspaceIntegrityAdvanceRequestSchema.safeParse(req.body);

      if (!handle.success || !parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace integrity advance request",
            ),
          );
      const request = parsed.data;
      const expired = expiredIntegrityLimitsReply(
        ctx,
        request.command.id,
        request.payload.limits,
        reply,
      );

      if (expired) return expired;
      const binding: WorkspaceIntegrityBinding = {
        operationId: WORKSPACE_INTEGRITY_ADVANCE_OPERATION,
        target: {
          kind: "workspace",
          handle: handle.data,
          generation: request.payload.workspaceGeneration,
        },
      };
      const requestSha256 = workspaceCommandRequestDigest(request, binding);

      return admit(reply, {
        request,
        binding,
        sourceDigest: null,
        run: (assertOwner) =>
          advanceOperationalWorkspaceIntegrity({
            state,
            sessions,
            runtimeRoot,
            handle: handle.data,
            request,
            requestSha256,
            assertOwner,
            logger,
          }),
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/v1/workspaces/:id/integrity/verify",
    async (req, reply) => {
      const protocolFailure = unsupportedProtocolReply(req.body, reply);

      if (protocolFailure) return protocolFailure;
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = WorkspaceIntegrityVerifyRequestSchema.safeParse(req.body);

      if (
        !handle.success ||
        !parsed.success ||
        (parsed.data.owner.kind === "retained" &&
          parsed.data.owner.workspaceHandle !== handle.data)
      )
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace integrity verify request",
            ),
          );
      const request = parsed.data;
      const expired = expiredIntegrityLimitsReply(
        ctx,
        request.command.id,
        request.payload.limits,
        reply,
      );

      if (expired) return expired;
      const binding: WorkspaceIntegrityBinding = {
        operationId: WORKSPACE_INTEGRITY_VERIFY_OPERATION,
        target: {
          kind: "workspace",
          handle: handle.data,
          generation: request.payload.workspaceGeneration,
        },
      };
      const requestSha256 = workspaceCommandRequestDigest(request, binding);

      return admit(reply, {
        request,
        binding,
        sourceDigest: null,
        run: (assertOwner) =>
          verifyOperationalWorkspaceIntegrity({
            state,
            sessions,
            runtimeRoot,
            handle: handle.data,
            request,
            requestSha256,
            assertOwner,
            logger,
          }),
      });
    },
  );
}
