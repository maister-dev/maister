import "server-only";

import type { ProjectAccess, ProjectAction } from "@/lib/authz";
import type { Db } from "@/lib/execution-host/db";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";

import { and, eq, type SQL, sql, type SQLWrapper } from "drizzle-orm";
import pino from "pino";

import { requireProjectAction, requireProjectActionForUser } from "@/lib/authz";
import { projectMembers, runs, scratchRuns, users } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";

const log = pino({
  name: "scratch-visibility",
  level: process.env.LOG_LEVEL ?? "info",
});

const SQL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function safeSqlIdentifier(identifier: string): string {
  if (!SQL_IDENTIFIER_RE.test(identifier)) {
    throw new MaisterError("CONFIG", `Invalid SQL identifier: ${identifier}`);
  }

  return identifier;
}

export type AuthorizedScratchRun = {
  runId: string;
  runKind: string;
  projectId: string | null;
  createdByUserId: string | null;
  visibility: ScratchVisibility | null;
  linkedTaskId: string | null;
  visibilityChangedAt: Date | null;
  visibilityChangedBy: string | null;
  personalMemoryProtectedAt?: Date | null;
  isOwn: boolean;
  access: ProjectAccess | null;
};

export function unavailableScratchRun(): MaisterError {
  return new MaisterError("PRECONDITION", "Run is unavailable", {
    details: { reason: "run_unavailable" },
  });
}

export function isRunUnavailableError(err: unknown): boolean {
  return (
    isMaisterError(err) &&
    err.code === "PRECONDITION" &&
    err.details?.reason === "run_unavailable"
  );
}

export function canViewerReadScratchRun(input: {
  visibility: ScratchVisibility | null;
  createdByUserId: string | null;
  viewerUserId: string | null;
}): boolean {
  if (input.visibility === "project") return true;
  if (input.visibility === "private") {
    return (
      input.viewerUserId !== null &&
      input.createdByUserId !== null &&
      input.createdByUserId === input.viewerUserId
    );
  }

  return false;
}

async function hasProjectMembershipOrGlobalAdmin(
  db: Db,
  userId: string,
  projectId: string,
): Promise<boolean> {
  const memberRows = await db
    .select({ role: projectMembers.role })
    .from(projectMembers)
    .where(
      and(
        eq(projectMembers.userId, userId),
        eq(projectMembers.projectId, projectId),
      ),
    );

  if (memberRows.length > 0) return true;

  const userRows = await db
    .select({
      role: users.role,
      accountStatus: users.accountStatus,
      mustChangePassword: users.mustChangePassword,
    })
    .from(users)
    .where(eq(users.id, userId));
  const user = userRows[0];

  return (
    user !== undefined &&
    user.role === "admin" &&
    user.accountStatus === "active" &&
    !user.mustChangePassword
  );
}

async function readVisibleRunIdentity(
  db: Db,
  runId: string,
  viewerUserId: string | null,
): Promise<Omit<AuthorizedScratchRun, "access">> {
  const [run] = await db
    .select({
      id: runs.id,
      runKind: runs.runKind,
      projectId: runs.projectId,
      createdByUserId: runs.createdByUserId,
    })
    .from(runs)
    .where(eq(runs.id, runId));

  if (!run) throw unavailableScratchRun();

  const isScratch = run.runKind === "scratch";
  const [scratch] = isScratch
    ? await db
        .select({
          projectId: scratchRuns.projectId,
          createdByUserId: scratchRuns.createdByUserId,
          visibility: scratchRuns.visibility,
          linkedTaskId: scratchRuns.linkedTaskId,
          visibilityChangedAt: scratchRuns.visibilityChangedAt,
          visibilityChangedBy: scratchRuns.visibilityChangedBy,
          personalMemoryProtectedAt: scratchRuns.personalMemoryProtectedAt,
        })
        .from(scratchRuns)
        .where(eq(scratchRuns.runId, runId))
    : [];
  const projectId = run.projectId ?? scratch?.projectId ?? null;
  const createdByUserId = isScratch
    ? (scratch?.createdByUserId ?? null)
    : (run.createdByUserId ?? null);
  const isOwn = viewerUserId !== null && viewerUserId === createdByUserId;

  if (
    isScratch &&
    (!scratch ||
      !canViewerReadScratchRun({
        visibility: scratch.personalMemoryProtectedAt
          ? "private"
          : scratch.visibility,
        createdByUserId,
        viewerUserId,
      }) ||
      (!projectId && !isOwn))
  ) {
    log.warn(
      {
        runId,
        projectId,
        viewerUserId,
        reason: scratch ? "private_non_author" : "missing_scratch_row",
        tokenKind: viewerUserId === null ? "non_personal" : "user",
      },
      "scratch_run.visibility.denied",
    );
    throw unavailableScratchRun();
  }

  return {
    runId,
    runKind: run.runKind,
    projectId,
    createdByUserId,
    isOwn,
    visibility: scratch?.visibility ?? null,
    linkedTaskId: scratch?.linkedTaskId ?? null,
    visibilityChangedAt: scratch?.visibilityChangedAt ?? null,
    visibilityChangedBy: scratch?.visibilityChangedBy ?? null,
    personalMemoryProtectedAt: scratch?.personalMemoryProtectedAt ?? null,
  };
}

export async function authorizeProjectScratchRun(
  db: Db,
  runId: string,
  viewerUserId: string | null,
  action: ProjectAction,
  opts?: {
    allowMissingScratchRowForNonScratch?: boolean;
    authMode?: "session" | "user";
  },
): Promise<AuthorizedScratchRun> {
  const run = await readVisibleRunIdentity(db, runId, viewerUserId);
  const { projectId, visibility } = run;

  if (run.runKind !== "scratch" && !opts?.allowMissingScratchRowForNonScratch)
    throw unavailableScratchRun();

  if (!projectId) return { ...run, access: null };

  let access: ProjectAccess | null = null;

  try {
    if (opts?.authMode === "session") {
      access = (await requireProjectAction(projectId, action)) ?? null;
    } else if (viewerUserId !== null) {
      access =
        (await requireProjectActionForUser(viewerUserId, projectId, action)) ??
        null;
    }
  } catch (err) {
    if (
      isMaisterError(err) &&
      err.code === "UNAUTHORIZED" &&
      visibility === "private" &&
      viewerUserId !== null
    ) {
      const hasMembership = await hasProjectMembershipOrGlobalAdmin(
        db,
        viewerUserId,
        projectId,
      );

      if (!hasMembership) {
        log.warn(
          {
            runId,
            projectId,
            viewerUserId,
            reason: "private_author_no_project_membership",
            action,
          },
          "scratch_run.visibility.denied",
        );
        throw unavailableScratchRun();
      }
    }
    throw err;
  }

  log.debug(
    {
      runId,
      projectId,
      viewerUserId,
      visibility,
      action,
    },
    "scratch visibility authorized",
  );

  return { ...run, access };
}

export async function assertScratchRunVisibleForActor(
  db: Db,
  runId: string,
  viewerUserId: string | null,
): Promise<void> {
  await readVisibleRunIdentity(db, runId, viewerUserId);
}

export function scratchRunVisibleSql(
  viewerUserId: string | SQL | null,
  aliases?: { runs?: string; scratchRuns?: string },
): SQL {
  const runsAlias = sql.raw(`"${safeSqlIdentifier(aliases?.runs ?? "runs")}"`);
  const scratchRunsAlias = sql.raw(
    `"${safeSqlIdentifier(aliases?.scratchRuns ?? "scratch_runs")}"`,
  );

  const isProjectScoped = sql`COALESCE(${runsAlias}.project_id, ${scratchRunsAlias}.project_id) IS NOT NULL`;
  const shared = sql`(${scratchRunsAlias}.visibility = 'project' AND ${scratchRunsAlias}.personal_memory_protected_at IS NULL AND ${isProjectScoped})`;
  const visible =
    viewerUserId === null
      ? shared
      : sql`(${shared} OR (${scratchRunsAlias}.created_by_user_id = ${viewerUserId}
      AND ${scratchRunsAlias}.visibility IN ('private', 'project')))`;

  return sql`(${runsAlias}.run_kind <> 'scratch'
    OR (${scratchRunsAlias}.run_id IS NOT NULL AND ${visible}))`;
}

export function runIdVisibleToViewerSql(
  runIdCol: SQLWrapper,
  viewerUserId: string | null,
): SQL {
  return sql`(${runIdCol} IS NULL OR EXISTS (
    SELECT 1
    FROM runs _vis_r
    LEFT JOIN scratch_runs _vis_sr ON _vis_sr.run_id = _vis_r.id
    WHERE _vis_r.id = ${runIdCol}
      AND ${scratchRunVisibleSql(viewerUserId, { runs: "_vis_r", scratchRuns: "_vis_sr" })}
  ))`;
}
