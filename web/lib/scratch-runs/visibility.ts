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
  log.debug(
    { runId, viewerUserId, action, authMode: opts?.authMode ?? "user" },
    "scratch visibility check",
  );

  // Separate queries (no .leftJoin) so minimal FakeDb mocks in route unit tests work cleanly.
  const runRows = await db
    .select({
      id: runs.id,
      runKind: runs.runKind,
      projectId: runs.projectId,
      createdByUserId: runs.createdByUserId,
    })
    .from(runs)
    .where(eq(runs.id, runId));
  const run = runRows[0];

  if (!run) {
    log.warn(
      { runId, projectId: null, viewerUserId, reason: "missing_run", action },
      "scratch_run.visibility.denied",
    );
    throw unavailableScratchRun();
  }

  if (run.runKind !== "scratch") {
    if (!opts?.allowMissingScratchRowForNonScratch) {
      log.warn(
        {
          runId,
          projectId: run.projectId ?? null,
          viewerUserId,
          reason: "not_scratch_run",
          action,
        },
        "scratch_run.visibility.denied",
      );
      throw unavailableScratchRun();
    }

    let access: ProjectAccess | null = null;

    if (run.projectId) {
      if (opts.authMode === "session") {
        access = (await requireProjectAction(run.projectId, action)) ?? null;
      } else if (viewerUserId !== null) {
        access =
          (await requireProjectActionForUser(
            viewerUserId,
            run.projectId,
            action,
          )) ?? null;
      }
    }

    return {
      runId: run.id,
      runKind: run.runKind,
      projectId: run.projectId ?? null,
      createdByUserId: run.createdByUserId ?? null,
      visibility: null,
      linkedTaskId: null,
      visibilityChangedAt: null,
      visibilityChangedBy: null,
      isOwn:
        viewerUserId !== null &&
        run.createdByUserId !== null &&
        run.createdByUserId === viewerUserId,
      access,
    };
  }

  const scratchRows = await db
    .select({
      runId: scratchRuns.runId,
      projectId: scratchRuns.projectId,
      createdByUserId: scratchRuns.createdByUserId,
      visibility: scratchRuns.visibility,
      linkedTaskId: scratchRuns.linkedTaskId,
      visibilityChangedAt: scratchRuns.visibilityChangedAt,
      visibilityChangedBy: scratchRuns.visibilityChangedBy,
    })
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, runId));
  const scratch = scratchRows[0];
  const rawVisibility = scratch?.visibility;
  const visibility: ScratchVisibility | null =
    rawVisibility === "private" || rawVisibility === "project"
      ? rawVisibility
      : null;

  if (!scratch || visibility === null) {
    log.warn(
      {
        runId,
        projectId: run.projectId ?? null,
        viewerUserId,
        reason: "missing_scratch_row",
        action,
      },
      "scratch_run.visibility.denied",
    );
    throw unavailableScratchRun();
  }

  const projectId = run.projectId ?? scratch.projectId ?? null;
  const createdByUserId =
    scratch.createdByUserId ?? run.createdByUserId ?? null;

  // Evaluate private isolation BEFORE project RBAC so global admins never bypass it.
  if (
    !canViewerReadScratchRun({
      visibility,
      createdByUserId,
      viewerUserId,
    })
  ) {
    log.warn(
      {
        runId,
        projectId,
        viewerUserId,
        reason: "private_non_author",
        action,
        tokenKind: viewerUserId === null ? "non_personal" : "user",
      },
      "scratch_run.visibility.denied",
    );
    throw unavailableScratchRun();
  }

  if (!projectId) {
    if (viewerUserId === null || createdByUserId !== viewerUserId) {
      log.warn(
        {
          runId,
          projectId: null,
          viewerUserId,
          reason: "project_less_non_author",
          action,
        },
        "scratch_run.visibility.denied",
      );
      throw unavailableScratchRun();
    }

    return {
      runId: run.id,
      runKind: run.runKind,
      projectId: null,
      createdByUserId,
      visibility,
      linkedTaskId: scratch.linkedTaskId ?? null,
      visibilityChangedAt: scratch.visibilityChangedAt ?? null,
      visibilityChangedBy: scratch.visibilityChangedBy ?? null,
      isOwn: true,
      access: null,
    };
  }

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

  return {
    runId: run.id,
    runKind: run.runKind,
    projectId,
    createdByUserId,
    visibility,
    linkedTaskId: scratch.linkedTaskId ?? null,
    visibilityChangedAt: scratch.visibilityChangedAt ?? null,
    visibilityChangedBy: scratch.visibilityChangedBy ?? null,
    isOwn: viewerUserId !== null && createdByUserId === viewerUserId,
    access,
  };
}

export async function assertScratchRunVisibleForActor(
  db: Db,
  runId: string,
  viewerUserId: string | null,
): Promise<void> {
  const runRows = await db
    .select({
      id: runs.id,
      runKind: runs.runKind,
      projectId: runs.projectId,
      createdByUserId: runs.createdByUserId,
    })
    .from(runs)
    .where(eq(runs.id, runId));
  const run = runRows[0];

  if (!run) {
    throw unavailableScratchRun();
  }

  if (run.runKind !== "scratch") {
    return;
  }

  const scratchRows = await db
    .select({
      runId: scratchRuns.runId,
      projectId: scratchRuns.projectId,
      createdByUserId: scratchRuns.createdByUserId,
      visibility: scratchRuns.visibility,
    })
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, runId));
  const scratch = scratchRows[0];
  const rawVisibility = scratch?.visibility;
  const visibility: ScratchVisibility | null =
    rawVisibility === "private" || rawVisibility === "project"
      ? rawVisibility
      : null;

  if (!scratch || visibility === null) {
    log.warn(
      {
        runId,
        projectId: run.projectId ?? null,
        viewerUserId,
        reason: "missing_scratch_row",
      },
      "scratch_run.visibility.denied",
    );
    throw unavailableScratchRun();
  }

  const createdByUserId =
    scratch.createdByUserId ?? run.createdByUserId ?? null;

  if (
    !canViewerReadScratchRun({
      visibility,
      createdByUserId,
      viewerUserId,
    })
  ) {
    log.warn(
      {
        runId,
        projectId: run.projectId ?? scratch.projectId ?? null,
        viewerUserId,
        reason: "private_non_author",
        tokenKind: viewerUserId === null ? "non_personal" : "user",
      },
      "scratch_run.visibility.denied",
    );
    throw unavailableScratchRun();
  }
}

export function scratchRunVisibleSql(
  viewerUserId: string | null,
  aliases?: { runs?: string; scratchRuns?: string },
): SQL {
  const runsAlias = sql.raw(`"${safeSqlIdentifier(aliases?.runs ?? "runs")}"`);
  const scratchRunsAlias = sql.raw(
    `"${safeSqlIdentifier(aliases?.scratchRuns ?? "scratch_runs")}"`,
  );

  if (viewerUserId === null) {
    return sql`(${runsAlias}.run_kind <> 'scratch' OR (${scratchRunsAlias}.run_id IS NOT NULL AND ${scratchRunsAlias}.visibility = 'project'))`;
  }

  return sql`(${runsAlias}.run_kind <> 'scratch' OR (${scratchRunsAlias}.run_id IS NOT NULL AND (${scratchRunsAlias}.visibility = 'project' OR (${scratchRunsAlias}.visibility = 'private' AND ${scratchRunsAlias}.created_by_user_id = ${viewerUserId}))))`;
}

export function runIdVisibleToViewerSql(
  runIdCol: SQLWrapper,
  viewerUserId: string | null,
): SQL {
  const scratchClause =
    viewerUserId === null
      ? sql`_vis_sr.visibility = 'project'`
      : sql`(_vis_sr.visibility = 'project' OR (_vis_sr.visibility = 'private' AND _vis_sr.created_by_user_id = ${viewerUserId}))`;

  return sql`(${runIdCol} IS NULL OR EXISTS (
    SELECT 1
    FROM runs _vis_r
    LEFT JOIN scratch_runs _vis_sr ON _vis_sr.run_id = _vis_r.id
    WHERE _vis_r.id = ${runIdCol}
      AND (
        _vis_r.run_kind <> 'scratch'
        OR (_vis_sr.run_id IS NOT NULL AND ${scratchClause})
      )
  ))`;
}
