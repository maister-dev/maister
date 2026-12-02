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
import type { WaitHeadObservationRequest } from "../../../runtime/wait-head";
import type { WorkspacePublicationRequest } from "../../../runtime/workspace-publication";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";
import pino, { type Logger } from "pino";

import { canonicalCommandJson } from "../../../runtime/command-json";
import { MAX_OBJECT_RESPONSE_BYTES, STRUCTURED_ASK_UPLOAD_OBJECT_NAME } from "../../../runtime/object-integrity";

import { ADMISSIBLE_PROMPT_INCARNATION_STATES } from "./session-binding";
import { isAdmissible } from "./assignments";
import { lockConsensusDraftCommandAdmission } from "./consensus-command-admission";
import {
  insertCommand,
  markFenced,
  rethrowCommandAdmissionError,
} from "./commands";
import { asAssignmentId, asCommandId } from "./types";
import { PromptOwnerSchema } from "./prompt-owner-contract";
import { readPromptRequest, storePromptRequest } from "./command-request";
import { redactPayload } from "./redact";

import { currentBudgetTermination } from "@/lib/runs/budget-termination";
import {
  coordinatorChildLaunchContextSchema,
  childLaunchPromptContext,
} from "@/lib/orchestrator/child-launch-context";
import { MaisterError } from "@/lib/errors";
import { isCompanyFlowResource } from "@/lib/agents/operational-context";
import { assertUpgradeMaintenanceAllows } from "@/lib/maintenance/upgrade-fence";
import {
  nodeAttempts,
  executionAssignments,
  executionCommands,
  executionRuntimeObjects,
  runs,
  runWaits,
  runPublications,
  runSessions,
  runSessionIncarnations,
  workspaces,
} from "@/lib/db/schema";

const defaultLog = pino({
  name: "execution-host",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "ledger" });

async function admitsWaitHeadObservation(
  db: Db,
  input: IssueCommandInput<unknown>,
  live:
    | {
        state: ExecutionAssignment["state"];
        releasedReason: string | null;
        workspaceId: string | null;
      }
    | undefined,
): Promise<boolean> {
  const payload = input.payload as Partial<WaitHeadObservationRequest> | null;
  const assignment = input.assignment;

  if (
    !payload ||
    typeof payload.waitId !== "string" ||
    payload.workspaceGeneration !== assignment.epoch ||
    !live?.workspaceId ||
    live.workspaceId !== input.targetSessionId ||
    live.state !== assignment.state
  )
    return false;
  const registering = payload.register === true;

  if (
    registering
      ? live.state !== "active"
      : live.state !== "released" || live.releasedReason !== "waiting_condition"
  )
    return false;

  const [wait] = await db
    .select({ id: runWaits.id })
    .from(runWaits)
    .innerJoin(
      runs,
      and(eq(runs.id, runWaits.runId), eq(runs.projectId, runWaits.projectId)),
    )
    .innerJoin(
      nodeAttempts,
      and(
        eq(nodeAttempts.id, runWaits.nodeAttemptId),
        eq(nodeAttempts.runId, runs.id),
      ),
    )
    .where(
      and(
        eq(runWaits.id, payload.waitId),
        eq(runs.id, assignment.runId),
        eq(runs.executionAssignmentId, assignment.id),
        eq(nodeAttempts.executionAssignmentId, assignment.id),
        eq(runs.status, registering ? "Running" : "Waiting"),
        eq(runWaits.state, registering ? "parking" : "open"),
        sql`${runWaits.condition}->'parameters'->>'bind' = 'head_sha'`,
      ),
    );

  return wait !== undefined;
}

async function admitsWorkspacePublication(
  db: Db,
  input: IssueCommandInput<unknown>,
  live:
    | { state: ExecutionAssignment["state"]; workspaceId: string | null }
    | undefined,
): Promise<boolean> {
  const command = input.payload as WorkspacePublicationRequest | null;

  if (
    !command ||
    !live?.workspaceId ||
    live.workspaceId !== input.targetSessionId ||
    command.remote !== "origin"
  )
    return false;
  if (command.action === "evidence") {
    const [owner] = await db
      .select({ id: runs.id })
      .from(runs)
      .innerJoin(workspaces, eq(workspaces.runId, runs.id))
      .where(
        and(
          eq(runs.id, input.assignment.runId),
          eq(runs.executionAssignmentId, input.assignment.id),
          sql`${runs.autonomousCompletionGrant} IS NOT NULL`,
          sql`'refs/heads/' || ${workspaces.targetBranch} = ${command.headRef}`,
          input.assignment.state === "active" && live.state === "active"
            ? eq(runs.status, "Running")
            : input.assignment.state === "released" &&
                live.state === "released" &&
                input.assignment.releasedReason === "run_terminal"
              ? eq(runs.status, "Review")
              : sql`false`,
        ),
      );

    return owner !== undefined;
  }

  if (input.assignment.state !== "active" || live.state !== "active")
    return false;
  const [owner] = await db
    .select({ attemptId: nodeAttempts.id })
    .from(runs)
    .innerJoin(
      nodeAttempts,
      and(
        eq(nodeAttempts.runId, runs.id),
        eq(nodeAttempts.nodeId, runs.currentStepId),
      ),
    )
    .where(
      and(
        eq(runs.id, input.assignment.runId),
        eq(runs.status, "Running"),
        eq(runs.executionAssignmentId, input.assignment.id),
        eq(nodeAttempts.executionAssignmentId, input.assignment.id),
        eq(nodeAttempts.nodeType, "publish"),
        eq(nodeAttempts.status, "Running"),
      ),
    );

  if (!owner || command.action === "inspect") return owner !== undefined;
  if (command.action !== "push" && command.action !== "open_pr") return false;

  const [claim] = await db
    .select({ id: runPublications.id })
    .from(runPublications)
    .where(
      and(
        eq(runPublications.runId, input.assignment.runId),
        eq(runPublications.nodeAttemptId, owner.attemptId),
        eq(runPublications.assignmentId, input.assignment.id),
        eq(runPublications.phase, "claimed"),
        eq(runPublications.sourceHead, command.expectedHead),
        eq(runPublications.headRef, command.headRef),
        eq(runPublications.remoteName, command.remote),
        eq(runPublications.repoIdentity, command.repoIdentity),
        command.action === "push"
          ? sql`${runPublications.expectedRemoteHead} IS NOT DISTINCT FROM ${command.expectedRemoteHead}`
          : and(
              eq(runPublications.baseRef, command.baseRef),
              eq(runPublications.prMode, command.draft ? "draft" : "ready"),
            ),
      ),
    );

  return claim !== undefined;
}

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

function inputAction(payload: unknown): "select" | "cancel" | undefined {
  const action = (payload as { action?: unknown } | null)?.action;

  return action === "select" || action === "cancel" ? action : undefined;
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
  const logger = input.logger ?? defaultLog;
  const commandId = input.id ?? randomUUID();
  const row = await insertCommand(db, {
    id: commandId,
    runId: input.assignment.runId,
    assignmentId: input.assignment.id,
    hostId: input.host.id,
    assignmentEpoch: input.assignment.epoch,
    kind: input.kind,
    targetSessionId: input.targetSessionId ?? null,
    payload: input.payload,
    createIntent: input.createIntent,
    maxAttempts: input.maxAttempts,
    driverless: input.driverless ?? false,
    now: input.now,
  });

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

  // `input.assignment` is a SNAPSHOT captured when the client was bound, and a
  // detached `runFlow` traversal holds that closure for its whole lifetime — so
  // this decision can be made from a state that is hours old, and only a process
  // restart clears it. It is still the snapshot that DECIDES: an assignment goes
  // `superseded` the moment a successor is minted, yet its original owner may
  // legitimately still delete its own immutable runtime objects (test D3), so
  // deciding on live state would break object-scoped cleanup. The host remains
  // the authority — it rejects a stale epoch on the wire.
  //
  // What was missing is that the divergence was invisible: a driver issuing
  // against a long-released assignment looked identical to a healthy one, and
  // the stale id in `command-fenced-locally` read as a database inconsistency.
  const [live] = await db
    .select({
      state: executionAssignments.state,
      releasedReason: executionAssignments.releasedReason,
      workspaceId: executionAssignments.executionWorkspaceId,
    })
    .from(executionAssignments)
    .where(eq(executionAssignments.id, input.assignment.id))
    .limit(1);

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

  // A terminal resource cleanup can seal bounded diagnosis under its
  // original released generation. This exception grants no execution tools.
  const payload = input.payload as {
    kind?: unknown;
    logicalName?: unknown;
    retentionClass?: unknown;
    sizeBytes?: unknown;
    objectId?: unknown;
    generation?: unknown;
    sha256?: unknown;
  };
  let operationalEvidence = false;
  let retainedUpload = false;

  if (
    (input.kind === "runtime_object.reserve" ||
      input.kind === "runtime_object.upload") &&
    input.assignment.state === "released" &&
    live?.state === "released" &&
    typeof payload.sizeBytes === "number" &&
    payload.sizeBytes >= 0 &&
    payload.sizeBytes <= 25 * 1024 * 1024
  ) {
    if (["checkpointed", "run_terminal", "parked", "completed"].includes(live.releasedReason ?? "") &&
        typeof payload.objectId === "string" &&
        payload.generation === 1 && payload.sizeBytes <= MAX_OBJECT_RESPONSE_BYTES && typeof payload.sha256 === "string") {
      const proof = await db.execute(sql`
        SELECT s.id FROM hitl_media_uploads s
        JOIN media_publications p ON p.id=s.publication_id AND p.run_id=s.run_id
        JOIN hitl_media_drafts d ON d.upload_id=s.id AND d.request_id=s.request_id AND d.responder_id=s.responder_id
        JOIN media_question_subjects subject ON subject.id=s.request_id AND subject.run_id=s.run_id
        LEFT JOIN hitl_requests q ON q.id=subject.hitl_request_id AND q.run_id=s.run_id
        JOIN execution_runtime_objects o ON o.id=p.reserved_object_id AND o.run_id=s.run_id
        JOIN runs r ON r.id=s.run_id AND r.execution_assignment_id=o.execution_assignment_id
        WHERE s.run_id=${input.assignment.runId} AND s.state='uploading' AND s.expires_at>now()
          AND (
            (q.id IS NOT NULL AND q.response IS NULL AND q.superseded_at IS NULL AND (
            (r.run_kind='flow' AND r.status IN ('NeedsInput','NeedsInputIdle') AND ${live.releasedReason}='checkpointed') OR
            (r.run_kind='agent' AND r.agent_kind='operational' AND r.status='NeedsInputIdle' AND ${live.releasedReason}='checkpointed'
              AND q.kind='agent_question' AND q.activation_state='active'
              AND q.schema->'agentPrompt'->>'assignmentId'=o.execution_assignment_id
              AND (q.task_id=r.task_id OR EXISTS (
                SELECT 1 FROM specialist_assignments subject
                JOIN specialist_input_revisions witness
                  ON witness.assignment_id=subject.id AND witness.revision=subject.input_revision
                WHERE subject.id=q.specialist_assignment_id AND subject.project_id=r.project_id
                  AND subject.status='waiting_input' AND q.specialist_input_revision=witness.revision
                  AND q.schema->'assignmentQuestion'->>'inputSha256'=witness.digest
                  AND specialist_run_has_input(r.id, subject.id, witness.revision, witness.digest)))) OR
            (r.run_kind='agent' AND r.agent_kind IS DISTINCT FROM 'operational' AND r.status='Done'
              AND ${live.releasedReason}='run_terminal' AND q.kind='agent_question'
              AND q.activation_state='active' AND q.task_id=r.task_id
              AND q.schema->>'taskQuestionMediaAssignmentId'=o.execution_assignment_id))) OR
            (r.run_kind='librarian' AND r.status='NeedsInputIdle' AND ${live.releasedReason}='parked' AND EXISTS (
              SELECT 1 FROM librarian_cards card
              JOIN librarian_conversations c ON c.id=card.conversation_id AND c.run_id=r.id
              JOIN librarian_turns t ON t.id=card.question_turn_id AND t.conversation_id=c.id
              WHERE card.id=subject.librarian_card_id AND card.kind='question'
                AND c.user_id=s.responder_id AND c.reset_state='none' AND c.current_segment_id=card.segment_id
                AND t.segment_id=card.segment_id AND t.status='awaiting_answer'
                AND card.status='pending' AND card.question_checkpoint_at IS NOT NULL AND card.question_answer IS NULL)) OR
            (r.run_kind='space_librarian' AND r.status='Done' AND ${live.releasedReason}='completed' AND EXISTS (
              SELECT 1 FROM space_discussion_messages message
              JOIN space_discussions discussion ON discussion.id=message.discussion_id
              JOIN space_discussion_turns t ON t.id=message.turn_id AND t.discussion_id=discussion.id
              WHERE message.id=subject.space_message_id AND t.run_id=r.id AND t.status='completed'
                AND t.response_message_id=message.id AND message.structured_ask_recipient_id=s.responder_id
                AND NOT message.restricted_on_bind AND message.structured_ask_answer IS NULL
                AND discussion.status='open' AND discussion.scope_generation=message.scope_generation
                AND discussion.context_epoch=message.context_epoch))
          )
          AND p.source_kind='responder_upload'
          AND o.id=${payload.objectId} AND o.generation=1 AND o.kind='attachment'
          AND o.logical_name=${STRUCTURED_ASK_UPLOAD_OBJECT_NAME} AND o.retention_class='run'
          AND o.execution_assignment_id=${input.assignment.id} AND o.assignment_epoch=${input.assignment.epoch}
          AND o.declared_sha256=s.sha256 AND s.sha256=${payload.sha256}
          AND o.declared_size_bytes=s.size_bytes AND s.size_bytes=${payload.sizeBytes}
          AND NOT EXISTS (SELECT 1 FROM execution_assignments newer WHERE newer.run_id=r.id AND newer.epoch>o.assignment_epoch)
        LIMIT 1
      `);
      retainedUpload = proof.rows.length === 1;
    }
    const [owner] = await db
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.id, input.assignment.runId),
          eq(runs.executionAssignmentId, input.assignment.id),
          inArray(runs.status, ["Done", "Failed", "Crashed", "Abandoned"]),
          sql`${runs.operationalCleanup}->>'state' = 'preserving'`,
        ),
      );
    const eligibleOwner =
      owner &&
      (owner.agentKind === "operational" || isCompanyFlowResource(owner));

    if (eligibleOwner && input.kind === "runtime_object.reserve")
      operationalEvidence =
        payload.kind === "diagnostic" &&
        payload.retentionClass === "run" &&
        typeof payload.logicalName === "string" &&
        payload.logicalName.startsWith("operational-diagnosis-");
    if (
      eligibleOwner &&
      input.kind === "runtime_object.upload" &&
      typeof payload.objectId === "string"
    ) {
      const [object] = await db
        .select()
        .from(executionRuntimeObjects)
        .where(
          and(
            eq(executionRuntimeObjects.id, payload.objectId),
            eq(executionRuntimeObjects.runId, input.assignment.runId),
            eq(
              executionRuntimeObjects.executionAssignmentId,
              input.assignment.id,
            ),
            eq(executionRuntimeObjects.assignmentEpoch, input.assignment.epoch),
          ),
        );

      operationalEvidence = Boolean(
        object &&
        object.kind === "diagnostic" &&
        object.retentionClass === "run" &&
        object.logicalName.startsWith("operational-diagnosis-") &&
        object.generation === payload.generation &&
        object.declaredSha256 === payload.sha256 &&
        object.declaredSizeBytes === BigInt(payload.sizeBytes),
      );
    }
  }
  const admissible =
    input.kind === "workspace.observe_head"
      ? await admitsWaitHeadObservation(db, input, live)
      : input.kind === "workspace.publication"
        ? await admitsWorkspacePublication(db, input, live)
        : retainedUpload || operationalEvidence ||
          isAdmissible(input.kind, input.assignment.state, {
            inputAction: inputAction(input.payload),
          });

  if (!admissible) {
    const err = fencedLocallyError({
      runId: input.assignment.runId,
      assignmentId: input.assignment.id,
      assignmentEpoch: input.assignment.epoch,
      state: input.assignment.state,
    });

    await markFenced(
      db,
      row.id,
      null,
      { code: "CONFLICT", reason: "assignment_fenced", local: true },
      { logger },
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

  return {
    row,
    envelope: buildEnvelope({
      commandId,
      kind: input.kind,
      hostKey: input.host.hostKey,
      assignmentId: input.assignment.id,
      assignmentEpoch: input.assignment.epoch,
      runId: input.assignment.runId,
      payload: input.payload,
      issuedAt: row.createdAt,
    }),
  };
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
    const envelope = buildEnvelope({
      commandId,
      kind: "session.prompt",
      hostKey: input.host.hostKey,
      assignmentId: ref.assignmentId,
      assignmentEpoch: ref.assignmentEpoch,
      runId: ref.runId,
      payload: input.payload,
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

      (input.logger ?? defaultLog).debug(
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

    (input.logger ?? defaultLog).debug(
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
