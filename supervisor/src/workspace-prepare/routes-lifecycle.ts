import type { WorkspaceRetainedRequest } from "../../../runtime/workspace-prepare";
import type { WorkspacePrepareContext } from "./admission-and-receipts";

import { z } from "zod";

import {
  checkpointPayloadSchema,
  restorePayloadSchema,
} from "../../../runtime/workspace-recovery";
import { GIT_OBJECT_ID } from "../../../runtime/wait-head";
import {
  isRetainedArchiveRef,
  isWorkspaceRetainedRequest,
  WORKSPACE_CHECKPOINT_OPERATION,
  WORKSPACE_MATERIALIZE_OPERATION,
  WORKSPACE_PREPARE_OPERATION,
  WORKSPACE_PREPARE_TARGET,
  WORKSPACE_PRESERVE_OPERATION,
  WORKSPACE_PUBLISH_OPERATION,
  WORKSPACE_RELEASE_OPERATION,
  WORKSPACE_RESTORE_OPERATION,
  WORKSPACE_SYNC_OPERATION,
  workspaceEvidenceDigest,
} from "../../../runtime/workspace-prepare";
import { isSupervisorError, SupervisorError } from "../types";
import { workspaceProjectBindingDigest } from "../host-state";
import { prepareOwnedWorkspace } from "../prepare-owned-workspace";
import { materializeWorkspaceInputs } from "../workspace-input-materialization";
import {
  checkpointOwnedWorkspace,
  restoreOwnedWorkspace,
  WorkspaceGitEffectUnconfirmed,
} from "../workspace-git-checkpoint";
import {
  openRetainedWorkspacePullRequest,
  publishOwnedWorkspace,
} from "../workspace-publish";
import { syncOwnedWorkspace } from "../workspace-sync";
import {
  preserveOwnedWorkspace,
  releaseArchivedWorkspace,
} from "../workspace-archive";

import {
  commandHeaderSchema,
  generation,
  getSource,
  opaqueId,
  ownerSchema,
  refusal,
  sha256,
  workspaceHandle,
} from "./admission-and-receipts";

const operationalBranchSchema = z
  .object({
    ref: z
      .string()
      .regex(/^refs\/heads\/maister-op\/[A-Za-z0-9._-]{1,128}$/u),
    exclusive: z.literal(true),
  })
  .strict();

const requestSchema = z
  .object({
    workspaceProtocol: z.literal(1),
    command: commandHeaderSchema("workspace.prepare"),
    owner: ownerSchema,
    payload: z.union([
      z
        .object({
          mode: z.literal("ownWorktree"),
          repositoryId: opaqueId,
          commit: z.string().regex(GIT_OBJECT_ID),
          inputDigest: sha256,
          branch: operationalBranchSchema.optional(),
          retainedRef: z.string().refine(isRetainedArchiveRef).optional(),
        })
        .strict(),
      z
        .object({
          mode: z.literal("readOnlyCheckout"),
          repositoryId: opaqueId,
          commit: z.string().regex(GIT_OBJECT_ID),
          inputDigest: sha256,
        })
        .strict(),
      z
        .object({
          mode: z.literal("sharedWorktree"),
          parentHandle: workspaceHandle,
          parentGeneration: generation,
          inputDigest: sha256,
        })
        .strict(),
      z
        .object({
          mode: z.literal("directory"),
          directoryProfileId: opaqueId,
          inputDigest: sha256,
        })
        .strict(),
      z
        .object({
          mode: z.literal("emptyDirectory"),
          inputDigest: sha256,
          companyId: opaqueId.optional(),
        })
        .strict(),
    ]),
  })
  .strict();

const materializeSchema = z
  .object({
    workspaceProtocol: z.literal(1),
    owner: ownerSchema,
    command: commandHeaderSchema("workspace.materialize"),
    payload: z
      .object({
        generation,
        manifestDigest: sha256,
        objects: z
          .array(z.object({ objectId: z.string().uuid(), sha256 }).strict())
          .min(1)
          .max(256),
      })
      .strict(),
  })
  .strict();

const checkpointSchema = z
  .object({
    workspaceProtocol: z.literal(1),
    owner: ownerSchema,
    command: commandHeaderSchema("workspace.checkpoint"),
    payload: checkpointPayloadSchema,
  })
  .strict();

const restoreSchema = z
  .object({
    workspaceProtocol: z.literal(1),
    owner: ownerSchema,
    command: commandHeaderSchema("workspace.restore"),
    payload: restorePayloadSchema,
  })
  .strict();

/** The local API and both outbound transports validate the same operation envelope. */
function retainedRequestSchema<
  K extends WorkspaceRetainedRequest["command"]["kind"],
>(kind: K) {
  return z.custom<Extract<WorkspaceRetainedRequest, { command: { kind: K } }>>(
    (value) => isWorkspaceRetainedRequest(value) && value.command.kind === kind,
  );
}

const publishSchema = retainedRequestSchema("workspace.publish");
const archiveSchema = retainedRequestSchema("workspace.preserve");
const syncSchema = retainedRequestSchema("workspace.sync");
const releaseSchema = retainedRequestSchema("workspace.release");

export function registerWorkspaceLifecycleRoutes(
  ctx: WorkspacePrepareContext,
): void {
  const {
    app,
    state,
    registry,
    objects,
    events,
    runtimeRoot,
    sources,
    directories,
    logger,
    admit,
  } = ctx;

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
            if (!replayingClaim || cause instanceof WorkspaceGitEffectUnconfirmed)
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
            if (!replayingClaim || cause instanceof WorkspaceGitEffectUnconfirmed)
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

  app.post<{ Params: { id: string } }>(
    "/v1/workspaces/:id/publication",
    async (req, reply) => {
      const parsed = publishSchema.safeParse(req.body);

      if (!parsed.success || parsed.data.owner.workspaceHandle !== req.params.id)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Publication owner and workspace must match",
            ),
          );

      const request = parsed.data;
      const { workspaceHandle: handle, workspaceGeneration: gen } =
        request.owner;
      const source = sources.get(request.payload.expected.remoteId);

      return admit(reply, {
        request,
        binding: {
          operationId: WORKSPACE_PUBLISH_OPERATION,
          target: { kind: "workspace", handle, generation: gen },
        },
        sourceDigest:
          source === undefined ? null : workspaceEvidenceDigest(source),
        async run(assertOwner) {
          const replaying =
            state.getWorkspaceExecutionState(handle)?.operationClaimId ===
            request.command.id;

          try {
            const workspace = state.getWorkspace(handle);
            const fence = workspace && state.getFence(workspace.runId);

            if (!workspace || !fence || source === undefined)
              throw new SupervisorError(
                "PRECONDITION",
                "The publication source or checkout is unavailable",
                {
                  details: { reason: "source_ref_unapproved" },
                },
              );
            const verifyBinding = () => {
              assertOwner();
              const { remoteId } = request.payload.expected;

              if (
                sources.get(remoteId) !== source ||
                sources.revision?.(remoteId) !== request.payload.grantRevision ||
                (sources.revision &&
                  (!request.payload.grantRevision ||
                    !request.payload.reviewDigest))
              )
                throw new SupervisorError(
                  "FENCED",
                  "The reviewed publication binding changed",
                  {
                    details: { reason: "source_ref_unapproved" },
                  },
                );
            };

            verifyBinding();
            const input = {
              state,
              runtimeRoot,
              source,
              runId: workspace.runId,
              verifyBinding,
              assignmentId: fence.assignmentId,
              assignmentEpoch: fence.epoch,
            };

            return request.payload.publication === "openPullRequest"
              ? await openRetainedWorkspacePullRequest(
                  input,
                  request,
                  assertOwner,
                  logger,
                )
              : await publishOwnedWorkspace(input, request, logger);
          } catch (cause) {
            if (
              isSupervisorError(cause) &&
              cause.details?.reason === "publication_refused"
            )
              throw cause;
            if (!replaying || cause instanceof WorkspaceGitEffectUnconfirmed)
              throw cause;
            throw new WorkspaceGitEffectUnconfirmed(
              "Retained publication verification could not finish",
              { cause },
            );
          }
        },
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/v1/workspaces/:id/sync",
    async (req, reply) => {
      const parsed = syncSchema.safeParse(req.body);

      if (!parsed.success || parsed.data.owner.workspaceHandle !== req.params.id)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Sync owner and workspace must match",
            ),
          );
      const request = parsed.data;
      const { workspaceHandle: handle, workspaceGeneration: gen } =
        request.owner;
      const source = sources.get(request.payload.expected.remoteId);
      const sourceRevision = sources.revision?.(
        request.payload.expected.remoteId,
      );

      return admit(reply, {
        request,
        binding: {
          operationId: WORKSPACE_SYNC_OPERATION,
          target: { kind: "workspace", handle, generation: gen },
        },
        sourceDigest:
          source === undefined ? null : workspaceEvidenceDigest(source),
        async run(assertOwner) {
          const workspace = state.getWorkspace(handle);
          const fence = workspace && state.getFence(workspace.runId);

          if (!workspace || !fence || source === undefined)
            throw new SupervisorError(
              "PRECONDITION",
              "The sync source or checkout is unavailable",
              {
                details: { reason: "source_ref_unapproved" },
              },
            );
          const verifyBinding = () => {
            assertOwner();
            const { remoteId } = request.payload.expected;

            if (
              sources.get(remoteId) !== source ||
              sources.revision?.(remoteId) !== sourceRevision
            )
              throw new SupervisorError(
                "FENCED",
                "The reviewed sync binding changed",
                {
                  details: { reason: "source_ref_unapproved" },
                },
              );
          };

          verifyBinding();

          return syncOwnedWorkspace(
            {
              state,
              runtimeRoot,
              source,
              runId: workspace.runId,
              assignmentId: fence.assignmentId,
              assignmentEpoch: fence.epoch,
              assertOwner,
              verifyBinding,
            },
            request,
          );
        },
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/v1/workspaces/:id/preserve",
    async (req, reply) => {
      const parsed = archiveSchema.safeParse(req.body);

      if (!parsed.success || parsed.data.owner.workspaceHandle !== req.params.id)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Archive owner and workspace must match",
            ),
          );
      const request = parsed.data;
      const { workspaceHandle: handle, workspaceGeneration: gen } =
        request.owner;

      return admit(reply, {
        request,
        sourceDigest: null,
        binding: {
          operationId: WORKSPACE_PRESERVE_OPERATION,
          target: { kind: "workspace", handle, generation: gen },
        },
        run: (assertOwner) =>
          preserveOwnedWorkspace(
            { state, runtimeRoot, assertOwner, objects, events, logger },
            request,
          ),
      });
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/v1/workspaces/:id",
    async (req, reply) => {
      const parsed = releaseSchema.safeParse(req.body);

      if (
        !parsed.success ||
        parsed.data.owner.workspaceHandle !== req.params.id ||
        parsed.data.owner.workspaceGeneration !== parsed.data.payload.generation
      )
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Release owner and workspace must match",
            ),
          );
      const request = parsed.data;
      const { workspaceHandle: handle, workspaceGeneration: gen } =
        request.owner;

      return admit(reply, {
        request,
        sourceDigest: null,
        binding: {
          operationId: WORKSPACE_RELEASE_OPERATION,
          target: { kind: "workspace", handle, generation: gen },
        },
        run: (assertOwner) =>
          releaseArchivedWorkspace(
            { state, runtimeRoot, assertOwner, objects, events, logger },
            request,
          ),
      });
    },
  );
}
