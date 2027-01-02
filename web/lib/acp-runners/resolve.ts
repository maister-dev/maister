import type { FlowRunnerConfig, RunnerSlot } from "@/lib/config.schema";
import type { StoredIsolationDecision } from "@/lib/db/isolation-storage-types";
import type { RunnerIsolationContext } from "./isolation-policy";

import {
  projectRunnerIsolation,
  requireIsolationAuthority,
} from "./isolation-policy";

import { runnerSlotProfileRef } from "@/lib/config.schema";
import { MaisterError } from "@/lib/errors";

export type RunnerResolutionTier =
  | "launchOverride"
  // A consensus role inherits the parent run's resolved primary runner.
  | "runDefault"
  | "stepTarget"
  // M42 (ADR-114): per-slot binding + unique host auto-match tiers.
  | "binding"
  | "autoMatch"
  | "projectFlowDefault"
  | "platformFlowDefault"
  | "projectDefault"
  | "platformDefault"
  // M34 (ADR-089): standalone agent chain tiers.
  | "agentLinkOverride"
  | "agentDefault"
  // ADR-141: the branch-sync AI-resolver's dedicated project default
  // (projects.sync_runner_id).
  | "syncDefault";

export type RunnerCatalogEntry = {
  readonly id: string;
  readonly adapter: string;
  readonly capabilityAgent: string;
  readonly model: string;
  readonly env?: Record<string, string>;
  readonly provider?: PlatformRunnerProvider;
  readonly providerKind: string;
  readonly permissionPolicy: string;
  readonly readOnlyCapable?: boolean;
  readonly enabled: boolean;
  readonly ready: boolean;
};

export type PlatformRunnerProvider =
  | { kind: "anthropic" }
  | { kind: "anthropic_compatible"; baseUrl?: string; authToken?: string }
  | { kind: "openai" }
  | {
      kind: "openai_compatible";
      baseUrl?: string;
      apiKey?: string;
      wireApi?: "responses";
    }
  | { kind: "google_gemini"; apiKey?: string }
  | {
      kind: "google_vertex";
      projectId?: string;
      location?: string;
      apiKey?: string;
    }
  | { kind: "google_gateway"; baseUrl?: string; apiKey?: string }
  | { kind: "agent_native" };

export type RunnerResolutionInput = {
  readonly isolation?: RunnerIsolationContext;
  readonly launchOverrideRunnerId?: string | null;
  readonly step: { readonly runnerId?: string | null };
  readonly projectFlow: { readonly defaultRunnerId?: string | null };
  readonly platformFlow: { readonly defaultRunnerId?: string | null };
  readonly project: { readonly defaultRunnerId?: string | null };
  readonly platform: { readonly defaultRunnerId: string | null };
  readonly runners: readonly RunnerCatalogEntry[];
};

export type RunnerSnapshot = {
  readonly id: string;
  readonly adapter: string;
  readonly capabilityAgent: string;
  readonly model: string;
  readonly env?: Record<string, string>;
  readonly provider?: PlatformRunnerProvider;
  readonly providerKind: string;
  readonly permissionPolicy: string;
  readonly readOnlyCapable?: boolean;
};

export type RunnerResolution = {
  readonly runnerId: string;
  readonly runnerResolutionTier: RunnerResolutionTier;
  readonly capabilityAgent: string;
  readonly runnerSnapshot: RunnerSnapshot;
  readonly isolationDecision?: StoredIsolationDecision;
  readonly resolutionWarning?: RunnerResolutionWarning;
};

export type RunnerResolutionWarning = {
  readonly code: "runner_intent_soft_mismatch";
  readonly slotKey: string;
  readonly sessionName?: string;
  readonly requested: {
    readonly capabilityAgent: string;
    readonly model?: string;
    readonly providerKind?: string;
  };
  readonly launched: {
    readonly runnerId: string;
    readonly capabilityAgent: string;
    readonly model: string;
    readonly providerKind: string;
  };
  readonly message: string;
};

export type RunnerIntentCandidates = {
  readonly exact: readonly RunnerCatalogEntry[];
  readonly sameCapability: readonly RunnerCatalogEntry[];
};

type Candidate = {
  readonly tier: RunnerResolutionTier;
  readonly runnerId?: string | null;
};

function formatCandidate(candidate: Candidate): string {
  return `${candidate.tier}:${candidate.runnerId ?? "<unset>"}`;
}

export function snapshotRunner(runner: RunnerCatalogEntry): RunnerSnapshot {
  return {
    id: runner.id,
    adapter: runner.adapter,
    capabilityAgent: runner.capabilityAgent,
    model: runner.model,
    env: runner.env,
    provider: runner.provider,
    providerKind: runner.providerKind,
    permissionPolicy: runner.permissionPolicy,
    readOnlyCapable: runner.readOnlyCapable,
  };
}

export function baseModelName(model: string): string {
  return model.replace(/\[[^\[\]]+\]$/, "");
}

function assertLaunchableRunner(
  candidate: Candidate,
  runner: RunnerCatalogEntry | undefined,
): RunnerCatalogEntry {
  if (!runner) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `ACP runner ${candidate.runnerId} referenced by ${candidate.tier} is missing; refusing fallback`,
    );
  }

  if (!runner.enabled) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `ACP runner ${runner.id} referenced by ${candidate.tier} is disabled; refusing fallback`,
    );
  }

  if (!runner.ready) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `ACP runner ${runner.id} referenced by ${candidate.tier} is not ready; refusing fallback`,
    );
  }

  return runner;
}

export type AgentRunnerResolutionInput = {
  readonly isolation?: RunnerIsolationContext;
  readonly launchOverrideRunnerId?: string | null;
  readonly link: { readonly runnerOverrideId?: string | null };
  readonly agent: {
    readonly runnerId?: string | null;
    readonly mode: "session" | "subagent";
    readonly workspace: "none" | "repo_read" | "worktree";
  };
  readonly project: { readonly defaultRunnerId?: string | null };
  readonly platform: { readonly defaultRunnerId: string };
  readonly runners: readonly RunnerCatalogEntry[];
};

// M34 (ADR-089): the standalone agent chain — flow tiers do not participate.
// Two compatibility refusals fire BEFORE spawn: subagent definitions are
// Claude-SDK artifacts, and dangerously_skip_permissions suppresses the very
// permission requests the ADR-090 L1 read-only layer arbitrates.
export function resolveAgentRunner(
  input: AgentRunnerResolutionInput,
): RunnerResolution {
  requireIsolationAuthority("project", input.isolation);
  const candidates: readonly Candidate[] = [
    { tier: "launchOverride", runnerId: input.launchOverrideRunnerId },
    { tier: "agentLinkOverride", runnerId: input.link.runnerOverrideId },
    { tier: "agentDefault", runnerId: input.agent.runnerId },
    { tier: "projectDefault", runnerId: input.project.defaultRunnerId },
    { tier: "platformDefault", runnerId: input.platform.defaultRunnerId },
  ];

  return resolveStandaloneRunner(
    input.agent,
    input.runners,
    candidates,
    input.isolation,
  );
}

/** Company bindings participate in the shared resolver without a project tier. */
export function resolveCompanyAgentRunner(input: {
  readonly isolation?: RunnerIsolationContext;
  readonly bindingRunnerId: string | null;
  readonly agent: AgentRunnerResolutionInput["agent"];
  readonly platform: { readonly defaultRunnerId: string | null };
  readonly runners: readonly RunnerCatalogEntry[];
}): RunnerResolution {
  requireIsolationAuthority("company", input.isolation);

  return resolveStandaloneRunner(
    input.agent,
    input.runners,
    [
      { tier: "binding", runnerId: input.bindingRunnerId },
      { tier: "agentDefault", runnerId: input.agent.runnerId },
      { tier: "platformDefault", runnerId: input.platform.defaultRunnerId },
    ],
    input.isolation,
  );
}

function resolveStandaloneRunner(
  agent: AgentRunnerResolutionInput["agent"],
  runners: readonly RunnerCatalogEntry[],
  candidates: readonly Candidate[],
  isolation: RunnerIsolationContext | undefined,
): RunnerResolution {
  const runnerById = new Map(runners.map((runner) => [runner.id, runner]));

  for (const candidate of candidates) {
    if (!candidate.runnerId) continue;
    const runner = assertLaunchableRunner(
      candidate,
      runnerById.get(candidate.runnerId),
    );

    if (agent.mode === "subagent" && runner.capabilityAgent !== "claude") {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        `agent runner ${runner.id} (capability ${runner.capabilityAgent}) cannot host a subagent-mode definition — .claude/agents materialization requires a claude-capability runner`,
      );
    }

    if (
      agent.workspace !== "worktree" &&
      runner.permissionPolicy === "dangerously_skip_permissions"
    ) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        `agent runner ${runner.id} uses dangerously_skip_permissions — incompatible with the ${agent.workspace} workspace read-only enforcement (ADR-090 L1)`,
      );
    }

    if (agent.workspace !== "worktree" && runner.readOnlyCapable !== true) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        `agent runner ${runner.id} (capability ${runner.capabilityAgent}) cannot host a ${agent.workspace} agent — adapter is not readOnlyCapable`,
      );
    }

    return {
      runnerId: runner.id,
      runnerResolutionTier: candidate.tier,
      capabilityAgent: runner.capabilityAgent,
      runnerSnapshot: snapshotRunner(runner),
      ...projectRunnerIsolation(runner, "default", isolation, agent.workspace),
    };
  }

  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    `no ACP runner resolved for agent (${candidates.map(formatCandidate).join(", ")})`,
  );
}

export type SyncRunnerResolutionInput = {
  readonly isolation?: RunnerIsolationContext;
  readonly launchOverrideRunnerId?: string | null;
  readonly project: {
    readonly syncRunnerId?: string | null;
    readonly defaultRunnerId?: string | null;
  };
  readonly platform: { readonly defaultRunnerId?: string | null };
  readonly runners: readonly RunnerCatalogEntry[];
};

// ADR-141: the branch-sync AI-resolver runner chain. Flow tiers do NOT
// participate — the resolver session is a sync-lifecycle artifact, not a flow
// node. `sync_runner_id` is the project's dedicated resolver default (tier
// `syncDefault`), distinct from the general `projects.default_runner_id`.
export function resolveSyncRunner(
  input: SyncRunnerResolutionInput,
): RunnerResolution {
  const candidates: readonly Candidate[] = [
    { tier: "launchOverride", runnerId: input.launchOverrideRunnerId },
    { tier: "syncDefault", runnerId: input.project.syncRunnerId },
    { tier: "projectDefault", runnerId: input.project.defaultRunnerId },
    { tier: "platformDefault", runnerId: input.platform.defaultRunnerId },
  ];
  const runnerById = new Map(
    input.runners.map((runner) => [runner.id, runner]),
  );

  for (const candidate of candidates) {
    if (!candidate.runnerId) continue;
    const runner = assertLaunchableRunner(
      candidate,
      runnerById.get(candidate.runnerId),
    );

    return {
      runnerId: runner.id,
      runnerResolutionTier: candidate.tier,
      capabilityAgent: runner.capabilityAgent,
      runnerSnapshot: snapshotRunner(runner),
      ...projectRunnerIsolation(runner, "default", input.isolation),
    };
  }

  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    `no ACP runner resolved for sync (${candidates.map(formatCandidate).join(", ")})`,
  );
}

export function resolveRunner(input: RunnerResolutionInput): RunnerResolution {
  const candidates: readonly Candidate[] = [
    { tier: "launchOverride", runnerId: input.launchOverrideRunnerId },
    { tier: "stepTarget", runnerId: input.step.runnerId },
    {
      tier: "projectFlowDefault",
      runnerId: input.projectFlow.defaultRunnerId,
    },
    {
      tier: "platformFlowDefault",
      runnerId: input.platformFlow.defaultRunnerId,
    },
    { tier: "projectDefault", runnerId: input.project.defaultRunnerId },
    { tier: "platformDefault", runnerId: input.platform.defaultRunnerId },
  ];
  const runnerById = new Map(
    input.runners.map((runner) => [runner.id, runner]),
  );

  for (const candidate of candidates) {
    if (!candidate.runnerId) continue;
    const runner = assertLaunchableRunner(
      candidate,
      runnerById.get(candidate.runnerId),
    );

    return {
      runnerId: runner.id,
      runnerResolutionTier: candidate.tier,
      capabilityAgent: runner.capabilityAgent,
      runnerSnapshot: snapshotRunner(runner),
      ...projectRunnerIsolation(runner, "default", input.isolation),
    };
  }

  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    `no ACP runner resolved (${candidates.map(formatCandidate).join(", ")})`,
  );
}

// M42 (ADR-114): the `run_sessions` field map for the single `default` session
// of a non-flow run (scratch / agent / consensus-child). The caller adds the
// `id` (and runs it inside the run-insert transaction). `acp_session_id` is null
// until the supervisor session spawns.
export function defaultRunSessionValues(
  runId: string,
  resolution: RunnerResolution,
): {
  runId: string;
  sessionName: "default";
  runnerId: string;
  runnerResolutionTier: RunnerResolutionTier;
  capabilityAgent: string;
  runnerSnapshot: RunnerSnapshot;
  acpSessionId: null;
  resolutionSource: string;
  resolutionWarning?: RunnerResolutionWarning;
} {
  return {
    runId,
    sessionName: "default",
    runnerId: resolution.runnerId,
    runnerResolutionTier: resolution.runnerResolutionTier,
    capabilityAgent: resolution.capabilityAgent,
    runnerSnapshot: resolution.runnerSnapshot,
    acpSessionId: null,
    resolutionSource: resolution.runnerResolutionTier,
    resolutionWarning: resolution.resolutionWarning,
  };
}

// M42 (ADR-114): per-session / per-consensus-slot runner resolution.
//
// A flow run no longer resolves ONE runner — it resolves one runner per logical
// session (and each consensus participant/synthesizer is a separate slot). Every
// bindable slot has a stable `slotKey` (see `runner-slots.ts`). The unified
// resolver below replaces the legacy `resolveCompiledStepTargetRunnerId` +
// single `resolveRunner` path for runner-bearing flow nodes.

// A per-slot binding row (`flow_runner_remaps`) — the connect-time / first-launch
// mapping of a portable slot to a concrete host runner.
export type RunnerSlotBinding = {
  readonly slotKey: string;
  readonly mappedRunnerId: string | null;
  readonly status: "Pending" | "Mapped";
};

// A logical session (or any bindable slot) and its declared runner config. The
// implicit `default` session carries `runner: undefined` and resolves via the
// project/platform default chain; every other slot declares a runner config.
export type RunSessionSlot = {
  readonly name: string;
  readonly runner?: RunnerSlot;
};

export type ResolvedRunnerSlot = RunnerResolution & {
  // The concrete source that resolved this slot — the `slotKey` for a
  // binding/auto-match/host-ref, a chain-tier name for the default chain, or
  // "launch-dialog" for an ephemeral per-run override. Persisted to
  // `run_sessions.resolution_source` for audit.
  readonly resolutionSource: string;
};

export type RunSessionResolution = ResolvedRunnerSlot & {
  readonly sessionName: string;
};

// Deref a runner slot to its concrete unified config: a bare string resolves
// through the manifest `runner_profiles`; an inline object IS the config.
export function resolveSlotConfig(
  slot: RunnerSlot,
  runnerProfiles: Record<string, FlowRunnerConfig> | undefined,
): FlowRunnerConfig {
  if (typeof slot !== "string") return slot;

  const profile = runnerProfiles?.[slot];

  if (!profile) {
    throw new MaisterError(
      "CONFIG",
      `runner slot references unknown runner profile "${slot}"`,
    );
  }

  return profile;
}

// Grade host runners for a declared intent. Exact keeps the hard happy path
// strict; sameCapability is the only candidate set eligible for soft fallback.
export function runnerIntentCandidates(
  config: FlowRunnerConfig,
  runners: readonly RunnerCatalogEntry[],
): RunnerIntentCandidates {
  const sameCapability = sameCapabilityRunners(config, runners);
  const exact = sameCapability.filter((runner) => {
    if (!runner.enabled || !runner.ready) return false;
    if (config.model !== undefined && runner.model !== config.model) {
      return false;
    }
    if (
      config.provider?.kind !== undefined &&
      runner.providerKind !== config.provider.kind
    ) {
      return false;
    }

    return true;
  });

  return { exact, sameCapability };
}

function sameCapabilityRunners(
  config: FlowRunnerConfig,
  runners: readonly RunnerCatalogEntry[],
): RunnerCatalogEntry[] {
  return runners.filter(
    (runner) =>
      runner.enabled &&
      runner.ready &&
      runner.capabilityAgent === config.capability_agent,
  );
}

function defaultFallbackCandidate(
  runnerId: string | null | undefined,
  tier: RunnerResolutionTier,
  runnerById: ReadonlyMap<string, RunnerCatalogEntry>,
  config: FlowRunnerConfig,
): {
  readonly tier: RunnerResolutionTier;
  readonly runner: RunnerCatalogEntry;
} | null {
  if (!runnerId) return null;

  const runner = runnerById.get(runnerId);

  if (
    !runner ||
    !runner.enabled ||
    !runner.ready ||
    runner.capabilityAgent !== config.capability_agent
  ) {
    return null;
  }

  return { tier, runner };
}

function softFallbackCandidate(input: {
  readonly config: FlowRunnerConfig;
  readonly sameCapabilityCandidates: readonly RunnerCatalogEntry[];
  readonly runnerById: ReadonlyMap<string, RunnerCatalogEntry>;
  readonly project?: { readonly defaultRunnerId?: string | null };
  readonly platform?: { readonly defaultRunnerId?: string | null };
}): {
  readonly tier: RunnerResolutionTier;
  readonly runner: RunnerCatalogEntry;
} | null {
  const sameBase =
    input.config.model === undefined
      ? null
      : (input.sameCapabilityCandidates.find(
          (runner) =>
            baseModelName(runner.model) === baseModelName(input.config.model!),
        ) ?? null);

  if (sameBase) return { tier: "autoMatch", runner: sameBase };

  return (
    defaultFallbackCandidate(
      input.project?.defaultRunnerId,
      "projectDefault",
      input.runnerById,
      input.config,
    ) ??
    defaultFallbackCandidate(
      input.platform?.defaultRunnerId,
      "platformDefault",
      input.runnerById,
      input.config,
    )
  );
}

function runnerResolutionWarning(input: {
  readonly slotKey: string;
  readonly config: FlowRunnerConfig;
  readonly runner: RunnerCatalogEntry;
}): RunnerResolutionWarning {
  const requested = {
    capabilityAgent: input.config.capability_agent,
    ...(input.config.model ? { model: input.config.model } : {}),
    ...(input.config.provider?.kind
      ? { providerKind: input.config.provider.kind }
      : {}),
  };
  const launched = {
    runnerId: input.runner.id,
    capabilityAgent: input.runner.capabilityAgent,
    model: input.runner.model,
    providerKind: input.runner.providerKind,
  };
  const requestedModel = requested.model ?? "<unspecified>";
  const requestedProvider = requested.providerKind ?? "<unspecified>";

  return {
    code: "runner_intent_soft_mismatch",
    slotKey: input.slotKey,
    requested,
    launched,
    message: `flow requested model=${requestedModel}/provider=${requestedProvider}, launched on runner ${input.runner.id} (model=${input.runner.model}/provider=${input.runner.providerKind})`,
  };
}

function intentLabel(config: FlowRunnerConfig): string {
  return [
    `capability=${config.capability_agent}`,
    config.model ? `model=${config.model}` : null,
    config.provider?.kind ? `provider=${config.provider.kind}` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

export type RunnerSlotResolutionInput = {
  readonly isolation?: RunnerIsolationContext;
  readonly slotKey: string;
  readonly slot: RunnerSlot | undefined;
  // Ephemeral per-run override (Launch dialog) — wins over everything.
  readonly overrideRunnerId?: string | null;
  readonly binding?: RunnerSlotBinding;
  // Session-wide choices are preferences within the declared capability;
  // explicit slot overrides and bindings remain authoritative.
  readonly preferredRunners?: readonly Candidate[];
  readonly runnerProfiles: Record<string, FlowRunnerConfig> | undefined;
  readonly project?: { readonly defaultRunnerId?: string | null };
  readonly platform?: { readonly defaultRunnerId?: string | null };
  readonly runners: readonly RunnerCatalogEntry[];
};

// Resolve ONE bindable slot through the config-driven tiers:
//   override → Mapped binding → host-id profile-ref → compatible configured
//   preference → unique intent auto-match.
// Returns `null` ONLY when the slot has no declared runner AND no override/
// binding (the implicit `default` session — the caller applies the default
// chain). Throws CONFIG (ambiguous / unbound) or EXECUTOR_UNAVAILABLE (no host).
export function resolveRunnerSlot(
  input: RunnerSlotResolutionInput,
): ResolvedRunnerSlot | null {
  const runnerById = new Map(
    input.runners.map((runner) => [runner.id, runner]),
  );
  const isolationSlot = input.slotKey.startsWith("session:")
    ? input.slotKey.slice("session:".length)
    : input.slotKey;

  const resolved = (
    tier: RunnerResolutionTier,
    runner: RunnerCatalogEntry,
    resolutionSource: string,
    resolutionWarning?: RunnerResolutionWarning,
  ): ResolvedRunnerSlot => ({
    runnerId: runner.id,
    runnerResolutionTier: tier,
    capabilityAgent: runner.capabilityAgent,
    runnerSnapshot: snapshotRunner(runner),
    ...projectRunnerIsolation(runner, isolationSlot, input.isolation),
    resolutionSource,
    ...(resolutionWarning ? { resolutionWarning } : {}),
  });

  // 1. Ephemeral per-run override.
  if (input.overrideRunnerId) {
    const runner = assertLaunchableRunner(
      { tier: "launchOverride", runnerId: input.overrideRunnerId },
      runnerById.get(input.overrideRunnerId),
    );

    return resolved("launchOverride", runner, "launch-dialog");
  }

  // 2. Mapped per-slot binding (connect-time / first-launch).
  if (input.binding?.status === "Mapped" && input.binding.mappedRunnerId) {
    const runner = assertLaunchableRunner(
      { tier: "binding", runnerId: input.binding.mappedRunnerId },
      runnerById.get(input.binding.mappedRunnerId),
    );

    return resolved("binding", runner, input.slotKey);
  }

  // No declared runner → the default chain handles it (caller).
  if (input.slot === undefined) return null;

  // 3. A bare profile-ref that IS a concrete host runner id.
  const ref = runnerSlotProfileRef(input.slot);

  if (ref !== undefined && runnerById.has(ref)) {
    const runner = assertLaunchableRunner(
      { tier: "stepTarget", runnerId: ref },
      runnerById.get(ref),
    );

    return resolved("stepTarget", runner, input.slotKey);
  }

  // 4. Honor a compatible configured preference, then auto-match by intent.
  const config = resolveSlotConfig(input.slot, input.runnerProfiles);
  const candidates = runnerIntentCandidates(config, input.runners);
  const matches = candidates.exact;

  for (const candidate of input.preferredRunners ?? []) {
    const runner = candidates.sameCapability.find(
      (entry) => entry.id === candidate.runnerId,
    );

    if (!runner) continue;

    return resolved(
      candidate.tier,
      runner,
      candidate.tier,
      matches.some((entry) => entry.id === runner.id)
        ? undefined
        : runnerResolutionWarning({ slotKey: input.slotKey, config, runner }),
    );
  }

  if (matches.length === 1) {
    return resolved("autoMatch", matches[0], input.slotKey);
  }

  if (matches.length > 1) {
    throw new MaisterError(
      "CONFIG",
      `runner slot "${input.slotKey}" matches ${matches.length} host runners by intent (${intentLabel(config)}); requires a per-project binding`,
    );
  }

  const sameCapabilityCandidates = candidates.sameCapability;

  if (sameCapabilityCandidates.length === 0) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `runner slot "${input.slotKey}" has no enabled+ready host runner with capability ${config.capability_agent}`,
    );
  }

  const fallback = softFallbackCandidate({
    config,
    sameCapabilityCandidates,
    runnerById,
    project: input.project,
    platform: input.platform,
  });

  if (!fallback) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `runner slot "${input.slotKey}" has no enabled+ready same-capability fallback after intent mismatch (${intentLabel(config)})`,
    );
  }

  return resolved(
    fallback.tier,
    fallback.runner,
    input.slotKey,
    runnerResolutionWarning({
      slotKey: input.slotKey,
      config,
      runner: fallback.runner,
    }),
  );
}

export type ConsensusRunnerResolutionInput = Omit<
  RunnerSlotResolutionInput,
  "slot" | "preferredRunners"
> & {
  readonly slot: RunnerSlot;
  readonly runDefaultRunnerId: string | null;
};

// Preview, launch admission, and each consensus phase share the same runner
// selection. A run default is a preference within the role's capability;
// explicit slot bindings and concrete runner references remain authoritative.
export function resolveConsensusRunner(
  input: ConsensusRunnerResolutionInput,
): ResolvedRunnerSlot {
  const resolved = resolveRunnerSlot({
    ...input,
    preferredRunners: [
      { tier: "runDefault", runnerId: input.runDefaultRunnerId },
      { tier: "projectDefault", runnerId: input.project?.defaultRunnerId },
      { tier: "platformDefault", runnerId: input.platform?.defaultRunnerId },
    ],
  });

  if (!resolved) {
    throw new MaisterError(
      "CONFIG",
      `consensus runner slot "${input.slotKey}" must declare a runner`,
    );
  }

  return resolved;
}

export type RunSessionResolutionInput = {
  readonly isolationBySession?: ReadonlyMap<string, RunnerIsolationContext>;
  readonly sessions: readonly RunSessionSlot[];
  readonly runnerProfiles: Record<string, FlowRunnerConfig> | undefined;
  readonly bindings: readonly RunnerSlotBinding[];
  // Optional ephemeral per-run overrides keyed by session name (Launch dialog).
  readonly ephemeralOverrides?: Readonly<Record<string, string | null>>;
  readonly runDefaultRunnerId?: string | null;
  // Applies to config-less sessions and compatible unbound named sessions.
  readonly projectFlow: { readonly defaultRunnerId?: string | null };
  readonly platformFlow: { readonly defaultRunnerId?: string | null };
  readonly project: { readonly defaultRunnerId?: string | null };
  readonly platform: { readonly defaultRunnerId: string | null };
  readonly runners: readonly RunnerCatalogEntry[];
};

// Resolve every logical session in a run to a concrete host runner. One row per
// session; the order mirrors the compiled `FlowGraph.sessions` iteration order.
export function resolveRunSessions(
  input: RunSessionResolutionInput,
): RunSessionResolution[] {
  const runnerById = new Map(
    input.runners.map((runner) => [runner.id, runner]),
  );
  const bindingBySlotKey = new Map(
    input.bindings.map((binding) => [binding.slotKey, binding]),
  );
  const chain: readonly Candidate[] = [
    { tier: "launchOverride", runnerId: input.runDefaultRunnerId },
    { tier: "projectFlowDefault", runnerId: input.projectFlow.defaultRunnerId },
    {
      tier: "platformFlowDefault",
      runnerId: input.platformFlow.defaultRunnerId,
    },
    { tier: "projectDefault", runnerId: input.project.defaultRunnerId },
    { tier: "platformDefault", runnerId: input.platform.defaultRunnerId },
  ];

  const out: RunSessionResolution[] = [];

  for (const session of input.sessions) {
    const slotKey = `session:${session.name}`;
    const isolation = input.isolationBySession?.get(session.name);

    if (input.isolationBySession && !isolation) {
      throw new MaisterError(
        "PRECONDITION",
        "Execution isolation settings are missing for the session",
        {
          details: { reason: "launch_isolation_unavailable" },
        },
      );
    }
    const slotResolution = resolveRunnerSlot({
      slotKey,
      isolation,
      slot: session.runner,
      overrideRunnerId: input.ephemeralOverrides?.[session.name],
      binding: bindingBySlotKey.get(slotKey),
      preferredRunners: chain,
      runnerProfiles: input.runnerProfiles,
      project: input.project,
      platform: input.platform,
      runners: input.runners,
    });

    if (slotResolution) {
      out.push({
        ...slotResolution,
        sessionName: session.name,
        ...(slotResolution.resolutionWarning
          ? {
              resolutionWarning: {
                ...slotResolution.resolutionWarning,
                sessionName: session.name,
              },
            }
          : {}),
      });
      continue;
    }

    let picked: RunSessionResolution | null = null;

    for (const candidate of chain) {
      if (!candidate.runnerId) continue;

      const runner = assertLaunchableRunner(
        candidate,
        runnerById.get(candidate.runnerId),
      );

      picked = {
        sessionName: session.name,
        runnerId: runner.id,
        runnerResolutionTier: candidate.tier,
        capabilityAgent: runner.capabilityAgent,
        runnerSnapshot: snapshotRunner(runner),
        ...projectRunnerIsolation(runner, session.name, isolation),
        resolutionSource: candidate.tier,
      };
      break;
    }

    if (!picked) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        `no ACP runner resolved for session "${session.name}" (${chain.map(formatCandidate).join(", ")})`,
      );
    }

    out.push(picked);
  }

  return out;
}
