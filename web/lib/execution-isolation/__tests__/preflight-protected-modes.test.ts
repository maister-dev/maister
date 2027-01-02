import type { ParsedAgentDefinition } from "@/lib/agents/definition";
import type { ResolvedCapabilitySet } from "@/lib/db/schema";

import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const effectiveMock = vi.hoisted(() => ({
  resolveEffectiveAgentDefinition: vi.fn(),
}));

vi.mock("@/lib/agents/effective", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/agents/effective")>();

  return {
    ...actual,
    resolveEffectiveAgentDefinition:
      effectiveMock.resolveEffectiveAgentDefinition,
  };
});

import { flowYamlV1Schema } from "@/lib/config.schema";
import { manifestDigest } from "@/lib/flows/digest";
import {
  agents,
  capabilityImports,
  capabilityRecords,
  flowRevisions,
  platformAcpRunners,
  platformRuntimeSettings,
  projectMcpBindings,
  runs,
} from "@/lib/db/schema";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { readOfflineAdmission } from "@/lib/execution-host/session-isolation";
import {
  captureCompanyAgentIsolation,
  preflightCompanyAgentIsolation,
} from "../company-agent-admission";
import { resolveOfflineFlowAuthority } from "../flow-authority";
import { assertProtectedWorkspacePreflight } from "../preflight";
import {
  approvedHttpMcpOrigin,
  matchesDeclaredHttpMcpServer,
  resolveProjectApprovedHttpMcps,
} from "../project-facade";
import { resolveIsolationPolicy } from "../../../../runtime/isolation-access-policy";

function makeFakeDb(
  rowsForTable: (table: unknown, columns?: Record<string, unknown>) => unknown[],
) {
  const chain = (rows: unknown[]) => ({
    innerJoin: () => chain(rows),
    where: () => chain(rows),
    orderBy: () => chain(rows),
    limit: () => chain(rows),
    for: () => chain(rows),
    then: (onFulfilled?: (value: unknown[]) => unknown) =>
      Promise.resolve(rows).then(onFulfilled),
  });

  return {
    select: (columns?: Record<string, unknown>) => ({
      from: (table: unknown) => chain(rowsForTable(table, columns)),
    }),
  } as never;
}

describe("project-facade HTTP MCP & company admission & Flow protected modes", () => {
  it("validates approved HTTP MCP origins strictly and rejects stdio/credentials/headers", () => {
    expect(
      approvedHttpMcpOrigin({
        transport: "http",
        url: "https://mcp.example.com:8443/v1/sse",
      }),
    ).toBe("https://mcp.example.com:8443");

    expect(
      approvedHttpMcpOrigin({
        transport: "http",
        url: "https://mcp.example.com/sse",
        env: {},
        headers: {},
      }),
    ).toBe("https://mcp.example.com");

    for (const bad of [
      { transport: "stdio", command: "npx", args: [] },
      { transport: "http", url: "http://insecure.example.com/mcp" },
      { transport: "http", url: "https://user:pass@mcp.example.com/mcp" },
      { transport: "http", url: "https://mcp.example.com/mcp#frag" },
      {
        transport: "http",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer secret" },
      },
      {
        transport: "http",
        url: "https://mcp.example.com/mcp",
        bearerTokenEnv: "TOKEN",
      },
      {
        transport: "http",
        url: "https://mcp.example.com/mcp",
        platformOrigin: "maister_facade",
      },
    ]) {
      expect(approvedHttpMcpOrigin(bad)).toBeNull();
    }

    expect(
      matchesDeclaredHttpMcpServer(
        {
          name: "github",
          transport: "http",
          url: "https://mcp.example.com/sse",
        },
        ["https://mcp.example.com"],
      ),
    ).toBe(true);
    expect(
      matchesDeclaredHttpMcpServer(
        {
          name: "github",
          transport: "http",
          url: "https://mcp.example.com/sse",
          headers: {},
        },
        ["https://mcp.example.com"],
      ),
    ).toBe(false);
    expect(
      matchesDeclaredHttpMcpServer(
        {
          name: "github",
          transport: "http",
          url: "https://evil.example.com/sse",
        },
        ["https://mcp.example.com"],
      ),
    ).toBe(false);
  });

  it("resolves project-approved HTTP MCPs and verifies snapshot bindings", async () => {
    const manifest = flowYamlV1Schema.parse({
      schemaVersion: 1,
      name: "HTTP MCP Flow",
      compat: { engine_min: "3.18.0" },
      sessions: { default: { runner: { capability_agent: "codex" } } },
      nodes: [
        {
          id: "implement",
          type: "ai_coding",
          session: "default",
          action: { prompt: "Use MCP." },
          settings: { workspaceAccess: "write", mcps: ["docs-mcp"] },
        },
      ],
    });

    const db = makeFakeDb((table) => {
      if (table === capabilityRecords) {
        return [
          {
            id: "cap-1",
            capabilityRefId: "docs-mcp",
            kind: "mcp",
            source: "project",
            revision: "sha-docs-1",
            material: {
              transport: "http",
              url: "https://docs.example.com/mcp",
            },
            selectable: true,
            selectedByDefault: false,
          },
        ];
      }
      if (table === projectMcpBindings) {
        return [
          {
            refId: "docs-mcp",
            targetKind: "project",
            targetId: "cap-1",
            enabled: true,
          },
        ];
      }
      return [];
    });

    const snapshot: ResolvedCapabilitySet = {
      flowRevisionId: "rev-1",
      flowOrigin: "authored",
      capabilities: [],
      mcps: [{ refId: "docs-mcp", scope: "project", sha: "sha-docs-1" }],
    };

    await expect(
      resolveProjectApprovedHttpMcps(db, "proj-1", manifest, snapshot),
    ).resolves.toEqual({
      ok: true,
      httpMcps: [{ refId: "docs-mcp", origin: "https://docs.example.com" }],
    });

    // Reject if snapshot SHA differs
    await expect(
      resolveProjectApprovedHttpMcps(db, "proj-1", manifest, {
        ...snapshot,
        mcps: [{ refId: "docs-mcp", scope: "project", sha: "stale" }],
      }),
    ).resolves.toEqual({ ok: false });

    // Reject if winning MCP comes from flow-package
    const pkgDb = makeFakeDb((table) => {
      if (table === capabilityRecords) {
        return [
          {
            id: "cap-pkg",
            capabilityRefId: "docs-mcp",
            kind: "mcp",
            source: "flow-package",
            revision: "sha-pkg",
            material: {
              transport: "http",
              url: "https://docs.example.com/mcp",
            },
            selectable: true,
            selectedByDefault: false,
          },
        ];
      }
      return [];
    });

    await expect(
      resolveProjectApprovedHttpMcps(pkgDb, "proj-1", manifest, null),
    ).resolves.toEqual({ ok: false });
  });

  it("wires allowlist egress + HTTP MCP + Flow platform_mcp through resolveOfflineFlowAuthority & assertProtectedWorkspacePreflight", async () => {
    const manifest = flowYamlV1Schema.parse({
      schemaVersion: 1,
      name: "Protected Flow",
      compat: { engine_min: "3.18.0" },
      ambient_memory_enabled: false,
      sessions: { default: { runner: { capability_agent: "codex" } } },
      nodes: [
        {
          id: "author",
          type: "ai_coding",
          session: "default",
          action: { prompt: "Implement {{ review_comments }}" },
          settings: {
            workspaceAccess: "write",
            mcps: ["docs-mcp"],
            agent: "pkg:author",
          },
          transitions: { success: "review" },
        },
        {
          id: "review",
          type: "human",
          finish: {
            human: {
              decisions: ["approve", "rework"],
              commentsVar: "review_comments",
            },
          },
          rework: {
            allowedTargets: ["author"],
            workspacePolicies: ["keep"],
            maxLoops: 1,
            commentsVar: "review_comments",
          },
          transitions: { approve: "done", rework: "author" },
        },
      ],
    });
    const resolvedCapabilitySet: ResolvedCapabilitySet = {
      flowRevisionId: "rev-1",
      flowOrigin: "authored",
      capabilities: [],
      mcps: [{ refId: "docs-mcp", scope: "project", sha: "sha-docs" }],
    };
    const runnerSnapshot = {
      id: "qualified-codex",
      adapter: "codex" as const,
      capabilityAgent: "codex" as const,
      model: "gpt-5",
      providerKind: "openai",
      provider: { kind: "openai" as const },
      permissionPolicy: "default" as const,
    };
    const digest = manifestDigest(manifest);
    const revision = {
      id: "rev-1",
      flowRefId: "protected-flow",
      resolvedRevision: "a".repeat(40),
      manifestDigest: digest,
      setupStatus: "not_required" as const,
      packageStatus: "Installed" as const,
      execTrust: "trusted" as const,
    };

    const authority = resolveOfflineFlowAuthority({
      projectId: "proj-1",
      flowId: "flow-1",
      revision,
      manifest,
      flowAssets: {
        version: 1,
        flowRevisionId: "rev-1",
        manifestDigest: digest,
        contentDigest: "c".repeat(64),
      },
      runner: runnerSnapshot,
      sessionName: "default",
      resolvedCapabilitySet,
      executionPolicy: {
        preset: "supervised",
      },
      platformMcp: { enabled: true, askVersion: "2", agentId: "pkg:author" },
      httpMcps: [{ refId: "docs-mcp", origin: "https://docs.example.com" }],
      egress: { serviceIds: ["svc-docs"], destinationIds: [] },
    });

    expect(authority).not.toBeNull();
    expect(authority?.authority.grants).toEqual({
      mcpIds: ["maister"],
      serviceIds: ["svc-docs"],
    });
    expect(authority?.workload).toMatchObject({
      approvedMcpIds: ["maister"],
      demand: { workspace: "worktree", network: "allowlist" },
    });

    // Verify preflight accepts allowlist + HTTP MCP when profile matches, and refuses HTTP MCP with network="none"
    const bootId = "11111111-1111-4111-8111-111111111111";
    const nowIso = new Date().toISOString();
    const runnerRow = {
      ...testPlatformRunnerRow("qualified-codex", "codex"),
      enabled: true,
      permissionPolicy: "default" as const,
      env: {},
      isolationRevision: 1n,
    };
    const allowlistResolved = resolveIsolationPolicy({
      platform: {
        mcpIds: ["maister"],
        network: "allowlist",
        serviceIds: ["svc-docs"],
      },
      restrictions: [],
      assignedGrants: { mcpIds: ["maister"], serviceIds: ["svc-docs"] },
      demand: { required: true, workspace: "worktree" },
    });

    if (!allowlistResolved.allowed)
      throw new Error("Expected allowed allowlist policy");

    const noneResolved = resolveIsolationPolicy({
      platform: { mcpIds: ["maister"], network: "none" },
      restrictions: [],
      assignedGrants: { mcpIds: ["maister"] },
      demand: { required: true, workspace: "worktree", network: "none" },
    });

    if (!noneResolved.allowed) throw new Error("Expected allowed none policy");

    const host = {
      id: "host-1",
      hostKey: "eh_local",
      kind: "local_direct",
      readiness: "ready",
      retiredAt: null,
      lastBootId: bootId,
      capabilities: {
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "direct",
          storeId: "store-1",
          bootId,
          observedAt: nowIso,
        },
        isolation: {
          version: 1,
          hostKey: "eh_local",
          storeId: "store-1",
          bootId,
          build: "build-1",
          os: "darwin",
          osVersion: "26.0.0",
          arch: "arm64",
          driver: "darwin_seatbelt",
          driverVersion: "1.0",
          profiles: [
            {
              workloadClass: "acp_session",
              workspace: "worktree",
              network: "allowlist",
              projectRunMcp: true,
              hardLimits: [],
            },
            {
              workloadClass: "acp_session",
              workspace: "worktree",
              network: "none",
              projectRunMcp: true,
              hardLimits: [],
            },
          ],
        },
        directProjectRunners: {
          checkedAt: nowIso,
          revisions: {
            "qualified-codex": projectRunnerRevision(runnerRow),
          },
        },
      },
    } as never;

    const fakePreflightDb = (policy: typeof allowlistResolved.policy, policyDigest: string) =>
      makeFakeDb((table) => {
        if (table === runs) {
          return [
            {
              taskLaunchIntentId: null,
              isolationCaptureVersion: 1,
              isolationDecisions: {
                slots: [
                  {
                    version: 1,
                    slot: "default",
                    runnerId: "qualified-codex",
                    required: true,
                    policy,
                    policyDigest,
                    sourceRevisions: {
                      platform: 1,
                      project: { id: "proj-a", revision: 1 },
                      runner: { id: "qualified-codex", revision: 1 },
                      authorityDigest: "a".repeat(64),
                    },
                  },
                ],
                workspace: null,
              },
            },
          ];
        }
        if (table === capabilityImports) return [];
        if (table === capabilityRecords) {
          return [
            {
              id: "cap-1",
              capabilityRefId: "docs-mcp",
              kind: "mcp",
              source: "project",
              revision: "sha-docs",
              material: {
                transport: "http",
                url: "https://docs.example.com/mcp",
              },
              selectable: true,
              selectedByDefault: false,
            },
          ];
        }
        if (table === projectMcpBindings) {
          return [
            {
              refId: "docs-mcp",
              targetKind: "project",
              targetId: "cap-1",
              enabled: true,
            },
          ];
        }
        if (table === flowRevisions) {
          return [
            {
              manifest,
              setupStatus: "not_required",
              execTrust: "trusted",
            },
          ];
        }
        if (table === agents) {
          return [{ id: "pkg:author" }];
        }
        if (table === platformAcpRunners) return [runnerRow];
        return [];
      });

    vi.stubEnv("MAISTER_API_BASE_URL", "https://board.example");
    effectiveMock.resolveEffectiveAgentDefinition.mockResolvedValue({
      parsed: { platformMcp: true },
      requestedPlatformMcp: true,
    });
    try {
      await expect(
        assertProtectedWorkspacePreflight(
          fakePreflightDb(
            allowlistResolved.policy,
            allowlistResolved.policyDigest,
          ),
          {
            run: {
              id: "run-allowlist",
              runKind: "flow",
              projectId: "proj-a",
              flowRevisionId: "rev-1",
              resultContract: null,
              knowledgeAccess: null,
            },
            host,
            mode: "ownWorktree",
            executableAssets: false,
          },
        ),
      ).resolves.toBeUndefined();

      await expect(
        assertProtectedWorkspacePreflight(
          fakePreflightDb(noneResolved.policy, noneResolved.policyDigest),
          {
            run: {
              id: "run-none-http",
              runKind: "flow",
              projectId: "proj-a",
              flowRevisionId: "rev-1",
              resultContract: null,
              knowledgeAccess: null,
            },
            host,
            mode: "ownWorktree",
            executableAssets: false,
          },
        ),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "isolation_unavailable", companion: "selected_mcp" },
      });
    } finally {
      effectiveMock.resolveEffectiveAgentDefinition.mockReset();
      vi.unstubAllEnvs();
    }
  });

  it("allows required protected company specialist admission with company MCP and allowlist egress when active, and keeps prepare/drain gated", async () => {
    const companyDef: ParsedAgentDefinition = {
      id: "company:auditor",
      name: "Auditor",
      description: "Company operational specialist",
      routeWhen: null,
      kind: "operational",
      completion: null,
      taskQualification: null,
      specialist: {
        role: "auditor",
        routing: "default",
      } as never,
      runner: null,
      workspace: "none",
      workspaceRef: null,
      mode: "session",
      triggers: ["manual"],
      capabilityProfile: null,
      platformMcp: true,
      riskTier: "standard",
      flow: null,
      recommended: null,
      hooks: null,
      config: null,
      memory: "none",
      prompt: "Audit company activity.",
    };
    const snapshot = {
      version: 1 as const,
      owner: { kind: "company" as const, companyId: "company-1" },
      specialistBinding: { id: "bind-1", revision: 1 },
      agent: { id: "company:auditor", version: "1", sha256: "a".repeat(64) },
      trigger: { source: "manual" as const },
    } as never;

    const makeCompanyDb = (
      admissionState: "prepare" | "active" | "drain",
      platformPolicy: Record<string, unknown>,
      runnerPolicy: Record<string, unknown> | null = null,
      capabilityAgent: "codex" | "claude" = "codex",
    ) =>
      makeFakeDb((table) => {
        if (table === platformAcpRunners) {
          return [
            {
              id: "codex-ready",
              capabilityAgent,
              revision: 3n,
              policy: runnerPolicy,
            },
          ];
        }
        if (table === platformRuntimeSettings || typeof table !== "function") {
          return [
            {
              admissionState,
              revision: 2n,
              policy: platformPolicy,
            },
          ];
        }
        return [];
      });

    await expect(
      preflightCompanyAgentIsolation(
        makeCompanyDb("active", {
          required: true,
          workspace: "none",
          network: "allowlist",
          serviceIds: ["svc-co"],
          mcpIds: ["maister"],
        }),
        "codex-ready",
      ),
    ).resolves.toBeUndefined();

    await expect(
      preflightCompanyAgentIsolation(
        makeCompanyDb("drain", { required: true }),
        "codex-ready",
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "launch_isolation_unavailable" },
    });

    const captured = await captureCompanyAgentIsolation(
      makeCompanyDb(
        "active",
        {
          required: true,
          workspace: "none",
          network: "allowlist",
          serviceIds: ["svc-co", "svc-extra"],
          mcpIds: ["maister"],
        },
        {
          network: "allowlist",
          serviceIds: ["svc-co"],
          mcpIds: ["maister"],
        },
      ),
      {
        runner: { id: "codex-ready", capabilityAgent: "codex" },
        snapshot,
        definition: companyDef,
        installationGrant: false,
      },
    );

    expect(captured).not.toBeNull();
    expect(captured?.workspace).toBeNull();
    expect(captured?.slots[0]).toMatchObject({
      required: true,
      policy: {
        workspace: "none",
        network: "allowlist",
        serviceIds: ["svc-co"],
        mcpIds: ["maister"],
      },
    });
    expect(captured?.slots[0]?.sourceRevisions.project).toBeNull();

    // Rejects non-codex required company capture
    await expect(
      captureCompanyAgentIsolation(
        makeCompanyDb(
          "active",
          { required: true, network: "none" },
          null,
          "claude",
        ),
        {
          runner: { id: "claude-ready", capabilityAgent: "claude" },
          snapshot,
          definition: companyDef,
          installationGrant: false,
        },
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "launch_isolation_unavailable" },
    });

    // Optional (required omitted) in active stays network: "none" with grants: {}
    const optionalCaptured = await captureCompanyAgentIsolation(
      makeCompanyDb("active", {
        network: "allowlist",
        serviceIds: ["svc-co"],
        mcpIds: ["maister"],
      }),
      {
        runner: { id: "codex-ready", capabilityAgent: "codex" },
        snapshot,
        definition: companyDef,
        installationGrant: false,
      },
    );

    expect(optionalCaptured?.slots[0]).toMatchObject({
      required: false,
      policy: { network: "none", mcpIds: [], serviceIds: [], destinationIds: [] },
    });

    // Spec-Egress: platform-only allowlist (without explicit runner approval)
    // must NOT grant platform serviceIds to the company workload; it narrows to network: "none".
    const platformOnlyCaptured = await captureCompanyAgentIsolation(
      makeCompanyDb(
        "active",
        {
          required: true,
          workspace: "none",
          network: "allowlist",
          serviceIds: ["svc-platform-ceiling"],
          mcpIds: ["maister"],
        },
        null,
      ),
      {
        runner: { id: "codex-ready", capabilityAgent: "codex" },
        snapshot,
        definition: companyDef,
        installationGrant: false,
      },
    );

    expect(platformOnlyCaptured?.slots[0]).toMatchObject({
      required: true,
      policy: {
        workspace: "none",
        network: "none",
        serviceIds: [],
        destinationIds: [],
        mcpIds: ["maister"],
      },
    });
  });

  it("converts malformed Flow author agent frontmatter in readOfflineAdmission into isolation_unavailable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ms-bad-agent-"));

    try {
      const badAgentPath = join(dir, "bad.md");

      await writeFile(badAgentPath, "not-valid-frontmatter", "utf8");
      const policy = {
        version: 1 as const,
        workspace: "worktree" as const,
        network: "none" as const,
        destinationIds: [] as const,
        serviceIds: [] as const,
        toolIds: [] as const,
        mcpIds: ["maister"] as const,
        readOnlyRootIds: [] as const,
        writableRootIds: [] as const,
        limits: {
          timeoutMs: 60_000,
          memoryBytes: 1_073_741_824,
          cpuMillicores: 1000,
          processes: 16,
        },
        hardLimits: [] as const,
      };
      const slot = {
        version: 1 as const,
        slot: "default",
        runnerId: "codex-ready",
        required: true,
        policy,
        policyDigest: (
          resolveIsolationPolicy({
            platform: { mcpIds: ["maister"], network: "none" },
            restrictions: [],
            assignedGrants: { mcpIds: ["maister"] },
            demand: { required: true, workspace: "worktree", network: "none" },
          }) as { allowed: true; policyDigest: string }
        ).policyDigest,
        sourceRevisions: {
          platform: 1,
          project: { id: "proj-1", revision: 1 },
          runner: { id: "codex-ready", revision: 1 },
          authorityDigest: "a".repeat(64),
        },
      };
      const manifest = flowYamlV1Schema.parse({
        schemaVersion: 1,
        name: "Flow with bad agent",
        compat: { engine_min: "3.18.0" },
        sessions: { default: { runner: { capability_agent: "codex" } } },
        nodes: [
          {
            id: "author",
            type: "ai_coding",
            session: "default",
            action: { prompt: "Implement" },
            settings: { workspaceAccess: "write", agent: "pkg:bad" },
          },
        ],
      });
      const db = makeFakeDb((table, columns) => {
        if (table === runs) {
          if (columns && "taskLaunchIntentId" in columns) {
            return [
              {
                taskLaunchIntentId: null,
                isolationCaptureVersion: 1,
                isolationDecisions: { slots: [slot], workspace: null },
              },
            ];
          }
          return [
            {
              kind: "flow",
              stepId: "author",
              projectId: "proj-1",
              companyId: null,
              companyExecutionSnapshot: null,
              agentId: null,
              agentKind: null,
              agentWorkspace: null,
              baseline: null,
              flowRevisionId: "rev-1",
              resolvedCapabilitySet: null,
            },
          ];
        }
        if (table === platformRuntimeSettings) {
          return [{ isolationPolicy: { mcpIds: ["maister"] } }];
        }
        if (table === flowRevisions) {
          return [{ manifest }];
        }
        if (table === agents) {
          return [{ id: "pkg:bad", sourcePath: badAgentPath }];
        }
        return [];
      });

      await expect(
        readOfflineAdmission(db, {
          id: "assign-1",
          runId: "run-1",
          epoch: 1,
          executionHostId: "host-1",
          executionWorkspaceId: "ws_11111111111111111111111111111111",
          placementReason: "launch",
        } as never),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "isolation_unavailable" },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
