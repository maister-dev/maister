import "server-only";

import type { ExecutionAssignment, ExecutionCommand } from "@/lib/db/schema";
import type { AssignmentState, CommandKind } from "./types";
import type { Db } from "./db";
import type { WaitHeadObservationRequest } from "../../../runtime/wait-head";
import type { WorkspacePublicationRequest } from "../../../runtime/workspace-publication";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  MAX_OBJECT_RESPONSE_BYTES,
  STRUCTURED_ASK_UPLOAD_OBJECT_NAME,
} from "../../../runtime/object-integrity";

import { admitsBudgetExport, admitsBudgetPreservation } from "./budget-park-authority";
import { admitsRecovery } from "./workspace-recovery-authority";
import { admitsConversationCommand } from "./conversation-command-authority";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { assertDeliveryPolicyRestrictions } from "@/lib/runs/delivery-policy";
import {
  assertClosingReferenceMatches,
  closingReferenceForRun,
} from "@/lib/tasks/external-source/service";
import { authorizedFlowPublication } from "@/lib/workbench-git/flow-publication-grant";
import { claimedAfterNonDelivery, wasProvenUnsent } from "./outbound-command-continuity";
import {
  RetainedWorkspacePreserveSchema,
  RetainedWorkspacePublishSchema,
  RetainedWorkspaceReleaseSchema,
  RetainedWorkspaceSyncSchema,
} from "./workspace-prepare-schema";

import { isCompanyFlowResource } from "@/lib/agents/operational-context";
import {
  executionAssignments,
  executionHosts,
  executionRuntimeObjects,
  nodeAttempts,
  projects,
  runPublications,
  runs,
  runWaits,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

type Variant = Pick<ExecutionCommand, "kind" | "payload">;
type ReceiptFamily = "ordinary" | "workspace" | "stand";

const retainedSchemas = {
  "workspace.sync": RetainedWorkspaceSyncSchema,
  "workspace.preserve": RetainedWorkspacePreserveSchema,
  "workspace.publish": RetainedWorkspacePublishSchema,
  "workspace.release": RetainedWorkspaceReleaseSchema,
} as const;

export function isAddressedRetainedWorkspaceCommand(command: Variant): boolean {
  const { kind, payload } = command;

  if (kind === "workspace.release" && Object.keys(payload).length === 0)
    return false;
  if (
    kind !== "workspace.release" &&
    kind !== "workspace.sync" &&
    kind !== "workspace.preserve" &&
    kind !== "workspace.publish"
  )
    return false;
  if (!retainedSchemas[kind].safeParse(payload).success)
    throw new MaisterError("ACP_PROTOCOL", `Invalid retained ${kind} command`);

  return true;
}

/** A bare release has an ordinary receipt. Its claimed sibling belongs to Stage C. */
export function commandReceiptFamily(command: Variant): ReceiptFamily {
  switch (command.kind) {
    case "workspace.sync":
    case "workspace.preserve":
    case "workspace.publish":
    case "workspace.release":
      return isAddressedRetainedWorkspaceCommand(command)
        ? "workspace"
        : "ordinary";
    case "workspace.prepare":
    case "workspace.materialize":
    case "workspace.integrity.capture":
    case "workspace.integrity.advance":
    case "workspace.integrity.verify":
    case "workspace.run":
    case "workspace.cancel":
    case "workspace.checkpoint":
    case "workspace.restore":
      return "workspace";
    case "stand.dispatch":
      return "stand";
    case "workspace.adopt":
    case "workspace.publication":
    case "workspace.observe_head":
    case "session.create":
    case "session.prompt":
    case "session.input":
    case "session.steer":
    case "session.cancel":
    case "session.checkpoint":
    case "session.delete":
    case "runtime_object.reserve":
    case "runtime_object.upload":
    case "runtime_object.delete":
    case "mcp.prepare":
      return "ordinary";
  }
}

export function requiresOrdinaryReceipt(command: ExecutionCommand): boolean {
  return (
    commandReceiptFamily(command) === "ordinary" &&
    !wasProvenUnsent(command) &&
    !claimedAfterNonDelivery(command) &&
    (command.attempts > 1 ||
      command.transportState === "unknown" ||
      command.transportState === "reconciliation_required")
  );
}

// Kinds admissible under a `released` assignment: an incarnation that has
// ended may still tear its own sessions down (the orchestrator park checkpoint
// would otherwise be fenced locally — X-EH-20).
export const TEARDOWN_COMMAND_KINDS = [
  "session.checkpoint",
  "session.delete",
  "session.cancel",
  "runtime_object.delete",
  "workspace.release",
] as const satisfies readonly CommandKind[];

export function isAdmissible(
  kind: CommandKind,
  state: AssignmentState,
  opts: { inputAction?: "select" | "cancel" } = {},
): boolean {
  switch (state) {
    case "active":
      return true;
    case "released":
      if (kind === "session.input") return opts.inputAction === "cancel";

      return (TEARDOWN_COMMAND_KINDS as readonly string[]).includes(kind);
    case "superseded":
      return false;
  }
}

function inputAction(payload: unknown): "select" | "cancel" | undefined {
  const action = (payload as { action?: unknown } | null)?.action;

  return action === "select" || action === "cancel" ? action : undefined;
}

type AuthorityInput = {
  assignment: ExecutionAssignment;
  kind: CommandKind;
  targetSessionId: string | null;
  payload: unknown;
};

/** Legacy adopted handles start at physical generation 1. Addressed handles carry the preparation witness. */
export async function waitWorkspaceGeneration(
  db: Pick<Db, "select">,
  assignment: ExecutionAssignment,
): Promise<number | null> {
  const [workspace] = await db
    .select({
      mode: workspaces.ownershipKind,
      host: workspaces.executionHostId,
      handle: workspaces.executionWorkspaceId,
      generation: workspaces.workspaceGeneration,
      removedAt: workspaces.removedAt,
    })
    .from(workspaces)
    .where(eq(workspaces.runId, assignment.runId));
  if (!workspace || workspace.removedAt || !assignment.executionWorkspaceId)
    return null;
  if (workspace.mode !== "host_owned") return 1;
  if (
    workspace.host !== assignment.executionHostId ||
    workspace.handle !== assignment.executionWorkspaceId
  )
    return null;
  return workspace.generation;
}

async function admitsWaitHeadObservation(
  db: Db,
  input: AuthorityInput,
): Promise<boolean> {
  const payload = input.payload as Partial<WaitHeadObservationRequest> | null;
  const assignment = input.assignment;

  if (
    !payload ||
    typeof payload.waitId !== "string" ||
    payload.workspaceGeneration !==
      (await waitWorkspaceGeneration(db, assignment)) ||
    !assignment.executionWorkspaceId ||
    assignment.executionWorkspaceId !== input.targetSessionId
  )
    return false;
  const registering = payload.register === true;

  if (
    registering
      ? assignment.state !== "active"
      : assignment.state !== "released" || assignment.releasedReason !== "waiting_condition"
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

// Both ledger-backed PR writers append a generated reference as the final
// paragraph. Workbench's free-form human input never uses this command path.
function generatedClosingReference(body: string): string | null {
  const last = body.split("\n\n").at(-1);

  return last?.startsWith("Closes ") ? last : null;
}

async function admitsWorkspacePublication(
  db: Db,
  input: AuthorityInput,
): Promise<boolean> {
  const command = input.payload as WorkspacePublicationRequest | null;

  if (
    !command ||
    !input.assignment.executionWorkspaceId ||
    input.assignment.executionWorkspaceId !== input.targetSessionId ||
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
          input.assignment.state === "active"
            ? eq(runs.status, "Running")
            : input.assignment.state === "released" &&
                input.assignment.releasedReason === "run_terminal"
              ? eq(runs.status, "Review")
              : sql`false`,
        ),
      );

    return owner !== undefined;
  }

  if (input.assignment.state !== "active")
    return false;
  const [owner] = await db
    .select({
      attemptId: nodeAttempts.id,
      taskId: runs.taskId,
      provider: projects.provider,
      flowPublicationGrant: runs.flowPublicationGrant,
      flowRevisionId: runs.flowRevisionId,
      archivedAt: projects.archivedAt,
      repoUrl: projects.repoUrl,
      mainBranch: projects.mainBranch,
      publicBranchTemplate: projects.publicBranchTemplate,
      targetBranch: workspaces.targetBranch,
    })
    .from(runs)
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .innerJoin(
      workspaces,
      and(eq(workspaces.runId, runs.id), isNull(workspaces.removedAt)),
    )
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

  if (!owner) return false;
  const grant = authorizedFlowPublication(owner, owner, owner.targetBranch);
  if (!grant) return false;
  if (command.action === "inspect") return true;
  if (command.action !== "push" && command.action !== "open_pr") return false;
  if (command.repoIdentity !== grant.repoIdentity) return false;

  const [claim] = await db
    .select({ id: runPublications.id })
    .from(runPublications)
    .where(
      and(
        eq(runPublications.runId, input.assignment.runId),
        eq(runPublications.nodeAttemptId, owner.attemptId),
        eq(runPublications.assignmentId, input.assignment.id),
        eq(runPublications.phase, "claimed"),
        eq(runPublications.baseRef, `refs/heads/${grant.targetBranch}`),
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

  if (!claim) return false;
  const closingReference =
    command.action === "open_pr"
      ? generatedClosingReference(command.body)
      : null;

  return (
    !closingReference ||
    closingReference ===
      (await closingReferenceForRun(
        db,
        { id: input.assignment.runId, taskId: owner.taskId },
        owner,
      ))
  );
}

async function admitsRetainedObject(
  db: Db,
  input: AuthorityInput,
): Promise<boolean> {
  const live = input.assignment;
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
    live.state === "released" &&
    typeof payload.sizeBytes === "number" &&
    payload.sizeBytes >= 0 &&
    payload.sizeBytes <= 25 * 1024 * 1024
  ) {
    if (
      ["checkpointed", "run_terminal", "parked", "completed"].includes(
        live.releasedReason ?? "",
      ) &&
      typeof payload.objectId === "string" &&
      payload.generation === 1 &&
      payload.sizeBytes <= MAX_OBJECT_RESPONSE_BYTES &&
      typeof payload.sha256 === "string"
    ) {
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
                WHERE subject.id=q.specialist_assignment_id
                  AND (
                    (r.project_id IS NOT NULL AND subject.project_id=r.project_id)
                    OR (r.company_id IS NOT NULL AND r.project_id IS NULL AND subject.company_id=r.company_id AND subject.project_id IS NULL)
                  )
                  AND subject.status='waiting_input' AND q.specialist_input_revision=witness.revision
                  AND q.schema->'assignmentQuestion'->>'inputSha256'=witness.digest
                  AND specialist_run_has_input(r.id, subject.id, witness.revision, witness.digest)))) OR
            (r.run_kind='agent' AND r.execution_role='primary' AND r.status='NeedsInputIdle' AND ${live.releasedReason}='checkpointed'
              AND q.kind='agent_question' AND q.assigned_question_version IS NOT NULL AND q.activation_state='active'
              AND q.task_id=r.task_id
              AND q.schema->'agentPrompt'->>'assignmentId'=o.execution_assignment_id) OR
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

  return retainedUpload || operationalEvidence;
}

export async function readCommandAssignment(
  db: Db,
  command: ExecutionCommand,
): Promise<ExecutionAssignment | undefined> {
  const [assignment] = await db
    .select()
    .from(executionAssignments)
    .where(
      and(
        eq(executionAssignments.id, command.executionAssignmentId),
        eq(executionAssignments.runId, command.runId),
        ...(command.kind === "stand.dispatch"
          ? []
          : [eq(executionAssignments.executionHostId, command.executionHostId)]),
        eq(executionAssignments.epoch, command.assignmentEpoch),
      ),
    );

  return assignment;
}

export function retainedClaimPredicate(command: ExecutionCommand) {
  const { claimId, generation } = command.payload;

  if (
    !command.targetSessionId ||
    typeof claimId !== "string" ||
    typeof generation !== "number"
  )
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Retained workspace claim has no target",
    );

  return and(
    eq(workspaces.runId, command.runId),
    eq(workspaces.ownershipKind, "host_owned"),
    eq(workspaces.executionHostId, command.executionHostId),
    eq(workspaces.executionWorkspaceId, command.targetSessionId),
    eq(workspaces.workspaceGeneration, generation),
    isNull(workspaces.removedAt),
    command.kind === "workspace.publish"
      ? and(
          eq(workspaces.promotionState, "claiming"),
          eq(workspaces.promotionAttemptId, claimId),
        )
      : and(
          eq(workspaces.lifecycleOperationState, "claiming"),
          eq(workspaces.lifecycleOperationAttemptId, claimId),
        ),
  );
}

/** Keep this list aligned with guard_addressed_stop_before_execution. */
export const addressedStopEffectKinds = [
  "workspace.prepare", "workspace.materialize", "workspace.run",
  "workspace.integrity.capture", "workspace.integrity.advance",
  "workspace.checkpoint", "workspace.restore", "workspace.publication", "workspace.observe_head",
  "mcp.prepare", "session.create", "session.prompt", "session.input", "session.steer",
  "runtime_object.reserve", "runtime_object.upload",
] as const satisfies readonly CommandKind[];

const stopEffects = new Set<CommandKind>(addressedStopEffectKinds);

/** A committed command may wait in another replica after Stop takes the Run tree. */
export async function hasAddressedStop(db: Db, runId: string, assignmentId: string): Promise<boolean> {
  const result = await db.execute(sql`
    WITH RECURSIVE owners AS (
      SELECT parent_run_id, ${assignmentId}::text AS assignment_id FROM runs WHERE id=${runId}
      UNION
      SELECT parent.parent_run_id, parent.execution_assignment_id
      FROM owners child JOIN runs parent ON parent.id=child.parent_run_id
    )
    SELECT 1 FROM owners JOIN execution_assignments a ON a.id=owners.assignment_id
    WHERE a.addressed_stop_requested_at IS NOT NULL LIMIT 1
  `);
  return result.rows.length > 0;
}

/** Teardown may address only the immutable preparation claimed by Stop. */
export async function admitsPreparationStop(
  db: Db,
  command: ExecutionCommand,
  assignment: ExecutionAssignment,
): Promise<boolean> {
  if (!assignment.addressedStopRequestedAt || assignment.state !== "active" ||
      command.executionAssignmentId !== assignment.id || command.runId !== assignment.runId ||
      command.executionHostId !== assignment.executionHostId || command.assignmentEpoch !== assignment.epoch ||
      (command.state !== "delivering" && command.state !== "accepted") || command.attempts < 1 ||
      !command.targetSessionId ||
      (command.kind !== "workspace.prepare" &&
        command.kind !== "workspace.materialize" &&
        command.kind !== "workspace.integrity.capture" &&
        command.kind !== "workspace.integrity.advance")) return false;
  if (
    command.kind !== "workspace.prepare" &&
    command.targetSessionId !== assignment.executionWorkspaceId
  )
    return false;
  const target = command.kind === "workspace.prepare"
    ? and(eq(workspaces.id, command.targetSessionId), eq(workspaces.workspaceGeneration, 1),
      eq(workspaces.workspaceInputDigest, command.payload.inputDigest as string))
    : command.kind === "workspace.materialize"
      ? eq(workspaces.workspaceGeneration, command.payload.generation as number)
      : eq(workspaces.workspaceGeneration, command.payload.workspaceGeneration as number);
  const [workspace] = await db.select({ id: workspaces.id }).from(workspaces)
    .innerJoin(runs, eq(runs.id, workspaces.runId))
    .where(and(eq(runs.id, command.runId), eq(runs.executionAssignmentId, assignment.id),
      eq(workspaces.ownershipKind, "host_owned"), eq(workspaces.executionHostId, assignment.executionHostId),
      eq(workspaces.preparationAssignmentId, assignment.id), isNull(workspaces.removedAt), target));
  return !!workspace;
}

/** New effects require live authority. Looking up a prior effect never grants it. */
export async function admitsCommandEffect(
  db: Db,
  command: ExecutionCommand,
  assignment: ExecutionAssignment | undefined,
  payload: unknown = command.payload,
): Promise<boolean> {
  if (
    !assignment ||
    assignment.id !== command.executionAssignmentId ||
    assignment.epoch !== command.assignmentEpoch ||
    assignment.runId !== command.runId
  )
    return false;
  if (assignment.executionHostId !== command.executionHostId) {
    if (command.kind !== "stand.dispatch") return false;
    const [directConnector] = await db
      .select({ id: executionHosts.id })
      .from(executionHosts)
      .where(
        and(
          eq(executionHosts.id, command.executionHostId),
          eq(executionHosts.kind, "local_direct"),
          isNull(executionHosts.retiredAt),
        ),
      )
      .limit(1);
    if (!directConnector) return false;
  }
  const { kind, targetSessionId } = command;
  const input = { assignment, kind, targetSessionId, payload };
  if (!(await admitsConversationCommand(db, command, payload))) return false;
  if (stopEffects.has(kind) &&
      (assignment.addressedStopRequestedAt || await hasAddressedStop(db, command.runId, assignment.id)))
    return false;

  if (
    (kind === "workspace.checkpoint" || kind === "workspace.restore") &&
    command.payload.recovery !== undefined
  )
    return admitsRecovery(db, command);
  if (kind === "workspace.observe_head")
    return admitsWaitHeadObservation(db, input);
  if (kind === "workspace.publication")
    return admitsWorkspacePublication(db, input);
  if (
    kind === "workspace.integrity.verify" &&
    command.payload.verifyPhase === "cleanup" &&
    command.payload.owner &&
    typeof command.payload.owner === "object" &&
    (command.payload.owner as Record<string, unknown>).kind === "retained"
  ) {
    const owner = command.payload.owner as Record<string, unknown>;
    const workspaceGeneration = command.payload.workspaceGeneration;
    if (
      assignment.state !== "released" ||
      !targetSessionId ||
      targetSessionId !== assignment.executionWorkspaceId ||
      typeof workspaceGeneration !== "number" ||
      !Number.isSafeInteger(workspaceGeneration) ||
      owner.workspaceHandle !== targetSessionId ||
      owner.workspaceGeneration !== workspaceGeneration ||
      owner.releasedAssignmentId !== assignment.id ||
      owner.releasedEpoch !== assignment.epoch ||
      typeof owner.claimId !== "string" ||
      typeof owner.fence !== "number" ||
      !Number.isSafeInteger(owner.fence)
    )
      return false;

    const [claim] = await db
      .select({ id: workspaces.id })
      .from(workspaces)
      .innerJoin(runs, eq(runs.id, workspaces.runId))
      .where(
        and(
          eq(workspaces.runId, command.runId),
          eq(workspaces.ownershipKind, "host_owned"),
          eq(workspaces.executionHostId, command.executionHostId),
          eq(workspaces.executionWorkspaceId, targetSessionId),
          eq(workspaces.workspaceGeneration, workspaceGeneration),
          isNull(workspaces.removedAt),
          eq(workspaces.lifecycleOperationState, "claiming"),
          eq(workspaces.lifecycleOperationAttemptId, owner.claimId),
          eq(workspaces.retainedFence, owner.fence),
          eq(runs.executionAssignmentId, assignment.id),
          inArray(workspaces.lifecycleOperationName, [
            "archive",
            "drop",
            "discard",
            "retention_gc",
          ]),
          sql`(${workspaces.lifecycleOperationExpectedRunStatus} IS NULL OR ${runs.status} = ${workspaces.lifecycleOperationExpectedRunStatus})`,
        ),
      );

    return !!claim;
  }
  if (isAddressedRetainedWorkspaceCommand(command)) {
    if (assignment.state !== "released" || targetSessionId !== assignment.executionWorkspaceId)
      return false;
    const [claim] = await db
      .select({
        id: workspaces.id,
        actor: workspaces.promotionOwnerUserId,
        taskId: runs.taskId,
        hasBranchContinuation: sql<boolean>`(${workspaces.branchDelivery}->>'continuationWitness') IS NOT NULL`,
        projectId: runs.projectId,
        status: runs.status,
      })
      .from(workspaces)
      .innerJoin(runs, eq(runs.id, workspaces.runId))
      .where(and(
        retainedClaimPredicate(command),
        eq(workspaces.retainedFence, Number(command.payload.fence)),
        eq(runs.executionAssignmentId, assignment.id),
        kind === "workspace.publish"
          ? sql`${workspaces.lifecycleOperationState} <> 'claiming'`
          : and(
              eq(runs.status, workspaces.lifecycleOperationExpectedRunStatus),
              kind === "workspace.sync"
                ? eq(workspaces.lifecycleOperationName, "sync")
                : inArray(workspaces.lifecycleOperationName, ["archive", "drop", "discard", "retention_gc"]),
            ),
      ));

    if (claim && (claim.status === "NeedsInput" || claim.status === "NeedsInputIdle")) {
      if (kind === "workspace.publish")
        return !claim.hasBranchContinuation && !!claim.actor && admitsBudgetExport(db, command, claim.actor);
      if (kind === "workspace.preserve" || kind === "workspace.release")
        return admitsBudgetPreservation(db, command);
    }
    if (kind === "workspace.publish") {
      if (!claim?.actor || !claim.projectId || claim.status !== "Review") return false;
      const { actor, projectId } = claim;
      const publication = RetainedWorkspacePublishSchema.parse(command.payload);

      return db.transaction(async (tx) => {
        if (!(await lockProjectWriteGrant(tx, projectId, actor, [
          "promoteRun", "readRepoFiles",
        ]))) return false;
        const [project] = await tx.select({
          provider: projects.provider,
          repoUrl: projects.repoUrl,
          mainBranch: projects.mainBranch,
          restrictions: projects.deliveryPolicyRestrictions,
        }).from(projects).where(eq(projects.id, projectId));

        if (!project) return false;
        const expected =
          publication.pullRequest &&
          generatedClosingReference(publication.pullRequest.body);

        if (expected) {
          assertClosingReferenceMatches(
            expected,
            await closingReferenceForRun(
              tx,
              { id: command.runId, taskId: claim.taskId },
              project,
            ),
          );
        }
        if (!project.restrictions) return true;
        // The launch snapshot cannot establish a reviewed override. A legacy
        // command without that evidence must not acquire a new restricted effect.
        if (!publication.deliveryPolicy)
          throw new MaisterError("PRECONDITION", "Publication needs a fresh policy review", {
            details: { reason: "delivery_policy_restricted" },
          });
        assertDeliveryPolicyRestrictions({
          policy: publication.deliveryPolicy,
          projectMainBranch: project.mainBranch,
          projectRestrictions: project.restrictions,
          isBranchContinuation: publication.updateExisting !== undefined,
          isAddressedWorkspace: true,
        });
        return true;
      });
    }
    return !!claim;
  }
  if (kind === "runtime_object.delete" && assignment.state === "superseded") {
    // A later epoch may never borrow the immutable object's deletion authority.
    if (!targetSessionId || typeof command.payload.generation !== "number")
      return false;
    const [object] = await db
      .select({ id: executionRuntimeObjects.id })
      .from(executionRuntimeObjects)
      .where(
        and(
          eq(executionRuntimeObjects.id, targetSessionId),
          eq(executionRuntimeObjects.runId, assignment.runId),
          eq(executionRuntimeObjects.executionAssignmentId, assignment.id),
          eq(
            executionRuntimeObjects.executionHostId,
            assignment.executionHostId,
          ),
          eq(executionRuntimeObjects.assignmentEpoch, assignment.epoch),
          eq(executionRuntimeObjects.generation, command.payload.generation),
          inArray(executionRuntimeObjects.state, ["deleting", "deleted"]),
        ),
      );

    return !!object;
  }
  if (
    assignment.state === "released" &&
    (kind === "runtime_object.reserve" || kind === "runtime_object.upload")
  )
    return admitsRetainedObject(db, input);
  if (
    commandReceiptFamily(command) === "workspace" &&
    kind !== "workspace.prepare" &&
    (!targetSessionId || targetSessionId !== assignment.executionWorkspaceId)
  )
    return false;

  return isAdmissible(kind, assignment.state, {
    inputAction: inputAction(payload),
  });
}
