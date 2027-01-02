import type { Db } from "../db";
import type {
  ExecutionAssignment,
  ExecutionCommand,
  ExecutionHost,
} from "@/lib/db/schema";
import type { PromptResult } from "@/lib/supervisor-client";
import type { ExecutionHostTransport } from "../contracts";
import type { CommandEnvelope, CommandKind } from "../types";
import type { IssuedCommand } from "../ledger";
import type { RuntimeObjectBinding } from "../runtime-object-evidence";
import type {
  BoundClient,
  BoundClientContext,
  ExecutionHostsDeps,
  ImmediateOptions,
  ImmediateSend,
} from "./types";
import type { Logger } from "pino";

import { and, eq } from "drizzle-orm";

import { getCommand, isTerminalCommandState } from "../commands";
import { COMMAND_POLICY } from "@/lib/execution-host/deliverer-policy";
import { deliverCommand } from "../deliverer";
import { buildEnvelope, issueCommand } from "../ledger";
import { reduceRuntimeObjectEvidence } from "../runtime-object-evidence";
import { runEventWakeBus } from "../events/run-wake";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { executionAssignments } from "@/lib/db/schema";

export function createBoundClientContext(args: {
  db: Db;
  assignment: ExecutionAssignment;
  host: ExecutionHost;
  hostTransport: ExecutionHostTransport;
  logger: Logger;
  deps: ExecutionHostsDeps;
  getClient: () => BoundClient;
}): BoundClientContext {
  const { db, host, hostTransport, logger, deps, getClient } = args;
  let current = args.assignment;

  // ADR-166 D5 transport timeouts come from the ONE per-kind policy table.
  const timeoutFor = <K extends CommandKind>(kind: K) => ({
    timeoutMs: COMMAND_POLICY[kind].timeoutMs,
  });

  function objectBinding(
    objectId: string,
    generation: number,
  ): RuntimeObjectBinding {
    return {
      objectId,
      generation,
      runId: current.runId,
      executionHostId: host.id,
      executionAssignmentId: current.id,
      assignmentEpoch: current.epoch,
    };
  }

  // S2.12: `session.prompt` is deliberately not issuable here — a prompt is
  // minted only by `issueOwnedPrompt`, which requires its owner.
  function issue<TPayload>(
    issueDb: Db,
    kind: Exclude<CommandKind, "session.prompt">,
    payload: TPayload,
    targetSessionId: string | null,
  ) {
    const policy = COMMAND_POLICY[kind];

    return issueCommand(issueDb, {
      assignment: current,
      host,
      kind,
      payload,
      maxAttempts: policy.maxAttempts,
      driverless: policy.driverless,
      targetSessionId,
      logger,
    });
  }

  function deliver<TPayload, TResult>(
    issued: IssuedCommand<TPayload>,
    send: ImmediateSend<TPayload, TResult>,
    opts: ImmediateOptions<TResult>,
  ): Promise<TResult> {
    return deliverCommand<TResult>({
      db,
      command: issued.row,
      envelope: issued.envelope,
      send: (env, delivery) => send(env as CommandEnvelope<TPayload>, delivery),
      onAck: opts.onAck,
      onReject: opts.onReject,
      retainForReceipt:
        (issued.row.kind === "session.cancel" && Boolean(opts.onIssued)) ||
        (issued.row.kind === "session.checkpoint" && Boolean(opts.deferBeforeSend)),
      deferBeforeSend: opts.deferBeforeSend,
      resultSummary: opts.resultSummary,
      logger,
      sleep: deps.sleep,
      now: deps.now,
    });
  }

  async function immediate<TPayload, TResult>(
    kind: Exclude<CommandKind, "session.prompt">,
    payload: TPayload,
    send: ImmediateSend<TPayload, TResult>,
    opts: ImmediateOptions<TResult> = {},
  ): Promise<TResult> {
    const issueForSession = (tx: Db) =>
      issue(tx, kind, payload, opts.targetSessionId ?? null);
    const { assertCommit } = opts;
    const issued = assertCommit
      ? await db.transaction(async (tx) => {
          await assertCommit(tx);

          const command = await issueForSession(tx);

          await opts.onIssued?.(tx, command.row.id);

          return command;
        })
      : await issueForSession(db);

    return deliver(issued, send, opts);
  }

  async function deliverRetained<TPayload, TResult>(
    input: Readonly<{
      kind: "session.delete" | "runtime_object.upload";
      original: ExecutionCommand;
      payload: TPayload;
      send: (request: CommandEnvelope<TPayload>) => Promise<TResult>;
      readResult: (result: unknown) => TResult;
      pendingReason: string;
      onAck?: ImmediateOptions<TResult>["onAck"];
    }>,
  ): Promise<TResult> {
    const { original, kind } = input;
    const until = performance.now() + COMMAND_POLICY[kind].timeoutMs;
    let row: ExecutionCommand | null = original;

    while (row) {
      if (row.state === "succeeded") return input.readResult(row.result);
      if (isTerminalCommandState(row.state) || performance.now() >= until)
        break;
      if (
        row.state === "queued" &&
        row.attempts < row.maxAttempts &&
        (!row.nextAttemptAt || row.nextAttemptAt.getTime() <= Date.now())
      ) {
        const envelope = buildEnvelope({
          commandId: row.id,
          kind,
          issuedAt: row.createdAt,
          hostKey: host.hostKey,
          assignmentId: current.id,
          assignmentEpoch: current.epoch,
          runId: current.runId,
          payload: input.payload,
        });

        try {
          return await deliver({ row, envelope }, input.send, {
            onAck: input.onAck,
          });
        } catch (error) {
          if (
            !isMaisterError(error) ||
            error.details?.reason !== "command_not_claimable"
          )
            throw error;
        }
      }
      await runEventWakeBus.wait(
        current.runId,
        Math.max(0, Math.min(250, until - performance.now())),
      );
      row = await getCommand(db, original.id);
    }
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The retained execution command is awaiting a verified result",
      {
        details: { reason: input.pendingReason, commandId: original.id },
      },
    );
  }

  async function assignmentIsCurrent(): Promise<boolean> {
    const rows = await db
      .select({ id: executionAssignments.id })
      .from(executionAssignments)
      .where(
        and(
          eq(executionAssignments.id, current.id),
          eq(executionAssignments.runId, current.runId),
          eq(executionAssignments.executionHostId, host.id),
          eq(executionAssignments.epoch, current.epoch),
          eq(executionAssignments.state, "active"),
        ),
      )
      .limit(1);

    return Boolean(rows[0]);
  }

  async function sealPromptRuntimeObjects(result: PromptResult): Promise<void> {
    if (!result.runtimeObjects?.length) return;
    await db.transaction(async (tx) => {
      for (const metadata of result.runtimeObjects ?? []) {
        await reduceRuntimeObjectEvidence(
          tx,
          objectBinding(metadata.objectId, metadata.generation),
          { kind: "seal", source: "ack", metadata },
        );
      }
    });
    runEventWakeBus.wake(current.runId);
  }

  const transport: ExecutionHostTransport = {
    ...hostTransport,
    async createSession(envelope, options) {
      for (const server of envelope.payload.mcpServers ?? []) {
        if (!server.distribution) continue;
        const prepare = hostTransport.prepareMcp;

        if (!prepare) {
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "Assigned supervisor lacks MCP preparation",
          );
        }
        const payload = { ...server.distribution, refId: server.name };
        const receipt = await immediate(
          "mcp.prepare",
          payload,
          (req) => prepare(req, timeoutFor("mcp.prepare")),
          {
            resultSummary: (result) => ({
              artifactDigest: result.artifactDigest,
              hostId: result.hostId,
              cacheHit: result.cacheHit,
            }),
          },
        );

        if (receipt.artifactDigest !== payload.artifactDigest) {
          throw new MaisterError(
            "ACP_PROTOCOL",
            "MCP preparation receipt references a different distribution",
          );
        }
      }

      return hostTransport.createSession(envelope, options);
    },
  };

  return {
    db,
    host,
    transport,
    logger,
    deps,
    getCurrent: () => current,
    setCurrent: (next) => {
      current = next;
    },
    getClient,
    objectBinding,
    issue,
    deliver,
    immediate,
    deliverRetained,
    timeoutFor,
    assignmentIsCurrent,
    sealPromptRuntimeObjects,
  };
}
