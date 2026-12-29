import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { LaunchAgentRunInput, LoadedAgentContext } from "./launch-types";
import type { LaunchRunInput } from "@/lib/services/runs";
import type { PreparedTaskDeliveryAdmission } from "@/lib/tasks/qualification-admission";

import { and, eq, inArray } from "drizzle-orm";

import { agentFlowPredicate } from "./agent-flow-ref";
import { lockAgentEventClaim } from "./event-claims";
import { retryDigest } from "@/lib/agents/retry-digest";

import { assertNativeAgentInputBinding } from "@/lib/orchestrator/native-input";
import { authorizeSourceRestrictions } from "@/lib/brain/knowledge-restrictions";
import {
  tasks,
  agentTriggerAttempts,
  projects,
  runs,
  flows,
  taskLaunchIntents,
} from "@/lib/db/schema";
import { createTask } from "@/lib/services/tasks";
import {
  lockProjectAutomationSource,
  scratchAutomationTriggerRunId,
} from "@/lib/domain-events/project-automation";
import { loadTaskQualificationInput } from "@/lib/tasks/qualification";
import { loadTaskSemanticInput } from "@/lib/tasks/launch-input";
import { agentTargetMetadataToken } from "@/lib/tasks/launch-agent-resolution";
import { taskLaunchSelectedConfiguration } from "@/lib/tasks/launch-refusal";
import { MaisterError } from "@/lib/errors";
import { listWorktrees, statusPorcelain } from "@/lib/worktree";
import { readWorktreeProvenanceMetadata } from "@/lib/worktree-provenance";

const carrierAuthority = Symbol("fresh taskless agent Flow carrier");

type CarrierScope = Readonly<{
  taskId: string;
  projectId: string;
  agentId: string;
  flowId: string;
  triggerEventId: number | null;
  reservedRunId: string | null;
  taskDigest: string;
  metadataDigest: string;
}>;
export type TasklessAgentFlowCarrierAdmission = Readonly<{
  [carrierAuthority]: true;
  scope: CarrierScope;
  admission: PreparedTaskDeliveryAdmission;
}>;

function carrierRefusal(): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "Taskless agent carrier no longer owns its original request",
    {
      details: { reason: "agent_carrier_scope_changed" },
    },
  );
}

function carrierTaskDigest(task: typeof tasks.$inferSelect): string {
  return retryDigest({
    projectId: task.projectId,
    agentId: task.agentId,
    triggerEventId: task.triggerEventId,
    agentEventClaimId: task.agentEventClaimId,
    title: task.title,
    prompt: task.prompt,
    flowId: task.flowId,
    revision: task.revision,
    qualificationInputRevision: task.qualificationInputRevision,
    createdByUserId: task.createdByUserId,
    configuration: taskLaunchSelectedConfiguration(task),
    queuePaused: task.queuePaused,
    triageStatus: task.triageStatus,
    triageFlagOrigin: task.triageFlagOrigin,
    delegationSpec: task.delegationSpec,
  });
}

export function assertPreparedTasklessAgentFlowCarrierAdmission(
  value: TasklessAgentFlowCarrierAdmission,
): void {
  if (value?.[carrierAuthority] !== true) throw carrierRefusal();
}

/** Refuse a mismatched internal caller before allocating any Git workspace. */
export function assertTasklessAgentFlowCarrierInput(
  proof: TasklessAgentFlowCarrierAdmission,
  input: Pick<
    LaunchRunInput,
    "taskId" | "flowId" | "agentId" | "triggerEventId"
  >,
): void {
  assertPreparedTasklessAgentFlowCarrierAdmission(proof);
  const scope = proof.scope;

  if (
    input.taskId !== scope.taskId ||
    input.flowId !== scope.flowId ||
    input.agentId !== scope.agentId ||
    (input.triggerEventId ?? null) !== scope.triggerEventId
  )
    throw carrierRefusal();
}

/** The generated task is an execution carrier, never an exemption for an existing incoming request. */
export async function createTasklessAgentFlowCarrier(
  db: Db,
  context: LoadedAgentContext,
  input: LaunchAgentRunInput,
  flowId: string,
): Promise<
  Readonly<{
    taskId: string;
    deduped: boolean;
    admission: TasklessAgentFlowCarrierAdmission | null;
  }>
> {
  return db.transaction((tx) =>
    createTasklessAgentFlowCarrierInTransaction(
      tx as unknown as Db,
      context,
      input,
      flowId,
    ),
  );
}

async function createTasklessAgentFlowCarrierInTransaction(
  db: Db,
  context: LoadedAgentContext,
  input: LaunchAgentRunInput,
  flowId: string,
): Promise<
  Readonly<{
    taskId: string;
    deduped: boolean;
    admission: TasklessAgentFlowCarrierAdmission | null;
  }>
> {
  if (
    input.taskId != null ||
    context.effective.parsed.kind !== "code_delivery" ||
    !context.effective.parsed.flow ||
    context.agent.id !== input.agentId ||
    context.project.id !== input.projectId ||
    context.link.agentId !== input.agentId ||
    context.link.projectId !== input.projectId
  )
    throw carrierRefusal();
  const [flow] = await db
    .select({ id: flows.id })
    .from(flows)
    .where(
      and(
        eq(flows.id, flowId),
        agentFlowPredicate(input.projectId, context.effective, context.effective.parsed.flow),
      ),
    );

  if (!flow) throw carrierRefusal();
  const nativeInput = assertNativeAgentInputBinding({
    taskId: null,
    taskInput: undefined,
    launchInput: input.nativeInput,
    parentRunId: input.parentRunId ?? null,
    agentId: input.agentId,
  });

  if (nativeInput)
    await authorizeSourceRestrictions(
      db,
      {
        kind: "execution",
        runId: nativeInput.sourceRunId,
        nodeAttemptId: nativeInput.sourceActor.attemptId,
      },
      nativeInput.sourceRestrictions,
    );
  if (input.trigger.source === "domain_event" && input.trigger.eventId != null)
    await lockProjectAutomationSource(
      db,
      input.projectId,
      input.trigger.eventId,
      scratchAutomationTriggerRunId(input.trigger.payload),
    );

  const claim = await lockAgentEventClaim(db, input);

  if (claim?.runId) throw carrierRefusal();
  const created = claim?.taskId
    ? { taskId: claim.taskId, deduped: true }
    : await createTask(
        {
          title: nativeInput
            ? input.agentId
            : `${context.effective.parsed.name} (${input.trigger.source})`,
          prompt: nativeInput ? input.agentId : context.effective.parsed.prompt,
          flowId,
          agentId: input.agentId,
          triggerEventId: input.trigger.eventId ?? null,
          agentTrigger: input.trigger,
        },
        { projectId: input.projectId, actorUserId: null },
        db,
      );

  if (!created.deduped && nativeInput)
    await db
      .update(tasks)
      .set({
        delegationSpec: { kind: "agent", agentId: input.agentId, nativeInput },
        updatedAt: new Date(),
      })
      .where(eq(tasks.id, created.taskId));
  const [task] = await db
    .select()
    .from(tasks)
    .where(
      and(eq(tasks.id, created.taskId), eq(tasks.projectId, input.projectId)),
    );
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, input.projectId));

  if (
    !task ||
    !project ||
    task.revision !== 0 ||
    task.attemptNumber !== 0 ||
    task.createdByUserId !== null ||
    task.agentId !== input.agentId ||
    task.flowId !== flowId ||
    task.agentEventClaimId !== (claim?.id ?? null) ||
    task.triggerEventId !== (input.trigger.eventId ?? null) ||
    (created.deduped &&
      (task.prompt !== context.effective.parsed.prompt ||
        task.title !==
          `${context.effective.parsed.name} (${input.trigger.source})`))
  )
    throw carrierRefusal();
  const semantic = await loadTaskSemanticInput(db, input.projectId, task.id);
  const qualification = await loadTaskQualificationInput(
    db,
    input.projectId,
    task.id,
  );
  const [attempt] = claim
    ? await db
        .select()
        .from(agentTriggerAttempts)
        .where(eq(agentTriggerAttempts.agentEventClaimId, claim.id))
        .limit(1)
    : [];

  if (
    attempt &&
    (attempt.scheduleId !== input.agentScheduleId ||
      attempt.reservedRunId !== input.runId ||
      attempt.projectId !== input.projectId ||
      attempt.sourceAgentId !== input.agentId ||
      (attempt.outcome !== null && attempt.outcome !== "unknown"))
  )
    throw carrierRefusal();
  const scope: CarrierScope = {
    reservedRunId: attempt?.reservedRunId ?? claim?.id ?? null,
    taskId: task.id,
    projectId: input.projectId,
    agentId: input.agentId,
    flowId,
    triggerEventId: input.trigger.eventId ?? null,
    taskDigest: carrierTaskDigest(task),
    metadataDigest: await agentTargetMetadataToken(db, project, {
      agentId: input.agentId,
    }),
  };
  const snapshot = {
    version: 1 as const,
    policyVersion: 1 as const,
    mode: "legacy" as const,
    inputRevision: qualification.inputRevision,
    qualificationId: null,
    qualificationRevision: null,
    evidenceTarget: null,
    evidenceSha: null,
    parent: null,
    carrier: {
      inputSnapshot: semantic.snapshot,
      inputDigest: retryDigest(semantic.snapshot),
      agentId: scope.agentId,
      metadataDigest: scope.metadataDigest,
    },
  };
  const proof: TasklessAgentFlowCarrierAdmission = {
    [carrierAuthority]: true,
    scope,
    admission: {
      snapshot,
      baseCommit: null,
      apply: async (tx) => {
        await assertTasklessAgentFlowCarrierAdmission(tx, proof, {
          taskId: scope.taskId,
          flowId: scope.flowId,
          agentId: scope.agentId,
          triggerEventId: scope.triggerEventId,
        });

        return snapshot;
      },
    },
  };

  return { taskId: task.id, deduped: false, admission: proof };
}

/** A crashed allocator can leave a checkout before it commits its Run.
 * Never reuse a foreign, edited, or moved tree, even at the reserved path. */
export async function hasRecoverableCarrierCheckout(input: {
  projectId: string;
  projectRepoPath: string;
  worktreePath: string;
  runId: string;
  branch: string;
  baseCommit: string;
}): Promise<boolean> {
  const existing = (await listWorktrees(input.projectRepoPath)).find(
    (w) => w.path === input.worktreePath,
  );

  if (!existing) return false;
  const owner = await readWorktreeProvenanceMetadata(input.worktreePath);

  if (
    existing.locked ||
    existing.prunable ||
    existing.bare ||
    existing.head !== input.baseCommit ||
    existing.branch !== "refs/heads/" + input.branch ||
    owner.runId !== input.runId ||
    owner.projectId !== input.projectId ||
    owner.branch !== input.branch ||
    owner.parentRepoPath !== input.projectRepoPath ||
    owner.workspaceKind !== "flow" ||
    (await statusPorcelain({ worktreePath: input.worktreePath })).length > 0
  )
    throw carrierRefusal();

  return true;
}

/** Recheck under the run-insert task lock; a later edit or a second attempt cannot reuse this authority. */
export async function assertTasklessAgentFlowCarrierAdmission(
  db: Db,
  proof: TasklessAgentFlowCarrierAdmission,
  input: Pick<
    LaunchRunInput,
    "taskId" | "flowId" | "agentId" | "triggerEventId"
  >,
): Promise<void> {
  assertPreparedTasklessAgentFlowCarrierAdmission(proof);
  assertTasklessAgentFlowCarrierInput(proof, input);
  const scope = proof.scope;

  const [task] = await db
    .select()
    .from(tasks)
    .where(
      and(eq(tasks.id, scope.taskId), eq(tasks.projectId, scope.projectId)),
    )
    .for("update");
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, scope.projectId));
  const semantic = task
    ? await loadTaskSemanticInput(db, scope.projectId, scope.taskId)
    : null;
  const [existing] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(eq(runs.taskId, scope.taskId))
    .limit(1);
  const [intent] = await db
    .select({ id: taskLaunchIntents.id })
    .from(taskLaunchIntents)
    .where(
      and(
        eq(taskLaunchIntents.taskId, scope.taskId),
        inArray(taskLaunchIntents.state, [
          "queued",
          "preparing",
          "run_bound",
          "held",
        ]),
      ),
    )
    .limit(1);

  if (
    !task ||
    !project ||
    project.archivedAt ||
    task.revision !== 0 ||
    task.attemptNumber !== (scope.triggerEventId == null ? 1 : 0) ||
    carrierTaskDigest(task) !== scope.taskDigest ||
    !semantic ||
    proof.admission.snapshot.version !== 1 ||
    retryDigest(semantic.snapshot) !==
      proof.admission.snapshot.carrier?.inputDigest ||
    existing ||
    intent ||
    (await agentTargetMetadataToken(db, project, {
      agentId: scope.agentId,
    })) !== scope.metadataDigest
  )
    throw carrierRefusal();
}
