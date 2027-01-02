import type { SqlTransaction } from "@/lib/db/sql-types";

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createAssignment,
  ensureUserActor,
  findActiveAssignmentForRun,
  systemCloseActiveAssignmentsForRun,
} from "@/lib/assignments/service";
import { requireProjectAction } from "@/lib/authz";
import {
  projects as projectsTable,
  runs as runsTable,
  scratchRuns as scratchRunsTable,
  workspaces as workspacesTable,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { assertEvidenceReady } from "@/lib/flows/graph/evidence-readiness";
import {
  branchExists,
  findTargetMergeByRunId,
  promoteLocalMerge,
} from "@/lib/worktree";
import {
  executeScratchPublicationQuery,
  type ScratchPublicationFixtureRow,
} from "@/test-support/scratch-publication-query";
import { POST } from "../route";

type Row = Record<string, unknown>;
type Tables = {
  projects: Row[];
  runs: Row[];
  scratch_runs: ScratchPublicationFixtureRow[];
  workspaces: Row[];
};
type FakeDb = {
  select: () => ReturnType<typeof selectChain>;
  update: (table: unknown) => ReturnType<typeof updateChain>;
  insert: () => { values: (row: unknown) => Promise<undefined> };
  execute: SqlTransaction["execute"];
  transaction: <T>(fn: (tx: FakeDb) => Promise<T>) => Promise<T>;
};

const dbState: { tables: Tables } = {
  tables: {
    projects: [],
    runs: [],
    scratch_runs: [],
    workspaces: [],
  },
};

function tableOf(t: unknown): keyof Tables {
  if (t === projectsTable) return "projects";
  if (t === runsTable) return "runs";
  if (t === scratchRunsTable) return "scratch_runs";
  if (t === workspacesTable) return "workspaces";
  throw new Error("unknown table");
}

// The durable promotion claim (M18 Phase 2) locks the workspace with `SELECT …
// FOR UPDATE`, so the select chain must resolve whether the caller terminates on
// `.where(...)` OR chains `.where(...).for("update")`.
const selectChain = () => ({
  from: (table: unknown) => {
    const rows = dbState.tables[tableOf(table)];
    const whereResult = {
      for: async (_mode: string) => rows,
      then: (resolve: (value: Row[]) => unknown) => resolve(rows),
    };

    return {
      where: () => whereResult,
    };
  },
});

const updateChain = (table: unknown) => ({
  set: (vals: Row) => ({
    where: async () => {
      for (const row of dbState.tables[tableOf(table)]) {
        Object.assign(row, vals);
      }
    },
  }),
});

const fakeDb: FakeDb = {
  select: selectChain,
  update: updateChain,
  insert: () => ({ values: async () => undefined }),
  execute: async (query) =>
    executeScratchPublicationQuery(query, dbState.tables.scratch_runs),
  transaction: async <T>(fn: (tx: FakeDb) => Promise<T>): Promise<T> =>
    fn(fakeDb),
};

vi.mock("@/lib/db/client", () => ({
  getDb: () => fakeDb,
}));

vi.mock("@/lib/flows/graph/evidence-readiness", () => ({
  assertEvidenceReady: vi.fn(async () => ({ ready: true, reasons: [] })),
}));

vi.mock("@/lib/authz", () => ({
  requireActiveSession: vi.fn(async () => ({
    id: "user-1",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  })),
  requireProjectAction: vi.fn(async () => ({
    user: {
      id: "user-1",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    },
    role: "member",
  })),
}));

vi.mock("@/lib/worktree", () => ({
  branchExists: vi.fn(async () => true),
  deliveryCommitStats: vi.fn(async () => ({
    files: 1,
    additions: 1,
    deletions: 0,
  })),
  deliveryHistoryStats: vi.fn(async () => ({
    files: 1,
    additions: 1,
    deletions: 0,
  })),
  findTargetMergeByRunId: vi.fn(async () => null),
  promoteLocalMerge: vi.fn(async () => "def5678"),
  promoteRebaseMerge: vi.fn(async () => "rebased00"),
  pushBranch: vi.fn(async () => undefined),
  resolveBaseCommit: vi.fn(async () => "tip00000"),
}));

vi.mock("@/lib/worktree-provenance", () => ({
  readWorktreeProvenanceForPromotion: vi.fn(async () => ({
    runId: "run-promote",
  })),
}));

vi.mock("@/lib/assignments/service", () => ({
  createAssignment: vi.fn(async () => ({ id: "assignment-1" })),
  ensureUserActor: vi.fn(async () => ({ id: "actor-1" })),
  findActiveAssignmentForRun: vi.fn(async () => null),
  systemCloseActiveAssignmentsForRun: vi.fn(async () => []),
}));

function seedScratchRun(
  overrides: Partial<{
    runKind: "flow" | "scratch";
    dialogStatus: string;
    removedAt: Date | null;
    targetBranch: string | null;
  }> = {},
): string {
  const runId = "run-promote";

  dbState.tables.runs.push({
    id: runId,
    runKind: overrides.runKind ?? "scratch",
    projectId: "project-1",
    status: "Review",
    acpSessionId: "acp-1",
    currentStepId: "scratch-dialog",
    endedAt: null,
  });
  if ((overrides.runKind ?? "scratch") === "scratch") {
    dbState.tables.scratch_runs.push({
      runId,
      projectId: "project-1",
      baseBranch: "main",
      baseCommit: "abc1234",
      targetBranch: overrides.targetBranch ?? null,
      dialogStatus: overrides.dialogStatus ?? "Review",
      supervisorSessionId: null,
      updatedAt: null,
      createdByUserId: "user-1",
      visibility: "project",
      personalMemoryProtectedAt: null,
    });
  }
  dbState.tables.workspaces.push({
    id: "workspace-1",
    runId,
    projectId: "project-1",
    branch: "scratch/demo",
    ownershipKind: "legacy_path",
    worktreePath: "/repos/demo/.maister/run-1",
    parentRepoPath: "/repos/demo",
    removedAt: overrides.removedAt ?? null,
    baseBranch: "main",
    baseCommit: "abc1234",
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "none",
    promotionClaimedAt: null,
    promotionAttemptId: null,
    promotionOwnerUserId: null,
    promotedAt: null,
    scheduledRemovalAt: null,
  });

  return runId;
}

async function invokePost(runId: string, body: unknown) {
  const req = new NextRequest(
    new Request(`http://localhost/api/runs/${runId}/promote`, {
      method: "POST",
      headers: { origin: new URL(process.env.AUTH_URL || "http://localhost").origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

  return POST(req, { params: Promise.resolve({ runId }) });
}

beforeEach(() => {
  dbState.tables = {
    projects: [{
      id: "project-1",
      repoPath: "/repos/demo",
      mainBranch: "main",
      deliveryPolicyRestrictions: null,
    }],
    runs: [],
    scratch_runs: [],
    workspaces: [],
  };
  vi.mocked(branchExists).mockReset();
  vi.mocked(branchExists).mockResolvedValue(true);
  vi.mocked(requireProjectAction).mockReset();
  vi.mocked(findTargetMergeByRunId).mockReset();
  vi.mocked(promoteLocalMerge).mockReset();
  vi.mocked(promoteLocalMerge).mockResolvedValue("def5678");
  vi.mocked(createAssignment).mockReset();
  vi.mocked(createAssignment).mockResolvedValue({ id: "assignment-1" } as any);
  vi.mocked(ensureUserActor).mockReset();
  vi.mocked(ensureUserActor).mockResolvedValue({ id: "actor-1" } as any);
  vi.mocked(findActiveAssignmentForRun).mockReset();
  vi.mocked(findActiveAssignmentForRun).mockResolvedValue(null);
  vi.mocked(systemCloseActiveAssignmentsForRun).mockReset();
  vi.mocked(systemCloseActiveAssignmentsForRun).mockResolvedValue([]);
  vi.mocked(assertEvidenceReady).mockReset();
  vi.mocked(assertEvidenceReady).mockResolvedValue({
    ready: true,
    reasons: [],
  });
});

describe("POST /api/runs/[runId]/promote", () => {
  it("enforces same-origin CSRF check before run lookup (403 even on unknown run)", async () => {
    for (const badOrigin of [null, "https://evil.example"]) {
      const req = new NextRequest(
        new Request("http://localhost/api/runs/missing-run/promote", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(badOrigin === null ? {} : { origin: badOrigin }),
          },
          body: JSON.stringify({ mode: "local_merge" }),
        }),
      );
      const res = await POST(req, {
        params: Promise.resolve({ runId: "missing-run" }),
      });

      expect(res.status).toBe(403);
      expect(requireProjectAction).not.toHaveBeenCalled();
    }
  });

  it("rechecks promoteRun when access changes after claim, before the merge", async () => {
    const runId = seedScratchRun({ runKind: "flow" });
    vi.mocked(findTargetMergeByRunId).mockImplementationOnce(async () => {
      vi.mocked(requireProjectAction).mockRejectedValueOnce(
        new MaisterError("UNAUTHORIZED", "Promotion grant revoked"),
      );
      return null;
    });

    const response = await invokePost(runId, {
      mode: "local_merge",
      targetBranch: "main",
      reviewedTargetCommit: "tip00000",
    });

    expect(response.status).toBe(403);
    expect(requireProjectAction).toHaveBeenLastCalledWith("project-1", "promoteRun");
    expect(promoteLocalMerge).not.toHaveBeenCalled();
    expect(dbState.tables.workspaces[0]?.promotionState).toBe("failed");
  });

  it("local-merges the scratch branch and marks the scratch run Done", async () => {
    const runId = seedScratchRun();

    const res = await invokePost(runId, {
      mode: "local_merge",
      targetBranch: "main",
    });
    const body = (await res.json()) as { commit?: string };

    expect(res.status).toBe(200);
    expect(branchExists).toHaveBeenCalledWith({
      projectRepoPath: "/repos/demo",
      branch: "main",
    });
    expect(promoteLocalMerge).toHaveBeenCalledWith({
      projectRepoPath: "/repos/demo",
      sourceBranch: "scratch/demo",
      targetBranch: "main",
      provenance: { runId },
    });
    expect(body.commit).toBe("def5678");
    expect(dbState.tables.scratch_runs[0]).toMatchObject({
      dialogStatus: "Done",
      targetBranch: "main",
      supervisorSessionId: null,
    });
    expect(dbState.tables.runs[0]).toMatchObject({
      status: "Done",
      currentStepId: null,
    });
    expect(dbState.tables.runs[0].endedAt).toBeInstanceOf(Date);
    expect(systemCloseActiveAssignmentsForRun).toHaveBeenCalledWith({
      db: fakeDb,
      runId,
      reason: "run promoted to Done",
    });
  });

  it("refuses promotion with reviewed source when the caller cannot read repository files", async () => {
    const runId = seedScratchRun({ runKind: "flow" });
    const authorize = vi.mocked(requireProjectAction);
    const allow = authorize.getMockImplementation();

    if (!allow)
      throw new Error("Project authorization fixture was not configured");

    await authorize.withImplementation(
      async (...args) => {
        if (args[1] === "readRepoFiles")
          throw new MaisterError(
            "UNAUTHORIZED",
            "Repository files are restricted",
          );

        return allow(...args);
      },
      async () => {
        const response = await invokePost(runId, {
          reviewedSource: {
            head: "a".repeat(40),
            fingerprint: `sha256:${"b".repeat(64)}`,
          },
        });

        expect(response.status).toBe(403);
      },
    );
    expect(authorize).toHaveBeenLastCalledWith("project-1", "readRepoFiles");
    expect(promoteLocalMerge).not.toHaveBeenCalled();
    expect(dbState.tables.runs[0]?.status).toBe("Review");
  });

  it("rejects a missing target branch before merge", async () => {
    const runId = seedScratchRun();

    vi.mocked(branchExists).mockResolvedValueOnce(false);

    const res = await invokePost(runId, {
      mode: "local_merge",
      targetBranch: "missing",
    });

    expect(res.status).toBe(409);
    expect(promoteLocalMerge).not.toHaveBeenCalled();
    expect(dbState.tables.scratch_runs[0].dialogStatus).toBe("Review");
  });

  it("rejects an existing target branch outside the scratch base policy", async () => {
    const runId = seedScratchRun();

    vi.mocked(branchExists).mockResolvedValueOnce(true);

    const res = await invokePost(runId, {
      mode: "local_merge",
      targetBranch: "production",
    });

    expect(res.status).toBe(409);
    expect(branchExists).not.toHaveBeenCalled();
    expect(promoteLocalMerge).not.toHaveBeenCalled();
    expect(dbState.tables.scratch_runs[0].dialogStatus).toBe("Review");
  });

  it("leaves the scratch run in Review when the merge conflicts", async () => {
    const runId = seedScratchRun();

    vi.mocked(promoteLocalMerge).mockRejectedValueOnce(
      new MaisterError("CONFLICT", "merge conflict", {
        details: { reason: "merge_conflict" },
      }),
    );

    const res = await invokePost(runId, {
      mode: "local_merge",
      targetBranch: "main",
    });

    expect(res.status).toBe(409);
    expect(dbState.tables.scratch_runs[0].dialogStatus).toBe("Review");
    expect(dbState.tables.runs[0].status).toBe("Review");
    expect(findActiveAssignmentForRun).toHaveBeenCalledWith({
      db: fakeDb,
      runId,
      actionKinds: ["merge_conflict"],
    });
    expect(ensureUserActor).toHaveBeenCalledWith({
      db: fakeDb,
      projectId: "project-1",
      userId: "user-1",
      label: "user-1",
    });
    expect(createAssignment).toHaveBeenCalledWith({
      db: fakeDb,
      projectId: "project-1",
      runId,
      taskId: null,
      actionKind: "merge_conflict",
      roleRefs: [],
      title: "Resolve merge conflict into main",
      createdByActorId: "actor-1",
      branch: "scratch/demo",
      ref: "main",
    });
  });

  it("does not duplicate an active merge-conflict assignment on repeated conflict", async () => {
    const runId = seedScratchRun();

    vi.mocked(promoteLocalMerge).mockRejectedValueOnce(
      new MaisterError("CONFLICT", "merge conflict", {
        details: { reason: "merge_conflict" },
      }),
    );
    vi.mocked(findActiveAssignmentForRun).mockResolvedValueOnce({
      id: "assignment-existing",
    } as any);

    const res = await invokePost(runId, {
      mode: "local_merge",
      targetBranch: "main",
    });

    expect(res.status).toBe(409);
    expect(findActiveAssignmentForRun).toHaveBeenCalledWith({
      db: fakeDb,
      runId,
      actionKinds: ["merge_conflict"],
    });
    expect(ensureUserActor).not.toHaveBeenCalled();
    expect(createAssignment).not.toHaveBeenCalled();
  });

  // The route now serves flow runs too (M18 Phase 2): a flow run dispatches into
  // the shared promoteRun service rather than being rejected on a kind guard.
  // This asserts the dispatch genuinely engages — the flow path resolves the
  // target, runs the merge, and flips the run to Done. (The full flow contract —
  // readiness, drift, durable claim, two-racer — is covered by
  // promote-flow.integration.test.ts and promote-service.test.ts.)
  // reviewedTargetCommit matches the mocked live target HEAD, so there is no
  // drift; the target always resolves (proving it exists) regardless.
  it("dispatches a flow run through the shared promotion service to Done", async () => {
    const runId = seedScratchRun({ runKind: "flow" });

    const res = await invokePost(runId, {
      mode: "local_merge",
      targetBranch: "main",
      reviewedTargetCommit: "tip00000",
    });

    expect(res.status).toBe(200);
    expect(promoteLocalMerge).toHaveBeenCalledWith({
      projectRepoPath: "/repos/demo",
      sourceBranch: "scratch/demo",
      targetBranch: "main",
      provenance: { runId },
    });
    expect(dbState.tables.runs[0].status).toBe("Done");
    expect(dbState.tables.workspaces[0].promotionState).toBe("done");
  });

  it("rejects promotion before the scratch run reaches Review", async () => {
    const runId = seedScratchRun({ dialogStatus: "Running" });

    const res = await invokePost(runId, {
      mode: "local_merge",
      targetBranch: "main",
    });

    expect(res.status).toBe(409);
    expect(promoteLocalMerge).not.toHaveBeenCalled();
  });

  // ADR-181 D13: a scratch run promotes in every mode (the PR arm is pinned in
  // promote-pr.test.ts), but stays target-locked — a foreign target is refused
  // PRECONDITION → 409 before any git, whatever the mode.
  it("refuses a scratch pull_request onto a foreign target (PRECONDITION → 409)", async () => {
    const runId = seedScratchRun();

    const res = await invokePost(runId, {
      mode: "pull_request",
      targetBranch: "release",
    });

    expect(res.status).toBe(409);
    expect(branchExists).not.toHaveBeenCalled();
    expect(promoteLocalMerge).not.toHaveBeenCalled();
  });

  // M15: merge-phase readiness guard for assertEvidenceReady

  describe("readiness guard (assertEvidenceReady)", () => {
    it("rejects promotion when assertEvidenceReady returns not-ready", async () => {
      const runId = seedScratchRun();

      vi.mocked(assertEvidenceReady).mockResolvedValueOnce({
        ready: false,
        reasons: ["blocking gate failed", "artifact missing"],
      });

      const res = await invokePost(runId, {
        mode: "local_merge",
        targetBranch: "main",
      });

      expect(res.status).toBe(409);
      expect(assertEvidenceReady).toHaveBeenCalledWith(runId, "merge", fakeDb);
      expect(promoteLocalMerge).not.toHaveBeenCalled();
      // Run stays in Review, not flipped to Done
      expect(dbState.tables.scratch_runs[0].dialogStatus).toBe("Review");
      expect(dbState.tables.runs[0].status).toBe("Review");
    });

    it("allows promotion when assertEvidenceReady returns ready", async () => {
      const runId = seedScratchRun();

      vi.mocked(assertEvidenceReady).mockResolvedValueOnce({
        ready: true,
        reasons: [],
      });

      const res = await invokePost(runId, {
        mode: "local_merge",
        targetBranch: "main",
      });

      expect(res.status).toBe(200);
      expect(assertEvidenceReady).toHaveBeenCalledWith(runId, "merge", fakeDb);
      expect(promoteLocalMerge).toHaveBeenCalledWith({
        projectRepoPath: "/repos/demo",
        sourceBranch: "scratch/demo",
        targetBranch: "main",
        provenance: { runId },
      });
      // Merge succeeded: run is Done
      expect(dbState.tables.scratch_runs[0].dialogStatus).toBe("Done");
      expect(dbState.tables.runs[0].status).toBe("Done");
    });

    it("vacuously ready scratch run (no gates) proceeds to merge", async () => {
      const runId = seedScratchRun();

      // Scratch runs have no flow gates, so assertEvidenceReady is vacuously ready.
      // Default mock returns ready: true.

      const res = await invokePost(runId, {
        mode: "local_merge",
        targetBranch: "main",
      });

      expect(res.status).toBe(200);
      expect(assertEvidenceReady).toHaveBeenCalledWith(runId, "merge", fakeDb);
      expect(promoteLocalMerge).toHaveBeenCalledWith({
        projectRepoPath: "/repos/demo",
        sourceBranch: "scratch/demo",
        targetBranch: "main",
        provenance: { runId },
      });
      expect(dbState.tables.scratch_runs[0].dialogStatus).toBe("Done");
      expect(dbState.tables.runs[0].status).toBe("Done");
    });
  });
});
