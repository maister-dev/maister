import "server-only";

import type { RunIsolationSnapshot } from "./run-projection-contract";
import type { Db } from "@/lib/execution-host/db";

import { authorizeIsolationRetry } from "./retry-authority";
import { readRunIsolationProjection } from "./run-projection";

import { isMaisterError } from "@/lib/errors";
import { authorizePeekRun } from "@/lib/runs/peek-read-model";

export async function readRunIsolationSnapshotForViewer(
  db: Db,
  userId: string,
  runId: string,
): Promise<RunIsolationSnapshot> {
  return db.transaction(async (tx) => {
    const access = await authorizePeekRun(userId, runId, tx);
    const isolation = await readRunIsolationProjection(tx, runId);
    let canRetryVerification = false;

    try {
      await authorizeIsolationRetry(tx, access);
      canRetryVerification = true;
    } catch (error) {
      if (!isMaisterError(error) || error.code !== "UNAUTHORIZED") throw error;
    }
    // A denied recovery grant may also mean the viewer lost read access.
    await authorizePeekRun(userId, runId, tx);

    return { isolation, canRetryVerification };
  });
}
