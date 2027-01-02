import type { CommandReceipt } from "./contracts";
import type {
  ExecutionAssignment,
  ExecutionCommand,
  RunSessionIncarnation,
} from "@/lib/db/schema";
import type { Db } from "./db";
import type { SessionBindingDisposition } from "./session-binding";

import { randomUUID } from "node:crypto";

import {
  and,
  eq,
  getTableColumns,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import pino, { type Logger } from "pino";

import { runLogger } from "./run-logger";
import type { z } from "zod";
import { publishRunIsolationChanged } from "@/lib/execution-isolation/run-projection-events";
import { runnerSupervisorInput } from "@/lib/acp-runners/spawn-intent";

import { canonicalCommandJson } from "../../../runtime/command-json";
import {
  IsolationCapabilitySchema,
  isolationCapabilityDigest,
  type IsolationApplied,
} from "../../../runtime/execution-isolation";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";

import { OwnedCreateResultSchema } from "./create-session-result";
import { casTransition } from "./commands";
import { OPEN_COMMAND_STATES } from "./types";
import { assertCommandReceipt } from "./command-receipt";
import {
  currentCreateCommand,
  createIntentError,
  readCreateIntent,
} from "./create-intent";
import { readRetainedIsolationDemand } from "./operation-demand";
import {
  lockCurrentSessionAssignment,
  lockLogicalRunSession,
  retireSupersededSessionIncarnations,
} from "./session-binding";

import {
  nodeAttempts,
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  runSessionIncarnations,
  runSessions,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

export { OwnedCreateResultSchema } from "./create-session-result";

const log = pino({
  name: "create-ack",
  level: process.env.LOG_LEVEL ?? "info",
});

type IsolationAckFailure =
  | "isolation_ack_required"
  | "isolation_ack_unexpected"
  | "isolation_ack_mismatch"
  | "isolation_ack_stale";

export class IsolationCreateAckError extends MaisterError {
  constructor(readonly invariant: IsolationAckFailure) {
    super(
      "CONFLICT",
      "Session create acknowledgement failed isolation verification",
      {
        details: { reason: "command_invariant_conflict", invariant },
      },
    );
  }
}

type CreateAckInput = {
  commandId?: string;
  runId: string;
  sessionName: string;
  assignmentId: string;
  nodeAttemptId: string | null;
  /** Only the authenticated event envelope supplies an independent boot ID. */
  hostBootId?: string | null;
  eventAdapter?: string;
  result: {
    sessionId: string;
    acpSessionId: string | null;
    // Null means the caller did not observe an adapter steering advertisement.
    steeringSupported: boolean | null;
    isolationApplied?: unknown;
  };
};

type IsolationBindingRow = typeof executionIsolationBindings.$inferSelect;
type VerifiedCreateProof = Readonly<{
  binding: IsolationBindingRow;
  proof: IsolationApplied;
  digest: string;
  eligible: boolean;
}>;

async function readCreateProof(
  tx: Db,
  input: CreateAckInput,
  assignment: ExecutionAssignment | null,
): Promise<VerifiedCreateProof | null> {
  const [binding] = input.commandId
    ? await tx
        .select({
          ...getTableColumns(executionIsolationBindings),
          currentTarget: sql<boolean>`public.isolation_target_is_current(execution_isolation_bindings)`,
        })
        .from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.commandId, input.commandId))
        .for("update")
    : [];
  const { isolation } = await readRetainedIsolationDemand(tx, input.runId);
  const slot = isolation?.slots.find(
    ({ slot }) => slot === (binding?.slotKey ?? input.sessionName),
  );
  const required =
    isolation === null ||
    (slot?.required ?? isolation?.slots.some(({ required }) => required));
  const raw = input.result.isolationApplied;

  if (!binding && !required) {
    if (raw !== undefined)
      throw new IsolationCreateAckError("isolation_ack_unexpected");

    return null;
  }
  if (!binding || raw === undefined)
    throw new IsolationCreateAckError("isolation_ack_required");
  const parsed = OwnedCreateResultSchema.safeParse(input.result);
  if (!parsed.success || !parsed.data.isolationApplied)
    throw new IsolationCreateAckError("isolation_ack_mismatch");
  const proof = parsed.data.isolationApplied;
  const intent = binding.isolationIntent;
  if (!intent || Date.parse(proof.appliedAt) >= Date.parse(intent.expiresAt))
    throw new IsolationCreateAckError("isolation_ack_mismatch");
  const [host] = await tx
    .select({ capability: executionHosts.capabilities })
    .from(executionHosts)
    .where(eq(executionHosts.id, binding.executionHostId));
  const capability = IsolationCapabilitySchema.safeParse(
    host?.capability.isolation,
  );
  const digest = workspaceEvidenceDigest(proof);

  if (
    !slot?.required ||
    intent.owner.kind !== "acp_session" ||
    binding.ownerKind !== "acp_session" ||
    binding.runId !== input.runId ||
    binding.assignmentId !== input.assignmentId ||
    binding.sessionName !== input.sessionName ||
    (input.hostBootId !== undefined &&
      input.hostBootId !== binding.hostBootId) ||
    proof.hostSessionId !== input.result.sessionId ||
    !input.result.acpSessionId ||
    input.result.acpSessionId.length > 128 ||
    input.result.steeringSupported === null ||
    canonicalCommandJson(proof.owner) !== canonicalCommandJson(intent.owner) ||
    canonicalCommandJson(proof.target) !==
      canonicalCommandJson(intent.target) ||
    proof.policyDigest !== binding.policyDigest ||
    proof.authorityDigest !== binding.authorityDigest ||
    (capability.success &&
      isolationCapabilityDigest(capability.data) === binding.capabilityDigest &&
      capability.data.driver !== proof.driver) ||
    (binding.executionId !== null &&
      binding.executionId !== proof.executionId) ||
    (binding.appliedDigest !== null && binding.appliedDigest !== digest)
  )
    throw new IsolationCreateAckError("isolation_ack_mismatch");

  // Verify the original request even after a restart or expiry. Only a current
  // grant can turn a pending request into an applied incarnation, while an
  // already-applied binding can still project its delayed session.created event.
  const eligible =
    assignment?.id === binding.assignmentId &&
    assignment.epoch === binding.assignmentEpoch &&
    assignment.executionHostId === binding.executionHostId &&
    binding.currentTarget &&
    (binding.state === "pending" || binding.state === "applied") &&
    !binding.stopRequestedAt &&
    (binding.state === "applied"
      ? binding.appliedAt !== null &&
        binding.appliedAt.getTime() <= Date.parse(intent.expiresAt)
      : Date.now() < Date.parse(intent.expiresAt)) &&
    capability.success &&
    isolationCapabilityDigest(capability.data) === binding.capabilityDigest;

  return { binding, proof, digest, eligible };
}

async function assertCompatibleCreateProof(
  tx: Db,
  input: CreateAckInput,
  evidence: VerifiedCreateProof,
  incarnation: RunSessionIncarnation | undefined,
): Promise<void> {
  const { binding, proof } = evidence;

  if (
    (incarnation &&
      (incarnation.hostBootId !== proof.target.bootId ||
        incarnation.acpSessionId !== input.result.acpSessionId ||
        (incarnation.steeringSupported !== null &&
          incarnation.steeringSupported !== input.result.steeringSupported))) ||
    (binding.state === "applied" &&
      binding.incarnationId !== incarnation?.id) ||
    (binding.state === "pending" && incarnation)
  )
    throw new IsolationCreateAckError("isolation_ack_mismatch");
  const [overlap] = await tx
    .select({ id: executionIsolationBindings.id })
    .from(executionIsolationBindings)
    .where(
      and(
        ne(executionIsolationBindings.id, binding.id),
        or(
          and(
            eq(executionIsolationBindings.runId, input.runId),
            eq(executionIsolationBindings.sessionName, input.sessionName),
            ne(executionIsolationBindings.state, "retired"),
          ),
          and(
            eq(
              executionIsolationBindings.executionHostId,
              binding.executionHostId,
            ),
            eq(executionIsolationBindings.hostStoreId, binding.hostStoreId),
            eq(executionIsolationBindings.executionId, proof.executionId),
          ),
        ),
      ),
    )
    .limit(1);

  if (overlap) throw new IsolationCreateAckError("isolation_ack_stale");
}

/** A lost response queues the exact same create for retry. Only a completed
 * receipt for an attempted command can settle that queue without another send.
 * The caller must bind the session in this transaction only if the CAS wins.
 */
export async function settleOwnedCreateReceipt(
  tx: Db,
  command: ExecutionCommand,
  receipt: CommandReceipt,
  options: { logger: Logger; now: Date },
): Promise<z.infer<typeof OwnedCreateResultSchema> | null> {
  const result = OwnedCreateResultSchema.safeParse(receipt.body);

  if (
    !command.createIntent ||
    command.kind !== "session.create" ||
    command.attempts < 1 ||
    receipt.phase !== "completed" ||
    receipt.httpStatus !== 201 ||
    !result.success
  )
    throw createIntentError("create_receipt_result");
  const intent = command.createIntent.isolationIntent;

  if (intent) {
    assertCommandReceipt(command, intent.target.hostKey, receipt);
    if (
      receipt.evidenceV2?.hostSessionId != null &&
      receipt.evidenceV2.hostSessionId !== result.data.sessionId
    )
      throw new IsolationCreateAckError("isolation_ack_mismatch");
  }

  const settled = await casTransition(
    tx,
    command.id,
    OPEN_COMMAND_STATES,
    command.attempts,
    {
      state: "succeeded",
      result: result.data,
      completedAt: options.now,
      deliveringSince: null,
      nextAttemptAt: null,
      transportState: "acknowledged",
    },
    { ...options, logger: await runLogger(tx, command.runId, options.logger) },
  );

  return settled.changed ? result.data : null;
}

/** Apply the create receipt in its ledger transaction. Stale outcomes remain
 * historical command evidence and cannot replace a successor binding/attempt.
 */
export async function applyCreateAck(
  tx: Db,
  input: CreateAckInput,
): Promise<SessionBindingDisposition> {
  const assignment = await lockCurrentSessionAssignment(tx, input);
  const evidence = await readCreateProof(tx, input, assignment);

  if (!assignment && !evidence) return "stale";
  let contextNodeAttemptId = input.nodeAttemptId;
  let gateChatCreate: { resumeSessionId: unknown } | undefined;
  let privateRunner: string | undefined;

  if (input.commandId) {
    const [command] = await tx
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, input.commandId));

    if (
      !command ||
      command.kind !== "session.create" ||
      command.runId !== input.runId ||
      command.executionAssignmentId !== input.assignmentId ||
      (command.payload.sessionName ?? "default") !== input.sessionName ||
      (input.nodeAttemptId !== null &&
        command.payload.nodeAttemptId !== input.nodeAttemptId)
    ) {
      if (evidence) throw new IsolationCreateAckError("isolation_ack_mismatch");
      throw createIntentError("create_ack_command");
    }
    if (
      evidence &&
      (!command.createIntent ||
        command.executionHostId !== evidence.binding.executionHostId ||
        command.assignmentEpoch !== evidence.binding.assignmentEpoch ||
        command.createIntent.generation !== evidence.binding.createGeneration ||
        command.createIntent.requestSha256 !== evidence.binding.requestDigest ||
        !command.createIntent.isolationIntent ||
        canonicalCommandJson(command.createIntent.isolationIntent) !==
          canonicalCommandJson(evidence.binding.isolationIntent))
    )
      throw new IsolationCreateAckError("isolation_ack_mismatch");
    if (evidence) {
      if (
        command.retiredAt ||
        command.attempts < 1 ||
        !["queued", "delivering", "succeeded"].includes(command.state)
      )
        return "stale";
      const { envelope } = readCreateIntent(command, evidence.binding.hostKey);
      if (
        command.createIntent?.owner.variant === "project_agent_conversation"
      ) {
        if (!envelope.payload.runner || evidence.proof.driver !== "linux_bwrap")
          throw new IsolationCreateAckError("isolation_ack_mismatch");
        privateRunner = canonicalCommandJson(envelope.payload.runner);
      }
      if (Date.parse(evidence.proof.appliedAt) < command.createdAt.getTime())
        throw new IsolationCreateAckError("isolation_ack_mismatch");
      if (input.eventAdapter !== undefined &&
          input.eventAdapter !== (envelope.payload.runner?.adapter ?? envelope.payload.executor.agent))
        throw new IsolationCreateAckError("isolation_ack_mismatch");
      if (!evidence.eligible) return "stale";
    }
    if (!(await currentCreateCommand(tx, command))) return "stale";
    if (command.createIntent?.owner.variant === "gate_chat")
      gateChatCreate = { resumeSessionId: command.payload.resumeSessionId };
    if (
      contextNodeAttemptId === null &&
      typeof command.payload.nodeAttemptId === "string"
    )
      contextNodeAttemptId = command.payload.nodeAttemptId;
  } else {
    const [owned] = await tx
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, input.runId),
          eq(executionCommands.executionAssignmentId, input.assignmentId),
          eq(executionCommands.kind, "session.create"),
          isNotNull(executionCommands.createIntent),
          sql`${executionCommands.payload}->>'sessionName' = ${input.sessionName}`,
        ),
      )
      .limit(1);

    if (owned) return "stale";
  }
  if (!assignment) return "stale";
  const commandLog = await runLogger(tx, input.runId, log);
  const session = await lockLogicalRunSession(tx, input);
  if (
    privateRunner &&
    (!session?.runnerSnapshot ||
      canonicalCommandJson(
        runnerSupervisorInput({ snapshot: session.runnerSnapshot }),
      ) !== privateRunner ||
      (session.hostSessionId !== null &&
        session.hostSessionId !== input.result.sessionId) ||
      (session.acpSessionId !== null &&
        session.acpSessionId !== input.result.acpSessionId))
  )
    throw new IsolationCreateAckError("isolation_ack_mismatch");

  if (
    evidence?.binding.state === "applied" &&
    (!session ||
      session.executionAssignmentId !== assignment.id ||
      session.hostSessionId !== input.result.sessionId ||
      session.acpSessionId !== input.result.acpSessionId)
  )
    return "stale";

  if (
    gateChatCreate &&
    (!session?.runnerSnapshot ||
      typeof gateChatCreate.resumeSessionId !== "string" ||
      (session.acpSessionId !== gateChatCreate.resumeSessionId &&
        (session.hostSessionId !== input.result.sessionId ||
          session.acpSessionId !== input.result.acpSessionId)))
  ) {
    commandLog.warn(
      {
        runId: input.runId,
        commandId: input.commandId,
        sessionName: input.sessionName,
      },
      "gate-chat create receipt has no matching configured logical session",
    );

    return "stale";
  }
  const [incarnation] = await tx
    .select()
    .from(runSessionIncarnations)
    .where(
      and(
        eq(runSessionIncarnations.executionHostId, assignment.executionHostId),
        eq(runSessionIncarnations.hostSessionId, input.result.sessionId),
      ),
    )
    .for("update")
    .limit(1);

  if (
    incarnation &&
    (incarnation.runId !== input.runId ||
      incarnation.executionAssignmentId !== assignment.id ||
      incarnation.assignmentEpoch !== assignment.epoch ||
      (session && incarnation.runSessionId !== session.id) ||
      !["created", "active"].includes(incarnation.state))
  )
    return "stale";
  if (evidence)
    await assertCompatibleCreateProof(tx, input, evidence, incarnation);
  if (contextNodeAttemptId) {
    const [attempt] = await tx
      .select({ runId: nodeAttempts.runId })
      .from(nodeAttempts)
      .where(eq(nodeAttempts.id, contextNodeAttemptId))
      .for("update")
      .limit(1);

    if (!attempt || attempt.runId !== input.runId)
      throw new MaisterError(
        "CONFLICT",
        "create acknowledgement references a different node attempt",
        {
          details: {
            reason: "command_invariant_conflict",
            nodeAttemptId: contextNodeAttemptId,
          },
        },
      );
  }
  if (session) {
    const retired = await retireSupersededSessionIncarnations(tx, {
      runSessionId: session.id,
      assignmentEpoch: assignment.epoch,
      hostSessionId: input.result.sessionId,
    });

    if (retired > 0)
      commandLog.info(
        {
          runId: input.runId,
          assignmentId: assignment.id,
          hostSessionId: input.result.sessionId,
          retired,
        },
        "create-ack-superseded-incarnations",
      );
  }
  const now = new Date();
  const steeringSupported = input.result.steeringSupported;
  const binding = {
    hostSessionId: input.result.sessionId,
    acpSessionId: input.result.acpSessionId,
    executionAssignmentId: assignment.id,
    updatedAt: now,
  };
  const runSessionId = session?.id ?? randomUUID();
  const incarnationId = incarnation?.id ?? randomUUID();

  if (session)
    await tx
      .update(runSessions)
      .set(binding)
      .where(eq(runSessions.id, session.id));
  else
    await tx.insert(runSessions).values({
      id: runSessionId,
      runId: input.runId,
      sessionName: input.sessionName,
      ...binding,
      createdAt: now,
    });
  // Prompt admission binds to this exact incarnation. Writing it here, in the
  // ACK transaction under the assignment lock, is what lets admission proceed
  // without waiting for the lifecycle projector to reach `session.created`.
  if (!incarnation) {
    await tx.insert(runSessionIncarnations).values({
      id: incarnationId,
      runSessionId,
      runId: input.runId,
      executionAssignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      executionHostId: assignment.executionHostId,
      hostSessionId: input.result.sessionId,
      hostBootId: evidence?.proof.target.bootId ?? null,
      acpSessionId: input.result.acpSessionId,
      contextNodeAttemptId,
      state: "created",
      origin: "native",
      steeringSupported,
      createdAt: now,
    });
    commandLog.info(
      {
        runId: input.runId,
        assignmentId: assignment.id,
        hostSessionId: input.result.sessionId,
        steeringSupported,
      },
      "create-ack-incarnation-created",
    );
  } else if (
    steeringSupported !== null &&
    incarnation.steeringSupported === null
  ) {
    // Write-once: a later ACK or event fills an unobserved capability and never
    // rewrites one already recorded for this incarnation.
    const filled = await tx
      .update(runSessionIncarnations)
      .set({ steeringSupported })
      .where(
        and(
          eq(runSessionIncarnations.id, incarnation.id),
          isNull(runSessionIncarnations.steeringSupported),
        ),
      )
      .returning({ id: runSessionIncarnations.id });

    commandLog.info(
      {
        runId: input.runId,
        incarnationId: incarnation.id,
        steeringSupported,
        written: filled.length > 0,
      },
      "create-ack-steering-recorded",
    );
  }
  if (incarnation?.contextNodeAttemptId === null && contextNodeAttemptId)
    await tx
      .update(runSessionIncarnations)
      .set({ contextNodeAttemptId })
      .where(eq(runSessionIncarnations.id, incarnation.id));

  if (input.nodeAttemptId)
    await tx
      .update(nodeAttempts)
      .set({ executionAssignmentId: assignment.id })
      .where(
        and(
          eq(nodeAttempts.id, input.nodeAttemptId),
          eq(nodeAttempts.runId, input.runId),
        ),
      );

  if (evidence?.binding.state === "pending")
    await tx
      .update(executionIsolationBindings)
      .set({
        state: "applied",
        executionId: evidence.proof.executionId,
        incarnationId,
        driver: evidence.proof.driver,
        appliedDigest: evidence.digest,
        appliedAt: new Date(evidence.proof.appliedAt),
        nextRetryAt: null,
        claimToken: null,
        claimExpiresAt: null,
      })
      .where(eq(executionIsolationBindings.id, evidence.binding.id));

  if (evidence)
    await publishRunIsolationChanged(tx, input.runId, evidence.binding.id, "applied");

  return "applied";
}
