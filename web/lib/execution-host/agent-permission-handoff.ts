import "server-only";
import type { Db } from "./db";
import type { CommandReceipt } from "./contracts";
import type {
  AgentTurn,
  ExecutionAssignment,
  ExecutionCommand,
  HitlRequest,
  RunSessionIncarnation,
} from "@/lib/db/schema";

import { createHash } from "node:crypto";

import { and, asc, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";

import { canonicalCommandJson } from "../../../runtime/command-json";

import { agentPermissionEnvelopeSchema } from "./agent-permission-source";
import {
  agentPauseEnvelopeSchema,
  findAgentPromptHalt,
} from "./agent-pause-source";
import {
  isPermissionResultCommand,
  isPermissionCheckpointInterruption,
  isRefusedPermissionDelivery,
  permissionCheckpointOrder,
  isRejectedPermissionInputReceipt,
} from "./permission-handoff-evidence";
import { matchesStoredFollowUpPayload } from "./follow-up-payload";
import { PromptOwnerInvariantError } from "./prompt-owners";
import { TERMINAL_COMMAND_STATES } from "./types";

import {
  agentTurns,
  executionAssignments,
  executionCommands,
  hitlRequests,
  runSessionIncarnations,
  runs,
} from "@/lib/db/schema";
import { OWNED_TURN_VARIANTS } from "@/lib/agents/turn-variants";
import {
  assignedAgentHumanAnswerPrompt,
  operationalHumanAnswerPrompt,
} from "@/lib/agents/launch-contract";
import { isAssignedQuestionResumable } from "@/lib/services/hitl/assigned-question-state";

const id = z.string().min(1);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const pauseProofSchema = z
  .object({
    kind: z.enum(["hook_trip", "budget_breach", "agent_question"]),
    decisionSha256: digest,
    haltEventId: id.nullable(),
  })
  .strict();

export const agentCheckpointEnvelopeSchema = z.union([
  agentPermissionEnvelopeSchema.extend({
    kind: z.literal("permission").default("permission"),
  }),
  agentPauseEnvelopeSchema,
]);

export const agentPermissionResumeSchema = z
  .object({
    version: z.literal(1),
    kind: z.enum(["result", "continue"]),
    assignmentId: id,
    turnId: id,
    sourceCommandId: id,
    sourceRequestSha256: digest,
    sourceTerminalEvidenceSha256: digest,
    // Null for a park the host performed itself (ADR-180): no command exists,
    // and the session's terminal event is the checkpoint witness instead.
    checkpointCommandId: id.nullable(),
    inputCommandId: id.nullable(),
    resumeSessionId: id,
    optionId: id,
    pause: pauseProofSchema.optional(),
    reissuedHitlRequestId: id.optional(),
    applied: z.literal(true).optional(),
  })
  .strict();

export type AgentPermissionResume = z.infer<typeof agentPermissionResumeSchema>;
export type Source = Readonly<{
  hitl: HitlRequest;
  response: Record<string, unknown> & { optionId: string };
  command: ExecutionCommand;
  turn: AgentTurn;
  prior: ExecutionAssignment;
  incarnation: RunSessionIncarnation & { acpSessionId: string };
  checkpoint: ExecutionCommand | null;
  input: ExecutionCommand | null;
  kind: "result" | "continue" | "rejected";
  pause?: z.infer<typeof pauseProofSchema>;
}>;
export type Readiness =
  | Readonly<{ kind: "pending"; reason: string }>
  | Readonly<{ kind: "suppressed"; reason: string }>
  | Readonly<{ kind: "ready"; source: Source }>
  | null;

export function checkInputReceipt(
  command: ExecutionCommand,
  receipt: CommandReceipt,
): void {
  if (
    receipt.commandId !== command.id ||
    receipt.runId !== command.runId ||
    receipt.kind !== "session.input" ||
    receipt.assignmentEpoch !== command.assignmentEpoch
  )
    throw new PromptOwnerInvariantError("agent_permission_receipt_identity");
}

export function checkInput(
  source: z.infer<typeof agentPermissionEnvelopeSchema>,
  response: Record<string, unknown>,
  command: ExecutionCommand,
  input: ExecutionCommand,
): void {
  const payload = {
    kind: "permission",
    action: "select",
    requestId: source.requestId,
    optionId: response.optionId,
  };

  if (
    input.kind !== "session.input" ||
    input.runId !== command.runId ||
    input.executionAssignmentId !== command.executionAssignmentId ||
    input.assignmentEpoch !== command.assignmentEpoch ||
    input.executionHostId !== command.executionHostId ||
    input.targetSessionId !== command.targetSessionId ||
    !matchesStoredFollowUpPayload(input.payload, payload) ||
    canonicalCommandJson(response._delivery) !==
      canonicalCommandJson({
        commandId: input.id,
        hostSessionId: command.targetSessionId,
        payload,
      })
  )
    throw new PromptOwnerInvariantError(
      "agent_permission_resume_input_identity",
    );
}

export async function readCheckpointSource(
  db: Db,
  hitl: HitlRequest,
): Promise<Exclude<Readiness, null>> {
  const parsed = agentCheckpointEnvelopeSchema.safeParse(hitl.schema);
  const response = hitl.response as Record<string, unknown> | null;

  if (!parsed.success)
    throw new PromptOwnerInvariantError("agent_permission_resume_source_shape");
  const source = parsed.data;
  const choice =
    source.kind === "agent_question" && hitl.respondedAt
      ? "answered"
      : response?.optionId;

  if (!response || typeof choice !== "string")
    return { kind: "pending", reason: "choice_missing" };

  if (
    source.kind === "agent_question" &&
    hitl.assignedQuestionVersion !== null &&
    !isAssignedQuestionResumable(hitl)
  ) {
    return {
      kind: "suppressed",
      reason:
        hitl.chosenDisposition === "new_attempt"
          ? "disposition_new_attempt"
          : "disposition_record_only",
    };
  }

  const isPause = source.kind !== "permission";

  if (
    source.kind !== hitl.kind ||
    (isPause
      ? !hitl.respondedAt ||
        choice !==
          (source.kind === "agent_question"
            ? "answered"
            : source.kind === "hook_trip"
              ? "resume"
              : "raise")
      : !source.options.some((option) => option.optionId === choice))
  )
    throw new PromptOwnerInvariantError("agent_permission_resume_choice");
  const [command] = await db
    .select()
    .from(executionCommands)
    .where(eq(executionCommands.id, source.agentPrompt.commandId));
  const [turn] = await db
    .select()
    .from(agentTurns)
    .where(eq(agentTurns.id, source.agentPrompt.turnId));
  const [prior] = await db
    .select()
    .from(executionAssignments)
    .where(eq(executionAssignments.id, source.agentPrompt.assignmentId));
  const [incarnation] = await db
    .select()
    .from(runSessionIncarnations)
    .where(eq(runSessionIncarnations.id, source.agentPrompt.incarnationId));
  const ref = command?.ownerRef;

  if (
    !command ||
    command.kind !== "session.prompt" ||
    command.ownerKind !== "agent_turn" ||
    !ref ||
    !("turnId" in ref) ||
    !("promptOrdinal" in ref) ||
    ref.runId !== hitl.runId ||
    ref.turnId !== source.agentPrompt.turnId ||
    ref.promptOrdinal !== source.agentPrompt.promptOrdinal ||
    ref.assignmentId !== prior?.id ||
    ref.incarnationId !== incarnation?.id ||
    command.runId !== hitl.runId ||
    command.executionAssignmentId !== prior?.id ||
    command.targetSessionId !== source.supervisorSessionId ||
    !turn ||
    turn.runId !== hitl.runId ||
    turn.commandId !== command.id ||
    turn.ordinal !== ref.promptOrdinal ||
    turn.variant !== ref.variant ||
    turn.executionAssignmentId !== prior?.id ||
    turn.incarnationId !== incarnation?.id ||
    turn.runSessionId !== ref.runSessionId ||
    !prior ||
    prior.runId !== hitl.runId ||
    prior.epoch !== ref.assignmentEpoch ||
    prior.epoch !== command.assignmentEpoch ||
    prior.epoch !== turn.assignmentEpoch ||
    prior.executionHostId !== command.executionHostId ||
    !incarnation?.acpSessionId ||
    incarnation.executionAssignmentId !== prior.id ||
    incarnation.assignmentEpoch !== prior.epoch ||
    incarnation.executionHostId !== prior.executionHostId ||
    incarnation.hostSessionId !== command.targetSessionId ||
    incarnation.runSessionId !== ref.runSessionId
  )
    throw new PromptOwnerInvariantError("agent_permission_checkpoint_source");
  if (
    !(prior.state === "released" && prior.releasedReason === "checkpointed") &&
    !(isPause && prior.state === "active")
  )
    return { kind: "pending", reason: "assignment_not_checkpointed" };
  if (!isPermissionResultCommand(command))
    return { kind: "pending", reason: "source_not_settled" };
  const checkpoints = await db
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, hitl.runId),
        eq(executionCommands.executionAssignmentId, prior.id),
        eq(executionCommands.targetSessionId, source.supervisorSessionId),
        eq(executionCommands.kind, "session.checkpoint"),
      ),
    )
    .orderBy(asc(executionCommands.createdAt), asc(executionCommands.id));
  // ADR-180: a park the HOST performed itself mints no command at all, so the
  // grant may name none and the session's terminal event is the witness. A
  // command still in flight is waited for — it settles into a confirmed
  // checkpoint or a refusal. Which witness ORDERS the prompt is decided by
  // `permissionCheckpointOrder` (a mere acknowledgement of an already-parked
  // session yields to the terminal event there).
  const checkpoint =
    checkpoints.find(
      (row) =>
        row.state === "succeeded" &&
        row.result?.sessionId === source.supervisorSessionId,
    ) ?? null;

  if (
    !checkpoint &&
    checkpoints.some(
      (row) =>
        !(TERMINAL_COMMAND_STATES as readonly string[]).includes(row.state),
    )
  )
    return { kind: "pending", reason: "checkpoint_not_confirmed" };
  if (
    checkpoint &&
    (checkpoint.executionHostId !== prior.executionHostId ||
      checkpoint.assignmentEpoch !== prior.epoch)
  )
    throw new PromptOwnerInvariantError("agent_permission_checkpoint_identity");
  const resolved = await permissionCheckpointOrder(db, command, checkpoint);

  if (resolved === "unproven")
    return {
      kind: "pending",
      reason: checkpoint
        ? "checkpoint_order_unproven"
        : "checkpoint_not_confirmed",
    };
  const halt =
    source.kind === "hook_trip" ? await findAgentPromptHalt(db, command) : null;

  if (
    source.kind === "hook_trip" &&
    (!halt || halt.rule !== (hitl.schema as Record<string, unknown>).rule)
  )
    return { kind: "pending", reason: "hook_halt_unproven" };
  const decision = Object.fromEntries(
    Object.entries(response).filter(
      ([key]) => key !== "_agentResume" && key !== "_audit",
    ),
  );
  const pause = isPause
    ? {
        kind: source.kind,
        decisionSha256: createHash("sha256")
          .update(canonicalCommandJson(decision))
          .digest("hex"),
        haltEventId: halt?.id ?? null,
      }
    : undefined;
  let input: ExecutionCommand | null = null;

  if (source.kind !== "agent_question" && response._delivery !== undefined) {
    if (source.kind !== "permission")
      throw new PromptOwnerInvariantError("agent_pause_unexpected_input");
    const delivery = response._delivery as Record<string, unknown>;

    if (!delivery || typeof delivery.commandId !== "string")
      throw new PromptOwnerInvariantError("agent_permission_delivery_intent");
    const [row] = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, delivery.commandId));

    if (!row)
      throw new PromptOwnerInvariantError(
        "agent_permission_resume_input_missing",
      );
    checkInput(source, response, command, row);
    // ADR-180: a delivery the host REFUSED outright never reached a deferred.
    // Nothing was delivered, so the source reads as undelivered and the grant
    // carries the answer to the resumed session's reissued request.
    if (!isRefusedPermissionDelivery(row)) {
      if (!row.receiptEvidence)
        return { kind: "pending", reason: "input_receipt_missing" };
      checkInputReceipt(row, row.receiptEvidence);
      if (
        !isRejectedPermissionInputReceipt(row.receiptEvidence) &&
        (row.state !== "succeeded" ||
          row.receiptEvidence.phase !== "completed" ||
          row.receiptEvidence.httpStatus !== 200 ||
          row.receiptEvidence.body.ok !== true)
      )
        return { kind: "pending", reason: "input_not_confirmed" };
      if (
        isRejectedPermissionInputReceipt(row.receiptEvidence) &&
        row.state !== "failed"
      )
        return { kind: "pending", reason: "input_rejection_unsettled" };
      input = row;
    }
  }

  return {
    kind: "ready",
    source: {
      hitl,
      response: { ...response, optionId: choice },
      command,
      turn,
      prior,
      incarnation: { ...incarnation, acpSessionId: incarnation.acpSessionId },
      checkpoint,
      input,
      ...(pause ? { pause } : {}),
      kind:
        input?.receiptEvidence &&
        isRejectedPermissionInputReceipt(input.receiptEvidence)
          ? "rejected"
          : source.kind === "agent_question" ||
              (source.kind === "permission" && input === null)
            ? "continue"
            : (resolved.order === "after_checkpoint" || halt !== null) &&
                isPermissionCheckpointInterruption(command)
              ? "continue"
              : "result",
    },
  };
}

/** Recheck the same immutable evidence at dispatch/application, after the
 * original request has been acknowledged or its successor has started.
 */
export async function assertAgentPermissionResumeSource(
  db: Db,
  hitl: HitlRequest,
  assignment: ExecutionAssignment,
): Promise<Source> {
  const response = hitl.response as Record<string, unknown> | null;
  const parsed = agentPermissionResumeSchema.safeParse(response?._agentResume);

  if (!parsed.success)
    throw new PromptOwnerInvariantError("agent_permission_resume_grant_shape");
  const grant = parsed.data;
  const ready = await readCheckpointSource(db, hitl);

  if (ready.kind !== "ready")
    throw new PromptOwnerInvariantError(
      "agent_permission_resume_evidence_changed",
    );
  const source = ready.source;

  if (
    grant.assignmentId !== assignment.id ||
    assignment.runId !== hitl.runId ||
    assignment.executionHostId !== source.prior.executionHostId ||
    assignment.epoch <= source.prior.epoch ||
    grant.kind !== source.kind ||
    grant.sourceCommandId !== source.command.id ||
    grant.sourceRequestSha256 !== source.command.requestSha256 ||
    grant.sourceTerminalEvidenceSha256 !==
      source.command.terminalEvidenceSha256 ||
    grant.checkpointCommandId !== (source.checkpoint?.id ?? null) ||
    grant.inputCommandId !== (source.input?.id ?? null) ||
    grant.resumeSessionId !== source.incarnation.acpSessionId ||
    grant.optionId !== source.response.optionId ||
    source.prior.state !== "released" ||
    source.prior.releasedReason !== "checkpointed" ||
    canonicalCommandJson(grant.pause ?? null) !==
      canonicalCommandJson(source.pause ?? null)
  )
    throw new PromptOwnerInvariantError(
      "agent_permission_resume_grant_identity",
    );

  return source;
}

export async function assertAgentResumeTurn(
  db: Db,
  turn: AgentTurn,
  assignment: ExecutionAssignment,
): Promise<void> {
  if (turn.variant !== "resume") return;
  const grants = await db
    .select()
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.runId, turn.runId),
        sql`${hitlRequests.response}->'_agentResume'->>'turnId' = ${turn.id}`,
      ),
    );

  if (grants.length === 0) {
    // ADR-182: the repeated input is the previous OWNED turn — a steer between
    // it and this resume rode that turn and is never a source.
    const [previous] = await db
      .select()
      .from(agentTurns)
      .where(
        and(
          eq(agentTurns.runId, turn.runId),
          lt(agentTurns.ordinal, turn.ordinal),
          inArray(agentTurns.variant, [...OWNED_TURN_VARIANTS]),
        ),
      )
      .orderBy(desc(agentTurns.ordinal))
      .limit(1);
    const [prior] = previous?.executionAssignmentId
      ? await db
          .select()
          .from(executionAssignments)
          .where(eq(executionAssignments.id, previous.executionAssignmentId))
      : [];

    if (
      !previous ||
      previous.state !== "applied" ||
      previous.prompt !== turn.prompt ||
      !prior ||
      prior.state !== "released" ||
      prior.releasedReason !== "parked" ||
      prior.executionHostId !== assignment.executionHostId ||
      prior.epoch >= assignment.epoch
    )
      throw new PromptOwnerInvariantError(
        "agent_resume_original_source_missing",
      );

    return;
  }
  const sources: Source[] = [];

  for (const hitl of grants)
    sources.push(await assertAgentPermissionResumeSource(db, hitl, assignment));
  const question = sources.find(
    (source) => source.pause?.kind === "agent_question",
  );
  const [run] = question
    ? await db
        .select({
          agentKind: runs.agentKind,
          resultContract: runs.resultContract,
        })
        .from(runs)
        .where(eq(runs.id, turn.runId))
    : [];
  const expected =
    question && run
      ? question.hitl.assignedQuestionVersion !== null
        ? assignedAgentHumanAnswerPrompt(
            run,
            question.turn.prompt,
            question.hitl,
          )
        : operationalHumanAnswerPrompt(
            run,
            question.turn.prompt,
            question.hitl.response,
          )
      : sources[0].turn.prompt;

  for (const source of sources) {
    if (
      source.kind !== "continue" ||
      source.turn.state !== "superseded" ||
      turn.runId !== assignment.runId ||
      turn.executionAssignmentId !== assignment.id ||
      turn.assignmentEpoch !== assignment.epoch ||
      turn.runSessionId !== source.turn.runSessionId ||
      source.turn.prompt !== sources[0].turn.prompt ||
      turn.prompt !== expected
    )
      throw new PromptOwnerInvariantError(
        "agent_permission_resume_turn_identity",
      );
  }
}

/** The frozen create must resume the ACP handle named by the source proof. */
export async function assertAgentResumeCreateRequest(
  db: Db,
  runId: string,
  turnId: string,
  payload: Readonly<{ resumeSessionId?: unknown }>,
): Promise<void> {
  const grants = await db
    .select()
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.runId, runId),
        isNull(hitlRequests.supersededAt),
        sql`${hitlRequests.response}->'_agentResume'->>'turnId' = ${turnId}`,
      ),
    );

  if (grants.length === 0) return;
  for (const hitl of grants) {
    const grant = agentPermissionResumeSchema.safeParse(
      (hitl.response as Record<string, unknown> | null)?._agentResume,
    );

    if (
      !grant.success ||
      grant.data.kind !== "continue" ||
      payload.resumeSessionId !== grant.data.resumeSessionId
    )
      throw new PromptOwnerInvariantError(
        "agent_permission_create_resume_identity",
      );
  }
}
