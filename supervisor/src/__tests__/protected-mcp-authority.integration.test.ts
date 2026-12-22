import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";

import { readProjectBindingUpdate } from "../../../runtime/execution-host-project-binding";
import { openHostState, workspaceProjectBindingDigest } from "../host-state";
import { workspaceIsolationKey } from "../isolation-store";
import { protectedSessionMcpAuthority } from "../protected-session-mcp";

import { resolveProtectedMcpAuthority } from "../protected-mcp-authority";

import {
  authorityFixture,
  fixtureDigest as digest,
} from "./_fixtures/protected-mcp-authority";

it("preserves the Flow Ask profile and withholds tools until exact application", () => {
  const fixture = authorityFixture("project");
  const authority = resolveProtectedMcpAuthority(fixture.input);

  expect(authority.facade.env).toMatchObject({
    MAISTER_MCP_TOOLSET: "flow-node",
    MAISTER_ASK_HUMAN_ORIGIN: "flow-node",
    MAISTER_SCOPED_ASK_VERSION: "2",
  });
  expect(authority.isRegisteredScope("999")).toBe(false);
  expect(authority.isRegisteredScope("100")).toBe(true);
  expect(authority.canCallTools()).toBe(false);
  fixture.apply();
  expect(authority.canCallTools()).toBe(true);
  fixture.loseAttempt();
  expect(authority.canCallTools()).toBe(false);
});

it("rejects a modified Web origin or tool grant and a stale repository revision", () => {
  const fixture = authorityFixture("project");

  expect(() =>
    resolveProtectedMcpAuthority({
      ...fixture.input,
      grant: {
        ...fixture.input.grant,
        webOrigin: "https://foreign.example.invalid",
      },
    }),
  ).toThrow("Workspace facade requires the configured Web origin");
  expect(() =>
    resolveProtectedMcpAuthority({
      ...fixture.input,
      grant: { ...fixture.input.grant, mcpId: "another-facade" },
    }),
  ).toThrow("Protected MCP authority is unavailable");
  const authority = resolveProtectedMcpAuthority(fixture.input);

  fixture.bumpProject();
  expect(authority.isOwnerCurrent()).toBe(false);
});

it("rejects a foreign company owner and revokes a stale company grant", () => {
  const fixture = authorityFixture("company");
  const authority = resolveProtectedMcpAuthority(fixture.input);

  fixture.apply();
  expect(authority.canCallTools()).toBe(true);
  expect(authority.facade.env.MAISTER_NATIVE_MEDIA_ASK_OWNER).toBe(
    "specialist",
  );
  expect(() =>
    resolveProtectedMcpAuthority({
      ...fixture.input,
      grant: {
        ...fixture.input.grant,
        binding: {
          kind: "company",
          companyId: "foreign-company",
          grantRevision: 1,
          digest,
        },
      },
    }),
  ).toThrow("Protected MCP authority is unavailable");
  fixture.bumpCompany();
  expect(authority.canCallTools()).toBe(false);
  expect(() => resolveProtectedMcpAuthority(fixture.input)).toThrow(
    "Protected MCP authority is unavailable",
  );
});

it("does not adopt a same-locator project rebind between prepare and protected create", () => {
  const state = openHostState({ inMemory: true });
  const { input } = authorityFixture("project");
  const { request, hostSessionId } = input;
  const reservation = {
    ...input.reservation,
    physical: { key: workspaceIsolationKey("/fixture/cwd"), generation: 1 },
  };
  if (reservation.owner.kind !== "acp_session" || !("commandId" in reservation.owner) ||
      !reservation.workspace)
    throw new Error("Expected the ACP fixture owner");
  const { owner, workspace } = reservation;
  const identity = { hostKey: state.hostKey, storeId: state.storeId, bootId: state.bootId };
  const intent = { ...input.intent, target: { ...input.intent.target, ...identity } };
  const facade = {
    ...input.grant.facade,
    env: {
      MAISTER_MCP_TOOLSET: "project-run",
      MAISTER_API_BASE_URL: input.grant.webOrigin,
      MAISTER_PROJECT_TOKEN: input.grant.facade.env!.MAISTER_PROJECT_TOKEN,
    },
  };
  const binding = readProjectBindingUpdate({
    kind: "install", projectId: "repo-1", repositoryId: "repo-1",
    locator: "https://repository.example.invalid/pinned.git", ref: "refs/heads/main",
    revision: "1", sourceRevision: "1", digest,
  });
  const receipt = {
    runId: owner.runId, assignmentId: owner.assignmentId, epoch: owner.epoch,
    hostKey: state.hostKey, hostSessionId: null, eventId: null,
    requestDigest: digest, receivedAt: new Date().toISOString(),
  };

  try {
    expect(state.applyProjectBinding(binding)).toBe("applied");
    const prepared = state.getActiveProjectBinding("repo-1");
    if (!prepared) throw new Error("Missing installed project binding");
    state.setFence(owner.runId, owner.assignmentId, owner.epoch);
    state.insertWorkspace({
      id: workspace.handle, runId: owner.runId, projectSlug: "repo-1", kind: "git_worktree",
      path: "/fixture/cwd", realPath: "/fixture/cwd", repoPath: "/fixture/repo",
      runDir: "/fixture/run", adoptedAt: receipt.receivedAt, releasedAt: null, contextMounts: null,
    });
    state.recordWorkspaceInput(workspace.handle, 1, digest, "ownWorktree");
    state.recordWorkspaceMaterialization(workspace.handle, 1, digest);
    state.putReceipt({
      ...receipt,
      commandId: randomUUID(), kind: "workspace.prepare", phase: "completed",
      completedAt: receipt.receivedAt, httpStatus: 200,
      body: {
        projectBindingDigest: workspaceProjectBindingDigest("repo-1", prepared),
        result: {
          workspace: { handle: workspace.handle, mode: "ownWorktree", generation: 1 },
          inputDigest: digest,
        },
      },
    });
    state.putReceipt({
      ...receipt,
      commandId: owner.commandId, kind: "session.create", phase: "accepted",
      completedAt: null, httpStatus: 202, body: {},
    }, { kind: "producer", outputBindingCount: 0 }, reservation);
    const qualify = () => protectedSessionMcpAuthority({
      state,
      request: { ...request, mcpServers: [facade] },
      facade,
      admission: {
        intent, reservation, hostSessionId,
        signal: new AbortController().signal,
        assertCurrent: () => {},
        isCapabilityCurrent: () => true,
      },
      driver: { webOrigin: input.grant.webOrigin, installedFacade: input.installedFacade },
    });

    const authority = qualify();
    expect(authority.isOwnerCurrent()).toBe(true);
    expect(state.applyProjectBinding(readProjectBindingUpdate({
      ...binding, revision: "2",
    }))).toBe("applied");
    expect(authority.isOwnerCurrent()).toBe(false);
    expect(qualify).toThrow("Protected MCP authority is unavailable");
  } finally {
    state.close();
  }
});
