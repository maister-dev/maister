import "server-only";

import type { RunIsolationProjection } from "./run-projection-contract";
import type { Db } from "@/lib/execution-host/db";

import { readRunIsolationProjection } from "./run-projection";

import { authorizePeekRun } from "@/lib/runs/peek-read-model";

export async function readRunIsolationProjectionForViewer(
  db: Db,
  userId: string,
  runId: string,
): Promise<RunIsolationProjection> {
  await authorizePeekRun(userId, runId);
  const isolation = await readRunIsolationProjection(db, runId);

  await authorizePeekRun(userId, runId);

  return isolation;
}
