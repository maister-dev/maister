import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { InteractiveTaskLaunchPrincipal } from "./admission-types";
import type { TransferPredecessorTaskLaunchResult } from "./launch-handoff";

import { and, eq } from "drizzle-orm";
import pino from "pino";

import { runs, taskLaunchIntents } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import {
  acquireTaskLaunchKeyLock,
  interactiveTaskLaunchAuthority,
  replayTaskLaunch,
} from "./launch-intent";
import { launchRefusal } from "./launch-refusal";

const log = pino({ name: "handoff-replay", level: process.env.LOG_LEVEL ?? "info" });

type HandoffDecision = Readonly<{
  principal: InteractiveTaskLaunchPrincipal;
  projectId: string;
  taskId: string;
  runId: string;
  requestKey: string;
  authorize: (tx: Db) => Promise<void>;
  matches: (intent: typeof taskLaunchIntents.$inferSelect) => boolean;
}>;

async function replayDecision(
  db: Db,
  decision: HandoffDecision,
): Promise<TransferPredecessorTaskLaunchResult | null> {
  const { principal, projectId, requestKey, runId } = decision;
  const authority = interactiveTaskLaunchAuthority(principal);

  return db.transaction(async (tx) => {
    await acquireTaskLaunchKeyLock(tx, authority, projectId, requestKey);
    await decision.authorize(tx);

    const [prior] = await tx.select().from(taskLaunchIntents).where(and(
      eq(taskLaunchIntents.principalKind, authority.principalKind),
      eq(taskLaunchIntents.principalId, authority.principalId),
      eq(taskLaunchIntents.projectId, projectId),
      eq(taskLaunchIntents.operation, authority.operation),
      eq(taskLaunchIntents.requestKey, requestKey),
    ));

    if (!prior) return null;
    if (prior.sourceRunId !== runId || prior.taskId !== decision.taskId || !decision.matches(prior)) {
      log.warn({ runId, intentId: prior.id }, "[FIX:DAC-08] handoff replay differs from accepted decision");
      throw launchRefusal("launch_request_key_conflict");
    }

    // The browser confirms a decision. Its original derived settings may since
    // have changed. Reauthorize the frozen launch, including unattended delivery.
    const receipt = await replayTaskLaunch(tx, authority, projectId, requestKey, prior.payloadDigest);
    const [predecessor] = await tx.select({ status: runs.status }).from(runs).where(eq(runs.id, runId));

    if (!receipt || !predecessor) throw launchRefusal("launch_source_unavailable");

    return {
      kind: "replayed",
      receipt,
      predecessorRunId: runId,
      predecessorStatus: predecessor.status,
      predecessorSettledIntentId: null,
    };
  });
}

/** A concurrent transfer can invalidate any unlocked preparation read. Prefer
 * the exact committed decision if it won while those checks were in flight. */
export async function withHandoffReplay(
  db: Db,
  decision: HandoffDecision,
  submit: () => Promise<TransferPredecessorTaskLaunchResult>,
): Promise<TransferPredecessorTaskLaunchResult> {
  const prior = await replayDecision(db, decision);

  if (prior) return prior;
  let result: TransferPredecessorTaskLaunchResult;

  try {
    result = await submit();
  } catch (error) {
    if (!isMaisterError(error) || !["CONFLICT", "PRECONDITION", "EXECUTOR_UNAVAILABLE"].includes(error.code))
      throw error;
    const committed = await replayDecision(db, decision);

    if (!committed) throw error;
    log.info({ runId: decision.runId, intentId: committed.receipt.intentId }, "[FIX:DAC-08] recovered concurrent handoff");

    return committed;
  }

  if (result.kind === "transferred") return result;
  // A launch-layer replay cannot check decision-specific disclosure grants.
  const committed = await replayDecision(db, decision);

  if (!committed) throw launchRefusal("launch_source_unavailable");

  return committed;
}
