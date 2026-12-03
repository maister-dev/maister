import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { SpaceDb } from "./access";
import type { SpaceNavOrigin } from "@/lib/product-workspace/navigation";
import type { ProductWorkOverview } from "@/lib/product-workspace/work-overview";
import type { ProjectConversation } from "@/lib/product-workspace/conversations";
import type { VisibleSpaceRef } from "@/lib/queries/visible-projects";
import type {
  SpaceClientProjectOption,
  SpaceClientUserOption,
} from "./ui-helpers";
import type {
  SpaceDiscussionSummary,
  SpaceOverviewGroupBy,
  SpaceOverviewResponse,
  SpaceInitiativeSummary,
  SpaceProjectSummary,
  SpaceRole,
  SpaceStatus,
} from "./types";

import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import pino from "pino";

import { listSpacePendingDecisions } from "./attention";
import { listSpaceInitiatives } from "./initiatives";
import {
  countActiveSpaceOwners,
  requireSpaceRole,
  spaceNotFound,
} from "./access";
import { decodeSpaceCursor, encodeSpaceCursor } from "./http";
import { spaceUuidSchema } from "./schemas";

import { hasActiveGlobalRole, projectRolesForActions } from "@/lib/authz";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { loadProjectConversationSummaries } from "@/lib/product-workspace/conversations";
import { parseSpaceOriginParam } from "@/lib/product-workspace/navigation";
import { loadProductWorkOverviewForProjects } from "@/lib/product-workspace/work-overview";
import {
  getActionableProjectIds,
  getVisibleProjectIds,
  getVisibleProjects,
  getVisibleSpacesForProjects,
} from "@/lib/queries/visible-projects";

const log = pino({
  name: "spaces:overview",
  level: process.env.LOG_LEVEL ?? "info",
});

const {
  projectMembers,
  projects,
  spaceDiscussions,
  spaceDiscussionViewerStates,
  spaceMembers,
  spaceProjects,
  spaces,
  users,
} = schema;

const RAIL_DISCUSSIONS_LIMIT = 20;

export async function getSpaceOverview(
  db: SpaceDb,
  actor: Pick<SessionUser, "id" | "role">,
  spaceId: string,
  options: {
    groupBy?: SpaceOverviewGroupBy;
    limit?: number;
    cursor?: string;
  } = {},
): Promise<SpaceOverviewResponse> {
  const started = performance.now();
  const groupBy = options.groupBy ?? "initiative";
  const limit = options.limit ?? 50;

  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new MaisterError("CONFIG", "Invalid Space overview limit");
  }

  const scope = `overview:${spaceId}:${groupBy}`;
  const { space } = await requireSpaceRole(db, spaceId, actor.id, "reader");
  const after =
    groupBy === "project" && options.cursor
      ? decodeSpaceCursor(options.cursor, actor.id, scope)
      : null;
  const initiativePage =
    groupBy === "initiative"
      ? await listSpaceInitiatives(db, actor, spaceId, {
          limit,
          cursor: options.cursor,
        })
      : null;

  const rows =
    groupBy === "initiative" && options.cursor
      ? []
      : await db
          .select({
            projectId: projects.id,
            slug: projects.slug,
            name: projects.name,
            status: spaceProjects.status,
            roleLabel: spaceProjects.roleLabel,
            addedInGeneration: spaceProjects.addedInGeneration,
            sortAt: sql<string>`to_char(${spaceProjects.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
            memberProjectId: sql<string | null>`${projectMembers.projectId}`,
          })
          .from(spaceProjects)
          .innerJoin(
            projects,
            and(
              eq(projects.id, spaceProjects.projectId),
              isNull(projects.archivedAt),
            ),
          )
          .leftJoin(
            projectMembers,
            and(
              eq(projectMembers.projectId, projects.id),
              eq(projectMembers.userId, actor.id),
            ),
          )
          .where(
            and(
              eq(spaceProjects.spaceId, space.id),
              eq(spaceProjects.status, "active"),
              actor.role === "admin"
                ? undefined
                : sql`${projectMembers.projectId} IS NOT NULL`,
              after
                ? sql`(${spaceProjects.createdAt}, ${spaceProjects.projectId}) > (${after.at}::timestamptz, ${after.id})`
                : undefined,
            ),
          )
          .orderBy(asc(spaceProjects.createdAt), asc(spaceProjects.projectId))
          .limit(limit + 1);

  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const standaloneProjects: SpaceProjectSummary[] = pageRows.map((row) => ({
    projectId: row.projectId,
    slug: row.slug,
    name: row.name,
    status: row.status,
    roleLabel: row.roleLabel ?? null,
    addedInGeneration: row.addedInGeneration,
  }));

  const last = pageRows.at(-1);
  const projectCursor =
    hasMore && last
      ? encodeSpaceCursor(actor.id, scope, last.sortAt, last.projectId)
      : null;

  log.debug(
    {
      spaceId: space.id,
      viewerId: actor.id,
      groupBy,
      initiativeCount: initiativePage?.items.length ?? 0,
      projectCount: standaloneProjects.length,
      limit,
      durationMs: performance.now() - started,
    },
    "space overview loaded",
  );

  return {
    spaceId: space.id,
    groupBy,
    scopeGeneration: space.scopeGeneration,
    pendingDecisionCount: (await listSpacePendingDecisions(db, actor, spaceId))
      .length,
    initiatives: initiativePage?.items ?? [],
    standaloneProjects,
    nextCursor: initiativePage ? initiativePage.nextCursor : projectCursor,
  };
}

export interface SpaceWorkProjectItem {
  projectId: string;
  slug: string;
  name: string;
  roleLabel: string | null;
  addedInGeneration: number;
  canAct: boolean;
  canReadConversations: boolean;
  work: ProductWorkOverview;
  conversations: ProjectConversation[];
}

export interface SpaceWorkDetails {
  spaceId: string;
  slug: string;
  name: string;
  description: string;
  status: SpaceStatus;
  scopeGeneration: number;
  revision: number;
  ownerFrozen: boolean;
  retiredAt: string | null;
  memberRole: SpaceRole;
  canEdit: boolean;
  canManageMembers: boolean;
  totalInProgress: number;
  totalPending: number;
  totalIntents: number;
  totalWorking: number;
  projects: SpaceWorkProjectItem[];
}

const EMPTY_WORK: ProductWorkOverview = {
  inProgress: [],
  pending: [],
  intents: [],
  working: [],
};

export async function getSpaceWorkDetails(
  db: SpaceDb,
  actor: Pick<SessionUser, "id" | "role">,
  spaceId: string,
): Promise<SpaceWorkDetails> {
  const started = performance.now();

  if (!spaceUuidSchema.safeParse(spaceId).success) {
    throw spaceNotFound();
  }

  const { space, memberRole } = await requireSpaceRole(
    db,
    spaceId,
    actor.id,
    "reader",
  );

  const [activeOwnerCount, projectRows] = await Promise.all([
    countActiveSpaceOwners(db, space.id),
    db
      .select({
        projectId: projects.id,
        slug: projects.slug,
        name: projects.name,
        roleLabel: spaceProjects.roleLabel,
        addedInGeneration: spaceProjects.addedInGeneration,
        memberRole: projectMembers.role,
      })
      .from(spaceProjects)
      .innerJoin(
        projects,
        and(
          eq(projects.id, spaceProjects.projectId),
          isNull(projects.archivedAt),
        ),
      )
      .leftJoin(
        projectMembers,
        and(
          eq(projectMembers.projectId, projects.id),
          eq(projectMembers.userId, actor.id),
        ),
      )
      .where(
        and(
          eq(spaceProjects.spaceId, space.id),
          eq(spaceProjects.status, "active"),
          actor.role === "admin"
            ? undefined
            : sql`${projectMembers.projectId} IS NOT NULL`,
        ),
      )
      .orderBy(asc(projects.name), asc(projects.id)),
  ]);

  const actRoles = new Set(
    projectRolesForActions([
      "answerHitl",
      "promoteRun",
      "recoverRun",
      "editTask",
    ]),
  );
  const convRoles = new Set(projectRolesForActions(["readRepoFiles"]));

  const actionableIds: string[] = [];
  const convReadableIds: string[] = [];

  for (const row of projectRows) {
    const canAct =
      actor.role === "admin" ||
      (row.memberRole !== null && actRoles.has(row.memberRole));
    const canReadConv =
      actor.role === "admin" ||
      (row.memberRole !== null && convRoles.has(row.memberRole));

    if (canAct) actionableIds.push(row.projectId);
    if (canReadConv) convReadableIds.push(row.projectId);
  }

  const [workByProject, convByProject] = await Promise.all([
    loadProductWorkOverviewForProjects(db, actor.id, actionableIds),
    loadProjectConversationSummaries(db, actor.id, convReadableIds, 5),
  ]);

  const items: SpaceWorkProjectItem[] = projectRows.map((row) => {
    const canAct =
      actor.role === "admin" ||
      (row.memberRole !== null && actRoles.has(row.memberRole));
    const canReadConversations =
      actor.role === "admin" ||
      (row.memberRole !== null && convRoles.has(row.memberRole));

    return {
      projectId: row.projectId,
      slug: row.slug,
      name: row.name,
      roleLabel: row.roleLabel ?? null,
      addedInGeneration: row.addedInGeneration,
      canAct,
      canReadConversations,
      work: workByProject.get(row.projectId) ?? EMPTY_WORK,
      conversations: convByProject.get(row.projectId) ?? [],
    };
  });

  const ownerFrozen = space.ownerFrozenAt !== null || activeOwnerCount === 0;
  const canEdit =
    memberRole === "owner" && !ownerFrozen && space.status === "active";

  const totalInProgress = items.reduce(
    (sum, p) => sum + p.work.inProgress.length,
    0,
  );
  const totalPending = items.reduce((sum, p) => sum + p.work.pending.length, 0);
  const totalIntents = items.reduce((sum, p) => sum + p.work.intents.length, 0);
  const totalWorking = items.reduce((sum, p) => sum + p.work.working.length, 0);

  log.debug(
    {
      spaceId: space.id,
      viewerId: actor.id,
      projectCount: items.length,
      totalInProgress,
      totalPending,
      totalWorking,
      durationMs: performance.now() - started,
    },
    "space work details loaded",
  );

  return {
    spaceId: space.id,
    slug: space.slug,
    name: space.name,
    description: space.description,
    status: space.status,
    scopeGeneration: space.scopeGeneration,
    revision: space.revision,
    ownerFrozen,
    retiredAt: space.retiredAt ? space.retiredAt.toISOString() : null,
    memberRole,
    canEdit,
    canManageMembers: canEdit,
    totalInProgress,
    totalPending,
    totalIntents,
    totalWorking,
    projects: items,
  };
}

export interface SpaceRailProject {
  id: string;
  slug: string;
  name: string;
  canStart: boolean;
  roleLabel: string | null;
}

export interface SpaceRailGroup {
  id: string;
  slug: string;
  name: string;
  status: SpaceStatus;
  projects: SpaceRailProject[];
  discussions: readonly SpaceDiscussionSummary[];
  initiatives?: readonly SpaceInitiativeSummary[];
}

export interface RailSpacesNavigation {
  spaces: SpaceRailGroup[];
  standaloneProjects: Array<{
    id: string;
    slug: string;
    name: string;
    canStart: boolean;
  }>;
  unboundDiscussions: readonly SpaceDiscussionSummary[];
  archivedDiscussions: readonly SpaceDiscussionSummary[];
  canCreateSpace: boolean;
}

function toRailDiscussionSummary(row: {
  id: string;
  scopeKind: "unbound" | "project" | "space";
  spaceId: string | null;
  projectId: string | null;
  title: string;
  status: "open" | "closed";
  scopeGeneration: number;
  contextEpoch: number;
  lastEventSeq: bigint;
  archivedAt: Date | null;
  readThroughSeq: bigint | null;
}): SpaceDiscussionSummary {
  return {
    id: row.id,
    scopeKind: row.scopeKind,
    spaceId: row.spaceId,
    projectId: row.projectId,
    title: row.title,
    status: row.status,
    scopeGeneration: row.scopeGeneration,
    contextEpoch: row.contextEpoch,
    lastEventSeq: row.lastEventSeq.toString(),
    archived: row.archivedAt !== null,
    readThroughSeq: (row.readThroughSeq ?? 0n).toString(),
  };
}

export async function getRailSpacesNavigation(
  db: SpaceDb,
  actor: Pick<
    SessionUser,
    "id" | "role" | "accountStatus" | "mustChangePassword"
  >,
): Promise<RailSpacesNavigation> {
  const [visibleProjects, actionableProjectIds, spaceRows] = await Promise.all([
    getVisibleProjects(actor.id, actor.role, db),
    getActionableProjectIds(actor.id, actor.role, db),
    db
      .select({
        id: spaces.id,
        slug: spaces.slug,
        name: spaces.name,
        status: spaces.status,
      })
      .from(spaces)
      .innerJoin(
        spaceMembers,
        and(
          eq(spaceMembers.spaceId, spaces.id),
          eq(spaceMembers.userId, actor.id),
        ),
      )
      .orderBy(asc(spaces.status), asc(spaces.name), asc(spaces.id)),
  ]);

  const actionableSet = new Set(actionableProjectIds);
  const visibleMap = new Map(
    visibleProjects.map((p) => [
      p.id,
      {
        id: p.id,
        slug: p.slug,
        name: p.name,
        canStart: actionableSet.has(p.id),
      },
    ]),
  );

  const spaceIds = spaceRows.map((s) => s.id);
  const discussionSelect = {
    id: spaceDiscussions.id,
    scopeKind: spaceDiscussions.scopeKind,
    spaceId: spaceDiscussions.spaceId,
    projectId: spaceDiscussions.projectId,
    title: spaceDiscussions.title,
    status: spaceDiscussions.status,
    scopeGeneration: spaceDiscussions.scopeGeneration,
    contextEpoch: spaceDiscussions.contextEpoch,
    lastEventSeq: spaceDiscussions.lastEventSeq,
    archivedAt: spaceDiscussionViewerStates.archivedAt,
    readThroughSeq: spaceDiscussionViewerStates.readThroughSeq,
  };

  const visibleScopeCondition = spaceIds.length
    ? or(
        and(
          eq(spaceDiscussions.scopeKind, "unbound"),
          eq(spaceDiscussions.ownerUserId, actor.id),
        ),
        and(
          eq(spaceDiscussions.scopeKind, "space"),
          inArray(spaceDiscussions.spaceId, spaceIds),
        ),
      )
    : and(
        eq(spaceDiscussions.scopeKind, "unbound"),
        eq(spaceDiscussions.ownerUserId, actor.id),
      );

  const [linkRows, spaceDiscussionRows, unboundRows, archivedRows] =
    await Promise.all([
      spaceIds.length
        ? db
            .select({
              spaceId: spaceProjects.spaceId,
              projectId: spaceProjects.projectId,
              roleLabel: spaceProjects.roleLabel,
            })
            .from(spaceProjects)
            .where(
              and(
                inArray(spaceProjects.spaceId, spaceIds),
                eq(spaceProjects.status, "active"),
              ),
            )
            .orderBy(asc(spaceProjects.createdAt), asc(spaceProjects.projectId))
        : [],
      spaceIds.length
        ? db
            .select(discussionSelect)
            .from(spaceDiscussions)
            .leftJoin(
              spaceDiscussionViewerStates,
              and(
                eq(
                  spaceDiscussionViewerStates.discussionId,
                  spaceDiscussions.id,
                ),
                eq(spaceDiscussionViewerStates.userId, actor.id),
              ),
            )
            .where(
              and(
                eq(spaceDiscussions.scopeKind, "space"),
                inArray(spaceDiscussions.spaceId, spaceIds),
                isNull(spaceDiscussionViewerStates.archivedAt),
              ),
            )
            .orderBy(
              desc(spaceDiscussions.updatedAt),
              desc(spaceDiscussions.id),
            )
            .limit(Math.min(200, spaceIds.length * RAIL_DISCUSSIONS_LIMIT))
        : [],
      db
        .select(discussionSelect)
        .from(spaceDiscussions)
        .leftJoin(
          spaceDiscussionViewerStates,
          and(
            eq(spaceDiscussionViewerStates.discussionId, spaceDiscussions.id),
            eq(spaceDiscussionViewerStates.userId, actor.id),
          ),
        )
        .where(
          and(
            eq(spaceDiscussions.scopeKind, "unbound"),
            eq(spaceDiscussions.ownerUserId, actor.id),
            isNull(spaceDiscussionViewerStates.archivedAt),
          ),
        )
        .orderBy(desc(spaceDiscussions.updatedAt), desc(spaceDiscussions.id))
        .limit(RAIL_DISCUSSIONS_LIMIT),
      db
        .select(discussionSelect)
        .from(spaceDiscussions)
        .innerJoin(
          spaceDiscussionViewerStates,
          and(
            eq(spaceDiscussionViewerStates.discussionId, spaceDiscussions.id),
            eq(spaceDiscussionViewerStates.userId, actor.id),
          ),
        )
        .where(
          and(
            visibleScopeCondition,
            isNotNull(spaceDiscussionViewerStates.archivedAt),
          ),
        )
        .orderBy(desc(spaceDiscussions.updatedAt), desc(spaceDiscussions.id))
        .limit(RAIL_DISCUSSIONS_LIMIT),
    ]);

  const enrolledInAnyVisibleSpace = new Set<string>();
  const projectsBySpace = new Map<string, SpaceRailProject[]>();

  for (const link of linkRows) {
    const project = visibleMap.get(link.projectId);

    if (!project) continue;
    enrolledInAnyVisibleSpace.add(project.id);
    const list = projectsBySpace.get(link.spaceId) ?? [];

    list.push({
      ...project,
      roleLabel: link.roleLabel ?? null,
    });
    projectsBySpace.set(link.spaceId, list);
  }

  const discussionsBySpace = new Map<string, SpaceDiscussionSummary[]>();

  for (const row of spaceDiscussionRows) {
    if (!row.spaceId) continue;
    const list = discussionsBySpace.get(row.spaceId) ?? [];

    if (list.length >= RAIL_DISCUSSIONS_LIMIT) continue;
    list.push(toRailDiscussionSummary(row));
    discussionsBySpace.set(row.spaceId, list);
  }

  const spaceGroups: SpaceRailGroup[] = await Promise.all(
    spaceRows.map(async (space) => ({
      id: space.id,
      slug: space.slug,
      name: space.name,
      status: space.status,
      projects: projectsBySpace.get(space.id) ?? [],
      discussions: discussionsBySpace.get(space.id) ?? [],
      initiatives: (
        await listSpaceInitiatives(db, actor, space.id, { limit: 10 })
      ).items.filter(
        (item) => item.status !== "retired" && item.status !== "accepted",
      ),
    })),
  );

  const standaloneProjects = visibleProjects
    .filter((p) => !enrolledInAnyVisibleSpace.has(p.id))
    .map((p) => visibleMap.get(p.id)!);

  return {
    spaces: spaceGroups,
    standaloneProjects,
    unboundDiscussions: unboundRows.map(toRailDiscussionSummary),
    archivedDiscussions: archivedRows.map(toRailDiscussionSummary),
    canCreateSpace: hasActiveGlobalRole(actor, "member"),
  };
}

export interface ProjectSpaceOriginContext {
  originSpace: SpaceNavOrigin | null;
  visibleSpaces: SpaceNavOrigin[];
}

export async function getProjectSpaceOriginContext(
  db: SpaceDb,
  actor: Pick<SessionUser, "id">,
  projectId: string,
  rawFromSpace?: string | string[] | undefined,
): Promise<ProjectSpaceOriginContext> {
  const spaceMap = await getVisibleSpacesForProjects(actor.id, [projectId], db);
  const visibleSpaces: SpaceNavOrigin[] = (spaceMap.get(projectId) ?? []).map(
    (s) => ({
      id: s.spaceId,
      slug: s.spaceSlug,
      name: s.spaceName,
    }),
  );

  const requestedOriginId = parseSpaceOriginParam(rawFromSpace);
  const originSpace = requestedOriginId
    ? (visibleSpaces.find((s) => s.id.toLowerCase() === requestedOriginId) ??
      null)
    : null;

  return { originSpace, visibleSpaces };
}

export interface DeskSpaceSummary {
  id: string;
  slug: string;
  name: string;
  status: SpaceStatus;
  visibleProjectCount: number;
}

export async function getDeskSpaceSummaries(
  db: SpaceDb,
  actor: Pick<SessionUser, "id" | "role">,
): Promise<DeskSpaceSummary[]> {
  const [visibleProjectIds, spaceRows] = await Promise.all([
    getVisibleProjectIds(actor.id, actor.role, db),
    db
      .select({
        id: spaces.id,
        slug: spaces.slug,
        name: spaces.name,
        status: spaces.status,
      })
      .from(spaces)
      .innerJoin(
        spaceMembers,
        and(
          eq(spaceMembers.spaceId, spaces.id),
          eq(spaceMembers.userId, actor.id),
        ),
      )
      .orderBy(asc(spaces.status), desc(spaces.updatedAt), asc(spaces.id)),
  ]);

  if (spaceRows.length === 0) return [];

  const visibleSet = new Set(visibleProjectIds);
  const links = await db
    .select({
      spaceId: spaceProjects.spaceId,
      projectId: spaceProjects.projectId,
    })
    .from(spaceProjects)
    .where(
      and(
        inArray(
          spaceProjects.spaceId,
          spaceRows.map((s) => s.id),
        ),
        eq(spaceProjects.status, "active"),
      ),
    );

  const countBySpace = new Map<string, number>();

  for (const link of links) {
    if (visibleSet.has(link.projectId)) {
      countBySpace.set(link.spaceId, (countBySpace.get(link.spaceId) ?? 0) + 1);
    }
  }

  return spaceRows.map((space) => ({
    id: space.id,
    slug: space.slug,
    name: space.name,
    status: space.status,
    visibleProjectCount: countBySpace.get(space.id) ?? 0,
  }));
}

export function getSpaceChipsByProjectId(
  db: SpaceDb,
  actor: Pick<SessionUser, "id">,
  projectIds?: readonly string[],
): Promise<Map<string, VisibleSpaceRef[]>> {
  return getVisibleSpacesForProjects(actor.id, projectIds, db);
}

export async function listEnrollableProjects(
  db: SpaceDb,
  actor: Pick<
    SessionUser,
    "id" | "role" | "accountStatus" | "mustChangePassword"
  >,
): Promise<SpaceClientProjectOption[]> {
  if (!hasActiveGlobalRole(actor, "member")) {
    return [];
  }

  if (actor.role === "admin") {
    return db
      .select({
        id: projects.id,
        slug: projects.slug,
        name: projects.name,
      })
      .from(projects)
      .where(isNull(projects.archivedAt))
      .orderBy(asc(projects.name), asc(projects.id));
  }

  const manageRoles = projectRolesForActions(["manageMembers"]);

  return db
    .select({
      id: projects.id,
      slug: projects.slug,
      name: projects.name,
    })
    .from(projects)
    .innerJoin(projectMembers, eq(projectMembers.projectId, projects.id))
    .where(
      and(
        eq(projectMembers.userId, actor.id),
        isNull(projects.archivedAt),
        inArray(projectMembers.role, manageRoles),
      ),
    )
    .orderBy(asc(projects.name), asc(projects.id));
}

export async function listSpaceOwnerRecoveryCandidates(
  db: SpaceDb,
  viewer: SessionUser,
): Promise<SpaceClientUserOption[]> {
  if (viewer.role !== "admin") throw spaceNotFound();

  const rows = await db
    .select({
      userId: users.id,
      name: users.name,
    })
    .from(users)
    .where(
      and(
        eq(users.accountStatus, "active"),
        eq(users.mustChangePassword, false),
      ),
    )
    .orderBy(asc(users.name), asc(users.id))
    .limit(200);

  return rows.map((row) => {
    const trimmed = row.name?.trim();

    return {
      userId: row.userId,
      displayName: (trimmed && trimmed.length > 0 ? trimmed : row.userId).slice(
        0,
        120,
      ),
    };
  });
}
