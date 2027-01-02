import type { ExecutorAgent, RunnerLaunch } from "./types";

export type AdapterBinarySource = "path" | "override" | "test_override";
export type AdapterPermissionPolicy = RunnerLaunch["permissionPolicy"];
export type AdapterProviderKind = RunnerLaunch["provider"]["kind"];

export type AdapterRuntime = {
  readonly id: ExecutorAgent;
  readonly defaultBinary: string;
  readonly defaultArgs: readonly string[];
  readonly binaryOverrideEnv: string;
  readonly versionProbeArgs: readonly string[] | null;
  readonly providerKinds: readonly AdapterProviderKind[];
  readonly permissionPolicies: readonly AdapterPermissionPolicy[];
  readonly readOnlyCapable: boolean;
  readonly contextCompaction: boolean;
  readonly readOnlySessionSmoke: "required" | "not_required";
  // ADR-130: cached live evidence that capability_guard enforcement is safe at the
  // ACP seam (requestPermission fires per write + carries a stable tool identity).
  // Required for every adapter; the launch evidence gate refuses a strict
  // tools/mcps enforcement launch until this dimension is cached ok.
  readonly capabilityEnforcementSmoke: "required" | "not_required";
  // ADR-255 (P6/EDGE-DAD-01): native runner subagent prohibition requires fresh
  // host/adapter/mode/policy-digest smoke evidence before launch or resume.
  readonly nativeSubagentProhibitionSmoke: "required" | "not_required";
  readonly readOnlyMaterializer: "claude-settings" | "none";
  readonly modelChannel: "settings_local" | "set_session_model" | "advisory";
  readonly resumeStrategy:
    | "session_resume"
    | "load_session_pending_smoke"
    | "session_resume_pending_smoke";
};

export type AdapterClientCapabilities = {
  readonly session?: { readonly compaction: Record<string, never> };
  readonly fs: {
    readonly readTextFile: false;
    readonly writeTextFile: false;
  };
};

export type AdapterBinaryResolution = {
  readonly binary: string;
  readonly source: AdapterBinarySource;
  readonly overrideEnv?: string;
};

export type AdapterAgentCapabilities = {
  readonly sessionCapabilities?: {
    readonly resume?: unknown;
    readonly load?: unknown;
  };
};

export type AdapterResumeAction =
  | { readonly kind: "resume_session" }
  | { readonly kind: "unsupported"; readonly reason: string };

const ADAPTER_RUNTIMES = [
  {
    id: "claude",
    contextCompaction: true,
    defaultBinary: "claude-agent-acp",
    defaultArgs: [],
    binaryOverrideEnv: "MAISTER_ADAPTER_BINARY_CLAUDE",
    versionProbeArgs: null,
    providerKinds: ["anthropic", "anthropic_compatible"],
    permissionPolicies: ["default", "dangerously_skip_permissions"],
    readOnlyCapable: true,
    readOnlySessionSmoke: "not_required",
    capabilityEnforcementSmoke: "required",
    nativeSubagentProhibitionSmoke: "required",
    readOnlyMaterializer: "claude-settings",
    modelChannel: "settings_local",
    resumeStrategy: "session_resume",
  },
  {
    id: "codex",
    contextCompaction: true,
    defaultBinary: "codex-acp",
    defaultArgs: [],
    binaryOverrideEnv: "MAISTER_ADAPTER_BINARY_CODEX",
    versionProbeArgs: null,
    providerKinds: ["openai", "openai_compatible"],
    permissionPolicies: ["default"],
    readOnlyCapable: true,
    readOnlySessionSmoke: "not_required",
    capabilityEnforcementSmoke: "required",
    nativeSubagentProhibitionSmoke: "required",
    readOnlyMaterializer: "none",
    modelChannel: "set_session_model",
    resumeStrategy: "session_resume",
  },
  {
    id: "gemini",
    contextCompaction: false,
    defaultBinary: "gemini",
    defaultArgs: ["--acp"],
    binaryOverrideEnv: "MAISTER_ADAPTER_BINARY_GEMINI",
    versionProbeArgs: ["--version"],
    providerKinds: ["google_gemini", "google_vertex", "google_gateway"],
    permissionPolicies: ["default"],
    readOnlyCapable: true,
    readOnlySessionSmoke: "required",
    capabilityEnforcementSmoke: "required",
    nativeSubagentProhibitionSmoke: "required",
    readOnlyMaterializer: "none",
    modelChannel: "advisory",
    resumeStrategy: "load_session_pending_smoke",
  },
  {
    id: "opencode",
    contextCompaction: false,
    defaultBinary: "opencode",
    defaultArgs: ["acp"],
    binaryOverrideEnv: "MAISTER_ADAPTER_BINARY_OPENCODE",
    versionProbeArgs: ["--version"],
    providerKinds: ["agent_native"],
    permissionPolicies: ["default"],
    readOnlyCapable: true,
    readOnlySessionSmoke: "required",
    capabilityEnforcementSmoke: "required",
    nativeSubagentProhibitionSmoke: "required",
    readOnlyMaterializer: "none",
    modelChannel: "advisory",
    resumeStrategy: "session_resume_pending_smoke",
  },
  {
    id: "mimo",
    contextCompaction: false,
    defaultBinary: "mimo",
    defaultArgs: ["acp"],
    binaryOverrideEnv: "MAISTER_ADAPTER_BINARY_MIMO",
    versionProbeArgs: ["--version"],
    providerKinds: ["agent_native"],
    permissionPolicies: ["default"],
    readOnlyCapable: true,
    readOnlySessionSmoke: "required",
    capabilityEnforcementSmoke: "required",
    nativeSubagentProhibitionSmoke: "required",
    readOnlyMaterializer: "none",
    modelChannel: "set_session_model",
    resumeStrategy: "session_resume_pending_smoke",
  },
  {
    id: "agy",
    contextCompaction: false,
    defaultBinary: "agy",
    defaultArgs: ["acp"],
    binaryOverrideEnv: "MAISTER_ADAPTER_BINARY_AGY",
    versionProbeArgs: ["--version"],
    providerKinds: ["agent_native"],
    permissionPolicies: ["default", "dangerously_skip_permissions"],
    readOnlyCapable: true,
    readOnlySessionSmoke: "required",
    capabilityEnforcementSmoke: "required",
    nativeSubagentProhibitionSmoke: "required",
    readOnlyMaterializer: "none",
    modelChannel: "set_session_model",
    resumeStrategy: "session_resume_pending_smoke",
  },
] as const satisfies readonly AdapterRuntime[];

export function listAdapterRuntimes(): readonly AdapterRuntime[] {
  return ADAPTER_RUNTIMES;
}

export function getAdapterRuntime(adapter: ExecutorAgent): AdapterRuntime {
  const runtime = ADAPTER_RUNTIMES.find((item) => item.id === adapter);

  if (!runtime) {
    throw new Error(`unsupported adapter runtime: ${adapter}`);
  }

  return runtime;
}

export function resolveAdapterBinary(args: {
  readonly adapter: ExecutorAgent;
  readonly testOverride?: string;
  readonly env?: NodeJS.ProcessEnv;
}): AdapterBinaryResolution {
  if (args.testOverride) {
    return { binary: args.testOverride, source: "test_override" };
  }

  const runtime = getAdapterRuntime(args.adapter);
  const env = args.env ?? process.env;
  const override = env[runtime.binaryOverrideEnv]?.trim();

  if (override) {
    return {
      binary: override,
      source: "override",
      overrideEnv: runtime.binaryOverrideEnv,
    };
  }

  return { binary: runtime.defaultBinary, source: "path" };
}

export function clientCapabilitiesForAdapter(
  adapter: ExecutorAgent,
): AdapterClientCapabilities {
  const runtime = getAdapterRuntime(adapter);

  return {
    fs: {
      readTextFile: false,
      writeTextFile: false,
    },
    ...(runtime.contextCompaction ? { session: { compaction: {} } } : {}),
  };
}

/** The private purpose advertises no filesystem, steering or session extensions. */
export function conversationClientCapabilities(): AdapterClientCapabilities {
  return { fs: { readTextFile: false, writeTextFile: false } };
}

export function resolveResumeAction(
  adapter: ExecutorAgent,
  capabilities: AdapterAgentCapabilities,
): AdapterResumeAction {
  const runtime = getAdapterRuntime(adapter);

  if (runtime.resumeStrategy === "load_session_pending_smoke") {
    return {
      kind: "unsupported",
      reason:
        "Gemini loadSession is not enabled until checkpoint invariant smoke passes",
    };
  }

  if (capabilities.sessionCapabilities?.resume) {
    return { kind: "resume_session" };
  }

  return {
    kind: "unsupported",
    reason: `${adapter} ACP session/resume is not advertised by the adapter`,
  };
}
