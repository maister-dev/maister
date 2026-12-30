import type { PrStateReadResult } from "@/lib/runs/pr-adapter";

import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { initRepo } from "@/test-support/git-fixture";
import * as schema from "@/lib/db/schema";
import { getPrState } from "@/lib/runs/pr-adapter";
import { runPrStateScanJob } from "@/lib/scheduler/handlers/pr-state-scan";
import {
  ensureDefaultSchedulerJobs,
  prStateScanJobId,
  requestSchedulerJobNow,
} from "@/lib/scheduler/jobs";
import { runSchedulerTick } from "@/lib/scheduler/tick-service";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

// FR-A5: the scanner is a pure provider-read + DB job — it must NEVER reach the
// supervisor client (no session launch, no checkpoint). Spy the launch surface
// so a regression that adds such a call is caught; assert every spy stays cold.
// `vi.hoisted` so the shared spies exist before the hoisted `vi.mock` factory.
const supervisorSpies = vi.hoisted(() => ({
  createSession: vi.fn(),
  sendPrompt: vi.fn(),
  deleteSession: vi.fn(),
  deleteSessionIfPresent: vi.fn(),
  checkpointSession: vi.fn(),
}));

vi.mock("@/lib/supervisor-client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/supervisor-client")>();

  return { ...actual, ...supervisorSpies };
});

// The scheduler-tick path calls the REAL getPrState (there is no DI seam once a
// job is claimed), so mock the provider boundary to keep the wiring-seam test
// deterministic and free of live network / tokens. Direct-call tests inject
// their own scripted reader and never exercise this mock.
vi.mock("@/lib/runs/pr-adapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/runs/pr-adapter")>();

  return { ...actual, getPrState: vi.fn() };
});

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase<typeof schema>;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "pr_state_scan_test",
  });
  db = testDatabase.db;
}, 180_000);

afterEach(async () => {
  vi.clearAllMocks();
  await db.delete(schema.domainEvents);
  await db.delete(schema.webhookEvents);
  await db.delete(schema.taskActivity);
  await db.delete(schema.workspaces);
  await db.delete(schema.runs);
  await db.delete(schema.tasks);
  await db.delete(schema.schedulerJobRuns);
  await db.delete(schema.schedulerJobs);
  await db.delete(schema.projects);
});

afterAll(async () => {
  await testDatabase?.stop();
});

const OPEN: PrStateReadResult = {
  kind: "state",
  state: "open",
  mergedAt: null,
  mergeCommitSha: null,
  hasConflicts: null,
  baseRef: null,
  headSha: null,
};

describe("runPrStateScanJob", () => {
  it("attributes local agent PR merges to the promoted commit and target", async () => {
    const projectId = await seedProject();
    const candidate = await seedCandidate({
      projectId, prNumber: 912, runKind: "agent", withTask: true, prState: "open",
    });
    const promoted = "b".repeat(40);

    await db.update(schema.runs).set({
      status: "Done", promotedHeadSha: promoted,
    }).where(eq(schema.runs.id, candidate.runId));
    await db.update(schema.workspaces).set({
      promotionState: "done", promotionMode: "pull_request", promotedAt: new Date(),
    }).where(eq(schema.workspaces.id, candidate.workspaceId));

    const scan = (baseRef: string, headSha: string) => runPrStateScanJob({
      projectId,
      db,
      getPrState: async () => ({
        kind: "state", state: "merged", mergeCommitSha: "a".repeat(40),
        mergedAt: "2026-07-14T00:00:00.000Z", hasConflicts: false, baseRef, headSha,
      }),
    });

    await scan("refs/heads/main", "c".repeat(40));
    await scan("refs/heads/other", promoted);
    expect((await workspace(candidate.workspaceId)).prState).toBe("open");
    expect(await prMergedEvents(projectId)).toHaveLength(0);
    await scan("refs/heads/main", promoted);
    expect((await workspace(candidate.workspaceId)).prState).toBe("merged");
    expect(await prMergedEvents(projectId)).toHaveLength(1);
  });

  it("B02 discards an old provider merge after the tracked PR is replaced", async () => {
    const projectId = await seedProject();
    const candidate = await seedCandidate({
      projectId,
      prNumber: 910,
      withTask: true,
    });
    const replacement = {
      prNumber: 911,
      prUrl: "https://github.com/fixture/repo/pull/911",
      prState: "open" as const,
    };
    const summary = await runPrStateScanJob({
      projectId,
      db,
      getPrState: async ({ prNumber }) => {
        expect(prNumber).toBe(910);
        await db
          .update(schema.workspaces)
          .set(replacement)
          .where(eq(schema.workspaces.id, candidate.workspaceId));

        return {
          kind: "state",
          state: "merged",
          mergeCommitSha: "a".repeat(40),
          mergedAt: "2026-07-14T00:00:00.000Z",
          hasConflicts: false,
          baseRef: "refs/heads/main",
          headSha: "b".repeat(40),
        };
      },
    });

    expect(summary.updated).toBe(0);
    expect(await workspace(candidate.workspaceId)).toMatchObject({
      ...replacement,
      prMergeCommitSha: null,
    });
    expect(await prMergedEvents(projectId)).toHaveLength(0);
  });

  it("applies the merged, closed, and conflicts edges with one webhook each and a merged task_activity, without touching the supervisor or runs.merge_commit_sha", async () => {
    const projectId = await seedProject();
    const merged = await seedCandidate({
      projectId,
      prNumber: 101,
      withTask: true,
    });
    // `withTask` on the non-merged candidates too: task_activity requires a
    // task_id, so seeding them taskless made the merged-ONLY assertion below
    // vacuous — closed/conflicting could not have emitted activity even if the
    // code tried. Now they can, so the count is a real negative.
    const closed = await seedCandidate({
      projectId,
      prNumber: 102,
      withTask: true,
    });
    const conflicting = await seedCandidate({
      projectId,
      prNumber: 103,
      withTask: true,
    });

    const summary = await runPrStateScanJob({
      projectId,
      db,
      getPrState: scripted({
        101: {
          kind: "state",
          state: "merged",
          mergedAt: "2026-07-14T00:00:00.000Z",
          mergeCommitSha: "merge-sha-101",
          hasConflicts: false,
          baseRef: null,
          headSha: null,
        },
        102: {
          kind: "state",
          state: "closed",
          mergedAt: null,
          mergeCommitSha: null,
          hasConflicts: null,
          baseRef: null,
          headSha: null,
        },
        103: {
          kind: "state",
          state: "open",
          mergedAt: null,
          mergeCommitSha: null,
          hasConflicts: true,
          baseRef: null,
          headSha: null,
        },
      }),
    });

    expect(summary).toMatchObject({ scanned: 3, updated: 3, skipped: 0 });

    const mergedWs = await workspace(merged.workspaceId);
    const closedWs = await workspace(closed.workspaceId);
    const conflictWs = await workspace(conflicting.workspaceId);

    expect(mergedWs.prState).toBe("merged");
    expect(mergedWs.prMergedAt?.toISOString()).toBe("2026-07-14T00:00:00.000Z");
    expect(mergedWs.prMergeCommitSha).toBe("merge-sha-101");

    expect(closedWs.prState).toBe("closed");

    expect(conflictWs.prState).toBe("open");
    expect(conflictWs.prHasConflicts).toBe(true);

    const events = await webhooks(projectId);

    expect(byType(events, "run.pr_merged")).toHaveLength(1);
    expect(byType(events, "run.pr_closed")).toHaveLength(1);
    expect(byType(events, "run.pr_conflicts")).toHaveLength(1);
    expect(byType(events, "run.pr_merged")[0].data).toMatchObject({
      prNumber: 101,
      mergeCommitSha: "merge-sha-101",
    });

    const activity = await db
      .select()
      .from(schema.taskActivity)
      .where(eq(schema.taskActivity.taskId, merged.taskId as string));

    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatchObject({
      eventKind: "run_pr_merged",
      actorType: "system",
      actorId: null,
      payload: { prNumber: 101 },
    });

    // MERGED-ONLY, asserted project-wide. Scoping the query to `merged.taskId`
    // could never have observed a stray closed/conflicts activity row; both of
    // those tasks now exist, so the total proves the merged edge is the only one
    // that writes the board feed.
    const allActivity = await db
      .select()
      .from(schema.taskActivity)
      .where(
        inArray(schema.taskActivity.taskId, [
          merged.taskId as string,
          closed.taskId as string,
          conflicting.taskId as string,
        ]),
      );

    expect(allActivity).toHaveLength(1);
    expect(allActivity[0].taskId).toBe(merged.taskId);

    // C1 (ADR-207): exactly one run.pr_merged, only for the merged edge.
    const mergedEvents = await prMergedEvents(projectId);

    expect(mergedEvents).toHaveLength(1);
    expect(mergedEvents[0]).toMatchObject({
      runId: merged.runId,
      taskId: merged.taskId,
      payload: {
        runId: merged.runId,
        taskId: merged.taskId,
        workspaceId: merged.workspaceId,
        prNumber: 101,
        mergeCommitSha: "merge-sha-101",
        mergedAt: "2026-07-14T00:00:00.000Z",
        runKind: "flow",
        parentRunId: null,
      },
    });

    // FR-A5: the provider merge commit lives on the workspace ONLY; the run's
    // repo_delivery_scan-owned merge_commit_sha is never written here.
    const mergedRun = (
      await db
        .select()
        .from(schema.runs)
        .where(eq(schema.runs.id, merged.runId))
    )[0];

    expect(mergedRun.mergeCommitSha).toBeNull();

    // FR-A5: no session launch / checkpoint of any kind.
    expect(supervisorSpies.createSession).not.toHaveBeenCalled();
    expect(supervisorSpies.sendPrompt).not.toHaveBeenCalled();
    expect(supervisorSpies.deleteSession).not.toHaveBeenCalled();
    expect(supervisorSpies.deleteSessionIfPresent).not.toHaveBeenCalled();
    expect(supervisorSpies.checkpointSession).not.toHaveBeenCalled();
  });

  it("C1: a merged PR of a task-less run emits no run.pr_merged (nothing to complete)", async () => {
    const projectId = await seedProject();

    await seedCandidate({ projectId, prNumber: 901, runKind: "agent" });
    await runPrStateScanJob({
      projectId,
      db,
      getPrState: scripted({
        901: {
          kind: "state",
          state: "merged",
          mergedAt: "2026-07-14T00:00:00.000Z",
          mergeCommitSha: "merge-sha-901",
          hasConflicts: false,
          baseRef: null,
          headSha: null,
        },
      }),
    });

    expect(await prMergedEvents(projectId)).toHaveLength(0);
  });

  it("is idempotent: a re-scan with the same results emits no new webhooks or activity", async () => {
    const projectId = await seedProject();
    const merged = await seedCandidate({
      projectId,
      prNumber: 201,
      withTask: true,
    });

    await seedCandidate({ projectId, prNumber: 202 });
    await seedCandidate({ projectId, prNumber: 203 });

    const reader = scripted({
      201: {
        kind: "state",
        state: "merged",
        mergedAt: "2026-07-14T00:00:00.000Z",
        mergeCommitSha: "merge-sha-201",
        hasConflicts: false,
        baseRef: null,
        headSha: null,
      },
      202: {
        kind: "state",
        state: "closed",
        mergedAt: null,
        mergeCommitSha: null,
        hasConflicts: null,
        baseRef: null,
        headSha: null,
      },
      203: {
        kind: "state",
        state: "open",
        mergedAt: null,
        mergeCommitSha: null,
        hasConflicts: true,
        baseRef: null,
        headSha: null,
      },
    });

    const first = await runPrStateScanJob({
      projectId,
      db,
      getPrState: reader,
    });
    const afterFirst = await webhooks(projectId);

    const second = await runPrStateScanJob({
      projectId,
      db,
      getPrState: reader,
    });
    const afterSecond = await webhooks(projectId);

    expect(first).toMatchObject({ updated: 3 });
    // Second sweep: merged/closed rows dropped out of the candidate set; the
    // still-open conflicting row is re-read but its edge-guard blocks a re-emit.
    expect(second).toMatchObject({ scanned: 1, updated: 0 });
    expect(afterFirst).toHaveLength(3);
    expect(afterSecond).toHaveLength(3);

    const activity = await db
      .select()
      .from(schema.taskActivity)
      .where(eq(schema.taskActivity.taskId, merged.taskId as string));

    expect(activity).toHaveLength(1);
    expect(await prMergedEvents(projectId)).toHaveLength(1);
  });

  // C2: a FAILED READ MAY NOT GUESS AT PR STATE. Providers answer
  // permission-denied with the same 404 they use for a deleted PR, so a skip
  // cannot tell "deleted" from "the token lost access" — and writing 'closed'
  // is unrecoverable here: the candidate query selects NULL/'open' only, so the
  // row would never be re-read, and nothing else writes pr_state. One rotated
  // GH_TOKEN would silently mark every live PR closed and block reopen.
  it("never writes pr_state for a failed read, and keeps the row a candidate", async () => {
    const projectId = await seedProject();
    const transient = await seedCandidate({ projectId, prNumber: 301 });
    const unreadable = await seedCandidate({ projectId, prNumber: 302 });

    const summary = await runPrStateScanJob({
      projectId,
      db,
      getPrState: scripted({
        301: { kind: "skip", transient: true, reason: "provider 502" },
        302: {
          kind: "skip",
          transient: false,
          reason: "cannot derive owner/repo from remote URL",
        },
      }),
    });

    expect(summary).toMatchObject({ scanned: 2, updated: 0, skipped: 2 });

    expect((await workspace(transient.workspaceId)).prState).toBeNull();
    expect((await workspace(unreadable.workspaceId)).prState).toBeNull();

    expect(await webhooks(projectId)).toHaveLength(0);
    expect(await prMergedEvents(projectId)).toHaveLength(0);

    // BOTH stay eligible: an unreadable PR is retried at cursor rate, never
    // abandoned — recovery must not require hand-written SQL.
    const stillCandidate = await eligibleWorkspaceIds(projectId);

    expect(stillCandidate).toContain(transient.workspaceId);
    expect(stillCandidate).toContain(unreadable.workspaceId);
  });

  // ADR-140/141: a TERMINAL PR has no meaningful mergeability, and providers
  // report it as unknown (`hasConflicts: null`). Without an explicit clear, the
  // "unknown ⇒ leave as-is" rule preserves a `true` from the PR's OPEN days, and
  // that stale flag is load-bearing: reopen accepts a conflicted PR, but
  // re-promotion's `createOrUpdatePr` is open-PR-only, so a closed+conflicted row
  // would silently open a SECOND PR — breaking the "re-promotion MUST reuse the
  // SAME provider PR" expectation.
  it("clears a stale conflict flag when the PR goes terminal reporting unknown mergeability", async () => {
    const projectId = await seedProject();

    await ensurePrStateScanSeed();

    const candidate = await seedCandidate({ projectId, prNumber: 601 });

    // Scan 1 — the PR is open and genuinely conflicted.
    await runPrStateScanJob({
      projectId,
      db,
      getPrState: (async () => ({
        kind: "state",
        state: "open",
        mergedAt: null,
        mergeCommitSha: null,
        hasConflicts: true,
      })) as unknown as typeof getPrState,
    });

    expect((await workspace(candidate.workspaceId)).prHasConflicts).toBe(true);

    // Scan 2 — the PR is closed; the provider no longer reports mergeability.
    await runPrStateScanJob({
      projectId,
      db,
      getPrState: (async () => ({
        kind: "state",
        state: "closed",
        mergedAt: null,
        mergeCommitSha: null,
        hasConflicts: null,
      })) as unknown as typeof getPrState,
    });

    const after = await workspace(candidate.workspaceId);

    expect(after.prState).toBe("closed");
    // The decisive assertion: terminal ⇒ never conflicted, so the closed PR can
    // never qualify for reopen on a flag that no longer means anything.
    expect(after.prHasConflicts).toBe(false);
  });

  it("excludes ineligible rows and resets the cursor after a short batch", async () => {
    const projectId = await seedProject();

    await ensurePrStateScanSeed();

    const openA = await seedCandidate({ projectId, prNumber: 401 });
    const openB = await seedCandidate({ projectId, prNumber: 402 });

    // Ineligible: already merged, a scratch run, and a promotion with no PR URL.
    await seedCandidate({ projectId, prNumber: 403, prState: "merged" });
    await seedCandidate({ projectId, prNumber: 404, runKind: "scratch" });
    await seedCandidate({ projectId, prNumber: 405, prUrl: null });

    const reader = vi.fn(async (_args: { prNumber: number }) => OPEN);
    const summary = await runPrStateScanJob({
      projectId,
      db,
      getPrState: reader as unknown as typeof getPrState,
    });

    expect(summary.scanned).toBe(2);
    expect(reader).toHaveBeenCalledTimes(2);
    expect(reader.mock.calls.map((call) => call[0].prNumber).sort()).toEqual([
      401, 402,
    ]);

    const scanned = await eligibleWorkspaceIds(projectId);

    expect(scanned).toEqual(
      expect.arrayContaining([openA.workspaceId, openB.workspaceId]),
    );

    // A short (< batch cap) sweep resets the cursor so the next tick wraps.
    expect(await storedCursor(projectId)).toBeNull();
  });

  // ADR-181 D21 (RED 23, a guard): Open PR widens WHO has a PR — a parked
  // Failed/Crashed/Abandoned run — not the scan. Its candidate predicate never
  // read a run status, so this passes on the unchanged scan and proves the
  // widened population is tracked.
  it("scans a PR opened on a parked run, whatever its status", async () => {
    const projectId = await seedProject();

    await ensurePrStateScanSeed();

    const failed = await seedCandidate({
      projectId,
      prNumber: 701,
      status: "Failed",
    });
    const crashed = await seedCandidate({
      projectId,
      prNumber: 702,
      status: "Crashed",
    });
    const abandoned = await seedCandidate({
      projectId,
      prNumber: 703,
      status: "Abandoned",
    });

    // A merged read, so the whole edge applies — not only the read.
    const reader = vi.fn(
      async (args: { prNumber: number }): Promise<PrStateReadResult> => ({
        kind: "state",
        state: "merged",
        mergedAt: "2026-09-23T00:00:00.000Z",
        mergeCommitSha: `merge-sha-${args.prNumber}`,
        hasConflicts: null,
        baseRef: null,
        headSha: null,
      }),
    );
    const summary = await runPrStateScanJob({
      projectId,
      db,
      getPrState: reader as unknown as typeof getPrState,
    });

    expect(summary.scanned).toBe(3);
    expect(reader.mock.calls.map((call) => call[0].prNumber).sort()).toEqual([
      701, 702, 703,
    ]);
    for (const [candidate, prNumber] of [
      [failed, 701],
      [crashed, 702],
      [abandoned, 703],
    ] as const) {
      expect(await workspace(candidate.workspaceId)).toMatchObject({
        prState: "merged",
        prMergeCommitSha: `merge-sha-${prNumber}`,
      });
    }
  });

  it("advances the cursor across a full batch and resumes past it on the next sweep", async () => {
    const projectId = await seedProject();

    await ensurePrStateScanSeed();
    await seedFullBatch(projectId);

    const first = await runPrStateScanJob({
      projectId,
      db,
      getPrState: scriptedOpen(),
    });

    expect(first.scanned).toBe(50);
    expect(first.cursor).toBe("pr-batch-049");
    expect(await storedCursor(projectId)).toBe("pr-batch-049");

    // The full batch left the cursor at the tail; every seeded row sorts at or
    // below it, so the next sweep resumes strictly after it and scans nothing.
    const second = await runPrStateScanJob({
      projectId,
      db,
      getPrState: scriptedOpen(),
    });

    expect(second.scanned).toBe(0);
  });

  // #C8: the `[FIX:ADR-140]` lease-deadline path shipped with no regression test.
  // Without it, a full batch of slow providers (50 × the adapter's 60s ceiling)
  // runs ~10x past the scheduler lease: the reaper marks this attempt
  // LEASE_EXPIRED and starts a REPLACEMENT scan while this one is still writing —
  // two unfenced scanners on the same rows, and enough repeated failures to
  // poison-disable the job.
  it("(#C8) stops at its lease budget and resumes from the last candidate it ACTUALLY processed", async () => {
    // A lease that leaves a REAL ~1s budget: scanBudgetMs() is
    // `lease - callBudget(60s) - 10s`, so 71s ⇒ 1_000ms. This must not be
    // constructed by starving the lease (e.g. "1"): the budget is deliberately
    // unfloored, so a lease too short to fit ONE worst-case provider call starts
    // ZERO candidates rather than one it cannot finish — a different contract,
    // asserted separately below.
    vi.stubEnv("MAISTER_SCHEDULER_ATTEMPT_TIMEOUT_SECONDS", "71");

    const projectId = await seedProject();

    await ensurePrStateScanSeed();
    await seedFullBatch(projectId);

    // Each provider read burns more than half the budget, so the deadline trips
    // after the second candidate — long before the 50-row batch is done.
    const slow = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 600));

      return OPEN;
    });

    const summary = await runPrStateScanJob({
      projectId,
      db,
      getPrState: slow as unknown as typeof getPrState,
    });

    // It stopped early rather than running the whole batch past the lease.
    expect(slow.mock.calls.length).toBeLessThan(50);
    expect(summary.scanned).toBe(50);

    // The cursor names the LAST PROCESSED row, never the window end: advancing
    // past unvisited rows would silently skip them until the cursor wrapped.
    const processed = slow.mock.calls.length;
    const expectedCursor = `pr-batch-${String(processed - 1).padStart(3, "0")}`;

    expect(summary.cursor).toBe(expectedCursor);
    expect(await storedCursor(projectId)).toBe(expectedCursor);

    // ...and the next tick resumes strictly after it rather than starting over.
    const resumed = vi.fn(async () => OPEN);

    vi.stubEnv("MAISTER_SCHEDULER_ATTEMPT_TIMEOUT_SECONDS", "300");
    await runPrStateScanJob({
      projectId,
      db,
      getPrState: resumed as unknown as typeof getPrState,
    });

    expect(resumed).toHaveBeenCalledTimes(50 - processed);
  });

  // The budget is deliberately UNFLOORED. A floor (`max(1_000, …)`) would license
  // starting a candidate the lease cannot fit: the attempt is then reaped as
  // LEASE_EXPIRED while the call is still writing, and the replacement scan runs
  // unfenced against the same rows. Starting zero is the only safe answer, and
  // the cursor must HOLD so the next tick re-reads the same window.
  it("starts ZERO candidates when the lease cannot fit one provider call", async () => {
    vi.stubEnv("MAISTER_SCHEDULER_ATTEMPT_TIMEOUT_SECONDS", "1");

    const projectId = await seedProject();

    await ensurePrStateScanSeed();
    await seedFullBatch(projectId);

    const reader = vi.fn(async () => OPEN);
    const summary = await runPrStateScanJob({
      projectId,
      db,
      getPrState: reader as unknown as typeof getPrState,
    });

    expect(reader).not.toHaveBeenCalled();
    expect(summary.updated).toBe(0);
    expect(summary.cursor).toBeNull();

    vi.stubEnv("MAISTER_SCHEDULER_ATTEMPT_TIMEOUT_SECONDS", "300");
  });

  it("returns unsupported_provider for a generic remote without stamping any candidate", async () => {
    const projectId = await seedProject({
      repoUrl: "https://git.internal.example/acme/app.git",
      provider: "generic",
    });
    const candidate = await seedCandidate({ projectId, prNumber: 601 });
    const reader = vi.fn(async () => OPEN);

    const summary = await runPrStateScanJob({
      projectId,
      db,
      getPrState: reader as unknown as typeof getPrState,
    });

    expect(summary).toMatchObject({
      scanned: 0,
      updated: 0,
      skipped: 1,
      reason: "unsupported_provider",
    });
    expect(reader).not.toHaveBeenCalled();

    const ws = await workspace(candidate.workspaceId);

    // A generic project carries no PR tracking — write nothing.
    expect(ws.prState).toBeNull();
    expect(await webhooks(projectId)).toHaveLength(0);
  });

  it("distinguishes an unavailable checkout from a verified missing origin", async () => {
    const projectId = await seedProject({ repoUrl: null });
    const scan = () => runPrStateScanJob({ projectId, db, getPrState: scriptedOpen() });
    await expect(scan()).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE", details: { reason: "source_unavailable" },
    });
    const root = await mkdtemp(join(tmpdir(), "pr-scan-"));
    try {
      const repoPath = await initRepo(join(root, "checkout"));
      await db.update(schema.projects).set({ repoPath }).where(eq(schema.projects.id, projectId));
      await expect(scan()).rejects.toMatchObject({ code: "PRECONDITION" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("drains 30 due repositories within fresh lease, attempt and elapsed-time limits", async () => {
    await seedPrProjects(30, 1);
    const start = new Date("2026-07-01T12:00:00Z");

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    vi.stubEnv("MAISTER_SCHEDULER_TICK_INTERVAL_SECONDS", "60");
    vi.stubEnv("MAISTER_SCHEDULER_ATTEMPT_TIMEOUT_SECONDS", "120");
    let elapsed = 0;
    const monotonic = vi
      .spyOn(performance, "now")
      .mockImplementation(() => elapsed);
    const advance = (ms: number): void => {
      elapsed += ms;
      vi.setSystemTime(start.getTime() + elapsed);
    };

    const entered = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const called: number[] = [];
    let inFlight = 0;
    let peak = 0;

    vi.mocked(getPrState).mockImplementation(async ({ prNumber }) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      called.push(prNumber);
      try {
        if (called.length === 1) {
          entered.resolve();
          await unblock.promise;
          advance(45_000);
        }
        // At exactly the elapsed cap, this call completes but the next job stays due.
        if (called.length === 26) advance(60_000);

        return OPEN;
      } finally {
        inFlight--;
      }
    });

    const attempts = () =>
      db
        .select()
        .from(schema.schedulerJobRuns)
        .where(eq(schema.schedulerJobRuns.jobKind, "pr_state_scan"));
    const untouched = () =>
      db
        .select()
        .from(schema.schedulerJobs)
        .where(
          and(
            eq(schema.schedulerJobs.jobKind, "pr_state_scan"),
            isNull(schema.schedulerJobs.lastFiredAt),
          ),
        );

    try {
      const primary = runSchedulerTick({
        jobKind: "pr_state_scan",
        source: "manual",
      });
      const overlapping = async () => {
        await entered.promise;

        try {
          const before = await attempts();
          const cron = await runSchedulerTick({
            jobKind: "pr_state_scan",
            source: "cron",
          });

          return { before, cron };
        } finally {
          unblock.resolve();
        }
      };
      const [first, { before, cron }] = await Promise.all([
        primary,
        overlapping(),
      ]);

      expect(before.map((row) => row.status)).toEqual(["Running"]);
      expect(cron.claimedCount).toBe(0);
      expect(first).toMatchObject({
        claimedCount: 25,
        succeededCount: 25,
        skippedCount: 0,
      });
      const firstWave = await attempts();
      const predecessor = firstWave.find(
        (row) => row.jobId === before[0].jobId,
      );

      expect(predecessor).toMatchObject({
        claimedAt: start,
        summary: { skipped: 0 },
      });
      const afterSlow = firstWave.filter((row) => row !== predecessor);

      expect(afterSlow).toHaveLength(24);
      expect(
        afterSlow.every(
          (row) =>
            row.claimedAt.getTime() === start.getTime() + 45_000 &&
            row.leaseExpiresAt.getTime() - row.claimedAt.getTime() === 120_000,
        ),
      ).toBe(true);
      expect(await untouched()).toHaveLength(5);

      const capped = await runSchedulerTick({
        jobKind: "pr_state_scan",
        source: "cron",
      });

      expect(capped).toMatchObject({ claimedCount: 1, succeededCount: 1 });
      const remaining = await untouched();

      expect(remaining).toHaveLength(4);
      expect(
        remaining.every(
          (job) =>
            job.nextRunAt.getTime() === start.getTime() &&
            job.leaseExpiresAt === null,
        ),
      ).toBe(true);
      const last = await runSchedulerTick({
        jobKind: "pr_state_scan",
        source: "cron",
      });

      expect(last).toMatchObject({ claimedCount: 4, succeededCount: 4 });
      const finished = await attempts();

      expect(finished).toHaveLength(30);
      expect(new Set(finished.map((row) => row.jobId)).size).toBe(30);
      expect(called).toHaveLength(30);
      expect(new Set(called).size).toBe(30);
      expect(peak).toBe(1);
      const states = await db
        .select({ state: schema.workspaces.prState })
        .from(schema.workspaces);

      expect(states.filter(({ state }) => state === "open")).toHaveLength(30);
    } finally {
      unblock.resolve();
      monotonic.mockRestore();
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it("stops shared provider reads on explicit throttling and continues other job kinds", async () => {
    const fixtures = await seedPrProjects(30, 2);
    const due = new Date(Date.now() - 5_000);

    await ensureDefaultSchedulerJobs({ now: due });
    // Give the throttled PR scan the first slot, then leave one local job eligible.
    await db
      .update(schema.schedulerJobs)
      .set({ nextRunAt: new Date(Date.now() + 300_000) })
      .where(ne(schema.schedulerJobs.jobKind, "pr_state_scan"));
    await db
      .update(schema.schedulerJobs)
      .set({ nextRunAt: new Date(due.getTime() + 1_000) })
      .where(eq(schema.schedulerJobs.jobKind, "domain_event_dispatch"));
    const provider = vi.mocked(getPrState);

    provider.mockResolvedValueOnce({
      kind: "skip",
      transient: true,
      reason: "HTTP 429",
      rateLimited: true,
    });
    provider.mockResolvedValue(OPEN);
    const tick = await runSchedulerTick({ source: "cron" });

    expect(
      tick.attempts.map(({ jobKind, status }) => [jobKind, status]),
    ).toEqual([
      ["pr_state_scan", "Succeeded"],
      ["domain_event_dispatch", "Succeeded"],
    ]);
    expect(provider).toHaveBeenCalledOnce();
    const throttled = fixtures.get(provider.mock.calls[0][0].prNumber);

    if (!throttled) throw new Error("The provider received an unseeded PR");
    expect((await workspace(throttled.workspaceId)).prState).toBeNull();
    const throttledJobId = prStateScanJobId(throttled.projectId);
    const [attempt] = await db
      .select()
      .from(schema.schedulerJobRuns)
      .where(eq(schema.schedulerJobRuns.jobId, throttledJobId));

    expect(attempt.summary).toMatchObject({
      cursor: null,
      work: { workspaceCandidates: 1, waitCandidates: 0, rateLimited: true },
    });
    const remaining = await db
      .select()
      .from(schema.schedulerJobs)
      .where(
        and(
          eq(schema.schedulerJobs.jobKind, "pr_state_scan"),
          isNull(schema.schedulerJobs.lastFiredAt),
        ),
      );

    expect(remaining).toHaveLength(29);
    expect(
      remaining.every(
        (job) =>
          job.leaseExpiresAt === null &&
          job.nextRunAt.getTime() === due.getTime(),
      ),
    ).toBe(true);

    // An ordinary temporary error on the next tick leaves that PR eligible and lets healthy repositories advance.
    provider.mockResolvedValueOnce({
      kind: "skip",
      transient: true,
      reason: "HTTP 502",
    });
    const resumed = await runSchedulerTick({ jobKind: "pr_state_scan" });

    expect(resumed).toMatchObject({ claimedCount: 25, succeededCount: 25 });
    const transient = fixtures.get(provider.mock.calls[1][0].prNumber);

    if (!transient) throw new Error("The provider received an unseeded PR");
    expect((await workspace(transient.workspaceId)).prState).toBeNull();
    const healthy = await db
      .select({ id: schema.workspaces.id })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.prState, "open"));

    expect(healthy).toHaveLength(49);

    await requestSchedulerJobNow({ jobId: throttledJobId });
    const retry = await runSchedulerTick({ jobKind: "pr_state_scan" });

    expect(retry).toMatchObject({ claimedCount: 5, succeededCount: 5 });
    const retried = provider.mock.calls
      .map(([input]) => input.prNumber)
      .filter((pr) => fixtures.get(pr)?.projectId === throttled.projectId);

    expect(retried).toHaveLength(3);
    expect(retried[1]).toBe(retried[0]);
    expect((await workspace(throttled.workspaceId)).prState).toBe("open");
  });

  it("visits at most 50 PR candidates per tick across projects and resumes the shortened page from its cursor", async () => {
    const fixtures = await seedPrProjects(3, 31);
    const provider = vi.mocked(getPrState);

    provider.mockResolvedValue(OPEN);
    const tick = await runSchedulerTick({ jobKind: "pr_state_scan" });

    expect(tick).toMatchObject({ claimedCount: 2, succeededCount: 2 });
    expect(provider).toHaveBeenCalledTimes(50);
    const lastVisited = fixtures.get(provider.mock.calls[49][0].prNumber);

    if (!lastVisited) throw new Error("The provider received an unseeded PR");
    const partialId = prStateScanJobId(lastVisited.projectId);
    const [partial] = await db
      .select()
      .from(schema.schedulerJobs)
      .where(eq(schema.schedulerJobs.id, partialId));

    expect(partial.target).toMatchObject({ cursor: lastVisited.workspaceId });

    // The untouched project and the partial project's next scheduled pass cover the remaining 43.
    await requestSchedulerJobNow({ jobId: partialId });
    const resumed = await runSchedulerTick({ jobKind: "pr_state_scan" });

    expect(resumed).toMatchObject({ claimedCount: 2, succeededCount: 2 });
    expect(provider).toHaveBeenCalledTimes(93);
    expect(
      new Set(provider.mock.calls.map(([input]) => input.prNumber)).size,
    ).toBe(93);
    const healthy = await db
      .select({ id: schema.workspaces.id })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.prState, "open"));

    expect(healthy).toHaveLength(93);
  });

  it("runs through the scheduler seed, claim, and dispatch path", async () => {
    const projectId = await seedProject();
    const { workspaceId, runId } = await seedCandidate({
      projectId,
      prNumber: 701,
      withTask: true,
    });

    vi.mocked(getPrState).mockResolvedValue({
      kind: "state",
      state: "merged",
      mergedAt: "2026-07-14T00:00:00.000Z",
      mergeCommitSha: "merge-sha-701",
      hasConflicts: false,
      baseRef: null,
      headSha: null,
    });

    const tick = await runSchedulerTick({ jobKind: "pr_state_scan" });

    expect(tick).toMatchObject({
      claimedCount: 1,
      succeededCount: 1,
      failedCount: 0,
    });
    expect(tick.attempts).toContainEqual(
      expect.objectContaining({
        jobId: prStateScanJobId(projectId),
        jobKind: "pr_state_scan",
        status: "Succeeded",
      }),
    );

    // The claimed job actually drove the handler end-to-end.
    const ws = await workspace(workspaceId);

    expect(ws.prState).toBe("merged");
    expect(byType(await webhooks(projectId), "run.pr_merged")).toHaveLength(1);

    const run = (
      await db.select().from(schema.runs).where(eq(schema.runs.id, runId))
    )[0];

    expect(run.mergeCommitSha).toBeNull();
  });
});

function scripted(
  script: Record<number, PrStateReadResult>,
): typeof getPrState {
  return (async ({ prNumber }: { prNumber: number }) => {
    const result = script[prNumber];

    if (!result)
      throw new Error(`no scripted PR-state result for #${prNumber}`);

    return result;
  }) as unknown as typeof getPrState;
}

function scriptedOpen(): typeof getPrState {
  return (async () => OPEN) as unknown as typeof getPrState;
}

async function seedProject(opts?: {
  repoUrl?: string | null;
  provider?: string;
}): Promise<string> {
  const projectId = randomUUID();

  await db.insert(schema.projects).values({
    id: projectId,
    slug: `pr-${projectId.slice(0, 8)}`,
    name: "PR state scan",
    repoPath: `/repos/${projectId}`,
    repoUrl:
      opts?.repoUrl === undefined
        ? "https://github.com/acme/app.git"
        : opts.repoUrl,
    provider: opts?.provider ?? "github",
    taskKey: `PRS${projectId.replaceAll("-", "").slice(0, 8).toUpperCase()}`,
    mainBranch: "main",
  });

  return projectId;
}

async function prMergedEvents(projectId: string) {
  return db
    .select()
    .from(schema.domainEvents)
    .where(
      and(
        eq(schema.domainEvents.projectId, projectId),
        eq(schema.domainEvents.kind, "run.pr_merged"),
      ),
    );
}

async function seedCandidate(opts: {
  projectId: string;
  prNumber: number;
  workspaceId?: string;
  withTask?: boolean;
  runKind?: "flow" | "scratch" | "agent";
  status?: "Review" | "Failed" | "Crashed" | "Abandoned";
  prState?: "open" | "merged" | "closed" | null;
  prUrl?: string | null;
}): Promise<{ runId: string; workspaceId: string; taskId: string | null }> {
  const runId = randomUUID();
  const workspaceId = opts.workspaceId ?? randomUUID();
  let taskId: string | null = null;

  if (opts.withTask) {
    taskId = randomUUID();
    await db.insert(schema.tasks).values({
      id: taskId,
      projectId: opts.projectId,
      number: opts.prNumber,
      title: `Task ${opts.prNumber}`,
      prompt: "ship it",
    });
  }

  await db.insert(schema.runs).values({
    id: runId,
    projectId: opts.projectId,
    taskId,
    runKind: opts.runKind ?? "flow",
    status: opts.status ?? "Review",
    flowVersion: "v1.0.0",
    startedAt: new Date(),
  });

  await db.insert(schema.workspaces).values({
    id: workspaceId,
    runId,
    projectId: opts.projectId,
    branch: `maister/pr-${opts.prNumber}-${workspaceId.slice(0, 6)}`,
    worktreePath: `/tmp/wt-${workspaceId}`,
    parentRepoPath: `/repos/${opts.projectId}`,
    targetBranch: "main",
    prUrl:
      opts.prUrl === undefined
        ? `https://github.com/acme/app/pull/${opts.prNumber}`
        : opts.prUrl,
    prNumber: opts.prNumber,
    prState: opts.prState ?? null,
  });

  return { runId, workspaceId, taskId };
}

async function seedPrProjects(
  projects: number,
  candidatesPerProject: number,
): Promise<Map<number, { projectId: string; workspaceId: string }>> {
  const candidates = new Map<
    number,
    { projectId: string; workspaceId: string }
  >();

  for (let i = 0; i < projects; i++) {
    const repo = `https://github.com/fixture/scheduler-${i}`;
    const projectId = await seedProject({ repoUrl: `${repo}.git` });

    for (let j = 0; j < candidatesPerProject; j++) {
      const prNumber = candidates.size + 1;
      const { workspaceId } = await seedCandidate({
        projectId,
        prNumber,
        prUrl: `${repo}/pull/${prNumber}`,
      });

      candidates.set(prNumber, { projectId, workspaceId });
    }
  }

  return candidates;
}

async function seedFullBatch(projectId: string): Promise<void> {
  const runRows = [];
  const workspaceRows = [];

  for (let i = 0; i < 50; i += 1) {
    const suffix = String(i).padStart(3, "0");
    const runId = `run-batch-${suffix}`;
    const workspaceId = `pr-batch-${suffix}`;

    runRows.push({
      id: runId,
      projectId,
      runKind: "flow" as const,
      status: "Review" as const,
      flowVersion: "v1.0.0",
      startedAt: new Date(),
    });
    workspaceRows.push({
      id: workspaceId,
      runId,
      projectId,
      branch: `maister/batch-${suffix}`,
      worktreePath: `/tmp/wt-batch-${suffix}`,
      parentRepoPath: `/repos/${projectId}`,
      targetBranch: "main",
      prUrl: `https://github.com/acme/app/pull/${1000 + i}`,
      prNumber: 1000 + i,
    });
  }

  await db.insert(schema.runs).values(runRows);
  await db.insert(schema.workspaces).values(workspaceRows);
}

async function ensurePrStateScanSeed(): Promise<void> {
  const { ensurePrStateScanJobs } = await import("@/lib/scheduler/jobs");

  await ensurePrStateScanJobs();
}

async function workspace(
  workspaceId: string,
): Promise<typeof schema.workspaces.$inferSelect> {
  return (
    await db
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, workspaceId))
  )[0];
}

async function eligibleWorkspaceIds(projectId: string): Promise<string[]> {
  const rows = await db
    .select()
    .from(schema.workspaces)
    .where(eq(schema.workspaces.projectId, projectId));

  return rows
    .filter(
      (row) =>
        row.prUrl !== null && (row.prState === null || row.prState === "open"),
    )
    .map((row) => row.id);
}

async function webhooks(
  projectId: string,
): Promise<Array<typeof schema.webhookEvents.$inferSelect>> {
  return db
    .select()
    .from(schema.webhookEvents)
    .where(eq(schema.webhookEvents.projectId, projectId));
}

function byType(
  events: Array<typeof schema.webhookEvents.$inferSelect>,
  type: string,
): Array<typeof schema.webhookEvents.$inferSelect> {
  return events.filter((event) => event.type === type);
}

async function storedCursor(projectId: string): Promise<string | null> {
  const rows = await db
    .select()
    .from(schema.schedulerJobs)
    .where(eq(schema.schedulerJobs.id, prStateScanJobId(projectId)));
  const target = rows[0]?.target as { cursor?: unknown } | null;
  const cursor = target?.cursor ?? null;

  return typeof cursor === "string" ? cursor : null;
}
