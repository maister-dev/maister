import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";

import { and, eq } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import { productTaskMaterials, scratchRuns, tasks } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { lockScratchRunRows } from "@/lib/scratch-runs/turn-completion";
import { SCRATCH_SHARE_CONFIRMATION_REQUIRED } from "@/lib/scratch-runs/visibility-contract";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";

const log = pino({
  name: "scratch-visibility",
  level: process.env.LOG_LEVEL ?? "info",
});

export function assertScratchCanPublish(
  personalMemoryProtectedAt: Date | null | undefined,
): void {
  if (personalMemoryProtectedAt)
    throw new MaisterError(
      "CONFLICT",
      "This Scratch contains private memory. Start a fresh project-visible Scratch to share work.",
      {
        details: { reason: "scratch_personal_memory_protected" },
      },
    );
}

export type UpdateScratchVisibilityResult = {
  ok: true;
  runId: string;
  visibility: ScratchVisibility;
  visibilityChangedAt: Date | null;
  visibilityChangedBy: string | null;
};

export type LinkScratchTaskResult = {
  ok: true;
  runId: string;
  linkedTaskId: string;
  alreadyLinked: boolean;
  promotedVisibility: boolean;
  visibility: ScratchVisibility;
};

/** Check the audience from the Scratch row held by the task writer. */
export function assertScratchTaskShareConsent(input: {
  runId: string;
  viewerUserId: string;
  visibility: ScratchVisibility;
  personalMemoryProtectedAt?: Date | null;
  confirmShare: true | undefined;
}): void {
  assertScratchCanPublish(input.personalMemoryProtectedAt);
  if (input.visibility !== "private" || input.confirmShare === true) return;
  log.warn(
    { runId: input.runId, viewerUserId: input.viewerUserId },
    "[FIX:scratch-share-consent] private task attachment requires confirmation",
  );
  throw new MaisterError(
    "CONFLICT",
    "Confirm sharing the private conversation",
    {
      details: { reason: SCRATCH_SHARE_CONFIRMATION_REQUIRED },
    },
  );
}

export async function updateScratchRunVisibility(input: {
  db?: Db;
  runId: string;
  viewerUserId: string;
  visibility: ScratchVisibility;
}): Promise<UpdateScratchVisibilityResult> {
  const db = (input.db ?? getDb()) as Db;

  return db.transaction(async (tx) => {
    log.debug(
      {
        runId: input.runId,
        viewerUserId: input.viewerUserId,
        targetVisibility: input.visibility,
      },
      "acquiring scratch lock for visibility update",
    );
    await lockScratchRunRows(tx, input.runId);

    const auth = await authorizeProjectScratchRun(
      tx,
      input.runId,
      input.viewerUserId,
      "operateScratchRun",
    );

    if (!auth.projectId || auth.visibility === null) {
      throw unavailableScratchRun();
    }

    if (auth.createdByUserId !== input.viewerUserId) {
      log.warn(
        {
          runId: input.runId,
          projectId: auth.projectId,
          viewerUserId: input.viewerUserId,
          reason: "scratch_visibility_author_only",
          action: "operateScratchRun",
        },
        "scratch_run.visibility.denied",
      );
      throw new MaisterError(
        "UNAUTHORIZED",
        "Only the scratch run author can change visibility",
        { details: { reason: "scratch_visibility_author_only" } },
      );
    }

    if (auth.visibility === input.visibility) {
      log.debug(
        {
          runId: input.runId,
          projectId: auth.projectId,
          viewerUserId: input.viewerUserId,
          visibility: auth.visibility,
        },
        "scratch visibility unchanged",
      );

      return {
        ok: true,
        runId: input.runId,
        visibility: auth.visibility,
        visibilityChangedAt: auth.visibilityChangedAt,
        visibilityChangedBy: auth.visibilityChangedBy,
      };
    }

    if (input.visibility === "project")
      assertScratchCanPublish(auth.personalMemoryProtectedAt);
    if (input.visibility === "private") {
      const materialRows = await tx
        .select({ id: productTaskMaterials.id })
        .from(productTaskMaterials)
        .where(eq(productTaskMaterials.runId, input.runId))
        .limit(1);

      if (auth.linkedTaskId !== null || materialRows.length > 0) {
        log.warn(
          {
            runId: input.runId,
            projectId: auth.projectId,
            viewerUserId: input.viewerUserId,
            reason: "scratch_linked_to_task",
            action: "operateScratchRun",
          },
          "scratch_run.visibility.denied",
        );
        throw new MaisterError(
          "CONFLICT",
          "Scratch runs linked to a task or Product material cannot be made private",
          { details: { reason: "scratch_linked_to_task" } },
        );
      }
    }

    const now = new Date();

    await tx
      .update(scratchRuns)
      .set({
        visibility: input.visibility,
        visibilityChangedAt: now,
        visibilityChangedBy: input.viewerUserId,
        updatedAt: now,
      })
      .where(eq(scratchRuns.runId, input.runId));

    log.info(
      {
        runId: input.runId,
        projectId: auth.projectId,
        actorUserId: input.viewerUserId,
        fromVisibility: auth.visibility,
        toVisibility: input.visibility,
        trigger: "manual",
      },
      "scratch_run.visibility.changed",
    );

    return {
      ok: true,
      runId: input.runId,
      visibility: input.visibility,
      visibilityChangedAt: now,
      visibilityChangedBy: input.viewerUserId,
    };
  });
}

export async function linkScratchRunToTask(input: {
  db?: Db;
  runId: string;
  viewerUserId: string;
  taskId: string;
  confirmShare?: true;
  assertReview?: (tx: Db) => Promise<void>;
}): Promise<LinkScratchTaskResult> {
  const db = (input.db ?? getDb()) as Db;

  return db.transaction(async (tx) => {
    log.debug(
      {
        runId: input.runId,
        viewerUserId: input.viewerUserId,
        taskId: input.taskId,
      },
      "acquiring scratch lock for task link",
    );
    await lockScratchRunRows(tx, input.runId);

    const auth = await authorizeProjectScratchRun(
      tx,
      input.runId,
      input.viewerUserId,
      "operateScratchRun",
    );

    if (!auth.projectId || auth.visibility === null) {
      throw unavailableScratchRun();
    }

    await input.assertReview?.(tx);
    if (auth.linkedTaskId === input.taskId) {
      log.debug(
        {
          runId: input.runId,
          projectId: auth.projectId,
          viewerUserId: input.viewerUserId,
          taskId: input.taskId,
        },
        "scratch task link idempotent replay",
      );

      return {
        ok: true,
        runId: input.runId,
        linkedTaskId: input.taskId,
        alreadyLinked: true,
        promotedVisibility: false,
        visibility: auth.visibility,
      };
    }

    if (auth.linkedTaskId !== null) {
      log.warn(
        {
          runId: input.runId,
          projectId: auth.projectId,
          viewerUserId: input.viewerUserId,
          reason: "scratch_already_linked",
          action: "operateScratchRun",
        },
        "scratch_run.visibility.denied",
      );
      throw new MaisterError(
        "CONFLICT",
        "Scratch run is already linked to another task",
        { details: { reason: "scratch_already_linked" } },
      );
    }

    const taskRows = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(eq(tasks.id, input.taskId), eq(tasks.projectId, auth.projectId)),
      );

    if (taskRows.length === 0) {
      log.warn(
        {
          runId: input.runId,
          projectId: auth.projectId,
          viewerUserId: input.viewerUserId,
          taskId: input.taskId,
          reason: "task_unavailable",
          action: "operateScratchRun",
        },
        "scratch_run.visibility.denied",
      );
      throw new MaisterError(
        "PRECONDITION",
        "Task is unavailable in this project",
      );
    }

    const now = new Date();
    const promotedVisibility = auth.visibility !== "project";

    assertScratchTaskShareConsent({
      runId: input.runId,
      viewerUserId: input.viewerUserId,
      visibility: auth.visibility,
      personalMemoryProtectedAt: auth.personalMemoryProtectedAt,
      confirmShare: input.confirmShare,
    });
    await tx
      .update(scratchRuns)
      .set({
        linkedTaskId: input.taskId,
        visibility: "project",
        ...(promotedVisibility
          ? {
              visibilityChangedAt: now,
              visibilityChangedBy: input.viewerUserId,
            }
          : {}),
        updatedAt: now,
      })
      .where(eq(scratchRuns.runId, input.runId));

    if (promotedVisibility) {
      log.info(
        {
          runId: input.runId,
          projectId: auth.projectId,
          actorUserId: input.viewerUserId,
          fromVisibility: auth.visibility,
          toVisibility: "project",
          trigger: "link_task",
        },
        "scratch_run.visibility.changed",
      );
    }

    log.info(
      {
        runId: input.runId,
        projectId: auth.projectId,
        actorUserId: input.viewerUserId,
        taskId: input.taskId,
        promotedVisibility,
      },
      "scratch_run.task_linked",
    );

    return {
      ok: true,
      runId: input.runId,
      linkedTaskId: input.taskId,
      alreadyLinked: false,
      promotedVisibility,
      visibility: "project",
    };
  });
}
