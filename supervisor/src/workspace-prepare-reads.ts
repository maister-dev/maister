import type { WorkspacePrepareOptions } from "./workspace-prepare-schemas";

import { createHash } from "node:crypto";

import { z } from "zod";

import { objectDigest, objectEtag } from "../../runtime/object-integrity";
import { workspaceCaptureIdentity } from "../../runtime/workspace-change-preview";
import {
  readWorkspaceOutputVerificationRequest,
  workspaceOutputVerificationRequestDigest,
} from "../../runtime/workspace-output-verification";
import {
  isWorkspaceRetainedOperation,
  WORKSPACE_COMMAND_SCHEMA,
  WORKSPACE_INTEGRITY_VERIFY_OPERATION,
  WORKSPACE_RUN_OPERATION,
  workspaceEvidenceDigest,
} from "../../runtime/workspace-prepare";

import { readWorkspaceIsolationRetirement } from "./command-isolation-retirement";
import {
  isUnconfirmedWorkspaceReceipt,
  type CommandReceiptRow,
} from "./host-state";
import { REPLAYED_HEADER } from "./command-receipts";
import {
  CommandRetirementProofSchema,
  isSupervisorError,
  SupervisorError,
} from "./types";
import {
  sealWorkspaceAttachmentCapture,
  workspaceAttachmentCaptureSchema,
} from "./workspace-attachment-capture";
import {
  readOwnedWorkspaceChangePreview,
  readOwnedWorkspaceFileBytes,
  readOwnedWorkspaceRepositoryFiles,
  sealWorkspaceFilePreview,
} from "./workspace-change-preview";
import {
  readWorkspaceChangeSummary,
  readWorkspaceReviewFingerprint,
  sealWorkspaceDiff,
} from "./workspace-diff";
import { sealWorkspaceLog } from "./workspace-log";
import { verifyWorkspaceOutputs } from "./workspace-output-verification";
import {
  acceptance,
  changePreviewQuery,
  diffQuery,
  logQuery,
  publicationTargetQuery,
  pullRequestQuery,
  receiptBinding,
  refusal,
  refuseWorkspaceMedia,
  reviewFingerprintQuery,
  storedPublicationOwner,
  storedRetainedIntegrityOwner,
  summaryQuery,
  workspaceFileMediaQuery,
  workspaceHandle,
  workspaceQuery,
} from "./workspace-prepare-schemas";
import {
  readOwnedPublicationTarget,
  readOwnedWorkspacePullRequest,
} from "./workspace-publish";
import { inspectWorkspace, loadPreparedWorkspace } from "./workspace-status";

type StatusRequest = { Params: { id: string }; Querystring: unknown };

const HIDDEN_WORKSPACE_RECEIPT_FIELDS = new Set([
  "workspacePhase",
  "checkpointCommit",
  "removalProof",
  "gateChatPauseId",
  "workspaceTarget",
  "workspaceProcess",
  "workspaceProcessRetired",
  "sourceDigest",
  "projectBindingDigest",
  "priorWorkspaceReceipt",
  "workspaceOwner",
  "integrityRetainedOwner",
  "archiveDispositionId",
  "archiveQuiescenceId",
]);

export function registerWorkspaceReadRoutes(
  args: WorkspacePrepareOptions,
  hooks: Readonly<{
    inflight: Map<string, Promise<void>>;
    captures: Map<
      string,
      {
        digest: string;
        work: ReturnType<typeof sealWorkspaceAttachmentCapture>;
      }
    >;
    verifications: Map<
      string,
      { digest: string; work: ReturnType<typeof verifyWorkspaceOutputs> }
    >;
  }>,
): void {
  const { app, state, objects, events, runtimeRoot, sources, logger } = args;
  const { inflight, captures, verifications } = hooks;

  async function readWorkspaceStatus(id: string, query: unknown) {
    const handle = workspaceHandle.safeParse(id);
    const parsed = workspaceQuery.safeParse(query);

    if (!handle.success || !parsed.success)
      throw new SupervisorError(
        "PRECONDITION",
        "Workspace handle and generation are required",
        {
          details: { reason: "invalid_request" },
        },
      );

    return inspectWorkspace(state, handle.data, parsed.data.generation);
  }

  const missingWorkspace = refusal(
    "NOT_FOUND",
    "resource_not_found",
    "Workspace is unavailable",
  );

  app.get<StatusRequest>("/v1/workspaces/:id", async (req, reply) => {
    const result = await readWorkspaceStatus(req.params.id, req.query);

    return result?.workspace ?? reply.status(404).send(missingWorkspace);
  });
  app.get<StatusRequest>("/v1/workspaces/:id/status", async (req, reply) => {
    const result = await readWorkspaceStatus(req.params.id, req.query);

    return result ?? reply.status(404).send(missingWorkspace);
  });
  app.get<StatusRequest>("/v1/workspaces/:id/diff", async (req, reply) => {
    const handle = workspaceHandle.safeParse(req.params.id);
    const parsed = diffQuery.safeParse(req.query);

    if (!handle.success || !parsed.success)
      throw new SupervisorError(
        "PRECONDITION",
        "Workspace diff requires a handle, generation and exact commit IDs",
        {
          details: { reason: "invalid_request" },
        },
      );
    const result = await sealWorkspaceDiff(
      { state, objects, events },
      { ...parsed.data, handle: handle.data },
    );

    return result ?? reply.status(404).send(missingWorkspace);
  });
  app.get<StatusRequest>(
    "/v1/workspaces/:id/change-summary",
    async (req, reply) => {
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = summaryQuery.safeParse(req.query);

      if (!handle.success || !parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace summary range",
            ),
          );
      const result = await readWorkspaceChangeSummary(state, {
        ...parsed.data,
        handle: handle.data,
      });

      return result ?? reply.status(404).send(missingWorkspace);
    },
  );
  app.get<StatusRequest>(
    "/v1/workspaces/:id/review-fingerprint",
    async (req, reply) => {
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = reviewFingerprintQuery.safeParse(req.query);

      if (!handle.success || !parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Review fingerprint requires a handle, generation and pinned base",
            ),
          );
      const result = await readWorkspaceReviewFingerprint(state, {
        ...parsed.data,
        handle: handle.data,
      });

      return result ?? reply.status(404).send(missingWorkspace);
    },
  );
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

      try {
        const receipt = await work;

        if (replayed) reply.header(REPLAYED_HEADER, "true");
        logger.info(
          {
            commandId: input.commandId,
            side: input.payload.side,
            generation: receipt.generation,
            replayed,
          },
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
          { commandId: input.commandId, side: input.payload.side, reason },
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

        logger.warn(
          { commandId: input.commandId, runId: input.runId, reason, status },
          "supervisor.output_verification.refused",
        );

        return reply
          .status(status)
          .send(refusal(error.code, reason, error.message));
      }
    },
  );

  app.get<StatusRequest>(
    "/v1/workspaces/:id/repository-files",
    async (req, reply) => {
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = reviewFingerprintQuery.safeParse(req.query);

      if (!handle.success || !parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace repository selector",
            ),
          );

      const result = await readOwnedWorkspaceRepositoryFiles(
        state,
        handle.data,
        parsed.data,
      );

      return result ?? reply.status(404).send(missingWorkspace);
    },
  );
  app.get<StatusRequest>(
    "/v1/workspaces/:id/media-object",
    async (req, reply) => {
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = workspaceFileMediaQuery.safeParse(req.query);

      if (!handle.success || !parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace media selector",
            ),
          );
      try {
        const sealed = await sealWorkspaceFilePreview(
          { state, objects, events },
          handle.data,
          parsed.data,
        );

        return (
          sealed ??
          reply
            .status(410)
            .send(
              refusal(
                "PRECONDITION",
                "workspace_released",
                "Workspace is no longer retained",
              ),
            )
        );
      } catch (error) {
        return refuseWorkspaceMedia(reply, error);
      }
    },
  );
  app.get<StatusRequest>(
    "/v1/workspaces/:id/file-content",
    async (req, reply) => {
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = workspaceFileMediaQuery.safeParse(req.query);

      if (!handle.success || !parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace media selector",
            ),
          );
      try {
        const bytes = await readOwnedWorkspaceFileBytes(
          state,
          handle.data,
          parsed.data,
        );

        if (!bytes)
          return reply
            .status(410)
            .send(
              refusal(
                "PRECONDITION",
                "workspace_released",
                "Workspace is no longer retained",
              ),
            );
        const digest = createHash("sha256").update(bytes).digest("hex");

        return reply
          .type("application/octet-stream")
          .header("Cache-Control", "private, no-store")
          .header("Content-Digest", objectDigest(digest))
          .header("Repr-Digest", objectDigest(digest))
          .header("ETag", objectEtag(1, digest))
          .send(bytes);
      } catch (error) {
        return refuseWorkspaceMedia(reply, error);
      }
    },
  );
  app.get<StatusRequest>(
    "/v1/workspaces/:id/change-preview",
    async (req, reply) => {
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = changePreviewQuery.safeParse(req.query);

      if (!handle.success || !parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace preview selector",
            ),
          );
      try {
        const result = await readOwnedWorkspaceChangePreview(
          state,
          handle.data,
          parsed.data,
        );

        return (
          result ??
          reply
            .status(410)
            .send(
              refusal(
                "PRECONDITION",
                "workspace_released",
                "Workspace is no longer retained",
              ),
            )
        );
      } catch (error) {
        if (!isSupervisorError(error)) throw error;
        const reason = error.details?.reason;
        const statuses: Record<string, number> = {
          invalid_request: 400,
          resource_unavailable: 404,
          workspace_released: 410,
          changed_file_deleted: 410,
          unsupported_representation: 415,
          stale_source: 409,
          stale_workspace_generation: 409,
          change_inventory_too_large: 409,
        };

        if (typeof reason !== "string" || !Object.hasOwn(statuses, reason))
          throw error;

        return reply
          .status(statuses[reason])
          .send(
            refusal(error.code, reason, "Workspace preview is unavailable"),
          );
      }
    },
  );
  app.get<StatusRequest>(
    "/v1/workspaces/:id/publication-target",
    async (req, reply) => {
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = publicationTargetQuery.safeParse(req.query);

      if (!handle.success || !parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Publication target requires a handle, generation, repository and branch",
            ),
          );
      const { generation, remoteId, targetRef } = parsed.data;
      const owned = loadPreparedWorkspace(state, handle.data, generation);

      if (!owned) return reply.status(404).send(missingWorkspace);
      const source = sources.get(remoteId);

      if (
        owned.mode !== "ownWorktree" ||
        owned.workspace.projectSlug !== remoteId ||
        !source
      )
        return reply
          .status(409)
          .send(
            refusal(
              "PRECONDITION",
              "source_ref_unapproved",
              "The workspace has no approved publication source",
            ),
          );

      const revision = sources.revision?.(remoteId);
      const result = await readOwnedPublicationTarget({
        state,
        runtimeRoot,
        source,
        handle: handle.data,
        generation,
        remoteId,
        targetRef,
      });

      if (
        sources.get(remoteId) !== source ||
        sources.revision?.(remoteId) !== revision
      )
        return reply
          .status(409)
          .send(
            refusal(
              "PRECONDITION",
              "source_ref_unapproved",
              "The publication binding changed",
            ),
          );
      logger.debug(
        { generation, remoteId, targetPresent: result.priorTarget !== null },
        "workspace publication target verified",
      );

      return result;
    },
  );
  app.get<StatusRequest>(
    "/v1/workspaces/:id/pull-request",
    async (req, reply) => {
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = pullRequestQuery.safeParse(req.query);

      if (!handle.success || !parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "PR read requires the recorded repository, number and base",
            ),
          );
      const { generation, remoteId } = parsed.data;
      const owned = loadPreparedWorkspace(state, handle.data, generation);

      if (!owned) return reply.status(404).send(missingWorkspace);
      const source = sources.get(remoteId);

      if (
        !source ||
        owned.mode !== "ownWorktree" ||
        owned.workspace.projectSlug !== remoteId
      )
        return reply
          .status(409)
          .send(
            refusal(
              "PRECONDITION",
              "source_ref_unapproved",
              "The workspace has no approved PR repository",
            ),
          );

      const revision = sources.revision?.(remoteId);
      const result = await readOwnedWorkspacePullRequest(
        {
          state,
          runtimeRoot,
          source,
          handle: handle.data,
          generation,
          remoteId,
        },
        parsed.data,
        logger,
      );

      if (
        sources.get(remoteId) !== source ||
        sources.revision?.(remoteId) !== revision
      )
        return reply
          .status(409)
          .send(
            refusal(
              "PRECONDITION",
              "source_ref_unapproved",
              "The PR binding changed",
            ),
          );

      return result;
    },
  );
  app.get<StatusRequest>("/v1/workspaces/:id/log", async (req, reply) => {
    const handle = workspaceHandle.safeParse(req.params.id);
    const parsed = logQuery.safeParse(req.query);

    if (!handle.success || !parsed.success)
      return reply
        .status(400)
        .send(
          refusal(
            "PRECONDITION",
            "invalid_request",
            "Git log requires a handle, generation and valid page options",
          ),
        );
    const result = await sealWorkspaceLog(
      { state, objects, events },
      { ...parsed.data, handle: handle.data },
    );

    return result ?? reply.status(404).send(missingWorkspace);
  });

  app.get<{
    Params: { commandId: string };
    Querystring: { eventId?: string };
  }>("/v1/commands/:commandId", async (req, reply) => {
    const candidate = state.getReceipt(req.params.commandId);

    if (
      candidate &&
      candidate.kind === "workspace.run" &&
      !inflight.has(req.params.commandId) &&
      (candidate.phase === "accepted" ||
        isUnconfirmedWorkspaceReceipt(candidate))
    ) {
      state.recoverIsolatedWorkspaceCommand(req.params.commandId);
    }
    const latest = state.getReceipt(req.params.commandId);
    const eventId = z.string().uuid().optional().safeParse(req.query.eventId);

    if (!eventId.success)
      return reply
        .status(400)
        .send(
          refusal(
            "PRECONDITION",
            "invalid_request",
            "Invalid workspace receipt event",
          ),
        );
    const prior = (
      latest?.body as { priorWorkspaceReceipt?: CommandReceiptRow } | undefined
    )?.priorWorkspaceReceipt;
    const row =
      !eventId.data || latest?.eventId === eventId.data
        ? latest
        : prior?.eventId === eventId.data
          ? prior
          : null;

    if (
      !row ||
      row.requestSchema !== WORKSPACE_COMMAND_SCHEMA ||
      row.hostKey !== state.hostKey
    )
      return reply
        .status(404)
        .send(
          refusal(
            "NOT_FOUND",
            "resource_not_found",
            "Workspace receipt not found",
          ),
        );

    if ((row.body as { retired?: unknown }).retired === true) {
      const scope =
        row.kind === "workspace.run"
          ? state.isolation.getCommand(row.commandId)
          : null;
      const isolationRetirement =
        scope?.owner_kind === "workspace_command" &&
        scope.compacted_at !== null &&
        scope.workspace_handle &&
        scope.workspace_generation !== null
          ? readWorkspaceIsolationRetirement(state, row)
          : undefined;

      if (
        !scope ||
        !isolationRetirement ||
        !scope.workspace_handle ||
        scope.workspace_generation === null
      )
        return reply
          .status(404)
          .send(
            refusal(
              "NOT_FOUND",
              "resource_not_found",
              "Workspace receipt not found",
            ),
          );

      return reply.status(200).send({
        commandId: row.commandId,
        requestSha256: row.requestDigest,
        operationId: WORKSPACE_RUN_OPERATION,
        target: {
          kind: "workspace",
          handle: scope.workspace_handle,
          generation: scope.workspace_generation,
        },
        owner: {
          kind: "assignment",
          hostKey: row.hostKey,
          runId: row.runId,
          assignmentId: row.assignmentId,
          assignmentEpoch: row.epoch,
        },
        isolationRetirement,
        phase: row.phase,
        streamId: row.terminalStreamId,
        eventId: row.eventId,
        retired: true,
      });
    }
    const binding = receiptBinding(row);
    const retainedIntegrityOwner =
      binding.operationId === WORKSPACE_INTEGRITY_VERIFY_OPERATION
        ? storedRetainedIntegrityOwner(row)
        : null;
    const record = {
      commandId: row.commandId,
      requestSha256: row.requestDigest,
      ...binding,
      owner: isWorkspaceRetainedOperation(binding.operationId)
        ? storedPublicationOwner(row)
        : (retainedIntegrityOwner ?? {
            kind: "assignment",
            hostKey: row.hostKey,
            runId: row.runId,
            assignmentId: row.assignmentId,
            assignmentEpoch: row.epoch,
          }),
    };

    if (row.phase === "accepted")
      return reply.status(200).send({
        ...record,
        phase: "accepted",
        status: 202,
        acceptance: acceptance(row.commandId),
      });

    const body = row.body as Record<string, unknown>;
    const outcome = Object.fromEntries(
      Object.entries(body).filter(
        ([key]) => !HIDDEN_WORKSPACE_RECEIPT_FIELDS.has(key),
      ),
    );
    const isolationRetirement =
      binding.operationId === WORKSPACE_RUN_OPERATION
        ? readWorkspaceIsolationRetirement(state, row)
        : undefined;

    return reply.status(200).send({
      ...record,
      ...(isolationRetirement && { isolationRetirement }),
      phase: body.workspacePhase,
      streamId: row.terminalStreamId,
      eventId: row.eventId,
      ...outcome,
    });
  });

  app.post<{ Params: { commandId: string } }>(
    "/v1/commands/:commandId/retirement",
    async (req, reply) => {
      const proof = CommandRetirementProofSchema.safeParse(req.body);

      if (!proof.success) {
        return reply.status(400).send({
          code: "PRECONDITION",
          message: "invalid retirement proof",
          details: { reason: "invalid_retirement_proof" },
        });
      }

      const existing = state.getReceipt(req.params.commandId);

      if (!existing) {
        return reply.status(404).send({
          code: "PRECONDITION",
          message: "no retained receipt for this command",
          details: { reason: "retirement_evidence_missing" },
        });
      }
      if (existing.requestSchema !== WORKSPACE_COMMAND_SCHEMA) {
        return reply.status(409).send({
          code: "CONFLICT",
          message: "command is not eligible for workspace receipt retirement",
          details: { reason: "identity_mismatch" },
        });
      }

      const outcome = state.retireReceipt(req.params.commandId, proof.data);

      if (outcome.outcome === "missing") {
        return reply.status(404).send({
          code: "PRECONDITION",
          message: "no retained receipt for this command",
          details: { reason: "retirement_evidence_missing" },
        });
      }
      if (
        outcome.outcome !== "retired" &&
        outcome.outcome !== "already_retired"
      ) {
        return reply.status(409).send({
          code: "CONFLICT",
          message: "command is not eligible for retirement",
          details: { reason: outcome.outcome },
        });
      }

      return reply.status(200).send({
        commandId: outcome.commandId,
        requestSha256: outcome.requestSha256,
        phase: outcome.phase,
        retiredAt: outcome.retiredAt,
        compacted: outcome.outcome === "retired",
      });
    },
  );
}
