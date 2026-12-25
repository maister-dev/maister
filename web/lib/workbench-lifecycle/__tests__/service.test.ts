import { describe, expect, it, vi } from "vitest";

import { MaisterError } from "@/lib/errors";
import {
  createFakeExecutionHost,
  memoryExecutionHosts,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import {
  archiveWorkbench,
  discardWorkbench,
  dropWorkbench,
  exportWorkbenchBranch,
  snapshotWorkbenchCommit,
  stopFlowWorkbench,
  stopThenArchive,
  stopThenDrop,
  stopWorkbenchRun,
  type LifecycleContext,
  type WorkbenchLifecycleDeps,
} from "@/lib/workbench-lifecycle/service";
import { GitPushRejectedError } from "@/lib/worktree";

function context(over: Partial<LifecycleContext> = {}): LifecycleContext {
  return {
    project: {
      id: "project-1",
      mainBranch: "main",
    },
    run: {
      id: "run-1",
      projectId: "project-1",
      taskId: null,
      runKind: "flow",
      status: "Review",
      currentStepId: "implement",
    },
    workspace: {
      id: "workspace-1",
      runId: "run-1",
      projectId: "project-1",
      branch: "maister/run-1",
      worktreePath: "/tmp/maister/worktrees/run-1",
      parentRepoPath: "/tmp/repo",
      removedAt: null,
      archivedBranch: null,
      archivedAt: null,
      baseBranch: "main",
      baseCommit: "abc1234",
    },
    ...over,
  };
}

// ADR-166: the deps address a DB-less fake local host; `fake` is the one the
// most recent `deps()` built (sessions seeded per case, teardowns asserted on
// its recorded calls).
let fake: FakeExecutionHost;

function seedLive(sessionId: string, runId: string, acpSessionId?: string) {
  fake.sessions.set(sessionId, {
    sessionId,
    runId,
    stepId: "implement",
    acpSessionId: acpSessionId ?? `acp-${sessionId}`,
    executionWorkspaceId: "ws-1",
    assignmentEpoch: 1,
    createdByCommandId: "seed",
    status: "live",
  });
}

function deleted(): string[] {
  return fake.callsOf("deleteSession").map((call) => call.args[0] as string);
}

function deps(ctx: LifecycleContext): WorkbenchLifecycleDeps {
  fake = createFakeExecutionHost();

  return {
    // ADR-181 D2: the binding returns the authenticated user (the viewer).
    requireActiveSession: vi.fn(async () => ({ id: "user-1" })),
    loadContext: vi.fn(async () => ctx),
    authorize: vi.fn(async () => undefined),
    executionHosts: memoryExecutionHosts(fake),
    markStoppedAndCloseAssignments: vi.fn(async () => undefined),
    promoteNextPending: vi.fn(async () => undefined),
    finalizeAgentRun: vi.fn(async () => ({ finalized: true })),
    cleanupAgentMaterializations: vi.fn(async () => undefined),
    stopScratchWorkbench: vi.fn(async () => ({
      runStatus: "Review" as const,
      supervisorStopped: false,
    })),
    assertWorkspaceRemovalAllowed: vi.fn(async () => undefined),
    preserveWorktree: vi.fn(async () => ({
      ok: true,
      archivedBranch: "maister/archive/run-1",
      archivedAt: new Date("2026-06-09T08:00:00.000Z"),
      snapshotted: true,
    })),
    recordArchive: vi.fn(async () => undefined),
    recordDrop: vi.fn(async () => undefined),
    worktreeExists: vi.fn(async () => true),
    removeOwnedWorktree: vi.fn(async () => undefined),
    worktreesRoot: vi.fn(() => "/tmp/maister/worktrees"),
    statusPorcelain: vi.fn(async () => ""),
    snapshotDirtyWorktree: vi.fn(async () => false),
    pushBranch: vi.fn(async () => undefined),
    branchUpstream: vi.fn(async () => null),
    recordPublished: vi.fn(async () => undefined),
    claimLifecycleOperation: vi.fn(async () => ({
      attemptId: "lifecycle-attempt-1",
      leaseExpiresAt: new Date("2026-06-09T08:05:00.000Z"),
    })),
    renewLifecycleOperationLease: vi.fn(async () => ({
      attemptId: "lifecycle-attempt-1",
      leaseExpiresAt: new Date("2026-06-09T08:05:00.000Z"),
    })),
    finalizeLifecycleOperation: vi.fn(async () => undefined),
    listRemotes: vi.fn(async () => ["origin"]),
    headCommit: vi.fn(async () => "abc1234"),
    localBranchHead: vi.fn(async () => null),
    remoteBranchHead: vi.fn(async () => null),
    createBranchAtHead: vi.fn(async () => undefined),
    cascadeOrchestratorIfNeeded: vi.fn(async () => undefined),
  };
}

describe("workbench lifecycle service", () => {
  it("archive refuses live flow workbenches before preserving", async () => {
    const d = deps(context({ run: { ...context().run, status: "Running" } }));

    await expect(archiveWorkbench("run-1", { deps: d })).rejects.toThrow(
      MaisterError,
    );

    expect(d.preserveWorktree).not.toHaveBeenCalled();
    expect(d.recordArchive).not.toHaveBeenCalled();
  });

  it("archive persists preservation before removing the worktree", async () => {
    const d = deps(context());

    const result = await archiveWorkbench("run-1", { deps: d });

    expect(result).toMatchObject({
      ok: true,
      archived: true,
      archivedBranch: "maister/archive/run-1",
      snapshotted: true,
    });
    expect(d.preserveWorktree).toHaveBeenCalledWith({
      worktreePath: "/tmp/maister/worktrees/run-1",
      parentRepoPath: "/tmp/repo",
      branch: "maister/run-1",
      baseRef: "abc1234",
      runId: "run-1",
      // ADR-181 D17: MAISTER_GC_ARCHIVE_PUSH unset in this suite → local only.
      archivePush: false,
    });
    expect(d.claimLifecycleOperation).toHaveBeenCalledWith({
      runId: "run-1",
      workspaceId: "workspace-1",
      operation: "archive",
      expectedRunStatus: "Review",
      actorUserId: "user-1",
    });
    expect(d.recordArchive).toHaveBeenCalledWith({
      workspaceId: "workspace-1",
      attemptId: "lifecycle-attempt-1",
      archivedBranch: "maister/archive/run-1",
      archivedAt: new Date("2026-06-09T08:00:00.000Z"),
      archivedCommit: null,
      preservationOutcome: "snapshot_created",
    });
    expect(d.removeOwnedWorktree).toHaveBeenCalledWith({
      projectRepoPath: "/tmp/repo",
      worktreePath: "/tmp/maister/worktrees/run-1",
      allowedRoot: "/tmp/maister/worktrees",
      force: true,
    });
    expect(d.recordDrop).toHaveBeenCalledWith(
      expect.objectContaining({
        attemptId: "lifecycle-attempt-1",
        removalKind: "archive",
        preservationOutcome: "snapshot_created",
      }),
    );
  });

  it("archive refuses to mutate DB state when preservation fails", async () => {
    const d = deps(context());

    vi.mocked(d.preserveWorktree).mockResolvedValueOnce({ ok: false });

    await expect(archiveWorkbench("run-1", { deps: d })).rejects.toThrow(
      /could not preserve worktree/,
    );

    expect(d.recordArchive).not.toHaveBeenCalled();
    expect(d.finalizeLifecycleOperation).toHaveBeenCalledWith({
      workspaceId: "workspace-1",
      attemptId: "lifecycle-attempt-1",
      state: "failed",
    });
  });

  it("drop preserves before removing and records removal after remove succeeds", async () => {
    const order: string[] = [];
    const d = deps(context());

    vi.mocked(d.claimLifecycleOperation).mockImplementationOnce(async () => {
      order.push("claim");

      return { attemptId: "lifecycle-attempt-1" };
    });
    vi.mocked(d.preserveWorktree).mockImplementationOnce(async () => {
      order.push("preserve");

      return {
        ok: true,
        archivedBranch: "maister/archive/run-1",
        archivedAt: new Date("2026-06-09T08:00:00.000Z"),
      };
    });
    vi.mocked(d.removeOwnedWorktree).mockImplementationOnce(async () => {
      order.push("remove");
    });
    vi.mocked(d.recordDrop).mockImplementationOnce(async () => {
      order.push("record");
    });
    vi.mocked(d.renewLifecycleOperationLease).mockImplementationOnce(
      async () => {
        order.push("renew");

        return { attemptId: "lifecycle-attempt-1" };
      },
    );

    const result = await dropWorkbench("run-1", { deps: d });

    expect(result).toMatchObject({
      ok: true,
      runStatus: "Abandoned",
      workspaceRemoved: true,
    });
    expect(order).toEqual(["claim", "preserve", "renew", "remove", "record"]);
    expect(d.recordDrop).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-1",
        runKind: "flow",
        workspaceId: "workspace-1",
        expectedRunStatus: "Review",
        nextRunStatus: "Abandoned",
      }),
    );
    expect(d.removeOwnedWorktree).toHaveBeenCalledWith({
      projectRepoPath: "/tmp/repo",
      worktreePath: "/tmp/maister/worktrees/run-1",
      allowedRoot: "/tmp/maister/worktrees",
      force: true,
    });
  });

  it("discard uses the same fenced removal protocol while retaining discard intent", async () => {
    const d = deps(context({ run: { ...context().run, status: "Crashed" } }));

    const result = await discardWorkbench("run-1", { deps: d });

    expect(result).toMatchObject({
      ok: true,
      operation: "discard",
      runStatus: "Abandoned",
      workspaceRemoved: true,
    });
    expect(d.claimLifecycleOperation).toHaveBeenCalledWith({
      runId: "run-1",
      workspaceId: "workspace-1",
      operation: "discard",
      expectedRunStatus: "Crashed",
      actorUserId: "user-1",
    });
    expect(d.recordDrop).toHaveBeenCalledWith(
      expect.objectContaining({
        removalKind: "discard",
        nextRunStatus: "Abandoned",
      }),
    );
  });

  it("finalizes a retried drop after the worktree was removed before DB finalization", async () => {
    const recovered = context({
      workspace: {
        ...context().workspace!,
        archivedAt: new Date("2026-06-09T08:00:00.000Z"),
        archivedBranch: "maister/archive/run-1",
        archivedCommit: "f00dbabe",
        preservationOutcome: "snapshot_created",
      },
    });
    const d = deps(recovered);

    vi.mocked(d.worktreeExists).mockResolvedValueOnce(false);

    const result = await dropWorkbench("run-1", { deps: d });

    expect(result).toMatchObject({
      ok: true,
      runStatus: "Abandoned",
      workspaceRemoved: true,
      idempotent: false,
      preservationOutcome: "snapshot_created",
    });
    expect(d.preserveWorktree).not.toHaveBeenCalled();
    expect(d.removeOwnedWorktree).not.toHaveBeenCalled();
    expect(d.recordArchive).not.toHaveBeenCalled();
    expect(d.recordDrop).toHaveBeenCalledWith(
      expect.objectContaining({
        archivedBranch: "maister/archive/run-1",
        archivedCommit: "f00dbabe",
        preservationOutcome: "snapshot_created",
        removalKind: "drop",
      }),
    );
  });

  it("finalizes a retried archive without changing the historical run status", async () => {
    const recovered = context({
      workspace: {
        ...context().workspace!,
        archivedAt: new Date("2026-06-09T08:00:00.000Z"),
        archivedBranch: null,
        archivedCommit: null,
        preservationOutcome: "not_needed",
      },
    });
    const d = deps(recovered);

    vi.mocked(d.worktreeExists).mockResolvedValueOnce(false);

    const result = await archiveWorkbench("run-1", { deps: d });

    expect(result).toMatchObject({
      ok: true,
      runStatus: "Review",
      workspaceRemoved: true,
      preservationOutcome: "not_needed",
    });
    expect(d.preserveWorktree).not.toHaveBeenCalled();
    expect(d.removeOwnedWorktree).not.toHaveBeenCalled();
    expect(d.recordDrop).toHaveBeenCalledWith(
      expect.objectContaining({
        nextRunStatus: null,
        removalKind: "archive",
      }),
    );
  });

  it("refuses to finalize a missing worktree without durable preservation evidence", async () => {
    const d = deps(context());

    vi.mocked(d.worktreeExists).mockResolvedValueOnce(false);

    await expect(dropWorkbench("run-1", { deps: d })).rejects.toMatchObject({
      code: "CONFLICT",
    });

    expect(d.preserveWorktree).not.toHaveBeenCalled();
    expect(d.removeOwnedWorktree).not.toHaveBeenCalled();
    expect(d.recordDrop).not.toHaveBeenCalled();
  });

  it("refuses shared writable agent workspace removal while an actionable sibling remains", async () => {
    const shared = context({
      run: {
        ...context().run,
        runKind: "agent",
        workspaceMode: "shared",
        agentWorkspace: "worktree",
        rootRunId: "root-run-1",
      },
    });
    const d = deps(shared);

    vi.mocked(d.assertWorkspaceRemovalAllowed).mockRejectedValueOnce(
      new MaisterError(
        "CONFLICT",
        "shared workspace has 1 actionable sibling run(s)",
      ),
    );

    await expect(dropWorkbench("run-1", { deps: d })).rejects.toMatchObject({
      code: "CONFLICT",
    });

    expect(d.assertWorkspaceRemovalAllowed).toHaveBeenCalledWith({
      run: shared.run,
      workspace: shared.workspace,
    });
    expect(d.removeOwnedWorktree).not.toHaveBeenCalled();
    expect(d.finalizeLifecycleOperation).toHaveBeenCalledWith({
      workspaceId: "workspace-1",
      attemptId: "lifecycle-attempt-1",
      state: "failed",
    });
  });

  it("export refuses dirty worktrees unless snapshot is explicit", async () => {
    const d = deps(context());

    vi.mocked(d.statusPorcelain).mockResolvedValueOnce(" M file.ts\n");

    await expect(
      exportWorkbenchBranch("run-1", {
        remote: "origin",
        snapshotDirty: false,
        commitMessage: null,
        deps: d,
      }),
    ).rejects.toThrow(/dirty worktree/);

    expect(d.snapshotDirtyWorktree).not.toHaveBeenCalled();
    expect(d.pushBranch).not.toHaveBeenCalled();
    expect(d.claimLifecycleOperation).not.toHaveBeenCalled();
  });

  it("export validates commit message before claiming dirty work", async () => {
    const d = deps(context());

    vi.mocked(d.statusPorcelain).mockResolvedValueOnce(" M file.ts\n");

    await expect(
      exportWorkbenchBranch("run-1", {
        remote: "origin",
        snapshotDirty: true,
        commitMessage: "   ",
        deps: d,
      }),
    ).rejects.toThrow(/commitMessage is required/);

    expect(d.claimLifecycleOperation).not.toHaveBeenCalled();
    expect(d.snapshotDirtyWorktree).not.toHaveBeenCalled();
    expect(d.pushBranch).not.toHaveBeenCalled();
  });

  it("export refuses missing remotes before status checks and lifecycle claims", async () => {
    const d = deps(context());

    vi.mocked(d.listRemotes).mockResolvedValueOnce(["backup"]);

    await expect(
      exportWorkbenchBranch("run-1", {
        remote: "origin",
        snapshotDirty: false,
        commitMessage: null,
        deps: d,
      }),
    ).rejects.toThrow(/remote does not exist/);

    expect(d.statusPorcelain).not.toHaveBeenCalled();
    expect(d.claimLifecycleOperation).not.toHaveBeenCalled();
    expect(d.pushBranch).not.toHaveBeenCalled();
  });

  // ADR-181 D4: the run branch is published under the PUBLIC name the project
  // template renders from the task, with an upstream set; the lease (read
  // before the push) is only sent on a forced publish.
  const taskContext = () =>
    context({
      project: { id: "project-1", mainBranch: "main", taskKey: "ABC" },
      task: { number: 7, title: "Fix it" },
    });

  it("export snapshots dirty work before pushing when explicitly requested", async () => {
    const d = deps(taskContext());

    vi.mocked(d.statusPorcelain).mockResolvedValueOnce("?? file.ts\n");
    vi.mocked(d.snapshotDirtyWorktree).mockResolvedValueOnce(true);

    const result = await exportWorkbenchBranch("run-1", {
      remote: "origin",
      snapshotDirty: true,
      commitMessage: "maister: hand off run-1",
      deps: d,
    });

    expect(d.snapshotDirtyWorktree).toHaveBeenCalledWith({
      worktreePath: "/tmp/maister/worktrees/run-1",
      commitMessage: "maister: hand off run-1",
    });
    expect(d.pushBranch).toHaveBeenCalledWith({
      projectRepoPath: "/tmp/repo",
      remote: "origin",
      branch: "maister/run-1",
      remoteBranch: "feature/ABC-7-fix-it",
      setUpstream: true,
      force: undefined,
    });
    expect(d.recordPublished).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "workspace-1",
        remote: "origin",
        branch: "feature/ABC-7-fix-it",
        fence: { kind: "lifecycle", attemptId: "lifecycle-attempt-1" },
      }),
    );
    expect(d.claimLifecycleOperation).toHaveBeenCalledWith({
      runId: "run-1",
      workspaceId: "workspace-1",
      operation: "exportBranch",
      expectedRunStatus: "Review",
      actorUserId: "user-1",
    });
    expect(d.finalizeLifecycleOperation).toHaveBeenCalledWith({
      workspaceId: "workspace-1",
      attemptId: "lifecycle-attempt-1",
      state: "done",
    });
    expect(result).toMatchObject({
      ok: true,
      branch: "maister/run-1",
      remote: "origin",
      pushedRef: "origin/feature/ABC-7-fix-it",
      publishedBranch: "feature/ABC-7-fix-it",
      publishedRemote: "origin",
      publishedRef: "origin/feature/ABC-7-fix-it",
      nameSource: "template",
      snapshotCreated: true,
      checkoutCommands: [
        "git -C /tmp/repo fetch origin feature/ABC-7-fix-it",
        "git -C /tmp/repo switch --track origin/feature/ABC-7-fix-it",
      ],
    });
  });

  // ADR-181 D4: the operator confirmed one head; the lease is that head, never
  // the one the retry re-reads (which may be someone else's newer work).
  it("export leases exactly the confirmed head on a forced push, not the one it re-reads", async () => {
    const d = deps(taskContext());

    vi.mocked(d.remoteBranchHead).mockResolvedValueOnce("a".repeat(40));

    await exportWorkbenchBranch("run-1", {
      remote: "origin",
      snapshotDirty: false,
      commitMessage: null,
      force: true,
      expectedHead: "b".repeat(40),
      deps: d,
    });

    expect(d.pushBranch).toHaveBeenCalledWith({
      projectRepoPath: "/tmp/repo",
      remote: "origin",
      branch: "maister/run-1",
      remoteBranch: "feature/ABC-7-fix-it",
      setUpstream: true,
      force: true,
      leaseSha: "b".repeat(40),
    });
  });

  it("export names the remote head and ref it observed on a non-fast-forward refusal", async () => {
    const d = deps(taskContext());

    vi.mocked(d.remoteBranchHead).mockResolvedValueOnce("a".repeat(40));
    vi.mocked(d.pushBranch).mockRejectedValueOnce(
      new GitPushRejectedError(
        "git push origin maister/run-1:feature/ABC-7-fix-it rejected",
      ),
    );

    await expect(
      exportWorkbenchBranch("run-1", {
        remote: "origin",
        snapshotDirty: false,
        commitMessage: null,
        deps: d,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      pushRejected: "non_fast_forward",
      canForce: true,
      remoteHead: "a".repeat(40),
      remoteRef: "origin/feature/ABC-7-fix-it",
    });
    expect(d.recordPublished).not.toHaveBeenCalled();
  });

  // The push is the one step nothing undoes: the lease is re-proven between the
  // network read and it, so a publish that lost its slot never pushes.
  it("export renews its lease after the remote read and never pushes on a lost one", async () => {
    const d = deps(taskContext());

    vi.mocked(d.renewLifecycleOperationLease).mockRejectedValueOnce(
      new MaisterError(
        "CONFLICT",
        "lifecycle operation lease lost for workspace workspace-1",
      ),
    );

    await expect(
      exportWorkbenchBranch("run-1", {
        remote: "origin",
        snapshotDirty: false,
        commitMessage: null,
        deps: d,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(
      vi.mocked(d.remoteBranchHead).mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(d.renewLifecycleOperationLease).mock.invocationCallOrder[0],
    );
    expect(d.pushBranch).not.toHaveBeenCalled();
    expect(d.recordPublished).not.toHaveBeenCalled();
  });

  it("export leaves transient push failures retryable", async () => {
    const d = deps(context());

    vi.mocked(d.pushBranch).mockRejectedValueOnce(
      new MaisterError("EXECUTOR_UNAVAILABLE", "git push failed"),
    );

    await expect(
      exportWorkbenchBranch("run-1", {
        remote: "origin",
        snapshotDirty: false,
        commitMessage: null,
        deps: d,
      }),
    ).rejects.toThrow(/git push failed/);

    expect(d.finalizeLifecycleOperation).not.toHaveBeenCalled();
  });

  it("checks active session before loading run context", async () => {
    const d = deps(context());

    vi.mocked(d.requireActiveSession).mockRejectedValueOnce(
      new MaisterError("UNAUTHENTICATED", "Sign in required"),
    );

    await expect(
      archiveWorkbench("missing-run", { deps: d }),
    ).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });

    expect(d.loadContext).not.toHaveBeenCalled();
  });

  it("stop resolves the live supervisor session by runId and parks the run in Review", async () => {
    const d = deps(context({ run: { ...context().run, status: "Running" } }));

    seedLive("supervisor-1", "run-1", "acp-1");

    const result = await stopFlowWorkbench("run-1", { deps: d });

    expect(deleted()).toEqual(["supervisor-1"]);
    expect(d.markStoppedAndCloseAssignments).toHaveBeenCalledWith({
      runId: "run-1",
      endedAt: expect.any(Date),
      reason: "run stopped by operator",
    });
    expect(result).toMatchObject({
      ok: true,
      runStatus: "Review",
      supervisorStopped: true,
    });
  });

  it("stop closes EVERY live session of a multi-session run and skips non-member sessions (M42)", async () => {
    const d = deps(context({ run: { ...context().run, status: "Running" } }));

    // The run holds two logical sessions; an unrelated run's live session
    // (run-9) must NOT be closed — the boundary is runId, not acp id.
    seedLive("supervisor-1", "run-1", "acp-1");
    seedLive("supervisor-2", "run-1", "acp-2");
    seedLive("supervisor-other", "run-9", "acp-other");

    const result = await stopFlowWorkbench("run-1", { deps: d });

    // Both of THIS run's live sessions are closed...
    expect(deleted()).toEqual(["supervisor-1", "supervisor-2"]);
    // ...and the unrelated run's session is left alone.
    expect(deleted()).not.toContain("supervisor-other");
    expect(result).toMatchObject({ ok: true, supervisorStopped: true });
  });

  it("stop kills a mid-prompt live session matched by runId before parking the run (regression: split-brain)", async () => {
    // Reproduces the in-flight-node window: the graph runner persists
    // run_sessions.acp_session_id only AFTER executeNodeAction returns, so a node
    // still mid-prompt has a live supervisor session whose acp id is NOT yet on
    // any run_sessions row. Matching by acp id would miss it and park the run
    // terminal while the agent keeps mutating the worktree. The supervisor record
    // here carries the run's id (always server-owned) but no acpSessionId.
    const d = deps(context({ run: { ...context().run, status: "Running" } }));

    seedLive("supervisor-midprompt", "run-1");

    let parkedBeforeKill = false;

    fake.onCall("deleteSession", () => {
      parkedBeforeKill =
        vi.mocked(d.markStoppedAndCloseAssignments).mock.calls.length > 0;
    });

    const result = await stopFlowWorkbench("run-1", { deps: d });

    expect(deleted()).toEqual(["supervisor-midprompt"]);
    expect(result).toMatchObject({ supervisorStopped: true });
    // The live agent is torn down BEFORE the run is parked — no split-brain.
    expect(parkedBeforeKill).toBe(false);
  });

  it("stop still succeeds when queue promotion fails after the run is parked", async () => {
    const d = deps(context({ run: { ...context().run, status: "Running" } }));

    vi.mocked(d.promoteNextPending).mockRejectedValueOnce(
      new MaisterError("CRASH", "scheduler down"),
    );

    const result = await stopFlowWorkbench("run-1", { deps: d });

    expect(d.markStoppedAndCloseAssignments).toHaveBeenCalledWith({
      runId: "run-1",
      endedAt: expect.any(Date),
      reason: "run stopped by operator",
    });
    expect(result).toMatchObject({
      ok: true,
      runStatus: "Review",
    });
  });

  it("stopWorkbenchRun parks a live flow run in Review", async () => {
    const d = deps(context({ run: { ...context().run, status: "Running" } }));

    const result = await stopWorkbenchRun("run-1", { deps: d });

    expect(d.markStoppedAndCloseAssignments).toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, runStatus: "Review" });
  });

  it("stopWorkbenchRun refuses an unsupported run kind", async () => {
    const d = deps(
      context({
        run: {
          ...context().run,
          runKind: "mystery" as never,
          status: "Running",
        },
      }),
    );

    await expect(stopWorkbenchRun("run-1", { deps: d })).rejects.toMatchObject({
      code: "PRECONDITION",
    });
    expect(d.markStoppedAndCloseAssignments).not.toHaveBeenCalled();
  });

  it("stopThenArchive stops a live flow run then archives the parked worktree", async () => {
    const running = context({ run: { ...context().run, status: "Running" } });
    const review = context({ run: { ...context().run, status: "Review" } });
    const d = deps(running);

    vi.mocked(d.loadContext)
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce(review);

    const result = await stopThenArchive("run-1", { deps: d });

    expect(d.markStoppedAndCloseAssignments).toHaveBeenCalled();
    expect(d.claimLifecycleOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "archive",
        actorUserId: "user-1",
      }),
    );
    expect(d.preserveWorktree).toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: true,
      archivedBranch: "maister/archive/run-1",
      supervisorStopped: false,
    });
  });

  it("stopThenArchive leaves the run parked in Review when the archive step fails", async () => {
    const running = context({ run: { ...context().run, status: "Running" } });
    const review = context({ run: { ...context().run, status: "Review" } });
    const d = deps(running);

    vi.mocked(d.loadContext)
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce(review);
    vi.mocked(d.claimLifecycleOperation).mockRejectedValueOnce(
      new MaisterError("CONFLICT", "already claimed"),
    );

    await expect(stopThenArchive("run-1", { deps: d })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(d.markStoppedAndCloseAssignments).toHaveBeenCalled();
  });

  it("stopThenArchive stops a writable agent then archives through the shared coordinator", async () => {
    const running = context({
      run: { ...context().run, runKind: "agent", status: "Running" },
    });
    const abandoned = context({
      run: { ...running.run, status: "Abandoned" },
    });
    const d = deps(running);

    vi.mocked(d.loadContext)
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce(abandoned);

    const result = await stopThenArchive("run-1", { deps: d });

    expect(d.finalizeAgentRun).toHaveBeenCalledWith({
      runId: "run-1",
      reason: "operator",
    });
    expect(d.recordDrop).toHaveBeenCalledWith(
      expect.objectContaining({ removalKind: "archive" }),
    );
    expect(result).toMatchObject({ ok: true, workspaceRemoved: true });
  });

  it("stopThenDrop stops a live flow run then drops the worktree", async () => {
    const running = context({ run: { ...context().run, status: "Running" } });
    const review = context({ run: { ...context().run, status: "Review" } });
    const d = deps(running);

    vi.mocked(d.loadContext)
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce(review);

    const result = await stopThenDrop("run-1", { deps: d });

    expect(d.markStoppedAndCloseAssignments).toHaveBeenCalled();
    expect(d.claimLifecycleOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "drop",
        actorUserId: "user-1",
      }),
    );
    expect(d.removeOwnedWorktree).toHaveBeenCalled();
    expect(d.recordDrop).toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, workspaceRemoved: true });
  });

  it("stopThenDrop stops a scratch run then drops through the shared coordinator", async () => {
    const running = context({
      run: { ...context().run, runKind: "scratch", status: "Running" },
    });
    const review = context({ run: { ...running.run, status: "Review" } });
    const d = deps(running);

    vi.mocked(d.loadContext)
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce(review);

    const result = await stopThenDrop("run-1", { deps: d });

    expect(d.stopScratchWorkbench).toHaveBeenCalledWith("run-1", "user-1");
    expect(d.recordDrop).toHaveBeenCalledWith(
      expect.objectContaining({ removalKind: "drop" }),
    );
    expect(result).toMatchObject({ ok: true, workspaceRemoved: true });
  });

  // ADR-181 D17 (RED 13): operator archive/drop honour MAISTER_GC_ARCHIVE_PUSH
  // exactly like the GC preserve path — today they pass nothing, so the knob
  // silently never applies to an operator removal.
  describe("archive push knob", () => {
    const original = process.env.MAISTER_GC_ARCHIVE_PUSH;

    function restore(): void {
      if (original === undefined) delete process.env.MAISTER_GC_ARCHIVE_PUSH;
      else process.env.MAISTER_GC_ARCHIVE_PUSH = original;
    }

    it.each([
      ["true", true],
      ["false", false],
      [undefined, false],
    ] as const)(
      "archive passes archivePush=%s → %s into preservation",
      async (env, expected) => {
        try {
          if (env === undefined) delete process.env.MAISTER_GC_ARCHIVE_PUSH;
          else process.env.MAISTER_GC_ARCHIVE_PUSH = env;
          const d = deps(context());

          await archiveWorkbench("run-1", { deps: d });

          expect(d.preserveWorktree).toHaveBeenCalledWith(
            expect.objectContaining({ archivePush: expected }),
          );
        } finally {
          restore();
        }
      },
    );

    it("drop passes the same knob into preservation", async () => {
      try {
        process.env.MAISTER_GC_ARCHIVE_PUSH = "true";
        const d = deps(context());

        await dropWorkbench("run-1", { deps: d });

        expect(d.preserveWorktree).toHaveBeenCalledWith(
          expect.objectContaining({ archivePush: true }),
        );
      } finally {
        restore();
      }
    });
  });

  it("stopThenArchive and stopThenDrop preserve sessionUser.id as actorUserId on the post-stop removal claim", async () => {
    const running = context({ run: { ...context().run, status: "Running" } });
    const reviewWithoutViewer = context({
      run: { ...context().run, status: "Review" },
      viewerUserId: undefined,
    });

    const dArchive = deps(running);

    vi.mocked(dArchive.loadContext)
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce(reviewWithoutViewer);
    await stopThenArchive("run-1", { deps: dArchive });
    expect(dArchive.claimLifecycleOperation).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "archive", actorUserId: "user-1" }),
    );

    const dDrop = deps(running);

    vi.mocked(dDrop.loadContext)
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce(reviewWithoutViewer);
    await stopThenDrop("run-1", { deps: dDrop });
    expect(dDrop.claimLifecycleOperation).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "drop", actorUserId: "user-1" }),
    );
  });

  it("snapshotWorkbenchCommit preserves original git error when failed-claim finalization throws", async () => {
    const d = deps(context());

    vi.mocked(d.statusPorcelain).mockResolvedValue(" M file.ts\n");
    vi.mocked(d.snapshotDirtyWorktree).mockRejectedValueOnce(
      new MaisterError("CONFLICT", "git index locked"),
    );
    vi.mocked(d.finalizeLifecycleOperation).mockRejectedValueOnce(
      new MaisterError("CONFLICT", "lifecycle claim already lost"),
    );

    await expect(
      snapshotWorkbenchCommit("run-1", {
        commitMessage: "wip snapshot",
        deps: d,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "git index locked",
    });
  });
});
