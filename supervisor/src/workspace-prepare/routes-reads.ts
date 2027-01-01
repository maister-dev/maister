import type { CommandReceiptRow } from "../host-state";
import type {
  StatusRequest,
  WorkspacePrepareContext,
} from "./admission-and-receipts";

import { createHash } from "node:crypto";

import { z } from "zod";

import { GIT_OBJECT_ID } from "../../../runtime/wait-head";
import { objectDigest, objectEtag } from "../../../runtime/object-integrity";
import {
  isWorkspaceRetainedOperation,
  isWorkspaceSourceRef,
  WORKSPACE_COMMAND_SCHEMA,
  WORKSPACE_INTEGRITY_VERIFY_OPERATION,
  WORKSPACE_LOG_MAX_PAGE_SIZE,
  WORKSPACE_RUN_OPERATION,
} from "../../../runtime/workspace-prepare";
import { isLiteralRepositoryPath } from "../../../runtime/workspace-change-preview";
import {
  readOwnedWorkspaceChangePreview,
  readOwnedWorkspaceFileBytes,
  readOwnedWorkspaceRepositoryFiles,
  sealWorkspaceFilePreview,
} from "../workspace-change-preview";
import { CommandRetirementProofSchema, isSupervisorError, SupervisorError } from "../types";
import { readWorkspaceIsolationRetirement } from "../command-isolation-retirement";
import { isUnconfirmedWorkspaceReceipt } from "../host-state";
import { inspectWorkspace, loadPreparedWorkspace } from "../workspace-status";
import {
  readWorkspaceChangeSummary,
  readWorkspaceReviewFingerprint,
  sealWorkspaceDiff,
} from "../workspace-diff";
import { sealWorkspaceLog } from "../workspace-log";
import {
  readOwnedPublicationTarget,
  readOwnedWorkspacePullRequest,
} from "../workspace-publish";

import {
  acceptance,
  missingWorkspace,
  opaqueId,
  receiptBinding,
  refusal,
  refuseWorkspaceMedia,
  sha256,
  storedPublicationOwner,
  storedRetainedIntegrityOwner,
  workspaceHandle,
  workspaceQuery,
} from "./admission-and-receipts";

const diffQuery = workspaceQuery
  .extend({
    base: z.string().regex(GIT_OBJECT_ID).optional(),
    head: z.string().regex(GIT_OBJECT_ID).optional(),
    checkpointId: z.string().uuid().optional(),
    format: z.literal("review").optional(),
  })
  .refine(
    ({ checkpointId, base, head, format }) =>
      (!checkpointId || (!base && !head)) &&
      (format !== "review" || (!head && Boolean(base || checkpointId))),
  );

const logQuery = workspaceQuery
  .extend({
    cursor: z.string().min(1).max(512).optional(),
    limit: z
      .string()
      .regex(/^[1-9][0-9]{0,2}$/)
      .transform(Number)
      .pipe(z.number().max(WORKSPACE_LOG_MAX_PAGE_SIZE))
      .optional(),
    base: z.string().regex(GIT_OBJECT_ID).optional(),
    head: z.string().regex(GIT_OBJECT_ID).optional(),
  })
  .refine(
    ({ base, head, cursor, limit }) =>
      (!base && !head) ||
      Boolean(base && head && cursor === undefined && limit === undefined),
  );

const summaryQuery = workspaceQuery
  .extend({
    base: z.string().regex(GIT_OBJECT_ID).optional(),
    checkpointId: z.uuid().optional(),
    fingerprint: z.enum(["review", "restart", "current", "writable"]).optional(),
  })
  .refine(
    ({ base, checkpointId, fingerprint }) =>
      !(base && checkpointId) &&
      (!fingerprint ||
        (fingerprint === "current" || fingerprint === "writable"
          ? !base && !checkpointId
          : fingerprint === "restart"
            ? Boolean(checkpointId)
            : Boolean(base))),
  );

const reviewFingerprintQuery = workspaceQuery.extend({
  base: z.string().regex(GIT_OBJECT_ID),
});

const workspaceFileMediaQuery = reviewFingerprintQuery.extend({
  path: z.string().refine(isLiteralRepositoryPath),
  sourceWitness: sha256,
  side: z.enum(["base", "worktree"]),
});

const changePreviewQuery = workspaceQuery
  .extend({
    base: z.string().regex(GIT_OBJECT_ID),
    mode: z.enum(["changes", "diff", "file", "literal"]),
    includeIndexWitness: z
      .literal("1")
      .transform(() => true)
      .optional(),
    path: z.string().refine(isLiteralRepositoryPath).optional(),
    sourceWitness: sha256.optional(),
    cursor: z.string().min(1).max(2048).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
  })
  .refine(
    ({ mode, path, sourceWitness, cursor, limit, includeIndexWitness }) =>
      (mode === "changes"
        ? !path || (!includeIndexWitness && !cursor && limit === undefined)
        : !includeIndexWitness && !cursor && limit === undefined) &&
      ((mode !== "file" && mode !== "literal") ||
        Boolean(path && sourceWitness)),
  );

const publicationTargetQuery = workspaceQuery.extend({
  remoteId: opaqueId,
  targetRef: z.string().refine(isWorkspaceSourceRef),
});

const pullRequestQuery = workspaceQuery.extend({
  remoteId: opaqueId,
  number: z
    .string()
    .regex(/^[1-9]\d{0,15}$/)
    .transform(Number)
    .pipe(z.int().positive()),
  url: z.url({ protocol: /^https$/ }).max(2048),
  baseRef: z.string().refine(isWorkspaceSourceRef),
});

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
  ctx: WorkspacePrepareContext,
): void {
  const { app, state, objects, events, runtimeRoot, sources, logger, inflight } = ctx;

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
          .send(refusal(error.code, reason, "Workspace preview is unavailable"));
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
      const { generation: gen, remoteId, targetRef } = parsed.data;
      const owned = loadPreparedWorkspace(state, handle.data, gen);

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
        generation: gen,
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
        { generation: gen, remoteId, targetPresent: result.priorTarget !== null },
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
      const { generation: gen, remoteId } = parsed.data;
      const owned = loadPreparedWorkspace(state, handle.data, gen);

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
          generation: gen,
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
