import "server-only";

import type { Run } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { InteractiveTaskLaunchPrincipal } from "./admission-types";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { runs } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  lockProjectReadGrant,
  lockProjectWriteGrant,
} from "@/lib/project-action-authority";
import { assertScratchRunVisibleForActor } from "@/lib/scratch-runs/visibility";
import { assertInteractiveTaskLaunchPrincipal } from "./admission-types";
import { isLatestPrimaryRunForTask } from "./return-eligibility";

function unavailableReturnRun(): MaisterError {
  return new MaisterError("PRECONDITION", "Run not found", {
    details: { reason: "run_unavailable" },
  });
}

export async function authorizeReturnInTx(
  tx: Db,
  principal: InteractiveTaskLaunchPrincipal,
  projectId: string,
  runId: string,
): Promise<void> {
  if (
    !(await lockProjectWriteGrant(tx, projectId, principal.userId, [
      "editTask",
      "launchRun",
      "readRepoFiles",
    ]))
  ) {
    if (!(await lockProjectReadGrant(tx, projectId, principal.userId))) {
      throw unavailableReturnRun();
    }
    throw new MaisterError(
      "UNAUTHORIZED",
      "Correction permissions are no longer available",
    );
  }
  await authorizeRunKnowledgeDisclosure(
    tx,
    { kind: "user", userId: principal.userId },
    runId,
  );
}

/** Preflight the target before accepting input and recheck it on service entry. */
export async function authorizeAgentTaskReturnAccess(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  runId: string,
): Promise<Pick<Run, "id" | "taskId" | "status"> & { projectId: string }> {
  assertInteractiveTaskLaunchPrincipal(principal);
  const [run] = await db
    .select({
      id: runs.id,
      projectId: runs.projectId,
      taskId: runs.taskId,
      status: runs.status,
      runKind: runs.runKind,
    })
    .from(runs)
    .where(sharedRunById(runId));
  const projectId = run?.projectId;

  if (!projectId) throw unavailableReturnRun();
  if (run.runKind === "scratch") {
    await assertScratchRunVisibleForActor(db, runId, principal.userId);
  }

  await db.transaction((tx) =>
    authorizeReturnInTx(tx, principal, projectId, runId),
  );

  return { id: run.id, taskId: run.taskId, status: run.status, projectId };
}

export async function assertCurrentReturnSource(
  db: Db,
  taskId: string,
  runId: string,
): Promise<void> {
  if (!(await isLatestPrimaryRunForTask(db, taskId, runId))) {
    throw new MaisterError(
      "CONFLICT",
      "Only the latest primary run for a task can be returned for corrections",
      { details: { reason: "not_latest_primary_run" } },
    );
  }
}
