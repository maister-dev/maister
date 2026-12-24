import type { FastifyInstance } from "fastify";
import type { Logger } from "pino";
import type { CommandReceipts } from "./command-receipts";
import type { HostState } from "./host-state";
import type {
  CommandRunner,
  RegisterRoutesOptions,
  SessionCommandEvent,
  SessionIdParams,
} from "./http-route-helpers";
import type { PendingProtectedCreate } from "./protected-create-admission";
import type { TurnWorkspaceViewStore } from "./prompt-confinement";
import type { SessionRegistry } from "./registry";
import type { SupervisorRelease } from "./release-manifest";
import type { RuntimeEventPublisher } from "./runtime-event-publisher";
import type { RuntimeObjectRegistry } from "./runtime-objects";
import type { WorkspaceRegistry } from "./workspace-registry";

import { z } from "zod";

import { checkpointSession } from "./checkpoint-teardown";
import { REPLAYED_HEADER } from "./command-receipts";
import {
  applyFence,
  evictLowerEpochSessions,
  terminateSessionProcess,
  waitForChildExit,
} from "./execution-fence";
import {
  commandStatus,
  emitCommandEvent,
  EmptyPayloadSchema,
  InputBodySchema,
  INTENTIONALLY_PARKED,
  parseCommandBody,
} from "./http-route-helpers";
import { registerSessionCreateRoute } from "./http-session-create";
import { createSessionTurnExecutor } from "./http-session-turns";
import { pendingPermissions } from "./pending-permissions";
import { settleRetiredSessionCreate } from "./session-create-outcome";
import { assertSessionIsolationEffect } from "./session-isolation-authority";
import { reconcileRunSessionProcesses } from "./session-process-ownership";
import {
  SendPromptRequestSchema,
  type SessionEvent,
  SteerBodySchema,
  SupervisorError,
  type SupervisorErrorBody,
  toSessionListEntry,
} from "./types";

export function registerSessionRoutes(deps: {
  app: FastifyInstance;
  opts: RegisterRoutesOptions;
  hostState: HostState;
  registry: SessionRegistry;
  workspaces: WorkspaceRegistry;
  receipts: CommandReceipts;
  runtimeObjects: RuntimeObjectRegistry;
  runtimeEvents: RuntimeEventPublisher;
  turnWorkspaceViews: TurnWorkspaceViewStore;
  pendingProtectedCreates: Map<string, PendingProtectedCreate>;
  hostLifetime: AbortController;
  installedRelease: SupervisorRelease | null;
  killGraceMs: number;
  steerTimeoutMs: number;
  producerPauseMaxMs: number;
  parkPausedProducer: (sessionId: string, pausedMs: number) => void;
  runner: CommandRunner;
  fenceLog: Logger;
  logger: Logger;
}): void {
  const {
    app,
    opts,
    hostState,
    registry,
    workspaces,
    receipts,
    runtimeObjects,
    runtimeEvents,
    turnWorkspaceViews,
    pendingProtectedCreates,
    hostLifetime,
    installedRelease,
    killGraceMs,
    steerTimeoutMs,
    producerPauseMaxMs,
    parkPausedProducer,
    runner,
    fenceLog,
    logger,
  } = deps;

  registerSessionCreateRoute({
    app,
    opts,
    hostState,
    registry,
    workspaces,
    receipts,
    runtimeObjects,
    runtimeEvents,
    pendingProtectedCreates,
    hostLifetime,
    installedRelease,
    killGraceMs,
    producerPauseMaxMs,
    parkPausedProducer,
    runner,
    fenceLog,
    logger,
  });

  const turns = createSessionTurnExecutor({
    hostState,
    registry,
    receipts,
    runtimeObjects,
    runtimeEvents,
    turnWorkspaceViews,
    runner,
    killGraceMs,
    steerTimeoutMs,
    fenceLog,
    logger,
  });

  app.post<SessionIdParams>("/sessions/:id/prompts", async (req, reply) => {
    const entry = registry.get(req.params.id);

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

    await turns.runAsyncPromptCommand({
      reply,
      parsed,
      entry,
      execute: () =>
        turns.executePromptTurn({ entry, sessionId: req.params.id, parsed }),
    });
  });

  app.post<SessionIdParams>("/sessions/:id/cancel", async (req, reply) => {
    const sessionId = req.params.id;
    const entry = registry.get(sessionId);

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

    await runner.runCommand({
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
          logger.info(
            { sessionId, status: entry.record.status },
            "cancel endpoint idempotent ack (no live turn)",
          );

          return { status: 200, body: { cancelled: false, sessionId } };
        }

        entry.record.cancelRequested = true;

        for (const requestId of pendingPermissions.requestIds(sessionId)) {
          pendingPermissions.cancel(sessionId, requestId, "user-cancel");
        }

        await entry.connection.cancel({ sessionId: entry.acpSessionId });

        logger.info({ sessionId }, "http POST /sessions/:id/cancel");

        return { status: 200, body: { cancelled: true, sessionId } };
      },
    });
  });

  app.delete<SessionIdParams>("/sessions/:id", async (req, reply) => {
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

      if (outcome.replayed) reply.header(REPLAYED_HEADER, "true");
      if (outcome.status === 204) reply.status(204).send();
      else reply.status(outcome.status).send(outcome.body);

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

    if (!("record" in target)) {
      const { envelope } = parsed;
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
        await runner.requirePriorEpochRetirement(envelope);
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
          const pressured =
            hostState.runtimeEventOutboxStats().budget.pressured;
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
            emitCommandEvent(registry, registered, event, true);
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
          await reconcileRunSessionProcesses(
            hostState,
            registry,
            fence.runId,
          );

          return { status: 204, body: {} };
        },
      });

      if (outcome.replayed) reply.header(REPLAYED_HEADER, "true");
      if (outcome.status === 204) reply.status(204).send();
      else reply.status(outcome.status).send(outcome.body);

      return;
    }
    const entry = target;

    await runner.runCommand({
      reply,
      parsed,
      kind: "session.delete",
      expectedRunId: entry.record.runId,
      entry,
      execute: async () => {
        registry.markIntentionalShutdown(req.params.id, "intentional");
        const termination = await terminateSessionProcess(
          entry,
          killGraceMs,
          logger,
        );

        if (termination !== "confirmed") {
          logger.error(
            {
              reason: "session_delete_exit_unconfirmed",
              stage: termination,
              sessionId: req.params.id,
              runId: entry.record.runId,
              processGroup: entry.record.processGroup,
              killGraceMs,
            },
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
                killGraceMs,
              },
            },
          );
        }
        await settleRetiredSessionCreate({ entry, state: hostState, logger });
        const obligation = hostState
          .sessionProcessesForRun(entry.record.runId)
          .find(
            (candidate) =>
              candidate.commandId === entry.record.createdByCommandId,
          );

        if (obligation?.phase === "registered")
          hostState.releaseSessionProcess(
            obligation.commandId,
            new Date().toISOString(),
          );
        await turnWorkspaceViews.releaseSessionViews(
          entry.record.runId,
          entry.record.sessionId,
        );

        logger.info(
          { sessionId: req.params.id, status: 204 },
          "http DELETE /sessions/:id",
        );

        return { status: 204, body: {} };
      },
    });
  });

  app.get<{ Querystring: { runId?: string } }>(
    "/sessions",
    async (req, reply) => {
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
          hostState,
          registry,
          query.data.runId,
        );
        reply.header("X-Maister-Session-Ownership-Version", "1");
      }
      reply.send(
        registry
          .list()
          .filter(
            (record) => !query.data.runId || record.runId === query.data.runId,
          )
          .map(toSessionListEntry),
      );
    },
  );

  app.get<SessionIdParams>("/sessions/:id/stream", (req, reply) => {
    const sessionId = req.params.id;
    const entry = registry.get(sessionId);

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

    logger.debug({ sessionId, lastEventId }, "sse-connect");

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

    const unsubscribe = registry.subscribe(sessionId, send);

    req.raw.on("close", () => {
      unsubscribe();
      logger.debug(
        { sessionId, reason: "client-disconnect" },
        "sse-disconnect",
      );
    });

    for (const buffered of registry.snapshotEvents(sessionId)) {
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
  });

  app.post<SessionIdParams>("/sessions/:id/checkpoint", async (req, reply) => {
    const sessionId = req.params.id;
    const parsed = parseCommandBody(
      req.body,
      "session.checkpoint",
      EmptyPayloadSchema,
      { route: "POST /sessions/:id/checkpoint" },
    );
    const entry = registry.get(sessionId);

    if (!entry) {
      reply
        .status(404)
        .send({ code: "PRECONDITION", message: "unknown session" });

      return;
    }

    await runner.runCommand({
      reply,
      parsed,
      kind: "session.checkpoint",
      expectedRunId: entry.record.runId,
      entry,
      execute: async () => {
        const result = await checkpointSession({
          entry,
          registry,
          permissions: pendingPermissions,
          logger,
          killGraceMs,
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
  });

  app.post<SessionIdParams>("/sessions/:id/input", async (req, reply) => {
    const sessionId = req.params.id;
    const startedAt = Date.now();
    const parsed = parseCommandBody(
      req.body,
      "session.input",
      InputBodySchema,
      { route: "POST /sessions/:id/input" },
    );
    const body = parsed.payload;
    const entry = registry.get(sessionId);

    if (!entry) {
      logger.warn(
        { sessionId, action: body.action, requestId: body.requestId },
        "input route: unknown session — likely supervisor restart",
      );
      reply.status(503).send({
        code: "EXECUTOR_UNAVAILABLE",
        message: "unknown session — supervisor may have restarted",
      });

      return;
    }

    await runner.runCommand({
      reply,
      parsed,
      kind: "session.input",
      expectedRunId: entry.record.runId,
      entry,
      execute: async () => {
        assertSessionIsolationEffect(
          hostState,
          entry,
          parsed.envelope.payload.isolationBinding,
        );
        let ok: boolean;

        if (body.action === "select") {
          ok = pendingPermissions.resolve(
            sessionId,
            body.requestId,
            body.optionId as string,
          );
        } else {
          ok = pendingPermissions.cancel(
            sessionId,
            body.requestId,
            body.reason ?? "client-cancelled",
          );
        }

        const outcome: "ok" | "missing" = ok ? "ok" : "missing";
        const latencyMs = Date.now() - startedAt;

        logger.info(
          {
            sessionId,
            action: body.action,
            requestId: body.requestId,
            latencyMs,
            outcome,
          },
          "http POST /sessions/:id/input",
        );

        if (!ok) {
          const parking =
            entry.intentionalShutdown &&
            entry.intentionalReason !== undefined &&
            INTENTIONALLY_PARKED.has(entry.intentionalReason);

          if (parking && entry.record.status === "live") {
            logger.info(
              { sessionId, requestId: body.requestId, killGraceMs },
              "input awaits checkpoint exit",
            );
            await waitForChildExit(entry, killGraceMs);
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

          logger.info(
            {
              sessionId,
              requestId: body.requestId,
              sessionStatus: entry.record.status,
              reason: ended ? "session_ended" : "permission_not_pending",
            },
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
  });

  app.post<SessionIdParams>("/sessions/:id/steer", async (req, reply) => {
    const sessionId = req.params.id;
    const parsed = parseCommandBody(
      req.body,
      "session.steer",
      SteerBodySchema,
      { route: "POST /sessions/:id/steer" },
    );
    const entry = registry.get(sessionId);

    if (!entry) {
      logger.warn(
        { sessionId, commandId: parsed.envelope.command.id },
        "steer route: unknown session — likely supervisor restart",
      );
      reply.status(503).send({
        code: "EXECUTOR_UNAVAILABLE",
        message: "unknown session — supervisor may have restarted",
      });

      return;
    }

    await runner.runCommand({
      reply,
      parsed,
      kind: "session.steer",
      expectedRunId: entry.record.runId,
      entry,
      execute: () => turns.executeSteer({ entry, sessionId, parsed }),
    });
  });
}
