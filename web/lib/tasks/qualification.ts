import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHostTransport } from "@/lib/execution-host/contracts";
import type { PublicCredential } from "@/lib/tokens/verify";
import type { QueueWriteFields } from "@/lib/tasks/queue-fields";
import type {
  TaskQualificationMode,
  TaskQualificationValue,
  TaskQualificationRouting,
  TaskQualificationRoutingApplication,
  TaskQualificationRoutingExpected,
  TaskQualificationRoutingProposalSummary,
  TaskQualificationLaunchSnapshot,
} from "@/lib/tasks/qualification-types";

import { createHash } from "node:crypto";

import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { taskTriageAutoEnqueuePredicate } from "@/lib/tasks/qualification-predicates";
import {
  executionAssignments,
  projects,
  projectTokens,
  runs,
  taskQualifications,
  type Run,
  tasks,
  taskLaunchIntents,
  taskLaunchRequests,
  workspaces,
} from "@/lib/db/schema";
import { setTaskQueueFields, validateVerdictRefs } from "@/lib/services/triage";
import { recordTaskActivity, recordTaskTargetActivity, actorForUserId, type SocialActor } from "@/lib/social/activity";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { tokenHasExactScope, tokenHasScope } from "@/lib/tokens/scopes";
import { lockPublicTaskRoutingAuthority } from "@/lib/tasks/qualifier-authority";
import {
  taskQualificationWriteSchema,
  type TaskQualificationWrite,
} from "@/lib/tasks/qualification-schema";
import {
  evaluateAttachmentTaskEligibility,
  taskExecutionTargetFromColumns,
} from "@/lib/tasks/execution-target";
import { tryLockTaskLaunchReservation } from "@/lib/tasks/launch-locks";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { MaisterError } from "@/lib/errors";

import { canonicalCommandJson } from "../../../runtime/command-json";

import { evaluateAgentAutomaticLaunchAuthorization } from "./launch-automatic";
import {
  loadQualifierAnswerAdvances,
  loadTaskQualificationInput,
  matchesQualifierAfterAnswers,
  type TaskQualificationInput,
} from "./qualification-snapshot";
import { qualificationSource } from "./qualification-source";

const log = pino({
  name: "task-qualification",
  level: process.env.LOG_LEVEL ?? "info",
});

export {
  loadTaskQualificationInput,
  type TaskQualificationInput,
} from "./qualification-snapshot";
export { effectiveTaskQualificationPolicy } from "@/lib/agents/qualification-policy";

/** Absence clears only the reviewed override; the creation baseline never changes. */
export async function applyProjectQualificationConfig(
  tx: Db,
  projectId: string,
  configuration: { task_qualification?: TaskQualificationMode },
): Promise<void> {
  const updated = await tx
    .update(projects)
    .set({
      taskQualificationOverride: configuration.task_qualification ?? null,
    })
    .where(eq(projects.id, projectId))
    .returning({ id: projects.id });

  if (!updated.length)
    throw new MaisterError(
      "PRECONDITION",
      "Project qualification policy owner is missing",
      { details: { reason: "qualification_project_missing", projectId } },
    );
  log.info(
    { projectId, mode: configuration.task_qualification ?? "baseline" },
    "project-qualification-config-applied",
  );
}

/** Explicit requalification is a semantic change even when the statement text is identical. */
export async function requireTaskRequalification(
  tx: Db,
  projectId: string,
  taskId: string,
): Promise<void> {
  const rows = await tx
    .update(tasks)
    .set({
      qualificationMode: "required",
      qualificationChildProof: null,
      qualificationInputRevision: sql`${tasks.qualificationInputRevision} + 1`,
    })
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)))
    .returning({ inputRevision: tasks.qualificationInputRevision });

  if (!rows.length)
    throw new MaisterError(
      "PRECONDITION",
      "Task is missing from its requalification project",
      { details: { reason: "qualification_task_missing", projectId, taskId } },
    );
  log.info(
    { projectId, taskId, inputRevision: rows[0].inputRevision },
    "task-requalification-requested",
  );
}

export type TaskQualificationAuthor =
  | { kind: "user"; identity: string; userId: string }
  | {
      kind: "project_token";
      identity: string;
      publicCredential?: PublicCredential;
      tokenId: string;
      userId: string | null;
    }
  | { kind: "agent_run"; runId: string; tokenId: string };
export function summarizeQualificationRouting(
  routing: TaskQualificationRouting | null | undefined,
): TaskQualificationRoutingProposalSummary {
  if (!routing) {
    return {
      targetKind: "none",
      flowId: null,
      attachmentId: null,
      expectedLinkRevision: null,
      runnerId: null,
      baseBranch: null,
      enqueue: false,
      routeDigest: null,
    };
  }

  const targetKind =
    routing.targetKind ??
    (routing.attachmentId ? "agent" : routing.flowId ? "flow" : "none");

  return {
    targetKind,
    flowId: routing.flowId ?? null,
    attachmentId: routing.attachmentId ?? null,
    expectedLinkRevision: routing.expectedLinkRevision ?? null,
    runnerId: routing.runnerId ?? null,
    baseBranch: routing.baseBranch ?? null,
    enqueue: Boolean(routing.enqueue),
    routeDigest: routing.routeDigest ?? null,
  };
}

function qualificationRouteDigest(payload: Record<string, unknown>): string {
  return createHash("sha256")
    .update(canonicalCommandJson(payload))
    .digest("hex");
}

// Older v2 candidates stored omitted runners as null. Use only their frozen
// expectation on the same Flow, leaving the original proposal and digest intact.
function qualifiedFlowRunner(
  route: Pick<
    TaskQualificationRouting,
    "schemaVersion" | "flowId" | "runnerId" | "expected"
  >,
): string | null {
  if (
    route.schemaVersion === 2 &&
    route.flowId !== null &&
    route.flowId === route.expected?.flowId
  ) {
    return route.runnerId ?? route.expected.runnerId;
  }

  return route.runnerId;
}

async function resolveSubmittedQualificationRouting(
  tx: Db,
  input: Readonly<{
    projectId: string;
    task: typeof tasks.$inferSelect;
    request: TaskQualificationWrite;
    /** Bound triage round frozen on the originating qualifier run (F15); null for non-run/unconsented callers. */
    boundTriageRound: string | null;
  }>,
): Promise<TaskQualificationRouting> {
  const { projectId, task, request, boundTriageRound } = input;
  const currentTargetRevision = Number(task.targetRevision ?? 0);

  if (
    request.expectedTargetRevision !== undefined &&
    request.expectedTargetRevision !== currentTargetRevision
  ) {
    throw new MaisterError(
      "CONFLICT",
      "Task execution target changed; reload and reassess",
      {
        details: {
          reason: "qualification_routing_changed",
          targetRevision: currentTargetRevision,
        },
      },
    );
  }

  const expected: TaskQualificationRoutingExpected = {
    flowId: task.flowId ?? null,
    assignedAgentLinkId: task.assignedAgentLinkId ?? null,
    targetRevision: currentTargetRevision,
    runnerId: task.runnerId ?? null,
    baseBranch: task.baseBranch ?? null,
    triageRound: boundTriageRound,
  };

  if (request.routing !== undefined) {
    const resolved = await validateVerdictRefs(
      projectId,
      {
        baseBranch: request.baseBranch ?? task.baseBranch,
        flowId:
          request.routing.targetKind === "flow" ? request.routing.flowId : undefined,
      },
      tx,
    );
    const resolvedBaseBranch = resolved.baseBranch ?? null;

    if (request.routing.targetKind === "none") {
      const routeDigest = qualificationRouteDigest({
        schemaVersion: 2,
        targetKind: "none",
        baseBranch: resolvedBaseBranch,
      });

      return {
        schemaVersion: 2,
        targetKind: "none",
        flowId: null,
        attachmentId: null,
        expectedLinkRevision: null,
        runnerId: null,
        baseBranch: resolvedBaseBranch,
        enqueue: false,
        routeDigest,
        expected,
      };
    }

    if (request.routing.targetKind === "agent") {
      const evaluated = await evaluateAttachmentTaskEligibility(tx, {
        projectId,
        linkId: request.routing.attachmentId,
        requireOptIn: true,
        lockLinkShare: true,
      });

      if (!evaluated.eligible) {
        throw new MaisterError(
          "PRECONDITION",
          "Proposed project agent attachment is not eligible for task assignment",
          {
            details: {
              reason: "target_ineligible",
              blockers: evaluated.blockers,
            },
          },
        );
      }

      if (evaluated.linkRevision !== request.routing.expectedLinkRevision) {
        throw new MaisterError(
          "CONFLICT",
          "Proposed project agent attachment changed; reload task targets and reassess",
          {
            details: {
              reason: "assignment_link_stale",
              expectedLinkRevision: request.routing.expectedLinkRevision,
              actualLinkRevision: evaluated.linkRevision,
            },
          },
        );
      }

      const enqueue = request.routing.enqueue ?? false;
      const routeDigest = qualificationRouteDigest({
        schemaVersion: 2,
        targetKind: "agent",
        attachmentId: evaluated.linkId,
        expectedLinkRevision: evaluated.linkRevision,
        baseBranch: resolvedBaseBranch,
        enqueue,
      });

      return {
        schemaVersion: 2,
        targetKind: "agent",
        flowId: null,
        attachmentId: evaluated.linkId,
        expectedLinkRevision: evaluated.linkRevision,
        runnerId: null,
        baseBranch: resolvedBaseBranch,
        enqueue,
        routeDigest,
        expected,
      };
    }

    // Compare resolved IDs so a Flow ref preserves the same task runner as its UUID.
    const flowId = resolved.flowId ?? null;
    const runnerId = qualifiedFlowRunner({
      schemaVersion: 2,
      flowId,
      runnerId: request.routing.runnerId ?? null,
      expected,
    });

    if (runnerId !== null) await validateVerdictRefs(projectId, { runnerId }, tx);
    const route = {
      schemaVersion: 2,
      targetKind: "flow",
      flowId,
      runnerId,
      baseBranch: resolvedBaseBranch,
      enqueue: request.routing.enqueue ?? false,
    } as const;

    return {
      ...route,
      attachmentId: null,
      expectedLinkRevision: null,
      routeDigest: qualificationRouteDigest(route),
      expected,
    };
  }

  // Legacy routing fields (Flow-only)
  const verdict = await validateVerdictRefs(
    projectId,
    {
      flowId: request.flowId ?? task.flowId,
      runnerId: request.runnerId ?? task.runnerId,
      baseBranch: request.baseBranch ?? task.baseBranch,
    },
    tx,
  );

  return {
    flowId: verdict.flowId ?? null,
    runnerId: verdict.runnerId ?? null,
    baseBranch: verdict.baseBranch ?? null,
    enqueue: request.enqueue ?? false,
    expected,
  };
}

export type TaskQualificationReceipt = {
  qualificationId: string;
  inputRevision: number;
  qualificationRevision: number;
  publicationState: "candidate" | "accepted" | "rejected";
  decision: TaskQualificationValue["decision"];
  publicationReason: string | null;
};
export function taskQualificationReceipt(
  row: typeof taskQualifications.$inferSelect,
): TaskQualificationReceipt {
  return {
    qualificationId: row.id,
    inputRevision: row.inputRevision,
    qualificationRevision: row.revision,
    publicationState: row.publicationState,
    decision: row.value.decision,
    publicationReason: row.publicationReason,
  };
}
export type PreparedTaskQualification = {
  apply: (tx: Db) => Promise<TaskQualificationReceipt>;
};

/** Hold the author's authority through the write, including a receipt replay. */
async function assertQualificationCredential(
  tx: Db,
  projectId: string,
  author: TaskQualificationAuthor,
  sourceAgentId: string | null | undefined,
  targetKind: TaskQualificationRouting["targetKind"],
): Promise<void> {
  if (author.kind === "project_token" && targetKind !== undefined) {
    await lockPublicTaskRoutingAuthority(tx, projectId, author);

    return;
  }
  const userId =
    author.kind === "user"
      ? author.userId
      : author.kind === "project_token"
        ? author.userId
        : null;

  if (userId) {
    if (!(await lockProjectWriteGrant(tx, projectId, userId, ["editTask"])))
      throw new MaisterError(
        "UNAUTHORIZED",
        "The qualification author no longer has task editing authority",
        { details: { reason: "qualification_author_revoked" } },
      );
  }
  if (author.kind !== "user") {
    const [token] = await tx
      .select()
      .from(projectTokens)
      .where(eq(projectTokens.id, author.tokenId))
      .for("update");

    if (
      !token ||
      token.revoked_at ||
      (token.expires_at && token.expires_at.getTime() <= Date.now()) ||
      token.project_id !== projectId ||
      !(targetKind === undefined ? tokenHasScope : tokenHasExactScope)(
        token.scopes,
        "tasks:triage",
      ) ||
      (author.kind === "agent_run" &&
        (token.token_kind !== "agent" ||
          ((token.origin_kind !== null || token.bound_run_id !== null) &&
            (token.origin_kind !== "agent_run" ||
              token.bound_run_id !== author.runId)) ||
          token.name !== `agent-run:${author.runId}` ||
          token.agent_id !== sourceAgentId))
    )
      throw new MaisterError(
        "UNAUTHORIZED",
        "The qualification credential is no longer authorized",
        { details: { reason: "qualification_author_revoked" } },
      );
  }
}

async function assertQualifierInputRevision(
  db: Db,
  runId: string,
  frozen: TaskQualificationLaunchSnapshot,
  current: TaskQualificationInput,
  expectedInputRevision: number,
): Promise<void> {
  if (
    frozen.inputRevision === undefined ||
    (frozen.inputRevision === current.inputRevision &&
      current.inputRevision === expectedInputRevision)
  )
    return;
  if (
    frozen.inputDigest &&
    frozen.inputRevision < current.inputRevision &&
    current.inputRevision === expectedInputRevision
  ) {
    const advances = await loadQualifierAnswerAdvances(db, [runId]);
    if (
      await matchesQualifierAfterAnswers(
        db,
        current,
        {
          inputRevision: frozen.inputRevision,
          inputDigest: frozen.inputDigest,
        },
        advances.get(`${runId}:${current.taskId}`),
      )
    )
      return;
  }
  throw new MaisterError(
    "CONFLICT",
    "Qualifier snapshot input revision no longer matches the task",
    {
      details: {
        reason: "qualification_stale",
        inputRevision: current.inputRevision,
        frozenInputRevision: frozen.inputRevision,
      },
    },
  );
}

/** Git resolution precedes the transaction. Authority and both freshness tokens are rechecked in apply. */
export async function prepareTaskQualification(
  db: Db,
  input: {
    projectId: string;
    taskId: string;
    author: TaskQualificationAuthor;
    request: TaskQualificationWrite;
    queueEdit?: Readonly<{ fields: QueueWriteFields; actor: SocialActor }>;
    humanAuthoring?: Readonly<{
      requestDigest: string;
      evidenceSha: string | null;
    }>;
  },
): Promise<PreparedTaskQualification> {
  const author = input.author;
  const parsed = taskQualificationWriteSchema.safeParse(input.request);

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid structured task qualification", {
      details: { reason: "qualification_invalid", issues: parsed.error.issues },
    });
  const request = parsed.data;

  const queueEdit = input.queueEdit;

  if (queueEdit && author.kind === "user")
    throw new MaisterError("CONFIG", "Only external triage can include a queue edit", {
      details: { reason: "qualification_author_scope" },
    });
  if (
    input.humanAuthoring &&
    (author.kind !== "user" ||
      !/^[a-f0-9]{64}$/.test(input.humanAuthoring.requestDigest))
  )
    throw new MaisterError("CONFIG", "Invalid human authoring provenance", {
      details: { reason: "qualification_author_scope" },
    });
  const payloadDigest =
    input.humanAuthoring?.requestDigest ??
    createHash("sha256")
      .update(
        canonicalCommandJson({
          request,
          // Keep historical no-edit digests stable. A clear is a distinct edit.
          ...(queueEdit ? { queueFields: queueEdit.fields } : {}),
          author:
            author.kind === "agent_run"
              ? { kind: author.kind, runId: author.runId }
              : { kind: author.kind, identity: author.identity },
        }),
      )
      .digest("hex");
  const [existing] = await db
    .select()
    .from(taskQualifications)
    .where(
      and(
        eq(taskQualifications.projectId, input.projectId),
        eq(taskQualifications.taskId, input.taskId),
        eq(taskQualifications.inputRevision, request.expectedInputRevision),
        eq(taskQualifications.requestKey, request.requestKey),
      ),
    )
    .limit(1);

  if (existing && existing.payloadDigest !== payloadDigest)
    throw new MaisterError(
      "CONFLICT",
      "Qualification request key was reused with another payload",
      { details: { reason: "qualification_request_conflict" } },
    );
  const before = await loadTaskQualificationInput(
    db,
    input.projectId,
    input.taskId,
  );

  if (
    !existing &&
    request.baseBranch !== undefined &&
    request.baseBranch !== before.target
  )
    throw new MaisterError(
      "CONFLICT",
      "Change the task target before assessing its new revision",
      { details: { reason: "qualification_target_changed" } },
    );
  const sourceRun =
    author.kind === "agent_run"
      ? (await db.select().from(runs).where(eq(runs.id, author.runId)))[0]
      : null;
  const frozen = sourceRun?.taskQualificationSnapshot;

  if (
    author.kind === "agent_run" &&
    (!sourceRun ||
      sourceRun.projectId !== input.projectId ||
      sourceRun.taskId !== input.taskId ||
      sourceRun.runKind !== "agent" ||
      sourceRun.agentKind !== "operational" ||
      sourceRun.resultContract?.kind !== "agent_operational" ||
      sourceRun.resultContract.definition.taskQualification?.role !==
        "qualifier" ||
      frozen?.role !== "qualifier" ||
      (!existing && frozen.target !== before.target) ||
      !frozen.sha)
  )
    throw new MaisterError(
      "PRECONDITION",
      "A task assessment requires its bound qualifier evidence run",
      { details: { reason: "qualification_author_scope" } },
    );
  if (!existing && author.kind === "agent_run" && frozen)
    await assertQualifierInputRevision(
      db,
      author.runId,
      frozen,
      before,
      request.expectedInputRevision,
    );
  const [project] = await db
    .select({ repoPath: projects.repoPath })
    .from(projects)
    .where(eq(projects.id, input.projectId));

  if (!project)
    throw new MaisterError("PRECONDITION", "Qualification project is missing");
  const proof =
    !existing &&
    !frozen?.sha &&
    (request.qualification.decision === "ready" ||
      input.humanAuthoring?.evidenceSha)
      ? await qualificationSource(
          db,
          {
            projectId: input.projectId,
            repoPath: project.repoPath,
            branch: before.target,
          },
          author.kind === "agent_run" ? null : author.userId,
        )
      : null;
  const evidenceSha = existing
    ? existing.evidenceSha
    : (frozen?.sha ?? proof?.commit ?? null);

  if (
    !existing &&
    input.humanAuthoring &&
    input.humanAuthoring.evidenceSha !== evidenceSha
  )
    throw new MaisterError(
      "CONFLICT",
      "Repository evidence changed while assessing",
      {
        details: { reason: "qualification_stale" },
      },
    );

  return {
    apply: async (tx) => {
      // Canonical lock order: lock `projects FOR SHARE` before `runs`/`tasks`/
      // `agent_project_links` when an agent routing proposal will share-lock the link.
      if (request.routing?.targetKind === "agent") {
        await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, input.projectId))
          .for("share");
      }
      const source =
        author.kind === "agent_run"
          ? (
              await tx
                .select()
                .from(runs)
                .where(eq(runs.id, author.runId))
                .for("update")
            )[0]
          : null;
      const sourceAgentId = source?.sourceAgentId ?? source?.agentId;

      if (author.kind === "agent_run" && !sourceAgentId)
        throw new MaisterError(
          "PRECONDITION",
          "Qualifier source identity is unavailable",
          { details: { reason: "qualification_author_identity_missing" } },
        );
      // Lock project authority before the task, in the same order as opt-out.
      await assertQualificationCredential(
        tx,
        input.projectId,
        author,
        sourceAgentId,
        request.routing?.targetKind,
      );
      const [task] = await tx
        .select()
        .from(tasks)
        .where(
          and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)),
        )
        .for("update");

      if (!task)
        throw new MaisterError("PRECONDITION", "Qualification task is missing");
      if (
        author.kind === "agent_run" &&
        (!source ||
          source.status !== "Running" ||
          source.runKind !== "agent" ||
          source.agentKind !== "operational" ||
          source.resultContract?.kind !== "agent_operational" ||
          source.resultContract.definition.taskQualification?.role !==
            "qualifier" ||
          source.taskQualificationSnapshot?.role !== "qualifier" ||
          source.taskQualificationSnapshot.taskId !== task.id ||
          source.taskId !== task.id ||
          source.projectId !== input.projectId)
      )
        throw new MaisterError(
          "CONFLICT",
          "The qualifier run no longer owns an active assessment",
          { details: { reason: "qualification_author_inactive" } },
        );
      const [replay] = await tx
        .select()
        .from(taskQualifications)
        .where(
          and(
            eq(taskQualifications.taskId, task.id),
            eq(taskQualifications.inputRevision, request.expectedInputRevision),
            eq(taskQualifications.requestKey, request.requestKey),
          ),
        )
        .limit(1);

      if (replay) {
        if (replay.payloadDigest !== payloadDigest)
          throw new MaisterError(
            "CONFLICT",
            "Qualification request key was reused with another payload",
            { details: { reason: "qualification_request_conflict" } },
          );

        log.debug(
          { taskId: task.id, qualificationId: replay.id, queueEdit: !!queueEdit },
          "task-qualification-replayed",
        );
        return taskQualificationReceipt(replay);
      }
      // Terminal status prevents new writes, including those with a new request key.
      if (task.status === "Done" || task.status === "Abandoned")
        throw new MaisterError("PRECONDITION", "Terminal tasks cannot be qualified", {
          details: { reason: "task_terminal" },
        });
      await proof?.verify?.(tx);
      const current = await loadTaskQualificationInput(
        tx,
        input.projectId,
        task.id,
      );

      if (author.kind === "agent_run" && current.mode === "legacy")
        throw new MaisterError(
          "PRECONDITION",
          "Explicitly opt this task into qualification before submitting an assessment",
          { details: { reason: "qualification_not_required" } },
        );
      if (
        current.inputRevision !== request.expectedInputRevision ||
        current.inputDigest !== before.inputDigest ||
        current.currentQualificationRevision !==
          request.expectedQualificationRevision
      )
        throw new MaisterError(
          "CONFLICT",
          "Task input or current qualification changed; reload and reassess",
          {
            details: {
              reason: "qualification_stale",
              inputRevision: current.inputRevision,
              qualificationRevision: current.currentQualificationRevision,
            },
          },
        );
      if (author.kind === "agent_run") {
        const [prior] = await tx
          .select({ id: taskQualifications.id })
          .from(taskQualifications)
          .where(
            and(
              eq(taskQualifications.taskId, task.id),
              eq(taskQualifications.originalRunId, author.runId),
              eq(taskQualifications.inputRevision, current.inputRevision),
            ),
          )
          .limit(1);

        if (prior)
          throw new MaisterError(
            "CONFLICT",
            "This run already submitted an assessment for this input revision",
            {
              details: {
                reason: "qualification_candidate_exists",
                qualificationId: prior.id,
              },
            },
          );
      }
      if (author.kind !== "agent_run" && current.mode !== "required") {
        await tx
          .update(tasks)
          .set({ qualificationMode: "required", qualificationChildProof: null })
          .where(eq(tasks.id, task.id));
      }
      if (author.kind === "agent_run" && source?.taskQualificationSnapshot)
        await assertQualifierInputRevision(
          tx,
          author.runId,
          source.taskQualificationSnapshot,
          current,
          request.expectedInputRevision,
        );
      const routing = await resolveSubmittedQualificationRouting(tx, {
        projectId: input.projectId,
        task,
        request,
        boundTriageRound:
          author.kind === "agent_run"
            ? (source?.taskQualificationSnapshot?.triageRound ?? null)
            : null,
      });
      const [allocation] = await tx
        .update(tasks)
        .set({
          qualificationRevisionCounter: sql`${tasks.qualificationRevisionCounter} + 1`,
        })
        .where(eq(tasks.id, task.id))
        .returning({ revision: tasks.qualificationRevisionCounter });
      const agent = author.kind === "agent_run";
      const [assessment] = await tx
        .insert(taskQualifications)
        .values({
          projectId: input.projectId,
          taskId: task.id,
          revision: allocation.revision,
          inputRevision: current.inputRevision,
          inputDigest: current.inputDigest,
          requestKey: request.requestKey,
          payloadDigest,
          expectedQualificationRevision: request.expectedQualificationRevision,
          authorKind: author.kind,
          authorIdentity: agent ? sourceAgentId! : author.identity,
          authorTokenId: author.kind === "user" ? null : author.tokenId,
          authorUserId: agent ? null : author.userId,
          authorRunId: agent ? author.runId : null,
          originalRunId: agent ? author.runId : null,
          evidenceTarget: before.target,
          evidenceSha,
          value: request.qualification,
          routing,
          publicationState: agent ? "candidate" : "accepted",
          publishedAt: agent ? null : new Date(),
        })
        .returning();

      let routingApplication: TaskQualificationRoutingApplication | null = null;

      if (agent) {
        log.info(
          {
            taskId: task.id,
            runId: author.runId,
            qualificationId: assessment.id,
            revision: assessment.revision,
            inputRevision: current.inputRevision,
            targetKind: summarizeQualificationRouting(routing).targetKind,
            routeDigest: routing.routeDigest ?? null,
          },
          "task-qualification-candidate-staged",
        );
        await emitDomainEvent({
          db: tx,
          kind: "task.qualification_changed",
          projectId: input.projectId,
          taskId: task.id,
          runId: author.runId,
          payload: {
            projectId: input.projectId,
            taskId: task.id,
            inputRevision: current.inputRevision,
            qualificationRevision: current.currentQualificationRevision,
          },
        });
      } else {
        routingApplication = await acceptTaskQualification(tx, assessment, {
          actor: actorForUserId(author.userId),
        });
      }
      await recordTaskActivity(tx, {
        projectId: input.projectId,
        taskId: task.id,
        actor: agent
          ? { type: "agent", id: sourceAgentId! }
          : actorForUserId(author.userId),
        eventKind: "triage_set",
        payload: {
          qualificationId: assessment.id,
          qualificationRevision: assessment.revision,
          publicationState: assessment.publicationState,
          decision: assessment.value.decision,
          ...(routingApplication ? { routingApplication } : {}),
        },
      });
      // The locked replay check above covers both the assessment and its queue activity.
      if (queueEdit)
        await setTaskQueueFields(tx, {
          projectId: input.projectId,
          taskId: task.id,
          actor: queueEdit.actor,
          queueFields: queueEdit.fields,
        });
      log.info(
        {
          taskId: task.id,
          qualificationId: assessment.id,
          queueEdit: !!queueEdit,
          revision: assessment.revision,
          inputRevision: current.inputRevision,
          state: assessment.publicationState,
          decision: assessment.value.decision,
        },
        "task-qualification-submitted",
      );

      return taskQualificationReceipt(assessment);
    },
  };
}

async function acceptTaskQualification(
  tx: Db,
  assessment: typeof taskQualifications.$inferSelect,
  options: Readonly<{
    actor:
      | { type: "user"; id: string }
      | { type: "agent"; id: string }
      | { type: "system"; id: null };
  }>,
): Promise<TaskQualificationRoutingApplication> {
  const routing = assessment.routing;
  const proposal = summarizeQualificationRouting(routing);
  const ready = assessment.value.decision === "ready";
  const reservationLocked = await tryLockTaskLaunchReservation(
    tx,
    assessment.taskId,
  );
  const [current] = await tx
    .select()
    .from(tasks)
    .where(eq(tasks.id, assessment.taskId));
  const retainFlag =
    current?.triageStatus === "flagged" &&
    current.triageFlagOrigin !== "qualification";
  const [activeIntent] = await tx
    .select({ id: taskLaunchIntents.id })
    .from(taskLaunchIntents)
    .where(
      and(
        eq(taskLaunchIntents.taskId, assessment.taskId),
        sql`${taskLaunchIntents.state} IN ('queued','preparing','run_bound','held')`,
      ),
    )
    .limit(1);
  const [pendingSourceRequest] = activeIntent
    ? [undefined]
    : await tx
        .select({ id: taskLaunchRequests.id })
        .from(taskLaunchRequests)
        .where(
          and(
            eq(taskLaunchRequests.taskId, assessment.taskId),
            eq(taskLaunchRequests.policyVersion, 2),
            eq(taskLaunchRequests.reservationLane, "ordinary"),
            inArray(taskLaunchRequests.state, ["pending_source", "held"]),
          ),
        )
        .limit(1);
  const [livePrimaryRun] =
    activeIntent || pendingSourceRequest
      ? [undefined]
      : await tx
          .select({ id: runs.id })
          .from(runs)
          .where(
            and(
              eq(runs.taskId, assessment.taskId),
              eq(runs.projectId, assessment.projectId),
              inArray(runs.status, [
                "Pending",
                "Running",
                "Review",
                "NeedsInput",
                "NeedsInputIdle",
                "HumanWorking",
                "WaitingOnChildren",
                "Waiting",
              ]),
              sql`(${runs.executionRole} = 'primary' OR (${runs.executionRole} IS NULL AND ${runs.runKind} = 'flow'))`,
            ),
          )
          .limit(1);
  const hasActiveLaunch = Boolean(
    activeIntent || pendingSourceRequest || livePrimaryRun,
  );

  const proposesAgent =
    proposal.targetKind === "agent" && proposal.attachmentId !== null;
  const proposesFlow =
    proposal.targetKind === "flow" && proposal.flowId !== null;
  const proposesTarget = proposesAgent || proposesFlow;
  const sameTarget =
    (proposesAgent &&
      current.assignedAgentLinkId === proposal.attachmentId &&
      current.flowId === null) ||
    (proposesFlow &&
      current.flowId === proposal.flowId &&
      current.assignedAgentLinkId === null);
  const changesTarget = proposesTarget && !sameTarget;
  const targetProtected =
    changesTarget &&
    (current.assignedAgentLinkId !== null ||
      current.targetSource === "explicit" ||
      current.flowId !== null);

  let consumedConsent = false;
  let consumedConsentActorUserId: string | null = null;
  let consumedConsentTriageRound: string | null = null;

  if (
    targetProtected &&
    reservationLocked &&
    !hasActiveLaunch &&
    !retainFlag &&
    ready &&
    assessment.authorKind === "agent_run" &&
    assessment.authorRunId !== null &&
    current.reassignmentConsent !== null
  ) {
    const consent = current.reassignmentConsent;
    const expectedRound = routing.expected?.triageRound ?? null;
    const [qualifierRun] = await tx
      .select({ taskQualificationSnapshot: runs.taskQualificationSnapshot })
      .from(runs)
      .where(
        and(
          eq(runs.id, assessment.authorRunId),
          eq(runs.projectId, assessment.projectId),
          eq(runs.taskId, assessment.taskId),
        ),
      )
      .limit(1);
    const frozenSnapshot = qualifierRun?.taskQualificationSnapshot;
    const frozenRoundMatches =
      frozenSnapshot?.role === "qualifier" &&
      frozenSnapshot.triageRound === consent.triageRound;
    let frozenInputMatches =
      consent.continuedByRunId === undefined &&
      (frozenSnapshot?.inputRevision === undefined ||
        frozenSnapshot.inputRevision === consent.inputRevision);

    // Reconstruct the original grant only from this qualifier's own answers.
    if (
      consent.continuedByRunId === assessment.authorRunId &&
      consent.sourceInputRevision != null &&
      frozenSnapshot?.inputDigest &&
      frozenSnapshot.inputRevision === consent.sourceInputRevision + 1
    ) {
      const [qualificationInput, advances] = await Promise.all([
        loadTaskQualificationInput(tx, assessment.projectId, assessment.taskId),
        loadQualifierAnswerAdvances(tx, [assessment.authorRunId]),
      ]);

      frozenInputMatches = await matchesQualifierAfterAnswers(
        tx,
        qualificationInput,
        { inputRevision: frozenSnapshot.inputRevision, inputDigest: frozenSnapshot.inputDigest },
        advances.get(`${assessment.authorRunId}:${assessment.taskId}`),
      );
    }

    if (
      consent.version === 1 &&
      consent.targetRevision === Number(current.targetRevision ?? 0) &&
      consent.inputRevision === assessment.inputRevision &&
      current.qualificationInputRevision === assessment.inputRevision &&
      expectedRound !== null &&
      expectedRound === consent.triageRound &&
      frozenRoundMatches &&
      frozenInputMatches &&
      (await lockProjectWriteGrant(
        tx,
        assessment.projectId,
        consent.actorUserId,
        ["editTask"],
      ))
    ) {
      consumedConsent = true;
      consumedConsentActorUserId = consent.actorUserId;
      consumedConsentTriageRound = consent.triageRound;
    }
  }

  const outcome: TaskQualificationRoutingApplication["outcome"] =
    !reservationLocked
      ? "not_applied_lock_contended"
      : hasActiveLaunch
        ? "not_applied_active_launch"
        : retainFlag
          ? "not_applied_independent_hold"
          : !ready || !proposesTarget
            ? "not_applied_no_route"
            : targetProtected && !consumedConsent
              ? "not_applied_target_protected"
              : "applied";

  const applyRouting = outcome === "applied";
  const canArmFromAssessment =
    reservationLocked && !hasActiveLaunch && !retainFlag && applyRouting;
  // ADR-255 (P5/DAR-06): Flow auto-enqueue preserves existing behavior;
  // direct-agent auto-enqueue requires all five joint axes (project opt-in,
  // enabled automatic link, accepted ready assessment, permitted launch_intent,
  // and explicit enqueue proposal).
  let agentAutoDecision: Awaited<
    ReturnType<typeof evaluateAgentAutomaticLaunchAuthorization>
  > | null = null;

  if (applyRouting && ready && proposesAgent && proposal.attachmentId !== null) {
    agentAutoDecision = await evaluateAgentAutomaticLaunchAuthorization(tx, {
      projectId: assessment.projectId,
      taskId: assessment.taskId,
      attachmentId: proposal.attachmentId,
      launchIntent: current.launchIntent,
      assessmentAcceptedReady: true,
      explicitEnqueueOrArm: proposal.enqueue,
      proposal: {
        targetKind: proposal.targetKind,
        attachmentId: proposal.attachmentId,
        expectedLinkRevision: proposal.expectedLinkRevision,
        enqueue: proposal.enqueue,
      },
      stage: "qualification_arm",
    });
  }

  const enqueue =
    applyRouting &&
    ready &&
    ((proposesFlow && proposal.enqueue && proposal.flowId !== null) ||
      (proposesAgent && Boolean(agentAutoDecision?.authorized)));
  const intentPermitted =
    current.launchIntent === null ||
    current.launchIntent === "triage_then_launch";
  const willArm = canArmFromAssessment && enqueue && intentPermitted;
  const arm = sql`${enqueue} AND ${taskTriageAutoEnqueuePredicate()}`;

  const nextFlowId = applyRouting
    ? proposesFlow
      ? proposal.flowId
      : null
    : current.flowId;
  const nextAssignedAgentLinkId = applyRouting
    ? proposesAgent
      ? proposal.attachmentId
      : null
    : current.assignedAgentLinkId;
  const nextRunnerId = applyRouting
    ? proposesFlow
      ? qualifiedFlowRunner(routing)
      : null
    : current.runnerId;
  const previousTargetRevision = Number(current.targetRevision ?? 0);

  await tx
    .update(tasks)
    .set({
      currentQualificationId: assessment.id,
      currentQualificationRevision: assessment.revision,
      triageStatus: retainFlag ? "flagged" : ready ? "triaged" : "flagged",
      triageFlagOrigin: retainFlag
        ? current.triageFlagOrigin
        : ready
          ? null
          : "qualification",
      flowId: nextFlowId,
      assignedAgentLinkId: nextAssignedAgentLinkId,
      runnerId: nextRunnerId,
      ...(applyRouting && (changesTarget || nextRunnerId !== current.runnerId)
        ? { revision: sql`${tasks.revision} + 1` }
        : {}),
      ...(applyRouting && changesTarget
        ? {
            targetRevision: sql`${tasks.targetRevision} + 1`,
            targetSource: "triage" as const,
          }
        : {}),
      // Publication terminates its own round even if contention prevents
      // routing. A stale qualifier cannot retire a newer round's consent.
      ...(current.reassignmentConsent &&
        routing.expected?.triageRound === current.reassignmentConsent.triageRound
        ? { reassignmentConsent: null }
        : {}),
      // F16: replacing the accepted assessment without applying a matching
      // enqueue=true route MUST disarm any prior automatic launch authorization.
      launchMode: willArm
        ? sql`CASE WHEN ${arm} THEN 'auto' ELSE NULL END`
        : null,
      launchArmedAt: willArm
        ? sql`CASE WHEN ${arm} THEN ${new Date()}::timestamptz ELSE NULL END`
        : null,
      queueClaimedAt: null,
    })
    .where(eq(tasks.id, assessment.taskId));

  if (willArm) {
    log.info(
      {
        taskId: assessment.taskId,
        projectId: assessment.projectId,
        qualificationId: assessment.id,
        targetKind: proposal.targetKind,
        flowId: nextFlowId,
        attachmentId: nextAssignedAgentLinkId,
      },
      "task-automatic-launch-armed",
    );
  } else if (current.launchMode === "auto" || proposal.enqueue) {
    log.info(
      {
        taskId: assessment.taskId,
        projectId: assessment.projectId,
        qualificationId: assessment.id,
        targetKind: proposal.targetKind,
        attachmentId: nextAssignedAgentLinkId,
        previousLaunchMode: current.launchMode,
        reason:
          agentAutoDecision?.reason ??
          (!intentPermitted ? "launch_automation_not_armed" : outcome),
      },
      "task-automatic-launch-disarmed",
    );
  }

  if (applyRouting && changesTarget) {
    await recordTaskTargetActivity(tx, {
      projectId: assessment.projectId,
      taskId: assessment.taskId,
      actor: options.actor,
      payload: {
        previousTarget: taskExecutionTargetFromColumns({
          flowId: current.flowId ?? null,
          assignedAgentLinkId: current.assignedAgentLinkId ?? null,
        }),
        nextTarget: taskExecutionTargetFromColumns({
          flowId: nextFlowId ?? null,
          assignedAgentLinkId: nextAssignedAgentLinkId ?? null,
        }),
        previousTargetRevision,
        nextTargetRevision: previousTargetRevision + 1,
        targetSource: "triage",
        qualificationId: assessment.id,
        consumedConsent,
        ...(consumedConsentActorUserId
          ? { consumedConsentActorUserId }
          : {}),
        ...(consumedConsentTriageRound
          ? { triageRound: consumedConsentTriageRound }
          : {}),
      },
    });
    log.info(
      {
        taskId: assessment.taskId,
        qualificationId: assessment.id,
        targetKind: proposal.targetKind,
        flowId: nextFlowId,
        attachmentId: nextAssignedAgentLinkId,
        previousTargetRevision,
        nextTargetRevision: previousTargetRevision + 1,
        consumedConsent,
      },
      "qualification-routing-applied",
    );
  } else if (applyRouting) {
    log.info(
      {
        taskId: assessment.taskId,
        qualificationId: assessment.id,
        targetKind: proposal.targetKind,
        targetRevision: previousTargetRevision,
        runnerChanged: nextRunnerId !== current.runnerId,
      },
      "[FIX:assignment] Applied qualification to existing execution target",
    );
  } else {
    log.info(
      {
        taskId: assessment.taskId,
        qualificationId: assessment.id,
        intentId: activeIntent?.id ?? null,
        outcome,
        targetKind: proposal.targetKind,
      },
      "qualification-routing-retained-as-suggestion",
    );
  }

  return {
    outcome,
    intentId: activeIntent?.id ?? null,
    consumedConsent,
    proposal,
  };
}

type QualificationPublication = {
  reason: string | null;
  publish: () => Promise<void>;
};

/** Resolve repository evidence before the source-run/task publication locks. */
export async function prepareQualificationPublication(
  db: Db,
  run: Pick<
    Run,
    | "id"
    | "projectId"
    | "sourceAgentId"
    | "agentId"
    | "operationalIntegrityBaseline"
    | "taskQualificationSnapshot"
    | "resultContract"
    | "taskId"
  > &
    Partial<Pick<Run, "executionAssignmentId">>,
  opts: { transport?: ExecutionHostTransport } = {},
): Promise<
  (
    tx: Db,
    successful: boolean,
    references: Array<{ kind: string; id: string; state: string }>,
  ) => Promise<QualificationPublication>
> {
  const frozen: TaskQualificationLaunchSnapshot | null =
    run.taskQualificationSnapshot;
  const declaredRole =
    run.resultContract?.kind === "agent_operational"
      ? (run.resultContract.definition.taskQualification?.role ?? null)
      : null;

  const projectId = run.projectId;

  if (projectId === null)
    return async () => ({
      reason:
        declaredRole !== null || frozen !== null
          ? "qualification_snapshot_invalid"
          : null,
      publish: async () => {},
    });

  if (
    declaredRole !== (frozen?.role ?? null) ||
    (frozen?.role === "qualifier" && frozen.taskId !== run.taskId)
  ) {
    return async () => ({
      reason: "qualification_snapshot_invalid",
      publish: async () => {},
    });
  }
  let currentProof: Awaited<ReturnType<typeof qualificationSource>> | undefined;

  if (frozen?.role === "qualifier" && frozen.target) {
    const [project] = await db
      .select({ repoPath: projects.repoPath })
      .from(projects)
      .where(eq(projects.id, projectId));

    if (project) {
      let hostId: string | undefined;

      if (run.executionAssignmentId) {
        const [assign] = await db
          .select({ executionHostId: executionAssignments.executionHostId })
          .from(executionAssignments)
          .where(eq(executionAssignments.id, run.executionAssignmentId))
          .limit(1);

        hostId = assign?.executionHostId;
      }
      if (!hostId) {
        const [ws] = await db
          .select({ executionHostId: workspaces.executionHostId })
          .from(workspaces)
          .where(
            and(
              eq(workspaces.runId, run.id),
              eq(workspaces.ownershipKind, "host_owned"),
              isNull(workspaces.removedAt),
            ),
          )
          .limit(1);

        hostId = ws?.executionHostId ?? undefined;
      }
      try {
        currentProof = await qualificationSource(db, {
          projectId,
          repoPath: project.repoPath,
          branch: frozen.target,
          ...(hostId ? { hostId } : {}),
          ...(opts.transport ? { transport: opts.transport } : {}),
        });
      } catch (error) {
        log.warn(
          {
            runId: run.id,
            errorType: error instanceof Error ? error.name : "unknown",
          },
          "qualification-terminal-evidence-unavailable",
        );
      }
    }
  }

  return async (tx, successful, references) => {
    if (frozen?.role !== "qualifier")
      return { reason: null, publish: async () => {} };
    // Serialize agent publication with project opt-out. Settings updates lock
    // the project before scanning tasks, including those newly armed here.
    await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for("share");
    const [task] = await tx
      .select()
      .from(tasks)
      .where(
        and(eq(tasks.id, frozen.taskId ?? ""), eq(tasks.projectId, projectId)),
      )
      .for("update");

    await currentProof?.verify?.(tx);
    const currentSha = currentProof?.commit ?? null;
    const candidates = await tx
      .select()
      .from(taskQualifications)
      .where(
        and(
          eq(taskQualifications.originalRunId, run.id),
          eq(taskQualifications.publicationState, "candidate"),
        ),
      )
      .orderBy(asc(taskQualifications.revision))
      .limit(1001)
      .for("update");

    if (candidates.length > 1000)
      throw new MaisterError(
        "PRECONDITION",
        "Qualifier candidate history exceeds the supported bound",
        { details: { reason: "qualification_candidate_limit", runId: run.id } },
      );
    const current = task
      ? await loadTaskQualificationInput(tx, projectId, task.id)
      : null;
    const candidate = candidates.at(-1);
    let reason: string | null = !successful
      ? "qualification_source_failed"
      : !current
        ? "qualification_task_missing"
        : null;

    if (task?.status === "Done" || task?.status === "Abandoned")
      reason = "qualification_stale";
    if (!reason && candidate && current) {
      if (
        candidate.taskId !== current.taskId ||
        candidate.projectId !== current.projectId ||
        candidate.authorIdentity !== (run.sourceAgentId ?? run.agentId) ||
        candidate.evidenceTarget !== frozen.target ||
        candidate.evidenceSha !== frozen.sha ||
        run.operationalIntegrityBaseline?.head !== frozen.sha
      )
        reason = "qualification_author_scope";
      else if (
        candidate.inputRevision !== current.inputRevision ||
        candidate.inputDigest !== current.inputDigest ||
        candidate.expectedQualificationRevision !==
          current.currentQualificationRevision ||
        current.target !== frozen.target
      )
        reason = "qualification_stale";
      else if (currentSha === null)
        reason = "qualification_evidence_unavailable";
      else if (currentSha !== frozen.sha)
        reason = "qualification_evidence_stale";
      else if (
        !references.some(
          (ref) =>
            ref.kind === "other" &&
            ref.id === candidate.id &&
            ref.state === "confirmed",
        )
      )
        reason = "qualification_reference_missing";
      else if (
        candidate.routing.expected &&
        (candidate.routing.expected.flowId !== (task!.flowId ?? null) ||
          candidate.routing.expected.runnerId !== (task!.runnerId ?? null) ||
          candidate.routing.expected.baseBranch !==
            (task!.baseBranch ?? null) ||
          (candidate.routing.expected.assignedAgentLinkId !== undefined &&
            candidate.routing.expected.assignedAgentLinkId !==
              (task!.assignedAgentLinkId ?? null)) ||
          (candidate.routing.expected.targetRevision !== undefined &&
            candidate.routing.expected.targetRevision !==
              Number(task!.targetRevision ?? 0)))
      )
        reason = "qualification_routing_changed";
      else {
        try {
          await assertQualificationCredential(
            tx,
            projectId,
            {
              kind: "agent_run",
              runId: run.id,
              tokenId: candidate.authorTokenId!,
            },
            run.sourceAgentId ?? run.agentId,
            candidate.routing.targetKind,
          );
          const proposal = summarizeQualificationRouting(candidate.routing);

          if (proposal.targetKind === "agent") {
            const evaluated = await evaluateAttachmentTaskEligibility(tx, {
              projectId,
              linkId: proposal.attachmentId!,
              requireOptIn: true,
              lockLinkShare: true,
            });

            if (
              !evaluated.eligible ||
              evaluated.linkRevision !== proposal.expectedLinkRevision
            ) {
              throw new MaisterError(
                "PRECONDITION",
                "Proposed agent attachment is no longer eligible or changed revision",
                { details: { reason: "qualification_routing_unavailable" } },
              );
            }
          } else if (proposal.targetKind === "flow") {
            await validateVerdictRefs(
              projectId,
              {
                ...candidate.routing,
                runnerId: qualifiedFlowRunner(candidate.routing),
              },
              tx,
            );
          }
        } catch (error) {
          if (!(error instanceof MaisterError)) throw error;
          if (
            !["UNAUTHORIZED", "PRECONDITION", "CONFIG", "NOT_FOUND"].includes(
              error.code,
            )
          )
            throw error;
          reason =
            error.code === "UNAUTHORIZED"
              ? "qualification_author_revoked"
              : "qualification_routing_unavailable";
        }
      }
    }
    if (!reason && !candidate && current) {
      const [accepted] = current.currentQualificationId
        ? await tx
            .select()
            .from(taskQualifications)
            .where(eq(taskQualifications.id, current.currentQualificationId))
        : [];

      if (
        !accepted ||
        accepted.publicationState !== "accepted" ||
        accepted.inputRevision !== current.inputRevision ||
        accepted.inputDigest !== current.inputDigest
      )
        reason = "qualification_missing";
    }
    const reject = candidates.filter(
      (item) => reason !== null || item.id !== candidate?.id,
    );

    for (const item of reject)
      await tx
        .update(taskQualifications)
        .set({
          publicationState: "rejected",
          publicationReason: reason ?? "qualification_superseded",
          publishedAt: new Date(),
        })
        .where(eq(taskQualifications.id, item.id));
    if (reject.length)
      await emitDomainEvent({
        db: tx,
        kind: "task.qualification_changed",
        projectId: projectId,
        taskId: frozen.taskId,
        runId: run.id,
        payload: {
          projectId: projectId,
          taskId: frozen.taskId,
          inputRevision: current?.inputRevision ?? 0,
          qualificationRevision: current?.currentQualificationRevision ?? null,
        },
      });
    log.info(
      {
        runId: run.id,
        qualificationId: candidate?.id ?? null,
        inputRevision: current?.inputRevision,
        reason,
      },
      "qualification-terminal-publication-checked",
    );

    return {
      reason,
      publish: async () => {
        if (reason || !candidate) return;
        await tx
          .update(taskQualifications)
          .set({ publicationState: "accepted", publishedAt: new Date() })
          .where(eq(taskQualifications.id, candidate.id));
        log.info(
          {
            runId: run.id,
            taskId: candidate.taskId,
            qualificationId: candidate.id,
            revision: candidate.revision,
          },
          "qualification-terminal-accepted",
        );
        const actor =
          run.sourceAgentId || run.agentId
            ? ({
                type: "agent",
                id: (run.sourceAgentId ?? run.agentId)!,
              } as const)
            : ({ type: "system", id: null } as const);
        const routingApplication = await acceptTaskQualification(
          tx,
          candidate,
          { actor },
        );

        await recordTaskActivity(tx, {
          projectId,
          taskId: candidate.taskId,
          actor,
          eventKind: "triage_set",
          payload: {
            qualificationId: candidate.id,
            qualificationRevision: candidate.revision,
            publicationState: "accepted",
            sourceRunId: run.id,
            decision: candidate.value.decision,
            routingApplication,
          },
        });
        await emitDomainEvent({
          db: tx,
          kind: "task.qualification_changed",
          projectId: projectId,
          taskId: candidate.taskId,
          runId: run.id,
          payload: {
            projectId: projectId,
            taskId: candidate.taskId,
            inputRevision: candidate.inputRevision,
            qualificationRevision: candidate.revision,
          },
        });
        log.info(
          {
            runId: run.id,
            qualificationId: candidate.id,
            revision: candidate.revision,
          },
          "qualification-terminal-published",
        );
      },
    };
  };
}
