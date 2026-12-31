import "server-only";

import type { Provider } from "@/lib/repo-source";
import type { PrStateReadResult } from "@/lib/runs/pr-adapter";
import type { Db as PrStateScanDb } from "@/lib/execution-host/db";

import { sql, type SQL } from "drizzle-orm";
import pino from "pino";

import { matchesRecordedPullRequest } from "../../../../runtime/workspace-publication";

import { observeTrackedPr } from "@/lib/execution-host/project-checks";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { detectProvider, readRemoteOrigin } from "@/lib/repo-source";
import {
  getPrState as defaultGetPrState,
  EXEC_TIMEOUT_MS,
} from "@/lib/runs/pr-adapter";
import {
  prStateScanJobId,
  schedulerAttemptTimeoutSeconds,
} from "@/lib/scheduler/jobs";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { recordTaskActivity } from "@/lib/social/activity";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import {
  DEFAULT_WAIT_SCAN_CANDIDATES,
  scanWaitPublications,
} from "@/lib/waits/provider-scan";

// One bounded batch per tick; the durable keyset cursor (this job's
// `target->'cursor'`) paginates the rest through the partial candidate index.
export type PrScanBudget = {
  workspaceCandidates: number;
  waitCandidates: number;
};
export const DEFAULT_PR_SCAN_BUDGET = {
  workspaceCandidates: 50,
  waitCandidates: DEFAULT_WAIT_SCAN_CANDIDATES,
} as const satisfies PrScanBudget;

// The per-provider-call ceiling the adapters actually enforce. Imported, not
// mirrored: this reserves it as lease headroom, so a copy that drifts below the
// adapter's real timeout lets a candidate started just under the deadline outlive
// the lease and be reaped mid-call.
const PR_STATE_SCAN_CALL_BUDGET_MS = EXEC_TIMEOUT_MS;

// How long this handler may keep STARTING candidates before it must stop and let
// the cursor resume next tick. Derived from the ACTUAL scheduler lease (the same
// env-tunable value the reaper uses) so the two can never drift apart: reserve
// one worst-case provider call plus a margin for the cursor write, because a
// candidate started just under the deadline may still burn its full budget.
// Deliberately UNFLOORED, and may go non-positive: a lease too short to fit one
// worst-case provider call must start ZERO candidates (the loop's deadline guard
// then breaks on the first iteration and the cursor holds), never the one it
// cannot finish. A floor would license exactly that — the attempt gets reaped as
// LEASE_EXPIRED while the call is still writing, and the replacement scan runs
// unfenced against the same rows.
function scanBudgetMs(): number {
  const leaseMs = schedulerAttemptTimeoutSeconds() * 1_000;

  return leaseMs - PR_STATE_SCAN_CALL_BUDGET_MS - 10_000;
}

const log = pino({
  name: "pr-state-scan",
  level: process.env.LOG_LEVEL ?? "info",
});

type QueryResult = { rows?: unknown[] };

type GetPrStateFn = typeof defaultGetPrState;

type ProjectRow = {
  id: string;
  repo_url: string | null;
  repo_path: string | null;
  source_kind: string;
  bound: boolean;
};

type CandidateRow = {
  publication_id: string | null;
  host_kind: string | null;
  host_id: string | null;
  promotion_attempt_id: string | null;
  promotion_state: string;
  promoted_head_sha: string | null;
  target_branch: string | null;
  id: string;
  pr_number: number;
  pr_url: string | null;
  run_id: string;
  task_id: string | null;
  run_kind: string;
  parent_run_id: string | null;
};

type PrState = Extract<PrStateReadResult, { kind: "state" }>;

type CandidateOutcome = "updated" | "skipped" | "rate_limited" | "stamped";

export type PrStateScanSummary = {
  work: PrScanBudget & { rateLimited: boolean };
  scanned: number;
  updated: number;
  skipped: number;
  failed?: number;
  cursor: string | null;
  reason?: string;
};

// ADR-140: the per-project PR-state poll. A pure provider-read + DB job — it
// NEVER spawns a session, mutates git, or writes `runs.merge_commit_sha` (that
// column stays owned by repo_delivery_scan). It applies edge-guarded,
// exactly-once state transitions, and writes state ONLY from a successful read.
// The cursor advances past individual failures. A provider throttle leaves the
// refused PR eligible for the next scan.
export async function runPrStateScanJob(input: {
  projectId: string | null;
  budget?: PrScanBudget;
  now?: Date;
  db?: PrStateScanDb;
  getPrState?: GetPrStateFn;
  fetchPage?: typeof fetch;
}): Promise<PrStateScanSummary> {
  if (!input.projectId) {
    throw new MaisterError(
      "PRECONDITION",
      "pr_state_scan job requires a project_id",
    );
  }

  const projectId = input.projectId;
  const db = input.db ?? getDb();
  const getPrState = input.getPrState ?? defaultGetPrState;
  const project = await loadProject(db, projectId);

  const remoteUrl =
    project.repo_url ??
    (project.repo_path ? await readRemoteOrigin(project.repo_path) : null);

  // A missing remote is a project-scoped scanner failure (Failed → consumes the
  // bounded retry budget), NOT a harmless skip — the tick catch is wired to
  // treat pr_state_scan PRECONDITION as Failed.
  if (!remoteUrl) {
    throw new MaisterError(
      "PRECONDITION",
      `pr_state_scan origin remote is not configured: ${projectId}`,
    );
  }

  const provider = detectProvider(remoteUrl);
  const cursor = await readCursor(db, projectId);
  const budget = input.budget ?? DEFAULT_PR_SCAN_BUDGET;
  const workspaceLimit = budget.workspaceCandidates;

  if (
    !Number.isSafeInteger(workspaceLimit) ||
    workspaceLimit < 0 ||
    workspaceLimit > DEFAULT_PR_SCAN_BUDGET.workspaceCandidates
  )
    throw new MaisterError("CONFIG", "Invalid workspace PR scan budget");
  const candidates =
    workspaceLimit > 0
      ? await loadCandidates(db, projectId, cursor, workspaceLimit)
      : [];

  // A generic remote has no PR-state API (getPrState would only ever return
  // `unsupported`). Never loop or stamp — a generic project carries no PR
  // tracking, so its candidate rows must not be touched.
  if (provider === "generic") {
    log.info(
      { projectId, candidateCount: candidates.length },
      "pr state scan skipped — unsupported provider",
    );

    return {
      work: { workspaceCandidates: 0, waitCandidates: 0, rateLimited: false },
      scanned: 0,
      updated: 0,
      skipped: candidates.length,
      cursor,
      reason: "unsupported_provider",
    };
  }

  let updated = 0;
  let skipped = 0;
  let failed = 0;
  let lastProcessedId: string | null = null;
  let deadlineHit = false;
  const deadline = Date.now() + scanBudgetMs();

  const waitWork = await scanWaitPublications({
    db,
    projectId,
    provider,
    remoteUrl,
    readPr: getPrState,
    fetchPage: input.fetchPage,
    deadline,
    limit: budget.waitCandidates,
  });
  let rateLimited = waitWork.rateLimited;
  let workspaceCandidates = 0;

  // A deadline or quota leaves the cursor immediately before the unprocessed
  // work. Individual poison rows advance it. A fully consumed short page
  // wraps to the head, using the actual page limit for this invocation.
  const nextCursorNow = (): string | null => {
    if (rateLimited || deadlineHit || failed > 0 || workspaceLimit === 0)
      return lastProcessedId ?? cursor;

    return candidates.length === workspaceLimit ? lastProcessedId : null;
  };

  try {
    for (const candidate of candidates) {
      if (rateLimited) break;
      // Never START a candidate we cannot finish inside the lease. A full batch of
      // slow providers (50 × the adapter's 60s budget) would otherwise run ~10x
      // past the lease: the scheduler would reap this attempt as LEASE_EXPIRED and
      // start a REPLACEMENT scan while this one is still writing — two unfenced
      // scanners on the same rows, and enough repeated failures to disable the job.
      if (Date.now() >= deadline) {
        deadlineHit = true;
        break;
      }

      workspaceCandidates++;
      try {
        const outcome = await processCandidate({
          db,
          getPrState,
          provider,
          remoteUrl,
          projectId,
          isRemote: project.source_kind === "remote" || project.repo_path === null,
          candidate,
        });

        if (outcome === "updated") updated += 1;
        else if (outcome === "rate_limited") {
          skipped += 1;
          rateLimited = true;
          // A shared quota stops this scan before recording progress on the refused PR.
          break;
        } else if (outcome === "skipped") skipped += 1;
      } catch (err) {
        // One poison row may not take the scan down with it. Letting it throw
        // would abandon the cursor write, reload the identical window next tick,
        // throw again, and after max_failures DISABLE the job — which
        // `ensurePrStateScanJobs` only re-enables while
        // `consecutive_failures < max_failures`, i.e. never again.
        failed += 1;
        log.error(
          {
            projectId,
            prNumber: candidate.pr_number,
            err: err instanceof Error ? err.message : String(err),
          },
          "pr state candidate failed — advancing the cursor past it",
        );
      }

      lastProcessedId = candidate.id;
    }
  } finally {
    // Always durable, even on an unexpected throw: an abandoned cursor is what
    // turns a single bad row into permanently dead PR tracking.
    await writeCursor(db, projectId, nextCursorNow());
  }

  const nextCursor = nextCursorNow();

  if (deadlineHit) {
    log.warn(
      {
        projectId,
        scanned: candidates.length,
        processed: (updated + skipped) as number,
        cursor: nextCursor,
      },
      "[FIX:ADR-140] pr state scan stopped at its lease budget — resuming from the cursor next tick",
    );
  }

  const summary: PrStateScanSummary = {
    work: {
      workspaceCandidates,
      waitCandidates: waitWork.waitCandidates,
      rateLimited,
    },
    scanned: candidates.length,
    updated,
    skipped,
    failed,
    cursor: nextCursor,
  };

  log.info({ projectId, ...summary }, "pr state scan complete");

  return summary;
}

async function loadProject(
  db: PrStateScanDb,
  projectId: string,
): Promise<ProjectRow> {
  const project = rowsOf<ProjectRow>(
    await db.execute(sql`
      SELECT id, repo_url, repo_path, source_kind, EXISTS (
        SELECT 1 FROM execution_host_project_grants g
        WHERE g.project_id = projects.id AND g.revoked_at IS NULL
          AND g.binding_ack_action = 'install' AND g.source_revision = projects.execution_host_source_revision::text
      ) AS bound
      FROM projects
      WHERE id = ${projectId}
      LIMIT 1
    `),
  )[0];

  if (!project) {
    throw new MaisterError(
      "PRECONDITION",
      `pr_state_scan project does not exist: ${projectId}`,
    );
  }

  if (!project.repo_path && !project.bound)
    throw new MaisterError(
      "PRECONDITION",
      "PR scans require an approved project source",
      {
        details: { reason: "project_binding_required" },
      },
    );
  return project;
}

async function loadCandidates(
  db: PrStateScanDb,
  projectId: string,
  cursor: string | null,
  limit: number,
): Promise<CandidateRow[]> {
  return rowsOf<CandidateRow>(
    await db.execute(sql`
      SELECT
        w.id AS id,
        (SELECT p.id FROM run_publications p WHERE p.workspace_id=w.id AND p.phase='observed'
          ORDER BY p.generation DESC LIMIT 1) AS publication_id,
        w.target_branch AS target_branch,
        h.kind AS host_kind,
        w.execution_host_id AS host_id,
        w.promotion_attempt_id,
        w.promotion_state,
        r.promoted_head_sha,
        w.pr_number AS pr_number,
        w.pr_url AS pr_url,
        r.id AS run_id,
        r.task_id AS task_id,
        r.run_kind AS run_kind,
        r.parent_run_id AS parent_run_id
      FROM workspaces w
      INNER JOIN runs r ON r.id = w.run_id
      LEFT JOIN execution_hosts h ON h.id = w.execution_host_id
      WHERE w.project_id = ${projectId}
        AND w.pr_url IS NOT NULL
        AND (w.pr_state IS NULL OR w.pr_state = 'open')
        AND r.run_kind <> 'scratch'
        AND (${cursor}::text IS NULL OR w.id > ${cursor})
      ORDER BY w.id ASC
      LIMIT ${limit}
    `),
  );
}

async function processCandidate(args: {
  db: PrStateScanDb;
  getPrState: GetPrStateFn;
  provider: Provider;
  remoteUrl: string;
  projectId: string;
  isRemote: boolean;
  candidate: CandidateRow;
}): Promise<CandidateOutcome> {
  const { db, getPrState, provider, remoteUrl, projectId, isRemote, candidate } =
    args;
  const outboundHostId =
    candidate.host_kind === "outbound" ? candidate.host_id : null;
  // The row CAS below fences changes to the recorded URL while the provider
  // is answering. First bind this lookup to that URL, even for a mutable origin.
  if (!outboundHostId && !matchesRecordedPullRequest(remoteUrl, candidate.pr_url, candidate.pr_number)) {
    log.warn({ projectId, prNumber: candidate.pr_number }, "[FIX:AA01] skipped PR outside the recorded repository");
    return "skipped";
  }
  // Outbound workspaces and remote projects observe PRs through the bound host
  // so Web-global provider credentials are never sent to host-scoped origins.
  const result = outboundHostId
    ? await observeTrackedPr(db, outboundHostId, candidate.id)
    : isRemote
      ? ({
          kind: "skip",
          transient: false,
          rateLimited: false,
          reason: "project_binding_required",
        } as const)
      : await getPrState({
          provider,
          remoteUrl,
          prNumber: candidate.pr_number,
        });

  if (result.kind === "skip") {
    // A FAILED READ NEVER WRITES `pr_state`. Providers answer permission-denied
    // with the same 404/"could not resolve" they use for a deleted PR, so this
    // path cannot tell "deleted" from "the token lost access" — and `pr_state`
    // has no writer that could later undo a wrong `closed` (loadCandidates only
    // selects NULL/'open', so the row would never be re-read). Leaving the state
    // untouched costs one re-read per cursor cycle; guessing 'closed' costs a
    // silently untracked live PR and a refused reopen. The CURSOR — not any
    // per-row stamp — is what keeps one bad row from stalling the job.
    log.warn(
      {
        projectId,
        prNumber: candidate.pr_number,
        transient: result.transient,
        reason: result.reason,
      },
      "pr state candidate skipped",
    );

    return result.rateLimited ? "rate_limited" : "skipped";
  }

  // Defensive — step 1 already returns early for a generic provider, so a live
  // `unsupported` should not reach here.
  if (result.kind === "unsupported") {
    return "skipped";
  }

  return applyStateEdges({ db, projectId, candidate, state: result });
}

async function applyStateEdges(args: {
  db: PrStateScanDb;
  projectId: string;
  candidate: CandidateRow;
  state: PrState;
}): Promise<CandidateOutcome> {
  const { db, projectId, candidate, state } = args;
  let changed = false;

  // A TERMINAL PR (merged/closed) has no meaningful mergeability, and providers
  // report it as unknown (`hasConflicts: null`) — which the "leave as-is" rule
  // below would turn into a STALE `true` surviving from the PR's open days. That
  // stale flag is load-bearing: reopen eligibility accepts a conflicted PR, so a
  // closed PR would qualify, and re-promotion's `createOrUpdatePr` is
  // open-PR-only — it would silently open a SECOND PR, breaking the
  // "re-promotion MUST reuse the SAME provider PR" expectation
  // (docs/system-analytics/branch-sync.md). Terminal ⇒ no conflicts, always.
  const terminalPr = state.state === "merged" || state.state === "closed";

  // Conflicts edge — independent of the state edge (a still-open PR can gain a
  // conflict). The guard is the PREVIOUS column value so a re-scan is
  // exactly-once.
  if (state.hasConflicts === true && !terminalPr) {
    changed = await conflictsEdge(args);
  } else if (state.hasConflicts === false || terminalPr) {
    // Silent clear — no webhook. Guarded on the previous value like every other
    // edge, so a re-scan of an already-clear row is a no-op rather than a write.
    // (This does NOT fence a clear against a CONCURRENT scanner's alarm: the
    // guard is evaluated against the row as it is NOW, not as it was when this
    // tick read the provider.)
    await db.execute(sql`
      UPDATE workspaces
      SET pr_has_conflicts = false
      WHERE ${currentPrObservation(candidate, state)}
        AND pr_has_conflicts IS DISTINCT FROM false
    `);
  }
  // hasConflicts === null on a still-OPEN PR → leave as-is (unknown ≠ resolved).

  // State edge — merged / closed / open, mutually exclusive.
  if (state.state === "merged") {
    changed =
      (await mergedEdge({ db, projectId, candidate, state })) || changed;
  } else if (state.state === "closed") {
    changed = (await closedEdge(args)) || changed;
  } else {
    const opened = rowsOf(
      await db.execute(sql`
        UPDATE workspaces
        SET pr_state = 'open'
        WHERE ${currentPrObservation(candidate, state)}
          AND pr_state IS NULL
        RETURNING id
      `),
    );

    changed = opened.length > 0 || changed;
  }

  return changed ? "updated" : "stamped";
}

function currentPrObservation(candidate: CandidateRow, state: PrState): SQL {
  const promoted = sql`workspaces.promotion_state='done'
    AND workspaces.promoted_at IS NOT NULL
    AND ${candidate.promoted_head_sha}::text = ${state.headSha ?? null}
    AND 'refs/heads/' || workspaces.target_branch = ${state.baseRef ?? null}
    AND EXISTS (SELECT 1 FROM runs r WHERE r.id=workspaces.run_id AND r.promoted_head_sha=${candidate.promoted_head_sha})`;
  // Workspace-only PRs use the retained publication until finalization,
  // then the immutable promoted SHA. Legacy Flow observations predate both.
  const local = candidate.host_kind !== "outbound";
  const legacy = local && candidate.run_kind !== "agent" && !candidate.promoted_head_sha;
  const parked = sql`workspaces.promotion_state <> 'done'
    AND workspaces.branch_delivery->'publishedSource'->>'head' = ${state.headSha ?? null}
    AND 'refs/heads/' || workspaces.target_branch = ${state.baseRef ?? null}`;

  // Review keeps its attempt ID when it commits. A provider read started
  // during that claim cannot replace the new observation after finalization.
  return sql`workspaces.id = ${candidate.id}
    AND workspaces.run_id=${candidate.run_id}
    AND workspaces.execution_host_id IS NOT DISTINCT FROM ${candidate.host_id}
    AND workspaces.promotion_attempt_id IS NOT DISTINCT FROM ${candidate.promotion_attempt_id}
    AND workspaces.promotion_state = ${candidate.promotion_state}
    AND workspaces.pr_number = ${candidate.pr_number}
    AND workspaces.pr_url IS NOT DISTINCT FROM ${candidate.pr_url}
    AND workspaces.target_branch IS NOT DISTINCT FROM ${candidate.target_branch}
    AND COALESCE((SELECT p.id IS NOT DISTINCT FROM ${candidate.publication_id}
        AND ((p.pr_number = workspaces.pr_number
        AND p.pr_url = workspaces.pr_url
        AND p.source_head = ${state.headSha ?? null}
        AND p.base_ref = ${state.baseRef ?? null})
        OR (p.pr_mode='none' AND p.pr_number IS NULL AND p.pr_url IS NULL
          AND p.observed_at <= workspaces.promoted_at AND ${promoted})) IS TRUE
      FROM run_publications p
      WHERE p.workspace_id = workspaces.id AND p.phase = 'observed'
      ORDER BY p.generation DESC LIMIT 1), ${candidate.publication_id}::text IS NULL AND
        (${legacy} OR ${promoted} OR (${local} AND ${parked})))`;
}

async function conflictsEdge(args: {
  db: PrStateScanDb;
  projectId: string;
  candidate: CandidateRow;
  state: PrState;
}): Promise<boolean> {
  const { db, projectId, candidate, state } = args;

  return db.transaction(async (tx) => {
    const fired =
      rowsOf(
        await tx.execute(sql`
          UPDATE workspaces
          SET pr_has_conflicts = true
          WHERE ${currentPrObservation(candidate, state)}
            AND (pr_has_conflicts IS NULL OR pr_has_conflicts = false)
          RETURNING id
        `),
      ).length > 0;

    if (fired) {
      await emitWebhookEvent({
        db: tx,
        type: "run.pr_conflicts",
        projectId,
        runId: candidate.run_id,
        data: { prNumber: candidate.pr_number, prUrl: candidate.pr_url },
      });
    }

    return fired;
  });
}

async function mergedEdge(args: {
  db: PrStateScanDb;
  projectId: string;
  candidate: CandidateRow;
  state: PrState;
}): Promise<boolean> {
  const { db, projectId, candidate, state } = args;

  return db.transaction(async (tx) => {
    const fired =
      rowsOf(
        await tx.execute(sql`
          UPDATE workspaces
          SET
            pr_state = 'merged',
            pr_merged_at = ${state.mergedAt}::timestamptz,
            pr_merge_commit_sha = ${state.mergeCommitSha}
          WHERE ${currentPrObservation(candidate, state)}
            AND (pr_state IS NULL OR pr_state = 'open')
          RETURNING id
        `),
      ).length > 0;

    if (fired) {
      await emitWebhookEvent({
        db: tx,
        type: "run.pr_merged",
        projectId,
        runId: candidate.run_id,
        data: {
          prNumber: candidate.pr_number,
          prUrl: candidate.pr_url,
          mergeCommitSha: state.mergeCommitSha,
        },
      });

      if (candidate.task_id) {
        await recordTaskActivity(tx, {
          taskId: candidate.task_id,
          projectId,
          actor: { type: "system", id: null },
          eventKind: "run_pr_merged",
          payload: { prNumber: candidate.pr_number },
        });
        // ADR-207: the platform-owned completion trigger, in the edge's tx so
        // a crash can neither lose nor duplicate it. Task-less Runs have
        // nothing to complete, so they emit nothing.
        await emitDomainEvent({
          db: tx,
          kind: "run.pr_merged",
          projectId,
          taskId: candidate.task_id,
          runId: candidate.run_id,
          actor: { type: "system", id: null },
          payload: {
            runId: candidate.run_id,
            taskId: candidate.task_id,
            workspaceId: candidate.id,
            prNumber: candidate.pr_number,
            mergeCommitSha: state.mergeCommitSha,
            mergedAt: state.mergedAt,
            runKind: candidate.run_kind,
            parentRunId: candidate.parent_run_id,
          },
        });
        log.info(
          { runId: candidate.run_id, workspaceId: candidate.id },
          "[prStateScan] merge event emitted",
        );
      }
    }

    return fired;
  });
}

async function closedEdge(args: {
  db: PrStateScanDb;
  projectId: string;
  candidate: CandidateRow;
  state: PrState;
}): Promise<boolean> {
  const { db, projectId, candidate, state } = args;

  return db.transaction(async (tx) => {
    const fired =
      rowsOf(
        await tx.execute(sql`
          UPDATE workspaces
          SET pr_state = 'closed'
          WHERE ${currentPrObservation(candidate, state)}
            AND (pr_state IS NULL OR pr_state = 'open')
          RETURNING id
        `),
      ).length > 0;

    if (fired) {
      await emitWebhookEvent({
        db: tx,
        type: "run.pr_closed",
        projectId,
        runId: candidate.run_id,
        data: { prNumber: candidate.pr_number, prUrl: candidate.pr_url },
      });
    }

    return fired;
  });
}

async function readCursor(
  db: PrStateScanDb,
  projectId: string,
): Promise<string | null> {
  const raw =
    rowsOf<{ cursor: unknown }>(
      await db.execute(sql`
        SELECT target -> 'cursor' AS cursor
        FROM scheduler_jobs
        WHERE id = ${prStateScanJobId(projectId)}
      `),
    )[0]?.cursor ?? null;

  return typeof raw === "string" ? raw : null;
}

async function writeCursor(
  db: PrStateScanDb,
  projectId: string,
  cursor: string | null,
): Promise<void> {
  await db.execute(sql`
    UPDATE scheduler_jobs
    SET target = jsonb_set(
      coalesce(target, '{}'::jsonb),
      '{cursor}',
      ${JSON.stringify(cursor)}::jsonb,
      true
    )
    WHERE id = ${prStateScanJobId(projectId)}
  `);
}

function rowsOf<T>(result: QueryResult): T[] {
  return (result.rows ?? []) as T[];
}
