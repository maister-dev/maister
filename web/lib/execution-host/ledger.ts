import type { ChildLaunchReceipt } from "@/lib/orchestrator/child-launch-context";
import type { Db } from "./db";
import type {
  ExecutionAssignment,
  ExecutionCommand,
  ExecutionHost,
} from "@/lib/db/schema";
import type {
  AssignmentId,
  CommandEnvelope,
  CommandId,
  CommandKind,
} from "./types";
import type { PromptOwner } from "./prompt-owner-contract";
import type { SendPromptInput } from "@/lib/supervisor-client";
import type { SessionCreateIntent } from "./create-intent";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";
import pino, { type Logger } from "pino";

import { canonicalCommandJson } from "../../../runtime/command-json";

import { ADMISSIBLE_PROMPT_INCARNATION_STATES } from "./session-binding";
import {
  admitsCommandEffect,
  readCommandAssignment,
} from "./command-authority";
import { lockConsensusDraftCommandAdmission } from "./consensus-command-admission";
import {
  insertCommand,
  insertPrivateCommand,
  markFenced,
  rethrowCommandAdmissionError,
} from "./commands";
import { asAssignmentId, asCommandId } from "./types";
import { PromptOwnerSchema } from "./prompt-owner-contract";
import { assertConversationPrompt } from "./conversation-command-authority";
import { readPromptRequest, storePromptRequest } from "./command-request";
import { readActiveDeliveryLease } from "./enrollment/session-lease";
import { acceptsPrivateRequest, isPrivateCommandKind } from "./private-command-request";
import { runLogger } from "./run-logger";
import { redactPrivateLogger } from "./private-logger";
import { redactPayload } from "./redact";
import {
  bindFollowUpPayload,
  followUpRequestDigest,
  isFollowUpKind,
} from "./follow-up-isolation";

import { currentBudgetTermination } from "@/lib/runs/budget-termination";
import {
  coordinatorChildLaunchContextSchema,
  childLaunchPromptContext,
} from "@/lib/orchestrator/child-launch-context";
import { MaisterError } from "@/lib/errors";
import { assertUpgradeMaintenanceAllows } from "@/lib/maintenance/upgrade-fence";
import {
  nodeAttempts,
  executionAssignments,
  executionCommands,
  runs,
  runSessions,
  runSessionIncarnations,
} from "@/lib/db/schema";

const defaultLog = pino({
  name: "execution-host",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "ledger" });

export type IssueCommandInput<TPayload> = {
  assignment: ExecutionAssignment;
  host: ExecutionHost;
  // S2.12: mirrors `InsertCommandInput.kind` — the unowned issue path
  // cannot mint a prompt; `issueOwnedPrompt` is the only one that can.
  kind: Exclude<CommandKind, "session.prompt">;
  payload: TPayload;
  createIntent?: SessionCreateIntent;
  maxAttempts: number;
  targetSessionId?: string | null;
  driverless?: boolean;
  id?: CommandId | string;
  now?: Date;
  logger?: Logger;
};

export type IssuedCommand<TPayload> = {
  row: ExecutionCommand;
  envelope: CommandEnvelope<TPayload>;
};

export function buildEnvelope<TPayload>(args: {
  commandId: string;
  kind: CommandKind;
  hostKey: string;
  assignmentId: string;
  assignmentEpoch: number;
  runId: string;
  payload: TPayload;
  issuedAt?: Date;
}): CommandEnvelope<TPayload> {
  return {
    command: {
      id: asCommandId(args.commandId),
      kind: args.kind,
      issuedAt: (args.issuedAt ?? new Date()).toISOString(),
    },
    fence: {
      hostKey: args.hostKey,
      assignmentId: asAssignmentId(args.assignmentId),
      assignmentEpoch: args.assignmentEpoch,
      runId: args.runId,
    },
    payload: args.payload,
  };
}

export function fencedLocallyError(args: {
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
  state: string;
}): MaisterError {
  return new MaisterError(
    "CONFLICT",
    `assignment ${args.assignmentId} (epoch ${args.assignmentEpoch}) is ${args.state}; the command was fenced locally`,
    {
      details: {
        reason: "assignment_fenced",
        runId: args.runId,
        commandEpoch: args.assignmentEpoch,
        local: true,
      },
    },
  );
}

// ADR-166 E-EH-06: the `queued` row exists BEFORE any wire call, in the
// caller's transaction when one is passed. Admission by assignment state
// (D3): an inadmissible command is recorded and fenced locally — no wire call.
export async function issueCommand<TPayload>(
  db: Db,
  input: IssueCommandInput<TPayload>,
): Promise<IssuedCommand<TPayload>> {
  const logger = await runLogger(db, input.assignment.runId, input.logger ?? defaultLog);
  const commandId = input.id ?? randomUUID();
  const issuedAt = input.now ?? new Date();
  const targetSessionId = input.targetSessionId ?? null;
  const payload = isFollowUpKind(input.kind)
    ? await bindFollowUpPayload(
        db,
        {
          runId: input.assignment.runId,
          assignmentId: input.assignment.id,
          assignmentEpoch: input.assignment.epoch,
          hostId: input.host.id,
          hostKey: input.host.hostKey,
          sessionId: targetSessionId,
        },
        input.payload,
      )
    : input.payload;
  const envelope = buildEnvelope({
    commandId,
    kind: input.kind,
    hostKey: input.host.hostKey,
    assignmentId: input.assignment.id,
    assignmentEpoch: input.assignment.epoch,
    runId: input.assignment.runId,
    payload,
    issuedAt,
  });
  const request = {
    id: commandId,
    runId: input.assignment.runId,
    assignmentId: input.assignment.id,
    hostId: input.host.id,
    assignmentEpoch: input.assignment.epoch,
    kind: input.kind,
    targetSessionId,
    payload,
    createIntent: input.createIntent,
    isolationRequestDigest: isFollowUpKind(input.kind)
      ? followUpRequestDigest(envelope, targetSessionId)
      : undefined,
    maxAttempts: input.maxAttempts,
    driverless: input.driverless ?? false,
    now: issuedAt,
  };
  const lease =
    input.host.kind === "outbound" && isPrivateCommandKind(input.kind)
      ? await readActiveDeliveryLease(db, input.host.id)
      : undefined;
  if (
    input.host.kind === "outbound" &&
    isPrivateCommandKind(input.kind) &&
    (!lease || !acceptsPrivateRequest(input.kind, lease.effectiveOperations))
  )
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      input.kind === "session.steer"
        ? "The assigned supervisor no longer accepts steering"
        : "The execution host channel is unavailable for this private command",
      {
        details: {
          reason:
            input.kind === "session.steer"
              ? "steer_unsupported"
              : !lease
                ? "host_channel_unavailable"
                : "host_transport_operations_unavailable",
          transport: "not_sent",
          hostId: input.host.id,
        },
      },
    );
  const row =
    lease &&
    isPrivateCommandKind(input.kind) &&
    acceptsPrivateRequest(input.kind, lease.effectiveOperations)
      ? await insertPrivateCommand(db, { ...request, kind: input.kind })
      : await insertCommand(db, request);

  logger.debug(
    {
      commandId,
      commandKind: input.kind,
      runId: input.assignment.runId,
      assignmentId: input.assignment.id,
      assignmentEpoch: input.assignment.epoch,
      hostKey: input.host.hostKey,
      driverless: input.driverless ?? false,
    },
    "command-queued",
  );

  const live = await readCommandAssignment(db, row);

  if (live && live.state !== input.assignment.state)
    logger.warn(
      {
        commandId,
        commandKind: input.kind,
        runId: input.assignment.runId,
        assignmentId: input.assignment.id,
        assignmentEpoch: input.assignment.epoch,
        snapshotState: input.assignment.state,
        liveState: live.state,
      },
      "command-issued-on-stale-assignment-snapshot",
    );

  const admissible = await admitsCommandEffect(db, row, live, payload);

  if (!admissible) {
    const err = fencedLocallyError({
      runId: input.assignment.runId,
      assignmentId: input.assignment.id,
      assignmentEpoch: input.assignment.epoch,
      state: live?.state ?? input.assignment.state,
    });

    await markFenced(
      db,
      row.id,
      null,
      { code: "CONFLICT", reason: "assignment_fenced", local: true },
      { logger, transportState: "not_sent" },
    );
    logger.error(
      {
        commandId,
        commandKind: input.kind,
        runId: input.assignment.runId,
        assignmentId: input.assignment.id,
        assignmentEpoch: input.assignment.epoch,
        state: input.assignment.state,
        liveState: live?.state ?? null,
      },
      "command-fenced-locally",
    );

    throw err;
  }

  return { row, envelope };
}

export type { AssignmentId };

export type PromptOwnerAdmission = Readonly<{
  owner: PromptOwner;
  logicalOperationKey: string;
  coordinatorChildLaunchReceipts?: readonly ChildLaunchReceipt[];
  /** DB-only authority check after the immutable request write, under the
   * same locks. A lease may expire while a database statement is blocked. */
  assertCommit?: () => Promise<void>;
}>;

function ownedPromptConflict(invariant: string): MaisterError {
  return new MaisterError(
    "CONFLICT",
    "prompt admission conflicts with its durable operation",
    {
      details: { reason: "command_invariant_conflict", invariant },
    },
  );
}

/** S2 owner adapters lock and validate their domain generation in admitOwner.
 * Its writes, routing locks, immutable request and owner reference commit in
 * one transaction. This dormant v2 entrypoint is activated after all adapters
 * have been migrated; it performs no remote I/O and allocates retry IDs only
 * after looking up the existing operation.
 */
export async function issueOwnedPrompt(
  db: Db,
  input: {
    assignment: ExecutionAssignment;
    host: ExecutionHost;
    targetSessionId: string;
    payload: SendPromptInput;
    maxAttempts: number;
    admitOwner: (tx: Db) => Promise<PromptOwnerAdmission>;
    now?: Date;
    logger?: Logger;
  },
): Promise<IssuedCommand<SendPromptInput>> {
  // D9 step 2: a fenced installation starts no new agent turn — refuse before
  // the owner is admitted so no durable prompt row, and no host effect, exists.
  assertUpgradeMaintenanceAllows("prompt_turn");

  return db.transaction(async (tx) => {
    await lockConsensusDraftCommandAdmission(tx, input.assignment.runId);
    const admission = await input.admitOwner(tx);
    const parsed = PromptOwnerSchema.safeParse(admission.owner);

    if (
      !parsed.success ||
      admission.logicalOperationKey.length < 1 ||
      admission.logicalOperationKey.length > 256
    )
      throw ownedPromptConflict("owner_shape");
    const owner = parsed.data;
    const ref = owner.ref;
    const keyPrefix = `${owner.kind}:${ref.variant}:`;

    if (
      !admission.logicalOperationKey.startsWith(keyPrefix) ||
      admission.logicalOperationKey.length === keyPrefix.length
    )
      throw ownedPromptConflict("owner_key_namespace");

    if (
      ref.runId !== input.assignment.runId ||
      ref.assignmentId !== input.assignment.id ||
      ref.assignmentEpoch !== input.assignment.epoch ||
      input.host.id !== input.assignment.executionHostId
    )
      throw ownedPromptConflict("owner_binding");

    const [binding] = await tx
      .select({
        incarnationId: runSessionIncarnations.id,
        conversationId: runs.agentConversationId,
        companyCancellationIntent: runs.companyCancellationIntent,
        id: runs.id,
        budgetState: runs.budgetState,
        executionAssignmentId: runs.executionAssignmentId,
        currentStepId: runs.currentStepId,
        flowDriverToken: runs.flowDriverToken,
      })
      .from(runs)
      .innerJoin(
        executionAssignments,
        eq(executionAssignments.id, runs.executionAssignmentId),
      )
      .innerJoin(runSessions, eq(runSessions.runId, runs.id))
      .innerJoin(
        runSessionIncarnations,
        eq(runSessionIncarnations.runSessionId, runSessions.id),
      )
      .where(
        and(
          eq(runs.id, ref.runId),
          eq(executionAssignments.id, ref.assignmentId),
          eq(executionAssignments.epoch, ref.assignmentEpoch),
          eq(executionAssignments.executionHostId, input.host.id),
          eq(executionAssignments.state, "active"),
          eq(runSessions.id, ref.runSessionId),
          eq(runSessions.executionAssignmentId, ref.assignmentId),
          eq(runSessions.hostSessionId, input.targetSessionId),
          eq(runSessionIncarnations.id, ref.incarnationId),
          eq(runSessionIncarnations.runId, ref.runId),
          eq(runSessionIncarnations.executionAssignmentId, ref.assignmentId),
          eq(runSessionIncarnations.assignmentEpoch, ref.assignmentEpoch),
          eq(runSessionIncarnations.executionHostId, input.host.id),
          eq(runSessionIncarnations.hostSessionId, input.targetSessionId),
          inArray(runSessionIncarnations.state, [
            ...ADMISSIBLE_PROMPT_INCARNATION_STATES,
          ]),
        ),
      )
      // Fence binding changes without upgrading the owner's run lock: result
      // ingestion holds KEY SHARE while writing the same command's evidence.
      .for("no key update")
      .limit(1);

    if (binding?.companyCancellationIntent)
      throw ownedPromptConflict("company_cancellation_pending");
    if (!binding) throw ownedPromptConflict("inactive_incarnation");
    if (await currentBudgetTermination(tx, binding))
      throw ownedPromptConflict("budget_termination_pending");
    const [existing] = await tx
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, ref.runId),
          eq(executionCommands.kind, "session.prompt"),
          eq(
            executionCommands.logicalOperationKey,
            admission.logicalOperationKey,
          ),
        ),
      )
      .for("update")
      .limit(1);
    const commandId = existing?.id ?? randomUUID();
    const issuedAt = existing?.createdAt ?? input.now ?? new Date();
    const payload = await bindFollowUpPayload(
      tx,
      {
        runId: ref.runId,
        assignmentId: ref.assignmentId,
        assignmentEpoch: ref.assignmentEpoch,
        hostId: input.host.id,
        hostKey: input.host.hostKey,
        sessionId: input.targetSessionId,
      },
      input.payload,
    );
    const baseLogger = input.logger ?? defaultLog;
    const logger = binding.conversationId === null ? baseLogger : redactPrivateLogger(baseLogger);
    if (binding.conversationId !== null)
      await assertConversationPrompt(tx, {
        conversationId: binding.conversationId,
        owner,
        key: admission.logicalOperationKey,
        hostId: input.host.id,
        target: input.targetSessionId,
        payload,
      });
    const envelope = buildEnvelope({
      commandId,
      kind: "session.prompt",
      hostKey: input.host.hostKey,
      assignmentId: ref.assignmentId,
      assignmentEpoch: ref.assignmentEpoch,
      runId: ref.runId,
      payload,
      issuedAt,
    });
    const request = storePromptRequest({
      envelope,
      targetSessionId: input.targetSessionId,
    });

    if (existing) {
      const frozen = readPromptRequest(existing, input.host.hostKey);

      if (
        existing.requestCanonicalJson !== request.requestCanonicalJson ||
        existing.ownerKind !== owner.kind ||
        canonicalCommandJson(existing.ownerRef) !== canonicalCommandJson(ref)
      )
        throw ownedPromptConflict("logical_operation_request_changed");

      logger.debug(
        {
          commandId,
          ownerKind: owner.kind,
          ownerVariant: ref.variant,
          requestSchema: request.requestSchema,
          requestSha256: request.requestSha256,
        },
        "owned-prompt-reattached",
      );

      await admission.assertCommit?.();

      return {
        row: existing,
        envelope: {
          ...envelope,
          requestVersion: 2,
          target: frozen.target,
          payload: frozen.payload,
        },
      };
    }
    const receipts = admission.coordinatorChildLaunchReceipts;
    const coordinatorContext = receipts?.length
      ? coordinatorChildLaunchContextSchema.parse({
          version: 1,
          nodeAttemptId: "nodeAttemptId" in ref ? ref.nodeAttemptId : null,
          promptOrdinal: "promptOrdinal" in ref ? ref.promptOrdinal : null,
          requestSha256: request.requestSha256,
          receipts,
        })
      : null;

    if (coordinatorContext) {
      const [attempt] = await tx
        .select({ nodeType: nodeAttempts.nodeType })
        .from(nodeAttempts)
        .where(
          and(
            eq(nodeAttempts.id, coordinatorContext.nodeAttemptId),
            eq(nodeAttempts.runId, ref.runId),
          ),
        );

      if (
        owner.kind !== "flow_node_attempt" ||
        !["node", "permission_resume"].includes(ref.variant) ||
        attempt?.nodeType !== "orchestrator" ||
        !input.payload.prompt.includes(
          childLaunchPromptContext(coordinatorContext.receipts),
        )
      )
        throw ownedPromptConflict("coordinator_child_context_owner");
    }
    const [row] = await tx
      .insert(executionCommands)
      .values({
        coordinatorChildLaunchContext: coordinatorContext,
        id: commandId,
        runId: ref.runId,
        executionAssignmentId: ref.assignmentId,
        executionHostId: input.host.id,
        assignmentEpoch: ref.assignmentEpoch,
        kind: "session.prompt",
        targetSessionId: input.targetSessionId,
        payload: redactPayload("session.prompt", input.payload),
        ownerKind: owner.kind,
        ownerRef: ref,
        logicalOperationKey: admission.logicalOperationKey,
        ...request,
        maxAttempts: input.maxAttempts,
        createdAt: issuedAt,
        updatedAt: issuedAt,
      })
      .returning()
      .catch(rethrowCommandAdmissionError);
    const frozen = readPromptRequest(row, input.host.hostKey);

    logger.debug(
      {
        commandId,
        ownerKind: owner.kind,
        ownerVariant: ref.variant,
        requestSchema: request.requestSchema,
        requestSha256: request.requestSha256,
      },
      "owned-prompt-admitted",
    );

    await admission.assertCommit?.();

    return {
      row,
      envelope: {
        ...envelope,
        requestVersion: 2,
        target: frozen.target,
        payload: frozen.payload,
      },
    };
  });
}
