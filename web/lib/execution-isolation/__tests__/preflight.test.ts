import { describe, expect, it, vi } from "vitest";

import { flowYamlV1Schema } from "@/lib/config.schema";
import { inspectFlowRunners } from "@/lib/acp-runners/flow-preflight";
import { flowIsolationPreviewSlots } from "@/lib/tasks/launch-isolation";
import {
  compileOperationDemand,
  evaluateIsolationDemand,
} from "../../execution-host/operation-demand";
import {
  approvedEgressFromSettings,
  isApprovedOfflineNetworkPolicy,
} from "../policy-helpers";
import {
  assertProtectedCompanionPreflight,
  type ProtectedCompanionInventory,
} from "../preflight";
import { isolationCapabilityDigest } from "../../../../runtime/execution-isolation";
import { isolationPolicyDigest } from "../../../../runtime/isolation-access-policy";

const reviewedOfflineInventory = {
  dependency_setup: "reviewed_preprovisioned",
  runner_smoke: "current_trusted_evidence",
  git_preparation: "trusted_without_project_code",
  flow_setup: "not_required",
  requirement_probe: "not_required",
  flow_command: "not_required",
  platform_mcp: "disabled",
  selected_mcp: "not_required",
  package_code: "not_required",
} satisfies ProtectedCompanionInventory;

describe("IT-EDGE-ISO-17 protected companion preflight", () => {
  it("refuses a mandatory unqualified setup before any process or host dispatch", () => {
    const runSetup = vi.fn();
    const startAdapter = vi.fn();
    const dispatchHost = vi.fn();

    expect(() => {
      assertProtectedCompanionPreflight({
        ...reviewedOfflineInventory,
        dependency_setup: "required",
      });
      runSetup();
      dispatchHost();
      startAdapter();
    }).toThrow(
      expect.objectContaining({
        code: "PRECONDITION",
        details: {
          reason: "isolation_unavailable",
          companion: "dependency_setup",
        },
      }),
    );
    expect(runSetup).not.toHaveBeenCalled();
    expect(dispatchHost).not.toHaveBeenCalled();
    expect(startAdapter).not.toHaveBeenCalled();
  });

  it.each(["reviewed_preprovisioned", "not_required"] as const)(
    "allows offline dispatch with dependency setup %s and retained readiness",
    (dependency_setup) => {
      const continueOwnedLaunch = vi.fn();

      assertProtectedCompanionPreflight({
        ...reviewedOfflineInventory,
        dependency_setup,
      });
      continueOwnedLaunch();

      expect(continueOwnedLaunch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    "runner_smoke",
    "git_preparation",
    "flow_setup",
    "requirement_probe",
    "flow_command",
    "platform_mcp",
    "selected_mcp",
    "package_code",
  ] as const)(
    "refuses a newly required %s at its effect boundary",
    (companion) => {
      assertProtectedCompanionPreflight(reviewedOfflineInventory);

      expect(() =>
        assertProtectedCompanionPreflight({
          ...reviewedOfflineInventory,
          [companion]: "required",
        }),
      ).toThrow(
        expect.objectContaining({
          code: "PRECONDITION",
          details: { reason: "isolation_unavailable", companion },
        }),
      );
    },
  );

  it("fails closed if inventory is missing, unknown, or has an unrecognized companion", () => {
    const { selected_mcp: _selected, ...partial } = reviewedOfflineInventory;
    const cases = [
      { value: undefined, companion: "inventory" },
      { value: partial, companion: "selected_mcp" },
      {
        value: { ...reviewedOfflineInventory, git_preparation: "unknown" },
        companion: "git_preparation",
      },
      {
        value: { ...reviewedOfflineInventory, undeclared: "not_required" },
        companion: "inventory",
      },
    ] as const;

    for (const { value, companion } of cases) {
      expect(() => assertProtectedCompanionPreflight(value)).toThrow(
        expect.objectContaining({
          code: "PRECONDITION",
          details: { reason: "isolation_unavailable", companion },
        }),
      );
    }
  });

  it("permits protected_flow_node/protected_company platform_mcp and protected_http selected_mcp", () => {
    for (const platform_mcp of [
      "protected_flow_node",
      "protected_company",
    ] as const) {
      expect(() =>
        assertProtectedCompanionPreflight({
          ...reviewedOfflineInventory,
          platform_mcp,
          selected_mcp: "protected_http",
        }),
      ).not.toThrow();
    }
  });
});

describe("policy-helpers & evaluateIsolationDemand protected modes", () => {
  it("validates approved offline network policies and derives intersected allowlist egress from settings", () => {
    expect(
      isApprovedOfflineNetworkPolicy({
        network: "none",
        serviceIds: [],
        destinationIds: [],
      }),
    ).toBe(true);
    expect(
      isApprovedOfflineNetworkPolicy({
        network: "allowlist",
        serviceIds: ["svc-api"],
        destinationIds: [],
      }),
    ).toBe(true);
    expect(
      isApprovedOfflineNetworkPolicy({
        network: "allowlist",
        serviceIds: [],
        destinationIds: [],
      }),
    ).toBe(false);
    expect(
      isApprovedOfflineNetworkPolicy({
        network: "all" as never,
        serviceIds: ["svc-api"],
        destinationIds: [],
      }),
    ).toBe(false);

    const egress = approvedEgressFromSettings(
      {
        platform: {
          revision: 1,
          policy: {
            network: "allowlist",
            serviceIds: ["svc-a", "svc-b"],
            destinationIds: ["dest-1"],
          },
        },
        project: {
          id: "proj-1",
          revision: 1,
          policy: {
            network: "allowlist",
            serviceIds: ["svc-b"],
            destinationIds: [],
          },
        },
        runners: new Map([
          [
            "codex-ready",
            {
              id: "codex-ready",
              revision: 1,
              policy: {
                network: "allowlist",
                serviceIds: ["svc-b", "svc-c"],
                destinationIds: ["dest-1"],
              },
            },
          ],
        ]),
      },
      "codex-ready",
    );

    expect(egress).toEqual({
      serviceIds: ["svc-b"],
      destinationIds: [],
    });

    // Spec-Egress: platform-only allowlist must NEVER synthesize workload grants
    // when the project layer omits explicit approval (project workload) or when
    // the runner layer omits explicit approval (projectless company workload).
    expect(
      approvedEgressFromSettings(
        {
          platform: {
            revision: 1,
            policy: {
              required: true,
              network: "allowlist",
              serviceIds: ["svc-platform-only"],
              destinationIds: ["dest-platform-only"],
            },
          },
          project: {
            id: "proj-1",
            revision: 1,
            policy: { required: true },
          },
          runners: new Map([
            [
              "codex-ready",
              {
                id: "codex-ready",
                revision: 1,
                policy: {
                  network: "allowlist",
                  serviceIds: ["svc-platform-only"],
                },
              },
            ],
          ]),
        },
        "codex-ready",
      ),
    ).toBeUndefined();

    expect(
      approvedEgressFromSettings(
        {
          platform: {
            revision: 1,
            policy: {
              required: true,
              network: "allowlist",
              serviceIds: ["svc-platform-only"],
              destinationIds: ["dest-platform-only"],
            },
          },
          project: null,
          runners: new Map([
            [
              "codex-ready",
              {
                id: "codex-ready",
                revision: 1,
                policy: null,
              },
            ],
          ]),
        },
        "codex-ready",
      ),
    ).toBeUndefined();

    // A3: Under effective network = "public", owner-approved serviceIds are preserved
    // while destinationIds stay empty (matching runtime/isolation-access-policy.ts).
    expect(
      approvedEgressFromSettings(
        {
          platform: {
            revision: 1,
            policy: {
              required: true,
              network: "public",
              serviceIds: ["svc-a", "svc-b"],
            },
          },
          project: {
            id: "proj-1",
            revision: 1,
            policy: {
              serviceIds: ["svc-a"],
              destinationIds: ["dest-1"],
            },
          },
          runners: new Map([
            [
              "codex-ready",
              {
                id: "codex-ready",
                revision: 1,
                policy: {
                  serviceIds: ["svc-a", "svc-b"],
                  destinationIds: ["dest-1"],
                },
              },
            ],
          ]),
        },
        "codex-ready",
      ),
    ).toEqual({
      serviceIds: ["svc-a"],
      destinationIds: [],
    });
  });

  it("R3-11 honors approvedHttpMcpRefs in flowIsolationPreviewSlots for manifest and node MCP refs", () => {
    const manifest = flowYamlV1Schema.parse({
      schemaVersion: 1,
      name: "Protected HTTP MCP Flow",
      compat: { engine_min: "3.18.0" },
      mcps: ["ext-http"],
      sessions: { default: { runner: { capability_agent: "codex" } } },
      nodes: [
        {
          id: "author",
          type: "ai_coding",
          session: "default",
          action: { prompt: "Inspect external docs" },
          settings: { workspaceAccess: "write", mcps: ["ext-http"] },
        },
      ],
    });
    const inspection = inspectFlowRunners({
      manifest,
      bindings: [],
      projectFlow: {},
      platformFlow: {},
      project: {},
      platform: { defaultRunnerId: "codex-ready" },
      runners: [
        {
          id: "codex-ready",
          adapter: "codex",
          capabilityAgent: "codex",
          model: "gpt-5-codex",
          providerKind: "openai",
          permissionPolicy: "default",
          enabled: true,
          ready: true,
        },
      ],
    });

    const withoutApproved = flowIsolationPreviewSlots(manifest, inspection);
    expect(withoutApproved[0]?.unqualifiedCompanion).toBe("selected_mcp");

    const withApproved = flowIsolationPreviewSlots(manifest, inspection, {
      approvedHttpMcpRefs: new Set(["ext-http"]),
    });
    expect(withApproved[0]?.unqualifiedCompanion).toBeUndefined();
  });

  it("compileOperationDemand maps a bound-<32hex> single-session protected slot onto the default Flow role", async () => {
    const boundSlot = `bound-${"a".repeat(32)}`;
    const manifest = flowYamlV1Schema.parse({
      schemaVersion: 1,
      name: "Bound Author Flow",
      compat: { engine_min: "3.18.0" },
      sessions: { default: { runner: { capability_agent: "codex" } } },
      nodes: [
        {
          id: "author",
          type: "ai_coding",
          session: "default",
          action: { prompt: "Edit code" },
          settings: { workspaceAccess: "write" },
        },
      ],
    });
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => {
            const rows = [{ manifest, digest: "b".repeat(64) }];
            return Object.assign(Promise.resolve(rows), {
              limit: async () => [],
            });
          },
        }),
      }),
    };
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
    const compiled = await compileOperationDemand(fakeDb as never, {
      projectId: "proj-1",
      flowRevisionId: "rev-1",
      runnerIds: ["codex-ready"],
      sessionRunners: { [boundSlot]: "codex-ready" },
      isolation: {
        slots: [
          {
            version: 1,
            slot: boundSlot,
            runnerId: "codex-ready",
            required: true,
            policy,
            policyDigest: isolationPolicyDigest(policy),
            sourceRevisions: {
              platform: 1,
              project: { id: "proj-1", revision: 1 },
              runner: { id: "codex-ready", revision: 1 },
              authorityDigest: "c".repeat(64),
            },
          },
        ],
        workspace: null,
      },
    });
    expect(compiled?.missingRole).toBeUndefined();
    expect(compiled?.roles.default).toBe("codex-ready");
  });

  it("matches evaluateIsolationDemand for projectless company specialists with facade and allowlist egress", () => {
    const policy = {
      version: 1 as const,
      workspace: "none" as const,
      network: "allowlist" as const,
      destinationIds: [] as const,
      serviceIds: ["svc-company"] as const,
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
    const policyDigest = isolationPolicyDigest(policy);
    const bootId = "11111111-1111-4111-8111-111111111111";
    const storeId = "22222222-2222-4222-8222-222222222222";
    const capability = {
      version: 1 as const,
      hostKey: "eh_local",
      storeId,
      bootId,
      build: "fixture",
      os: "darwin" as const,
      osVersion: "26.0.0",
      arch: "arm64" as const,
      driver: "darwin_seatbelt" as const,
      driverVersion: "1",
      profiles: [
        {
          workloadClass: "acp_session" as const,
          workspace: "none" as const,
          network: "allowlist" as const,
          projectRunMcp: true as const,
          hardLimits: [] as const,
        },
      ],
    };
    const host = {
      id: "host-1",
      hostKey: "eh_local",
      kind: "local_direct" as const,
      readiness: "ready" as const,
      retiredAt: null,
      lastBootId: bootId,
      capabilities: {
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "direct",
          storeId,
          bootId,
          observedAt: new Date().toISOString(),
        },
        isolation: capability,
      },
    } as never;

    const decision = {
      version: 1 as const,
      slot: "default",
      runnerId: "codex-ready",
      required: true,
      policy,
      policyDigest,
      sourceRevisions: {
        platform: 1,
        project: null,
        runner: { id: "codex-ready", revision: 1 },
        authorityDigest: "a".repeat(64),
      },
    };

    expect(
      evaluateIsolationDemand(host, null, {
        companyId: "company-1",
        runnerIds: ["codex-ready"],
        sessionRunners: { default: "codex-ready" },
        isolation: { slots: [decision], workspace: null },
      }),
    ).toEqual({
      reason: null,
      digest: isolationCapabilityDigest(capability),
    });

    // Reject if projectId is also supplied alongside projectless company decision
    expect(
      evaluateIsolationDemand(host, null, {
        companyId: "company-1",
        projectId: "proj-1",
        runnerIds: ["codex-ready"],
        sessionRunners: { default: "codex-ready" },
        isolation: { slots: [decision], workspace: null },
      }),
    ).toEqual({ reason: "isolation_unavailable" });
  });
});
