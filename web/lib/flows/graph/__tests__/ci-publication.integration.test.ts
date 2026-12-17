import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { dispatchDomainEvents } from "@/lib/domain-events/dispatch";
import { buildWaitResolver } from "@/lib/domain-events/wait-resolver";
import { runPrStateScanJob } from "@/lib/scheduler/handlers/pr-state-scan";
import { generateToken } from "@/lib/tokens/secret";
import { scanWaitPublications } from "@/lib/waits/provider-scan";
import { recordWaitSignal } from "@/lib/waits/store";
import { fakeGraphHosts } from "@/test-support/fake-execution-host";
import { git, initRepoWithWorktree } from "@/test-support/git-fixture";
import { seedGraphRun } from "@/test-support/graph-run-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
const repoIdentity = "github.com/example/project";
const head = "a".repeat(40);

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "publication_wait_roundtrip",
  });
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

async function verifyPublicationScanLimits(
  projectId: string,
  runId: string,
  headSha: string,
): Promise<void> {
  const readOpenPr = vi.fn(async () => ({
    kind: "state" as const,
    state: "open" as const,
    headSha,
    baseRef: "refs/heads/main",
    hasConflicts: false,
    mergedAt: null,
    mergeCommitSha: null,
  }));
  const requests: URL[] = [];
  const fetchPage: typeof fetch = async (request) => {
    const url = new URL(String(request));

    requests.push(url);
    if (url.pathname.includes("/branches/"))
      return Response.json({ commit: { sha: headSha } });
    if (url.pathname.endsWith("/check-runs"))
      return new Response(null, { status: 429 });

    // The sibling GitHub status read has another page; the throttle cancels it.
    return Response.json([], { headers: { "x-next-page": "2" } });
  };
  const inputs = {
    projectId,
    db: database.db,
    getPrState: readOpenPr,
    fetchPage,
  };
  // An unscanned PR wait precedes the already applied CI wait on this publication.
  const limited = await runPrStateScanJob({
    ...inputs,
    budget: { waitCandidates: 1, workspaceCandidates: 0 },
  });

  expect(limited.work).toEqual({
    waitCandidates: 1,
    workspaceCandidates: 0,
    rateLimited: false,
  });
  expect(readOpenPr).toHaveBeenCalledTimes(1);
  expect(requests).toHaveLength(0);
  const throttled = await runPrStateScanJob(inputs);

  expect(throttled).toMatchObject({
    scanned: 1,
    work: { waitCandidates: 1, workspaceCandidates: 0, rateLimited: true },
  });
  expect(requests.map((url) => url.searchParams.get("page"))).toEqual([
    null,
    "1",
    "1",
  ]);
  expect(readOpenPr).toHaveBeenCalledTimes(1);
  const waiting = await database.pool.query(
    "SELECT state,result FROM run_waits WHERE run_id=$1 AND condition_kind='pr'",
    [runId],
  );

  expect(waiting.rows).toEqual([{ state: "open", result: null }]);
}

it.each([
  "green",
  "stale-review",
  "superseded-ci",
  "merged-pr",
  "disabled-finalize-pr",
  "wrong-pr-head",
  "retargeted-pr",
  "legacy-pr-observation",
  "closed-pr",
  "conflict-pr",
  "held-conflict-pr",
  "recover-merge",
] as const)(
  "C02/C04/C05 settles %s retained evidence through the engine promotion service",
  async (scenario) => {
    const { runFlow } = await import("@/lib/flows/runner");
    const { promoteNextPending } = await import("@/lib/scheduler");
    const conflictCase =
      scenario === "conflict-pr" || scenario === "held-conflict-pr";
    const prBacked =
      scenario === "merged-pr" ||
      scenario === "disabled-finalize-pr" ||
      scenario === "wrong-pr-head" ||
      scenario === "retargeted-pr" ||
      scenario === "legacy-pr-observation" ||
      scenario === "closed-pr" ||
      conflictCase;
    const prNumber = 31;
    const mergeCommitSha = "b".repeat(40);

    const root = await mkdtemp(join(tmpdir(), "completion-evidence-"));
    const { repoPath, worktreePath, branch } = await initRepoWithWorktree(root);
    const base = await git(repoPath, "rev-parse", "HEAD");

    if (conflictCase) {
      const remote = join(root, "origin.git");

      await git(root, "init", "--bare", remote);
      await git(repoPath, "remote", "add", "origin", remote);
      await git(repoPath, "push", "origin", "main:main");
    }
    const declaration = {
      ci: "ci",
      gates: [{ node: "verified", gate: "tests" }],
      review: { node: "verified", gate: "review" },
    };
    const bounds = {
      enabled: true,
      riskMax: "low",
      confidenceMin: 0.9,
      changedFilesMax: 10,
      changedLinesMax: 300,
      approvedCiSources: ["github-actions"],
    };

    await writeFile(
      join(worktreePath, "result.ts"),
      "export const result = true;\n",
    );
    await git(worktreePath, "add", "--", "result.ts");
    await git(worktreePath, "commit", "-m", "candidate");
    const head = await git(worktreePath, "rev-parse", "HEAD");
    const seeded = await seedGraphRun(
      database.db,
      {
        schemaVersion: 1,
        name: "Autonomous completion",
        compat: { engine_min: "3.15.0" },
        autonomous_completion: declaration,
        nodes: [
          {
            type: "publish",
            id: "publish",
            ...(prBacked ? { pr: "draft" } : {}),
            transitions: { success: "ci" },
          },
          {
            type: "wait",
            id: "ci",
            timeout: 120,
            on: {
              kind: "ci",
              publication: "publish",
              transport: "pull",
              checks: ["build"],
              issuer: "github-actions",
            },
            transitions: {
              success: prBacked ? "await_pr" : "done",
              failure: "done",
              cancelled: "done",
              timeout: "done",
              stale: "done",
            },
          },
          ...(prBacked
            ? [
                {
                  type: "wait",
                  id: "await_pr",
                  timeout: 120,
                  on: { kind: "pr", publication: "publish" },
                  transitions: {
                    merged: "done",
                    closed: "done",
                    conflict: conflictCase ? "verified" : "done",
                    timeout: "done",
                    cancelled: "done",
                    stale: "done",
                  },
                  ...(conflictCase
                    ? {
                        rework: {
                          allowedTargets: ["verified"],
                          workspacePolicies: ["keep"],
                          maxLoops: 1,
                        },
                      }
                    : {}),
                },
              ]
            : []),
          {
            type: "cli",
            id: "verified",
            action: { command: "true" },
            pre_finish: {
              gates: [
                {
                  id: "tests",
                  kind: "command_check",
                  mode: "blocking",
                  command: "true",
                },
                {
                  id: "review",
                  kind: "ai_judgment",
                  mode: "blocking",
                  prompt: "Review",
                },
              ],
            },
            transitions: { success: "publish" },
          },
        ],
      },
      {
        flowRevision: true,
        repoPath,
        workspace: {
          worktreePath,
          parentRepoPath: repoPath,
          branch,
          baseBranch: "main",
        },
        run: {
          executionPolicy: {
            preset: "supervised",
            overrides: { autonomousCompletion: "evidence_gated" },
          },
          deliveryPolicySnapshot: {
            strategy: prBacked ? "pull_request" : "merge",
            trigger: "manual",
            push: "never",
            targetBranch: "main",
          },
        },
      },
    );
    const { runId, projectId, flowRevisionId, executorId, runtimeRoot } =
      seeded;

    onTestFinished(async () => {
      await Promise.all(
        [runtimeRoot, root].map((path) =>
          rm(path, { recursive: true, force: true }),
        ),
      );
    });

    await database.pool.query(
      `UPDATE projects SET repo_url=$1,autonomous_completion=$2,autonomous_completion_revision=1 WHERE id=$3`,
      [`https://${repoIdentity}.git`, bounds, projectId],
    );
    await database.pool.query(
      `UPDATE runs SET autonomous_completion_grant=$1,flow_publication_grant=$2,current_step_id='publish' WHERE id=$3`,
      [
        {
          flowRevisionId,
          projectRevision: 1,
          platformRevision: 1,
          bounds,
          declaration,
        },
        {
          repoIdentity,
          flowRevisionId,
          targetBranch: "main",
          branchTemplate: "feature/{task_key}-{slug}",
        },
        runId,
      ],
    );
    await database.pool.query(
      "UPDATE workspaces SET target_branch='main',base_commit=$2 WHERE run_id=$1",
      [runId, base],
    );
    await database.pool.query(
      `INSERT INTO platform_runtime_settings (id,default_runner_id,autonomous_completion_enabled,autonomous_completion_revision)
    VALUES ('singleton',$1,true,1) ON CONFLICT (id) DO UPDATE SET autonomous_completion_enabled=true, autonomous_completion_revision=1`,
      [executorId],
    );
    const verifiedAttempt = randomUUID();

    await database.pool.query(
      `INSERT INTO node_attempts(id,run_id,node_id,node_type,status,completion_git_anchor,finish_continuation)
    VALUES ($1,$2,'verified','cli','Succeeded',$3,'{"version":1,"targetNodeId":"publish","injectedVars":{},"sessionPolicy":null,"autoRetry":false}')`,
      [
        verifiedAttempt,
        runId,
        {
          head: scenario === "stale-review" ? "f".repeat(40) : head,
          base,
          state: "verified",
        },
      ],
    );
    await database.pool.query(
      `INSERT INTO gate_results(id,run_id,node_attempt_id,gate_id,kind,status,verdict)
    VALUES ($1,$2,$3,'tests','command_check','passed',NULL),($4,$2,$3,'review','ai_judgment','passed',$5)`,
      [
        randomUUID(),
        runId,
        verifiedAttempt,
        randomUUID(),
        { verdict: "pass", risk: "low", confidence: 0.9 },
      ],
    );
    let resolutions = 0;
    const { hosts, fake } = await fakeGraphHosts(database.db, runId, {
      text: '{"verdict":"pass","risk":"low","confidence":0.95}',
      onPrompt: async ({ envelope }) => {
        if (envelope.payload.prompt.includes("hit conflicts and is paused")) {
          resolutions += 1;
          await writeFile(
            join(worktreePath, "result.ts"),
            "export const result = 42;\n",
          );
          await git(worktreePath, "add", "--", "result.ts");
          await git(worktreePath, "commit", "--no-edit");
        }

        return { stopReason: "end_turn", meta: null };
      },
    });
    let remoteHeadSha: string | null = null;
    let newestCheckPending = false;

    fake.transport.workspacePublication = async (_handle, envelope) => {
      if (envelope.payload.action === "push") {
        remoteHeadSha = envelope.payload.expectedHead;
        if (conflictCase)
          await git(
            worktreePath,
            "push",
            "origin",
            `HEAD:${envelope.payload.headRef}`,
          );
      }
      if (envelope.payload.action === "open_pr") {
        const headSha = await git(worktreePath, "rev-parse", "HEAD");

        expect(prBacked).toBe(true);
        expect(envelope.fence.runId).toBe(runId);
        expect(envelope.payload).toMatchObject({
          repoIdentity,
          baseRef: "refs/heads/main",
          expectedHead: headSha,
          draft: true,
        });
        expect(remoteHeadSha).toBe(headSha);

        return {
          repoIdentity,
          headSha,
          remoteHeadSha,
          pullRequest: {
            url: `https://${repoIdentity}/pull/${prNumber}`,
            number: prNumber,
            reused: false,
          },
        };
      }
      if (envelope.payload.action !== "evidence")
        return {
          repoIdentity,
          headSha: conflictCase
            ? await git(worktreePath, "rev-parse", "HEAD")
            : head,
          remoteHeadSha,
        };

      return {
        repoIdentity,
        headSha: await git(worktreePath, "rev-parse", "HEAD"),
        remoteHeadSha,
        evidence: {
          baseSha: await git(repoPath, "rev-parse", "main"),
          clean: true,
          files: [
            {
              path: "result.ts",
              status: "A",
              additions: 1,
              deletions: 0,
              binary: false,
            },
          ],
        },
      };
    };
    const drive = () =>
      runFlow(runId, { db: database.db, runtimeRoot, executionHosts: hosts });

    await drive();
    const db = database.db as unknown as import("@/lib/execution-host/db").Db;
    const scan = () =>
      scanWaitPublications({
        db,
        projectId,
        provider: "github",
        remoteUrl: `https://${repoIdentity}.git`,
        deadline: Date.now() + 20_000,
        readPr: async (request) => {
          expect(request.prNumber).toBe(prNumber);

          return {
            kind: "state",
            state: conflictCase
              ? "open"
              : scenario === "closed-pr"
                ? "closed"
                : "merged",
            baseRef:
              scenario === "retargeted-pr"
                ? "refs/heads/other"
                : "refs/heads/main",
            headSha: scenario === "wrong-pr-head" ? "e".repeat(40) : head,
            mergeCommitSha: scenario === "closed-pr" ? null : mergeCommitSha,
            mergedAt:
              scenario === "closed-pr" ? null : new Date().toISOString(),
            hasConflicts: conflictCase,
          };
        },
        fetchPage: async (request) => {
          const path = new URL(String(request)).pathname;

          if (path.includes("/branches/"))
            return Response.json({ commit: { sha: head } });
          if (path.endsWith("/statuses")) return Response.json([]);

          return Response.json({
            check_runs: [
              {
                id: 1,
                name: "build",
                head_sha: head,
                status: newestCheckPending ? "queued" : "completed",
                started_at: new Date().toISOString(),
                conclusion: newestCheckPending ? null : "success",
                app: { slug: "github-actions" },
              },
            ],
          });
        },
      });
    const resume = async () => {
      expect(
        (
          await dispatchDomainEvents({
            db: database.db,
            consumers: [buildWaitResolver(() => database.db)],
          })
        ).failures,
      ).toBe(0);
      expect(
        (
          await promoteNextPending({
            db: database.db,
            runFlow: () => undefined,
          })
        ).promotedRunId,
      ).toBe(runId);
      if (scenario === "legacy-pr-observation") {
        await database.pool.query(
          "UPDATE run_publication_observations SET fact=fact-'baseRef' WHERE run_id=$1 AND kind='pr'",
          [runId],
        );
      }
      if (scenario === "superseded-ci") {
        newestCheckPending = true;
        await scan();
      }
      await drive();
    };

    const decisions = await import("@/lib/auto-promotion/decisions");
    const originalWriter = decisions.recordAutonomousDecision;
    const { MaisterError } = await import("@/lib/errors");
    const interrupt =
      scenario === "recover-merge"
        ? vi
            .spyOn(decisions, "recordAutonomousDecision")
            .mockImplementation(async (tx, decision) => {
              if (decision.phase === "observed")
                throw new MaisterError(
                  "CONFLICT",
                  "Injected interruption after Git effect",
                );

              return originalWriter(tx, decision);
            })
        : null;

    onTestFinished(() => {
      interrupt?.mockRestore();
    });
    await scan();
    await resume();

    if (interrupt) {
      const delivered = await git(repoPath, "rev-parse", "main");

      expect(await git(repoPath, "rev-parse", "main^2")).toBe(head);
      expect(
        (
          await database.pool.query("SELECT status FROM runs WHERE id=$1", [
            runId,
          ])
        ).rows,
      ).toEqual([{ status: "Review" }]);
      interrupt.mockRestore();
      await database.pool.query(
        "UPDATE workspaces SET promotion_claimed_at='2000-01-01T00:00:00Z' WHERE run_id=$1",
        [runId],
      );
      await database.pool.query(
        "UPDATE platform_runtime_settings SET autonomous_completion_enabled=false WHERE id='singleton'",
      );
      const { deliverRunIfAutoReady } =
        await import("@/lib/runs/auto-delivery");

      await deliverRunIfAutoReady(runId, db, undefined, hosts);
      expect(await git(repoPath, "rev-parse", "main")).toBe(delivered);
    }

    if (prBacked) {
      expect(
        (
          await database.pool.query("SELECT status FROM runs WHERE id=$1", [
            runId,
          ])
        ).rows,
      ).toEqual([{ status: "Waiting" }]);
      if (conflictCase) {
        await writeFile(
          join(repoPath, "result.ts"),
          "export const result = false;\n",
        );
        await git(repoPath, "add", "--", "result.ts");
        await git(repoPath, "commit", "-m", "Advance the base into conflict");
        await git(repoPath, "push", "origin", "main:main");
      } else if (scenario !== "closed-pr") {
        remoteHeadSha = null;
      }
      if (scenario === "merged-pr")
        await verifyPublicationScanLimits(projectId, runId, head);
      if (scenario === "retargeted-pr") {
        await runPrStateScanJob({
          db,
          projectId,
          getPrState: async () => ({
            kind: "state",
            state: "merged",
            headSha: head,
            baseRef: "refs/heads/other",
            mergeCommitSha,
            mergedAt: new Date().toISOString(),
            hasConflicts: false,
          }),
          fetchPage: async () => Response.json({}, { status: 404 }),
        });
        expect(
          (
            await database.pool.query(
              "SELECT pr_state FROM workspaces WHERE run_id=$1",
              [runId],
            )
          ).rows,
        ).toEqual([{ pr_state: "open" }]);
        expect(
          (
            await database.pool.query(
              "SELECT id FROM domain_events WHERE run_id=$1 AND kind='run.pr_merged'",
              [runId],
            )
          ).rowCount,
        ).toBe(0);
      } else await scan();
      if (scenario === "disabled-finalize-pr") {
        const settingsWriter = await database.pool.connect();

        try {
          await settingsWriter.query("BEGIN");
          const {
            rows: [{ pid }],
          } = await settingsWriter.query<{ pid: number }>(
            "SELECT pg_backend_pid() AS pid",
          );

          await settingsWriter.query(
            "UPDATE platform_runtime_settings SET autonomous_completion_enabled=false,autonomous_completion_revision=2 WHERE id='singleton'",
          );
          const finalizing = resume();

          try {
            await expect
              .poll(
                async () =>
                  (
                    await database.pool.query<{ blocked: boolean }>(
                      "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))) AS blocked",
                      [pid],
                    )
                  ).rows[0].blocked,
                { timeout: 15_000 },
              )
              .toBe(true);
          } finally {
            await settingsWriter.query("COMMIT");
            await finalizing;
          }
        } finally {
          settingsWriter.release();
        }
      } else await resume();
      if (conflictCase) {
        const handoff = await database.pool.query(
          `SELECT r.status,r.current_step_id,a.state AS assignment_state,a.execution_host_id,a.epoch,
             n.finish_continuation->'prConflict'->>'waitId' AS wait_ref,
             w.id AS wait_id,w.result->>'outcome' AS outcome
           FROM runs r
           JOIN execution_assignments a ON a.id=r.execution_assignment_id
           JOIN run_waits w ON w.run_id=r.id AND w.condition_kind='pr'
           JOIN node_attempts n ON n.id=w.node_attempt_id WHERE r.id=$1`,
          [runId],
        );

        expect(handoff.rows).toEqual([
          {
            status: "Review",
            current_step_id: "verified",
            assignment_state: "released",
            execution_host_id: expect.any(String),
            epoch: expect.any(Number),
            wait_ref: expect.any(String),
            wait_id: expect.any(String),
            outcome: "conflict",
          },
        ]);
        expect(handoff.rows[0].wait_ref).toBe(handoff.rows[0].wait_id);
        const published = await database.pool.query(
          "SELECT generation FROM run_publications WHERE run_id=$1",
          [runId],
        );

        expect(published.rows).toEqual([{ generation: 1 }]);
        const { runFlowPrConflictSweep } =
          await import("@/lib/runs/flow-pr-conflict");
        const sweep = () =>
          runFlowPrConflictSweep({ db, executionHosts: hosts });

        if (scenario === "held-conflict-pr") {
          await database.pool.query(
            "UPDATE platform_runtime_settings SET autonomous_completion_enabled=false,autonomous_completion_revision=2 WHERE id='singleton'",
          );
          await sweep();
          await sweep();
          expect(
            (
              await database.pool.query(
                "SELECT status,current_step_id FROM runs WHERE id=$1",
                [runId],
              )
            ).rows,
          ).toEqual([{ status: "Review", current_step_id: null }]);
          expect(
            (
              await database.pool.query(
                "SELECT reason,platform_revision FROM run_autonomous_decisions WHERE run_id=$1",
                [runId],
              )
            ).rows,
          ).toEqual([
            { reason: "pr_conflict_action_required", platform_revision: 2 },
          ]);
          expect(
            (
              await database.pool.query(
                "SELECT id FROM run_sync_attempts WHERE run_id=$1",
                [runId],
              )
            ).rows,
          ).toHaveLength(0);

          return;
        }
        await database.pool.query(
          "UPDATE runs SET flow_driver_token=$2,flow_driver_lease_expires_at=now()-interval '1 second' WHERE id=$1",
          [runId, randomUUID()],
        );
        // Give the first PR-wait admission a distinct interval so replacing its
        // assignment at the second admission cannot silently lose that time.
        await database.pool.query(
          `UPDATE run_waits SET opened_at=opened_at-interval '1 minute',
            resolved_at=resolved_at-interval '20 seconds',queued_at=queued_at-interval '20 seconds'
           WHERE id=$1`,
          [handoff.rows[0].wait_id],
        );
        await database.pool.query(
          "UPDATE runs SET started_at=started_at-interval '1 minute' WHERE id=$1",
          [runId],
        );
        const { loadRunTimings } = await import("@/lib/queries/run-timing");
        const readAdmissions = async () =>
          (await loadRunTimings(db, [runId])).get(runId)?.breakdown
            ?.admissionMs ?? 0;
        const firstAdmission = await readAdmissions();

        expect(firstAdmission).toBeGreaterThanOrEqual(20_000);
        const readSync = async () =>
          (
            await database.pool.query(
              "SELECT phase, mode, actor_type, pushed FROM run_sync_attempts WHERE run_id=$1",
              [runId],
            )
          ).rows;

        await Promise.all([sweep(), sweep()]);
        await vi.waitFor(
          async () => {
            expect(await readSync()).toEqual([
              {
                phase: "succeeded",
                mode: "agent",
                actor_type: "system",
                pushed: false,
              },
            ]);
          },
          { timeout: 15_000 },
        );
        await sweep();
        await sweep();
        const queued = await database.pool.query(
          "SELECT status FROM runs WHERE id=$1",
          [runId],
        );

        expect(queued.rows).toEqual([{ status: "Pending" }]);
        expect(
          (
            await promoteNextPending({
              db: database.db,
              runFlow: () => undefined,
            })
          ).promotedRunId,
        ).toBe(runId);
        await drive();
        expect(resolutions).toBe(1);
        expect(await readSync()).toHaveLength(1);
        expect(
          (
            await database.pool.query(
              `SELECT p.source_head,w.condition_kind,r.status,a.execution_host_id,a.epoch FROM run_publications p
           JOIN run_waits w ON w.publication_id=p.id JOIN runs r ON r.id=p.run_id
           JOIN execution_assignments a ON a.id=r.execution_assignment_id
           WHERE p.run_id=$1 AND p.generation=2 AND w.state='open'`,
              [runId],
            )
          ).rows,
        ).toEqual([
          {
            source_head: await git(worktreePath, "rev-parse", "HEAD"),
            condition_kind: "ci",
            status: "Waiting",
            execution_host_id: handoff.rows[0].execution_host_id,
            epoch: handoff.rows[0].epoch + 2,
          },
        ]);
        expect(await git(worktreePath, "rev-parse", "HEAD")).not.toBe(head);
        expect(await readAdmissions()).toBeGreaterThanOrEqual(firstAdmission);

        return;
      }
      const prResult = await database.pool.query<{ outcome: string }>(
        "SELECT result->>'outcome' AS outcome FROM run_waits WHERE run_id=$1 AND condition_kind='pr'",
        [runId],
      );

      expect(prResult.rows).toEqual([
        {
          outcome:
            scenario === "closed-pr"
              ? "closed"
              : scenario === "wrong-pr-head" || scenario === "retargeted-pr"
                ? "stale"
                : "merged",
        },
      ]);
    }

    const localDelivery = scenario === "green" || scenario === "recover-merge";
    const status =
      localDelivery || scenario === "merged-pr" ? "Done" : "Review";

    expect(
      (
        await database.pool.query("SELECT status FROM runs WHERE id=$1", [
          runId,
        ])
      ).rows,
    ).toEqual([{ status }]);
    expect(
      await git(repoPath, "rev-parse", localDelivery ? "main^2" : "main"),
    ).toBe(localDelivery ? head : base);
    expect(
      (
        await database.pool.query(
          "SELECT phase,reason FROM run_autonomous_decisions WHERE run_id=$1 ORDER BY created_at",
          [runId],
        )
      ).rows,
    ).toEqual(
      status === "Done"
        ? [
            { phase: "claimed", reason: "evidence_gated" },
            ...(scenario === "recover-merge"
              ? [{ phase: "claimed", reason: "reconcile_effect" }]
              : []),
            {
              phase: "observed",
              reason: prBacked ? "confirmed_merged_pr" : "evidence_gated",
            },
          ]
        : [
            {
              phase: "refused",
              reason:
                scenario === "disabled-finalize-pr"
                  ? "platform_disabled"
                  : prBacked || scenario === "superseded-ci"
                    ? "missing_required_evidence"
                    : "required_gate",
            },
          ],
    );
    const { getAutonomousCompletionCounts } =
      await import("@/lib/queries/autonomous-completion");
    const period = {
      since: new Date(Date.now() - 60_000),
      until: new Date(Date.now() + 60_000),
    };
    const counts = () =>
      getAutonomousCompletionCounts(db, [projectId], period, "all");

    expect(await counts()).toEqual({
      done: status === "Done" ? 1 : 0,
      failed: 0,
      reverted: 0,
    });

    if (scenario !== "green") return;
    const { recordAutonomousReversal } =
      await import("@/lib/auto-promotion/reversals");
    const observed = (
      await database.pool.query<{ id: string }>(
        "SELECT id FROM run_autonomous_decisions WHERE run_id=$1 AND phase='observed'",
        [runId],
      )
    ).rows[0];
    const delivered = await git(repoPath, "rev-parse", "main");

    await git(repoPath, "revert", "--no-edit", "-m", "1", delivered);
    const reverted = await git(repoPath, "rev-parse", "main");
    const reporter = randomUUID();

    await database.pool.query(
      "INSERT INTO users (id,email,role,account_status) VALUES ($1,$2,'admin','active')",
      [reporter, `${reporter}@example.test`],
    );
    const reversal = {
      runId,
      projectId,
      decisionId: observed.id,
      reporterId: reporter,
      revertSha: reverted,
    };
    const verifyWith =
      (actorType: "Bot" | "User"): typeof fetch =>
      async (request) => {
        const path = new URL(String(request)).pathname;

        if (path.includes("/branches/"))
          return Response.json({ commit: { sha: reverted } });
        if (path.startsWith("/repos/example/project/commits/"))
          return Response.json([{ number: 19 }]);

        return Response.json({
          merged: true,
          merged_at: new Date().toISOString(),
          merge_commit_sha: reverted,
          base: { ref: "main", repo: { full_name: "example/project" } },
          merged_by: {
            id: 701,
            login: actorType === "User" ? "reviewer" : "revert-bot",
            type: actorType,
          },
        });
      };
    const oldToken = process.env.GH_TOKEN;

    process.env.GH_TOKEN = "test-token";
    onTestFinished(() => {
      if (oldToken === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = oldToken;
    });

    await expect(
      recordAutonomousReversal(db, reversal, verifyWith("Bot")),
    ).rejects.toMatchObject({
      details: { reason: "autonomy_reversal_unverified" },
    });
    const first = await recordAutonomousReversal(
      db,
      reversal,
      verifyWith("User"),
    );

    expect(first.created).toBe(true);
    expect(
      await recordAutonomousReversal(db, reversal, verifyWith("User")),
    ).toEqual({ ...first, created: false });
    expect(await counts()).toEqual({ done: 1, failed: 0, reverted: 1 });
  },
);

it("B01 replays a retained publication when the original delivery lost its acknowledgement", async () => {
  const { runFlow } = await import("@/lib/flows/runner");
  const { runId, projectId, flowRevisionId, runtimeRoot, worktreePath } =
    await seedGraphRun(
      database.db,
      {
        schemaVersion: 1,
        name: "Publication receipt recovery",
        compat: { engine_min: "3.14.0" },
        nodes: [
          { type: "publish", id: "publish", transitions: { success: "done" } },
        ],
      },
      { flowRevision: true },
    );

  onTestFinished(async () => {
    await Promise.all(
      [runtimeRoot, worktreePath].map((path) =>
        rm(path, { recursive: true, force: true }),
      ),
    );
  });
  await database.pool.query("UPDATE projects SET repo_url=$1 WHERE id=$2", [
    `https://${repoIdentity}.git`,
    projectId,
  ]);
  const { hosts, fake } = await fakeGraphHosts(database.db, runId);
  const attemptId = randomUUID();
  const operationKey = createHash("sha256")
    .update(`flow-publication:${attemptId}`)
    .digest("hex");
  const {
    rows: [run],
  } = await database.pool.query<{
    execution_assignment_id: string;
    flow_revision: string;
  }>(
    `UPDATE runs r SET
    current_step_id='publish', flow_publication_grant=jsonb_build_object('repoIdentity',$1::text,'flowRevisionId',$2::text,
      'targetBranch',p.main_branch,'branchTemplate',p.public_branch_template)
    FROM projects p WHERE p.id=r.project_id AND r.id=$3 RETURNING r.execution_assignment_id,r.flow_revision`,
    [repoIdentity, flowRevisionId, runId],
  );
  const {
    rows: [workspace],
  } = await database.pool.query<{ id: string }>(
    `UPDATE workspaces SET lifecycle_operation_state='claiming',
    lifecycle_operation_attempt_id=$2,lifecycle_operation_claimed_at=statement_timestamp(),lifecycle_operation_name='exportBranch',
    lifecycle_operation_expected_run_status='Running',lifecycle_operation_lease_expires_at=statement_timestamp()+interval '30 seconds'
    WHERE run_id=$1 RETURNING id`,
    [runId, operationKey],
  );

  await database.pool.query(
    `INSERT INTO node_attempts (id,run_id,node_id,node_type,status,execution_assignment_id)
    VALUES ($1,$2,'publish','publish','Running',$3)`,
    [attemptId, runId, run.execution_assignment_id],
  );
  await database.pool.query(
    `INSERT INTO run_publications (id,run_id,project_id,node_attempt_id,workspace_id,
    operation_key,flow_revision,assignment_id,remote_name,repo_identity,head_ref,base_ref,source_head,generation,pr_mode,phase)
    VALUES ($1,$2,$3,$4,$5,$1,$6,$7,'origin',$8,'refs/heads/run/candidate','refs/heads/main',$9,1,'none','claimed')`,
    [
      operationKey,
      runId,
      projectId,
      attemptId,
      workspace.id,
      run.flow_revision,
      run.execution_assignment_id,
      repoIdentity,
      head,
    ],
  );
  const observeExistingRef = vi.fn(async () => ({
    repoIdentity,
    headSha: head,
    remoteHeadSha: head,
  }));

  fake.transport.workspacePublication = observeExistingRef;

  const { claimLifecycleOperation } =
    await import("@/lib/workbench-lifecycle/service");

  await expect(
    claimLifecycleOperation({
      database: database.db,
      runId,
      workspaceId: workspace.id,
      operation: "exportBranch",
      expectedRunStatus: "Running",
      actorUserId: "operator-contender",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT", details: { reason: "busy" } });
  expect(observeExistingRef).not.toHaveBeenCalled();
  await runFlow(runId, { db: database.db, runtimeRoot, executionHosts: hosts });

  expect(observeExistingRef).toHaveBeenCalledTimes(1);
  expect(
    (
      await database.pool.query(
        `SELECT id,phase,observed_head FROM run_publications WHERE run_id=$1`,
        [runId],
      )
    ).rows,
  ).toEqual([{ id: operationKey, phase: "observed", observed_head: head }]);
  expect(
    (
      await database.pool.query(
        `SELECT id,status FROM node_attempts WHERE run_id=$1 AND node_id='publish'`,
        [runId],
      )
    ).rows,
  ).toEqual([{ id: attemptId, status: "Succeeded" }]);
});

it("B01 refuses a graph publication without retained launch authority", async () => {
  const { runFlow } = await import("@/lib/flows/runner");
  const { runId, projectId, runtimeRoot, worktreePath } = await seedGraphRun(
    database.db,
    {
      schemaVersion: 1,
      name: "Publication without grant",
      compat: { engine_min: "3.14.0" },
      nodes: [
        { type: "publish", id: "publish", transitions: { success: "done" } },
      ],
    },
  );

  await database.pool.query("UPDATE projects SET repo_url=$1 WHERE id=$2", [
    `https://${repoIdentity}.git`,
    projectId,
  ]);

  onTestFinished(async () => {
    await Promise.all(
      [runtimeRoot, worktreePath].map((path) =>
        rm(path, { recursive: true, force: true }),
      ),
    );
  });

  const { hosts, fake } = await fakeGraphHosts(database.db, runId);
  const actions: string[] = [];

  fake.transport.workspacePublication = async (_handle, envelope) => {
    actions.push(envelope.payload.action);

    return { repoIdentity, headSha: head, remoteHeadSha: head };
  };
  await runFlow(runId, { db: database.db, runtimeRoot, executionHosts: hosts });

  expect(actions).toEqual([]);
  expect(
    (
      await database.pool.query(
        "SELECT 1 FROM run_publications WHERE run_id=$1",
        [runId],
      )
    ).rows,
  ).toEqual([]);
  expect(
    (await database.pool.query("SELECT status FROM runs WHERE id=$1", [runId]))
      .rows,
  ).toEqual([{ status: "Failed" }]);
});

it.each(["pull", "push"] as const)(
  "B02 drives publication and %s CI through graph and admission",
  async (transport) => {
    const { runFlow } = await import("@/lib/flows/runner");
    const { promoteNextPending } = await import("@/lib/scheduler");
    const expectedPushIssuer = randomUUID();
    const seeded = await seedGraphRun(
      database.db,
      {
        schemaVersion: 1,
        name: "Publication CI",
        compat: { engine_min: "3.14.0" },
        nodes: [
          { type: "publish", id: "publish", transitions: { success: "ci" } },
          {
            type: "wait",
            id: "ci",
            timeout: 120,
            on: {
              kind: "ci",
              publication: "publish",
              transport,
              checks: ["build"],
              issuer:
                transport === "push" ? expectedPushIssuer : "github-actions",
              ...(transport === "push" ? { name: "build" } : {}),
            },
            transitions: {
              success: "done",
              failure: "done",
              cancelled: "done",
              timeout: "done",
              stale: "done",
            },
          },
        ],
      },
      { flowRevision: true },
    );
    const { runId, projectId, flowRevisionId, runtimeRoot, worktreePath } =
      seeded;

    await database.pool.query("UPDATE projects SET repo_url=$1 WHERE id=$2", [
      `https://${repoIdentity}.git`,
      projectId,
    ]);
    await database.pool.query(
      `UPDATE runs r SET flow_publication_grant=jsonb_build_object(
    'repoIdentity',$1::text,'flowRevisionId',$2::text,'targetBranch',p.main_branch,'branchTemplate',p.public_branch_template
  ) FROM projects p WHERE p.id=r.project_id AND r.id=$3`,
      [repoIdentity, flowRevisionId, runId],
    );

    onTestFinished(async () => {
      await Promise.all(
        [runtimeRoot, worktreePath].map((path) =>
          rm(path, { recursive: true, force: true }),
        ),
      );
    });

    const { hosts, fake } = await fakeGraphHosts(database.db, runId);
    let remoteHeadSha: string | null = null;
    let earlyReceipt: string | undefined;
    let rejectedReceipt:
      Awaited<ReturnType<typeof recordWaitSignal>> | undefined;

    fake.transport.workspacePublication = async (_handle, envelope) => {
      if (envelope.payload.action === "push") {
        remoteHeadSha = envelope.payload.expectedHead;
        if (transport === "push") {
          const { claimLifecycleOperation } =
            await import("@/lib/workbench-lifecycle/service");
          const {
            rows: [workspace],
          } = await database.pool.query<{ id: string }>(
            "SELECT id FROM workspaces WHERE run_id=$1",
            [runId],
          );

          await expect(
            claimLifecycleOperation({
              database:
                database.db as unknown as import("@/lib/execution-host/db").Db,
              runId,
              workspaceId: workspace.id,
              operation: "sync",
              expectedRunStatus: "Running",
            }),
          ).rejects.toMatchObject({
            code: "CONFLICT",
            details: { reason: "busy" },
          });
          const { prefix, hash } = generateToken();
          const {
            rows: [token],
          } = await database.pool.query<{ id: string }>(
            `INSERT INTO project_tokens (id,project_id,name,prefix,token_hash,scopes) VALUES (gen_random_uuid()::text,$1,'ci',$2,$3,'["waits:signal"]') RETURNING id`,
            [projectId, prefix, hash],
          );
          const {
            rows: [reservation],
          } = await database.pool.query<{
            id: string;
            node_attempt_id: string | null;
            phase: string;
          }>(
            `SELECT w.id,w.node_attempt_id,p.phase FROM run_waits w JOIN run_publications p ON p.id=w.publication_id
            WHERE w.run_id=$1 AND w.state='reserved'`,
            [runId],
          );

          expect(reservation).toMatchObject({
            node_attempt_id: null,
            phase: "claimed",
          });
          const signal = { name: "build", outcome: "success", headSha: head };

          rejectedReceipt = await recordWaitSignal(database.db, {
            runId,
            projectId,
            waitId: reservation.id,
            actor: { kind: "project_token", id: token.id },
            idempotencyKey: "wrong-ci-token",
            signal,
          });

          const approved = generateToken();

          await database.pool.query(
            `INSERT INTO project_tokens (id,project_id,name,prefix,token_hash,scopes)
             VALUES ($1,$2,'approved CI',$3,$4,'["waits:signal"]')`,
            [expectedPushIssuer, projectId, approved.prefix, approved.hash],
          );
          const receipt = await recordWaitSignal(database.db, {
            runId,
            projectId,
            waitId: reservation.id,
            actor: { kind: "project_token", id: expectedPushIssuer },
            idempotencyKey: "run-1",
            signal: { name: "build", outcome: "success", headSha: head },
          });

          expect(receipt).toMatchObject({
            disposition: "accepted",
            application: "pending",
          });
          earlyReceipt = receipt.waitId;
          expect(
            (
              await database.pool.query(
                "SELECT state,result FROM run_waits WHERE id=$1",
                [earlyReceipt],
              )
            ).rows,
          ).toEqual([{ state: "reserved", result: null }]);
        }
      }

      return { repoIdentity, headSha: head, remoteHeadSha };
    };
    const drive = () =>
      runFlow(runId, { db: database.db, runtimeRoot, executionHosts: hosts });

    await drive();
    const {
      rows: [wait],
    } = await database.pool.query<{ id: string; head_ref: string }>(
      `SELECT run_waits.id,run_publications.head_ref FROM run_waits
      JOIN run_publications ON run_publications.id=run_waits.publication_id WHERE run_waits.run_id=$1 AND run_waits.state='open'`,
      [runId],
    );

    expect(wait).toBeDefined();

    if (transport === "push") {
      expect(wait.id).toBe(earlyReceipt);
      expect(rejectedReceipt).toMatchObject({
        disposition: "rejected",
        application: "not_applied",
        reason: "wait_signal_issuer",
      });
    }

    if (transport === "push") {
      // A previous scheduler read observed this head before the delivery existed.
      const { recordPublicationObservation } =
        await import("@/lib/waits/publication-observations");
      const {
        rows: [row],
      } = await database.pool.query<{ publication_id: string }>(
        "SELECT publication_id FROM run_waits WHERE id=$1",
        [wait.id],
      );

      await recordPublicationObservation(
        database.db as unknown as import("@/lib/execution-host/db").Db,
        {
          publicationId: row.publication_id,
          waitId: wait.id,
          kind: "ref",
          headSha: head,
          fact: {},
        },
      );
      await dispatchDomainEvents({
        db: database.db,
        consumers: [buildWaitResolver(() => database.db)],
      });
      expect(
        (
          await database.pool.query("SELECT state FROM run_waits WHERE id=$1", [
            wait.id,
          ])
        ).rows,
      ).toEqual([{ state: "open" }]);
    }
    const seen: string[] = [];
    const scan = async (startedAt: string) =>
      scanWaitPublications({
        db: database.db as unknown as import("@/lib/execution-host/db").Db,
        projectId,
        provider: "github",
        remoteUrl: `https://${repoIdentity}.git`,
        deadline: Date.now() + 20_000,
        fetchPage: async (request) => {
          const url = new URL(String(request));

        seen.push(url.pathname);
        if (url.pathname.includes("/branches/"))
          return Response.json({ commit: { sha: head } });
        if (url.pathname.endsWith("/statuses")) return Response.json([]);

          return Response.json({
            check_runs: [
              {
                id: 1,
                name: "build",
                head_sha: head,
                status: "completed",
                conclusion: "success",
                started_at: startedAt,
                app: { slug: "github-actions" },
              },
            ],
          });
        },
      });
    if (transport === "pull") {
      await scan("2020-01-01T00:00:00.000Z");
      await dispatchDomainEvents({
        db: database.db,
        consumers: [buildWaitResolver(() => database.db)],
      });
      expect(
        (
          await database.pool.query("SELECT state FROM run_waits WHERE id=$1", [
            wait.id,
          ])
        ).rows,
      ).toEqual([{ state: "open" }]);
      seen.length = 0;
    }
    await scan(new Date().toISOString());
    const { failures } = await dispatchDomainEvents({
      db: database.db,
      consumers: [buildWaitResolver(() => database.db)],
    });

    expect(failures).toBe(0);
    expect(seen.some((path) => path.endsWith("/check-runs"))).toBe(
      transport === "pull",
    );
    expect(
      (await promoteNextPending({ db: database.db, runFlow: () => undefined }))
        .promotedRunId,
    ).toBe(runId);
    await drive();

    const evidence = await database.pool.query(
      `SELECT r.status,w.result->>'outcome' AS outcome,w.result->>'source' AS source
      FROM run_waits w JOIN runs r ON r.id=w.run_id WHERE w.id=$1`,
      [wait.id],
    );

    expect(evidence.rows).toEqual([
      {
        status: "Review",
        outcome: "success",
        source: transport === "pull" ? "provider" : "signal",
      },
    ]);
  },
);
