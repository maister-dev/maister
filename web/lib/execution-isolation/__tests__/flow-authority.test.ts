import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { FlowYamlV1 } from "@/lib/config.schema";
import type { ResolvedCapabilitySet } from "@/lib/db/schema";

import { expect, it } from "vitest";

import { flowYamlV1Schema } from "@/lib/config.schema";
import { resolveOfflineFlowAuthority } from "@/lib/execution-isolation/flow-authority";
import { offlineCommandPrefix } from "@/lib/execution-isolation/offline-commands";
import {
  captureAddressedFlowWorkloads,
  gateWorkloadDeclarationId,
  nodeWorkloadDeclarationId,
} from "@/lib/flows/addressed-workload-input";
import { compileManifest } from "@/lib/flows/graph/compile";
import { manifestDigest } from "@/lib/flows/digest";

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
