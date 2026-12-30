import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  readAddressedWorkspaceStatusMock,
  readAddressedWorkspaceChangeSummaryMock,
  listWorktreesMock,
} = vi.hoisted(() => ({
  readAddressedWorkspaceStatusMock: vi.fn(),
  readAddressedWorkspaceChangeSummaryMock: vi.fn(),
  listWorktreesMock: vi.fn(async () => []),
}));

vi.mock("@/lib/execution-host/workspace-preparation", () => ({
  readAddressedWorkspaceStatus: readAddressedWorkspaceStatusMock,
  readAddressedWorkspaceChangeSummary: readAddressedWorkspaceChangeSummaryMock,
}));

vi.mock("@/lib/worktree", () => ({
  listWorktrees: listWorktreesMock,
}));

import { verifyAssignedPrimaryResumePreconditions } from "@/lib/agents/writable-resume-verify";

type TableFixture = {
  executionAssignments: unknown[];
  agentProjectLinks: unknown[];
  agents: unknown[];
  tasks: unknown[];
  hitlRequests: unknown[];
  workspaces: unknown[];
};

function makeFakeDb(tables: TableFixture) {
  let selectIndex = 0;
  const order = [
    tables.executionAssignments,
    tables.agentProjectLinks,
    tables.agents,
    tables.tasks,
    tables.hitlRequests,
    tables.workspaces,
  ];

  const select = () => ({
    from: () => {
      const rows = order[selectIndex++] ?? [];
      const chain = {
        where: () => chain,
        orderBy: () => chain,
        limit: async () => rows,
        then: (resolve: (value: unknown[]) => unknown) => resolve(rows),
      };

      return chain;
    },
  });

  return { select } as never;
}

const baseRun = {
  id: "run-1",
  projectId: "proj-1",
  taskId: "task-1",
  runKind: "agent",
  executionRole: "primary",
  agentId: "team:dev",
  agentLinkId: "link-1",
  agentWorkspace: "worktree",
  acpSessionId: "acp-sess-1",
  runnerSnapshot: { adapter: "claude" },
  executionWitness: { targetRevision: 2 },
  deliveryPolicySnapshot: null,
} as never;

function makeTables(overrides: {
  snapshot?: Record<string, unknown> | null;
  workspace?: Record<string, unknown>;
}): TableFixture {
  return {
    executionAssignments: [
      { id: "asgn-2", executionHostId: "host-1", epoch: 2 },
    ],
    agentProjectLinks: [
      {
        id: "link-1",
        projectId: "proj-1",
        agentId: "team:dev",
        enabled: true,
        taskParticipation: "manual",
      },
    ],
    agents: [
      { id: "team:dev", enabled: true, quarantinedAt: null },
    ],
    tasks: [
      {
        id: "task-1",
        status: "InFlight",
        flowId: null,
        assignedAgentLinkId: "link-1",
        targetRevision: 2,
      },
    ],
    hitlRequests: [
      {
        id: "hitl-1",
        schema:
          overrides.snapshot === null
            ? {}
            : { parkedWorkspaceSnapshot: overrides.snapshot },
      },
    ],
    workspaces: [
      overrides.workspace ?? {
        id: "ws-1",
        projectId: "proj-1",
        companyId: null,
        runId: "run-1",
        ownershipKind: "local",
        worktreePath: "/tmp/nonexistent-wt",
        parentRepoPath: "/tmp/nonexistent-repo",
        branch: "maister/run-1",
        executionHostId: null,
        executionWorkspaceId: null,
        workspaceGeneration: null,
        removedAt: null,
      },
    ],
  };
}

describe("verifyAssignedPrimaryResumePreconditions fail-closed preservation (F13)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("fails closed on local writable resume when snapshot headSha or statusDigest is missing", async () => {
    const dbMissingDigest = makeFakeDb(
      makeTables({
        snapshot: {
          version: 1,
          capturedAt: "2026-12-30T10:00:00.000Z",
          ownershipKind: "local",
          workspaceId: "ws-1",
          worktreePath: "/tmp/wt",
          parentRepoPath: "/tmp/repo",
          executionWorkspaceId: null,
          workspaceGeneration: null,
          branch: "maister/run-1",
          headSha: null,
          statusDigest: null,
          acpSessionId: "acp-sess-1",
          executionHostId: "host-1",
        },
      }),
    );

    await expect(
      verifyAssignedPrimaryResumePreconditions(dbMissingDigest, {
        run: baseRun,
        assignmentId: "asgn-2",
        addressedWorkspace: undefined,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "resumed_worktree_missing" },
    });
  });

  it("verifies host_owned writable workspace headSha and statusDigest via live host probe and fails closed on drift or missing evidence", async () => {
    const head = "a".repeat(40);
    const tree = "b".repeat(40);
    const indexDigest = "c".repeat(64);
    const statusDigest = createHash("sha256")
      .update(JSON.stringify({ head, tree, indexDigest }))
      .digest("hex");
    const hostWorkspace = {
      id: "ws-host-1",
      projectId: "proj-1",
      companyId: null,
      runId: "run-1",
      ownershipKind: "host_owned",
      worktreePath: null,
      parentRepoPath: null,
      branch: "maister/run-1",
      executionHostId: "host-1",
      executionWorkspaceId: "handle-1",
      workspaceGeneration: 1,
      removedAt: null,
    };
    const hostSnapshot = {
      version: 1,
      capturedAt: "2026-12-30T10:00:00.000Z",
      ownershipKind: "host_owned",
      workspaceId: "ws-host-1",
      worktreePath: null,
      parentRepoPath: null,
      executionWorkspaceId: "handle-1",
      workspaceGeneration: 1,
      branch: "maister/run-1",
      headSha: head,
      statusDigest,
      acpSessionId: "acp-sess-1",
      executionHostId: "host-1",
    };

    // 1. Missing preservation evidence on host_owned writable workspace -> refuses!
    await expect(
      verifyAssignedPrimaryResumePreconditions(
        makeFakeDb(
          makeTables({
            snapshot: { ...hostSnapshot, statusDigest: null },
            workspace: hostWorkspace,
          }),
        ),
        {
          run: baseRun,
          assignmentId: "asgn-2",
          addressedWorkspace: { id: "ws-host-1" },
        },
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "resumed_worktree_missing" },
    });

    // 2. Host reports changed HEAD -> refuses with resumed_worktree_commit_changed!
    readAddressedWorkspaceStatusMock.mockResolvedValueOnce({
      workspace: { observedCommit: "d".repeat(40) },
    });
    readAddressedWorkspaceChangeSummaryMock.mockResolvedValueOnce({
      restart: {
        checkpointHead: head,
        head: "d".repeat(40),
        tree,
        indexDigest,
      },
      files: [],
    });
    await expect(
      verifyAssignedPrimaryResumePreconditions(
        makeFakeDb(
          makeTables({ snapshot: hostSnapshot, workspace: hostWorkspace }),
        ),
        {
          run: baseRun,
          assignmentId: "asgn-2",
          addressedWorkspace: { id: "ws-host-1" },
        },
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "resumed_worktree_commit_changed" },
    });

    // 3. Host reports changed dirty/tree bytes -> refuses with resumed_worktree_dirty_bytes_changed!
    readAddressedWorkspaceStatusMock.mockResolvedValueOnce({
      workspace: { observedCommit: head },
    });
    readAddressedWorkspaceChangeSummaryMock.mockResolvedValueOnce({
      restart: {
        checkpointHead: head,
        head,
        tree: "e".repeat(40),
        indexDigest,
      },
      files: [],
    });
    await expect(
      verifyAssignedPrimaryResumePreconditions(
        makeFakeDb(
          makeTables({ snapshot: hostSnapshot, workspace: hostWorkspace }),
        ),
        {
          run: baseRun,
          assignmentId: "asgn-2",
          addressedWorkspace: { id: "ws-host-1" },
        },
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "resumed_worktree_dirty_bytes_changed" },
    });

    // 4. Exact matching host head + tree + indexDigest -> succeeds!
    readAddressedWorkspaceStatusMock.mockResolvedValueOnce({
      workspace: { observedCommit: head },
    });
    readAddressedWorkspaceChangeSummaryMock.mockResolvedValueOnce({
      restart: { checkpointHead: head, head, tree, indexDigest },
      files: [],
    });
    await expect(
      verifyAssignedPrimaryResumePreconditions(
        makeFakeDb(
          makeTables({ snapshot: hostSnapshot, workspace: hostWorkspace }),
        ),
        {
          run: baseRun,
          assignmentId: "asgn-2",
          addressedWorkspace: { id: "ws-host-1" },
        },
      ),
    ).resolves.toMatchObject({ verifiedHeadSha: head });
  });
});
