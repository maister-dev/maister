import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { BoundClient } from "@/lib/execution-host/client";
import type { PromptOwnerAdmission } from "@/lib/execution-host/ledger";
import type { SendPromptInput } from "@/lib/execution-host";
import type { ScratchPromptOwner } from "./prompt-owner";
import type { SQL } from "drizzle-orm";

import { and, eq, ne, notInArray, or, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { canonicalCommandJson } from "../../../runtime/command-json";

import { admitScratchPrompt, scratchPromptOperationKey } from "./prompt-owner";
import { readScratchQuestionMediaForPrompt } from "./question-media-delivery";
import { recordScratchTurnCheckpoint } from "./turn-checkpoint";
import { lockScratchRunRows } from "./turn-completion";

import {
  formatMemoryAuthoringContext,
  readMemoryAuthoringSettings,
} from "@/lib/memory-authoring/settings";
import { retainRunMemoryAuthoringInTransaction } from "@/lib/memory-authoring/run-context";
import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { unavailableKnowledgeReference } from "@/lib/brain/knowledge-restrictions";
import { executionCommands, runMessages, scratchRuns } from "@/lib/db/schema";
import { PromptPayloadSchema } from "@/lib/execution-host/command-request";
import { ScratchPromptOwnerSchema } from "@/lib/execution-host/prompt-owner-contract";
import { PromptOwnerInvariantError } from "@/lib/execution-host/prompt-owner-errors";
import { MaisterError } from "@/lib/errors";
import {
  lockCurrentSessionAssignment,
  staleSessionBinding,
} from "@/lib/execution-host/session-binding";

const PromptIntentSchema = z
  .object({
    version: z.literal(1),
    owner: ScratchPromptOwnerSchema,
    logicalOperationKey: z.string().min(1).max(256),
    hostSessionId: z.string().min(1).max(128),
    sourceMessageId: z.string().min(1).max(128).nullable(),
    payload: PromptPayloadSchema,
  })
  .strict();

export type ScratchPromptIntent = z.infer<typeof PromptIntentSchema>;

/** Private, immutable admission data; never expose it in a DTO or log. */
export function readScratchPromptIntent(value: unknown): ScratchPromptIntent {
  const parsed = PromptIntentSchema.safeParse(value);

  if (!parsed.success)
    throw new PromptOwnerInvariantError("scratch_intent_shape");
  const intent = parsed.data;
  const ref = intent.owner.ref;

  if (
    intent.logicalOperationKey !==
      `scratch_message:${ref.variant}:${ref.turnId}:${ref.promptOrdinal}` ||
    ref.scratchRunId !== ref.runId ||
    ("messageId" in ref
      ? ref.turnId !== ref.messageId || intent.sourceMessageId !== ref.messageId
      : ref.turnId !== ref.assignmentId || ref.promptOrdinal !== 0)
  )
    throw new PromptOwnerInvariantError("scratch_intent_identity");

  return intent;
}

export function scratchOwnerFromIntent(
  intent: ScratchPromptIntent,
): ScratchPromptOwner {
  const ref = intent.owner.ref;

  switch (ref.variant) {
    case "initial":
    case "recovery":
      return { variant: ref.variant };
    case "message":
      return {
        variant: ref.variant,
        messageId: ref.messageId,
        sequence: ref.promptOrdinal,
      };
    case "package_initial":
    case "package_recovery":
      return {
        variant: ref.variant,
        localPackageId: ref.localPackageId,
        postprocessActionId: ref.postprocessActionId,
        lockGeneration: ref.lockGeneration,
      };
    case "package_message":
      return {
        variant: ref.variant,
        messageId: ref.messageId,
        sequence: ref.promptOrdinal,
        localPackageId: ref.localPackageId,
        postprocessActionId: ref.postprocessActionId,
        lockGeneration: ref.lockGeneration,
      };
  }
}

function activeScratchKnowledgeCredential(runId: string): SQL {
  return sql`SELECT 1 FROM project_tokens t
    WHERE t.bound_run_id=${runId} AND t.origin_kind IN ('scratch_knowledge','scratch_personal_memory')
      AND t.revoked_at IS NULL AND t.expires_at>clock_timestamp()`;
}

/** Register the bundle for credentials issued before this control-plane process started. */
export async function prepareScratchPromptAuthoring(
  db: Db,
  runId: string,
): Promise<void> {
  const { rows } = await db.execute(sql`
    SELECT 1 FROM runs WHERE id=${runId} AND memory_authoring_revision_id IS NULL
      AND EXISTS(${activeScratchKnowledgeCredential(runId)})
  `);

  if (rows.length) await readMemoryAuthoringSettings(db);
}

/** Caller has written the winning Running state in this same transaction. */
export async function freezeScratchPromptIntent(
  tx: Db,
  input: Readonly<{
    client: BoundClient;
    hostSessionId: string;
    owner: ScratchPromptOwner;
    sourceMessageId: string | null;
    payload: SendPromptInput;
  }>,
): Promise<ScratchPromptIntent> {
  const admission = await admitScratchPrompt(
    tx,
    input.client,
    input.hostSessionId,
    input.owner,
  );
  const runId = input.client.assignment.runId;
  const { rows } = await tx.execute(
    sql`${activeScratchKnowledgeCredential(runId)} LIMIT 1`,
  );
  const guide = rows.length
    ? formatMemoryAuthoringContext(
        await retainRunMemoryAuthoringInTransaction(tx, runId),
      )
    : null;
  const prompt = guide
    ? `${guide}\n\n${input.payload.prompt}`
    : input.payload.prompt;
  const blocks = input.payload.contentBlocks;
  const first = blocks?.[0];
  const payload = guide
    ? {
        ...input.payload,
        prompt,
        ...(blocks && {
          contentBlocks:
            first?.type === "text"
              ? [
                  { ...first, text: `${guide}\n\n${first.text}` },
                  ...blocks.slice(1),
                ]
              : [{ type: "text" as const, text: prompt }, ...blocks],
        }),
      }
    : input.payload;
  const intent = readScratchPromptIntent({
    version: 1,
    owner: admission.owner,
    logicalOperationKey: admission.logicalOperationKey,
    hostSessionId: input.hostSessionId,
    sourceMessageId: input.sourceMessageId,
    payload,
  });

  await scratchIntentSender(tx, intent);
  // Measure PostgreSQL's actual JSONB text encoding, including its spaces and
  // UTF-8 bytes, rather than assuming compact JavaScript JSON has the same size.
  const size = await tx.execute<{ bytes: number }>(
    sql`SELECT octet_length(${JSON.stringify(intent)}::jsonb::text) AS bytes`,
  );

  if (!size.rows[0] || size.rows[0].bytes > 4_194_304)
    throw new PromptOwnerInvariantError("scratch_intent_size");
  await tx
    .update(scratchRuns)
    .set({ activePromptIntent: intent })
    .where(eq(scratchRuns.runId, input.client.assignment.runId));

  return intent;
}

/** Called only inside issueOwnedPrompt's transaction, after the run lock. */
export async function admitFrozenScratchPrompt(
  tx: Db,
  client: BoundClient,
  hostSessionId: string,
  owner: ScratchPromptOwner,
  payload: SendPromptInput,
): Promise<PromptOwnerAdmission> {
  const assignment = await lockCurrentSessionAssignment(tx, {
    runId: client.assignment.runId,
    assignmentId: client.assignment.id,
  });

  if (!assignment)
    throw staleSessionBinding(client.assignment.runId, client.assignment.id);
  await lockScratchRunRows(tx, client.assignment.runId);
  const [scratch] = await tx
    .select({
      intent: scratchRuns.activePromptIntent,
      ambientSources: scratchRuns.ambientSources,
      personalMemoryProtectedAt: scratchRuns.personalMemoryProtectedAt,
      branchSourceRunId: scratchRuns.branchSourceRunId,
      launcherId: scratchRuns.createdByUserId,
    })
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, client.assignment.runId));
  const operationKey = scratchPromptOperationKey(owner, assignment.id);
  const [existing] = await tx
    .select({
      id: executionCommands.id,
      applicationState: executionCommands.applicationState,
    })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, client.assignment.runId),
        eq(executionCommands.kind, "session.prompt"),
        eq(executionCommands.logicalOperationKey, operationKey),
      ),
    )
    .limit(1);

  // A delayed create continuation can reach admission after the owner has
  // applied the turn and cleared its intent. It has no new work to admit.
  if (existing?.applicationState === "applied")
    throw new MaisterError("CONFLICT", "scratch turn is already applied", {
      details: { reason: "prompt_owner_superseded" },
    });
  const intent = readScratchPromptIntent(scratch?.intent);

  if (intent.logicalOperationKey !== operationKey)
    throw new MaisterError(
      "CONFLICT",
      "scratch turn belongs to a newer frozen intent",
      {
        details: { reason: "prompt_owner_superseded" },
      },
    );
  const senderUserId = await scratchIntentSender(tx, intent);

  if (
    scratch &&
    (scratch.branchSourceRunId != null || scratch.ambientSources != null ||
      scratch.personalMemoryProtectedAt != null)
  ) {
    const initial =
      intent.owner.ref.variant === "initial" ||
      intent.owner.ref.variant === "package_initial";
    const actor =
      senderUserId ??
      (initial ||
      ((scratch.personalMemoryProtectedAt || scratch.branchSourceRunId) && scratch.ambientSources == null)
        ? scratch.launcherId
        : null);

    if (!actor) throw unavailableKnowledgeReference();
    await authorizeRunKnowledgeDisclosure(
      tx,
      { kind: "user", userId: actor },
      client.assignment.runId,
    );
  }

  if (
    intent.hostSessionId !== hostSessionId ||
    canonicalCommandJson(scratchOwnerFromIntent(intent)) !==
      canonicalCommandJson(owner) ||
    canonicalCommandJson(intent.payload) !==
      canonicalCommandJson(JSON.parse(JSON.stringify(payload)))
  )
    throw new PromptOwnerInvariantError("scratch_intent_changed");
  // A concurrent sender may already have reached NeedsInput. Replaying its
  // immutable command is not admission of a new turn; the ledger checks the
  // current binding and full request hash before returning the existing row.
  if (existing)
    return {
      owner: intent.owner,
      logicalOperationKey: intent.logicalOperationKey,
    };
  const admission = await admitScratchPrompt(tx, client, hostSessionId, owner);

  if (
    canonicalCommandJson(intent.owner) !== canonicalCommandJson(admission.owner)
  )
    throw new PromptOwnerInvariantError("scratch_intent_changed");
  const blocker = await findScratchPromptObligation(tx, intent);

  if (blocker) throw new PromptOwnerInvariantError("scratch_prompt_obligation");
  // An explicit crash recovery sends a newly written request. Permission-idle resume replays an older turn.
  const { variant, runId } = intent.owner.ref;
  if (intent.sourceMessageId && (variant === "initial" || variant === "message" ||
      (variant === "recovery" && assignment.placementReason === "scratch_recover"))) {
    await recordScratchTurnCheckpoint(tx, { runId, sourceMessageId: intent.sourceMessageId });
  }

  return admission;
}

/** An older applied turn is harmless; every unsettled obligation is evidence
 * that this incarnation cannot be given a different prompt yet. */
export async function findScratchPromptObligation(
  tx: Db,
  intent: ScratchPromptIntent,
): Promise<string | null> {
  const [command] = await tx
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, intent.owner.ref.runId),
        eq(executionCommands.kind, "session.prompt"),
        eq(executionCommands.targetSessionId, intent.hostSessionId),
        or(
          isNull(executionCommands.logicalOperationKey),
          ne(executionCommands.logicalOperationKey, intent.logicalOperationKey),
        ),
        notInArray(executionCommands.applicationState, [
          "applied",
          "superseded",
        ]),
      ),
    )
    .limit(1);

  return command?.id ?? null;
}

async function scratchIntentSender(
  tx: Db,
  intent: ScratchPromptIntent,
): Promise<string | null> {
  if (!intent.sourceMessageId) return null;
  const [source] = await tx
    .select({
      senderUserId: runMessages.senderUserId,
      operationId: runMessages.viaOperationId,
    })
    .from(runMessages)
    .where(
      and(
        eq(runMessages.id, intent.sourceMessageId),
        eq(runMessages.runId, intent.owner.ref.runId),
        eq(runMessages.role, "user"),
        or(isNull(runMessages.delivery), eq(runMessages.delivery, "prompted")),
      ),
    )
    .for("update")
    .limit(1);

  if (!source) throw new PromptOwnerInvariantError("scratch_intent_source");
  const { runId, assignmentId, assignmentEpoch } = intent.owner.ref;
  const attachments = await readScratchQuestionMediaForPrompt(tx, {
    runId,
    assignmentId,
    assignmentEpoch,
    operationId: source.operationId,
  });

  for (const attachment of attachments) {
    if (
      !intent.payload.contentBlocks?.some(
        (block) =>
          block.type === "runtime_object" &&
          block.objectId === attachment.value,
      )
    )
      throw new PromptOwnerInvariantError("scratch_intent_source");
  }

  return source.senderUserId;
}
