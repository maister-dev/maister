import type { FastifyReply, FastifyRequest } from "fastify";
import type { PendingProtectedCreate } from "../protected-create-admission";
import type { SessionEvent, SupervisorErrorBody } from "../types";
import type { HttpApiContext } from "./context";
import type { SessionCommandEvent, SessionIdParams } from "./types";

import {
  conversationSafeLogFields,
  isPrivateConversation,
} from "../private-log-fields";
import { z } from "zod";

import { checkpointSession } from "../checkpoint-teardown";
import {
  applyFence,
  evictLowerEpochSessions,
  terminateSessionProcess,
  waitForChildExit,
} from "../execution-fence";
import { pendingPermissions } from "../pending-permissions";
import { settleRetiredSessionCreate } from "../session-create-outcome";
import { assertSessionIsolationEffect } from "../session-isolation-authority";
import { reconcileRunSessionProcesses } from "../session-process-ownership";
import {
  type CommandEnvelope,
  SendPromptRequestSchema,
  SteerBodySchema,
  SupervisorError,
  toSessionListEntry,
} from "../types";

import {
  commandStatus,
  emitCommandEvent,
  parseCommandBody,
  requirePriorEpochRetirement,
  sendCommandOutcome,
  runAsyncPromptCommand,
  runCommand,
} from "./command-runner";
import { executePromptTurn, executeSteer } from "./prompt-engine";
import { handleCreateSession } from "./session-create";
import {
  EmptyPayloadSchema,
  InputBodySchema,
  INTENTIONALLY_PARKED,
} from "./types";

async function handlePostSessionPrompts(
  ctx: HttpApiContext,
  req: FastifyRequest<SessionIdParams>,
  reply: FastifyReply,
): Promise<void> {
  const entry = ctx.registry.get(req.params.id);

  if (!entry) {
    reply
      .status(404)
      .send({ code: "PRECONDITION", message: "unknown session" });

    return;
  }
  const parsed = parseCommandBody(
    req.body,
    "session.prompt",
    SendPromptRequestSchema,
    { route: "POST /sessions/:id/prompts" },
  );

  await runAsyncPromptCommand(ctx, {
    reply,
    parsed,
    entry,
    execute: () =>
      executePromptTurn(ctx, { entry, sessionId: req.params.id, parsed }),
  });
}

async function handleCancelSession(
  ctx: HttpApiContext,
  req: FastifyRequest<SessionIdParams>,
  reply: FastifyReply,
): Promise<void> {
  const sessionId = req.params.id;
  const entry = ctx.registry.get(sessionId);

  if (!entry) {
    reply
      .status(404)
      .send({ code: "PRECONDITION", message: "unknown session" });

    return;
  }

  const parsed = parseCommandBody(
    req.body,
    "session.cancel",
    EmptyPayloadSchema,
    { route: "POST /sessions/:id/cancel" },
  );

  await runCommand(ctx, {
    reply,
    parsed,
    kind: "session.cancel",
    expectedRunId: entry.record.runId,
    entry,
    execute: async () => {
      if (
        entry.record.status !== "live" ||
        !entry.connection ||
        !entry.acpSessionId
      ) {
        ctx.logger.info(
          conversationSafeLogFields(entry.record.purpose, { sessionId, status: entry.record.status }),
          "cancel endpoint idempotent ack (no live turn)",
        );

        return { status: 200, body: { cancelled: false, sessionId } };
      }

      entry.record.cancelRequested = true;

      // A turn blocked on a permission HITL must unblock too: resolve every
      // open deferred with the cancelled outcome (ACP requires the client to
      // answer a pending requestPermission with Cancelled when it cancels the
      // turn).
      for (const requestId of pendingPermissions.requestIds(sessionId)) {
        pendingPermissions.cancel(sessionId, requestId, "user-cancel");
      }

      await entry.connection.cancel({ sessionId: entry.acpSessionId });

      ctx.logger.info(conversationSafeLogFields(entry.record.purpose, { sessionId }), "http POST /sessions/:id/cancel");

      return { status: 200, body: { cancelled: true, sessionId } };
    },
  });
}

async function stopPendingProtectedCreate(
  ctx: HttpApiContext,
  target: PendingProtectedCreate,
  envelope: CommandEnvelope,
  reply: FastifyReply,
): Promise<void> {
  const {
    registry,
    pendingProtectedCreates,
    receipts,
    hostState,
    fenceLog,
    killGraceMs,
  } = ctx;
  const { fence } = envelope;

  if (
    fence.hostKey !== target.fence.hostKey ||
    fence.runId !== target.fence.runId ||
    fence.assignmentEpoch < target.fence.assignmentEpoch ||
    (fence.assignmentEpoch === target.fence.assignmentEpoch &&
      fence.assignmentId !== target.fence.assignmentId)
  )
    throw new SupervisorError(
      "FENCED",
      "Stop does not own the protected create assignment",
      { details: { reason: "assignment_fenced" } },
    );
  receipts.isTerminalReplay(envelope, target.hostSessionId);
  applyFence({
    state: hostState,
    fence,
    expectedRunId: target.fence.runId,
    logger: fenceLog,
  });
  const sameEpoch = fence.assignmentEpoch === target.fence.assignmentEpoch;

  if (sameEpoch) {
    // Evict any strictly lower-epoch siblings before stopping target;
    // defer process reconciliation until after target itself retires.
    await evictLowerEpochSessions({
      registry,
      runId: fence.runId,
      epoch: fence.assignmentEpoch,
      killGraceMs,
      logger: fenceLog,
      pendingCreates: pendingProtectedCreates.values(),
    });
  } else {
    // Higher-epoch Stop must retire every lower-epoch sibling session and
    // pending protected create and reconcile obligations before returning 204.
    await requirePriorEpochRetirement(ctx, envelope);
  }
  let pendingMonotonicId = 0;
  const commandEvents = new Map<
    "accepted" | "completed" | "rejected",
    SessionCommandEvent
  >();
  const pendingSlot =
    hostState.isolation.getCommand(target.commandId)?.acp_slot ?? "default";
  const outcome = await receipts.execute({
    envelope,
    hostSessionId: target.hostSessionId,
    admission: sameEpoch
      ? { kind: "teardown", walletId: target.commandId }
      : { kind: "teardown" },
    persistReceipt(transition) {
      const status = commandStatus(transition.outcome);

      pendingMonotonicId += 1;
      const event: SessionCommandEvent = {
        type: "session.command",
        sessionId: target.hostSessionId,
        monotonicId: pendingMonotonicId,
        commandId: envelope.command.id,
        kind: "session.delete",
        phase: transition.phase === "accepted" ? "accepted" : "completed",
        ...(transition.phase === "accepted"
          ? {}
          : status === "succeeded"
            ? {
                status,
                result: (transition.outcome.body ?? {}) as Record<
                  string,
                  unknown
                >,
              }
            : {
                status,
                error: transition.outcome.body as SupervisorErrorBody,
              }),
      };
      const walletOpen =
        sameEpoch && hostState.producerWalletOpen(target.commandId);
      const pressured = hostState.runtimeEventOutboxStats().budget.pressured;
      const funding = !walletOpen
        ? ({ partition: "regular", overflow: "emergency" } as const)
        : transition.phase !== "accepted" || pressured
          ? ({
              partition: "control",
              walletId: target.commandId,
              commandId: envelope.command.id,
            } as const)
          : ({ partition: "regular" } as const);
      const payload = Object.fromEntries(
        Object.entries(event).filter(
          ([key]) => !["type", "sessionId", "monotonicId"].includes(key),
        ),
      );

      hostState.putReceiptWithRuntimeEvent(
        transition.row,
        {
          terminal: transition.phase !== "accepted",
          funding,
          draft: {
            runId: target.fence.runId,
            assignmentId: fence.assignmentId,
            assignmentEpoch: fence.assignmentEpoch,
            hostSessionId: target.hostSessionId,
            eventType: "session.command",
            occurredAt: new Date().toISOString(),
            payload: {
              sourceMonotonicId: event.monotonicId,
              sessionName: pendingSlot,
              ...payload,
            },
          },
        },
        transition.admission,
      );
      commandEvents.set(transition.phase, event);
    },
    afterReceipt(transition) {
      const event = commandEvents.get(transition.phase);
      const registered = registry.get(target.hostSessionId);

      if (registered && event) {
        emitCommandEvent(ctx, registered, event, true);
      }
    },
    async run() {
      if (!(await target.stop({ fencedByEpoch: fence.assignmentEpoch })))
        throw new SupervisorError(
          "EXECUTOR_UNAVAILABLE",
          "Stop could not confirm the protected create retired",
          {
            details: {
              reason: "session_delete_exit_unconfirmed",
              stage: "process_exit",
            },
          },
        );
      await reconcileRunSessionProcesses(hostState, registry, fence.runId);

      return { status: 204, body: {} };
    },
  });

  sendCommandOutcome(reply, outcome);
}

async function handleDeleteSession(
  ctx: HttpApiContext,
  req: FastifyRequest<SessionIdParams>,
  reply: FastifyReply,
): Promise<void> {
  const { registry, pendingProtectedCreates, receipts, hostState, fenceLog } =
    ctx;
  const sessionId = req.params.id;
  const emptyBody = req.body === undefined || req.body === null;

  if (emptyBody) {
    const present =
      registry.get(sessionId) ?? pendingProtectedCreates.get(sessionId);

    if (!present) {
      reply
        .status(404)
        .send({ code: "PRECONDITION", message: "unknown session" });

      return;
    }
  }

  const parsed = parseCommandBody(
    req.body,
    "session.delete",
    EmptyPayloadSchema,
    { route: "DELETE /sessions/:id" },
  );
  const existingReceipt = receipts.lookup(parsed.envelope.command.id);

  if (
    existingReceipt &&
    existingReceipt.phase !== "accepted" &&
    existingReceipt.kind === "session.delete" &&
    existingReceipt.hostSessionId === sessionId
  ) {
    // Validate replay invariants before applyFence so a mutated higher-epoch
    // replay of an older terminal delete cannot advance run_fences.
    receipts.isTerminalReplay(parsed.envelope, sessionId);
    applyFence({
      state: hostState,
      fence: parsed.envelope.fence,
      expectedRunId: existingReceipt.runId,
      logger: fenceLog,
    });
    const outcome = await receipts.execute({
      envelope: parsed.envelope,
      hostSessionId: sessionId,
      admission: { kind: "teardown" },
      async run() {
        throw new Error("unreachable terminal replay");
      },
    });

    sendCommandOutcome(reply, outcome);

    return;
  }

  const target =
    registry.get(sessionId) ?? pendingProtectedCreates.get(sessionId);

  if (!target) {
    reply
      .status(404)
      .send({ code: "PRECONDITION", message: "unknown session" });

    return;
  }

  if (!("record" in target))
    return stopPendingProtectedCreate(ctx, target, parsed.envelope, reply);

  const entry = target;

  await runCommand(ctx, {
    reply,
    parsed,
    kind: "session.delete",
    expectedRunId: entry.record.runId,
    entry,
    execute: async () => {
      ctx.registry.markIntentionalShutdown(req.params.id, "intentional");
      const termination = await terminateSessionProcess(
        entry,
        ctx.killGraceMs,
        ctx.logger,
      );

      if (termination !== "confirmed") {
        ctx.logger.error(
          conversationSafeLogFields(entry.record.purpose, {
            reason: "session_delete_exit_unconfirmed",
            stage: termination,
            sessionId: req.params.id,
            runId: entry.record.runId,
            processGroup: entry.record.processGroup,
            killGraceMs: ctx.killGraceMs,
          }),
          "session-delete-exit-unconfirmed",
        );
        throw new SupervisorError(
          "EXECUTOR_UNAVAILABLE",
          "session deletion could not confirm process exit and durable terminal output",
          {
            details: {
              reason: "session_delete_exit_unconfirmed",
              stage: termination,
              sessionId: req.params.id,
              runId: entry.record.runId,
              killGraceMs: ctx.killGraceMs,
            },
          },
        );
      }
      await settleRetiredSessionCreate({
        entry,
        state: ctx.hostState,
        logger: ctx.logger,
      });
      const obligation = ctx.hostState
        .sessionProcessesForRun(entry.record.runId)
        .find(
          (candidate) =>
            candidate.commandId === entry.record.createdByCommandId,
        );

      if (obligation?.phase === "registered")
        ctx.hostState.releaseSessionProcess(
          obligation.commandId,
          new Date().toISOString(),
        );
      await ctx.turnWorkspaceViews.releaseSessionViews(
        entry.record.runId,
        entry.record.sessionId,
      );

      ctx.logger.info(
        conversationSafeLogFields(entry.record.purpose, { sessionId: req.params.id, status: 204 }),
        "http DELETE /sessions/:id",
      );

      return { status: 204, body: {} };
    },
  });
}

async function handleListSessions(
  ctx: HttpApiContext,
  req: FastifyRequest<{ Querystring: { runId?: string } }>,
  reply: FastifyReply,
): Promise<void> {
  const query = z
    .object({
      runId: z
        .string()
        .min(1)
        .max(128)
        .regex(/^[A-Za-z0-9._:-]+$/)
        .optional(),
    })
    .strict()
    .safeParse(req.query);

  if (!query.success)
    throw new SupervisorError(
      "PRECONDITION",
      "Session inventory requires a valid Run identity",
      { details: { reason: "run_mismatch" } },
    );
  if (query.data.runId) {
    await reconcileRunSessionProcesses(
      ctx.hostState,
      ctx.registry,
      query.data.runId,
    );
    reply.header("X-Maister-Session-Ownership-Version", "1");
  }
  reply.send(
    ctx.registry
      .list()
      .filter((record) =>
        query.data.runId
          ? record.runId === query.data.runId
          : !isPrivateConversation(record.purpose),
      )
      .map(toSessionListEntry),
  );
}

function handleSessionStream(
  ctx: HttpApiContext,
  req: FastifyRequest<SessionIdParams>,
  reply: FastifyReply,
): void {
  const sessionId = req.params.id;
  const entry = ctx.registry.get(sessionId);

  if (!entry) {
    reply
      .status(404)
      .send({ code: "PRECONDITION", message: "unknown session" });

    return;
  }

  const lastEventId = Number(req.headers["last-event-id"] ?? 0);

  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  reply.raw.flushHeaders();

  ctx.logger.debug(conversationSafeLogFields(entry.record.purpose, { sessionId, lastEventId }), "sse-connect");

  let highestSent = lastEventId;
  let terminalSent = false;
  const send = (event: SessionEvent) => {
    if (terminalSent) return;
    if (event.monotonicId <= highestSent) return;

    highestSent = event.monotonicId;
    const payload = `id: ${event.monotonicId}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

    reply.raw.write(payload);

    if (event.type === "session.exited" || event.type === "session.crashed") {
      terminalSent = true;
      reply.raw.end();
    }
  };

  const unsubscribe = ctx.registry.subscribe(sessionId, send);

  req.raw.on("close", () => {
    unsubscribe();
    ctx.logger.debug(
      conversationSafeLogFields(entry.record.purpose, { sessionId, reason: "client-disconnect" }),
      "sse-disconnect",
    );
  });

  for (const buffered of ctx.registry.snapshotEvents(sessionId)) {
    send(buffered);
  }

  if (!terminalSent && entry.record.status === "exited") {
    send({
      type: "session.exited",
      sessionId,
      monotonicId: entry.record.monotonicId,
      exitCode: entry.record.exitCode ?? 0,
    });
  } else if (!terminalSent && entry.record.status === "crashed") {
    send({
      type: "session.crashed",
      sessionId,
      monotonicId: entry.record.monotonicId,
      exitCode: entry.record.exitCode ?? null,
      signal: entry.record.signal ?? null,
    });
  }
}

async function handleCheckpointSession(
  ctx: HttpApiContext,
  req: FastifyRequest<SessionIdParams>,
  reply: FastifyReply,
): Promise<void> {
  const sessionId = req.params.id;
  // Body validation precedes the session lookup (D11: unknown keys are
  // rejected before any server-state read).
  const parsed = parseCommandBody(
    req.body,
    "session.checkpoint",
    EmptyPayloadSchema,
    { route: "POST /sessions/:id/checkpoint" },
  );
  const entry = ctx.registry.get(sessionId);

  if (!entry) {
    reply
      .status(404)
      .send({ code: "PRECONDITION", message: "unknown session" });

    return;
  }

  await runCommand(ctx, {
    reply,
    parsed,
    kind: "session.checkpoint",
    expectedRunId: entry.record.runId,
    entry,
    execute: async () => {
      if (entry.record.purpose === "project_agent_conversation") {
        throw new SupervisorError(
          "PRECONDITION",
          "Conversation sessions cannot be checkpointed",
          { details: { reason: "invalid_request" } },
        );
      }
      const result = await checkpointSession({
        entry,
        registry: ctx.registry,
        permissions: pendingPermissions,
        logger: ctx.logger,
        killGraceMs: ctx.killGraceMs,
      });

      return {
        status: 200,
        body: {
          alreadyCheckpointed: result.alreadyCheckpointed,
          sessionId,
          monotonicId: result.monotonicId,
        },
      };
    },
  });
}

async function handleSessionInput(
  ctx: HttpApiContext,
  req: FastifyRequest<SessionIdParams>,
  reply: FastifyReply,
): Promise<void> {
  const sessionId = req.params.id;
  const startedAt = Date.now();
  const parsed = parseCommandBody(req.body, "session.input", InputBodySchema, {
    route: "POST /sessions/:id/input",
  });
  const body = parsed.payload;
  const entry = ctx.registry.get(sessionId);

  if (!entry) {
    ctx.logger.warn(
      {},
      "input route: unknown session — likely supervisor restart",
    );
    reply.status(503).send({
      code: "EXECUTOR_UNAVAILABLE",
      message: "unknown session — supervisor may have restarted",
    });

    return;
  }

  await runCommand(ctx, {
    reply,
    parsed,
    kind: "session.input",
    expectedRunId: entry.record.runId,
    entry,
    execute: async () => {
      assertSessionIsolationEffect(
        ctx.hostState,
        entry,
        parsed.envelope.payload.isolationBinding,
      );
      const ok =
        body.action === "select"
          ? pendingPermissions.resolve(
              sessionId,
              body.requestId,
              body.optionId as string,
            )
          : pendingPermissions.cancel(
              sessionId,
              body.requestId,
              body.reason ?? "client-cancelled",
            );
      const outcome: "ok" | "missing" = ok ? "ok" : "missing";
      const latencyMs = Date.now() - startedAt;

      ctx.logger.info(
        conversationSafeLogFields(entry.record.purpose, {
          sessionId,
          action: body.action,
          requestId: body.requestId,
          latencyMs,
          outcome,
        }),
        "http POST /sessions/:id/input",
      );

      if (!ok) {
        const parking =
          entry.intentionalShutdown &&
          entry.intentionalReason !== undefined &&
          INTENTIONALLY_PARKED.has(entry.intentionalReason);

        if (parking && entry.record.status === "live") {
          ctx.logger.info(
            conversationSafeLogFields(entry.record.purpose, {
              sessionId,
              requestId: body.requestId,
              killGraceMs: ctx.killGraceMs,
            }),
            "input awaits checkpoint exit",
          );
          await waitForChildExit(entry, ctx.killGraceMs);
        }
        if (parking && entry.record.status !== "exited")
          throw new SupervisorError(
            "EXECUTOR_UNAVAILABLE",
            "session is being checkpointed — retry the response",
          );
        if (parking)
          throw new SupervisorError(
            "HITL_TIMEOUT",
            "session was checkpointed — resume and re-deliver",
            { details: { reason: "session_checkpointed" } },
          );
        const ended = entry.record.status !== "live";

        ctx.logger.info(
          conversationSafeLogFields(entry.record.purpose, {
            sessionId,
            requestId: body.requestId,
            sessionStatus: entry.record.status,
            reason: ended ? "session_ended" : "permission_not_pending",
          }),
          "input route: no pending permission",
        );
        throw new SupervisorError(
          "HITL_TIMEOUT",
          ended
            ? "session ended before the answer arrived"
            : "no pending permission with that requestId",
          {
            details: {
              reason: ended ? "session_ended" : "permission_not_pending",
            },
          },
        );
      }

      return { status: 200, body: { ok: true } };
    },
  });
}

async function handleSessionSteer(
  ctx: HttpApiContext,
  req: FastifyRequest<SessionIdParams>,
  reply: FastifyReply,
): Promise<void> {
  const sessionId = req.params.id;
  const parsed = parseCommandBody(req.body, "session.steer", SteerBodySchema, {
    route: "POST /sessions/:id/steer",
  });
  const entry = ctx.registry.get(sessionId);

  if (!entry) {
    ctx.logger.warn(
      {},
      "steer route: unknown session — likely supervisor restart",
    );
    reply.status(503).send({
      code: "EXECUTOR_UNAVAILABLE",
      message: "unknown session — supervisor may have restarted",
    });

    return;
  }

  await runCommand(ctx, {
    reply,
    parsed,
    kind: "session.steer",
    expectedRunId: entry.record.runId,
    entry,
    execute: () => executeSteer(ctx, { entry, sessionId, parsed }),
  });
}

export function registerSessionRoutes(ctx: HttpApiContext): void {
  const { app } = ctx;

  app.post("/sessions", (req, reply) => handleCreateSession(ctx, req, reply));
  // Prompt admission is short-lived. Its durable receipt is the authoritative
  // completion seam; the asynchronous turn itself publishes canonical events.
  app.post<SessionIdParams>("/sessions/:id/prompts", (req, reply) =>
    handlePostSessionPrompts(ctx, req, reply),
  );
  // Interrupt the in-flight prompt turn WITHOUT tearing the session down.
  app.post<SessionIdParams>("/sessions/:id/cancel", (req, reply) =>
    handleCancelSession(ctx, req, reply),
  );
  app.delete<SessionIdParams>("/sessions/:id", (req, reply) =>
    handleDeleteSession(ctx, req, reply),
  );
  app.get<{ Querystring: { runId?: string } }>("/sessions", (req, reply) =>
    handleListSessions(ctx, req, reply),
  );
  app.get<SessionIdParams>("/sessions/:id/stream", (req, reply) =>
    handleSessionStream(ctx, req, reply),
  );
  // M8 T4: real graceful checkpoint.
  app.post<SessionIdParams>("/sessions/:id/checkpoint", (req, reply) =>
    handleCheckpointSession(ctx, req, reply),
  );
  app.post<SessionIdParams>("/sessions/:id/input", (req, reply) =>
    handleSessionInput(ctx, req, reply),
  );
  // ADR-182: inject a message into the session's running owned prompt.
  app.post<SessionIdParams>("/sessions/:id/steer", (req, reply) =>
    handleSessionSteer(ctx, req, reply),
  );
}
