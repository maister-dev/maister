import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { LoadedRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import type { EffectiveAgentDefinition } from "@/lib/agents/effective";

import { describe, expect, it } from "vitest";

import { parseAgentDefinition } from "@/lib/agents/definition";
import {
  offlineAgentIsolationDecision,
  resolveOfflineAgentAuthority,
} from "@/lib/execution-isolation/agent-authority";

const agentId = "fixture:coder";
const definition =
  "---\nname: Coder\ndescription: Offline editor\nkind: code_delivery\nmode: session\nworkspace: worktree\nplatform_mcp: false\ntriggers: [manual]\nrisk_tier: read_only\n---\nEdit the assigned workspace.\n";
const runner: RunnerSnapshot = {
  id: "qualification-runner",
  adapter: "codex",
  capabilityAgent: "codex",
  model: "offline-fixture",
  providerKind: "openai",
  provider: { kind: "openai" },
  permissionPolicy: "default",
};
const providerWithSecretReference = {
  kind: "openai",
  apiKey: "env:UNAPPROVED",
} as const;

function installed(contents: string): EffectiveAgentDefinition {
  return {
    parsed: parseAgentDefinition(agentId, contents),
    sourcePath: "/fixture/maister-agents/coder.md",
    packageName: "fixture",
    packageInstallId: "trusted-install",
    installedPath: "/fixture",
    manifest: null,
    versionLabel: "fixture",
    resolvedRevision: "approved-revision",
    execTrust: "trusted",
  };
}

const input = {
  projectId: "project-a",
  agentId,
  effective: installed(definition),
  runner,
  workspace: "worktree",
  packageContentDigest: "a".repeat(64),
  attachmentDigest: "b".repeat(64),
  configurationDigest: "c".repeat(64),
  selectedSkillCount: 0,
  effectiveExternalMcps: [],
} as const;

describe("offline agent isolation authority", () => {
  it("withholds a required decision when the offline launch cannot enforce a hard resource limit", () => {
    const settings: LoadedRunnerIsolationSettings = {
      admissionState: "active",
      platform: { policy: null, revision: 0 },
      project: {
        id: input.projectId,
        policy: { required: true, hardLimits: ["memoryBytes"] },
        revision: 1,
      },
      runners: new Map([
        [runner.id, { id: runner.id, policy: null, revision: 0 }],
      ]),
    };
    const authorization = resolveOfflineAgentAuthority(input);

    expect(authorization).not.toBeNull();
    expect(
      offlineAgentIsolationDecision(settings, {
        slotKey: "default",
        runner,
        workspace: input.workspace,
        authorization,
        executionPolicy: { preset: "supervised" },
      }),
    ).toBeNull();
  });

  it("refuses automatic approval for a required offline session and retains optional admission", () => {
    const authorization = resolveOfflineAgentAuthority(input);
    const project = {
      id: input.projectId,
      revision: 1,
      policy: { required: true },
    } as const;
    const settings: LoadedRunnerIsolationSettings = {
      admissionState: "active",
      platform: { policy: null, revision: 0 },
      project,
      runners: new Map([
        [runner.id, { id: runner.id, policy: null, revision: 0 }],
      ]),
    };
    const slot = {
      slotKey: "default",
      runner,
      workspace: input.workspace,
      authorization,
      executionPolicy: { preset: "assisted" },
    } as const;

    expect(offlineAgentIsolationDecision(settings, slot)).toBeNull();
    expect(
      offlineAgentIsolationDecision(
        {
          ...settings,
          project: { ...project, policy: null },
        },
        slot,
      ),
    ).toMatchObject({ required: false });
  });

  it("R4-08: allows drain revalidation for retained required offline sessions while still rejecting new admission", () => {
    const authorization = resolveOfflineAgentAuthority(input);
    const drainingSettings: LoadedRunnerIsolationSettings = {
      admissionState: "drain",
      platform: { policy: null, revision: 0 },
      project: {
        id: input.projectId,
        revision: 1,
        policy: { required: true },
      },
      runners: new Map([
        [runner.id, { id: runner.id, policy: null, revision: 0 }],
      ]),
    };
    const slot = {
      slotKey: "default",
      runner,
      workspace: input.workspace,
      authorization,
      executionPolicy: { preset: "supervised" },
    } as const;

    expect(() =>
      offlineAgentIsolationDecision(drainingSettings, slot),
    ).toThrow(
      expect.objectContaining({
        details: { reason: "launch_isolation_unavailable" },
      }),
    );
    expect(
      offlineAgentIsolationDecision(drainingSettings, slot, {
        allowDrain: true,
      }),
    ).toMatchObject({ required: true, runnerId: runner.id });
  });

  it("binds the assigned worktree without granting external tools or network", () => {
    const resolved = resolveOfflineAgentAuthority(input);

    expect(resolved).toEqual({
      authority: {
        kind: "project",
        ownerId: "project-a",
        grants: {},
        authorityDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
      workload: { demand: { workspace: "worktree", network: "none" } },
    });
    expect(resolveOfflineAgentAuthority(input)).toEqual(resolved);
    expect(
      resolveOfflineAgentAuthority({
        ...input,
        runner: { ...runner, model: "changed" },
      }),
    ).not.toEqual(resolved);
    expect(
      resolveOfflineAgentAuthority({
        ...input,
        packageContentDigest: "d".repeat(64),
      }),
    ).not.toEqual(resolved);
    expect(
      resolveOfflineAgentAuthority({
        ...input,
        attachmentDigest: "d".repeat(64),
      }),
    ).not.toEqual(resolved);
  });

  it.each([
    { effective: installed(definition.replace("platform_mcp: false\n", "")) },
    { effective: { ...input.effective, execTrust: "untrusted" as const } },
    {
      runner: {
        ...runner,
        provider: providerWithSecretReference,
      },
    },
    { runner: { ...runner, env: { PATH: "/unreviewed" } } },
    { effective: { ...input.effective, resolvedRevision: undefined } },
    { workspace: "repo_read" as const },
    { packageContentDigest: "missing" },
    { selectedSkillCount: 1 },
    { effectiveExternalMcps: ["additional"] },
  ] satisfies readonly Partial<
    Parameters<typeof resolveOfflineAgentAuthority>[0]
  >[])(
    "withholds authority for unsupported or unproved inputs (%#)",
    (change) => {
      expect(resolveOfflineAgentAuthority({ ...input, ...change })).toBeNull();
    },
  );
});
