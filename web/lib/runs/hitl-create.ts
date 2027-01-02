import "server-only";

/**
 * The ONE writer of `hitl_requests` (ADR-169 amendment).
 *
 * A HITL row IS a decision opening — it is the moment a run starts waiting on a
 * human — and `domain_events` had no kind for that, so the attention consumer
 * could not wake on the commonest decision there is. Emitting from fifteen
 * independent `insert(hitlRequests)` call sites would have made a MISSED site a
 * silent gap: no error, no notification, no way to notice. So the insert and the
 * event are one function, and `UT-NTF-13` fails the build if a sixteenth writer
 * appears.
 *
 * It is deliberately a THIN wrapper. The Structured Ask source witness is server-owned,
 * because `hitl_requests` carries four shape CHECK constraints that differ per
 * `kind` (agent-question supersession, activation state, retrigger mode,
 * decision-request shape) — redesigning the call sites' value objects would put
 * every one of those at risk for no benefit. Admission also serializes with
 * a current budget stop; the caller transaction retains that Run lock through
 * its pause or question writes.
 *
 * The event is emitted in the SAME transaction as the insert (ADR-086): a
 * decision that exists without its event would be one nobody is told about, and
 * an event without its decision would notify about nothing.
 */

import { eq, sql } from "drizzle-orm";

import {
  emitDomainEvent,
  runDomainEventScope,
} from "@/lib/domain-events/outbox";
import { hitlMediaUses, hitlRequests, runs } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { currentBudgetTermination } from "@/lib/runs/budget-termination";
import { appendRunMessage } from "@/lib/execution-host/events/run-message-store";
import { pinStructuredAskAuthorMedia } from "@/lib/services/structured-ask-media";
import {
  assertRunRepositoryCatalogSource,
  captureRunWorktreeReference,
} from "@/lib/runs/external-worktree";
import {
  structuredAskDeclaration,
  versionedStructuredAskPublicationSchema,
  structuredAskUsesRepositoryFiles,
} from "@/lib/structured-ask";

// FIXME(any): dual drizzle-orm peer-dep variants, as elsewhere in lib/runs.
type Db = any;

type HitlInsertValues = typeof hitlRequests.$inferInsert;

export interface CreateHitlRequestOptions {
  /**
   * Suppresses the event for a row that does not open a NEW decision — a
   * supersession replacing a row the reader was already told about. The default
   * is to emit, so a caller has to think to opt out rather than to opt in.
   */
  silent?: boolean;
  transcriptNodeAttemptId?: string | null;
}

export async function createHitlRequest(
  tx: Db,
  values: HitlInsertValues,
  options: CreateHitlRequestOptions = {},
): Promise<void> {
  await assertHitlBudgetAdmission(tx, values);
  const { bound, uses } = await prepareStructuredQuestion(tx, values);
  await tx.insert(hitlRequests).values(bound);
  if (uses.length) await tx.insert(hitlMediaUses).values(uses);
  await anchorStructuredAsk(tx, values, options);
  await emitHitlDecisionOpened(tx, values, options);
}

/**
 * The idempotent variant, for a caller that re-derives the same decision on a
 * retry (plan-review re-runs its decision set). Returns the inserted columns, or
 * `undefined` when the row already existed — and emits ONLY on a real insert,
 * because a decision the reader was already told about has not re-opened.
 */
export async function createHitlRequestIfAbsent<
  T extends Record<string, unknown>,
>(
  tx: Db,
  values: HitlInsertValues,
  returning: T,
  options: CreateHitlRequestOptions = {},
): Promise<Record<string, unknown> | undefined> {
  await assertHitlBudgetAdmission(tx, values);
  const { bound, uses } = await prepareStructuredQuestion(tx, values);
  const [inserted] = (await tx
    .insert(hitlRequests)
    .values(bound)
    .onConflictDoNothing()
    .returning(returning)) as Array<Record<string, unknown>>;

  if (inserted) {
    if (uses.length) await tx.insert(hitlMediaUses).values(uses);
    await anchorStructuredAsk(tx, values, options);
    await emitHitlDecisionOpened(tx, values, options);
  }

  return inserted;
}

async function prepareStructuredQuestion(
  tx: Db,
  values: HitlInsertValues,
): Promise<{ bound: HitlInsertValues; uses: (typeof hitlMediaUses.$inferInsert)[] }> {
  const input = structuredAskDeclaration(values.schema);
  if (input === undefined) return { bound: values, uses: [] };
  const parsed = versionedStructuredAskPublicationSchema.safeParse(input);

  if (!parsed.success)
    throw new MaisterError("CONFIG", parsed.error.issues[0]?.message ?? "Invalid Structured Ask declaration");
  const form = parsed.data;
  if (structuredAskUsesRepositoryFiles(form))
    await assertRunRepositoryCatalogSource(tx, values.runId);

  const fieldRefs = form.version === 2
    ? form.sections.flatMap((section) => section.questions.flatMap((question) => question.contextRefs ?? []))
    : [];
  const needsWorktree = [...(form.contextRefs ?? []), ...fieldRefs].some(
    ({ kind }) => kind === "file" || kind === "hunk" || kind === "workspace_file",
  );
  const referenceWorktree = needsWorktree
    ? await captureRunWorktreeReference(tx, values.runId)
    : undefined;
  const uses = form.version === 2
    ? await pinStructuredAskAuthorMedia(tx, values.runId, values.id, form)
    : [];
  if (!needsWorktree) return { bound: values, uses };
  const envelope = values.schema === input ? { structuredAsk: form } : values.schema as object;

  return { bound: { ...values, schema: { ...envelope, referenceWorktree } }, uses };
}

async function anchorStructuredAsk(
  tx: Db,
  values: HitlInsertValues,
  options: CreateHitlRequestOptions,
): Promise<void> {
  if (
    structuredAskDeclaration(values.schema) === undefined ||
    values.scratchQuestionSource
  )
    return;
  const nodeAttemptId =
    options.transcriptNodeAttemptId ?? values.flowNodeAttemptId ?? null;
  const horizon =
    nodeAttemptId === null
      ? null
      : (
          await tx.execute(sql`
    SELECT MAX((COALESCE(first_supervisor_event_id, supervisor_event_id, '0'))::bigint)::text AS sequence
    FROM run_messages WHERE run_id=${values.runId} AND node_attempt_id=${nodeAttemptId}
  `)
        ).rows[0]?.sequence;

  await appendRunMessage(tx, {
    runId: values.runId,
    nodeAttemptId,
    role: "system",
    content: "{}",
    projectionToolKey: `structured-ask:${values.id}`,
    supervisorEventId: typeof horizon === "string" ? horizon : null,
  });
}

/** Caller transactions retain this Run lock through their pause/question writes. */
async function assertHitlBudgetAdmission(tx: Db, { runId, kind }: HitlInsertValues): Promise<void> {
  const [run] = await tx
    .select({
      id: runs.id,
      budgetState: runs.budgetState,
      executionAssignmentId: runs.executionAssignmentId,
      currentStepId: runs.currentStepId,
      flowDriverToken: runs.flowDriverToken,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .for("no key update");

  if (run?.budgetState?.pauseCheckpoint && (kind === "agent_question" || kind === "hook_trip"))
    throw new MaisterError("CONFLICT", "A budget checkpoint already owns this session", {
      details: { reason: "budget_checkpoint_pending", runId },
    });
  if (run && (await currentBudgetTermination(tx, run)))
    throw new MaisterError(
      "CONFLICT",
      "The current budget stop refuses a new human decision",
      {
        details: { reason: "budget_termination_pending", runId },
      },
    );
}

export async function emitHitlDecisionOpened(
  tx: Db,
  values: HitlInsertValues,
  options: CreateHitlRequestOptions = {},
): Promise<void> {
  if (options.silent === true) return;

  // `project_id` and `task_id` are not on the HITL row, and threading them
  // through fifteen call sites is exactly the per-site change this wrapper
  // exists to avoid — so they are read back from the run the row points at.
  // HITL creation is rare (once per human decision), so the extra SELECT costs
  // nothing that matters.
  // No `.limit(1)`: this is a primary-key lookup, so it returns at most one row
  // regardless — and adding the call would oblige every db stub in every suite
  // that reaches a HITL creation to grow a method it does not otherwise need.
  const [run] = (await tx
    .select({
      projectId: runs.projectId,
      companyId: runs.companyId,
      taskId: runs.taskId,
    })
    .from(runs)
    .where(eq(runs.id, values.runId))) as Array<{
    projectId: string | null;
    companyId: string | null;
    taskId: string | null;
  }>;

  if (!run) return;

  // Private local assistants keep their separate store. A retained company owner
  // opens the same native wait fact without fabricating project or task identity.
  if (run.projectId === null && typeof run.companyId !== "string") return;
  const scope =
    run.projectId === null
      ? runDomainEventScope(run)
      : { projectId: run.projectId };

  await emitDomainEvent({
    db: tx,
    kind: "run.needs_input",
    ...scope,
    taskId:
      run.projectId === null ? null : (values.taskId ?? run.taskId ?? null),
    runId: values.runId,
    payload: { hitlRequestId: values.id, kind: values.kind },
  });
}
