import "server-only";

import type { Db } from "./db";
import type { CommandKind } from "./types";
import type { ExecutionCommand } from "@/lib/db/schema";

import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { IsolationBindingSchema } from "../../../runtime/execution-isolation";
import { canonicalCommandJson } from "../../../runtime/command-json";
import { deterministicRuntimeObjectId } from "../../../runtime/runtime-object-identity";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { conversationWorkspacePayload } from "./conversation-host-isolation";

import {
  isConversationPromptOwner,
  PromptOwnerSchema,
  type PromptOwner,
} from "./prompt-owner-contract";
import { PromptOwnerInvariantError } from "./prompt-owner-errors";

import {
  executionCommands,
  executionAssignments,
  executionHosts,
  executionIsolationBindings,
  runSessionIncarnations,
  runSessions,
  runs,
  workspaces,
  projectAgentConversationTurns as turns,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";

const privatePrompt = z.strictObject({
  stepId: z.literal("agent"),
  prompt: z.string().min(1),
  isolationBinding: IsolationBindingSchema,
});

const sharedOnly = new Set<CommandKind>([
  "session.input",
  "session.steer",
  "session.checkpoint",
  "mcp.prepare",
]);

type ScopedCommand = Readonly<{
  runId: string;
  kind: CommandKind;
  assignmentEpoch: number;
  targetSessionId?: string | null;
  payload: unknown;
}>;

/** The workspace protocol publishes its manifest as a runtime object even
 * when the file list is empty. A private Run can own only those exact bytes.
 */
async function permitsScopedCommand(
  db: Db,
  input: ScopedCommand,
): Promise<boolean> {
  const { runId, kind, assignmentEpoch } = input;

  if (sharedOnly.has(kind))
    return (await conversationOfRun(db, runId)) === null;
  if (kind !== "runtime_object.reserve" && kind !== "runtime_object.upload")
    return true;
  if ((await conversationOfRun(db, runId)) === null) return true;
  const { inputDigest } = conversationWorkspacePayload(runId);
  const manifest = { version: 1, workspaceInputDigest: inputDigest, files: [] };
  const sha256 = workspaceEvidenceDigest(manifest);
  const objectId = deterministicRuntimeObjectId({
    runId,
    sourceKey: `workspace-input:${assignmentEpoch}:manifest`,
    sha256,
  });
  const shape = {
    objectId: z.literal(objectId),
    sha256: z.literal(sha256),
    sizeBytes: z.literal(Buffer.byteLength(canonicalCommandJson(manifest))),
    generation: z.literal(1),
  };
  const schema =
    kind === "runtime_object.upload"
      ? z.strictObject(shape)
      : z.strictObject({
          ...shape,
          kind: z.literal("capability_profile"),
          logicalName: z.literal("workspace-inputs.json"),
          retentionClass: z.literal("run"),
          mimeType: z.literal("application/json"),
          expiresAt: z.undefined().optional(),
        });

  if (
    input.targetSessionId !== objectId ||
    !schema.safeParse(input.payload).success
  )
    return false;
  const [current] = await db
    .select({ id: runs.id })
    .from(runs)
    .innerJoin(
      executionAssignments,
      eq(executionAssignments.id, runs.executionAssignmentId),
    )
    .innerJoin(
      workspaces,
      eq(workspaces.preparationAssignmentId, executionAssignments.id),
    )
    .innerJoin(turns, eq(turns.runId, runs.id))
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.status, "Pending"),
        eq(executionAssignments.epoch, assignmentEpoch),
        eq(executionAssignments.state, "active"),
        eq(workspaces.workspaceInputDigest, inputDigest),
        eq(turns.disposition, "queued"),
        isNull(turns.stopRequestedAt),
        isNull(workspaces.removedAt),
        sql`${turns.queueDeadlineAt}>clock_timestamp()`,
      ),
    );

  return !!current;
}

/** Ownership is immutable, including after the private thread is detached. */
export async function conversationOfRun(
  db: Db,
  runId: string,
): Promise<string | null> {
  const [run] = await db
    .select({ conversationId: runs.agentConversationId })
    .from(runs)
    .where(eq(runs.id, runId));

  if (!run) throw new PromptOwnerInvariantError("command_run_missing");

  return run.conversationId;
}

export async function assertScopedCommand(
  db: Db,
  input: ScopedCommand,
): Promise<void> {
  if (!(await permitsScopedCommand(db, input)))
    throw new MaisterError(
      "PRECONDITION",
      "Command unavailable in a private conversation",
      {
        details: {
          reason: "conversation_command_forbidden",
          transport: "not_sent",
        },
      },
    );
}

/** Read the immutable create witness also during late acknowledgement.
 * Retirement can make the incarnation inactive without changing who owned it.
 */
async function privateCreateWitness(
  db: Db,
  owner: PromptOwner,
  target: string,
  hostId: string,
  conversationId: string,
) {
  const ref = owner.ref;
  const [created] = await db
    .select({
      owner: executionCommands.createIntent,
      createCommandId: executionCommands.id,
      executionId: executionIsolationBindings.executionId,
      policyDigest: executionIsolationBindings.policyDigest,
    })
    .from(executionIsolationBindings)
    .innerJoin(
      executionCommands,
      eq(executionCommands.id, executionIsolationBindings.commandId),
    )
    .innerJoin(
      executionHosts,
      eq(executionHosts.id, executionIsolationBindings.executionHostId),
    )
    .innerJoin(
      runSessionIncarnations,
      eq(runSessionIncarnations.id, executionIsolationBindings.incarnationId),
    )
    .innerJoin(
      runSessions,
      eq(runSessions.id, runSessionIncarnations.runSessionId),
    )
    .where(
      and(
        eq(executionHosts.kind, "local_direct"),
        eq(executionIsolationBindings.ownerKind, "acp_session"),
        eq(executionIsolationBindings.runId, ref.runId),
        eq(executionIsolationBindings.assignmentId, ref.assignmentId),
        eq(executionIsolationBindings.assignmentEpoch, ref.assignmentEpoch),
        eq(executionIsolationBindings.executionHostId, hostId),
        eq(executionIsolationBindings.incarnationId, ref.incarnationId),
        eq(executionCommands.kind, "session.create"),
        eq(executionCommands.state, "succeeded"),
        eq(runSessionIncarnations.hostSessionId, target),
        eq(runSessionIncarnations.origin, "native"),
        eq(runSessions.sessionName, "default"),
        eq(runSessions.id, ref.runSessionId),
        eq(runSessions.runId, ref.runId),
      ),
    );
  const intent = created?.owner;

  if (
    intent?.owner.variant !== "project_agent_conversation" ||
    intent.owner.conversationId !== conversationId ||
    intent.owner.turnRunId !== ref.runId ||
    intent.owner.promptOrdinal !== 0 ||
    intent.sessionFallback
  )
    throw new PromptOwnerInvariantError("conversation_create_owner");

  return created;
}

export async function assertConversationPrompt(
  db: Db,
  input: {
    conversationId: string;
    owner: PromptOwner;
    key: string | null;
    hostId: string;
    target: string;
    payload: unknown;
  },
): Promise<void> {
  const parsed = privatePrompt.safeParse(input.payload);

  if (!parsed.success || !isConversationPromptOwner(input.owner, input.key))
    throw new PromptOwnerInvariantError("conversation_prompt_owner");
  const binding = parsed.data.isolationBinding;
  const witness = await privateCreateWitness(
    db,
    input.owner,
    input.target,
    input.hostId,
    input.conversationId,
  );

  if (
    witness.createCommandId !== binding.createCommandId ||
    witness.executionId !== binding.executionId ||
    witness.policyDigest !== binding.policyDigest
  )
    throw new PromptOwnerInvariantError("conversation_prompt_binding");
  const { assertConversationPromptCurrent } =
    await import("@/lib/agent-conversations/prompt-authority");

  await assertConversationPromptCurrent(
    db,
    input.owner.ref.runId,
    parsed.data.prompt,
  );
}

/** Validate the durable identity even after access loss. This authorizes
 * receipt lookup and private settlement only, never an additional effect.
 */
export async function isPrivatePromptReceipt(
  db: Db,
  command: ExecutionCommand,
): Promise<boolean> {
  const conversationId = await conversationOfRun(db, command.runId);

  if (conversationId === null) return false;
  const parsed = PromptOwnerSchema.safeParse({
    kind: command.ownerKind,
    ref: command.ownerRef,
  });

  if (
    command.kind !== "session.prompt" ||
    !parsed.success ||
    !isConversationPromptOwner(parsed.data, command.logicalOperationKey) ||
    parsed.data.ref.runId !== command.runId ||
    parsed.data.ref.assignmentId !== command.executionAssignmentId ||
    parsed.data.ref.assignmentEpoch !== command.assignmentEpoch ||
    !command.targetSessionId
  )
    throw new PromptOwnerInvariantError("conversation_prompt_owner");
  await privateCreateWitness(
    db,
    parsed.data,
    command.targetSessionId,
    command.executionHostId,
    conversationId,
  );

  return true;
}

export async function admitsConversationCommand(
  db: Db,
  command: ExecutionCommand,
  payload: unknown,
): Promise<boolean> {
  if (command.kind !== "session.prompt")
    return permitsScopedCommand(db, { ...command, payload });
  const conversationId = await conversationOfRun(db, command.runId);

  if (conversationId === null) return true;
  const owner = PromptOwnerSchema.safeParse({
    kind: command.ownerKind,
    ref: command.ownerRef,
  });

  if (
    !owner.success ||
    !command.targetSessionId ||
    owner.data.ref.runId !== command.runId ||
    owner.data.ref.assignmentId !== command.executionAssignmentId ||
    owner.data.ref.assignmentEpoch !== command.assignmentEpoch
  )
    return false;
  try {
    await assertConversationPrompt(db, {
      conversationId,
      owner: owner.data,
      key: command.logicalOperationKey,
      target: command.targetSessionId,
      hostId: command.executionHostId,
      payload,
    });
    return true;
  } catch (error) {
    if (
      isMaisterError(error) &&
      ["PRECONDITION", "UNAUTHORIZED", "CONFLICT"].includes(error.code)
    )
      return false;
    throw error;
  }
}
