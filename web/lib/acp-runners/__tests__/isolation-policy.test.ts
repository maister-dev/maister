import { expect, it } from "vitest";

import { projectRunnerIsolation } from "../isolation-policy";
import {
  resolveAgentRunner,
  resolveCompanyAgentRunner,
  resolveRunSessions,
} from "../resolve";

const runner = {
  id: "codex-default",
  adapter: "codex",
  capabilityAgent: "codex",
  model: "gpt-5",
  providerKind: "openai",
  provider: { kind: "openai" },
  permissionPolicy: "default",
  readOnlyCapable: true,
  enabled: true,
  ready: true,
} as const;

const settings = {
  admissionState: "active",
  platform: {
    revision: 1,
    policy: { toolIds: ["Read", "Edit"], mcpIds: ["approved", "withheld"] },
  },
  project: {
    id: "project-a",
    revision: 8,
    policy: { required: true, network: "none" },
  },
  runners: new Map([
    [
      runner.id,
      { id: runner.id, revision: 1, policy: { toolIds: ["Edit", "Read"] } },
    ],
  ]),
} as const;

const authority = {
  kind: "project",
  ownerId: "project-a",
  authorityDigest: "b".repeat(64),
  grants: { toolIds: ["Read", "Edit"], mcpIds: ["approved", "withheld"] },
} as const;

const projectIsolation = {
  settings,
  authority,
  workload: {
    demand: {
      workspace: "repo_read",
      requiredGrants: { toolIds: ["Read"], mcpIds: ["approved"] },
    },
    flowWorkspaceAccess: "read",
    tools: { codex: ["Read"] },
    approvedMcpIds: ["approved"],
  },
} as const;

const sessionInput = {
  sessions: [{ name: "default" }],
  runnerProfiles: undefined,
  bindings: [],
  projectFlow: {},
  platformFlow: {},
  project: {},
  platform: { defaultRunnerId: runner.id },
  runners: [runner],
};

it("captures the selected Flow runner's isolation and existing tool and MCP limits", () => {
  const protectedInput = {
    ...sessionInput,
    isolationBySession: new Map([["default", projectIsolation]]),
  };
  const [resolution] = resolveRunSessions(protectedInput);

  expect(resolution).toMatchObject({
    runnerSnapshot: { permissionPolicy: "default" },
    isolationDecision: {
      slot: "default",
      runnerId: runner.id,
      required: true,
      sourceRevisions: {
        platform: 1,
        project: { id: "project-a", revision: 8 },
        runner: { id: runner.id, revision: 1 },
      },
      policy: {
        workspace: "repo_read",
        network: "none",
        toolIds: ["Read"],
        mcpIds: ["approved"],
      },
      policyDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
    },
  });
  expect(resolution.runnerSnapshot).not.toHaveProperty("isolationDecision");
  expect(resolveRunSessions(sessionInput)[0]).not.toHaveProperty(
    "isolationDecision",
  );
});

it("refuses to reuse project settings for a company runner", () => {
  const input = {
    bindingRunnerId: runner.id,
    agent: { mode: "session", workspace: "repo_read" },
    platform: { defaultRunnerId: runner.id },
    runners: [runner],
    isolation: {
      ...projectIsolation,
      authority: { ...authority, kind: "company", ownerId: "company-a" },
    },
  } as const;

  expect(() => resolveCompanyAgentRunner(input)).toThrow(
    expect.objectContaining({ code: "PRECONDITION" }),
  );
});

it("captures a company-owned decision without borrowing a project revision", () => {
  const isolation = {
    ...projectIsolation,
    settings: { ...settings, project: null },
    authority: {
      ...authority,
      kind: "company",
      ownerId: "company-a",
      policy: { required: true, network: "none" },
    },
  } as const;
  const resolution = resolveCompanyAgentRunner({
    bindingRunnerId: runner.id,
    agent: { mode: "session", workspace: "repo_read" },
    platform: { defaultRunnerId: runner.id },
    runners: [runner],
    isolation,
  });

  expect(resolution).toMatchObject({
    runnerSnapshot: { permissionPolicy: "default" },
    isolationDecision: { required: true, sourceRevisions: { project: null } },
  });
});

it("keeps the existing standalone read-only approval guard", () => {
  expect(() =>
    resolveAgentRunner({
      link: {},
      agent: { mode: "session", workspace: "repo_read" },
      project: {},
      platform: { defaultRunnerId: runner.id },
      runners: [
        { ...runner, permissionPolicy: "dangerously_skip_permissions" },
      ],
      isolation: projectIsolation,
    }),
  ).toThrow(expect.objectContaining({ code: "EXECUTOR_UNAVAILABLE" }));
});

it.each([
  [
    "Flow workspace",
    { ...projectIsolation.workload.demand, workspace: "worktree" },
    "workspace",
  ],
  [
    "withheld MCP",
    {
      ...projectIsolation.workload.demand,
      requiredGrants: { mcpIds: ["withheld"] },
    },
    "mcpIds",
  ],
  [
    "excluded tool",
    {
      ...projectIsolation.workload.demand,
      requiredGrants: { toolIds: ["Edit"] },
    },
    "toolIds",
  ],
] as const)(
  "refuses an unsatisfied %s demand on the selected runner",
  (_label, demand, field) => {
    const isolation = {
      ...projectIsolation,
      workload: { ...projectIsolation.workload, demand },
    };

    expect(() =>
      resolveRunSessions({
        ...sessionInput,
        isolationBySession: new Map([["default", isolation]]),
      }),
    ).toThrow(
      expect.objectContaining({
        details: expect.objectContaining({
          reason: "launch_isolation_access_exceeds_ceiling",
          field,
        }),
      }),
    );
  },
);

it("fails closed when a protected slot is absent or admission is draining", () => {
  const draining = {
    ...projectIsolation,
    settings: { ...settings, admissionState: "drain" as const },
  };

  for (const bySession of [new Map(), new Map([["default", draining]])]) {
    expect(() =>
      resolveRunSessions({ ...sessionInput, isolationBySession: bySession }),
    ).toThrow(
      expect.objectContaining({
        details: { reason: "launch_isolation_unavailable" },
      }),
    );
  }

  // R4-08: revalidating an existing protected Run with allowDrain=true succeeds
  // in drain mode while still rejecting prepare mode.
  expect(
    projectRunnerIsolation(
      { id: runner.id, capabilityAgent: runner.capabilityAgent },
      "default",
      draining,
      draining.workload.demand.workspace,
      { allowDrain: true },
    ).isolationDecision,
  ).toMatchObject({ required: true, runnerId: runner.id });

  expect(() =>
    projectRunnerIsolation(
      { id: runner.id, capabilityAgent: runner.capabilityAgent },
      "default",
      {
        ...projectIsolation,
        settings: { ...settings, admissionState: "prepare" as const },
      },
      draining.workload.demand.workspace,
      { allowDrain: true },
    ),
  ).toThrow(
    expect.objectContaining({
      details: { reason: "launch_isolation_unavailable" },
    }),
  );
});
