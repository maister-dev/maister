import { writeFile } from "node:fs/promises";

import { eq } from "drizzle-orm";
import { expect, it } from "vitest";

import { platformRuntimeSettings, projects } from "@/lib/db/schema";
import { issueAgentRunToken, revokeAgentRunToken } from "@/lib/agents/tokens";
import { ownsProjectFacadeToken } from "@/lib/execution-isolation/project-facade";
import { rereadTaskAgentIsolationAuthority } from "@/lib/execution-isolation/agent-authority";
import { previewTaskIsolation } from "@/lib/tasks/launch-isolation";
import { taskLaunchPolicyRawMetadataToken } from "@/lib/tasks/launch-resolution";
import {
  seedOfflineAgentProject,
  seedOfflineAgentRun,
} from "@/test-support/offline-agent-admission";
import { declareCurrentTestDatabaseWriter } from "@/test-support/pg-container";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

it("captures the current trusted offline agent and refuses authority after a companion change", async () => {
  await withSelectedHostCase("offline_agent_authority", async ({ database, root }) => {
    await declareCurrentTestDatabaseWriter(database);
    const { db } = database;
    const fixture = await seedOfflineAgentProject(database, root);
    const {
      source,
      definition,
      projectId,
      runnerId,
      agentId,
      taskId,
      selection,
      preview,
    } = fixture;

    const previewSlots = async (result: Awaited<ReturnType<typeof preview>>) =>
      (await previewTaskIsolation(db, {
        projectId,
        slots: result.isolationSlots,
        placement: null,
        agentId,
      })).slots;
    const legacySlot = {
      slotKey: "default", class: "legacy", eligible: true,
      limitingLayer: null, reason: null, action: null,
    };
    const optionalCapture = {
      workspace: null,
      slots: [{ version: 1, slot: "default", runnerId, required: false }],
    };
    const preparing = await preview();

    expect(preparing.isolationCapture).toBeNull();
    expect(await previewSlots(preparing)).toEqual([legacySlot]);
    await db
      .update(platformRuntimeSettings)
      .set({ isolationAdmissionState: "active" })
      .where(eq(platformRuntimeSettings.id, "singleton"));
    const optional = await preview();

    expect(optional.isolationCapture).toMatchObject(optionalCapture);
    await writeFile(source, definition.replace("platform_mcp: false\n", ""));
    const unsupported = await preview();

    expect(unsupported.isolationCapture).toMatchObject(optionalCapture);
    expect(await previewSlots(unsupported)).toEqual([legacySlot]);
    await writeFile(source, definition);
    await db
      .update(projects)
      .set({
        isolationRevision: 1n,
        isolationPolicy: { required: true, network: "none" },
      })
      .where(eq(projects.id, projectId));
    const captured = await preview();

    if (!captured.isolationCapture)
      throw new Error("Expected an admitted isolation preview");
    const originalDecision = captured.isolationCapture.slots[0];

    expect(originalDecision).toMatchObject({
      slot: "default",
      runnerId,
      required: true,
      sourceRevisions: {
        platform: 0,
        project: { id: projectId, revision: 1 },
        runner: { id: runnerId, revision: 0 },
      },
      policy: {
        workspace: "worktree",
        network: "none",
        toolIds: [],
        mcpIds: [],
      },
    });
    expect(captured.rawMetadata).toBe(
      await taskLaunchPolicyRawMetadataToken(db, taskId, selection),
    );
    expect(captured.metadataToken).not.toBe(optional.metadataToken);
    expect(await previewSlots(captured)).toEqual([
      {
        slotKey: "default",
        class: "isolated",
        eligible: false,
        limitingLayer: "host",
        reason: "launch_isolation_unavailable",
        action: "choose_host",
      },
    ]);
    const { runId } = await seedOfflineAgentRun(database, fixture, captured);
    const owner = { runId, projectId, agentId };
    const issued = await issueAgentRunToken({ db, ...owner });
    expect(await ownsProjectFacadeToken(db, owner, issued.secret)).toBe(true);
    for (const changed of [{ runId: "different" }, { projectId: "different" }, { agentId: "different" }])
      expect(await ownsProjectFacadeToken(db, { ...owner, ...changed }, issued.secret)).toBe(false);
    await revokeAgentRunToken(issued.tokenId, db);
    expect(await ownsProjectFacadeToken(db, owner, issued.secret)).toBe(false);
    const read = () =>
      rereadTaskAgentIsolationAuthority(db, { kind: "run", id: runId });

    expect(await read()).toMatchObject({
      authority: {
        authorityDigest: originalDecision.sourceRevisions.authorityDigest,
      },
      runner: { id: runnerId, adapter: "codex", provider: { kind: "openai" } },
    });
    await writeFile(
      source,
      definition.replace(
        "Edit the assigned workspace.",
        "Edit the confirmed file.",
      ),
    );
    const changed = await preview();

    expect(changed.rawMetadata).toBe(captured.rawMetadata);
    expect(changed.metadataToken).not.toBe(captured.metadataToken);
    expect(
      changed.isolationCapture?.slots[0]?.sourceRevisions.authorityDigest,
    ).not.toBe(originalDecision?.sourceRevisions.authorityDigest);
    expect((await read())?.authority.authorityDigest).toBe(
      changed.isolationCapture?.slots[0]?.sourceRevisions.authorityDigest,
    );
    await writeFile(source, definition.replace("platform_mcp: false\n", ""));

    const requiredUnsupported = await preview();

    expect(requiredUnsupported.isolationCapture).toBeNull();
    expect(await previewSlots(requiredUnsupported)).toEqual([
      {
        slotKey: "default",
        class: "isolated",
        eligible: false,
        limitingLayer: "project",
        reason: "launch_isolation_unavailable",
        action: null,
      },
    ]);
    expect(await read()).toBeNull();
    const facadeSource = definition.replace("platform_mcp: false", "platform_mcp: true");
    await writeFile(source, facadeSource);
    await expect(preview()).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "launch_isolation_access_exceeds_ceiling", field: "mcpIds", limitingLayer: "platform" },
    });
    await db.update(platformRuntimeSettings)
      .set({ isolationRevision: 1n, isolationPolicy: { mcpIds: ["maister"] } })
      .where(eq(platformRuntimeSettings.id, "singleton"));
    const facade = await preview();
    expect(facade.isolationCapture?.slots[0]).toMatchObject({
      required: true,
      policy: { workspace: "worktree", network: "none", mcpIds: ["maister"] },
    });
    await writeFile(source, definition.replace("platform_mcp: false\n", ""));
    expect((await preview()).isolationCapture).toBeNull();
    await db
      .update(projects)
      .set({ isolationRevision: 2n, isolationPolicy: null })
      .where(eq(projects.id, projectId));
    await db
      .update(platformRuntimeSettings)
      .set({ isolationAdmissionState: "drain" })
      .where(eq(platformRuntimeSettings.id, "singleton"));
    await writeFile(source, definition);
    const draining = await preview();

    expect(draining.isolationCapture).toMatchObject(optionalCapture);
    expect(await previewSlots(draining)).toEqual([legacySlot]);
  });
}, 180_000);

it("IT-DAD-06: separates external MCPs from platform facade, blocks missing required bindings, enforces sparse tool/MCP allowlists within ceilings without minting scopes, and verifies capability_guard enforcement", async () => {
  const {
    resolveAgentMcpAuthorityView,
    resolveAgentToolEnforcementProfile,
  } = await import("@/lib/agents/tool-authority");
  const { resolveCapabilityGuardDecision } =
    await import("../../../../supervisor/src/guardrail-hooks");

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
  const okDiagnostics = async () =>
    ({
      kind: "ready" as const,
      diagnostics: {
        status: "ready" as const,
        version: "1.0.0",
        checkedAt: new Date().toISOString(),
        adapters: [
          {
            id: "claude" as const,
            binary: "claude-agent-acp",
            source: "path" as const,
            path: "/usr/bin/claude-agent-acp",
            available: true,
            version: "0.75.1",
            error: null,
            smoke: {
              status: "not_required" as const,
              reason: null,
              checkedAt: null,
              protocolVersion: null,
              readOnlySession: {
                status: "not_required" as const,
                reason: null,
                checkedAt: null,
                protocolVersion: null,
                probeVersion: null,
                staleReason: null,
              },
              capabilityEnforcement: {
                status: "ok" as const,
                reason: null,
                checkedAt: new Date().toISOString(),
                protocolVersion: 1,
              },
              steering: { supported: true, checkedAt: new Date().toISOString() },
            },
          },
        ],
        envRefs: [],
        runtimeRoot: "/tmp",
        activeSessions: 0,
      },
    }) as any;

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

it("IT-EDGE-DAD-01: blocks unproven, stale, pending_smoke, or skip-permissions native-subagent prohibition with honest live gap disclosure and enforces verified prohibition", async () => {
  const {
    assertNativeSubagentPolicySupported,
    evaluateNativeSubagentPolicyAvailability,
  } = await import("@/lib/agents/execution-policy");
  const { resolveCapabilityGuardDecision } =
    await import("../../../../supervisor/src/guardrail-hooks");
  const { getAdapterSupportById } =
    await import("@/lib/acp-runners/adapter-support");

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
        kind: "unavailable" as const,
        reason: "network" as const,
        message: "not needed",
      }),
    });

    expect(res).toMatchObject({ allowed: true, forbidNativeSubagents: false });
  }

  const makeDiagnostics = (adapterEntry: Record<string, unknown>) => async () =>
    ({
      kind: "ready" as const,
      diagnostics: {
        status: "ready" as const,
        version: "1.0.0",
        checkedAt: new Date().toISOString(),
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
                checkedAt: new Date().toISOString(),
                protocolVersion: 1,
              },
              steering: { supported: true, checkedAt: new Date().toISOString() },
            },
            ...adapterEntry,
          },
        ],
        envRefs: [],
        runtimeRoot: "/tmp",
        activeSessions: 0,
      },
    }) as any;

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
        checkedAt: new Date().toISOString(),
        protocolVersion: 1,
      },
      nativeSubagentProhibition: {
        status: "ok",
        reason: null,
        checkedAt: new Date().toISOString(),
        probeVersion: 1,
        hostId: "host-local",
        adapterVersion: "0.75.1",
        mode: "native",
        policyDigest: "0".repeat(64), // mismatched digest!
        resumeVerified: true,
        staleReason: null,
      },
      steering: { supported: true, checkedAt: new Date().toISOString() },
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
        checkedAt: new Date().toISOString(),
        protocolVersion: 1,
      },
      nativeSubagentProhibition: {
        status: "ok",
        reason: null,
        checkedAt: new Date().toISOString(),
        probeVersion: 1,
        hostId: "host-local",
        adapterVersion: "0.75.1",
        mode: "native",
        policyDigest,
        resumeVerified: true,
        staleReason: null,
      },
      steering: { supported: true, checkedAt: new Date().toISOString() },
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
