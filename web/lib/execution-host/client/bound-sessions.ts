import type { Db } from "../db";
import type { ExecutionAssignment } from "@/lib/db/schema";
import type {
  CreateSessionResult,
  SendPromptInput,
} from "@/lib/supervisor-client";
import type {
  CheckpointResult,
  CreateSessionPayload,
  InputDeliveryResult,
  InputPayload,
  SteerPayload,
  SteerResult,
} from "../contracts";
import type { CommandEnvelope, ExecutionWorkspaceId } from "../types";
import type { IssuedCommand } from "../ledger";
import type { BoundClient, BoundClientContext } from "./types";

import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { hasSessionCreateQuiescence } from "../../../../runtime/session-create-quiescence";
import { assertAddressedWorkspaceSessionAuthority } from "../workspace-input-authority";
import { assertUnownedCreateAllowed } from "../session-isolation";
import {
  assertFollowUpIsolation,
  assertFollowUpRequestDigest,
  bindFollowUpPayload,
  matchesStoredFollowUpPayload,
} from "../follow-up-isolation";
import { isReadoptableWorkspaceError } from "../adoption";
import { applyCreateAck } from "../create-ack";
import { ensureSessionOutputIntents } from "../session-output-intents";
import { createOwnedSession } from "../owned-session-create";
import { requeueDelivering } from "../commands";
import { COMMAND_POLICY } from "@/lib/execution-host/deliverer-policy";
import {
  assertDirectCreateDispatch,
  startAsyncPrompt,
  waitForPromptCompletion,
  waitForPromptOwnerApplication,
} from "../deliverer";
import { buildEnvelope, issueOwnedPrompt } from "../ledger";
import { asHostSessionId } from "../types";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { assertReadOnlySessionCreateEvidence } from "@/lib/agents/runner-readonly-evidence";
import {
  assertNativeRunKnowledgeInputs,
  assertNativeRunKnowledgeInputsInTransaction,
} from "@/lib/brain/knowledge-execution-access";
import { executionAssignments, executionCommands } from "@/lib/db/schema";

function throwSessionCreateFailure(
  error: unknown,
  assignment: Pick<ExecutionAssignment, "id" | "runId">,
): never {
  if (
    (isReadoptableWorkspaceError(error) ||
      (isMaisterError(error) && error.code === "CHECKPOINT")) &&
    !hasSessionCreateQuiescence(error)
  )
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The original session create has no confirmed process retirement; reconcile its execution host before retrying",
      {
        cause: error,
        details: {
          reason: "session_create_quiescence_unproven",
          runId: assignment.runId,
          assignmentId: assignment.id,
        },
      },
    );
  throw error;
}

/** A withdrawn source grant cannot turn a previous unknown delivery into proof of rejection. */
async function assertSteerDeliverySources(
  db: Db,
  command: Readonly<{ id: string; runId: string }>,
  authorize?: () => Promise<void>,
): Promise<void> {
  try {
    await authorize?.();
    await assertNativeRunKnowledgeInputs(db, command.runId);
  } catch (error) {
    const [currentAttempt] = await db
      .select({ attempts: executionCommands.attempts })
      .from(executionCommands)
      .where(eq(executionCommands.id, command.id));

    if (currentAttempt && currentAttempt.attempts > 1)
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Steering source authority is unavailable after a possible delivery; reconcile the existing command receipt before recovery",
        {
          cause: error,
          details: {
            reason: "native_steer_reconciliation_required",
            commandId: command.id,
          },
        },
      );
    throw error;
  }
}

function deferOwnedCheckpoint(error: unknown): boolean {
  return isMaisterError(error) &&
    error.code === "EXECUTOR_UNAVAILABLE" &&
    (error.details?.reason === "execution_host_lease_unavailable" ||
      (error.details?.reason === "waiting_for_transport_capability" &&
        error.details.operation === "checkpointSession"));
}

export function createBoundSessionMethods(
  ctx: BoundClientContext,
): Pick<
  BoundClient,
  | "createSession"
  | "createOwnedSession"
  | "prompt"
  | "waitForPrompt"
  | "waitForPromptOwnerApplication"
  | "deliverInput"
  | "prepareInput"
  | "reattachPermissionInput"
  | "prepareSteer"
  | "sessionsForRun"
  | "cancelPrompt"
  | "checkpoint"
  | "prepareQuestionCheckpoint"
  | "deleteSession"
> {
  const { db, host, transport, logger, deps } = ctx;

  return {
    async createSession(payload, opts) {
      await assertUnownedCreateAllowed(db, ctx.getCurrent().runId, payload);
      await assertReadOnlySessionCreateEvidence(payload, () =>
        transport.diagnostics({ refresh: true }),
      );
      const sessionName = opts?.sessionName ?? payload.sessionName ?? "default";
      const attempt = async (executionWorkspaceId: ExecutionWorkspaceId) => {
        const current = ctx.getCurrent();

        await assertAddressedWorkspaceSessionAuthority(db, current.runId);
        await ensureSessionOutputIntents(db, ctx.getClient(), payload);

        return ctx
          .immediate<CreateSessionPayload, CreateSessionResult>(
            "session.create",
            { ...payload, sessionName, executionWorkspaceId },
            (env, delivery) =>
              transport.createSession(env, {
                ...ctx.timeoutFor("session.create"),
                beforePost: () => assertDirectCreateDispatch(db, env, delivery.attempt),
              }),
            {
              onAck: (tx, result) =>
                applyCreateAck(tx, {
                  runId: ctx.getCurrent().runId,
                  sessionName,
                  assignmentId: ctx.getCurrent().id,
                  nodeAttemptId: payload.nodeAttemptId ?? null,
                  result: {
                    ...result,
                    steeringSupported: result.steeringSupported ?? null,
                  },
                }),
              resultSummary: (result) => ({
                sessionId: result.sessionId,
                acpSessionId: result.acpSessionId,
                pid: result.pid,
                ...(typeof result.steeringSupported === "boolean"
                  ? { steeringSupported: result.steeringSupported }
                  : {}),
              }),
            },
          )
          .catch((error: unknown) =>
            throwSessionCreateFailure(error, ctx.getCurrent()),
          );
      };
      const withHostSessionId = (result: CreateSessionResult) => ({
        ...result,
        hostSessionId: asHostSessionId(result.sessionId),
      });

      try {
        return withHostSessionId(
          await attempt(await ctx.getClient().ensureWorkspace()),
        );
      } catch (err) {
        // X-EH-11/X-EH-12: the host refused the stored handle (store wiped,
        // or the handle released and the path re-created) — re-adopt ONCE
        // and issue a NEW create; a second refusal surfaces as-is.
        if (!isReadoptableWorkspaceError(err)) throw err;
        const current = ctx.getCurrent();

        logger.warn(
          {
            runId: current.runId,
            assignmentId: current.id,
            assignmentEpoch: current.epoch,
            executionWorkspaceId: current.executionWorkspaceId,
            reason: (err as MaisterError).details?.reason,
          },
          "workspace-readopting",
        );

        return withHostSessionId(
          await attempt(await ctx.getClient().ensureWorkspace({ force: true })),
        );
      }
    },
    createOwnedSession(owner, preparePayload, options) {
      return createOwnedSession({
        db,
        client: ctx.getClient(),
        transport,
        owner,
        preparePayload,
        options,
        logger,
      });
    },
    async prompt(sessionId, input, opts) {
      const policy = COMMAND_POLICY["session.prompt"];
      const commandInput = {
        assignment: ctx.getCurrent(),
        host,
        payload: input,
        maxAttempts: policy.maxAttempts,
        targetSessionId: sessionId,
        logger,
      };
      const { row, envelope } = await issueOwnedPrompt(db, {
        ...commandInput,
        admitOwner: opts.admitOwner,
      });

      return startAsyncPrompt({
        db,
        command: row,
        envelope,
        start: (env) =>
          transport.startPrompt(
            sessionId,
            env as CommandEnvelope<SendPromptInput>,
            ctx.timeoutFor("session.prompt"),
          ),
        lookupReceipt: (id) => transport.getCommandReceipt(id),
        logger,
        sleep: deps.sleep,
        now: deps.now,
      });
    },
    async waitForPrompt(handle, opts) {
      const result = await waitForPromptCompletion({
        db,
        handle,
        owners: opts?.owners ?? deps.owners,
        signal: opts?.signal,
        assignmentIsCurrent: ctx.assignmentIsCurrent,
        lookupReceipt: (commandId) => transport.getCommandReceipt(commandId),
        logger,
      });

      await ctx.sealPromptRuntimeObjects(result);

      return result;
    },
    async waitForPromptOwnerApplication(handle, opts) {
      const result = await waitForPromptOwnerApplication({
        db,
        handle,
        owners: opts?.owners ?? deps.owners,
        signal: opts?.signal,
        assignmentIsCurrent: ctx.assignmentIsCurrent,
        lookupReceipt: (commandId) => transport.getCommandReceipt(commandId),
        logger,
      });

      if (result) await ctx.sealPromptRuntimeObjects(result);

      return result;
    },
    deliverInput(sessionId, payload) {
      return ctx.immediate<InputPayload, InputDeliveryResult>(
        "session.input",
        payload,
        (env) =>
          transport.deliverInput(
            sessionId,
            env,
            ctx.timeoutFor("session.input"),
          ),
        { targetSessionId: sessionId },
      );
    },
    async prepareInput(tx, sessionId, payload) {
      const issued = await ctx.issue(tx, "session.input", payload, sessionId);

      return {
        commandId: issued.row.id,
        payload,
        deliver: (opts) =>
          ctx.deliver<InputPayload, InputDeliveryResult>(
            issued,
            (env) =>
              transport.deliverInput(
                sessionId,
                env,
                ctx.timeoutFor("session.input"),
              ),
            { targetSessionId: sessionId, onAck: opts?.onAck },
          ),
      };
    },
    async prepareSteer(tx, sessionId, payload) {
      await assertNativeRunKnowledgeInputsInTransaction(
        tx,
        ctx.getCurrent().runId,
      );
      const issued = await ctx.issue(tx, "session.steer", payload, sessionId);

      return {
        commandId: issued.row.id,
        payload,
        deliver: (opts) =>
          ctx.deliver<SteerPayload, SteerResult>(
            issued,
            async (env) => {
              await assertSteerDeliverySources(
                db,
                issued.row,
                opts?.authorize,
              );

              if (issued.row.payload.isolationRequestDigest !== undefined)
                await assertFollowUpIsolation(db, issued.row, env);

              return transport.steer(
                sessionId,
                env,
                ctx.timeoutFor("session.steer"),
              );
            },
            {
              targetSessionId: sessionId,
              onAck: opts?.onAck,
              onReject: opts?.onReject,
              resultSummary: (result) => ({
                outcome: result.outcome,
                parentCommandId: result.parentCommandId,
                latencyMs: result.latencyMs,
              }),
            },
          ),
      };
    },
    async reattachPermissionInput(tx, commandId, sessionId, payload) {
      const current = ctx.getCurrent();
      const [original] = await tx
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.id, commandId))
        .for("update");

      if (
        !original ||
        original.kind !== "session.input" ||
        original.runId !== current.runId ||
        original.executionAssignmentId !== current.id ||
        original.assignmentEpoch !== current.epoch ||
        original.executionHostId !== host.id ||
        original.targetSessionId !== sessionId ||
        !matchesStoredFollowUpPayload(original.payload, payload)
      )
        throw new MaisterError(
          "CONFLICT",
          "permission replay does not match its stored delivery",
          { details: { reason: "permission_delivery_identity", commandId } },
        );
      if (original.state === "succeeded") {
        if (original.result?.ok !== true)
          throw new MaisterError(
            "CONFLICT",
            "permission receipt has no successful delivery result",
          );

        return {
          commandId,
          payload,
          deliver: async (opts) => {
            const result: InputDeliveryResult = { ok: true, replayed: true };

            await db.transaction(async (ackTx) => {
              await opts?.onAck?.(ackTx, result);
            });

            return result;
          },
        };
      }
      if (original.state !== "queued" && original.state !== "delivering")
        throw new MaisterError(
          "CONFLICT",
          "permission delivery requires an explicit retry decision",
          {
            details: {
              reason: "permission_delivery_terminal",
              commandId,
              state: original.state,
            },
          },
        );
      // A permission selection carries its complete persisted request. The
      // host deduplicates the same ID even if the lost delivery did arrive.
      const boundPayload = await bindFollowUpPayload(
        tx,
        {
          runId: current.runId,
          assignmentId: current.id,
          assignmentEpoch: current.epoch,
          hostId: host.id,
          hostKey: host.hostKey,
          sessionId,
        },
        payload,
      );
      const envelope = buildEnvelope({
        commandId,
        kind: "session.input",
        hostKey: host.hostKey,
        assignmentId: current.id,
        assignmentEpoch: current.epoch,
        runId: current.runId,
        payload: boundPayload,
        issuedAt: original.createdAt,
      });

      assertFollowUpRequestDigest(original, envelope);
      const row =
        original.state === "delivering"
          ? (await requeueDelivering(tx, commandId, { logger })).row
          : original;

      if (!row)
        throw new MaisterError(
          "CONFLICT",
          "permission delivery disappeared during reattachment",
        );
      const issued: IssuedCommand<InputPayload> = {
        row,
        envelope,
      };

      return {
        commandId,
        payload,
        deliver: (opts) =>
          ctx.deliver<InputPayload, InputDeliveryResult>(
            issued,
            (env) =>
              transport.deliverInput(
                sessionId,
                env,
                ctx.timeoutFor("session.input"),
              ),
            { targetSessionId: sessionId, onAck: opts?.onAck },
          ),
      };
    },
    async sessionsForRun() {
      return transport.listSessionsForRun(ctx.getCurrent().runId);
    },
    cancelPrompt(sessionId, options) {
      return ctx.immediate<Record<string, never>, { cancelled: boolean }>(
        "session.cancel",
        {},
        (env) =>
          transport.cancelPrompt(
            sessionId,
            env,
            ctx.timeoutFor("session.cancel"),
          ),
        {
          targetSessionId: sessionId,
          assertCommit: options?.assertCommit,
          onIssued: options?.onIssued,
        },
      );
    },
    async prepareQuestionCheckpoint(tx, sessionId, commandId) {
      const current = ctx.getCurrent();
      const send = (issued: IssuedCommand<Record<string, never>>) => ({
        commandId: issued.row.id,
        deliver: async () => {
          await ctx.deliver(
            issued,
            async (env) => {
              await assertFollowUpIsolation(db, issued.row, env);

              return transport.checkpointSession(
                sessionId,
                env as CommandEnvelope<Record<string, never>>,
                ctx.timeoutFor("session.checkpoint"),
              );
            },
            {
              targetSessionId: sessionId,
              deferBeforeSend: deferOwnedCheckpoint,
            },
          );
        },
      });

      if (commandId === null)
        return send(await ctx.issue(tx, "session.checkpoint", {}, sessionId));
      const [prior] = await tx
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.id, commandId))
        .for("update");

      if (
        !prior ||
        prior.kind !== "session.checkpoint" ||
        prior.runId !== current.runId ||
        prior.executionAssignmentId !== current.id ||
        prior.assignmentEpoch !== current.epoch ||
        prior.executionHostId !== host.id ||
        prior.targetSessionId !== sessionId
      )
        throw new MaisterError(
          "CONFLICT",
          "Checkpoint command belongs to another session or assignment",
        );
      if (prior.state === "succeeded")
        return { commandId, deliver: async () => {} };
      if (prior.state !== "queued" && prior.state !== "delivering")
        throw new MaisterError(
          "CONFLICT",
          "Flow question checkpoint command is terminal",
          { details: { reason: "question_checkpoint_failed" } },
        );
      const row =
        prior.state === "queued"
          ? prior
          : (await requeueDelivering(tx, commandId, { logger })).row;

      if (!row)
        throw new MaisterError(
          "CONFLICT",
          "Checkpoint command changed during recovery",
        );

      const {
        isolationRequestDigest: _isolationRequestDigest,
        ...storedPayload
      } = row.payload;
      const retryPayload =
        "isolationBinding" in storedPayload
          ? storedPayload
          : row.payload.isolationRequestDigest !== undefined
            ? await bindFollowUpPayload(
                tx,
                {
                  runId: current.runId,
                  assignmentId: current.id,
                  assignmentEpoch: current.epoch,
                  hostId: host.id,
                  hostKey: host.hostKey,
                  sessionId,
                },
                storedPayload,
                { checkpoint: true },
              )
            : storedPayload;
      const envelope = buildEnvelope({
        commandId,
        kind: "session.checkpoint",
        hostKey: host.hostKey,
        assignmentId: current.id,
        assignmentEpoch: current.epoch,
        runId: current.runId,
        issuedAt: prior.createdAt,
        payload: retryPayload as Record<string, never>,
      });

      assertFollowUpRequestDigest(row, envelope);

      return send({
        row,
        envelope,
      });
    },
    checkpoint(sessionId, options) {
      // The immediate delivery path checks follow-up isolation after each claim.
      return ctx.immediate<Record<string, never>, CheckpointResult>(
        "session.checkpoint",
        {},
        (env) =>
          transport.checkpointSession(
            sessionId,
            env,
            ctx.timeoutFor("session.checkpoint"),
          ),
        {
          targetSessionId: sessionId,
          assertCommit: options?.assertCommit,
          onIssued: options?.onIssued,
          // Only a durable owner can retry this exact command after lease loss.
          deferBeforeSend: options?.onIssued ? deferOwnedCheckpoint : undefined,
        },
      );
    },
    async deleteSession(sessionId, options) {
      const current = ctx.getCurrent();
      const kind = "session.delete";
      const original = await db.transaction(async (tx) => {
        await options?.assertCommit?.(tx);
        await tx
          .select({ id: executionAssignments.id })
          .from(executionAssignments)
          .where(eq(executionAssignments.id, current.id))
          .for("no key update");
        const [existing] = await tx
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.executionAssignmentId, current.id),
              eq(executionCommands.executionHostId, host.id),
              eq(executionCommands.assignmentEpoch, current.epoch),
              eq(executionCommands.kind, kind),
              eq(executionCommands.targetSessionId, sessionId),
              inArray(executionCommands.state, [
                "queued",
                "delivering",
                "accepted",
                "succeeded",
              ]),
            ),
          )
          .orderBy(
            sql`${executionCommands.state} = 'succeeded' DESC`,
            asc(executionCommands.createdAt),
            asc(executionCommands.id),
          )
          .limit(1);
        const command =
          existing ?? (await ctx.issue(tx, kind, {}, sessionId)).row;

        await options?.onIssued?.(tx, command.id);

        return command;
      });

      return ctx.deliverRetained({
        kind,
        original,
        payload: {},
        send: (request) =>
          transport.deleteSession(sessionId, request, ctx.timeoutFor(kind)),
        readResult: (result) => {
          const outcome = (result as { outcome?: unknown } | null)?.outcome;

          if (outcome !== "gone" && outcome !== "terminated")
            throw new MaisterError(
              "ACP_PROTOCOL",
              "The retained session deletion has no verified result",
              {
                details: { commandId: original.id },
              },
            );

          return { outcome };
        },
        pendingReason: "agent_execution_quiescence_unproven",
      });
    },
  };
}
