import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { FlowYamlV1 } from "@/lib/config.schema";
import type { ResolvedCapabilitySet } from "@/lib/db/schema";

import { expect, it } from "vitest";

import { flowYamlV1Schema } from "@/lib/config.schema";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { resolveOfflineFlowAuthority } from "@/lib/execution-isolation/flow-authority";
import {
  hasWorkspaceCommands,
  offlineCommandPrefix,
} from "@/lib/execution-isolation/offline-commands";
import {
  assertProtectedWorkspacePreflight,
  flowCompanionRefusal,
} from "@/lib/execution-isolation/preflight";
import {
  captureAddressedFlowWorkloads,
  gateWorkloadDeclarationId,
  nodeWorkloadDeclarationId,
} from "@/lib/flows/addressed-workload-input";
import { compileManifest } from "@/lib/flows/graph/compile";
import { manifestDigest } from "@/lib/flows/digest";
import {
  capabilityImports,
  capabilityRecords,
  flowRevisions,
  platformAcpRunners,
  runs,
} from "@/lib/db/schema";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { resolveIsolationPolicy } from "../../../../runtime/isolation-access-policy";

const definition = {
  schemaVersion: 1,
  name: "Repair",
  compat: { engine_min: "3.18.0" },
  ambient_memory_enabled: false,
  sessions: { default: { runner: { capability_agent: "codex" } } },
  nodes: [
    {
      id: "repair",
      type: "ai_coding",
      session: "default",
      action: { prompt: "Repair the assigned file." },
      settings: { workspaceAccess: "write", mcps: [] },
      output: {
        result: { schema: "./schemas/result.json", required: true },
        repair: { enabled: true, max_turns: 2 },
      },
    },
  ],
} as const;

const runner: RunnerSnapshot = {
  id: "qualified-codex",
  adapter: "codex",
  capabilityAgent: "codex",
  model: "fixture",
  providerKind: "openai",
  provider: { kind: "openai" },
  permissionPolicy: "default",
};

const capabilities: ResolvedCapabilitySet = {
  flowRevisionId: "revision-a",
  flowOrigin: "authored",
  capabilities: [],
  mcps: [],
};

function source(manifest: FlowYamlV1 = flowYamlV1Schema.parse(definition)) {
  const digest = manifestDigest(manifest);

  return {
    projectId: "project-a",
    flowId: "flow-a",
    revision: {
      id: "revision-a",
      flowRefId: "repair",
      resolvedRevision: "resolved-a",
      manifestDigest: digest,
      setupStatus: "not_required",
      packageStatus: "Installed",
      execTrust: "trusted",
    },
    flowAssets: {
      version: 1,
      flowRevisionId: "revision-a",
      manifestDigest: digest,
      contentDigest: "a".repeat(64),
    },
    manifest,
    runner,
    sessionName: "default",
    resolvedCapabilitySet: capabilities,
    executionPolicy: { preset: "supervised" },
  } as const satisfies Parameters<typeof resolveOfflineFlowAuthority>[0];
}

it("IT-EDGE-ISO-19 binds the offline correction to its exact Flow, assets and runner", () => {
  const current = source();
  const eligible = resolveOfflineFlowAuthority(current);

  expect(eligible).toMatchObject({
    authority: {
      kind: "project",
      ownerId: "project-a",
      grants: {},
      authorityDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    },
    workload: { demand: { workspace: "worktree", network: "none" } },
  });
  expect(resolveOfflineFlowAuthority(source())).toEqual(eligible);
  expect(
    resolveOfflineFlowAuthority({
      ...current,
      flowAssets: { ...current.flowAssets, contentDigest: "b".repeat(64) },
    })?.authority.authorityDigest,
  ).not.toBe(eligible?.authority.authorityDigest);
  expect(
    resolveOfflineFlowAuthority({
      ...current,
      runner: { ...runner, model: "next" },
    })?.authority.authorityDigest,
  ).not.toBe(eligible?.authority.authorityDigest);
  expect(
    resolveOfflineFlowAuthority({
      ...current,
      flowAssets: { ...current.flowAssets, flowRevisionId: "revision-b" },
    }),
  ).toBeNull();
});

it.each([
  ["setup", { setup: "setup.sh" }],
  [
    "a templated probe following a literal requirement",
    { requirements: [
      { name: "preflight", probe: "check" },
      { name: "templated", probe: "echo {{parameter}}" },
    ] },
  ],
  [
    "a package command before the offline author",
    { nodes: [
      { id: "prepare", type: "cli", action: { command: "echo $MAISTER_FLOW_DIR" }, transitions: { success: "repair" } },
      ...definition.nodes,
    ] },
  ],
  [
    "a command with a dynamic route before the author",
    { nodes: [
      { id: "verify", type: "check", action: { command: "true" }, transitions: { success: "repair", failure: "verify" } },
      ...definition.nodes,
    ] },
  ],
  ["unknown top-level helper", { launch_helper: "setup.sh" }],
  [
    "another session",
    {
      sessions: { ...definition.sessions, second: definition.sessions.default },
    },
  ],
  ["undeclared default", { sessions: undefined }],
  [
    "asset with an opaque action extension",
    {
      nodes: [
        {
          ...definition.nodes[0],
          action: { ...definition.nodes[0].action, helper: "setup.sh" },
        },
      ],
    },
  ],
  [
    "provider selection",
    {
      sessions: {
        default: {
          runner: { capability_agent: "codex", provider: { kind: "openai" } },
        },
      },
    },
  ],
  [
    "node MCP",
    {
      nodes: [
        {
          ...definition.nodes[0],
          settings: { ...definition.nodes[0].settings, mcps: ["extra"] },
        },
      ],
    },
  ],
  [
    "managed product MCP",
    {
      nodes: [
        {
          ...definition.nodes[0],
          settings: { ...definition.nodes[0].settings, productArtifacts: true },
        },
      ],
    },
  ],
  [
    "mixed CLI graph",
    {
      nodes: [
        ...definition.nodes,
        { id: "script", type: "cli", action: { command: "helper" } },
      ],
    },
  ],
] as const)(
  "IT-EDGE-ISO-19 refuses an offline Flow with %s",
  (_name, changes) => {
    expect(
      resolveOfflineFlowAuthority(
        source(flowYamlV1Schema.parse({ ...definition, ...changes })),
      ),
    ).toBeNull();
  },
);

it("IT-EDGE-ISO-19 refuses effective MCP, unbound catalogs, and inherited secrets", () => {
  const current = source();

  expect(
    resolveOfflineFlowAuthority({ ...current, resolvedCapabilitySet: null }),
  ).toBeNull();
  expect(
    resolveOfflineFlowAuthority({
      ...current,
      runner: { ...runner, env: { CREDENTIAL: "env:UNREVIEWED" } },
    }),
  ).toBeNull();
  expect(
    resolveOfflineFlowAuthority({
      ...current,
      resolvedCapabilitySet: {
        ...capabilities,
        delivery: {
          version: 1,
          packages: [],
          flowPackageName: null,
          bindings: {},
          nonPackageMcpRefs: ["implicitly-selected"],
        },
      },
    }),
  ).toBeNull();
  expect(
    resolveOfflineFlowAuthority({
      ...current,
      executionPolicy: { preset: "assisted" },
    }),
  ).toBeNull();
});

const prefixGate = {
  id: "verify-prefix",
  kind: "command_check",
  command: "test -f prefix-witness.txt",
} as const;
const prefixNode = {
  id: "prepare",
  type: "cli",
  action: { command: "touch prefix-witness.txt" },
  transitions: { success: "repair" },
} as const;

it.each(["cli", "check"] as const)(
  "qualifies only literal inline command gates on a %s prefix node",
  (type) => {
    const manifest = flowYamlV1Schema.parse({
      ...definition,
      nodes: [
        { ...prefixNode, type, pre_finish: { gates: [prefixGate] } },
        ...definition.nodes,
      ],
    });

    expect(resolveOfflineFlowAuthority(source(manifest))).not.toBeNull();
    expect(offlineCommandPrefix(manifest)).toEqual([
      { nodeId: prefixNode.id, workload: type, gateIds: [prefixGate.id] },
    ]);
    const [workloads] = captureAddressedFlowWorkloads(compileManifest(manifest), undefined);
    expect(JSON.parse(Buffer.from(workloads.bytes).toString("utf8"))).toEqual([
      expect.objectContaining({
        id: nodeWorkloadDeclarationId(prefixNode.id),
        workload: type,
        command: prefixNode.action.command,
      }),
      expect.objectContaining({
        id: gateWorkloadDeclarationId(prefixNode.id, prefixGate.id),
        workload: "check",
        command: prefixGate.command,
      }),
    ]);
  },
);

it.each([
  ["a template", { ...prefixGate, command: "echo {{input}}" }],
  ["a package asset", { ...prefixGate, command: "test -f $MAISTER_FLOW_DIR/marker" }],
  ["a skill", { ...prefixGate, skill: "extra" }],
  ["an advisory gate", { ...prefixGate, mode: "advisory" }],
  ["an input artifact", { ...prefixGate, inputArtifacts: ["source"] }],
  ["an output artifact", { ...prefixGate, output: { id: "result", kind: "generic_file" } }],
  ["a different gate kind", { ...prefixGate, kind: "skill_check" }],
  ["an unknown option", { ...prefixGate, timeoutMs: 500 }],
  ["no command", { ...prefixGate, command: undefined }],
  ["an invalid gate id", { ...prefixGate, id: "../unknown" }],
] as const)("refuses prefix command gates with %s", (_name, gate) => {
  const manifest = flowYamlV1Schema.parse({
    ...definition,
    nodes: [
      { ...prefixNode, pre_finish: { gates: [gate] } },
      ...definition.nodes,
    ],
  });

  expect(resolveOfflineFlowAuthority(source(manifest))).toBeNull();
});

it("rejects ambiguous prefix gates, other pre-finish options and author gates", () => {
  for (const nodes of [
    [
      { ...prefixNode, pre_finish: { gates: [prefixGate, { ...prefixGate, command: "true" }] } },
      ...definition.nodes,
    ],
    [
      { ...prefixNode, pre_finish: { gates: [prefixGate], callback: "helper.sh" } },
      ...definition.nodes,
    ],
    [
      prefixNode,
      { ...definition.nodes[0], pre_finish: { gates: [prefixGate] } },
    ],
  ]) {
    expect(resolveOfflineFlowAuthority(source(flowYamlV1Schema.parse({ ...definition, nodes })))).toBeNull();
  }
});

const trailingHumanNode = {
  id: "review",
  type: "human",
  finish: {
    human: {
      decisions: ["approve", "rework"],
      commentsVar: "review_comments",
    },
  },
  rework: {
    allowedTargets: ["repair"],
    workspacePolicies: ["keep", "rewind-to-node-checkpoint", "fresh-attempt"],
    maxLoops: 3,
    commentsVar: "review_comments",
    session_policy: "resume",
    allow_session_override: true,
  },
  transitions: { approve: "done", rework: "repair" },
} as const;

it("accepts a trailing human review node with rework settings and platformMcp on the author node", () => {
  const manifest = flowYamlV1Schema.parse({
    ...definition,
    nodes: [
      prefixNode,
      {
        ...definition.nodes[0],
        action: { prompt: "Repair the assigned file. {{ review_comments }}" },
        settings: {
          ...definition.nodes[0].settings,
          agent: "agent-author",
        },
        transitions: { success: "review" },
      },
      trailingHumanNode,
    ],
  });

  const authority = resolveOfflineFlowAuthority({
    ...source(manifest),
    platformMcp: {
      enabled: true,
      askVersion: "2",
      agentId: "agent-author",
    },
  });

  expect(authority).toMatchObject({
    authority: {
      kind: "project",
      ownerId: "project-a",
      grants: { mcpIds: ["maister"] },
      authorityDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    },
    workload: {
      approvedMcpIds: ["maister"],
      demand: {
        workspace: "worktree",
        network: "none",
        requiredGrants: { mcpIds: ["maister"] },
      },
    },
  });
});

it.each([
  [
    "human.settings.plan_review defined",
    {
      nodes: [
        { ...definition.nodes[0], transitions: { success: "review" } },
        {
          ...trailingHumanNode,
          settings: {
            plan_review: {
              plan_document_artifact: "plan_doc",
              plan_review_artifact: "plan_review",
              comments_var: "review_comments",
              answers_var: "review_answers",
              rework_transition: "rework",
              max_decision_reworks: 2,
            },
          },
        },
      ],
    },
  ],
  [
    "human in non-trailing position",
    {
      nodes: [
        { ...definition.nodes[0], transitions: { success: "review" } },
        { ...trailingHumanNode, transitions: { approve: "after", rework: "repair" } },
        { id: "after", type: "cli", action: { command: "true" } },
      ],
    },
  ],
  [
    "rework.allowedTargets pointing outside authorId",
    {
      nodes: [
        prefixNode,
        { ...definition.nodes[0], transitions: { success: "review" } },
        {
          ...trailingHumanNode,
          rework: { ...trailingHumanNode.rework, allowedTargets: ["prepare"] },
        },
      ],
    },
  ],
  [
    "rework.resetTargets pointing outside authorId",
    {
      nodes: [
        prefixNode,
        { ...definition.nodes[0], transitions: { success: "review" } },
        {
          ...trailingHumanNode,
          rework: { ...trailingHumanNode.rework, resetTargets: ["prepare"] },
        },
      ],
    },
  ],
  [
    "human.action with keys",
    {
      nodes: [
        { ...definition.nodes[0], transitions: { success: "review" } },
        { ...trailingHumanNode, action: { prompt: "unexpected" } },
      ],
    },
  ],
  [
    "ai_coding transitioning to a non-matching node",
    {
      nodes: [
        { ...definition.nodes[0], transitions: { success: "done" } },
        trailingHumanNode,
      ],
    },
  ],
] as const)(
  "refuses trailing human review Flow when %s",
  (_name, changes) => {
    const manifest = flowYamlV1Schema.parse({ ...definition, ...changes });

    expect(resolveOfflineFlowAuthority(source(manifest))).toBeNull();
  },
);

it("counts prefix commands accurately when a trailing human node is present in preflight and offline-commands", async () => {
  const withPrefix = flowYamlV1Schema.parse({
    ...definition,
    nodes: [
      prefixNode,
      {
        ...definition.nodes[0],
        action: { prompt: "Repair the assigned file. {{ review_comments }}" },
        transitions: { success: "review" },
      },
      trailingHumanNode,
    ],
  });
  const withoutPrefix = flowYamlV1Schema.parse({
    ...definition,
    requirements: [{ name: "preflight", probe: "check" }],
    nodes: [
      {
        ...definition.nodes[0],
        action: { prompt: "Repair the assigned file. {{ review_comments }}" },
        transitions: { success: "review" },
      },
      trailingHumanNode,
    ],
  });

  const runnerRow = {
    ...testPlatformRunnerRow("qualified-codex", "codex"),
    enabled: true,
    permissionPolicy: "default" as const,
    env: {},
    isolationRevision: 1n,
  };
  const resolved = resolveIsolationPolicy({
    platform: null,
    restrictions: [],
    assignedGrants: {},
    demand: { required: true, workspace: "worktree", network: "none" },
  });
  if (!resolved.allowed) throw new Error("Expected allowed isolation policy");
  const { policy: basePolicy, policyDigest } = resolved;

  expect(hasWorkspaceCommands(withPrefix)).toBe(true);
  expect(offlineCommandPrefix(withPrefix)).toEqual([
    { nodeId: prefixNode.id, workload: "cli" },
  ]);
  expect(flowCompanionRefusal(withPrefix, false, null)).toBe("flow_command");
  expect(
    flowCompanionRefusal(withPrefix, false, {
      version: 1,
      slot: "workspace_command",
      runnerId: null,
      required: true,
      policy: basePolicy,
      policyDigest,
      sourceRevisions: {
        platform: 1,
        project: { id: "project-a", revision: 1 },
        runner: null,
        authorityDigest: "d".repeat(64),
      },
    }),
  ).toBeNull();

  // Regression guard for preflight.ts:274: [ai_coding, human] has 0 prefix commands
  // even when requirements make workspace_command non-null (previously nodes.length - 1 = 1).
  expect(hasWorkspaceCommands(withoutPrefix)).toBe(true);
  expect(offlineCommandPrefix(withoutPrefix)).toEqual([]);
  const isolationWorkspace = {
    version: 1 as const,
    slot: "workspace_command" as const,
    runnerId: null,
    required: true as const,
    policy: basePolicy,
    policyDigest,
    sourceRevisions: {
      platform: 1,
      project: { id: "project-a", revision: 1 },
      runner: null,
      authorityDigest: "d".repeat(64),
    },
  };
  const isolationSlot = {
    version: 1 as const,
    slot: "default" as const,
    runnerId: "qualified-codex",
    required: true as const,
    policy: basePolicy,
    policyDigest,
    sourceRevisions: {
      platform: 1,
      project: { id: "project-a", revision: 1 },
      runner: { id: "qualified-codex", revision: 1 },
      authorityDigest: "f".repeat(64),
    },
  };
  const makeFakeDb = (manifest: FlowYamlV1) => {
    const chain = (rows: unknown[]) => ({
      where: () => chain(rows),
      limit: () => Promise.resolve(rows),
      for: () => Promise.resolve(rows),
      then: (onFulfilled?: (v: unknown[]) => unknown) =>
        Promise.resolve(rows).then(onFulfilled),
    });

    return {
      select: () => ({
        from: (table: unknown) => {
          if (table === runs) {
            return chain([
              {
                taskLaunchIntentId: null,
                isolationCaptureVersion: 1,
                isolationDecisions: {
                  slots: [isolationSlot],
                  workspace: isolationWorkspace,
                },
              },
            ]);
          }
          if (table === capabilityImports || table === capabilityRecords) {
            return chain([]);
          }
          if (table === flowRevisions) {
            return chain([
              {
                manifest,
                setupStatus: "not_required",
                execTrust: "trusted",
              },
            ]);
          }
          if (table === platformAcpRunners) {
            return chain([runnerRow]);
          }

          return chain([]);
        },
      }),
    };
  };
  const bootId = "11111111-1111-4111-8111-111111111111";
  const nowIso = new Date().toISOString();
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
        bootId,
        storeId: "store-1",
        observedAt: nowIso,
      },
      isolation: {
        version: 1,
        hostKey: "eh_local",
        storeId: "store-1",
        bootId,
        build: "build-1",
        os: "darwin",
        osVersion: "15.0",
        arch: "arm64",
        driver: "darwin_seatbelt",
        driverVersion: "1.0",
        profiles: [
          {
            workloadClass: "acp_session",
            workspace: "worktree",
            network: "none",
            hardLimits: basePolicy.hardLimits,
          },
          {
            workloadClass: "workspace_command",
            workspace: "worktree",
            network: "none",
            hardLimits: basePolicy.hardLimits,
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

  await expect(
    assertProtectedWorkspacePreflight(makeFakeDb(withPrefix) as never, {
      run: {
        id: "run-1",
        runKind: "flow",
        projectId: "project-a",
        flowRevisionId: "rev-1",
        resultContract: null,
        knowledgeAccess: null,
      },
      host,
      mode: "ownWorktree",
      executableAssets: false,
    }),
  ).resolves.toBeUndefined();

  await expect(
    assertProtectedWorkspacePreflight(makeFakeDb(withoutPrefix) as never, {
      run: {
        id: "run-2",
        runKind: "flow",
        projectId: "project-a",
        flowRevisionId: "rev-1",
        resultContract: null,
        knowledgeAccess: null,
      },
      host,
      mode: "ownWorktree",
      requirementProbeCount: 1,
      executableAssets: false,
    }),
  ).resolves.toBeUndefined();
});
