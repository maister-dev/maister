import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { FlowDriverClaim } from "./driver-claim";

import { setTimeout as delay } from "node:timers/promises";

import pino from "pino";

import {
  releaseFlowDriverClaim,
  renewFlowDriverClaim,
  yieldInterruptedFlowDriver,
} from "./driver-claim";

import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { isMaisterError } from "@/lib/errors";
import { isProjectionTransactionUnavailable } from "@/lib/execution-host/events/projection-transaction";

const log = pino({
  name: "flow-driver",
  level: process.env.LOG_LEVEL ?? "info",
});

/** Renewal is independent of the graph's external waits. Shutdown drains the
 * renewal before releasing only this token; a failed renewal cancels all later
 * traversal transactions and owner admission, leaving durable work recoverable.
 */
export async function withFlowDriver<T>(
  db: Db,
  claim: FlowDriverClaim,
  work: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const lifetime = new AbortController();
  const renewal = new AbortController();
  const traversalSignal = signal
    ? AbortSignal.any([signal, lifetime.signal])
    : lifetime.signal;
  const renew = (async () => {
    while (!renewal.signal.aborted && !traversalSignal.aborted) {
      try {
        await delay(10_000, undefined, { signal: renewal.signal });
      } catch (error) {
        if (renewal.signal.aborted) return;
        throw error;
      }
      if (traversalSignal.aborted) return;
      try {
        await renewFlowDriverClaim(db, claim);
      } catch (error) {
        log.warn(
          {
            runId: claim.runId,
            assignmentId: claim.assignmentId,
            code: isMaisterError(error) ? error.code : undefined,
            reason: isMaisterError(error) ? error.details?.reason : undefined,
            ...queryErrorDiagnostics(error),
          },
          "flow-driver-renewal-lost",
        );
        lifetime.abort(error);

        return;
      }
    }
  })();

  log.info(
    { runId: claim.runId, assignmentId: claim.assignmentId },
    "flow-driver-acquired",
  );
  let interrupted = false;

  try {
    return await work(traversalSignal);
  } catch (error) {
    interrupted = isProjectionTransactionUnavailable(error);
    throw error;
  } finally {
    renewal.abort();
    await renew;
    if (interrupted || isProjectionTransactionUnavailable(lifetime.signal.reason))
      await yieldInterruptedFlowDriver(db, claim);
    else await releaseFlowDriverClaim(db, claim);
    log.info(
      { runId: claim.runId, assignmentId: claim.assignmentId },
      "flow-driver-released",
    );
  }
}
