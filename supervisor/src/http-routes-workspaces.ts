import type { FastifyInstance } from "fastify";
import type { Logger } from "pino";
import type { CommandReceipts } from "./command-receipts";
import type { HostState } from "./host-state";
import type {
  CommandIdParams,
  CommandRunner,
  RegisterRoutesOptions,
  SessionIdParams,
} from "./http-route-helpers";
import type { TurnWorkspaceViewStore } from "./prompt-confinement";
import type { SessionRegistry } from "./registry";
import type { WorkspaceRegistry } from "./workspace-registry";
import type { WorkspaceSources } from "./workspace-source";

import { z } from "zod";

import { GIT_OBJECT_ID } from "../../runtime/wait-head";
import {
  isOutboundPublication,
  normalizePublicationOrigin,
  PUBLICATION_REPO_IDENTITY,
} from "../../runtime/workspace-publication";

import { readCommandIsolationRetirement } from "./command-isolation-retirement";
import { receiptToResponse } from "./command-receipts";
import { EmptyPayloadSchema, parseCommandBody } from "./http-route-helpers";
import { verifyWorkspaceSourcePin } from "./prepare-owned-workspace";
import { reconcileRunSessionProcesses } from "./session-process-ownership";
import {
  AdoptWorkspacePayloadSchema,
  type AdoptWorkspaceResponse,
  CommandRetirementProofSchema,
  isSupervisorError,
  SupervisorError,
  type WorkspaceKind,
  type WorkspaceRecordResponse,
} from "./types";
import { executeWorkspacePublication } from "./workspace-publication";
import { ownedWorkspaceSourceGit } from "./workspace-publish";
import {
  listWorkspaceSourceRefs,
  observeWorkspaceSource,
  WorkspaceRefListingQuery,
  WorkspaceRepositoryId,
  WorkspaceSourceQuery,
} from "./workspace-source";
import {
  admitWaitWorkspaceCommand,
  observeWaitWorkspaceHead,
  requireActiveWorkspace,
  requireWaitWorkspaceFence,
} from "./workspace-wait-head";

export function registerLegacyWorkspaceRoutes(deps: {
  app: FastifyInstance;
  opts: RegisterRoutesOptions;
  hostState: HostState;
  registry: SessionRegistry;
  workspaces: WorkspaceRegistry;
  receipts: CommandReceipts;
  workspaceSources: WorkspaceSources;
  turnWorkspaceViews: TurnWorkspaceViewStore;
  runtimeRoot: string;
  runner: CommandRunner;
  logger: Logger;
}): void {
  const {
    app,
    opts,
    hostState,
    registry,
    workspaces,
    receipts,
    workspaceSources,
    turnWorkspaceViews,
    runtimeRoot,
    runner,
    logger,
  } = deps;

  app.get<{ Params: { repositoryId: string } }>(
    "/v1/repositories/:repositoryId/refs",
    async (req, reply) => {
      const repository = WorkspaceRepositoryId.safeParse(
        req.params.repositoryId,
      );
      const query = WorkspaceRefListingQuery.safeParse(req.query);

      if (!repository.success || !query.success)
        return reply.status(400).send({
          code: "PRECONDITION",
          message: "Invalid repository ref listing request",
          details: { reason: "invalid_request" },
        });
      const source = workspaceSources.get(repository.data);

      if (!source)
        return reply.status(404).send({
          code: "NOT_FOUND",
          message: "approved repository not found",
          details: { reason: "resource_not_found" },
        });

      return reply.status(200).send(
        await listWorkspaceSourceRefs(source, {
          repositoryId: repository.data,
          hostKey: hostState.hostKey,
          bindingRevision: workspaceSources.revision?.(repository.data),
          cursor: query.data.cursor,
        }),
      );
    },
  );

  app.post("/v1/repositories/resolve-revision", async (req, reply) => {
    const query = WorkspaceSourceQuery.safeParse(req.body);

    if (!query.success) {
      return reply.status(400).send({
        code: "PRECONDITION",
        message: "a repository ID and exact full branch ref are required",
        details: { reason: "invalid_request" },
      });
    }
    const source = workspaceSources.get(query.data.repositoryId);

    if (!source)
      return reply.status(404).send({
        code: "NOT_FOUND",
        message: "approved repository not found",
        details: { reason: "resource_not_found" },
      });
    const commit = await observeWorkspaceSource(source, query.data.ref);

    const { repositoryId, ref, pinnedCommit: pin } = query.data;
    const pinnedCommit = pin
      ? await verifyWorkspaceSourcePin({ runtimeRoot, source, commit, pin })
      : null;

    return reply.status(200).send({
      repositoryId,
      ref,
      commit,
      ...(pinnedCommit ? { pinnedCommit } : {}),
    });
  });

  app.post("/workspaces/adopt", async (req, reply) => {
    const parsed = parseCommandBody(
      req.body,
      "workspace.adopt",
      AdoptWorkspacePayloadSchema,
      { route: "POST /workspaces/adopt" },
    );

    await runner.runCommand({
      reply,
      parsed,
      kind: "workspace.adopt",
      expectedRunId: parsed.payload.runId,
      execute: async () => {
        const { handle, replayed } = await workspaces.adopt(parsed.payload);
        const body: AdoptWorkspaceResponse = {
          executionWorkspaceId: handle.id,
          kind: handle.kind as WorkspaceKind,
          replayed,
        };

        logger.info(
          {
            executionWorkspaceId: handle.id,
            runId: handle.runId,
            kind: handle.kind,
            replayed,
            status: 200,
          },
          "http POST /workspaces/adopt",
        );

        return { status: 200, body };
      },
    });
  });

  app.post<SessionIdParams>(
    "/workspaces/:id/publication",
    async (req, reply) => {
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
      const handle = workspaces.get(req.params.id);

      if (!handle)
        throw new SupervisorError(
          "PRECONDITION",
          "unknown execution workspace",
          { details: { reason: "unknown_workspace" } },
        );
      const assertCurrentFence = (): void => {
        const current = workspaces.get(handle.id);

        if (!current)
          throw new SupervisorError(
            "PRECONDITION",
            "unknown execution workspace",
            { details: { reason: "unknown_workspace" } },
          );
        requireWaitWorkspaceFence(hostState, current, parsed.envelope.fence);
      };

      if (parsed.payload.action === "evidence") assertCurrentFence();
      else requireActiveWorkspace(hostState, handle, parsed.envelope.fence);
      if (opts.workspaceSources && !isOutboundPublication(parsed.payload))
        throw new SupervisorError(
          "PRECONDITION",
          "Enrolled publication requires a credential-free approved destination",
        );
      await runner.runCommand({
        reply,
        parsed,
        kind: "workspace.publication",
        expectedRunId: handle.runId,
        execute: async () => {
          const source = opts.workspaceSources?.get(handle.projectSlug);
          const revision = opts.workspaceSources?.revision?.(
            handle.projectSlug,
          );
          const generation = hostState.getWorkspaceExecutionState(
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
              state: hostState,
              runtimeRoot,
              source,
              handle: handle.id,
              generation,
              remoteId: handle.projectSlug,
              targetRef: parsed.payload.headRef,
            });
            assertCurrentFence();
            if (
              workspaceSources.get(handle.projectSlug) !== source ||
              workspaceSources.revision?.(handle.projectSlug) !== revision
            )
              throw new SupervisorError(
                "FENCED",
                "Publication project binding changed",
                { details: { reason: "source_ref_unapproved" } },
              );
          };

          if (
            hostState.operationalIntegrity.getWorktreeBranch(handle.id) !==
              null ||
            hostState.operationalIntegrity.listSnapshotsForWorkspace(handle.id)
              .length > 0
          ) {
            logger.error(
              {
                workspaceHandle: handle.id,
                reason: "operational_delivery_forbidden",
              },
              "refused legacy workspace publication on operational workspace",
            );
            throw new SupervisorError(
              "PRECONDITION",
              "Operational workspaces cannot be published, synced, or promoted",
              { details: { reason: "operational_delivery_forbidden" } },
            );
          }
          if (opts.workspaceSources) await verify();
          const body = await executeWorkspacePublication(
            source ? { ...handle, approved: { source, verify } } : handle,
            parsed.payload,
            assertCurrentFence,
            logger,
          );

          if (opts.workspaceSources) await verify();
          assertCurrentFence();

          return { status: 200, body };
        },
      });
    },
  );

  app.post<SessionIdParams>("/workspaces/:id/head", async (req, reply) => {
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
    const handle = workspaces.get(req.params.id);

    if (!handle)
      throw new SupervisorError("PRECONDITION", "unknown execution workspace", {
        details: { reason: "unknown_workspace" },
      });
    admitWaitWorkspaceCommand(
      hostState,
      handle,
      parsed.envelope.fence,
      parsed.payload,
    );

    await runner.runCommand({
      reply,
      parsed,
      kind: "workspace.observe_head",
      expectedRunId: handle.runId,
      execute: async () => ({
        status: 200,
        body: await observeWaitWorkspaceHead(
          hostState,
          handle,
          parsed.envelope.fence,
          parsed.payload,
        ),
      }),
    });
  });

  app.get<SessionIdParams>("/workspaces/:id", async (req, reply) => {
    const handle = workspaces.get(req.params.id);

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
  });

  app.delete<SessionIdParams>("/workspaces/:id", async (req, reply) => {
    const handle = workspaces.get(req.params.id);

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

    await runner.runCommand({
      reply,
      parsed,
      kind: "workspace.release",
      expectedRunId: handle.runId,
      execute: async () => {
        const released = await workspaces.release(handle.id);

        if (released) {
          await turnWorkspaceViews.releaseWorkspaceViews(
            handle.runId,
            handle.id,
          );
        }

        logger.info(
          { executionWorkspaceId: handle.id, released, status: 200 },
          "http DELETE /workspaces/:id",
        );

        return { status: 200, body: { released } };
      },
    });
  });

  app.post<CommandIdParams>(
    "/commands/:commandId/retirement",
    async (req, reply) => {
      const proof = CommandRetirementProofSchema.safeParse(req.body);

      if (!proof.success) {
        reply.status(400).send({
          code: "PRECONDITION",
          message: "invalid retirement proof",
          details: { reason: "invalid_retirement_proof" },
        });

        return;
      }

      const outcome = receipts.retire(req.params.commandId, proof.data);

      if (outcome.outcome === "missing") {
        reply.status(404).send({
          code: "PRECONDITION",
          message: "no retained receipt for this command",
          details: { reason: "retirement_evidence_missing" },
        });

        return;
      }
      if (
        outcome.outcome !== "retired" &&
        outcome.outcome !== "already_retired"
      ) {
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
    },
  );

  app.get<CommandIdParams>("/commands/:commandId", async (req, reply) => {
    const existing = receipts.lookup(req.params.commandId);

    if (existing?.phase === "accepted") {
      try {
        await reconcileRunSessionProcesses(hostState, registry, existing.runId);
      } catch (error) {
        if (
          !isSupervisorError(error) ||
          error.details?.reason !== "session_process_owner_unconfirmed"
        )
          throw error;
      }
    }
    const receipt = receipts.lookup(req.params.commandId);

    if (!receipt) {
      reply
        .status(404)
        .send({ code: "PRECONDITION", message: "unknown command" });

      return;
    }

    reply
      .status(200)
      .send(
        receiptToResponse(
          receipt,
          receipts.hasInflight(req.params.commandId),
          readCommandIsolationRetirement(hostState, receipt),
        ),
      );
  });
}
