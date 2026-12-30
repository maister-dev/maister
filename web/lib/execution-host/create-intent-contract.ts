import "server-only";

import type { ExecutionCommand } from "@/lib/db/schema";
import type { CreateSessionPayload } from "./contracts";
import type { CommandEnvelope } from "./types";
import type { OwnedCreateContinuation } from "./create-continuation";
import type { SessionCreateOwner } from "./create-owner-contract";

import { createHash } from "node:crypto";

import { z } from "zod";

import { canonicalCommandJson } from "../../../runtime/command-json";
import { ConversationSessionSchema, isConversationIsolation } from "../../../runtime/conversation-session";
import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import { IsolationPolicyError } from "../../../runtime/isolation-access-policy";

import { OwnedCreateContinuationSchema } from "./create-continuation";
import { SessionCreateOwnerSchema } from "./create-owner-contract";
import { redactPayload } from "./redact";

import { MaisterError } from "@/lib/errors";

const id = z.string().min(1).max(128);

const sessionIsolation = z.unknown().transform((value, context) => {
  try {
    const intent = parseIsolationIntent(value);
    if (intent.owner.kind === "acp_session") return { ...intent, owner: intent.owner };
  } catch (error) {
    if (!(error instanceof z.ZodError || error instanceof IsolationPolicyError)) throw error;
  }
  context.addIssue({ code: "custom", message: "Invalid session isolation intent" });
  return z.NEVER;
});

export const CreateIntentSchema = z
  .object({
    version: z.literal(1),
    owner: SessionCreateOwnerSchema,
    operationKey: z.string().min(1).max(256),
    generation: z.number().int().nonnegative(),
    supersedesCommandId: id.nullable(),
    sessionFallback: z.boolean(),
    requestCanonicalJson: z.string().min(1),
    requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
    continuation: OwnedCreateContinuationSchema.optional(),
    isolationIntent: sessionIsolation.optional(),
  })
  .strict()
  .superRefine((intent, ctx) => {
    const variant = intent.owner.variant;
    const kind = intent.continuation?.kind;
    const valid =
      variant === "scratch"
        ? kind === "initial" || kind === "recovery"
        : variant === "package_scratch"
          ? kind === "package_initial" || kind === "package_recovery"
          : variant === "sync_resolver"
            ? kind === "sync_resolver"
            : intent.continuation === undefined;

    if (!valid)
      ctx.addIssue({
        code: "custom",
        message: "create continuation does not match its owner",
        path: ["continuation"],
      });
  });

export type SessionCreateIntent = z.infer<typeof CreateIntentSchema>;

function assertIsolationRequest(
  intent: SessionCreateIntent,
  envelope: CommandEnvelope<CreateSessionPayload>,
): void {
  const protection = intent.isolationIntent;
  const wire = envelope.payload?.isolationIntent;
  if (intent.owner.variant === "project_agent_conversation") {
    if (
      !protection ||
      !wire ||
      !isConversationIsolation(protection) ||
      intent.generation !== 0 ||
      intent.sessionFallback ||
      intent.supersedesCommandId !== null ||
      envelope.payload.stepId !== "agent"
    )
      throw createIntentError("create_isolation_binding");
    const { isolationIntent: _isolation, ...payload } = envelope.payload;
    if (!ConversationSessionSchema.safeParse(payload).success)
      throw createIntentError("create_isolation_binding");
  } else if (envelope.payload?.purpose !== undefined) {
    throw createIntentError("create_request_binding");
  }
  if (!protection && wire === undefined) return;
  if (
    !protection || !wire ||
    canonicalCommandJson(protection) !== canonicalCommandJson(wire) ||
    protection.owner.commandId !== envelope.command.id ||
    protection.owner.runId !== envelope.fence.runId ||
    protection.owner.assignmentId !== envelope.fence.assignmentId ||
    protection.owner.assignmentEpoch !== envelope.fence.assignmentEpoch ||
    protection.target.hostKey !== envelope.fence.hostKey ||
    protection.target.workspace?.id !== envelope.payload.executionWorkspaceId ||
    protection.owner.slot !== envelope.payload.sessionName
  ) throw createIntentError("create_isolation_binding");
}

export function createIntentError(invariant: string): MaisterError {
  return new MaisterError(
    "CONFLICT",
    "session creation intent failed validation",
    {
      details: { reason: "command_invariant_conflict", invariant },
    },
  );
}

export function createOperationKey(owner: SessionCreateOwner): string {
  if (owner.variant === "consensus_verifier")
    return `consensus-create:verifier:${owner.verdictId}`;
  if (owner.variant === "consensus_synthesis")
    return `consensus-create:synthesis:${owner.synthesisId}`;
  if (owner.variant === "scratch" || owner.variant === "package_scratch")
    return `${owner.variant}-create:${owner.turnId}:${owner.promptOrdinal}`;
  if (owner.variant === "gate_chat") return `gate-chat-create:${owner.turnId}`;
  if (owner.variant === "sync_resolver")
    return `sync-resolver-create:${owner.syncAttemptId}:${owner.promptOrdinal}`;
  if (owner.variant === "flow_resume" || owner.variant === "scratch_resume")
    return `${owner.variant}-create:${owner.sourceIncarnationId}`;
  if (owner.variant === "agent")
    return `agent-create:${owner.turnId}:${owner.promptOrdinal}`;
  if (owner.variant === "librarian")
    return `librarian-create:${owner.turnId}:${owner.promptOrdinal}`;
  if (owner.variant === "space_discussion")
    return `space-discussion-create:${owner.turnId}:${owner.promptOrdinal}`;
  if (owner.variant === "project_agent_conversation")
    return `project-agent-conversation-create:${owner.turnRunId}:${owner.promptOrdinal}`;

  return owner.variant === "node"
    ? `flow-create:node:${owner.nodeAttemptId}:${owner.promptOrdinal}`
    : `flow-create:${owner.variant}:${owner.evaluationId}`;
}

function assertTurnRun(owner: SessionCreateOwner, runId: string): void {
  if (
    owner.variant === "project_agent_conversation" &&
    owner.turnRunId !== runId
  )
    throw createIntentError("create_request_binding");
}

export function storeCreateIntent(input: {
  owner: SessionCreateOwner;
  generation: number;
  supersedesCommandId: string | null;
  sessionFallback: boolean;
  envelope: CommandEnvelope<CreateSessionPayload>;
  continuation?: OwnedCreateContinuation;
}): SessionCreateIntent {
  // The typed caller constructs the private payload before transport. JSON
  // wire normalization removes optional undefined fields only once.
  const requestCanonicalJson = canonicalCommandJson(
    JSON.parse(JSON.stringify(input.envelope)),
  );
  const parsed = CreateIntentSchema.safeParse({
    version: 1,
    owner: input.owner,
    operationKey: createOperationKey(input.owner),
    generation: input.generation,
    supersedesCommandId: input.supersedesCommandId,
    sessionFallback: input.sessionFallback,
    requestCanonicalJson,
    requestSha256: createHash("sha256")
      .update(requestCanonicalJson)
      .digest("hex"),
    ...(input.continuation ? { continuation: input.continuation } : {}),
    ...(input.envelope.payload.isolationIntent !== undefined
      ? { isolationIntent: input.envelope.payload.isolationIntent } : {}),
  });

  if (!parsed.success) throw createIntentError("create_intent_shape");
  assertTurnRun(parsed.data.owner, input.envelope.fence.runId);
  assertIsolationRequest(parsed.data, input.envelope);

  return parsed.data;
}

export function readCreateIntent(
  row: Pick<ExecutionCommand,
    "id" | "kind" | "createdAt" | "runId" | "executionAssignmentId" |
    "assignmentEpoch" | "payload" | "createIntent">,
  hostKey: string,
): {
  intent: SessionCreateIntent;
  envelope: CommandEnvelope<CreateSessionPayload>;
} {
  const parsed = CreateIntentSchema.safeParse(row.createIntent);

  if (!parsed.success) throw createIntentError("create_intent_shape");
  const intent = parsed.data;

  assertTurnRun(intent.owner, row.runId);
  if (
    createHash("sha256").update(intent.requestCanonicalJson).digest("hex") !==
    intent.requestSha256
  )
    throw createIntentError("create_request_digest");
  let envelope: CommandEnvelope<CreateSessionPayload>;

  try {
    envelope = JSON.parse(
      intent.requestCanonicalJson,
    ) as CommandEnvelope<CreateSessionPayload>;
  } catch (error) {
    if (error instanceof SyntaxError)
      throw createIntentError("create_request_json");
    throw error;
  }
  if (
    canonicalCommandJson(envelope) !== intent.requestCanonicalJson ||
    intent.operationKey !== createOperationKey(intent.owner) ||
    row.kind !== "session.create" ||
    envelope?.command?.id !== row.id ||
    envelope.command.kind !== row.kind ||
    envelope.command.issuedAt !== row.createdAt.toISOString() ||
    envelope.fence?.runId !== row.runId ||
    envelope.fence.hostKey !== hostKey ||
    envelope.fence.assignmentId !== row.executionAssignmentId ||
    envelope.fence.assignmentEpoch !== row.assignmentEpoch ||
    (envelope.payload?.nodeAttemptId ?? null) !==
      ("nodeAttemptId" in intent.owner ? intent.owner.nodeAttemptId : null) ||
    canonicalCommandJson(redactPayload("session.create", envelope.payload)) !==
      canonicalCommandJson(row.payload)
  )
    throw createIntentError("create_request_binding");

  assertIsolationRequest(intent, envelope);
  return { intent, envelope };
}
