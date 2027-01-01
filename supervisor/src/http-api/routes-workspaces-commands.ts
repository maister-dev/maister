import type { FastifyReply, FastifyRequest } from "fastify";
import type { CommandReceiptV2 } from "../../../runtime/command-evidence";
import type {
  AdoptWorkspaceResponse,
  WorkspaceKind,
  WorkspaceRecordResponse,
} from "../types";
import type { HttpApiContext } from "./context";
import type { CommandIdParams, SessionIdParams } from "./types";

import { z } from "zod";

import { GIT_OBJECT_ID } from "../../../runtime/wait-head";
import {
  isOutboundPublication,
  normalizePublicationOrigin,
  PUBLICATION_REPO_IDENTITY,
} from "../../../runtime/workspace-publication";
import {
  isPrivateWorkspace,
  workspaceSafeLogFields,
} from "../private-log-fields";
import { readCommandIsolationRetirement } from "../command-isolation-retirement";
import { receiptToResponse } from "../command-receipts";
import { reconcileRunSessionProcesses } from "../session-process-ownership";
import {
  AdoptWorkspacePayloadSchema,
  CommandRetirementProofSchema,
  isSupervisorError,
  SupervisorError,
} from "../types";
import { executeWorkspacePublication } from "../workspace-publication";
import { ownedWorkspaceSourceGit } from "../workspace-publish";
import {
  admitWaitWorkspaceCommand,
  observeWaitWorkspaceHead,
  requireActiveWorkspace,
  requireWaitWorkspaceFence,
} from "../workspace-wait-head";

import { parseCommandBody, runCommand } from "./command-runner";
import { EmptyPayloadSchema } from "./types";

async function handleAdoptWorkspace(
  ctx: HttpApiContext,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const parsed = parseCommandBody(
    req.body,
    "workspace.adopt",
    AdoptWorkspacePayloadSchema,
    { route: "POST /workspaces/adopt" },
  );

  await runCommand(ctx, {
    reply,
    parsed,
    kind: "workspace.adopt",
    expectedRunId: parsed.payload.runId,
    execute: async () => {
      const { handle, replayed } = await ctx.workspaces.adopt(parsed.payload);
      const body: AdoptWorkspaceResponse = {
        executionWorkspaceId: handle.id,
        kind: handle.kind as WorkspaceKind,
        replayed,
      };

      ctx.logger.info(
        workspaceSafeLogFields(isPrivateWorkspace({ kind: handle.kind }), {
          executionWorkspaceId: handle.id,
          runId: handle.runId,
          kind: handle.kind,
          replayed,
          status: 200,
        }),
        "http POST /workspaces/adopt",
      );

      return { status: 200, body };
    },
  });
}

async function handlePublishWorkspace(
  ctx: HttpApiContext,
  req: FastifyRequest<SessionIdParams>,
  reply: FastifyReply,
): Promise<void> {
  const target = {
    remote: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/),
    headRef: z
      .string()
      .regex(/^refs\/heads\/[A-Za-z0-9_][A-Za-z0-9._/-]{0,250}$/),
  };
  const parsed = parseCommandBody(
    req.body,
    "workspace.publication",
    z.discriminatedUnion("action", [
      z.strictObject({ ...target, action: z.literal("inspect") }),
      z.strictObject({ ...target, action: z.literal("evidence") }),
      z.strictObject({
        ...target,
        action: z.literal("push"),
        expectedHead: z.string().regex(GIT_OBJECT_ID),
        expectedRemoteHead: z.string().regex(GIT_OBJECT_ID).nullable(),
        repoIdentity: z.string().min(1).max(512),
      }),
      z.strictObject({
        ...target,
        action: z.literal("open_pr"),
        expectedHead: z.string().regex(GIT_OBJECT_ID),
        repoIdentity: z.string().min(1).max(512),
        baseRef: target.headRef,
        title: z.string().min(1).max(512),
        body: z.string().max(65_536),
        draft: z.boolean(),
        credential: z.string().min(1).max(4096).optional(),
      }),
    ]),
    { route: "POST /workspaces/:id/publication" },
  );
  const handle = ctx.workspaces.get(req.params.id);

  if (!handle)
    throw new SupervisorError("PRECONDITION", "unknown execution workspace", {
      details: { reason: "unknown_workspace" },
    });
  const assertCurrentFence = (): void => {
    const current = ctx.workspaces.get(handle.id);

    if (!current)
      throw new SupervisorError("PRECONDITION", "unknown execution workspace", {
        details: { reason: "unknown_workspace" },
      });
    requireWaitWorkspaceFence(ctx.hostState, current, parsed.envelope.fence);
  };

  if (parsed.payload.action === "evidence") assertCurrentFence();
  else requireActiveWorkspace(ctx.hostState, handle, parsed.envelope.fence);
  if (ctx.opts.workspaceSources && !isOutboundPublication(parsed.payload))
    throw new SupervisorError(
      "PRECONDITION",
      "Enrolled publication requires a credential-free approved destination",
    );
  await runCommand(ctx, {
    reply,
    parsed,
    kind: "workspace.publication",
    expectedRunId: handle.runId,
    execute: async () => {
      const source = ctx.opts.workspaceSources?.get(handle.projectSlug);
      const revision = ctx.opts.workspaceSources?.revision?.(
        handle.projectSlug,
      );
      const generation = ctx.hostState.getWorkspaceExecutionState(
        handle.id,
      )?.generation;
      const verify = async (): Promise<void> => {
        if (
          !source ||
          !generation ||
          !revision ||
          !PUBLICATION_REPO_IDENTITY.test(
            normalizePublicationOrigin(source) ?? "",
          )
        )
          throw new SupervisorError(
            "PRECONDITION",
            "Publication has no approved project binding",
            { details: { reason: "source_ref_unapproved" } },
          );
        await ownedWorkspaceSourceGit({
          state: ctx.hostState,
          runtimeRoot: ctx.runtimeRoot,
          source,
          handle: handle.id,
          generation,
          remoteId: handle.projectSlug,
          targetRef: parsed.payload.headRef,
        });
        assertCurrentFence();
        if (
          ctx.opts.workspaceSources?.get(handle.projectSlug) !== source ||
          ctx.opts.workspaceSources?.revision?.(handle.projectSlug) !== revision
        )
          throw new SupervisorError(
            "FENCED",
            "Publication project binding changed",
            { details: { reason: "source_ref_unapproved" } },
          );
      };

      if (
        ctx.hostState.operationalIntegrity.getWorktreeBranch(handle.id) !==
          null ||
        ctx.hostState.operationalIntegrity.listSnapshotsForWorkspace(handle.id)
          .length > 0
      ) {
        ctx.logger.error(
          workspaceSafeLogFields(isPrivateWorkspace({ kind: handle.kind }), {
            workspaceHandle: handle.id,
            reason: "operational_delivery_forbidden",
          }),
          "refused legacy workspace publication on operational workspace",
        );
        throw new SupervisorError(
          "PRECONDITION",
          "Operational workspaces cannot be published, synced, or promoted",
          { details: { reason: "operational_delivery_forbidden" } },
        );
      }
      if (ctx.opts.workspaceSources) await verify();
      const body = await executeWorkspacePublication(
        source ? { ...handle, approved: { source, verify } } : handle,
        parsed.payload,
        assertCurrentFence,
        ctx.logger,
      );

      if (ctx.opts.workspaceSources) await verify();
      assertCurrentFence();

      return { status: 200, body };
    },
  });
}

async function handleObserveWorkspaceHead(
  ctx: HttpApiContext,
  req: FastifyRequest<SessionIdParams>,
  reply: FastifyReply,
): Promise<void> {
  const parsed = parseCommandBody(
    req.body,
    "workspace.observe_head",
    z.strictObject({
      waitId: z.string().regex(/^[0-9a-f]{64}$/),
      workspaceGeneration: z.number().int().positive(),
      register: z.literal(true).optional(),
    }),
    { route: "POST /workspaces/:id/head" },
  );
  const handle = ctx.workspaces.get(req.params.id);

  if (!handle)
    throw new SupervisorError("PRECONDITION", "unknown execution workspace", {
      details: { reason: "unknown_workspace" },
    });
  admitWaitWorkspaceCommand(
    ctx.hostState,
    handle,
    parsed.envelope.fence,
    parsed.payload,
  );

  await runCommand(ctx, {
    reply,
    parsed,
    kind: "workspace.observe_head",
    expectedRunId: handle.runId,
    execute: async () => ({
      status: 200,
      body: await observeWaitWorkspaceHead(
        ctx.hostState,
        handle,
        parsed.envelope.fence,
        parsed.payload,
      ),
    }),
  });
}

async function handleGetWorkspace(
  ctx: HttpApiContext,
  req: FastifyRequest<SessionIdParams>,
  reply: FastifyReply,
): Promise<void> {
  const handle = ctx.workspaces.get(req.params.id);

  if (!handle) {
    reply.status(404).send({
      code: "PRECONDITION",
      message: "unknown execution workspace",
      details: { reason: "unknown_workspace" },
    });

    return;
  }

  const body: WorkspaceRecordResponse = {
    ...(handle.companyId
      ? { owner: { kind: "company" as const, companyId: handle.companyId } }
      : {}),
    executionWorkspaceId: handle.id,
    runId: handle.runId,
    projectSlug: handle.projectSlug,
    kind: handle.kind as WorkspaceKind,
    adoptedAt: handle.adoptedAt,
    releasedAt: handle.releasedAt,
  };

  reply.status(200).send(body);
}

async function handleReleaseWorkspace(
  ctx: HttpApiContext,
  req: FastifyRequest<SessionIdParams>,
  reply: FastifyReply,
): Promise<void> {
  const handle = ctx.workspaces.get(req.params.id);

  if (!handle) {
    reply.status(404).send({
      code: "PRECONDITION",
      message: "unknown execution workspace",
      details: { reason: "unknown_workspace" },
    });

    return;
  }

  const parsed = parseCommandBody(
    req.body,
    "workspace.release",
    EmptyPayloadSchema,
    { route: "DELETE /workspaces/:id" },
  );

  await runCommand(ctx, {
    reply,
    parsed,
    kind: "workspace.release",
    expectedRunId: handle.runId,
    execute: async () => {
      const released = await ctx.workspaces.release(handle.id);

      if (released) {
        await ctx.turnWorkspaceViews.releaseWorkspaceViews(
          handle.runId,
          handle.id,
        );
      }

      ctx.logger.info(
        workspaceSafeLogFields(isPrivateWorkspace({ kind: handle.kind }), {
          executionWorkspaceId: handle.id,
          released,
          status: 200,
        }),
        "http DELETE /workspaces/:id",
      );

      return { status: 200, body: { released } };
    },
  });
}

async function handleRetireCommand(
  ctx: HttpApiContext,
  req: FastifyRequest<CommandIdParams>,
  reply: FastifyReply,
): Promise<void> {
  const proof = CommandRetirementProofSchema.safeParse(req.body);

  if (!proof.success) {
    reply.status(400).send({
      code: "PRECONDITION",
      message: "invalid retirement proof",
      details: { reason: "invalid_retirement_proof" },
    });

    return;
  }

  const outcome = ctx.receipts.retire(req.params.commandId, proof.data);

  if (outcome.outcome === "missing") {
    reply.status(404).send({
      code: "PRECONDITION",
      message: "no retained receipt for this command",
      details: { reason: "retirement_evidence_missing" },
    });

    return;
  }
  if (outcome.outcome !== "retired" && outcome.outcome !== "already_retired") {
    reply.status(409).send({
      code: "CONFLICT",
      message: "command is not eligible for retirement",
      details: { reason: outcome.outcome },
    });

    return;
  }

  reply.status(200).send({
    commandId: outcome.commandId,
    requestSha256: outcome.requestSha256,
    phase: outcome.phase,
    retiredAt: outcome.retiredAt,
    compacted: outcome.outcome === "retired",
  });
}

/** Publish only a currently cancellable reservation on this store and boot. */
function pendingCreateAddress(
  ctx: HttpApiContext,
  receipt: CommandReceiptV2,
): CommandReceiptV2["pendingCreate"] {
  if (receipt.kind !== "session.create" || receipt.phase !== "accepted")
    return undefined;
  const { hostState, pendingProtectedCreates } = ctx;
  const scope = hostState.isolation.getCommand(receipt.commandId);
  const current = hostState.getFence(receipt.runId);

  if (
    scope?.owner_kind !== "acp_session" ||
    (scope.phase !== "pending" && scope.phase !== "registered") ||
    scope.request_digest !== receipt.requestSha256 ||
    scope.store_id !== hostState.storeId ||
    scope.supervisor_boot_id !== hostState.bootId ||
    current?.assignmentId !== receipt.assignmentId ||
    current.epoch !== receipt.assignmentEpoch
  )
    return undefined;
  for (const {
    commandId,
    fence,
    hostSessionId,
  } of pendingProtectedCreates.values()) {
    if (
      commandId === receipt.commandId &&
      fence.runId === receipt.runId &&
      fence.hostKey === receipt.hostKey &&
      fence.assignmentId === receipt.assignmentId &&
      fence.assignmentEpoch === receipt.assignmentEpoch
    )
      return {
        hostSessionId,
        storeId: hostState.storeId,
        bootId: hostState.bootId,
      };
  }

  return undefined;
}

async function handleGetCommand(
  ctx: HttpApiContext,
  req: FastifyRequest<CommandIdParams>,
  reply: FastifyReply,
): Promise<void> {
  const existing = ctx.receipts.lookup(req.params.commandId);

  if (existing?.phase === "accepted") {
    try {
      await reconcileRunSessionProcesses(
        ctx.hostState,
        ctx.registry,
        existing.runId,
      );
    } catch (error) {
      if (
        !isSupervisorError(error) ||
        error.details?.reason !== "session_process_owner_unconfirmed"
      )
        throw error;
    }
  }
  const receipt = ctx.receipts.lookup(req.params.commandId);

  if (!receipt) {
    reply
      .status(404)
      .send({ code: "PRECONDITION", message: "unknown command" });

    return;
  }

  const response = receiptToResponse(
    receipt,
    ctx.receipts.hasInflight(req.params.commandId),
    readCommandIsolationRetirement(ctx.hostState, receipt),
  );
  const pendingCreate =
    "receiptVersion" in response
      ? pendingCreateAddress(ctx, response)
      : undefined;

  reply
    .status(200)
    .send(pendingCreate ? { ...response, pendingCreate } : response);
}

export function registerWorkspaceAndCommandRoutes(ctx: HttpApiContext): void {
  const { app } = ctx;

  // ADR-166 D7: the ONLY path-bearing route. Registers a host-local path for a
  // run as an opaque handle; every later route derives its paths from it.
  app.post("/workspaces/adopt", (req, reply) =>
    handleAdoptWorkspace(ctx, req, reply),
  );
  app.post<SessionIdParams>("/workspaces/:id/publication", (req, reply) =>
    handlePublishWorkspace(ctx, req, reply),
  );
  app.post<SessionIdParams>("/workspaces/:id/head", (req, reply) =>
    handleObserveWorkspaceHead(ctx, req, reply),
  );
  app.get<SessionIdParams>("/workspaces/:id", (req, reply) =>
    handleGetWorkspace(ctx, req, reply),
  );
  app.delete<SessionIdParams>("/workspaces/:id", (req, reply) =>
    handleReleaseWorkspace(ctx, req, reply),
  );
  app.post<CommandIdParams>("/commands/:commandId/retirement", (req, reply) =>
    handleRetireCommand(ctx, req, reply),
  );
  app.get<CommandIdParams>("/commands/:commandId", (req, reply) =>
    handleGetCommand(ctx, req, reply),
  );
}
