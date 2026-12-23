import type {
  WorkspaceIntegrityRequest,
  WorkspaceIntegrityResult,
} from "../../runtime/operational-workspace";
import type { WorkspaceIntegrityBinding } from "../../runtime/workspace-prepare";
import type { WorkspaceReceiptCoordinator } from "./workspace-prepare-receipts";
import type { WorkspacePrepareOptions } from "./workspace-prepare-schemas";

import {
  WorkspaceIntegrityAdvanceRequestSchema,
  WorkspaceIntegrityCaptureRequestSchema,
  WorkspaceIntegrityVerifyRequestSchema,
} from "../../runtime/operational-workspace";
import {
  WORKSPACE_INTEGRITY_ADVANCE_OPERATION,
  WORKSPACE_INTEGRITY_CAPTURE_OPERATION,
  WORKSPACE_INTEGRITY_VERIFY_OPERATION,
  WORKSPACE_PRESERVE_OPERATION,
  WORKSPACE_PUBLISH_OPERATION,
  WORKSPACE_RELEASE_OPERATION,
  WORKSPACE_SYNC_OPERATION,
  workspaceCommandRequestDigest,
  workspaceEvidenceDigest,
} from "../../runtime/workspace-prepare";

import {
  advanceOperationalWorkspaceIntegrity,
  assertIntegrityLimitsNotExpired,
  captureOperationalWorkspaceIntegrity,
  verifyOperationalWorkspaceIntegrity,
} from "./operational-integrity";
import { isSupervisorError, SupervisorError } from "./types";
import {
  preserveOwnedWorkspace,
  releaseArchivedWorkspace,
} from "./workspace-archive";
import { WorkspaceGitEffectUnconfirmed } from "./workspace-git-checkpoint";
import {
  archiveSchema,
  publishSchema,
  refusal,
  releaseSchema,
  syncSchema,
  workspaceHandle,
} from "./workspace-prepare-schemas";
import {
  openRetainedWorkspacePullRequest,
  publishOwnedWorkspace,
} from "./workspace-publish";
import { syncOwnedWorkspace } from "./workspace-sync";

export function registerRetainedWorkspaceRoutes(
  args: WorkspacePrepareOptions,
  coordinator: WorkspaceReceiptCoordinator,
): void {
  const {
    app,
    state,
    sessions,
    objects,
    events,
    runtimeRoot,
    sources,
    logger,
  } = args;
  const { admit } = coordinator;

  app.post<{ Params: { id: string } }>(
    "/v1/workspaces/:id/publication",
    async (req, reply) => {
      const parsed = publishSchema.safeParse(req.body);

      if (
        !parsed.success ||
        parsed.data.owner.workspaceHandle !== req.params.id
      )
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
      const { workspaceHandle: handle, workspaceGeneration: generation } =
        request.owner;
      const source = sources.get(request.payload.expected.remoteId);

      return admit(reply, {
        request,
        binding: {
          operationId: WORKSPACE_PUBLISH_OPERATION,
          target: { kind: "workspace", handle, generation },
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
                sources.revision?.(remoteId) !==
                  request.payload.grantRevision ||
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
              : await publishOwnedWorkspace(input, request);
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

      if (
        !parsed.success ||
        parsed.data.owner.workspaceHandle !== req.params.id
      )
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
      const { workspaceHandle: handle, workspaceGeneration: generation } =
        request.owner;
      const source = sources.get(request.payload.expected.remoteId);
      const sourceRevision = sources.revision?.(
        request.payload.expected.remoteId,
      );

      return admit(reply, {
        request,
        binding: {
          operationId: WORKSPACE_SYNC_OPERATION,
          target: { kind: "workspace", handle, generation },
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

      if (
        !parsed.success ||
        parsed.data.owner.workspaceHandle !== req.params.id
      )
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
      const { workspaceHandle: handle, workspaceGeneration: generation } =
        request.owner;

      return admit(reply, {
        request,
        sourceDigest: null,
        binding: {
          operationId: WORKSPACE_PRESERVE_OPERATION,
          target: { kind: "workspace", handle, generation },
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
      const { workspaceHandle: handle, workspaceGeneration: generation } =
        request.owner;

      return admit(reply, {
        request,
        sourceDigest: null,
        binding: {
          operationId: WORKSPACE_RELEASE_OPERATION,
          target: { kind: "workspace", handle, generation },
        },
        run: (assertOwner) =>
          releaseArchivedWorkspace(
            { state, runtimeRoot, assertOwner, objects, events, logger },
            request,
          ),
      });
    },
  );

  function registerIntegrityRoute<TRequest extends WorkspaceIntegrityRequest>(
    path: string,
    operationId: WorkspaceIntegrityBinding["operationId"],
    invalidMessage: string,
    parseRequest: (body: unknown, handle: string) => TRequest | null,
    executeIntegrity: (input: {
      state: typeof state;
      sessions: typeof sessions;
      runtimeRoot: string;
      handle: string;
      request: TRequest;
      requestSha256: string;
      assertOwner: () => void;
      logger: typeof logger;
    }) => Promise<WorkspaceIntegrityResult>,
  ): void {
    app.post<{ Params: { id: string } }>(path, async (req, reply) => {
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
      const handle = workspaceHandle.safeParse(req.params.id);
      const request = handle.success
        ? parseRequest(req.body, handle.data)
        : null;

      if (!handle.success || !request)
        return reply
          .status(400)
          .send(refusal("PRECONDITION", "invalid_request", invalidMessage));
      if (!state.getReceipt(request.command.id)) {
        try {
          assertIntegrityLimitsNotExpired(request.payload.limits, Date.now());
        } catch (error) {
          if (isSupervisorError(error)) {
            return reply
              .status(409)
              .send(
                refusal(
                  error.code,
                  String(
                    error.details?.reason ??
                      "operational_integrity_limits_expired",
                  ),
                  error.message,
                ),
              );
          }
          throw error;
        }
      }
      const binding = {
        operationId,
        target: {
          kind: "workspace" as const,
          handle: handle.data,
          generation: request.payload.workspaceGeneration,
        },
      } as WorkspaceIntegrityBinding;
      const requestSha256 = workspaceCommandRequestDigest(request, binding);

      return admit(reply, {
        request,
        binding,
        sourceDigest: null,
        run: (assertOwner) =>
          executeIntegrity({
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
    });
  }

  registerIntegrityRoute(
    "/v1/workspaces/:id/integrity/capture",
    WORKSPACE_INTEGRITY_CAPTURE_OPERATION,
    "Invalid workspace integrity capture request",
    (body) => {
      const parsed = WorkspaceIntegrityCaptureRequestSchema.safeParse(body);

      return parsed.success ? parsed.data : null;
    },
    captureOperationalWorkspaceIntegrity,
  );

  registerIntegrityRoute(
    "/v1/workspaces/:id/integrity/advance",
    WORKSPACE_INTEGRITY_ADVANCE_OPERATION,
    "Invalid workspace integrity advance request",
    (body) => {
      const parsed = WorkspaceIntegrityAdvanceRequestSchema.safeParse(body);

      return parsed.success ? parsed.data : null;
    },
    advanceOperationalWorkspaceIntegrity,
  );

  registerIntegrityRoute(
    "/v1/workspaces/:id/integrity/verify",
    WORKSPACE_INTEGRITY_VERIFY_OPERATION,
    "Invalid workspace integrity verify request",
    (body, handle) => {
      const parsed = WorkspaceIntegrityVerifyRequestSchema.safeParse(body);

      if (
        !parsed.success ||
        (parsed.data.owner.kind === "retained" &&
          parsed.data.owner.workspaceHandle !== handle)
      )
        return null;

      return parsed.data;
    },
    verifyOperationalWorkspaceIntegrity,
  );
}
