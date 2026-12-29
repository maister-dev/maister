import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { SpaceDb } from "./access";
import type { SpaceInitiativeSummary } from "./types";

import { and, asc, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";

import {
  isProjectVisibleToActorInTx,
  requireSpaceRole,
  spaceNotFound,
} from "./access";
import { decodeSpaceCursor, encodeSpaceCursor } from "./http";
import { readConfirmedReleasePin } from "./release-review-pin";
import {
  readAuthorizedInitiativeAgreement,
  readCurrentReviewBasis,
  readSpaceReviewBasis,
} from "./evidence";
import { listSpaceReleaseSets } from "./release-set";
import { canReadProposalRevision } from "./proposals";

import {
  projectMembers,
  projects,
  runs,
  workspaces,
  spaceAgreementRevisions,
  spaceInitiatives,
  spaceInitiativeTasks,
  spaceProposalRevisions,
  spaceProjects,
  taskRelations,
  tasks,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  filterDisclosableRunIds,
  runDisclosureGovernedSql,
} from "@/lib/brain/knowledge-run-disclosure";
import { projectRolesForActions } from "@/lib/authz";
import { getOpenRelationBlockers } from "@/lib/social/relations";
import { deriveWorkStage } from "@/lib/work/stage";

type InitiativeRow = typeof spaceInitiatives.$inferSelect;
type Viewer = Pick<SessionUser, "id" | "role"> & { knowledgeTokenId?: string };

function summary(row: InitiativeRow, held: boolean): SpaceInitiativeSummary {
  return {
    initiativeId: row.id,
    spaceId: row.spaceId,
    keySeq: row.keySeq,
    title: row.title,
    coverageKind: row.coverageKind,
    status: held && row.status !== "accepted" ? "held" : row.status,
    currentAgreementRevision: row.currentAgreementRevision,
    currentReviewGeneration: row.currentReviewGeneration,
  };
}

async function readAgreement(db: SpaceDb, viewer: Viewer, row: InitiativeRow) {
  const [witness] = await db
    .select({
      agreement: spaceAgreementRevisions,
      draft: spaceProposalRevisions,
    })
    .from(spaceAgreementRevisions)
    .innerJoin(
      spaceProposalRevisions,
      and(
        eq(
          spaceProposalRevisions.proposalId,
          spaceAgreementRevisions.proposalId,
        ),
        eq(
          spaceProposalRevisions.revision,
          spaceAgreementRevisions.proposalRevision,
        ),
      ),
    )
    .where(
      and(
        eq(spaceAgreementRevisions.initiativeId, row.id),
        eq(
          spaceAgreementRevisions.agreementRevision,
          row.currentAgreementRevision,
        ),
      ),
    );

  if (!witness || !(await canReadProposalRevision(db, viewer, witness.draft)))
    return null;

  for (const projectId of witness.agreement.participatingProjectIds) {
    if (
      !(await isProjectVisibleToActorInTx(db, projectId, viewer, {
        allowArchived: true,
      }))
    )
      return null;
  }

  return witness.agreement;
}

async function projectsAreHeld(
  db: SpaceDb,
  spaceId: string,
  projectIds: string[],
): Promise<boolean> {
  if (projectIds.length === 0) return true;
  const enrolled = await db
    .select({ id: projects.id })
    .from(spaceProjects)
    .innerJoin(projects, eq(projects.id, spaceProjects.projectId))
    .where(
      and(
        eq(spaceProjects.spaceId, spaceId),
        eq(spaceProjects.status, "active"),
        isNull(projects.archivedAt),
        inArray(spaceProjects.projectId, projectIds),
      ),
    );

  return enrolled.length !== projectIds.length;
}

export async function listSpaceInitiatives(
  db: SpaceDb,
  viewer: Viewer,
  spaceId: string,
  options: {
    limit?: number;
    cursor?: string;
    status?: SpaceInitiativeSummary["status"];
  } = {},
): Promise<{ items: SpaceInitiativeSummary[]; nextCursor: string | null }> {
  const { space } = await requireSpaceRole(db, spaceId, viewer.id, "reader");
  const limit = options.limit ?? 50;

  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new MaisterError("CONFIG", "Invalid initiative limit");
  const scope = options.status
    ? `initiatives:${spaceId}:${options.status}`
    : `initiatives:${spaceId}`;
  const cursor = options.cursor
    ? decodeSpaceCursor(options.cursor, viewer.id, scope)
    : null;
  let after = cursor ? Number(cursor.at) : 0;
  const items: SpaceInitiativeSummary[] = [];

  while (items.length <= limit) {
    const batch = await db
      .select()
      .from(spaceInitiatives)
      .where(
        and(
          eq(spaceInitiatives.spaceId, spaceId),
          gt(spaceInitiatives.keySeq, after),
        ),
      )
      .orderBy(asc(spaceInitiatives.keySeq))
      .limit(limit + 1);

    for (const row of batch) {
      const agreement = await readAgreement(db, viewer, row);

      if (!agreement) continue;
      const held =
        space.status === "retired" ||
        (await projectsAreHeld(db, spaceId, agreement.participatingProjectIds));

      const item = summary(row, held);

      if (options.status && item.status !== options.status) continue;
      items.push(item);
      if (items.length > limit) break;
    }
    if (batch.length === 0 || batch.length < limit + 1) break;
    after = batch.at(-1)!.keySeq;
  }
  const last = items[limit - 1];

  return {
    items: items.slice(0, limit),
    nextCursor:
      items.length > limit && last
        ? encodeSpaceCursor(
            viewer.id,
            scope,
            String(last.keySeq),
            last.initiativeId,
          )
        : null,
  };
}

export async function readSpaceInitiative(
  db: SpaceDb,
  viewer: Viewer,
  spaceId: string,
  initiativeId: string,
) {
  const { space } = await requireSpaceRole(db, spaceId, viewer.id, "reader");
  const [row] = await db
    .select()
    .from(spaceInitiatives)
    .where(
      and(
        eq(spaceInitiatives.id, initiativeId),
        eq(spaceInitiatives.spaceId, spaceId),
      ),
    );

  if (!row) throw spaceNotFound();
  const agreement = await readAgreement(db, viewer, row);

  if (!agreement) throw spaceNotFound();
  const held =
    space.status === "retired" ||
    (await projectsAreHeld(db, spaceId, agreement.participatingProjectIds));
  const mappings = await db
    .select({
      item: spaceInitiativeTasks,
      task: tasks,
      project: projects,
    })
    .from(spaceInitiativeTasks)
    .innerJoin(tasks, eq(tasks.id, spaceInitiativeTasks.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(spaceInitiativeTasks.initiativeId, initiativeId),
        eq(
          spaceInitiativeTasks.agreementRevision,
          row.currentAgreementRevision,
        ),
      ),
    )
    .orderBy(asc(projects.slug), asc(tasks.number));
  const blockers = await getOpenRelationBlockers(
    mappings.map(({ task }) => task.id),
    db,
  );
  const projectIds = [...new Set(mappings.map(({ project }) => project.id))];
  const visibleExecutionProjects =
    viewer.role === "admin"
      ? projectIds
      : (projectIds.length
          ? await db
              .select({ id: projectMembers.projectId })
              .from(projectMembers)
              .where(
                and(
                  eq(projectMembers.userId, viewer.id),
                  inArray(projectMembers.projectId, projectIds),
                  inArray(
                    projectMembers.role,
                    projectRolesForActions(["readRepoFiles"]),
                  ),
                ),
              )
          : []
        ).map(({ id }) => id);
  const visibleTasks = mappings
    .filter(({ task }) => visibleExecutionProjects.includes(task.projectId))
    .map(({ task }) => task.id);
  const latest = visibleTasks.length
    ? await db
        .selectDistinctOn([runs.taskId], {
          taskId: runs.taskId,
          id: runs.id,
          status: runs.status,
          kind: runs.runKind,
          promotionState: workspaces.promotionState,
          removedAt: workspaces.removedAt,
          governed: runDisclosureGovernedSql({
            id: runs.id,
            knowledgeAccess: runs.knowledgeAccess,
            resultContract: runs.resultContract,
          }),
        })
        .from(runs)
        .leftJoin(workspaces, eq(workspaces.runId, runs.id))
        .where(
          and(
            inArray(runs.taskId, visibleTasks),
            isNull(runs.parentRunId),
            sql`((${runs.executionRole} = 'primary' AND ${runs.primaryAttemptNumber} IS NOT NULL) OR (${runs.executionRole} IS NULL AND ${runs.runKind} = 'flow'))`,
          ),
        )
        .orderBy(
          asc(runs.taskId),
          sql`CASE WHEN ${runs.executionRole} = 'primary' AND ${runs.primaryAttemptNumber} IS NOT NULL THEN 0 ELSE 1 END`,
          desc(runs.primaryAttemptNumber),
          desc(runs.startedAt),
          desc(runs.id),
        )
    : [];
  const guardedIds = latest
    .filter((entry) => entry.governed)
    .map((entry) => entry.id);
  const readable = guardedIds.length
    ? await filterDisclosableRunIds(
        db as unknown as Parameters<typeof filterDisclosableRunIds>[0],
        viewer.knowledgeTokenId
          ? { kind: "token", tokenId: viewer.knowledgeTokenId }
          : { kind: "user", userId: viewer.id },
        guardedIds,
      )
    : new Set<string>();
  const byTask = new Map(
    latest
      .filter((entry) => !entry.governed || readable.has(entry.id))
      .map((entry) => [entry.taskId, entry]),
  );
  const taskIds = new Set(mappings.map(({ task }) => task.id));
  const contributions = mappings.map(({ item, task, project }) => {
    const run = byTask.get(task.id);
    const work = deriveWorkStage({
      taskStatus: task.status,
      taskStage: task.stage,
      triageStatus: task.triageStatus,
      runStatus: run?.status ?? null,
      runKind: run?.kind ?? null,
      promotionState: run?.promotionState ?? null,
      workspaceRemoved: Boolean(run?.removedAt),
      blockingRelationCount:
        blockers.get(task.id)?.filter((other) => taskIds.has(other.taskId))
          .length ?? 0,
      openBlockingClarificationCount: 0,
      progress: null,
    });

    return {
      itemId: item.proposalItemId,
      taskId: task.id,
      projectId: project.id,
      projectSlug: project.slug,
      taskKey: `${project.taskKey}-${task.number}`,
      title: task.title,
      stage: work.stage,
      state: item.state,
      blocked: work.blocked,
      available: project.archivedAt === null,
      number: task.number,
    };
  });
  const release =
    agreement.coverageKind === "release_coupled"
      ? (
          await listSpaceReleaseSets(db, viewer, spaceId, initiativeId)
        ).items.find((entry) => entry.status !== "stale")
      : undefined;

  return {
    initiative: summary(row, held),
    outcomeSummary: row.outcomeSummary,
    originDiscussionId: row.originDiscussionId,
    originMessageId: row.originMessageId,
    participatingProjectIds: agreement.participatingProjectIds,
    tasks: contributions,
    releaseSetId: release?.releaseSetId ?? null,
    releaseSummary: release
      ? {
          releaseSetId: release.releaseSetId,
          status: release.status,
          selectedOrder: release.selectedOrder,
          verifiedStepCount: release.steps.filter(
            (step) => step.status === "verified",
          ).length,
          totalStepCount: release.steps.length,
          holdReason: release.transitionSafetySummary.heldReason,
        }
      : null,
    reviewBasis: await readSpaceReviewBasis(db, viewer, spaceId, initiativeId),
  };
}

// Keep native route locators out of the REST projection.
export async function getSpaceInitiative(
  db: SpaceDb,
  viewer: Viewer,
  spaceId: string,
  initiativeId: string,
) {
  const detail = await readSpaceInitiative(db, viewer, spaceId, initiativeId);

  return {
    ...detail,
    tasks: detail.tasks.map(({ number: _number, ...entry }) => entry),
  };
}

export async function listTaskSpaceInitiatives(
  db: SpaceDb,
  viewer: Viewer,
  taskId: string,
): Promise<SpaceInitiativeSummary[]> {
  const rows = await db
    .select({ initiative: spaceInitiatives })
    .from(spaceInitiativeTasks)
    .innerJoin(
      spaceInitiatives,
      and(
        eq(spaceInitiativeTasks.initiativeId, spaceInitiatives.id),
        eq(
          spaceInitiativeTasks.agreementRevision,
          spaceInitiatives.currentAgreementRevision,
        ),
      ),
    )
    .where(eq(spaceInitiativeTasks.taskId, taskId))
    .limit(50);
  const visible: SpaceInitiativeSummary[] = [];

  for (const { initiative } of rows) {
    try {
      const { space } = await requireSpaceRole(
        db,
        initiative.spaceId,
        viewer.id,
        "reader",
      );
      const agreement = await readAgreement(db, viewer, initiative);

      if (!agreement) continue;
      visible.push(
        summary(
          initiative,
          space.status === "retired" ||
            (await projectsAreHeld(
              db,
              space.id,
              agreement.participatingProjectIds,
            )),
        ),
      );
    } catch (error) {
      if (!(error instanceof MaisterError && error.code === "PRECONDITION"))
        throw error;
    }
  }

  return visible;
}

export async function initiativeProgress(
  db: SpaceDb,
  viewer: Viewer,
  scopes: readonly string[],
  spaceId: string,
  initiativeId: string,
) {
  const detail = await getSpaceInitiative(db, viewer, spaceId, initiativeId);
  const { initiative, agreement, proposal, memberRole, space } =
    await readAuthorizedInitiativeAgreement(db, viewer, spaceId, initiativeId);
  const basis = detail.reviewBasis;
  const accepted = initiative.status === "accepted";
  const holds: string[] = [];

  if (
    detail.initiative.status === "held" ||
    space.status !== "active" ||
    space.ownerFrozenAt
  )
    holds.push("scope_unavailable");
  if (!accepted && initiative.status === "returned") holds.push("returned");
  if (!accepted && agreement.coverageKind === "release_coupled") {
    const snapshot = await readCurrentReviewBasis(db, initiative);
    const pin = snapshot?.releaseSetId
      ? await readConfirmedReleasePin(db, {
          releaseId: snapshot.releaseSetId,
          spaceId,
          initiativeId,
          agreementRevision: agreement.agreementRevision,
        })
      : null;

    if (!pin || snapshot?.releaseSetDigest !== pin.pinDigest)
      holds.push("release_unverified");
  }
  const criteria = agreement.criteria.map(({ criterionId, summary }) => {
    const hasEvidence = basis?.evidence.some(
      (e) => e.criterionId === criterionId,
    );

    return {
      criterionId,
      summary,
      reviewerId: initiative.ownerUserId,
      status: accepted ? "accepted" : hasEvidence ? "submitted" : "missing",
      missingEvidence: hasEvidence || accepted ? [] : [criterionId],
    };
  });
  const tasks = detail.tasks.map(
    ({ taskId, itemId, projectId, taskKey, stage, blocked }) => ({
      taskId,
      itemId,
      projectId,
      taskKey,
      stage,
      blocked,
    }),
  );
  const ids = new Map(tasks.map((task) => [task.itemId, task.taskId]));
  const relations = await db
    .select()
    .from(taskRelations)
    .where(
      and(
        eq(taskRelations.initiativeId, initiativeId),
        eq(taskRelations.spaceId, spaceId),
      ),
    );
  const edges = proposal.edges.map(({ fromItemId, toItemId, kind }) => ({
    fromItemId,
    toItemId,
    kind,
    relationId:
      relations.find(
        (r) =>
          r.fromTaskId === ids.get(fromItemId) &&
          r.toTaskId === ids.get(toItemId) &&
          r.kind === kind,
      )?.id ?? null,
  }));
  const allowedActions: string[] = [];

  if (!accepted && !holds.includes("scope_unavailable")) {
    if (memberRole !== "reader" && scopes.includes("initiatives:evidence"))
      allowedActions.push("initiative_evidence");
    if (basis?.eligibleToDecide && scopes.includes("initiatives:review"))
      allowedActions.push("initiative_review");
  }

  return {
    initiativeId,
    objective: detail.outcomeSummary,
    agreementRevision: initiative.currentAgreementRevision,
    reviewGeneration: initiative.currentReviewGeneration,
    scopeGeneration: space.scopeGeneration,
    status: detail.initiative.status,
    tasks,
    edges,
    criteria,
    holds,
    allowedActions,
  };
}

export async function initiativePage(
  db: SpaceDb,
  viewer: Viewer,
  scopes: readonly string[],
  spaceId: string,
  options: { limit: number; cursor?: string },
) {
  const page = await listSpaceInitiatives(db, viewer, spaceId, options);
  const items = [];

  for (const item of page.items)
    items.push(
      await initiativeProgress(db, viewer, scopes, spaceId, item.initiativeId),
    );

  return { items, nextCursor: page.nextCursor };
}
