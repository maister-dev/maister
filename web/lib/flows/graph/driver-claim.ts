import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { Run, ExecutionAssignment } from "@/lib/db/schema";

import { randomUUID } from "node:crypto";

import {
  and,
  eq,
  isNotNull,
  isNull,
  lte,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";

import { compileManifest } from "./compile";
import { flowTraversalRequirements } from "./traversal-requirements";

import {
  runs,
  executionAssignments,
  flowRevisions,
  flows,
  nodeAttempts,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { projectionTransaction } from "@/lib/execution-host/events/projection-transaction";
import {
  assertSpecialistExecutor,
  beginSpecialistExecutor,
  renewSpecialistExecutor,
} from "@/lib/specialist-assignments/executor-lease";
import { parseExecutableStoredFlowManifest } from "@/lib/flows/manifest-parser";
import { manifestDigest } from "@/lib/flows/digest";
import { currentBudgetTermination } from "@/lib/runs/budget-termination";

type PlacedFlowDriverScope = Readonly<{
  scope: "assignment";
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
  specialistOwnerEpoch?: number;
}>;
type UnplacedSessionlessFlowDriverScope = Readonly<{
  scope: "unplaced_sessionless";
  runId: string;
  assignmentId: null;
  manifestDigest: string;
}>;
export type FlowDriverClaim = (
  PlacedFlowDriverScope | UnplacedSessionlessFlowDriverScope
) &
  Readonly<{
    token: string;
  }>;

/** NO KEY UPDATE serializes run transitions without blocking human-assignment event foreign keys. */
async function lockFlowDriverRun(
  tx: Db,
  runId: string,
): Promise<Pick<
  Run,
  | "id"
  | "runKind"
  | "status"
  | "executionAssignmentId"
  | "flowId"
  | "flowRevisionId"
  | "flowDriverToken"
> | null> {
  const [run] = await tx
    .select({
      id: runs.id,
      runKind: runs.runKind,
      status: runs.status,
      executionAssignmentId: runs.executionAssignmentId,
      flowId: runs.flowId,
      flowRevisionId: runs.flowRevisionId,
      budgetState: runs.budgetState,
      currentStepId: runs.currentStepId,
      flowDriverToken: runs.flowDriverToken,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .for("no key update");

  if (run && (await currentBudgetTermination(tx, run))) return null;

  return run?.runKind === "flow" &&
    ["Running", "NeedsInput"].includes(run.status)
    ? run
    : null;
}

async function currentPlacedAssignment(
  tx: Db,
  runId: string,
  assignmentId: string,
): Promise<ExecutionAssignment | null> {
  const [assignment] = await tx
    .select()
    .from(executionAssignments)
    .where(
      and(
        eq(executionAssignments.id, assignmentId),
        eq(executionAssignments.runId, runId),
      ),
    )
    // The fence guards active state, while prompt evidence needs FK key-share.
    .for("no key update");

  return assignment?.state === "active" && assignment.addressedStopRequestedAt === null
    ? assignment : null;
}

async function hasAssignmentHistory(tx: Db, runId: string): Promise<boolean> {
  const [assignment] = await tx
    .select({ id: executionAssignments.id })
    .from(executionAssignments)
    .where(eq(executionAssignments.runId, runId))
    .limit(1);

  return assignment !== undefined;
}

/** Read the stored graph, never a client-supplied no-host flag or an invented assignment. */
async function storedSessionlessManifestDigest(
  tx: Db,
  run: Pick<Run, "flowId" | "flowRevisionId">,
): Promise<string | null> {
  const [source] = run.flowRevisionId
    ? await tx
        .select({ manifest: flowRevisions.manifest })
        .from(flowRevisions)
        .where(eq(flowRevisions.id, run.flowRevisionId))
    : await tx
        .select({ manifest: flows.manifest })
        .from(flows)
        .where(eq(flows.id, run.flowId ?? ""));

  if (!source) return null;
  const manifest = parseExecutableStoredFlowManifest(source.manifest, {
    code: "CONFIG",
    surface: "unplaced-flow-driver",
    manifestLabel: "stored Flow traversal",
  });
  const requirements = flowTraversalRequirements(compileManifest(manifest));

  return requirements.ownedPrompts || requirements.cliActions
    ? null
    : manifestDigest(manifest);
}

export class FlowDriverClaimLost extends MaisterError {
  constructor(claim: FlowDriverClaim) {
    super("CONFLICT", "Flow traversal no longer owns its continuation", {
      details: {
        reason: "flow_driver_claim_lost",
        runId: claim.runId,
        assignmentId: claim.assignmentId,
      },
    });
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isFlowDriverClaimLost(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current = error;

  while (current instanceof Error && !visited.has(current)) {
    if (current instanceof FlowDriverClaimLost) return true;
    visited.add(current);
    current = current.cause;
  }

  return false;
}

/** Serialize with run/assignment transitions before checking the traversal
 * token. Call again immediately before commit to reject an expired lease even
 * when this transaction prevented a successor from taking the run lock.
 */
export async function assertFlowDriverClaim(
  tx: Db,
  claim: FlowDriverClaim,
): Promise<void> {
  const run = await lockFlowDriverRun(tx, claim.runId);

  if (!run || run.executionAssignmentId !== claim.assignmentId)
    throw new FlowDriverClaimLost(claim);
  if (claim.scope === "assignment") {
    const assignment = await currentPlacedAssignment(
      tx,
      claim.runId,
      claim.assignmentId,
    );

    if (assignment?.epoch !== claim.assignmentEpoch)
      throw new FlowDriverClaimLost(claim);
  } else if (
    (await hasAssignmentHistory(tx, claim.runId)) ||
    (await storedSessionlessManifestDigest(tx, run)) !== claim.manifestDigest
  ) {
    throw new FlowDriverClaimLost(claim);
  }
  await assertFlowDriverCommit(tx, claim);
}

/** The caller already holds the run/assignment locks. Its own terminal
 * transition may release the assignment; the pointer, token and lease must
 * still match when that transition commits.
 */
export async function assertFlowDriverCommit(
  tx: Db,
  claim: FlowDriverClaim,
): Promise<void> {
  const [current] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.id, claim.runId),
        claim.scope === "assignment"
          ? eq(runs.executionAssignmentId, claim.assignmentId)
          : isNull(runs.executionAssignmentId),
        eq(runs.runKind, "flow"),
        isNull(runs.companyCancellationIntent),
        eq(runs.flowDriverToken, claim.token),
        sql`${runs.flowDriverLeaseExpiresAt} > clock_timestamp()`,
      ),
    );

  if (!current) throw new FlowDriverClaimLost(claim);
  if (claim.scope === "assignment" && claim.specialistOwnerEpoch !== undefined)
    await assertSpecialistExecutor(
      tx,
      claim.runId,
      claim.assignmentId,
      claim.specialistOwnerEpoch,
    );
  if (claim.scope === "unplaced_sessionless") {
    const [run] = await tx.select().from(runs).where(eq(runs.id, claim.runId));

    if (
      !run ||
      (await hasAssignmentHistory(tx, claim.runId)) ||
      (await storedSessionlessManifestDigest(tx, run)) !== claim.manifestDigest
    )
      throw new FlowDriverClaimLost(claim);
  }
}

/** One lease policy; each public claim constructor supplies its separate, locked authority proof. */
async function acquireFlowDriverLease(
  tx: Db,
  runId: string,
): Promise<string | null> {
  const token = randomUUID();
  const [claimed] = await tx
    .update(runs)
    .set({
      flowDriverToken: token,
      flowDriverLeaseExpiresAt: sql`clock_timestamp() + interval '30 seconds'`,
    })
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.runKind, "flow"),
        isNull(runs.companyCancellationIntent),
        or(eq(runs.status, "Running"), eq(runs.status, "NeedsInput")),
        or(
          isNull(runs.flowDriverToken),
          lte(runs.flowDriverLeaseExpiresAt, sql`clock_timestamp()`),
        ),
      ),
    )
    .returning({ id: runs.id });

  return claimed ? token : null;
}

export async function claimFlowDriver(
  db: Db,
  input: { runId: string; assignmentId: string; interruptedEntryToken?: string },
): Promise<FlowDriverClaim | null> {
  return projectionTransaction(db, async (tx) => {
    const run = await lockFlowDriverRun(tx, input.runId);

    if (!run || run.executionAssignmentId !== input.assignmentId) return null;
    // Another slot can finish entry and release its lease between scan and lock.
    if (
      input.interruptedEntryToken !== undefined &&
      (run.status !== "Running" ||
        run.flowDriverToken !== input.interruptedEntryToken)
    )
      return null;
    const assignment = await currentPlacedAssignment(
      tx,
      input.runId,
      input.assignmentId,
    );

    if (!assignment) return null;
    const token = await acquireFlowDriverLease(tx, input.runId);

    if (!token) return null;
    const specialistOwnerEpoch = await beginSpecialistExecutor(
      tx,
      input.runId,
      input.assignmentId,
    );

    return {
      runId: input.runId,
      assignmentId: input.assignmentId,
      scope: "assignment",
      assignmentEpoch: assignment.epoch,
      ...(specialistOwnerEpoch === null ? {} : { specialistOwnerEpoch }),
      token,
    };
  });
}

/** Compatibility only for stored no-host graphs that have never had a placement. */
export async function claimUnplacedSessionlessFlowDriver(
  db: Db,
  runId: string,
): Promise<FlowDriverClaim | null> {
  return projectionTransaction(db, async (tx) => {
    const run = await lockFlowDriverRun(tx, runId);

    if (!run || run.executionAssignmentId !== null) return null;
    if (await hasAssignmentHistory(tx, runId))
      throw new MaisterError(
        "PRECONDITION",
        "The Flow has placement history; recover its assignment before continuing",
        { details: { reason: "assignment_missing", runId } },
      );
    const digest = await storedSessionlessManifestDigest(tx, run);

    if (digest === null)
      throw new MaisterError(
        "PRECONDITION",
        "An unplaced Flow with host or CLI work requires its normal placement",
        { details: { reason: "assignment_missing", runId } },
      );
    const token = await acquireFlowDriverLease(tx, runId);

    return token
      ? {
          scope: "unplaced_sessionless",
          runId,
          assignmentId: null,
          manifestDigest: digest,
          token,
        }
      : null;
  });
}

export async function renewFlowDriverClaim(
  db: Db,
  claim: FlowDriverClaim,
): Promise<void> {
  await projectionTransaction(db, async (tx) => {
    await assertFlowDriverClaim(tx, claim);
    if (
      claim.scope === "assignment" &&
      claim.specialistOwnerEpoch !== undefined
    )
      await renewSpecialistExecutor(
        tx,
        claim.runId,
        claim.assignmentId,
        claim.specialistOwnerEpoch,
      );
    await tx
      .update(runs)
      .set({
        flowDriverLeaseExpiresAt: sql`clock_timestamp() + interval '30 seconds'`,
      })
      .where(
        and(eq(runs.id, claim.runId), eq(runs.flowDriverToken, claim.token)),
      );
  });
}

/** A previous driver's token distinguishes interrupted entry from a committed
 * launch whose original caller has yet to start traversal. */
export function interruptedFlowEntry(tx: Db): SQL {
  return and(
    eq(executionAssignments.id, runs.executionAssignmentId),
    eq(executionAssignments.runId, runs.id),
    eq(executionAssignments.state, "active"),
    eq(executionAssignments.placementReason, "launch"),
    isNull(executionAssignments.addressedStopRequestedAt),
    eq(runs.status, "Running"),
    isNotNull(runs.projectId),
    isNotNull(runs.flowDriverToken),
    isNull(runs.currentStepId),
    isNull(runs.resumeStartedAt),
    notExists(
      tx.select({ id: nodeAttempts.id })
        .from(nodeAttempts)
        .where(eq(nodeAttempts.runId, runs.id)),
    ),
  )!;
}

async function clearDriverToken(tx: Db, claim: FlowDriverClaim): Promise<void> {
  // Cleanup also runs after a terminal transition or assignment release.
  await tx
    .update(runs)
    .set({ flowDriverToken: null, flowDriverLeaseExpiresAt: null })
    .where(and(eq(runs.id, claim.runId), eq(runs.flowDriverToken, claim.token)));
}

export async function releaseFlowDriverClaim(
  db: Db,
  claim: FlowDriverClaim,
): Promise<void> {
  await projectionTransaction(db, (tx) => clearDriverToken(tx, claim));
}

/** Before the first attempt there is no cursor to wake the continuation worker.
 * Expire this lease immediately, retaining proof that traversal already began. */
export async function yieldInterruptedFlowDriver(
  db: Db,
  claim: FlowDriverClaim,
): Promise<void> {
  await projectionTransaction(db, async (tx) => {
    if (claim.scope === "assignment") {
      const [expired] = await tx
        .update(runs)
        .set({ flowDriverLeaseExpiresAt: sql`clock_timestamp()` })
        .from(executionAssignments)
        .where(
          and(
            eq(runs.id, claim.runId),
            eq(runs.flowDriverToken, claim.token),
            eq(executionAssignments.id, claim.assignmentId),
            eq(executionAssignments.epoch, claim.assignmentEpoch),
            interruptedFlowEntry(tx),
          ),
        )
        .returning({ id: runs.id });

      if (expired) return;
    }
    await clearDriverToken(tx, claim);
  });
}
