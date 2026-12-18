import type { FlowNativeContract } from "@/lib/run-results/flow-native-contract";
import "server-only";

import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

import Mustache from "mustache";
import pino from "pino";
import { parse as parseYaml } from "yaml";

import { PUBLICATION_ENGINE_MIN, WAIT_ENGINE_MIN } from "@/lib/waits/contracts";
import {
  AUTONOMOUS_COMPLETION_ENGINE_MIN,
  usesAutonomousCompletionSyntax,
} from "@/lib/auto-promotion/completion-policy";
import { isPublicChangePath } from "../../runtime/workspace-change-preview";
import { declaredWorkloadArtifacts } from "@/lib/flows/addressed-workload-input";
import { verifyOutputRepairAndFreshAttempt } from "@/lib/flows/graph/compile";
import { transitionNodeId } from "@/lib/flows/graph/transition-target";
import { waitTransitionError } from "@/lib/waits/manifest";
import { compileWaitPayloadSchema } from "@/lib/waits/payload-schema";
import {
  ARTIFACT_KINDS,
  OUTPUT_COORDINATOR_ENGINE_MIN,
  RAH_ENGINE_MIN,
  TERMINAL_TRANSITION_TARGET,
  allNodeMcpRefs,
  formSchemaSchema,
  maisterYamlV2Schema,
  type CapabilityKind,
  type FlowYamlV1,
  type FormSchema,
  type MaisterYamlV2,
  type NodeDef,
  type NodeMcpsConfig,
} from "@/lib/config.schema";
import {
  MEDIA_STRUCTURED_ASK_ENGINE_MIN,
  STRUCTURED_ASK_ENGINE_MIN,
  structuredAskDeclaration,
  versionedStructuredAskPublicationSchema,
  type StructuredAsk,
  type MediaStructuredAsk,
} from "@/lib/structured-ask";
import { MaisterError } from "@/lib/errors";
import { FLOW_NATIVE_CONTRACT_ENGINE_MIN } from "@/lib/run-results/flow-native-contract";
import { OPERATIONAL_EVIDENCE_CONTRACT } from "@/lib/agents/kind";
import {
  parseGraphOnlyFlowManifest,
  parseRetainedGraphShape,
} from "@/lib/flows/manifest-parser";
import {
  collectContentArtifactIds,
  isInjectableArtifactId,
} from "@/lib/flows/graph/artifact-inject";
import {
  GRAPH_MIN_ENGINE_VERSION,
  MAISTER_ENGINE_VERSION,
  OUTPUT_REPAIR_ENGINE_MIN,
  declaresGraphCapableEngineMin,
  semverGte,
} from "@/lib/flows/engine-version";
import { findMustacheClose } from "@/lib/flows/template-expressions";
import { orchestratorMaxFanout } from "@/lib/instance-config";

const log = pino({ name: "config" });

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

export async function loadProjectConfig(
  maisterYamlPath: string,
): Promise<MaisterYamlV2> {
  let raw: string;

  try {
    raw = await readFile(maisterYamlPath, "utf8");
  } catch (err) {
    throw new MaisterError(
      "CONFIG",
      `Cannot read maister.yaml at ${maisterYamlPath}: ${asError(err).message}`,
      { cause: asError(err) },
    );
  }

  return parseProjectConfig(raw, maisterYamlPath);
}

/** Shared structural and reference validation; parsing never installs project content. */
export function parseProjectConfig(
  raw: string,
  maisterYamlPath: string,
): MaisterYamlV2 {
  let data: unknown;

  try {
    data = parseYaml(raw);
  } catch (err) {
    throw new MaisterError(
      "CONFIG",
      `Invalid YAML in ${maisterYamlPath}: ${asError(err).message}`,
      { cause: asError(err) },
    );
  }

  const parsed = maisterYamlV2Schema.safeParse(data);

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");

    log.warn(
      { path: maisterYamlPath, issueCount: parsed.error.issues.length },
      "maister.yaml validation failed",
    );
    throw new MaisterError(
      "CONFIG",
      `maister.yaml schema errors in ${maisterYamlPath}: ${issues}`,
    );
  }

  const cfg = parsed.data;

  log.debug(
    {
      path: maisterYamlPath,
      flows: cfg.flows.length,
      packages: cfg.packages.length,
      hasDefaultRunner: Boolean(cfg.project.default_runner),
    },
    "maister.yaml loaded",
  );

  const flowIds = new Set<string>();

  for (const f of cfg.flows) {
    if (flowIds.has(f.id)) {
      throw new MaisterError(
        "CONFIG",
        `Duplicate flow id "${f.id}" in ${maisterYamlPath}`,
      );
    }
    flowIds.add(f.id);
  }

  const importIds = new Set<string>();

  for (const imp of cfg.capability_imports) {
    if (importIds.has(imp.id)) {
      throw new MaisterError(
        "CONFIG",
        `Duplicate capability_imports id "${imp.id}" in ${maisterYamlPath}`,
      );
    }
    importIds.add(imp.id);
  }

  const packageIds = new Set<string>();

  for (const pkg of cfg.packages) {
    if (packageIds.has(pkg.id)) {
      throw new MaisterError(
        "CONFIG",
        `Duplicate packages id "${pkg.id}" in ${maisterYamlPath}`,
      );
    }
    if (flowIds.has(pkg.id) || importIds.has(pkg.id)) {
      throw new MaisterError(
        "CONFIG",
        `packages id "${pkg.id}" collides with a flows[]/capability_imports[] id in ${maisterYamlPath}`,
      );
    }
    packageIds.add(pkg.id);
  }

  validateCapabilityIds(cfg, maisterYamlPath);
  validateFlowRoleRefs(cfg, maisterYamlPath);

  return cfg;
}

function validateFlowRoleRefs(
  cfg: MaisterYamlV2,
  maisterYamlPath: string,
): void {
  const seen = new Set<string>();

  for (const role of cfg.flow_roles) {
    if (seen.has(role.ref)) {
      throw new MaisterError(
        "CONFIG",
        `Duplicate flow role ref "${role.ref}" in ${maisterYamlPath}`,
      );
    }
    seen.add(role.ref);
  }
}

function validateCapabilityIds(
  cfg: MaisterYamlV2,
  maisterYamlPath: string,
): void {
  const seen = new Set<string>();
  const groups: ReadonlyArray<
    readonly [CapabilityKind, readonly { id: string }[]]
  > = [
    ["mcp", cfg.capabilities.mcps],
    ["skill", cfg.capabilities.skills],
    ["rule", cfg.capabilities.rules],
    ["restriction", cfg.capabilities.restrictions],
    ["setting", cfg.capabilities.settings],
    ["tool", cfg.capabilities.tools],
    ["agent_definition", cfg.capabilities.agent_definitions],
    ["env_profile", cfg.capabilities.env_profiles],
  ];

  for (const [kind, entries] of groups) {
    for (const entry of entries) {
      const key = `${kind}:${entry.id}`;

      if (seen.has(key)) {
        throw new MaisterError(
          "CONFIG",
          `Duplicate capability id "${entry.id}" in ${kind}s of ${maisterYamlPath}`,
        );
      }
      seen.add(key);
    }
  }

  log.debug(
    {
      path: maisterYamlPath,
      capabilities: Object.fromEntries(
        groups.map(([kind, entries]) => [kind, entries.length]),
      ),
    },
    "maister.yaml capabilities parsed",
  );
}

/**
 * Build a CapabilityRefIdSets map from a parsed MaisterYamlV2 capabilities
 * block plus its capability_imports[]. Used at parse-time (loadProjectConfig)
 * and launch-time (POST /api/runs) to enforce node
 * settings.mcps/skills/restrictions/settingsProfile refs.
 *
 * A `capability_imports[]` entry is an opaque git-pinned package — there is no
 * manifest parsing yet (T2.2 stores `manifest: {}`), so the package's kind is
 * unknown at this layer. An import id therefore satisfies a node ref of ANY
 * kind: it is folded into every bucket. The catalog ingests it as a concrete
 * `agent_definition` capability_record (see installAndIngestCapabilityImports).
 */
export function buildCapabilityRefIds(cfg: MaisterYamlV2): CapabilityRefIdSets {
  const importIds = cfg.capability_imports.map((i) => i.id);

  return {
    mcp: new Set([...cfg.capabilities.mcps.map((c) => c.id), ...importIds]),
    skill: new Set([...cfg.capabilities.skills.map((c) => c.id), ...importIds]),
    restriction: new Set([
      ...cfg.capabilities.restrictions.map((c) => c.id),
      ...importIds,
    ]),
    setting: new Set([
      ...cfg.capabilities.settings.map((c) => c.id),
      ...importIds,
    ]),
  };
}

// A capability_records row reduced to the fields needed to rebuild the ref-id
// registry at launch time (when maister.yaml is not re-read from disk).
export type CapabilityRefRecord = {
  capabilityRefId: string;
  kind: CapabilityKind;
  source: string;
};

/**
 * Build the CapabilityRefIdSets registry from hydrated `capability_records`
 * rows. This is the launch-time (DB-backed) mirror of buildCapabilityRefIds:
 * the launch gate cannot re-read maister.yaml (the path may be absent), so it
 * derives the same registry from the catalog the register flow upserted.
 *
 * Bucketing matches buildCapabilityRefIds exactly:
 *  - mcp/skill/restriction/setting records land in their own bucket;
 *  - an import (ingested as kind `agent_definition`, source `flow-package`) is
 *    an opaque package and lands in EVERY bucket, so it can back a node ref of
 *    any kind (see buildCapabilityRefIds + installAndIngestCapabilityImports).
 * Callers pass only non-disabled rows (disabled_at IS NULL) so a CLEARed
 * capability (R-SYM) no longer resolves.
 */
export function capabilityRefIdSetsFromRecords(
  rows: readonly CapabilityRefRecord[],
): CapabilityRefIdSets {
  const mcp = new Set<string>();
  const skill = new Set<string>();
  const restriction = new Set<string>();
  const setting = new Set<string>();

  for (const r of rows) {
    if (r.kind === "mcp") mcp.add(r.capabilityRefId);
    else if (r.kind === "skill") skill.add(r.capabilityRefId);
    else if (r.kind === "restriction") restriction.add(r.capabilityRefId);
    else if (r.kind === "setting") setting.add(r.capabilityRefId);
    else if (r.kind === "agent_definition" && r.source === "flow-package") {
      mcp.add(r.capabilityRefId);
      skill.add(r.capabilityRefId);
      restriction.add(r.capabilityRefId);
      setting.add(r.capabilityRefId);
    }
  }

  return { mcp, skill, restriction, setting };
}

/**
 * First node-settings capability ref absent from the registry, or null when
 * every ref resolves. Shared by the manifest loader (validateNodeSettings,
 * parse/install-time) and the launch precondition (POST /api/runs) so the two
 * gates agree on what "unknown ref" means (R-CONTRACT). `settingsProfile` is an
 * ai_coding-only field.
 */
export function firstUnknownCapabilityRef(
  nodeType: "ai_coding" | "judge" | "orchestrator",
  settings:
    | {
        mcps?: NodeMcpsConfig;
        skills?: readonly string[];
        restrictions?: readonly string[];
        settingsProfile?: string;
      }
    | undefined,
  capabilityRefIds: CapabilityRefIdSets,
): { kind: "mcp" | "skill" | "restriction" | "setting"; ref: string } | null {
  // T-C6: validate BOTH required and additional MCP refs (normalized union).
  for (const ref of allNodeMcpRefs(settings?.mcps)) {
    if (!capabilityRefIds.mcp.has(ref)) return { kind: "mcp", ref };
  }

  // Pinned revisions can still declare node skill references.
  for (const ref of settings?.skills ?? []) {
    if (!capabilityRefIds.skill.has(ref)) return { kind: "skill", ref };
  }

  for (const ref of settings?.restrictions ?? []) {
    if (!capabilityRefIds.restriction.has(ref)) {
      return { kind: "restriction", ref };
    }
  }

  if (nodeType === "ai_coding" || nodeType === "orchestrator") {
    const profile = settings?.settingsProfile;

    if (profile !== undefined && !capabilityRefIds.setting.has(profile)) {
      return { kind: "setting", ref: profile };
    }
  }

  return null;
}

/**
 * First flow-package-declared MCP ref (manifest top-level `mcps`) absent from
 * the project mcp registry, or null when every ref resolves. Shared by the
 * hard-gate (validateGraphManifest) and the launch precondition (POST
 * /api/runs) so both gates agree on "unknown package mcp ref" (R-CONTRACT,
 * mirrors firstUnknownCapabilityRef). M27/T-C6 (C6-top, ADR-070).
 */
export function firstUnknownPackageMcpRef(
  packageMcps: readonly string[] | undefined,
  mcpRefIds: ReadonlySet<string>,
): string | null {
  for (const ref of packageMcps ?? []) {
    if (!mcpRefIds.has(ref)) return ref;
  }

  return null;
}

export type CapabilityRefIdsInput = {
  mcp?: readonly string[] | ReadonlySet<string>;
  skill?: readonly string[] | ReadonlySet<string>;
  restriction?: readonly string[] | ReadonlySet<string>;
  setting?: readonly string[] | ReadonlySet<string>;
};

export type CapabilityRefIdSets = {
  mcp: ReadonlySet<string>;
  skill: ReadonlySet<string>;
  restriction: ReadonlySet<string>;
  setting: ReadonlySet<string>;
};

function toCapabilityRefIdSets(
  input: CapabilityRefIdsInput,
): CapabilityRefIdSets {
  const toSet = (v: readonly string[] | ReadonlySet<string> | undefined) =>
    v instanceof Set ? v : new Set(v ?? []);

  return {
    mcp: toSet(input.mcp),
    skill: toSet(input.skill),
    restriction: toSet(input.restriction),
    setting: toSet(input.setting),
  };
}

type FlowManifestReadOptions = {
  roleRefs?: readonly string[] | ReadonlySet<string>;
  capabilityRefIds?: CapabilityRefIdsInput;
  errorCode?: "CONFIG" | "FLOW_INSTALL";
  surface?: string;
};

export function loadFlowManifest(
  flowYamlPath: string,
  opts?: FlowManifestReadOptions,
): Promise<FlowYamlV1> {
  return readFlowManifest(flowYamlPath, parseGraphOnlyFlowManifest, opts);
}

/** Load an already published graph for installation or read-only inspection. */
export function loadRetainedFlowManifest(
  flowYamlPath: string,
  opts?: FlowManifestReadOptions,
): Promise<FlowYamlV1> {
  return readFlowManifest(flowYamlPath, parseRetainedGraphShape, opts);
}

async function readFlowManifest(
  flowYamlPath: string,
  parseManifest: typeof parseGraphOnlyFlowManifest,
  opts?: FlowManifestReadOptions,
): Promise<FlowYamlV1> {
  let raw: string;

  try {
    raw = await readFile(flowYamlPath, "utf8");
  } catch (err) {
    throw new MaisterError(
      "CONFIG",
      `Cannot read flow.yaml at ${flowYamlPath}: ${asError(err).message}`,
      { cause: asError(err) },
    );
  }

  let data: unknown;

  try {
    data = parseYaml(raw);
  } catch (err) {
    throw new MaisterError(
      "CONFIG",
      `Invalid YAML in ${flowYamlPath}: ${asError(err).message}`,
      { cause: asError(err) },
    );
  }

  const manifest = parseManifest(data, {
    code: opts?.errorCode ?? "CONFIG",
    surface: opts?.surface ?? "filesystem",
    manifestLabel: flowYamlPath,
  });

  const capabilityRefIdSets =
    opts?.capabilityRefIds !== undefined
      ? toCapabilityRefIdSets(opts.capabilityRefIds)
      : undefined;

  validateGraphManifest(manifest, manifest.nodes, flowYamlPath, {
    roleRefs: opts?.roleRefs,
    capabilityRefIds: capabilityRefIdSets,
  });

  return manifest;
}

function nodeActionTemplate(node: NodeDef): string | undefined {
  if (node.type === "ai_coding" || node.type === "judge") {
    return node.action.prompt;
  }
  if (node.type === "consensus") {
    return node.prompt;
  }
  if (node.type === "cli" || node.type === "check") {
    return node.action.command;
  }

  return undefined;
}

// Detects a cycle in the transition graph that is NOT bounded by a `rework`
// block. A cycle is "safe" only if at least one node on it declares `rework`
// (which forces a `maxLoops`). Returns the offending cycle node-id path, or
// null when every cycle is bounded (ADR-026 / AC-2).
function findUnboundedCycle(nodes: NodeDef[]): string[] | null {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const adj = new Map<string, string[]>();
  const requireReworkEdges = nodes.some((node) => node.type === "wait");

  for (const n of nodes) {
    adj.set(
      n.id,
      Object.values(n.transitions ?? {}).flatMap((target) => {
        const next = transitionNodeId(target);

        return next &&
          (!requireReworkEdges || !n.rework?.allowedTargets.includes(next))
          ? [next]
          : [];
      }),
    );
  }

  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>(nodes.map((n) => [n.id, WHITE]));
  const stack: string[] = [];

  function dfs(id: string): string[] | null {
    color.set(id, GRAY);
    stack.push(id);

    for (const next of adj.get(id) ?? []) {
      const c = color.get(next);

      if (c === GRAY) {
        // Back-edge -> cycle from `next` to the top of the stack.
        const cycle = stack.slice(stack.indexOf(next));
        const bounded = cycle.some(
          (cid) => byId.get(cid)?.rework !== undefined,
        );

        if (requireReworkEdges || !bounded) return [...cycle, next];
      } else if (c === WHITE) {
        const found = dfs(next);

        if (found) return found;
      }
    }

    stack.pop();
    color.set(id, BLACK);

    return null;
  }

  for (const n of nodes) {
    if (color.get(n.id) === WHITE) {
      const found = dfs(n.id);

      if (found) return found;
    }
  }

  return null;
}

// Artifact floor version: manifests that use typed artifacts must declare
// engine_min >= this value.
const ARTIFACT_ENGINE_MIN = "1.2.0";

// Structured-output floor version (M26): manifests with any node declaring
// `output.result` must declare engine_min >= this value.
const OUTPUT_ENGINE_MIN = "1.3.0";

// M30 floor (ADR-080/081): manifests declaring `retry_policy`,
// `session_policy` (node or rework) or a `defaults` block must declare
// engine_min >= this value.
const POLICY_ENGINE_MIN = "1.4.0";
const CONTEXT_RETRY_ENGINE_MIN = "3.13.0";

// M34 floor (ADR-089): manifests binding a node to a catalog agent
// (`settings.agent`) must declare engine_min >= this value.
const AGENT_BINDING_ENGINE_MIN = "1.5.0";

// M37 floor (ADR-098): manifests declaring an `orchestrator` node must declare
// engine_min >= this value.
const ORCHESTRATOR_ENGINE_MIN = "1.6.0";

// M38 floor (ADR-103): manifests declaring node `decide` routing or
// `output.result.on_mismatch` must declare engine_min >= this value.
const DECIDE_ENGINE_MIN = "1.7.0";

// M40 floor (ADR-108): manifests declaring node `settings.hooks` (the guardrail
// capability class) must declare engine_min >= this value.
const HOOKS_ENGINE_MIN = "1.8.0";

// M41 floor (ADR-109): manifests declaring a `consensus` node must declare
// engine_min >= this value.
const CONSENSUS_ENGINE_MIN = "1.9.0";

// M42 floor (ADR-114): manifests using the unified runner config / session
// features (`sessions:`, node `session:`, a judge `settings.runner`, an inline
// `settings.runner` object, or any runner config with `effort`/`env`) must
// declare engine_min >= this value.
export const SESSIONS_ENGINE_MIN = "2.0.0";

// ADR-118 floor: manifests where any node's `rework` declares `onExhaustion`
// (loop-node exhaustion routing) or `resetTargets` (human-node counter reset)
// must declare engine_min >= this value.
const REWORK_RESET_ENGINE_MIN = "2.1.0";

// ADR-120 floor (P2): manifests using artifact body injection — `input.requires[]
// .inline: true` OR any `{{ artifacts.<id>.content }}` template reference (in
// action.prompt / cli.command / an ai_judgment·skill_check gate prompt) — must
// declare engine_min >= this value. Detection reuses the SHARED
// `collectContentArtifactIds` scan so load-time and runtime never drift.
const ARTIFACT_INLINE_ENGINE_MIN = "2.2.0";

// ADR-154: cli/check commands referencing MAISTER_FLOW_DIR depend on the
// packaged-script install-dir injection that ships with engine 3.3.0.
const FLOW_DIR_ENGINE_MIN = "3.3.0";
const CONTEXT_REPOS_ENGINE_MIN = "3.4.0";
// ADR-160: the flow-level `reentry` key. Gated on the MANIFEST, not on `nodes`.
const REENTRY_ENGINE_MIN = "3.5.0";

// Engine 3.8.0 renders a consensus node's `prompt` for its draft participants;
// before, the drafters received the literal text. This engine cannot make an
// older one render, so a manifest that uses template variables in a consensus
// prompt while declaring a floor below 3.8.0 is WARNED about, not refused —
// refusing would break already-tagged packages on the very engine that fixed
// them. The runtime path is web/lib/flows/graph/consensus/runtime.ts.
const CONSENSUS_PROMPT_RENDER_ENGINE_MIN = "3.8.0";

// ADR-162 (D1/C-1): node types whose structured-output transport arrived with
// engine 3.6.0 — `output.result` on them is refused below that floor. The
// pre-3.6.0 arms (ai_coding/judge/cli/check) keep the 1.3.0 OUTPUT_ENGINE_MIN
// floor; human/form are refused unconditionally (no transport at any version).
const OUTPUT_COORDINATOR_NODE_TYPES: ReadonlySet<string> = new Set([
  "orchestrator",
  "consensus",
]);
const OUTPUT_HITL_NODE_TYPES: ReadonlySet<string> = new Set(["human", "form"]);

const PLAN_REVIEW_ENGINE_MIN = "3.1.0";

// ADR-120 (D12): `input.requires[].inline: true` is valid ONLY on prompt-bearing
// runner nodes — auto-appending an XML block makes no sense on a cli/check command
// or a prompt-less human/form node.
const INLINE_ALLOWED_NODE_TYPES: ReadonlySet<string> = new Set([
  "ai_coding",
  "judge",
  "orchestrator",
]);

// Returns true when any node is an orchestrator node. Used to gate the 1.6.0
// floor.
function declaresOrchestratorNode(nodes: NodeDef[]): boolean {
  return nodes.some((n) => n.type === "orchestrator");
}

// Returns true when any node is a consensus node. Used to gate the 1.9.0 floor.
function declaresConsensusNode(nodes: NodeDef[]): boolean {
  return nodes.some((n) => n.type === "consensus");
}

// M42 (ADR-114): true when a runner config object declares the new `effort` or
// `env` fields (a bare string profile-ref does not).
function runnerConfigHasNewFields(runner: unknown): boolean {
  return (
    !!runner &&
    typeof runner === "object" &&
    ("effort" in runner || "env" in runner)
  );
}

// M42 (ADR-114): true when a manifest uses any unified-runner/session feature
// that requires the 2.0.0 floor. Used to gate SESSIONS_ENGINE_MIN.
function declaresSessionFeatures(
  manifest: FlowYamlV1,
  nodes: NodeDef[],
): boolean {
  const m = manifest as {
    sessions?: Record<string, { runner?: unknown }>;
    runner_profiles?: Record<string, unknown>;
  };

  if (m.sessions && Object.keys(m.sessions).length > 0) return true;
  if (
    m.runner_profiles &&
    Object.values(m.runner_profiles).some(runnerConfigHasNewFields)
  ) {
    return true;
  }

  for (const n of nodes) {
    const node = n as {
      type: string;
      session?: unknown;
      settings?: { runner?: unknown };
      participants?: Array<{ runner?: unknown }>;
      synthesizer?: { runner?: unknown };
    };

    if (node.session !== undefined) return true;

    const settingsRunner = node.settings?.runner;

    // judge is newly runner-bearing; an inline-object settings.runner is new;
    // effort/env on any settings.runner is new.
    if (node.type === "judge" && settingsRunner !== undefined) return true;
    if (typeof settingsRunner === "object" && settingsRunner !== null) {
      return true;
    }

    if (node.type === "consensus") {
      for (const p of node.participants ?? []) {
        if (runnerConfigHasNewFields(p.runner)) return true;
      }
      if (runnerConfigHasNewFields(node.synthesizer?.runner)) return true;
    }
  }

  return false;
}

// M42 (ADR-114): session cross-references. A node's `session` must be the
// implicit `default` or a key declared in top-level `sessions:`; a consensus
// node MUST NOT join a session (consensus is excluded from `sessions:`).
function validateSessions(
  manifest: FlowYamlV1,
  nodes: NodeDef[],
  flowYamlPath: string,
): void {
  const declared = new Set(
    Object.keys(
      (manifest as { sessions?: Record<string, unknown> }).sessions ?? {},
    ),
  );

  for (const n of nodes) {
    const node = n as { id: string; type: string; session?: string };

    if (node.session === undefined) continue;

    if (node.type === "consensus") {
      throw new MaisterError(
        "CONFIG",
        `consensus node "${node.id}" must not declare a session (consensus is excluded from sessions:) in ${flowYamlPath}`,
      );
    }

    if (node.session !== "default" && !declared.has(node.session)) {
      throw new MaisterError(
        "CONFIG",
        `node "${node.id}" references undefined session "${node.session}" — declare it in top-level sessions: in ${flowYamlPath}`,
      );
    }
  }
}

// Returns true when any ai_coding node binds a catalog agent. Used to gate
// the 1.5.0 floor.
function declaresAgentBinding(nodes: NodeDef[]): boolean {
  for (const n of nodes) {
    const settings = (n as { settings?: { agent?: unknown } }).settings;

    if (settings?.agent !== undefined) return true;
  }

  return false;
}

// Returns true when the manifest uses any artifact feature (produces, artifact
// input.requires, or artifact_required gates). Used to gate the engine-min check.
function declaresArtifacts(nodes: NodeDef[]): boolean {
  for (const n of nodes) {
    if (n.output?.produces && n.output.produces.length > 0) return true;

    for (const req of n.input?.requires ?? []) {
      // bare non-steps.* string OR {artifact:...} object
      if (typeof req === "string") {
        if (!/^steps\./.test(req)) return true;
      } else {
        return true;
      }
    }

    for (const g of n.pre_finish?.gates ?? []) {
      if (g.kind === "artifact_required") return true;
    }
  }

  return false;
}

// Returns true when any node declares the M26 structured-output channel
// (`output.result`). Used to gate the engine-min check.
function declaresOutputResult(nodes: NodeDef[]): boolean {
  for (const n of nodes) {
    if (n.output?.result) return true;
  }

  return false;
}

// ADR-162 (C-10): the first human/form node declaring `output.result`, or null.
// Their vars come from the HITL input artifact and no transport exists for
// them at any engine version, so this is an unconditional refusal, not a floor.
function firstOutputResultOnHitlNode(nodes: NodeDef[]): NodeDef | null {
  for (const n of nodes) {
    if (n.output?.result && OUTPUT_HITL_NODE_TYPES.has(n.type)) return n;
  }

  return null;
}

// ADR-162 (C-11): the first orchestrator/consensus node declaring
// `output.result`, or null. Gated on OUTPUT_COORDINATOR_ENGINE_MIN.
function firstOutputResultOnCoordinatorNode(nodes: NodeDef[]): NodeDef | null {
  for (const n of nodes) {
    if (n.output?.result && OUTPUT_COORDINATOR_NODE_TYPES.has(n.type)) return n;
  }

  return null;
}

// Returns true when any node declares the M38 `decide` routing table or
// `output.result.on_mismatch` rework. Used to gate the 1.7.0 floor.
function declaresDecideOrOnMismatch(nodes: NodeDef[]): boolean {
  for (const n of nodes) {
    if ((n as { decide?: unknown }).decide !== undefined) return true;
    if (n.output?.result?.on_mismatch !== undefined) return true;
  }

  return false;
}

// Returns true when any node's `rework` block declares the ADR-118 fields
// `onExhaustion` (loop-node exhaustion routing) or `resetTargets` (human-node
// counter reset). Used to gate the 2.1.0 floor.
function declaresReworkResetOrOnExhaustion(nodes: NodeDef[]): boolean {
  for (const n of nodes) {
    const rework = (
      n as {
        rework?: { onExhaustion?: unknown; resetTargets?: unknown };
      }
    ).rework;

    if (rework?.onExhaustion !== undefined) return true;
    if (rework?.resetTargets !== undefined) return true;
  }

  return false;
}

// True when `text` holds at least one well-formed Mustache tag (`{{ … }}`),
// using the same tokenizer the renderer's default-expression pass relies on, so a
// stray `{{` in prose does not count.
function hasMustacheTag(text: string): boolean {
  let start = text.indexOf("{{");

  while (start !== -1) {
    if (findMustacheClose(text, start) !== -1) return true;
    start = text.indexOf("{{", start + 2);
  }

  return false;
}

// Ids of the consensus nodes whose `prompt` the 3.8.0 engine renders for the
// draft participants (a templated prompt). Drives the load-time WARN below the
// rendering floor; exported for the loader tests.
export function templatedConsensusNodeIds(nodes: NodeDef[]): string[] {
  return nodes
    .filter((n) => n.type === "consensus")
    .filter((n) => {
      const prompt = (n as { prompt?: unknown }).prompt;

      return typeof prompt === "string" && hasMustacheTag(prompt);
    })
    .map((n) => n.id);
}

// ADR-120 (P2): true when any node uses artifact body injection — an
// `input.requires[].inline: true` entry OR a `{{ artifacts.<id>.content }}`
// template reference. Reuses the SHARED `collectContentArtifactIds` scan (which
// unions both surfaces) so the load-time floor gate and the runtime resolver can
// never disagree about which manifests use the feature. Used to gate the 2.2.0
// floor.
function declaresArtifactContentInjection(nodes: NodeDef[]): boolean {
  return nodes.some((n) => collectContentArtifactIds(n).length > 0);
}

// ADR-154: true when any cli/check node's action.command references
// MAISTER_FLOW_DIR — the packaged-script materialization var that only
// engines >= 3.3.0 inject. Scan covers node actions only (scope v1: gates
// and requirement probes never receive the var; their misuse fails at
// runtime through the command's own `:?` guard).
function declaresFlowDirCommand(nodes: NodeDef[]): boolean {
  return nodes.some(
    (n) =>
      (n.type === "cli" || n.type === "check") &&
      typeof n.action?.command === "string" &&
      n.action.command.includes("MAISTER_FLOW_DIR"),
  );
}

// ADR-157: which nodes may declare read-only sibling-repo mounts. Only the three
// that dispatch to the ACP-session arm — `cli`/`check` are not sessions, and
// their `.strict()` settings schemas reject the key outright.
function declaresContextRepos(nodes: NodeDef[]): boolean {
  return nodes.some(
    (n) =>
      (n.type === "ai_coding" ||
        n.type === "judge" ||
        n.type === "orchestrator") &&
      Array.isArray(
        (n.settings as { context_repos?: unknown } | undefined)?.context_repos,
      ),
  );
}

function declaresPlanReview(nodes: NodeDef[]): boolean {
  return nodes.some(
    (node) => node.type === "human" && node.settings?.plan_review !== undefined,
  );
}

function validatePlanReviewNodes(nodes: NodeDef[], flowYamlPath: string): void {
  for (const node of nodes) {
    if (node.type !== "human" || node.settings?.plan_review === undefined) {
      continue;
    }

    const planReview = node.settings.plan_review;
    const transitions = node.transitions ?? {};
    const decisions = node.finish?.human?.decisions ?? [];
    const transitionKeys = Object.keys(transitions).sort();
    const expectedOutcomes = ["approve", "rework"];

    if (
      transitionKeys.length !== expectedOutcomes.length ||
      !expectedOutcomes.every((outcome) => transitionKeys.includes(outcome)) ||
      decisions.length !== expectedOutcomes.length ||
      !expectedOutcomes.every((outcome) => decisions.includes(outcome))
    ) {
      throw new MaisterError(
        "CONFIG",
        `Plan-review node "${node.id}" must declare exactly approve and rework outcomes in finish.human.decisions and transitions in ${flowYamlPath}`,
      );
    }

    if (
      transitions.approve === undefined ||
      node.rework?.allowedTargets.some(
        (target) => target === transitionNodeId(transitions.approve),
      )
    ) {
      throw new MaisterError(
        "CONFIG",
        `Plan-review node "${node.id}" approve must be a forward transition outside rework.allowedTargets in ${flowYamlPath}`,
      );
    }

    const reworkTarget = transitionNodeId(
      transitions[planReview.rework_transition],
    );

    if (
      reworkTarget === null ||
      node.rework === undefined ||
      !node.rework.allowedTargets.includes(reworkTarget)
    ) {
      throw new MaisterError(
        "CONFIG",
        `Plan-review node "${node.id}" rework_transition "${planReview.rework_transition}" must resolve to a declared rework target in ${flowYamlPath}`,
      );
    }

    if (node.settings.allowTakeover === true) {
      throw new MaisterError(
        "CONFIG",
        `Plan-review node "${node.id}" must not enable manual takeover in ${flowYamlPath}`,
      );
    }

    if (node.rework.commentsVar !== planReview.comments_var) {
      throw new MaisterError(
        "CONFIG",
        `Plan-review node "${node.id}" rework.commentsVar must equal settings.plan_review.comments_var in ${flowYamlPath}`,
      );
    }

    const requiredArtifacts = [
      planReview.plan_document_artifact,
      planReview.plan_review_artifact,
    ];

    if (new Set(requiredArtifacts).size !== requiredArtifacts.length) {
      throw new MaisterError(
        "CONFIG",
        `Plan-review node "${node.id}" must use distinct plan document and review artifact ids in ${flowYamlPath}`,
      );
    }

    const producers = nodes.filter((candidate) =>
      Object.values(candidate.transitions ?? {}).includes(node.id),
    );

    if (producers.length !== 1) {
      throw new MaisterError(
        "CONFIG",
        `Plan-review node "${node.id}" must have exactly one direct artifact-producing predecessor in ${flowYamlPath}`,
      );
    }

    for (const artifactId of requiredArtifacts) {
      const artifact = producers[0].output?.produces?.find(
        (candidate) => candidate.id === artifactId,
      );

      if (artifact?.kind !== "plan" || artifact.current !== true) {
        throw new MaisterError(
          "CONFIG",
          `Plan-review node "${node.id}" requires direct predecessor "${producers[0].id}" to produce current plan artifact "${artifactId}" in ${flowYamlPath}`,
        );
      }
    }

    log.debug(
      {
        flowYamlPath,
        nodeId: node.id,
        planDocumentArtifact: planReview.plan_document_artifact,
        planReviewArtifact: planReview.plan_review_artifact,
        maxDecisionReworks: planReview.max_decision_reworks,
      },
      "Plan-review manifest capability validated",
    );
  }
}

// ADR-120 (D12): returns the first node that declares `input.requires[].inline:
// true` on a node type that is NOT prompt-bearing (anything other than
// ai_coding/judge/orchestrator), or null when none. The offending node refuses
// the manifest at load (CONFIG).
function firstInlineOnNonPromptNode(nodes: NodeDef[]): NodeDef | null {
  for (const n of nodes) {
    if (INLINE_ALLOWED_NODE_TYPES.has(n.type)) continue;

    const requires = (n as { input?: { requires?: Array<unknown> } }).input
      ?.requires;

    for (const req of requires ?? []) {
      if (
        req &&
        typeof req === "object" &&
        (req as { inline?: unknown }).inline === true
      ) {
        return n;
      }
    }
  }

  return null;
}

// ADR-120 (Codex finding #3): returns the first `{ node, artifactId }` whose
// `input.requires[].inline: true` names an artifact id that is NOT a valid
// injectable slug (`^[A-Za-z0-9_-]+$`), or null when all are valid. A non-slug id
// is interpolated into the auto-append XML attribute AND a dotted Mustache path,
// so it would render malformed/unresolvable — refuse it at load (CONFIG) instead
// of failing opaquely at run time.
function firstInvalidInlineArtifactId(
  nodes: NodeDef[],
): { node: NodeDef; artifactId: string } | null {
  for (const n of nodes) {
    const requires = (n as { input?: { requires?: Array<unknown> } }).input
      ?.requires;

    for (const req of requires ?? []) {
      if (
        req &&
        typeof req === "object" &&
        (req as { inline?: unknown }).inline === true
      ) {
        const artifactId = (req as { artifact?: unknown }).artifact;

        if (
          typeof artifactId === "string" &&
          !isInjectableArtifactId(artifactId)
        ) {
          return { node: n, artifactId };
        }
      }
    }
  }

  return null;
}

// Returns true when any node declares the M40 guardrail hooks capability class
// (`settings.hooks`). Used to gate the 1.8.0 floor.
function declaresHooksBinding(nodes: NodeDef[]): boolean {
  return nodes.some(
    (n) => (n.settings as { hooks?: unknown } | undefined)?.hooks !== undefined,
  );
}

// Returns true when any node declares the M30 retry/session-policy keys
// (`retry_policy`, node `session_policy`, `rework.session_policy`) or the
// manifest carries a `defaults` block. Used to gate the 1.4.0 floor.
function declaresRetryOrSessionPolicy(
  manifest: FlowYamlV1,
  nodes: NodeDef[],
): boolean {
  const m = manifest as { defaults?: unknown };

  if (m.defaults !== undefined) return true;

  for (const n of nodes) {
    const node = n as {
      retry_policy?: unknown;
      session_policy?: unknown;
      rework?: { session_policy?: unknown };
    };

    if (node.retry_policy !== undefined) return true;
    if (node.session_policy !== undefined) return true;
    if (node.rework?.session_policy !== undefined) return true;
  }

  return false;
}

// Returns true when any gate declares M29 mutation features (must_touch /
// must_not_touch assertions or a mutation_report output kind). Shares the
// OUTPUT_ENGINE_MIN floor — D-C6/ADR-074: no version bump, broader trigger.
function declaresMutationAssertions(nodes: NodeDef[]): boolean {
  for (const n of nodes) {
    for (const g of n.pre_finish?.gates ?? []) {
      if (g.must_touch !== undefined || g.must_not_touch !== undefined) {
        return true;
      }
      if (g.output?.kind === "mutation_report") return true;
    }
  }

  return false;
}

// ADR-160: flow-level, so it reads the manifest rather than the node list.
function declaresReentry(manifest: FlowYamlV1): boolean {
  return typeof manifest.reentry === "string" && manifest.reentry.length > 0;
}

// ADR-165: schema references are compared NORMALIZED (a leading `./` stripped,
// surrounding whitespace trimmed) so `./schemas/x.json` and `schemas/x.json`
// are the same contract. Mirrors `schemaRefToFilePath` in the editor layer;
// duplicated rather than imported so the server loader keeps no dependency on
// the authoring surface.
function normalizeSchemaRef(ref: string): string {
  return ref.trim().replace(/^\.\//, "");
}

// ADR-165: the flow-level public-result export block, or null. Flow-level like
// `reentry`, so it reads the manifest rather than the node list.
type ResultExportDecl = {
  schema: string;
  from: string[];
  required: boolean;
  native_contract?: FlowNativeContract;
};

function resultExportOf(manifest: FlowYamlV1): ResultExportDecl | null {
  const declared = (manifest as { result?: { export?: ResultExportDecl } })
    .result?.export;

  return declared ?? null;
}

// The 3.7.0-floored orchestrator `delegation` keys. `max_fanout` / `max_depth`
// predate ADR-165 and stay parseable (and advisory) at any engine version — only
// the NEW keys carry the floor, so no shipped manifest gains a refusal.
function firstNodeWithRahDelegationKey(nodes: NodeDef[]): {
  node: NodeDef;
  key: string;
} | null {
  for (const n of nodes) {
    const delegation = (
      n as { settings?: { delegation?: Record<string, unknown> } }
    ).settings?.delegation;

    if (!delegation) continue;
    if (delegation.max_active_children !== undefined) {
      return { node: n, key: "max_active_children" };
    }
    if (delegation.budget !== undefined) return { node: n, key: "budget" };
  }

  return null;
}

// R10: an orchestrator node in a >= 3.7.0 manifest MUST declare a COMPLETE
// budget. Returns the first offender plus the first missing key, or null.
const RAH_BUDGET_KEYS = [
  "max_tokens",
  "wall_clock_minutes",
  "max_child_runs",
  "consecutive_failures",
] as const;

function firstOrchestratorWithIncompleteBudget(nodes: NodeDef[]): {
  node: NodeDef;
  missing: string;
} | null {
  for (const n of nodes) {
    if (n.type !== "orchestrator") continue;
    const budget = (
      n as {
        settings?: { delegation?: { budget?: Record<string, unknown> } };
      }
    ).settings?.delegation?.budget;

    if (!budget) return { node: n, missing: "budget" };
    for (const key of RAH_BUDGET_KEYS) {
      if (budget[key] === undefined) return { node: n, missing: key };
    }
  }

  return null;
}

// Cross-reference + cycle + engine validation for a graph (`nodes[]`) manifest
// (ADR-026). zod has already validated node/gate shape; this enforces the
// graph-level invariants that zod cannot express.
function validateFormAnswerConsumers(nodes: NodeDef[], engineMin: string, flowYamlPath: string) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  function reaches(start: NodeDef, target: string): boolean {
    const seen = new Set([start.id]);
    const pending = [start];
    for (const node of pending) {
      for (const edge of Object.values(node.transitions ?? {})) {
        const id = transitionNodeId(edge);
        if (id === target) return true;
        const next = id && byId.get(id);
        if (next && !seen.has(next.id)) {
          seen.add(next.id);
          pending.push(next);
        }
      }
    }
    return false;
  }

  for (const node of nodes) {
    const bindings = node.input?.form_answers;
    if (!bindings) continue;
    if (!semverGte(engineMin, MEDIA_STRUCTURED_ASK_ENGINE_MIN))
      throw new MaisterError("CONFIG", `input.form_answers requires compat.engine_min >= ${MEDIA_STRUCTURED_ASK_ENGINE_MIN} in ${flowYamlPath}`);
    if (!["ai_coding", "orchestrator", "judge", "cli", "check"].includes(node.type))
      throw new MaisterError("CONFIG", `Unsupported form answer consumer "${node.id}" in ${flowYamlPath}`);
    if (new Set(bindings.map((binding) => binding.as)).size !== bindings.length)
      throw new MaisterError("CONFIG", `Duplicate form answer aliases on "${node.id}" in ${flowYamlPath}`);
    for (const binding of bindings) {
      const form = byId.get(binding.form);
      if (form?.type !== "form" || !reaches(form, node.id))
        throw new MaisterError("CONFIG", `Form answer binding "${binding.as}" requires a predecessor form in ${flowYamlPath}`);
    }
  }
}

export function validateGraphManifest(
  manifest: FlowYamlV1,
  nodes: NodeDef[],
  flowYamlPath: string,
  opts?: {
    roleRefs?: readonly string[] | ReadonlySet<string>;
    capabilityRefIds?: CapabilityRefIdSets;
  },
): void {
  // Graph flows must declare a sufficient engine_min.
  if (!declaresGraphCapableEngineMin(manifest.compat?.engine_min)) {
    throw new MaisterError(
      "CONFIG",
      `graph flow ${flowYamlPath} must declare compat.engine_min >= ${GRAPH_MIN_ENGINE_VERSION} (got ${
        manifest.compat?.engine_min ?? "unset"
      })`,
    );
  }

  const engineMin = manifest.compat?.engine_min ?? "";
  validateFormAnswerConsumers(nodes, engineMin, flowYamlPath);

  if (
    usesAutonomousCompletionSyntax(manifest) &&
    !semverGte(engineMin, AUTONOMOUS_COMPLETION_ENGINE_MIN)
  )
    throw new MaisterError(
      "CONFIG",
      `Autonomous completion requires compat.engine_min >= ${AUTONOMOUS_COMPLETION_ENGINE_MIN}`,
      {
        details: { reason: "autonomy_engine_min" },
      },
    );
  const publicationNodes = nodes.some(
    (node) =>
      node.type === "publish" ||
      (node.type === "wait" &&
        (node.on.kind === "ci" || node.on.kind === "pr")),
  );

  if (publicationNodes && !semverGte(engineMin, PUBLICATION_ENGINE_MIN))
    throw new MaisterError(
      "CONFIG",
      `Flow publication and provider waits require compat.engine_min >= ${PUBLICATION_ENGINE_MIN}`,
      {
        details: { reason: "wait_engine_min" },
      },
    );

  if (
    nodes.some((node) => node.type === "wait") &&
    !semverGte(engineMin, WAIT_ENGINE_MIN)
  ) {
    throw new MaisterError(
      "CONFIG",
      `Flow waits require compat.engine_min >= ${WAIT_ENGINE_MIN}`,
      {
        details: { reason: "wait_engine_min" },
      },
    );
  }
  for (const node of nodes) {
    if (node.type !== "wait") continue;
    if (node.on.kind === "signal" && node.on.payload_schema !== undefined)
      compileWaitPayloadSchema(node.on.payload_schema);
    const error = waitTransitionError(
      node.on,
      node.transitions,
      node.rework?.onExhaustion,
    );

    if (error) {
      log.debug({ nodeId: node.id, error }, "wait graph transitions refused");
      throw new MaisterError("CONFIG", `wait node "${node.id}" ${error}`);
    }
  }
  const artifactsPresent = declaresArtifacts(nodes);

  // Engine gate: manifests declaring artifacts require engine_min >= 1.2.0.
  if (artifactsPresent && !semverGte(engineMin, ARTIFACT_ENGINE_MIN)) {
    throw new MaisterError(
      "CONFIG",
      `graph flow ${flowYamlPath} is declaring artifacts but engine_min "${engineMin}" < ${ARTIFACT_ENGINE_MIN} — bump compat.engine_min to ${ARTIFACT_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
    );
  }

  // ADR-162 (C-10): human/form take their vars from the HITL input artifact —
  // a declared `output.result` there is dead config at every engine version, so
  // the refusal carries no floor.
  const hitlOutputNode = firstOutputResultOnHitlNode(nodes);

  if (hitlOutputNode) {
    throw new MaisterError(
      "CONFIG",
      `graph flow ${flowYamlPath} declares output.result on node "${hitlOutputNode.id}" of type ${hitlOutputNode.type} — human/form nodes take their vars from the HITL input artifact; remove output.result`,
    );
  }

  // ADR-162 (C-11): the orchestrator (sentinel) and consensus (engine vars)
  // transports arrived with engine 3.6.0. Below the floor an older engine picks
  // a transport neither node provisions, so the declaration is refused loudly.
  const coordinatorOutputNode = firstOutputResultOnCoordinatorNode(nodes);

  if (coordinatorOutputNode) {
    const ok = semverGte(engineMin, OUTPUT_COORDINATOR_ENGINE_MIN);

    log.debug(
      {
        flowYamlPath,
        nodeId: coordinatorOutputNode.id,
        nodeType: coordinatorOutputNode.type,
        declared: engineMin || "(unset)",
        required: OUTPUT_COORDINATOR_ENGINE_MIN,
        ok,
      },
      "[engine-gate] output.result coordinator floor",
    );
    if (!ok) {
      throw new MaisterError(
        "CONFIG",
        `graph flow ${flowYamlPath} declares output.result on node "${coordinatorOutputNode.id}" of type ${coordinatorOutputNode.type} but engine_min "${engineMin}" < ${OUTPUT_COORDINATOR_ENGINE_MIN} — bump compat.engine_min to ${OUTPUT_COORDINATOR_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
      );
    }
  }

  // Engine gate (M26): manifests declaring `output.result` require
  // engine_min >= 1.3.0. Runs AFTER the ADR-162 node-type refusals above so an
  // author whose real problem is "this node type has no transport" or "this arm
  // needs 3.6.0" gets that answer first instead of a 1.3.0 bump that would not
  // help. Manifests without `output.result` stay valid at any engine_min.
  if (declaresOutputResult(nodes) && !semverGte(engineMin, OUTPUT_ENGINE_MIN)) {
    throw new MaisterError(
      "CONFIG",
      `graph flow ${flowYamlPath} is declaring output.result but engine_min "${engineMin}" < ${OUTPUT_ENGINE_MIN} — bump compat.engine_min to ${OUTPUT_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
    );
  }

  if (
    nodes.some(
      (node) =>
        (node.type === "ai_coding" || node.type === "cli") &&
        node.retry_policy?.on_reasons !== undefined,
    ) &&
    !semverGte(engineMin, CONTEXT_RETRY_ENGINE_MIN)
  ) {
    throw new MaisterError(
      "CONFIG",
      `graph flow ${flowYamlPath} requires compat.engine_min >= ${CONTEXT_RETRY_ENGINE_MIN} for retry_policy.on_reasons`,
    );
  }

  // Engine gate (M30, ADR-080/081): retry_policy / session_policy / defaults
  // require engine_min >= 1.4.0. Manifests without them stay valid at any
  // engine_min.
  if (
    declaresRetryOrSessionPolicy(manifest, nodes) &&
    !semverGte(engineMin, POLICY_ENGINE_MIN)
  ) {
    throw new MaisterError(
      "CONFIG",
      `graph flow ${flowYamlPath} is declaring retry_policy/session_policy but engine_min "${engineMin}" < ${POLICY_ENGINE_MIN} — bump compat.engine_min to ${POLICY_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
    );
  }

  // Engine gate widened for M29 (ADR-074, D-C6 — NO version bump): mutation
  // assertions / mutation_report gate outputs reuse the SAME 1.3.0 floor.
  // Manifests without them stay valid at any engine_min.
  if (
    declaresMutationAssertions(nodes) &&
    !semverGte(engineMin, OUTPUT_ENGINE_MIN)
  ) {
    throw new MaisterError(
      "CONFIG",
      `graph flow ${flowYamlPath} is declaring mutation assertions (must_touch/must_not_touch or a mutation_report gate output) but engine_min "${engineMin}" < ${OUTPUT_ENGINE_MIN} — bump compat.engine_min to ${OUTPUT_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
    );
  }

  // M34 (ADR-089): the catalog-agent node binding requires the 1.5.0 floor.
  // Manifests without `settings.agent` stay valid at any engine_min.
  if (
    declaresAgentBinding(nodes) &&
    !semverGte(engineMin, AGENT_BINDING_ENGINE_MIN)
  ) {
    throw new MaisterError(
      "CONFIG",
      `graph flow ${flowYamlPath} is declaring a catalog-agent binding (settings.agent) but engine_min "${engineMin}" < ${AGENT_BINDING_ENGINE_MIN} — bump compat.engine_min to ${AGENT_BINDING_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
    );
  }

  // M37 (ADR-098): an orchestrator node requires the 1.6.0 floor. Manifests
  // without an orchestrator node stay valid at any engine_min.
  if (
    declaresOrchestratorNode(nodes) &&
    !semverGte(engineMin, ORCHESTRATOR_ENGINE_MIN)
  ) {
    throw new MaisterError(
      "CONFIG",
      `graph flow ${flowYamlPath} is declaring an orchestrator node but engine_min "${engineMin}" < ${ORCHESTRATOR_ENGINE_MIN} — bump compat.engine_min to ${ORCHESTRATOR_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
    );
  }

  // M38 (ADR-103): node `decide` routing or `output.result.on_mismatch` requires
  // the 1.7.0 floor. Manifests declaring neither stay valid at any engine_min.
  if (declaresDecideOrOnMismatch(nodes)) {
    const ok = semverGte(engineMin, DECIDE_ENGINE_MIN);

    log.debug(
      {
        flowYamlPath,
        declared: engineMin || "(unset)",
        required: DECIDE_ENGINE_MIN,
        ok,
      },
      "[engine-gate] decide/on_mismatch floor",
    );
    if (!ok) {
      throw new MaisterError(
        "CONFIG",
        `graph flow ${flowYamlPath} is declaring decide/on_mismatch but engine_min "${engineMin}" < ${DECIDE_ENGINE_MIN} — bump compat.engine_min to ${DECIDE_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
      );
    }
  }

  // M40 (ADR-108): node `settings.hooks` requires the 1.8.0 floor. Manifests
  // declaring no hooks stay valid at any engine_min.
  if (declaresHooksBinding(nodes)) {
    const ok = semverGte(engineMin, HOOKS_ENGINE_MIN);

    log.debug(
      {
        flowYamlPath,
        declared: engineMin || "(unset)",
        required: HOOKS_ENGINE_MIN,
        ok,
      },
      "[engine-gate] hooks floor",
    );
    if (!ok) {
      throw new MaisterError(
        "CONFIG",
        `graph flow ${flowYamlPath} is declaring settings.hooks but engine_min "${engineMin}" < ${HOOKS_ENGINE_MIN} — bump compat.engine_min to ${HOOKS_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
      );
    }
  }

  // ADR-154: a cli/check action.command referencing MAISTER_FLOW_DIR needs
  // the packaged-script injection from engine 3.3.0. Manifests not using the
  // var stay valid at any engine_min.
  if (declaresFlowDirCommand(nodes)) {
    const ok = semverGte(engineMin, FLOW_DIR_ENGINE_MIN);

    log.debug(
      {
        flowYamlPath,
        declared: engineMin || "(unset)",
        required: FLOW_DIR_ENGINE_MIN,
        ok,
      },
      "[engine-gate] MAISTER_FLOW_DIR floor",
    );
    if (!ok) {
      throw new MaisterError(
        "CONFIG",
        `graph flow ${flowYamlPath} references MAISTER_FLOW_DIR in a cli/check command but engine_min "${engineMin}" < ${FLOW_DIR_ENGINE_MIN} — bump compat.engine_min to ${FLOW_DIR_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
      );
    }
  }

  // ADR-157: a node declaring settings.context_repos needs the sibling-mount
  // materialization from engine 3.4.0. Manifests not declaring it stay valid at
  // any engine_min (mirrors the MAISTER_FLOW_DIR floor above).
  if (declaresContextRepos(nodes)) {
    const ok = semverGte(engineMin, CONTEXT_REPOS_ENGINE_MIN);

    log.debug(
      {
        flowYamlPath,
        declared: engineMin || "(unset)",
        required: CONTEXT_REPOS_ENGINE_MIN,
        ok,
      },
      "[engine-gate] context_repos floor",
    );
    if (!ok) {
      throw new MaisterError(
        "CONFIG",
        `graph flow ${flowYamlPath} declares settings.context_repos but engine_min "${engineMin}" < ${CONTEXT_REPOS_ENGINE_MIN} — bump compat.engine_min to ${CONTEXT_REPOS_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
      );
    }
  }

  // ADR-160: the flow-level `reentry` key names the node an operator's rework
  // claim re-enters the graph at. Gated on the MANIFEST — the key is flow-level,
  // not per-node — so a manifest that never declares it stays valid at any
  // engine_min and compiles byte-identically to before.
  if (declaresReentry(manifest)) {
    const ok = semverGte(engineMin, REENTRY_ENGINE_MIN);

    log.debug(
      {
        flowYamlPath,
        declared: engineMin || "(unset)",
        required: REENTRY_ENGINE_MIN,
        ok,
      },
      "[engine-gate] reentry floor",
    );
    if (!ok) {
      throw new MaisterError(
        "CONFIG",
        `graph flow ${flowYamlPath} declares reentry but engine_min "${engineMin}" < ${REENTRY_ENGINE_MIN} — bump compat.engine_min to ${REENTRY_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
      );
    }

    const reentry = manifest.reentry as string;

    if (!nodes.some((n) => n.id === reentry)) {
      throw new MaisterError(
        "CONFIG",
        `graph flow ${flowYamlPath} declares reentry "${reentry}" but no node with that id exists`,
      );
    }
  }

  // ADR-165 (R8/R9): the flow-level `result.export` block. Gated on the
  // MANIFEST, so a flow that never declares it stays valid at any engine_min and
  // compiles byte-identically to before.
  const resultExport = resultExportOf(manifest);

  if (resultExport) {
    const minimum =
      resultExport.native_contract === undefined
        ? undefined
        : FLOW_NATIVE_CONTRACT_ENGINE_MIN[resultExport.native_contract];

    if (minimum !== undefined && !semverGte(engineMin, minimum))
      throw new MaisterError(
        "CONFIG",
        `graph flow ${flowYamlPath} declares ${resultExport.native_contract} but engine_min "${engineMin}" < ${minimum} — bump compat.engine_min to ${minimum}`,
      );
    if (
      resultExport.native_contract === OPERATIONAL_EVIDENCE_CONTRACT &&
      !resultExport.required
    )
      throw new MaisterError(
        "CONFIG",
        "Operational evidence export must be required",
      );
    const ok = semverGte(engineMin, RAH_ENGINE_MIN);

    log.debug(
      {
        flowYamlPath,
        declared: engineMin || "(unset)",
        required: RAH_ENGINE_MIN,
        ok,
      },
      "[engine-gate] result.export floor",
    );
    if (!ok) {
      throw new MaisterError(
        "CONFIG",
        `graph flow ${flowYamlPath} declares result.export but engine_min "${engineMin}" < ${RAH_ENGINE_MIN} — bump compat.engine_min to ${RAH_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
      );
    }

    const exportSchema = normalizeSchemaRef(resultExport.schema);

    for (const producerId of resultExport.from) {
      const producer = nodes.find((n) => n.id === producerId);

      if (!producer) {
        throw new MaisterError(
          "CONFIG",
          `graph flow ${flowYamlPath} declares result.export.from "${producerId}" but no node with that id exists`,
        );
      }
      if (OUTPUT_HITL_NODE_TYPES.has(producer.type)) {
        throw new MaisterError(
          "CONFIG",
          `graph flow ${flowYamlPath} declares result.export.from "${producerId}" but that node is a ${producer.type} node — human/form nodes have no structured-output transport and can never publish a result`,
        );
      }
      if (!producer.output?.result) {
        throw new MaisterError(
          "CONFIG",
          `graph flow ${flowYamlPath} declares result.export.from "${producerId}" but that node declares no output.result — every permitted producer must satisfy the export schema`,
        );
      }
      if (normalizeSchemaRef(producer.output.result.schema) !== exportSchema) {
        throw new MaisterError(
          "CONFIG",
          `graph flow ${flowYamlPath} declares result.export.schema "${resultExport.schema}" but node "${producerId}" declares output.result.schema "${producer.output.result.schema}" — every permitted producer must satisfy the SAME export schema`,
        );
      }
      // A required export cannot be satisfied by an optional producer: absence
      // at the producer would leave the run with no result and no failure. The
      // loaded manifest reflects the forcing, so the seam and the terminal gate
      // both see the same contract.
      if (resultExport.required) {
        producer.output.result.required = true;
      }
    }
  }

  // ADR-165 (R9): the NEW orchestrator delegation keys carry the same floor.
  const rahDelegationNode = firstNodeWithRahDelegationKey(nodes);

  if (rahDelegationNode && !semverGte(engineMin, RAH_ENGINE_MIN)) {
    throw new MaisterError(
      "CONFIG",
      `graph flow ${flowYamlPath} declares settings.delegation.${rahDelegationNode.key} on node "${rahDelegationNode.node.id}" but engine_min "${engineMin}" < ${RAH_ENGINE_MIN} — bump compat.engine_min to ${RAH_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
    );
  }

  // ADR-165 (R10): at or above the floor an orchestrator node's bounds are LIVE,
  // and an unbounded spend dimension is exactly what the harness exists to
  // prevent — so the budget is REQUIRED and COMPLETE. Below the floor the node
  // declaration is advisory, so a pre-3.7.0 orchestrator manifest without a
  // budget still loads.
  if (semverGte(engineMin, RAH_ENGINE_MIN)) {
    const incomplete = firstOrchestratorWithIncompleteBudget(nodes);

    if (incomplete) {
      throw new MaisterError(
        "CONFIG",
        `graph flow ${flowYamlPath} declares an orchestrator node "${incomplete.node.id}" at engine_min ${engineMin} but its settings.delegation.budget is missing "${incomplete.missing}" — an orchestrator at ${RAH_ENGINE_MIN}+ must declare a complete budget (${RAH_BUDGET_KEYS.join(", ")})`,
      );
    }
  }

  // M41 (ADR-109): a consensus node requires the 1.9.0 floor. Manifests
  // without a consensus node stay valid at any engine_min.
  if (
    declaresConsensusNode(nodes) &&
    !semverGte(engineMin, CONSENSUS_ENGINE_MIN)
  ) {
    throw new MaisterError(
      "CONFIG",
      `graph flow ${flowYamlPath} is declaring a consensus node but engine_min "${engineMin}" < ${CONSENSUS_ENGINE_MIN} — bump compat.engine_min to ${CONSENSUS_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
    );
  }

  // M42 (ADR-114): the unified runner config + session features require the
  // 2.0.0 floor. Manifests using none of them stay valid at any engine_min.
  if (
    declaresSessionFeatures(manifest, nodes) &&
    !semverGte(engineMin, SESSIONS_ENGINE_MIN)
  ) {
    throw new MaisterError(
      "CONFIG",
      `graph flow ${flowYamlPath} is declaring sessions / a unified runner config (sessions:, node session:, settings.runner object, judge runner, or effort/env) but engine_min "${engineMin}" < ${SESSIONS_ENGINE_MIN} — bump compat.engine_min to ${SESSIONS_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
    );
  }

  // ADR-118: rework `onExhaustion` / `resetTargets` require the 2.1.0 floor.
  // Manifests declaring neither stay valid at any engine_min.
  if (declaresReworkResetOrOnExhaustion(nodes)) {
    const ok = semverGte(engineMin, REWORK_RESET_ENGINE_MIN);

    log.debug(
      {
        flowYamlPath,
        declared: engineMin || "(unset)",
        required: REWORK_RESET_ENGINE_MIN,
        ok,
      },
      "[engine-floor] rework-reset gate",
    );
    if (!ok) {
      throw new MaisterError(
        "CONFIG",
        `graph flow ${flowYamlPath} is declaring rework onExhaustion/resetTargets but engine_min "${engineMin}" < ${REWORK_RESET_ENGINE_MIN} — bump compat.engine_min to ${REWORK_RESET_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
      );
    }
  }

  // ADR-120 (P2): artifact body injection — `input.requires[].inline: true` OR a
  // `{{ artifacts.<id>.content }}` template reference — requires the 2.2.0 floor.
  // Both surfaces detected via the shared `collectContentArtifactIds` scan so the
  // load-time gate and runtime resolver never drift. Manifests using neither stay
  // valid at any engine_min.
  if (declaresArtifactContentInjection(nodes)) {
    const ok = semverGte(engineMin, ARTIFACT_INLINE_ENGINE_MIN);

    log.debug(
      {
        flowYamlPath,
        declared: engineMin || "(unset)",
        required: ARTIFACT_INLINE_ENGINE_MIN,
        ok,
      },
      "[engine-floor] artifact body injection gate",
    );
    if (!ok) {
      throw new MaisterError(
        "CONFIG",
        `graph flow ${flowYamlPath} is declaring artifact body injection ({{ artifacts.<id>.content }} or input.requires[].inline) but engine_min "${engineMin}" < ${ARTIFACT_INLINE_ENGINE_MIN} — bump compat.engine_min to ${ARTIFACT_INLINE_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
      );
    }
  }

  const templatedConsensusNodes = templatedConsensusNodeIds(nodes);

  if (
    templatedConsensusNodes.length > 0 &&
    !semverGte(engineMin, CONSENSUS_PROMPT_RENDER_ENGINE_MIN)
  ) {
    log.warn(
      {
        flowYamlPath,
        declared: engineMin || "(unset)",
        required: CONSENSUS_PROMPT_RENDER_ENGINE_MIN,
        nodes: templatedConsensusNodes,
      },
      "[engine-floor] consensus prompt uses template variables below the rendering floor — engines before 3.8.0 forward the literal text to the drafters; bump compat.engine_min",
    );
  }

  if (
    declaresPlanReview(nodes) &&
    !semverGte(engineMin, PLAN_REVIEW_ENGINE_MIN)
  ) {
    throw new MaisterError(
      "CONFIG",
      `graph flow ${flowYamlPath} is declaring settings.plan_review but engine_min "${engineMin}" < ${PLAN_REVIEW_ENGINE_MIN} — bump compat.engine_min to ${PLAN_REVIEW_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
    );
  }

  // ADR-247: AI output repair, output.changes, AI produces[].path, produces
  // metadata (allow_empty / required_sections / root), and
  // rework.allow_session_override require engine_min >= 3.18.0.
  const outputRepairFeature = firstOutputRepairFeature(manifest, nodes);

  if (
    outputRepairFeature !== null &&
    !semverGte(engineMin, OUTPUT_REPAIR_ENGINE_MIN)
  ) {
    log.warn(
      {
        flowName: manifest.name,
        flowYamlPath,
        ruleCode: "output_repair_engine_min",
        feature: outputRepairFeature,
        declared: engineMin || "(unset)",
        required: OUTPUT_REPAIR_ENGINE_MIN,
      },
      "[engine-floor] output repair feature below 3.18.0",
    );
    throw new MaisterError(
      "CONFIG",
      `graph flow ${flowYamlPath} declares ${outputRepairFeature} which requires compat.engine_min >= ${OUTPUT_REPAIR_ENGINE_MIN} (got "${engineMin}") — bump compat.engine_min to ${OUTPUT_REPAIR_ENGINE_MIN} (host engine is ${MAISTER_ENGINE_VERSION})`,
    );
  }

  // ADR-120 (D12): `input.requires[].inline: true` is valid only on prompt-bearing
  // nodes (ai_coding/judge/orchestrator). On cli/check/human/form an auto-appended
  // XML block would corrupt the command or land on a prompt-less node — refuse.
  const inlineOffender = firstInlineOnNonPromptNode(nodes);

  if (inlineOffender) {
    throw new MaisterError(
      "CONFIG",
      `node "${inlineOffender.id}" (type ${inlineOffender.type}) declares input.requires[].inline: true, which is valid only on ai_coding/judge/orchestrator nodes in ${flowYamlPath}`,
    );
  }

  // ADR-120 (Codex finding #3): a body-injectable artifact id is interpolated
  // into the auto-append XML attribute + a dotted Mustache path, so it MUST be a
  // slug. Refuse a non-slug inline id at load rather than rendering malformed XML
  // / an unresolvable template at run time.
  const badInlineId = firstInvalidInlineArtifactId(nodes);

  if (badInlineId) {
    throw new MaisterError(
      "CONFIG",
      `node "${badInlineId.node.id}" declares input.requires[].inline for artifact id "${badInlineId.artifactId}", which is not a valid injectable id (must match /^[A-Za-z0-9_-]+$/) in ${flowYamlPath}`,
    );
  }

  const nodeIds = new Set<string>();

  for (const n of nodes) {
    if (n.id === TERMINAL_TRANSITION_TARGET) {
      throw new MaisterError(
        "CONFIG",
        `node id "${TERMINAL_TRANSITION_TARGET}" is reserved as the terminal transition target in ${flowYamlPath}`,
      );
    }
    if (nodeIds.has(n.id)) {
      throw new MaisterError(
        "CONFIG",
        `Duplicate node id "${n.id}" in ${flowYamlPath}`,
      );
    }
    nodeIds.add(n.id);
  }

  const refUnknown = (where: string, id: string): never => {
    throw new MaisterError(
      "CONFIG",
      `${where} references unknown node id "${id}" in ${flowYamlPath}`,
    );
  };

  const roleRefs =
    opts?.roleRefs === undefined
      ? undefined
      : opts.roleRefs instanceof Set
        ? opts.roleRefs
        : new Set(opts.roleRefs);

  const gateIds = new Set<string>();
  let settingsNodeCount = 0;
  const enforcementTally: Record<string, number> = {};

  // Artifact validation (rules 1-5) runs only when engine_min >= 1.2.0.
  // A no-artifacts graph at 1.1.0 is still valid (backward compat).
  if (semverGte(engineMin, ARTIFACT_ENGINE_MIN)) {
    validateArtifacts(nodes, flowYamlPath, engineMin);
  }

  const nodesById = new Map(nodes.map((n) => [n.id, n]));

  for (const n of nodes) {
    verifyOutputRepairAndFreshAttempt(
      n,
      nodesById,
      manifest.defaults?.output_repair,
      manifest.execution?.workspace,
      manifest.name,
    );
  }

  validatePlanReviewNodes(nodes, flowYamlPath);

  // Rule 6 (M15): blocking human_review gates deadlock promotion — reject always.
  validateNoBlockingHumanReview(nodes, flowYamlPath);
  validateConsensusNodes(nodes, flowYamlPath);
  validateSessions(manifest, nodes, flowYamlPath);

  const capabilityRefIds = opts?.capabilityRefIds;

  // M27/T-C6 (C6-top): reject package-level required MCP refs (manifest
  // top-level `mcps`) absent from the project registry. Skipped when no
  // registry is supplied (back-compat callers with no project context).
  if (capabilityRefIds !== undefined) {
    const unknownPackageMcp = firstUnknownPackageMcpRef(
      manifest.mcps,
      capabilityRefIds.mcp,
    );

    if (unknownPackageMcp !== null) {
      throw new MaisterError(
        "CONFIG",
        `flow package declares unknown required mcp capability ref "${unknownPackageMcp}" in ${flowYamlPath}`,
      );
    }
  }

  for (const n of nodes) {
    validateNodeRoleRefs(n, flowYamlPath, roleRefs);

    if (n.settings) {
      settingsNodeCount += 1;
      validateNodeSettings(
        n,
        flowYamlPath,
        roleRefs,
        enforcementTally,
        capabilityRefIds,
      );
    }

    for (const g of n.pre_finish?.gates ?? []) {
      if (gateIds.has(g.id)) {
        throw new MaisterError(
          "CONFIG",
          `Duplicate gate id "${g.id}" in ${flowYamlPath}`,
        );
      }
      gateIds.add(g.id);

      for (const sf of g.staleFrom ?? []) {
        if (!nodeIds.has(sf)) refUnknown(`gate "${g.id}" staleFrom`, sf);
      }
    }

    for (const [decision, declared] of Object.entries(n.transitions ?? {})) {
      const target = transitionNodeId(declared);

      if (!target) continue;
      if (!nodeIds.has(target)) {
        refUnknown(`node "${n.id}" transition "${decision}"`, target);
      }
    }

    for (const decision of n.finish?.human?.decisions ?? []) {
      // Object.hasOwn (not `in`) so a decision literally named `toString` /
      // `constructor` / `valueOf` cannot pass via an inherited prototype key.
      if (!n.transitions || !Object.hasOwn(n.transitions, decision)) {
        throw new MaisterError(
          "CONFIG",
          `node "${n.id}" human decision "${decision}" has no declared transition in ${flowYamlPath}`,
        );
      }
    }

    for (const t of n.rework?.allowedTargets ?? []) {
      if (!nodeIds.has(t))
        refUnknown(`node "${n.id}" rework.allowedTargets`, t);
    }

    for (const req of n.input?.requires ?? []) {
      // steps.<id>.… refs name a node id and are validated against nodeIds.
      // Bare non-steps.* strings are typed-artifact names validated by
      // validateArtifacts (above, when engine_min >= 1.2.0). Object form
      // {artifact:...} is also handled there.
      if (typeof req !== "string") continue;
      const m = /^steps\.([^.]+)\./.exec(req);

      if (m && !nodeIds.has(m[1])) {
        refUnknown(`node "${n.id}" input.requires`, m[1]);
      }
    }

    const template = nodeActionTemplate(n);

    if (template !== undefined) {
      try {
        Mustache.parse(template);
      } catch (err) {
        throw new MaisterError(
          "CONFIG",
          `flow.yaml node ${n.id}: invalid mustache template — ${asError(err).message}`,
          { cause: asError(err) },
        );
      }
    }
  }

  const unbounded = findUnboundedCycle(nodes);

  if (unbounded) {
    throw new MaisterError(
      "CONFIG",
      `graph flow ${flowYamlPath} has an unbounded cycle (${unbounded.join(
        " -> ",
      )}); a node on the cycle must declare rework.maxLoops`,
    );
  }

  log.info(
    {
      path: flowYamlPath,
      nodes: nodes.length,
      gates: gateIds.size,
      settingsNodes: settingsNodeCount,
      enforcementTally,
    },
    "flow.yaml graph manifest loaded",
  );
}

function firstOutputRepairFeature(
  manifest: FlowYamlV1,
  nodes: NodeDef[],
): string | null {
  if (manifest.defaults?.output_repair !== undefined) {
    return "defaults.output_repair";
  }
  for (const n of nodes) {
    if (n.output?.repair !== undefined) return `node "${n.id}" output.repair`;
    if (n.output?.changes !== undefined) return `node "${n.id}" output.changes`;
    if (n.rework?.allow_session_override !== undefined) {
      return `node "${n.id}" rework.allow_session_override`;
    }
    const isAi =
      n.type === "ai_coding" || n.type === "judge" || n.type === "orchestrator";

    for (const p of n.output?.produces ?? []) {
      if (p.allow_empty !== undefined) {
        return `node "${n.id}" produces "${p.id}" allow_empty`;
      }
      if (p.required_sections !== undefined) {
        return `node "${n.id}" produces "${p.id}" required_sections`;
      }
      if (p.root !== undefined) {
        return `node "${n.id}" produces "${p.id}" root`;
      }
      if (isAi && p.path !== undefined && p.visual_evidence === undefined) {
        return `node "${n.id}" produces "${p.id}" path`;
      }
    }
  }

  return null;
}

// Validates artifact-level invariants (rules 1-5, M12). Called only when
// engine_min >= 1.2.0 so backward-compat graphs are untouched.
function validateArtifacts(
  nodes: NodeDef[],
  flowYamlPath: string,
  engineMin = "",
): void {
  const artifactKindSet = new Set<string>(ARTIFACT_KINDS);

  // Build registry of all produced artifact ids (rule 1: no duplicates) and a
  // map of id → produced kind (rule 2b: requires kind-mismatch check).
  const registry = new Set<string>();
  const registryKind = new Map<string, string>();

  for (const n of nodes) {
    for (const p of n.output?.produces ?? []) {
      // Rule 1: duplicate produces id across nodes.
      if (registry.has(p.id)) {
        throw new MaisterError(
          "CONFIG",
          `duplicate produces id "${p.id}" in ${flowYamlPath}`,
        );
      }
      registry.add(p.id);
      registryKind.set(p.id, p.kind);

      // Rule 3: belt-and-suspenders kind check beyond schema.
      if (!artifactKindSet.has(p.kind)) {
        throw new MaisterError(
          "CONFIG",
          `produces "${p.id}" has unsupported kind "${p.kind}" in ${flowYamlPath}`,
        );
      }

      // Rule 4: path must be a non-empty relative FILE path — no '..' segment,
      // no trailing slash, not "" or ".". An empty or dot path joins to the run
      // directory itself, which access() accepts; the payload route then 500s
      // trying to read a directory as a file.
      if (p.path !== undefined) {
        const isAbsolute = p.path.startsWith("/");
        const hasDotDot = p.path.split(/[/\\]/).includes("..");
        const isDirLike = /[/\\]$/.test(p.path);
        const normalized = p.path.replace(/\\/g, "/").replace(/\/+$/, "");
        const isEmptyOrDot = normalized === "" || normalized === ".";

        if (isAbsolute || hasDotDot || isDirLike || isEmptyOrDot) {
          throw new MaisterError(
            "CONFIG",
            `produces "${p.id}" path "${p.path}" must be a non-empty relative file path (no '..', no trailing slash) in ${flowYamlPath}`,
          );
        }
        const isAiOutputNode =
          n.type === "ai_coding" ||
          n.type === "judge" ||
          n.type === "orchestrator";
        if (
          n.type !== "cli" &&
          n.type !== "check" &&
          !(isAiOutputNode && semverGte(engineMin, OUTPUT_REPAIR_ENGINE_MIN))
        ) {
          throw new MaisterError(
            "CONFIG",
            `produces "${p.id}" path is valid only for manager-executed cli/check nodes (or AI nodes at compat.engine_min >= ${OUTPUT_REPAIR_ENGINE_MIN}); ACP node "${n.id}" must use a typed execution-host output in ${flowYamlPath}`,
          );
        }
        if (
          semverGte(engineMin, OUTPUT_REPAIR_ENGINE_MIN) &&
          !p.visual_evidence &&
          !isPublicChangePath(p.path)
        ) {
          throw new MaisterError(
            "CONFIG",
            `produces "${p.id}" path "${p.path}" is not a public repository change path in ${flowYamlPath}`,
          );
        }
      }

      if (p.ref !== undefined && p.ref === "") {
        throw new MaisterError(
          "CONFIG",
          `produces "${p.id}" ref must not be empty in ${flowYamlPath}`,
        );
      }
    }
    if (
      semverGte(engineMin, OUTPUT_REPAIR_ENGINE_MIN) &&
      (n.type === "cli" || n.type === "check") &&
      n.output?.produces
    ) {
      declaredWorkloadArtifacts(n.output.produces);
    }
  }

  // Rule 2: input.requires artifact refs must be in the registry.
  for (const n of nodes) {
    for (const req of n.input?.requires ?? []) {
      if (typeof req === "string") {
        // steps.* refs are node-id refs handled elsewhere — skip here.
        if (/^steps\./.test(req)) continue;
        if (!registry.has(req)) {
          throw new MaisterError(
            "CONFIG",
            `node "${n.id}" input.requires references unknown artifact id "${req}" in ${flowYamlPath}`,
          );
        }
      } else {
        // Object form {artifact: id, kind: ...}
        if (!registry.has(req.artifact)) {
          throw new MaisterError(
            "CONFIG",
            `node "${n.id}" input.requires references unknown artifact id "${req.artifact}" in ${flowYamlPath}`,
          );
        }
        // Rule 2b: the declared kind MUST match the producing artifact's kind.
        const producedKind = registryKind.get(req.artifact);

        if (producedKind !== undefined && req.kind !== producedKind) {
          throw new MaisterError(
            "CONFIG",
            `node "${n.id}" input.requires "${req.artifact}" declares kind "${req.kind}" but it is produced as "${producedKind}" in ${flowYamlPath}`,
          );
        }
      }
    }
  }

  // Rule 5: artifact_required gates must reference artifacts in the registry.
  for (const n of nodes) {
    for (const g of n.pre_finish?.gates ?? []) {
      if (g.kind !== "artifact_required") continue;

      for (const artId of g.inputArtifacts ?? []) {
        if (!registry.has(artId)) {
          throw new MaisterError(
            "CONFIG",
            `artifact_required gate "${g.id}" inputArtifacts references unknown artifact id "${artId}" in ${flowYamlPath}`,
          );
        }
      }
    }
  }
}

type ConsensusNodeDef = Extract<NodeDef, { type: "consensus" }>;

export const CONSENSUS_REQUIRED_OUTPUTS: ReadonlyMap<
  string,
  "plan" | "human_note"
> = new Map([
  ["consensus_plan", "plan"],
  ["debate_log", "human_note"],
]);

function validateConsensusNodes(nodes: NodeDef[], flowYamlPath: string): void {
  for (const node of nodes) {
    if (node.type !== "consensus") continue;

    validateConsensusParticipants(node, flowYamlPath);
    validateConsensusAxes(node, flowYamlPath);
    validateConsensusOutputs(node, flowYamlPath);
  }
}

function validateConsensusParticipants(
  node: ConsensusNodeDef,
  flowYamlPath: string,
): void {
  const fanoutCap = orchestratorMaxFanout();

  if (node.participants.length > fanoutCap) {
    throw new MaisterError(
      "CONFIG",
      `node "${node.id}" consensus participants count ${node.participants.length} exceeds MAISTER_MAX_ORCHESTRATOR_FANOUT ${fanoutCap} in ${flowYamlPath}`,
    );
  }

  const seen = new Set<string>();

  for (const participant of node.participants) {
    if (seen.has(participant.id)) {
      throw new MaisterError(
        "CONFIG",
        `node "${node.id}" consensus participants duplicate id "${participant.id}" in ${flowYamlPath}`,
      );
    }
    seen.add(participant.id);
  }
}

function validateConsensusAxes(
  node: ConsensusNodeDef,
  flowYamlPath: string,
): void {
  const seen = new Set<string>();

  for (const axis of node.material_axes) {
    if (seen.has(axis)) {
      throw new MaisterError(
        "CONFIG",
        `node "${node.id}" consensus material_axes duplicate axis "${axis}" in ${flowYamlPath}`,
      );
    }
    seen.add(axis);
  }
}

function validateConsensusOutputs(
  node: ConsensusNodeDef,
  flowYamlPath: string,
): void {
  const produces = node.output?.produces ?? [];
  const requiredIds = [...CONSENSUS_REQUIRED_OUTPUTS.keys()];

  if (produces.length !== CONSENSUS_REQUIRED_OUTPUTS.size) {
    throw new MaisterError(
      "CONFIG",
      `node "${node.id}" consensus output.produces must declare exactly ${requiredIds.join(" and ")} in ${flowYamlPath}`,
    );
  }

  for (const [id, kind] of CONSENSUS_REQUIRED_OUTPUTS) {
    const artifact = produces.find((entry) => entry.id === id);

    if (artifact === undefined) {
      throw new MaisterError(
        "CONFIG",
        `node "${node.id}" consensus output.produces must include ${requiredIds.join(" and ")} in ${flowYamlPath}`,
      );
    }

    if (artifact.kind !== kind) {
      throw new MaisterError(
        "CONFIG",
        `node "${node.id}" consensus output "${id}" must be kind "${kind}" in ${flowYamlPath}`,
      );
    }

    if (artifact.current !== true) {
      throw new MaisterError(
        "CONFIG",
        `node "${node.id}" consensus output "${id}" must declare current: true in ${flowYamlPath}`,
      );
    }
  }
}

// Rule 6: blocking human_review gates are rejected at manifest validation.
// A human_review gate always records as "skipped" by the executor, so a
// blocking human_review would permanently prevent promotion (deadlock).
// Advisory human_review is permitted.
function validateNoBlockingHumanReview(
  nodes: NodeDef[],
  flowYamlPath: string,
): void {
  for (const n of nodes) {
    for (const g of n.pre_finish?.gates ?? []) {
      if (g.kind === "human_review" && g.mode === "blocking") {
        throw new MaisterError(
          "CONFIG",
          `human_review gate "${g.id}" in node "${n.id}" must not be blocking — it would deadlock promotion; use mode: "advisory" in ${flowYamlPath}`,
        );
      }
    }
  }
}

// M11c node-level settings validation (ADR-031/032). zod has already validated
// the typed settings shape per node type; this enforces the intra-manifest /
// server-state cross-references zod cannot express: human decisions (against the
// node's declared transitions) and capability-registry refs (M14 carve b:
// settings.mcps/skills/restrictions/settingsProfile against the project
// registry when capabilityRefIds is supplied; wired into the real load path
// in M14 T2.4 once resolved capability_imports complete the registry).

function validateNodeSettings(
  n: NodeDef,
  flowYamlPath: string,
  roleRefs: ReadonlySet<string> | undefined,
  enforcementTally: Record<string, number>,
  capabilityRefIds?: CapabilityRefIdSets,
): void {
  if (n.type === "human") {
    for (const decision of n.settings?.decisions ?? []) {
      if (!Object.hasOwn(n.transitions ?? {}, decision)) {
        throw new MaisterError(
          "CONFIG",
          `node "${n.id}" settings.decisions entry "${decision}" has no matching transition in ${flowYamlPath}`,
        );
      }
    }

    validateSettingsRoleRefs(n, flowYamlPath, roleRefs);
  }

  if (
    (n.type === "ai_coding" ||
      n.type === "judge" ||
      n.type === "orchestrator") &&
    n.settings?.enforcement
  ) {
    enforcementTally[n.id] = Object.keys(n.settings.enforcement).length;
  }

  // M14 carve-b: validate capability ref ids when the registry is provided.
  // When capabilityRefIds is undefined (back-compat callers with no project
  // context), skip the check entirely.
  if (capabilityRefIds === undefined) return;

  if (
    n.type === "ai_coding" ||
    n.type === "judge" ||
    n.type === "orchestrator"
  ) {
    const unknown = firstUnknownCapabilityRef(
      n.type,
      n.settings,
      capabilityRefIds,
    );

    if (unknown !== null) {
      throw new MaisterError(
        "CONFIG",
        `node "${n.id}" unknown ${unknown.kind} capability ref "${unknown.ref}" in ${flowYamlPath}`,
      );
    }
  }
}

function validateNodeRoleRefs(
  n: NodeDef,
  flowYamlPath: string,
  roleRefs: ReadonlySet<string> | undefined,
): void {
  const role = n.finish?.human?.role;

  if (roleRefs === undefined || role === undefined || roleRefs.has(role)) {
    return;
  }

  throw new MaisterError(
    "CONFIG",
    `node "${n.id}" finish.human.role references unknown Flow role "${role}" in ${flowYamlPath}`,
  );
}

function validateSettingsRoleRefs(
  n: NodeDef,
  flowYamlPath: string,
  roleRefs: ReadonlySet<string> | undefined,
): void {
  if (n.type !== "human") return;
  if (roleRefs === undefined) return;

  for (const role of n.settings?.roles ?? []) {
    if (roleRefs.has(role)) continue;

    throw new MaisterError(
      "CONFIG",
      `node "${n.id}" settings.roles references unknown Flow role "${role}" in ${flowYamlPath}`,
    );
  }
}

function parseFormSchemaDoc(data: unknown, contextLabel: string): FormSchema {
  const parsed = formSchemaSchema.safeParse(data);

  if (!parsed.success) {
    throw new MaisterError(
      "CONFIG",
      `${contextLabel}: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    );
  }

  return parsed.data;
}

export function validateFormSchemaVersion(
  formSchema: unknown,
  expectedVersion: number,
): void {
  const parsed = parseFormSchemaDoc(formSchema, "Invalid form_schema");

  if (parsed.schemaVersion !== expectedVersion) {
    throw new MaisterError(
      "CONFIG",
      `form_schema version mismatch: expected ${expectedVersion}, got ${parsed.schemaVersion}`,
    );
  }
}

// M26 (ADR-063): the single form_schema document loader. Resolves a relative
// `./path` against the flow install dir, escape-guards, follows the symlink to
// its real path (Flow bundles are symlinked into the project, so the real path
// must be inside the install dir too), reads, JSON-parses, and validates the
// formSchemaSchema grammar. Both the HITL `form_schema` loader
// and the node `output.result.schema` resolver call this — one read+parse+
// validate procedure, four `CONFIG` failure modes (escape, ENOENT, bad JSON,
// bad shape).
export async function readAndValidateFormSchemaDoc(
  flowInstallPath: string,
  relPath: string,
): Promise<FormSchema> {
  return (await readFormSchemaDocWithBytes(flowInstallPath, relPath)).schema;
}

// ADR-162: the same read + escape-guard + parse + validate procedure, also
// returning the file's raw bytes so a caller can hash the exact document. Split
// out rather than changing `readAndValidateFormSchemaDoc`'s signature — its
// three callers keep behaving identically.
export async function readFormSchemaDocWithBytes(
  flowInstallPath: string,
  relPath: string,
): Promise<{ schema: FormSchema; bytes: Buffer }> {
  const { data, bytes, resolvedPath } = await readFlowSchemaDocument(
    flowInstallPath,
    relPath,
  );

  return {
    schema: parseFormSchemaDoc(data, `invalid form_schema (${resolvedPath})`),
    bytes,
  };
}

export async function readHitlFormSchemaDoc(
  flowInstallPath: string,
  relPath: string,
  engineMin: string | undefined,
): Promise<FormSchema | StructuredAsk | MediaStructuredAsk> {
  const { data, resolvedPath } = await readFlowSchemaDocument(
    flowInstallPath,
    relPath,
  );

  if (structuredAskDeclaration(data) === undefined) {
    return parseFormSchemaDoc(data, `invalid form_schema (${resolvedPath})`);
  }
  const parsed = versionedStructuredAskPublicationSchema.safeParse(data);

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid Structured Ask form document");
  const requiredEngine = parsed.data.version === 2
    ? MEDIA_STRUCTURED_ASK_ENGINE_MIN
    : STRUCTURED_ASK_ENGINE_MIN;
  if (!semverGte(engineMin ?? "", requiredEngine))
    throw new MaisterError(
      "CONFIG",
      `Structured Ask requires compat.engine_min >= ${requiredEngine}`,
    );

  return parsed.data;
}

async function readFlowSchemaDocument(
  flowInstallPath: string,
  relPath: string,
): Promise<{ data: unknown; bytes: Buffer; resolvedPath: string }> {
  const base = path.resolve(flowInstallPath);
  const joined = path.resolve(base, relPath);

  if (!joined.startsWith(base + path.sep)) {
    throw new MaisterError(
      "CONFIG",
      `form_schema path escapes flow install dir: ${relPath}`,
    );
  }

  let resolvedPath: string;

  try {
    resolvedPath = await realpath(joined);
  } catch (err) {
    throw new MaisterError(
      "CONFIG",
      `form_schema file not found: ${joined} (${asError(err).message})`,
      { cause: asError(err) },
    );
  }

  // Canonicalize the base too: on macOS the temp/install root may itself sit
  // behind a symlink (/var -> /private/var), so the post-symlink prefix check
  // must compare real paths on both sides or it would reject legitimate files.
  const canonicalBase = await realpath(base);

  if (
    resolvedPath !== canonicalBase &&
    !resolvedPath.startsWith(canonicalBase + path.sep)
  ) {
    throw new MaisterError(
      "CONFIG",
      `form_schema path escapes flow install dir: ${relPath}`,
    );
  }

  let bytes: Buffer;

  try {
    bytes = await readFile(resolvedPath);
  } catch (err) {
    throw new MaisterError(
      "CONFIG",
      `cannot read form_schema ${resolvedPath}: ${asError(err).message}`,
      { cause: asError(err) },
    );
  }

  let data: unknown;

  try {
    data = JSON.parse(bytes.toString("utf8"));
  } catch (err) {
    throw new MaisterError(
      "CONFIG",
      `form_schema is not valid JSON (${resolvedPath}): ${asError(err).message}`,
      { cause: asError(err) },
    );
  }

  return { data, bytes, resolvedPath };
}

export async function resolveOutputResultSchema(
  flowInstallPath: string,
  relPath: string,
): Promise<FormSchema> {
  return readAndValidateFormSchemaDoc(flowInstallPath, relPath);
}

// ADR-162 (C-9): the schema plus its content identity. `sha256` hashes the
// document's exact bytes, so an upgrade that edits a schema file under a stable
// package ref is detectable from the attempt row after the fact.
export async function resolveOutputResultSchemaWithIdentity(
  flowInstallPath: string,
  relPath: string,
): Promise<{ schema: FormSchema; sha256: string }> {
  const { schema, bytes } = await readFormSchemaDocWithBytes(
    flowInstallPath,
    relPath,
  );

  return {
    schema,
    sha256: createHash("sha256").update(new Uint8Array(bytes)).digest("hex"),
  };
}
