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
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;

    await authorizePeekRun(userId, runId, txDb as never);
    const isolation = await readRunIsolationProjection(txDb, runId);

    await authorizePeekRun(userId, runId, txDb as never);

    return isolation;
  });
}
