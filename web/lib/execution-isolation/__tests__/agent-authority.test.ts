import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { LoadedRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import type { EffectiveAgentDefinition } from "@/lib/agents/effective";
import type { SupervisorDiagnosticsStatus } from "@/lib/execution-host";

import { describe, expect, it } from "vitest";

import { getAdapterSupportById } from "@/lib/acp-runners/adapter-support";
import { parseAgentDefinition } from "@/lib/agents/definition";
import {
  assertNativeSubagentPolicySupported,
  evaluateNativeSubagentPolicyAvailability,
} from "@/lib/agents/execution-policy";
import {
  resolveAgentMcpAuthorityView,
  resolveAgentToolEnforcementProfile,
} from "@/lib/agents/tool-authority";
import {
  offlineAgentIsolationDecision,
  resolveOfflineAgentAuthority,
} from "@/lib/execution-isolation/agent-authority";
import { resolveCapabilityGuardDecision } from "../../../../supervisor/src/guardrail-hooks";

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

  it("separates external MCPs from platform facade, blocks missing required bindings, enforces sparse tool/MCP allowlists within ceilings without minting scopes, and verifies capability_guard enforcement", async () => {
    // 1. Separate required, shared, additional, withheld MCPs from platform facade.
    const view = resolveAgentMcpAuthorityView({
      declaredRequired: ["github"],
      sharedWithAgents: ["linear", "sentry"],
      additionalRefs: ["figma"],
      toolAuthorityOverride: {
        withheldOptionalMcps: ["sentry"],
      },
      platformFacade: {
        enabled: true,
        scopes: ["tasks:read", "tasks:comment"],
      },
      connectedRefs: new Set(["github", "linear", "sentry", "figma"]),
      mode: "enforce",
    });

    expect(view.declaredRequired).toEqual(["github"]);
    expect(view.shared).toEqual(["linear"]);
    expect(view.additional).toEqual(["figma"]);
    expect(view.withheldOptional).toEqual(["sentry"]);
    expect(view.effectiveExternalMcps).toEqual(["figma", "github", "linear"]);
    expect(view.platformFacade).toEqual({
      enabled: true,
      serverName: "maister",
      scopes: ["tasks:comment", "tasks:read"],
    });
    expect(view.missingRequired).toEqual([]);

    // Refuses withholding a required declared MCP.
    expect(() =>
      resolveAgentMcpAuthorityView({
        declaredRequired: ["github"],
        sharedWithAgents: ["linear"],
        additionalRefs: [],
        toolAuthorityOverride: { withheldOptionalMcps: ["github"] },
        platformFacade: { enabled: true, scopes: ["tasks:read"] },
        connectedRefs: new Set(["github", "linear"]),
        mode: "enforce",
      }),
    ).toThrow(/cannot withhold required/i);

    // Blocks when a required declared MCP binding is missing.
    expect(() =>
      resolveAgentMcpAuthorityView({
        declaredRequired: ["github"],
        sharedWithAgents: [],
        additionalRefs: [],
        toolAuthorityOverride: null,
        platformFacade: { enabled: false, scopes: [] },
        connectedRefs: new Set(["linear"]),
        mode: "enforce",
      }),
    ).toThrow(/required.*binding/i);

    // Never mints broader MCP scopes beyond authorized external MCPs.
    expect(() =>
      resolveAgentMcpAuthorityView({
        declaredRequired: ["github"],
        sharedWithAgents: [],
        additionalRefs: [],
        toolAuthorityOverride: { allowedMcpServers: ["github", "ungranted-db"] },
        platformFacade: { enabled: false, scopes: [] },
        connectedRefs: new Set(["github", "ungranted-db"]),
        mode: "enforce",
      }),
    ).toThrow(/exceeds/i);

    // 2. Sparse tool/MCP allowlist within policy ceilings + enforcement profile.
    const checkedAt = new Date().toISOString();
    const okDiagnostics = async (): Promise<SupervisorDiagnosticsStatus> => ({
      kind: "ready",
      diagnostics: {
        status: "ready",
        version: "1.0.0",
        checkedAt,
        adapters: [
          {
            id: "claude",
            binary: "claude-agent-acp",
            source: "path",
            path: "/usr/bin/claude-agent-acp",
            available: true,
            version: "0.75.1",
            error: null,
            smoke: {
              status: "not_required",
              reason: null,
              checkedAt: null,
              protocolVersion: null,
              readOnlySession: {
                status: "not_required",
                reason: null,
                checkedAt: null,
                protocolVersion: null,
                probeVersion: null,
                staleReason: null,
              },
              capabilityEnforcement: {
                status: "ok",
                reason: null,
                checkedAt,
                protocolVersion: 1,
              },
            },
          },
        ],
        envRefs: [],
      },
    });

    // Exceeding isolation toolIds ceiling is refused.
    await expect(
      resolveAgentToolEnforcementProfile({
        projectId: "proj-1",
        agentId: "pkg:dev",
        adapter: "claude",
        permissionPolicy: "default",
        effectiveExternalMcps: ["github"],
        platformFacadeEnabled: true,
        toolAuthorityOverride: {
          allowedTools: ["Read", "Bash"],
          strictEnforcement: true,
        },
        isolationPolicyCeiling: { toolIds: ["Read", "Grep"] },
        checkDiagnostics: okDiagnostics,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "tool_authority_exceeds_ceiling" },
    });

    // Strict enforcement refuses dangerously_skip_permissions.
    await expect(
      resolveAgentToolEnforcementProfile({
        projectId: "proj-1",
        agentId: "pkg:dev",
        adapter: "claude",
        permissionPolicy: "dangerously_skip_permissions",
        effectiveExternalMcps: ["github"],
        platformFacadeEnabled: true,
        toolAuthorityOverride: {
          allowedTools: ["Read", "Grep"],
          strictEnforcement: true,
        },
        checkDiagnostics: okDiagnostics,
      }),
    ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });

    // Valid strict profile admits facade when enabled and enforces allowlists at capability_guard.
    const enforced = await resolveAgentToolEnforcementProfile({
      projectId: "proj-1",
      agentId: "pkg:dev",
      adapter: "claude",
      permissionPolicy: "default",
      effectiveExternalMcps: ["github", "linear"],
      platformFacadeEnabled: true,
      toolAuthorityOverride: {
        allowedTools: ["Read", "mcp__maister__task_get", "mcp__github__get_pr"],
        allowedMcpServers: ["github"],
        strictEnforcement: true,
      },
      checkDiagnostics: okDiagnostics,
    });

    expect(enforced.decisionClass).toBe("enforced");
    expect(enforced.enforcementProfile).toBeDefined();
    expect(enforced.enforcementProfile?.tools?.allow).toEqual([
      "mcp__github__get_pr",
      "mcp__maister__task_get",
      "Read",
    ]);
    expect(enforced.enforcementProfile?.mcps?.allowServers).toEqual([
      "github",
      "maister",
    ]);

    // Verify supervisor guardrail-hooks honors the exact enforcementProfile.
    expect(
      resolveCapabilityGuardDecision(enforced.enforcementProfile!, {
        title: "Read",
      }),
    ).toEqual({ decision: "allow" });
    expect(
      resolveCapabilityGuardDecision(enforced.enforcementProfile!, {
        title: "Bash",
      }),
    ).toMatchObject({ decision: "deny", governedClass: "tools" });
    expect(
      resolveCapabilityGuardDecision(enforced.enforcementProfile!, {
        title: "mcp__github__get_pr",
      }),
    ).toEqual({ decision: "allow" });
    expect(
      resolveCapabilityGuardDecision(enforced.enforcementProfile!, {
        title: "mcp__linear__list_issues",
      }),
    ).toMatchObject({ decision: "deny" });
  });

  it("blocks unproven, stale, pending_smoke, or skip-permissions native-subagent prohibition with honest live gap disclosure and enforces verified prohibition", async () => {
    // Catalog marks nativeSubagentProhibitionSmoke as required on every adapter.
    for (const id of ["claude", "codex", "gemini", "opencode", "mimo", "agy"]) {
      expect(getAdapterSupportById(id)?.nativeSubagentProhibitionSmoke).toBe(
        "required",
      );
    }

    // "inherited" and "allowed" confer no new privilege and pass without extra smoke.
    for (const policy of ["inherited", "allowed"] as const) {
      const res = await assertNativeSubagentPolicySupported({
        policy,
        hostId: "host-local",
        adapter: "claude",
        permissionPolicy: "default",
        mode: "native",
        policyDigest: "a".repeat(64),
        isResume: false,
        checkDiagnostics: async () => ({
          kind: "unavailable",
          reason: "network",
          message: "not needed",
        }),
      });

      expect(res).toMatchObject({ allowed: true, forbidNativeSubagents: false });
    }

    type DiagnosticsAdapter = Extract<
      SupervisorDiagnosticsStatus,
      { kind: "ready" }
    >["diagnostics"]["adapters"][number];

    const makeDiagnostics =
      (adapterEntry: Partial<DiagnosticsAdapter>) =>
      async (): Promise<SupervisorDiagnosticsStatus> => {
        const checkedAt = new Date().toISOString();

        return {
          kind: "ready",
          diagnostics: {
            status: "ready",
            version: "1.0.0",
            checkedAt,
            adapters: [
              {
                id: "claude",
                binary: "claude-agent-acp",
                source: "path",
                path: "/usr/bin/claude-agent-acp",
                available: true,
                version: "0.75.1",
                error: null,
                smoke: {
                  status: "not_required",
                  reason: null,
                  checkedAt: null,
                  protocolVersion: null,
                  readOnlySession: {
                    status: "not_required",
                    reason: null,
                    checkedAt: null,
                    protocolVersion: null,
                    probeVersion: null,
                    staleReason: null,
                  },
                  capabilityEnforcement: {
                    status: "ok",
                    reason: null,
                    checkedAt,
                    protocolVersion: 1,
                  },
                },
                ...adapterEntry,
              },
            ],
            envRefs: [],
          },
        };
      };

    const policyDigest = "f".repeat(64);

    // 1. dangerously_skip_permissions refused immediately.
    await expect(
      assertNativeSubagentPolicySupported({
        policy: "forbidden",
        hostId: "host-local",
        adapter: "claude",
        permissionPolicy: "dangerously_skip_permissions",
        mode: "native",
        policyDigest,
        isResume: false,
        checkDiagnostics: makeDiagnostics({}),
      }),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "native_subagent_prohibition_unsupported" },
    });

    // 2. pending_smoke adapter (gemini / opencode / mimo / agy) refused immediately.
    await expect(
      assertNativeSubagentPolicySupported({
        policy: "forbidden",
        hostId: "host-local",
        adapter: "gemini",
        permissionPolicy: "default",
        mode: "native",
        policyDigest,
        isResume: false,
        checkDiagnostics: makeDiagnostics({ id: "gemini" }),
      }),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "native_subagent_prohibition_unsupported" },
    });

    // 3. Unproven (missing nativeSubagentProhibition evidence) refused & honestly disclosed.
    const unavailable = await evaluateNativeSubagentPolicyAvailability({
      hostId: "host-local",
      adapter: "claude",
      permissionPolicy: "default",
      mode: "native",
      policyDigest,
      isResume: false,
      checkDiagnostics: makeDiagnostics({}),
    });

    expect(unavailable.available).toBe(false);
    expect(unavailable.liveGap).toBeTruthy();

    await expect(
      assertNativeSubagentPolicySupported({
        policy: "forbidden",
        hostId: "host-local",
        adapter: "claude",
        permissionPolicy: "default",
        mode: "native",
        policyDigest,
        isResume: false,
        checkDiagnostics: makeDiagnostics({}),
      }),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "native_subagent_prohibition_unproven" },
    });

    // 4. Stale or mismatched tuple (wrong policyDigest / stale / unverified resume) refused!
    const checkedAt = new Date().toISOString();
    const staleCheck = makeDiagnostics({
      smoke: {
        status: "not_required",
        reason: null,
        checkedAt: null,
        protocolVersion: null,
        readOnlySession: {
          status: "not_required",
          reason: null,
          checkedAt: null,
          protocolVersion: null,
          probeVersion: null,
          staleReason: null,
        },
        capabilityEnforcement: {
          status: "ok",
          reason: null,
          checkedAt,
          protocolVersion: 1,
        },
        nativeSubagentProhibition: {
          status: "ok",
          reason: null,
          checkedAt,
          probeVersion: 1,
          hostId: "host-local",
          adapterVersion: "0.75.1",
          mode: "native",
          policyDigest: "0".repeat(64), // mismatched digest!
          resumeVerified: true,
          staleReason: null,
        },
      },
    });

    await expect(
      assertNativeSubagentPolicySupported({
        policy: "forbidden",
        hostId: "host-local",
        adapter: "claude",
        permissionPolicy: "default",
        mode: "native",
        policyDigest,
        isResume: true,
        checkDiagnostics: staleCheck,
      }),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "native_subagent_prohibition_unproven" },
    });

    // 5. Fresh matching tuple succeeds and enforces native subagent denial in guardrail-hooks!
    const validCheck = makeDiagnostics({
      smoke: {
        status: "not_required",
        reason: null,
        checkedAt: null,
        protocolVersion: null,
        readOnlySession: {
          status: "not_required",
          reason: null,
          checkedAt: null,
          protocolVersion: null,
          probeVersion: null,
          staleReason: null,
        },
        capabilityEnforcement: {
          status: "ok",
          reason: null,
          checkedAt,
          protocolVersion: 1,
        },
        nativeSubagentProhibition: {
          status: "ok",
          reason: null,
          checkedAt,
          probeVersion: 1,
          hostId: "host-local",
          adapterVersion: "0.75.1",
          mode: "native",
          policyDigest,
          resumeVerified: true,
          staleReason: null,
        },
      },
    });

    const verified = await assertNativeSubagentPolicySupported({
      policy: "forbidden",
      hostId: "host-local",
      adapter: "claude",
      permissionPolicy: "default",
      mode: "native",
      policyDigest,
      isResume: true,
      checkDiagnostics: validCheck,
    });

    expect(verified).toMatchObject({
      allowed: true,
      forbidNativeSubagents: true,
    });

    // Guardrail-hooks blocks native subagent spawning before child execution, while allowing benign Read.
    const forbidProfile = {
      enforcedClasses: ["tools" as const],
      escalationThreshold: 3,
      forbidNativeSubagents: true,
    };

    expect(
      resolveCapabilityGuardDecision(forbidProfile, { title: "Agent" }),
    ).toMatchObject({
      decision: "deny",
      governedClass: "tools",
    });
    expect(
      resolveCapabilityGuardDecision(forbidProfile, { title: "spawn_agent" }),
    ).toMatchObject({
      decision: "deny",
      governedClass: "tools",
    });
    expect(
      resolveCapabilityGuardDecision(forbidProfile, { title: "Read" }),
    ).toEqual({ decision: "pass_through" });
  });
});
