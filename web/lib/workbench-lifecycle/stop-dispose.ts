import "server-only";

import type { Workspace } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type {
  StopThenArchiveResult,
  StopThenDropResult,
  WorkbenchLifecycleDeps,
  WorkbenchLifecycleOptions,
} from "./types";

import {
  addressedArchiveResult,
  disposeAddressedWorkbench,
  findAddressedWorkbench,
  removeAddressedWorkbench,
} from "./addressed-disposal";
import { authorizeLifecycleRun, loadAuthorizedContextForUser } from "./context";
import { db } from "./db";
import { depsFromOptions } from "./deps";
import { archiveWorkbenchForCtx, removeWorkbenchForCtx } from "./removal";
import { stopRunByKind } from "./stop";

import { requireRunProjectId } from "@/lib/runs/run-kind-invariants";

async function stopForAddressedDisposal(
  runId: string,
  userId: string,
  deps: WorkbenchLifecycleDeps,
): Promise<{
  client: ExecutionDb;
  workspace: Workspace;
  supervisorStopped: boolean;
} | null> {
  const client = db();
  const workspace = await findAddressedWorkbench(client, runId);

  if (!workspace) return null;
  await authorizeLifecycleRun(
    deps,
    runId,
    requireRunProjectId(workspace.projectId, runId),
    "recoverRun",
    userId,
  );
  if (workspace.removedAt)
    return { client, workspace, supervisorStopped: false };
  const { stopRunForUser } = await import("@/lib/runs/stop");
  const { supervisorStopped } = await stopRunForUser(userId, runId);

  return { client, workspace, supervisorStopped };
}

// POST /api/runs/{runId}/stop-archive — all workspace-backed run kinds. Stop
// commits the parked status first; an archive failure leaves the run retryable.
export async function stopThenArchive(
  runId: string,
  options?: WorkbenchLifecycleOptions,
): Promise<StopThenArchiveResult> {
  const deps = depsFromOptions(options);

  const sessionUser = await deps.requireActiveSession();

  if (!options?.deps) {
    const stopped = await stopForAddressedDisposal(runId, sessionUser.id, deps);

    if (stopped) {
      const { client, workspace, supervisorStopped } = stopped;
      const receipt = await disposeAddressedWorkbench(client, workspace, {
        kind: "archive",
        actorUserId: sessionUser.id,
      });

      return { ...addressedArchiveResult(runId, receipt), supervisorStopped };
    }
  }

  const ctx = await loadAuthorizedContextForUser(
    deps,
    runId,
    "recoverRun",
    sessionUser.id,
  );

  const stop = await stopRunByKind(runId, ctx, deps);
  const parkedCtx = {
    ...(await deps.loadContext(runId)),
    viewerUserId: sessionUser.id,
  };
  const archive = await archiveWorkbenchForCtx(runId, parkedCtx, deps);

  return { ...archive, supervisorStopped: stop.supervisorStopped };
}

// POST /api/runs/{runId}/stop-drop — all workspace-backed run kinds.
export async function stopThenDrop(
  runId: string,
  options?: WorkbenchLifecycleOptions,
): Promise<StopThenDropResult> {
  const deps = depsFromOptions(options);

  const sessionUser = await deps.requireActiveSession();

  if (!options?.deps) {
    const stopped = await stopForAddressedDisposal(runId, sessionUser.id, deps);

    if (stopped) {
      const { client, workspace, supervisorStopped } = stopped;
      const drop = await removeAddressedWorkbench(
        client,
        workspace,
        "drop",
        sessionUser.id,
      );

      return { ...drop, supervisorStopped };
    }
  }

  const ctx = await loadAuthorizedContextForUser(
    deps,
    runId,
    "recoverRun",
    sessionUser.id,
  );

  const stop = await stopRunByKind(runId, ctx, deps);
  const parkedCtx = {
    ...(await deps.loadContext(runId)),
    viewerUserId: sessionUser.id,
  };
  const drop = await removeWorkbenchForCtx(runId, parkedCtx, deps, "drop");

  return { ...drop, supervisorStopped: stop.supervisorStopped };
}
