import "server-only";

import type { MaisterErrorCode } from "@/lib/errors";
import type {
  EnforcementSnapshotEntry,
  MaterializationPlan,
  NodeAttempt,
  NodeAttemptOutputContract,
  NodeAttemptStatus,
  NodeAttemptType,
} from "@/lib/db/schema";
import type { WorkspacePolicy } from "@/lib/config.schema";

import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import pino from "pino";

import { buildHumanReworkActionCompletion } from "./action-completion";
import { markArtifactsStale } from "./artifact-store";

import { markRunResultStale } from "@/lib/run-results/ledger";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import * as schemaModule from "@/lib/db/schema";

// FIXME(any): dual drizzle-orm peer-dep variants in the schema integration
// seam. Matches the existing store idiom.
const { nodeAttempts, gateResults } = schemaModule as unknown as Record<
  string,
  any
>;

const log = pino({
  name: "flow-node-attempts",
  level: process.env.LOG_LEVEL ?? "info",
});

const STDOUT_HARD_CAP_BYTES = 1024 * 1024;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

function truncate(s: string | undefined | null): string | null {
  if (s === undefined || s === null) return null;
  if (s.length <= STDOUT_HARD_CAP_BYTES) return s;

  return s.slice(0, STDOUT_HARD_CAP_BYTES);
}

// Next append-only attempt number for a (run, node): max(attempt) + 1, or 1.
// Computed in app code: M11a runs are single-writer (one runGraph invocation per
// run at a time — the resume CAS guarantees it), so there is no concurrent
// append for the same (run, node). The UNIQUE (run_id, node_id, attempt)
// constraint is the backstop if that assumption is ever broken.
export async function nextAttemptFor(
  runId: string,
  nodeId: string,
  db?: Db,
): Promise<number> {
  const d = db ?? getDb();

  const rows: Array<{ attempt: number }> = await d
    .select({ attempt: nodeAttempts.attempt })
    .from(nodeAttempts)
    .where(and(eq(nodeAttempts.runId, runId), eq(nodeAttempts.nodeId, nodeId)));

  const max = rows.reduce((m: number, r) => (r.attempt > m ? r.attempt : m), 0);

  return max + 1;
}

// Append a fresh, immutable node attempt. `attempt` defaults to nextAttemptFor.
export async function appendNodeAttempt(args: {
  runId: string;
  nodeId: string;
  nodeType: NodeAttemptType;
  attempt?: number;
  reworkFromNode?: string;
  // M30 (ADR-080): true when this attempt was auto-scheduled by retry_policy.
  autoRetry?: boolean;
  // M30 (ADR-081): the effective rework session policy snapshot.
  sessionPolicy?: "resume" | "new_session";
  // ADR-166: the driver generation (execution assignment) that dispatches
  // this attempt — attribution for "which epoch produced it".
  executionAssignmentId?: string | null;
  db?: Db;
}): Promise<{ id: string; attempt: number }> {
  const db = args.db ?? getDb();
  const id = randomUUID();
  const attempt =
    args.attempt ?? (await nextAttemptFor(args.runId, args.nodeId, db));

  // ADR-118: carry the rework epoch baseline forward from the node's prior
  // attempt (NULL when this is the node's first attempt ⇒ effective baseline 0).
  // A human-node rework with `resetTargets` re-stamps a target's latest attempt
  // baseline to its current count; the next append carries that fresh budget on.
  const priorBaselineRows: Array<{ reworkBaseline: number | null }> = await db
    .select({ reworkBaseline: nodeAttempts.reworkBaseline })
    .from(nodeAttempts)
    .where(
      and(
        eq(nodeAttempts.runId, args.runId),
        eq(nodeAttempts.nodeId, args.nodeId),
      ),
    )
    .orderBy(sql`${nodeAttempts.attempt} desc`)
    .limit(1);
  const reworkBaseline = priorBaselineRows[0]?.reworkBaseline ?? null;

  await db.insert(nodeAttempts).values({
    id,
    runId: args.runId,
    nodeId: args.nodeId,
    nodeType: args.nodeType,
    attempt,
    status: "Pending" as NodeAttemptStatus,
    reworkFromNode: args.reworkFromNode ?? null,
    autoRetry: args.autoRetry ?? false,
    sessionPolicy: args.sessionPolicy ?? null,
    reworkBaseline,
    executionAssignmentId: args.executionAssignmentId ?? null,
  });

  log.info(
    {
      nodeAttemptId: id,
      runId: args.runId,
      nodeId: args.nodeId,
      nodeType: args.nodeType,
      attempt,
      reworkFromNode: args.reworkFromNode ?? null,
      status: "Pending",
    },
    "node-attempt appended",
  );

  return { id, attempt };
}

// Status-only transition. The per-attempt
// acpSessionId is recorded by markNodeSucceeded when the action returns one, so
// re-entering/resuming an attempt never clobbers a previously recorded id.
export async function markNodeRunning(
  nodeAttemptId: string,
  db?: Db,
): Promise<void> {
  const d = db ?? getDb();

  await d
    .update(nodeAttempts)
    .set({ status: "Running" as NodeAttemptStatus })
    .where(eq(nodeAttempts.id, nodeAttemptId));

  log.debug({ nodeAttemptId, status: "Running" }, "node-attempt transition");
}

/** A parked coordinator reuses its visit under the newly minted wait epoch. */
export async function markCoordinatorResumedRunning(
  nodeAttemptId: string,
  assignmentId: string,
  db?: Db,
): Promise<void> {
  const d = db ?? getDb();
  const [updated] = await d
    .update(nodeAttempts)
    .set({ status: "Running", executionAssignmentId: assignmentId })
    .where(
      and(
        eq(nodeAttempts.id, nodeAttemptId),
        eq(nodeAttempts.status, "NeedsInput"),
      ),
    )
    .returning({ id: nodeAttempts.id });

  if (!updated)
    throw new MaisterError(
      "CONFLICT",
      `coordinator attempt ${nodeAttemptId} is no longer parked for assignment ${assignmentId}`,
      {
        details: {
          reason: "coordinator_resume_attempt_changed",
          nodeAttemptId,
          assignmentId,
        },
      },
    );
}

export async function markNodeSucceeded(
  nodeAttemptId: string,
  args: {
    stdout?: string | null;
    vars?: Record<string, unknown>;
    exitCode?: number;
    decision?: string;
    workspacePolicy?: WorkspacePolicy;
    acpSessionId?: string;
    // ADR-162: the structured-output contract that judged this attempt, on the
    // SAME closing UPDATE as the vars it validated. Undefined leaves the column
    // untouched (NULL for a node that declared no `output.result`).
    outputContract?: NodeAttemptOutputContract;
  } = {},
  db?: Db,
): Promise<void> {
  const d = db ?? getDb();

  await d
    .update(nodeAttempts)
    .set({
      status: "Succeeded" as NodeAttemptStatus,
      stdout: truncate(args.stdout),
      vars: args.vars ?? {},
      exitCode: args.exitCode ?? null,
      decision: args.decision ?? null,
      workspacePolicy: args.workspacePolicy ?? null,
      acpSessionId: args.acpSessionId ?? null,
      ...(args.outputContract ? { outputContract: args.outputContract } : {}),
      endedAt: new Date(),
    })
    .where(eq(nodeAttempts.id, nodeAttemptId));

  log.debug(
    { nodeAttemptId, status: "Succeeded", decision: args.decision ?? null },
    "node-attempt transition",
  );
}

export async function markNodeFailed(
  nodeAttemptId: string,
  args: {
    errorCode: MaisterErrorCode;
    errorReason?: import("../../../../runtime/acp-context-failure").AcpContextFailureReason;
    acpSessionId?: string;
    stdout?: string | null;
    exitCode?: number;
    // ADR-162: set by the structured-output seam when the contract had already
    // been resolved — a mismatch failure records WHICH schema rejected the
    // payload. Undefined leaves the column untouched.
    outputContract?: NodeAttemptOutputContract;
  },
  db?: Db,
): Promise<void> {
  const d = db ?? getDb();

  await d
    .update(nodeAttempts)
    .set({
      status: "Failed" as NodeAttemptStatus,
      stdout: truncate(args.stdout),
      exitCode: args.exitCode ?? null,
      errorCode: args.errorCode,
      errorReason:
        args.errorCode === "ACP_PROTOCOL" ? (args.errorReason ?? null) : null,
      ...(args.acpSessionId ? { acpSessionId: args.acpSessionId } : {}),
      ...(args.outputContract ? { outputContract: args.outputContract } : {}),
      endedAt: new Date(),
    })
    .where(eq(nodeAttempts.id, nodeAttemptId));

  log.info(
    { nodeAttemptId, status: "Failed", errorCode: args.errorCode },
    "node-attempt transition",
  );
}

// M30 (ADR-079): record the namespaced dangling checkpoint ref captured
// before this attempt started. Written right after the capture succeeds;
// stays NULL when capture was skipped/degraded (policies degrade to keep).
export async function setCheckpointRef(
  nodeAttemptId: string,
  checkpointRef: string,
  db?: Db,
): Promise<void> {
  const d = db ?? getDb();

  const [recorded] = await d
    .update(nodeAttempts)
    .set({ checkpointRef })
    .where(and(
      eq(nodeAttempts.id, nodeAttemptId),
      isNull(nodeAttempts.endedAt),
      isNull(nodeAttempts.ownerUserId),
      isNull(nodeAttempts.checkpointRef),
      sql`(${nodeAttempts.status} = 'Pending' OR
        (${nodeAttempts.status} = 'Running' AND ${nodeAttempts.actionCompletion}->>'source' = 'human_rework'))`,
    ))
    .returning({ id: nodeAttempts.id });
  if (!recorded)
    throw new MaisterError("PRECONDITION", "The attempt no longer accepts a workspace checkpoint", {
      details: { reason: "workspace_checkpoint_unknown", nodeAttemptId },
    });

  log.debug(
    { nodeAttemptId, checkpointRef },
    "node-attempt checkpoint ref recorded",
  );
}

// M30 (ADR-079): latest attempt row for a (run, node) — the rework path reads
// its checkpoint_ref to apply the chosen workspacePolicy against the rework
// target's pre-attempt state.
export async function latestAttemptForNode(
  runId: string,
  nodeId: string,
  db?: Db,
): Promise<{
  id: string;
  attempt: number;
  checkpointRef: string | null;
  acpSessionId: string | null;
  errorReason: NodeAttempt["errorReason"];
  // ADR-118: the current rework epoch baseline (NULL ⇒ 0).
  reworkBaseline: number | null;
} | null> {
  const d = db ?? getDb();

  const rows: Array<{
    id: string;
    attempt: number;
    checkpointRef: string | null;
    acpSessionId: string | null;
    errorReason: NodeAttempt["errorReason"];
    reworkBaseline: number | null;
  }> = await d
    .select({
      id: nodeAttempts.id,
      attempt: nodeAttempts.attempt,
      checkpointRef: nodeAttempts.checkpointRef,
      acpSessionId: nodeAttempts.acpSessionId,
      errorReason: nodeAttempts.errorReason,
      reworkBaseline: nodeAttempts.reworkBaseline,
    })
    .from(nodeAttempts)
    .where(and(eq(nodeAttempts.runId, runId), eq(nodeAttempts.nodeId, nodeId)))
    .orderBy(sql`${nodeAttempts.attempt} desc`)
    .limit(1);

  return rows[0] ?? null;
}

// ADR-118: re-baseline a rework-loop node's attempt counter to its current
// persisted attempt count, granting a fresh `maxLoops` budget on re-entry
// (effective = attempt - baseline). No-op when the node has no attempts yet (its
// epoch already starts at 0). The next appendNodeAttempt carries the new baseline
// forward, so a crash after commit is recovered. Returns the baseline written
// (or null on no-op) for observability. Caller passes the rework transaction.
export async function resetReworkBaseline(
  runId: string,
  nodeId: string,
  db?: Db,
): Promise<number | null> {
  const d = db ?? getDb();
  const latest = await latestAttemptForNode(runId, nodeId, d);

  if (!latest) return null;

  await d
    .update(nodeAttempts)
    .set({ reworkBaseline: latest.attempt })
    .where(eq(nodeAttempts.id, latest.id));

  log.info(
    {
      runId,
      nodeId,
      reworkBaseline: latest.attempt,
      attemptId: latest.id,
    },
    "[rework.resetTargets] counter re-baselined",
  );

  return latest.attempt;
}

// M30 (ADR-081): record that `resume` was requested but the prior session was
// gone/unresumable and the engine fell back to a fresh session. Observable —
// never silent.
export async function setSessionFallback(
  nodeAttemptId: string,
  db?: Db,
): Promise<void> {
  const d = db ?? getDb();

  await d
    .update(nodeAttempts)
    .set({ sessionFallback: true })
    .where(eq(nodeAttempts.id, nodeAttemptId));

  log.warn({ nodeAttemptId }, "[session-policy] unresumable → new_session");
}

// M11c (ADR-032): persist the resolved per-capability-class enforcement
// verdicts on the attempt. Written on BOTH the pass and refusal paths for
// capability-bearing (ai_coding/judge) nodes; never a mutable YAML mirror.
export async function setEnforcementSnapshot(
  nodeAttemptId: string,
  entries: EnforcementSnapshotEntry[],
  db?: Db,
): Promise<void> {
  const d = db ?? getDb();

  // Write-once: the snapshot records what was evaluated at the FIRST attempt
  // (launch/refusal). A NeedsInput resume reuses the same attempt row and
  // re-runs the gate, so the `IS NULL` guard preserves the original verdicts —
  // a later re-evaluation (e.g. across a deploy that flips the static
  // ENFORCEABILITY_BY_AGENT table) can never rewrite the audit. Append-only,
  // never a mutable mirror.
  const updated = await d
    .update(nodeAttempts)
    .set({ enforcementSnapshot: entries })
    .where(
      and(
        eq(nodeAttempts.id, nodeAttemptId),
        isNull(nodeAttempts.enforcementSnapshot),
      ),
    )
    .returning({ id: nodeAttempts.id });

  log.debug(
    { nodeAttemptId, classes: entries.length, written: updated.length > 0 },
    "node-attempt enforcement snapshot (write-once)",
  );
}

// M14 T4.2 (ADR-040): persist the resolved per-node capability materialization
// plan on the attempt. Write-once on the column-IS-NULL guard, mirroring
// setEnforcementSnapshot: a NeedsInput resume reuses the same attempt row, so
// the original run-start snapshot (resolvedRevisions / dispositions) is
// preserved (T4.4). The `cleanup` sub-object is seeded `pending` here; T4.3
// mutates it later via a separate path — the column IS NULL guard only blocks
// re-writing the plan BODY, never the post-run cleanup transition.
export async function setMaterializationPlan(
  nodeAttemptId: string,
  plan: MaterializationPlan,
  db?: Db,
): Promise<void> {
  const d = db ?? getDb();

  const updated = await d
    .update(nodeAttempts)
    .set({ materializationPlan: plan })
    .where(
      and(
        eq(nodeAttempts.id, nodeAttemptId),
        isNull(nodeAttempts.materializationPlan),
      ),
    )
    .returning({ id: nodeAttempts.id });

  log.debug(
    { nodeAttemptId, digest: plan.profileDigest, written: updated.length > 0 },
    "node-attempt materialization plan (write-once)",
  );
}

// M14 T4.3 (R-DEFER): mutate ONLY the .cleanup sub-object of an attempt's
// materialization plan. MUTABLE by design (no IS NULL guard) — the post-run
// cleanup transition fires after the write-once plan body is set, and only ever
// touches `.cleanup`. Uses an in-place `jsonb_set` on the `{cleanup}` path rather
// than a read-modify-write spread of the whole plan: concurrent cleanup writers
// (per-node success vs cron-sweep / reconcile reclaim) then each set ONLY their
// `.cleanup`, and neither can resurrect a stale immutable body (#atomicity). The
// `materialization_plan IS NOT NULL` guard makes it a no-op (0 rows) when no plan
// was written, matching the prior "no plan → skip" behavior.
export async function updateMaterializationCleanup(
  nodeAttemptId: string,
  cleanup: MaterializationPlan["cleanup"],
  db?: Db,
): Promise<void> {
  const d = db ?? getDb();

  const updated = await d
    .update(nodeAttempts)
    .set({
      materializationPlan: sql`jsonb_set(${nodeAttempts.materializationPlan}, '{cleanup}', ${JSON.stringify(
        cleanup,
      )}::jsonb)`,
    })
    .where(
      and(
        eq(nodeAttempts.id, nodeAttemptId),
        isNotNull(nodeAttempts.materializationPlan),
      ),
    )
    .returning({ id: nodeAttempts.id });

  if (updated.length === 0) {
    log.warn({ nodeAttemptId }, "updateMaterializationCleanup: no plan");

    return;
  }

  log.debug(
    { nodeAttemptId, cleanupStatus: cleanup.status },
    "materialization plan cleanup updated",
  );
}

// `requireRunning` makes the write a CAS and reports whether it applied. The
// in-runner callers observe and mutate the attempt in the same tick, so they
// need no guard; the ADR-161 operator interrupt awaits a cross-process
// supervisor checkpoint between observing the attempt and writing it, during
// which that attempt can reach `Succeeded` — overwriting it would falsify a
// completed node's ledger row.
export async function markNodeNeedsInput(
  nodeAttemptId: string,
  db?: Db,
  opts: { requireRunning?: boolean } = {},
): Promise<boolean> {
  const d = db ?? getDb();
  const rows = await d
    .update(nodeAttempts)
    .set({ status: "NeedsInput" as NodeAttemptStatus })
    .where(
      opts.requireRunning
        ? and(
            eq(nodeAttempts.id, nodeAttemptId),
            eq(nodeAttempts.status, "Running" as NodeAttemptStatus),
          )
        : eq(nodeAttempts.id, nodeAttemptId),
    )
    .returning({ id: nodeAttempts.id });
  const applied = !opts.requireRunning || rows.length > 0;

  log.debug(
    { nodeAttemptId, status: "NeedsInput", applied },
    "node-attempt transition",
  );

  return applied;
}

// A review node's current attempt is marked Reworked when its reviewer chooses
// a rework decision; the decision/workspacePolicy are recorded on the row.
export async function markNodeReworked(
  nodeAttemptId: string,
  args: { decision: string; workspacePolicy?: WorkspacePolicy } = {
    decision: "rework",
  },
  db?: Db,
): Promise<void> {
  const d = db ?? getDb();

  await d
    .update(nodeAttempts)
    .set({
      status: "Reworked" as NodeAttemptStatus,
      decision: args.decision,
      workspacePolicy: args.workspacePolicy ?? null,
      endedAt: new Date(),
    })
    .where(eq(nodeAttempts.id, nodeAttemptId));

  log.info(
    { nodeAttemptId, status: "Reworked", decision: args.decision },
    "node-attempt transition",
  );
}

// --- M11b: manual-takeover ledger helpers (ADR-030) -----------------------

// Claim a takeover for a human_review node: append a fresh node_attempts row
// of that node carrying `owner_user_id`. Reuses nextAttemptFor (append-only,
// single-writer per (run, node)). The takeover columns base_ref/
// returned_commits/returned_diff stay null until the return is recorded.
export async function claimTakeover(args: {
  runId: string;
  nodeId: string;
  userId: string;
  // ADR-160: a Review rework claim anchors on the LAST EXECUTED node, which is
  // rarely a `human` node — so the type is explicit rather than assumed.
  // Defaults preserve the ADR-030 takeover shape byte-for-byte.
  nodeType?: NodeAttemptType;
  // ADR-160 / ADR-228: `review_rework_claim`, `failed_rework_claim`, or
  // `crashed_rework_claim` marks rework-claim provenance. An ADR-030 takeover
  // leaves this unset, which is what every consumer branches on.
  decision?: string;
  // The branch HEAD at the instant of the claim. The return compares it against
  // the live tip to tell whether the operator committed anything; the
  // merge-base range cannot, because a run's branch already carries every
  // commit the flow made. Null when git could not resolve it — the return then
  // degrades to the historical merge-base count.
  claimHeadSha?: string | null;
  executionAssignmentId?: string | null;
  db?: Db;
}): Promise<{ id: string; attempt: number }> {
  const db = args.db ?? getDb();
  const id = randomUUID();
  const latest = await latestAttemptForNode(args.runId, args.nodeId, db);
  const attempt = (latest?.attempt ?? 0) + 1;
  const reworkBaseline = latest?.reworkBaseline ?? null;

  await db.insert(nodeAttempts).values({
    id,
    runId: args.runId,
    nodeId: args.nodeId,
    nodeType: (args.nodeType ?? "human") as NodeAttemptType,
    attempt,
    status: "NeedsInput" as NodeAttemptStatus,
    ownerUserId: args.userId,
    claimHeadSha: args.claimHeadSha ?? null,
    executionAssignmentId: args.executionAssignmentId ?? null,
    reworkBaseline,
    ...(args.decision !== undefined ? { decision: args.decision } : {}),
  });

  log.debug(
    {
      nodeAttemptId: id,
      runId: args.runId,
      nodeId: args.nodeId,
      attempt,
      ownerUserId: args.userId,
      decision: args.decision ?? null,
      claimHeadSha: args.claimHeadSha ?? null,
      inheritedReworkBaseline: reworkBaseline,
    },
    "[ledger.claimTakeover] takeover claimed — node-attempt appended",
  );

  return { id, attempt };
}

// Record the return of a takeover: write the raw git log/diff + base ref on
// the active takeover row and end it (ended_at). Targets the latest takeover
// attempt for (run, node) — the row claimTakeover appended.
export async function recordTakeoverReturn(args: {
  runId: string;
  nodeId: string;
  baseRef: string;
  returnedCommits: string;
  returnedDiff: string;
  stdout?: string | null;
  status?: NodeAttemptStatus;
  db?: Db;
}): Promise<void> {
  const db = args.db ?? getDb();
  const active = await getActiveTakeover(args.runId, db);

  if (!active || active.nodeId !== args.nodeId) {
    throw new MaisterError(
      "PRECONDITION",
      `no active takeover to return for run ${args.runId} node ${args.nodeId}`,
    );
  }

  await db
    .update(nodeAttempts)
    .set({
      baseRef: args.baseRef,
      returnedCommits: truncate(args.returnedCommits),
      returnedDiff: truncate(args.returnedDiff),
      endedAt: new Date(),
      ...(args.stdout !== undefined ? { stdout: truncate(args.stdout) } : {}),
      ...(args.status !== undefined ? { status: args.status } : {}),
    })
    .where(eq(nodeAttempts.id, active.id));

  log.debug(
    {
      nodeAttemptId: active.id,
      runId: args.runId,
      nodeId: args.nodeId,
      attempt: active.attempt,
      ownerUserId: active.ownerUserId,
      baseRef: args.baseRef,
      hasStdout:
        args.stdout !== undefined &&
        args.stdout !== null &&
        args.stdout.length > 0,
      status: args.status ?? active.status,
    },
    "[ledger.recordTakeoverReturn] takeover returned — git log/diff recorded on node-attempt",
  );
}

export async function appendHumanReworkGatesAttempt(args: {
  runId: string;
  nodeId: string;
  nodeType?: NodeAttemptType;
  executionAssignmentId: string;
  summary?: string | null;
  sealedArtifacts?: Parameters<typeof buildHumanReworkActionCompletion>[1];
  db?: Db;
}): Promise<{ id: string; attempt: number }> {
  const db = args.db ?? getDb();
  const id = randomUUID();
  const latest = await latestAttemptForNode(args.runId, args.nodeId, db);
  const attempt = (latest?.attempt ?? 0) + 1;
  const reworkBaseline = latest?.reworkBaseline ?? null;

  await db.insert(nodeAttempts).values({
    id,
    runId: args.runId,
    nodeId: args.nodeId,
    nodeType: (args.nodeType ?? "ai_coding") as NodeAttemptType,
    attempt,
    status: "Running" as NodeAttemptStatus,
    ownerUserId: null,
    reworkBaseline,
    executionAssignmentId: args.executionAssignmentId,
    actionPromptOrdinal: 0,
    actionCompletion: buildHumanReworkActionCompletion(
      args.summary ?? null,
      args.sealedArtifacts,
    ),
    ...(args.summary !== undefined ? { stdout: truncate(args.summary) } : {}),
  });

  log.debug(
    {
      nodeAttemptId: id,
      runId: args.runId,
      nodeId: args.nodeId,
      attempt,
      assignmentId: args.executionAssignmentId,
      inheritedReworkBaseline: reworkBaseline,
    },
    "[ledger.appendHumanReworkGatesAttempt] human-rework gates attempt appended",
  );

  return { id, attempt };
}

// Close the active (un-returned) takeover row for a run WITHOUT recording a
// return: set ended_at so getActiveTakeover (owner_user_id IS NOT NULL AND
// ended_at IS NULL) no longer reports an open handoff. Used by the
// release/abandon path (a HumanWorking run released without changes), where no
// git log/diff is recorded — distinct from recordTakeoverReturn, which also
// writes base_ref/returned_commits/returned_diff. No-op when none is active.
export async function endActiveTakeover(runId: string, db?: Db): Promise<void> {
  const d = db ?? getDb();
  const active = await getActiveTakeover(runId, d);

  if (!active) return;

  await d
    .update(nodeAttempts)
    .set({ endedAt: new Date() })
    .where(eq(nodeAttempts.id, active.id));

  log.debug(
    {
      nodeAttemptId: active.id,
      runId,
      nodeId: active.nodeId,
      attempt: active.attempt,
      ownerUserId: active.ownerUserId,
    },
    "takeover ended without return — node-attempt closed",
  );
}

// The active (un-returned) takeover for a run: the latest node_attempts row
// with owner_user_id set and ended_at still null. Returns null when none.
// ADR-160 / ADR-228 (`review_rework_claim` | `failed_rework_claim` |
// `crashed_rework_claim`): distinguishes rework claims from an ADR-030 manual
// takeover on the ledger — an M11b claim row writes no `decision`.
// ADR-161 (`operator_interrupt`): marks an attempt closed by an OPERATOR node
// interrupt rather than a flow-declared rework. Excluded from `rework.maxLoops`
// accounting and from both Observatory correction counters.
// Defined in the pure `attempt-decisions` module and re-exported here so the
// existing server-side import sites keep working.
// ADR-175 (`crash_recover`): marks an attempt closed by an operator Recover of a
// crashed agent node, so the graph re-dispatches it as a fresh attempt under the
// newly minted assignment epoch.
// ADR-177 (`turn_lost`): marks an attempt closed by the shared crash boundary
// because the HOST reported the turn lost — written at crash time by whichever
// writer got there first, not by an operator.
export {
  CRASHED_REWORK_CLAIM_DECISION,
  CRASH_RECOVER_DECISION,
  FAILED_REWORK_CLAIM_DECISION,
  HUMAN_REWORK_ACTION_SOURCE,
  NON_CORRECTION_DECISIONS,
  OPERATOR_INTERRUPT_DECISION,
  REVIEW_REWORK_CLAIM_DECISION,
  REWORK_CLAIM_DECISIONS,
  TURN_LOST_DECISION,
  isNonCorrectionAttempt,
  isReworkClaimDecision,
  reworkClaimDecisionForStatus,
  reworkClaimOriginStatus,
  type ReworkClaimDecision,
  type ReworkClaimOriginStatus,
} from "@/lib/flows/graph/attempt-decisions";

export async function getActiveTakeover(
  runId: string,
  db?: Db,
): Promise<NodeAttempt | null> {
  const d = db ?? getDb();

  const rows: NodeAttempt[] = await d
    .select()
    .from(nodeAttempts)
    .where(
      and(eq(nodeAttempts.runId, runId), isNotNull(nodeAttempts.ownerUserId)),
    )
    .orderBy(asc(nodeAttempts.attempt));

  const active = rows.filter((r) => r.endedAt === null);

  return active.length > 0 ? active[active.length - 1] : null;
}

// M11b (ADR-030, F3): true when a `Running` run carries a RECORDED takeover
// return whose re-entry resume has not yet progressed — i.e. the latest
// takeover node_attempts row has `returned_diff` + `ended_at` set AND there is
// no NON-takeover attempt for `reentryNodeId` started AFTER that takeover row.
// This is the signal the graph runner's resume gate uses to resume a returned
// `Running` run at `runs.current_step_id` (the transitions.takeover re-entry)
// instead of from `graph.entry`. Mirrors the F3 startup sweep's predicate so
// the live return-route resume and the recovery re-dispatch agree.
export async function hasPendingTakeoverResume(
  runId: string,
  _reentryNodeId: string,
  db?: Db,
): Promise<boolean> {
  const d = db ?? getDb();

  // ADR-228 (REQ-FC16): pick the latest returned takeover row across all nodes
  // by (started_at DESC, attempt DESC, id DESC) and verify NO non-takeover
  // attempt on the run has started after it (multi-hop safe).
  const [takeover]: NodeAttempt[] = await d
    .select()
    .from(nodeAttempts)
    .where(
      and(
        eq(nodeAttempts.runId, runId),
        isNotNull(nodeAttempts.ownerUserId),
        isNotNull(nodeAttempts.returnedDiff),
        isNotNull(nodeAttempts.endedAt),
      ),
    )
    .orderBy(
      desc(nodeAttempts.startedAt),
      desc(nodeAttempts.attempt),
      desc(nodeAttempts.id),
    )
    .limit(1);

  if (!takeover || !takeover.startedAt) return false;

  // Compare started_at column-to-column in SQL so the takeover boundary keeps
  // its full Postgres microsecond precision.
  const takeoverRow = alias(nodeAttempts, "takeover_row");
  const freshReentry: Array<{ id: string }> = await d
    .select({ id: nodeAttempts.id })
    .from(nodeAttempts)
    .innerJoin(takeoverRow, eq(takeoverRow.id, takeover.id))
    .where(
      and(
        eq(nodeAttempts.runId, runId),
        isNull(nodeAttempts.ownerUserId),
        gt(nodeAttempts.startedAt, takeoverRow.startedAt),
      ),
    )
    .limit(1);

  return freshReentry.length === 0;
}

export async function getNodeAttemptsForRun(
  runId: string,
  db?: Db,
): Promise<NodeAttempt[]> {
  const d = db ?? getDb();

  const rows: NodeAttempt[] = await d
    .select()
    .from(nodeAttempts)
    .where(eq(nodeAttempts.runId, runId))
    .orderBy(asc(nodeAttempts.startedAt), asc(nodeAttempts.attempt));

  return rows;
}

// Map of nodeId -> its highest-attempt row (templating highest-attempt-wins).
export function latestAttemptByNode(
  rows: NodeAttempt[],
): Map<string, NodeAttempt> {
  const latest = new Map<string, NodeAttempt>();

  for (const r of rows) {
    const cur = latest.get(r.nodeId);

    if (!cur || r.attempt > cur.attempt) latest.set(r.nodeId, r);
  }

  return latest;
}

// ADR-160 D10: the per-node latest attempt for STALING purposes, skipping
// human-handoff claim rows (`owner_user_id` set).
//
// A takeover/rework claim row is a marker, not a node execution, yet it carries
// the highest attempt number at its node. Left in, it becomes "the latest
// attempt" and SHIELDS that node's real last execution — and its `passed`
// gate_results — from being staled, so invalidated evidence survives a
// re-review. For the ADR-160 rework claim this is the general case: the claim
// anchors on the last executed node, which is by construction downstream of any
// re-entry.
//
// Applied unconditionally for every caller rather than behind a flag: the change
// moves staling in the fail-closed direction (strictly more evidence re-run),
// which is the safe direction for a readiness gate, and two behaviours for one
// invariant is how the next reader gets it wrong. Deliberately NOT applied to
// `latestAttemptByNode`, whose other caller is templating (highest-attempt-wins)
// and has different semantics.
function latestExecutedAttemptByNode(
  rows: NodeAttempt[],
): Map<string, NodeAttempt> {
  return latestAttemptByNode(rows.filter((r) => r.ownerUserId === null));
}

// On a rework jump, flip the LATEST attempt of each downstream node
// `Succeeded -> Stale` and any `passed` gate_results attached to those attempts
// `-> stale`. Targets only the highest attempt per node so prior (historical)
// attempts stay immutable (append-only ledger, ADR-027).
export async function markDownstreamStale(
  runId: string,
  downstreamNodeIds: string[],
  db?: Db,
): Promise<{
  staledNodes: number;
  staledGates: number;
  staledResult: boolean;
}> {
  const d = db ?? getDb();
  const targets = new Set(downstreamNodeIds);
  const allRows = await getNodeAttemptsForRun(runId, d);
  const latest = latestExecutedAttemptByNode(allRows);
  const skippedClaimRows = allRows.filter(
    (r) => r.ownerUserId !== null && targets.has(r.nodeId),
  ).length;

  let staledNodes = 0;
  let staledGates = 0;

  for (const [nodeId, attempt] of latest) {
    if (!targets.has(nodeId)) continue;

    log.debug(
      { runId, nodeId, latestAttemptId: attempt.id, status: attempt.status },
      "markDownstreamStale — selected executed attempt (claim rows skipped)",
    );

    if (attempt.status === "Succeeded") {
      await d
        .update(nodeAttempts)
        .set({ status: "Stale" as NodeAttemptStatus })
        .where(eq(nodeAttempts.id, attempt.id));
      staledNodes += 1;
    }

    // Gate staling fires for the latest attempt regardless of that attempt's
    // own status (not only when it was Succeeded): a `passed` gate verdict on a
    // node whose upstream was reworked is invalidated evidence and MUST go
    // stale so it reruns, even if the node attempt itself is mid-flight.
    const res = await d
      .update(gateResults)
      .set({ status: "stale" })
      .where(
        and(
          eq(gateResults.nodeAttemptId, attempt.id),
          eq(gateResults.status, "passed"),
        ),
      )
      .returning({ id: gateResults.id });

    staledGates += Array.isArray(res) ? res.length : 0;
  }

  await markArtifactsStale(runId, downstreamNodeIds, d);
  // ADR-165 (D11/T4.3): the run's PUBLIC result goes stale by the same rule as
  // its evidence — if the node that produced it was reworked, the answer it
  // gave no longer describes the run. It rides this call rather than a separate
  // sweep so every rework path (graph rework, operator restart, HITL release)
  // gets it from the one site they all already go through. A no-op when the
  // current result came from a node outside `downstreamNodeIds`.
  const staledResult = await markRunResultStale(d, runId, downstreamNodeIds);

  log.info(
    {
      runId,
      downstream: downstreamNodeIds,
      staledNodes,
      staledGates,
      skippedClaimRows,
      staledResult,
    },
    "markDownstreamStale",
  );

  return { staledNodes, staledGates, staledResult };
}
