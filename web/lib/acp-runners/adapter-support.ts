export const ADAPTER_IDS = [
  "claude",
  "codex",
  "gemini",
  "opencode",
  "mimo",
  "agy",
] as const;

export type AdapterId = (typeof ADAPTER_IDS)[number];

export const PROVIDER_KINDS = [
  "anthropic",
  "anthropic_compatible",
  "openai",
  "openai_compatible",
  "google_gemini",
  "google_vertex",
  "google_gateway",
  "agent_native",
] as const;

export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export const PERMISSION_POLICIES = [
  "default",
  "dangerously_skip_permissions",
] as const;

export type PermissionPolicy = (typeof PERMISSION_POLICIES)[number];

export type AdapterModelChannel =
  "settings_local" | "set_session_model" | "advisory";

export type AdapterResumeStrategy =
  | "session_resume"
  | "load_session_pending_smoke"
  | "session_resume_pending_smoke";

export type AdapterFsPolicy = "none";
export type AdapterMcpTransport = "stdio" | "sse" | "http";
export type ReadOnlySessionSmokeRequirement = "required" | "not_required";

// Capability-token surface forms, frozen 2026-06-16 vs the installed CLIs
// (acp-runners.md §"Per-adapter materialization target" / flow-settings.md
// FROZEN SPEC). The cross-runner normalizer (token-normalizer.ts) reads these
// table-driven — never a claude/codex constant.
export type CapabilitySurface = {
  /** Does the adapter surface project skills at all (materialized/discovered)? */
  readonly skills: boolean;
  /** Does the adapter honor coder subagents (the `@name` wire form)? */
  readonly subagents: boolean;
  /** Wire sigil a skill is invoked with in a prompt for this adapter. */
  readonly skillSigil: "/" | "$";
};

// Per-adapter materialization target (acp-runners.md §"Per-adapter
// materialization target", FR-C1/T0.4). `cwd-dir` writes a worktree-relative
// dir the agent auto-discovers from cwd (claude `.claude/`, gemini `.gemini/`);
// `home-redirect` writes a per-session dir and points the agent at it via
// `redirectEnv` on spawn. Frozen 2026-06-16 vs the installed CLIs.
export type AdapterMaterialization = {
  readonly mode: "cwd-dir" | "home-redirect";
  /** cwd-relative subdir (cwd-dir) or per-session subdir name (home-redirect). */
  readonly dir: string;
  /** env var the spawn sets to relocate the agent's home (home-redirect only). */
  readonly redirectEnv?: string;
};

export type AdapterSupport = {
  readonly id: AdapterId;
  readonly capabilityAgent: AdapterId;
  readonly readOnlyCapable: boolean;
  readonly contextCompaction: boolean;
  readonly readOnlySessionSmoke: ReadOnlySessionSmokeRequirement;
  // ADR-130: required for every adapter — the launch evidence gate refuses a strict
  // tools/mcps enforcement launch until this adapter's capabilityEnforcement smoke
  // is cached ok. Kept in lockstep with adapter-registry.ts (supervisor).
  readonly capabilityEnforcementSmoke: ReadOnlySessionSmokeRequirement;
  // ADR-255 (P6/EDGE-DAD-01): native runner subagent prohibition requires fresh
  // host/adapter/mode/policy-digest smoke evidence before launch or resume.
  readonly nativeSubagentProhibitionSmoke: ReadOnlySessionSmokeRequirement;
  readonly providerKinds: readonly ProviderKind[];
  readonly permissionPolicies: readonly PermissionPolicy[];
  readonly binaryId: string;
  readonly launchCommandHint: readonly string[];
  readonly modelChannel: AdapterModelChannel;
  readonly resumeStrategy: AdapterResumeStrategy;
  readonly mcpTransports: readonly AdapterMcpTransport[];
  readonly fsPolicy: AdapterFsPolicy;
  readonly capabilitySurface: CapabilitySurface;
  readonly materialization: AdapterMaterialization;
  readonly readOnlyMaterializer: "claude-settings" | "none";
};

export const ADAPTER_SUPPORT = [
  {
    id: "claude",
    contextCompaction: true,
    capabilityAgent: "claude",
    readOnlyCapable: true,
    readOnlySessionSmoke: "not_required",
    capabilityEnforcementSmoke: "required",
    nativeSubagentProhibitionSmoke: "required",
    providerKinds: ["anthropic", "anthropic_compatible"],
    permissionPolicies: ["default", "dangerously_skip_permissions"],
    binaryId: "claude-agent-acp",
    launchCommandHint: ["claude-agent-acp"],
    modelChannel: "settings_local",
    resumeStrategy: "session_resume",
    // Verified against claude-agent-acp 0.75.1 (`dist/acp-agent.js`): accepts
    // `http` | `sse` and untagged stdio, and silently DROPS a server carrying
    // an explicit `type:"stdio"` (the ACP v2 shape).
    mcpTransports: ["stdio", "sse", "http"],
    fsPolicy: "none",
    capabilitySurface: { skills: true, subagents: true, skillSigil: "/" },
    materialization: { mode: "cwd-dir", dir: ".claude" },
    readOnlyMaterializer: "claude-settings",
  },
  {
    id: "codex",
    contextCompaction: true,
    capabilityAgent: "codex",
    readOnlyCapable: true,
    readOnlySessionSmoke: "not_required",
    capabilityEnforcementSmoke: "required",
    nativeSubagentProhibitionSmoke: "required",
    providerKinds: ["openai", "openai_compatible"],
    permissionPolicies: ["default"],
    binaryId: "codex-acp",
    launchCommandHint: ["codex-acp"],
    modelChannel: "set_session_model",
    resumeStrategy: "session_resume",
    // Verified against codex-acp 1.10.0 (`createMcpSeverConfig` in
    // `dist/index.js`): it THROWS `invalidRequest` for `sse` (and `acp`) while
    // building the session config, which fails `session/new` for the WHOLE
    // session — so `sse` is not merely unsupported, it is fatal.
    mcpTransports: ["stdio", "http"],
    fsPolicy: "none",
    capabilitySurface: { skills: true, subagents: false, skillSigil: "$" },
    materialization: {
      mode: "home-redirect",
      dir: "codex-home",
      redirectEnv: "CODEX_HOME",
    },
    readOnlyMaterializer: "none",
  },
  {
    id: "gemini",
    contextCompaction: false,
    capabilityAgent: "gemini",
    readOnlyCapable: true,
    readOnlySessionSmoke: "required",
    capabilityEnforcementSmoke: "required",
    nativeSubagentProhibitionSmoke: "required",
    providerKinds: ["google_gemini", "google_vertex", "google_gateway"],
    permissionPolicies: ["default"],
    binaryId: "gemini",
    launchCommandHint: ["gemini", "--acp"],
    modelChannel: "advisory",
    resumeStrategy: "load_session_pending_smoke",
    // unverified against the adapter binary
    mcpTransports: ["stdio", "sse", "http"],
    fsPolicy: "none",
    capabilitySurface: { skills: true, subagents: false, skillSigil: "/" },
    materialization: { mode: "cwd-dir", dir: ".gemini" },
    readOnlyMaterializer: "none",
  },
  {
    id: "opencode",
    contextCompaction: false,
    capabilityAgent: "opencode",
    readOnlyCapable: true,
    readOnlySessionSmoke: "required",
    capabilityEnforcementSmoke: "required",
    nativeSubagentProhibitionSmoke: "required",
    providerKinds: ["agent_native"],
    permissionPolicies: ["default"],
    binaryId: "opencode",
    launchCommandHint: ["opencode", "acp"],
    modelChannel: "advisory",
    resumeStrategy: "session_resume_pending_smoke",
    // unverified against the adapter binary
    mcpTransports: ["stdio", "sse", "http"],
    fsPolicy: "none",
    capabilitySurface: { skills: true, subagents: false, skillSigil: "/" },
    materialization: {
      mode: "home-redirect",
      dir: "opencode-home",
      redirectEnv: "OPENCODE_CONFIG_DIR",
    },
    readOnlyMaterializer: "none",
  },
  {
    id: "mimo",
    contextCompaction: false,
    capabilityAgent: "mimo",
    readOnlyCapable: true,
    readOnlySessionSmoke: "required",
    capabilityEnforcementSmoke: "required",
    nativeSubagentProhibitionSmoke: "required",
    providerKinds: ["agent_native"],
    permissionPolicies: ["default"],
    binaryId: "mimo",
    launchCommandHint: ["mimo", "acp"],
    modelChannel: "set_session_model",
    resumeStrategy: "session_resume_pending_smoke",
    // unverified against the adapter binary
    mcpTransports: ["stdio", "sse", "http"],
    fsPolicy: "none",
    capabilitySurface: { skills: true, subagents: false, skillSigil: "/" },
    materialization: {
      mode: "home-redirect",
      dir: "mimo-home",
      redirectEnv: "XDG_CONFIG_HOME",
    },
    readOnlyMaterializer: "none",
  },
  {
    id: "agy",
    contextCompaction: false,
    capabilityAgent: "agy",
    readOnlyCapable: true,
    readOnlySessionSmoke: "required",
    capabilityEnforcementSmoke: "required",
    nativeSubagentProhibitionSmoke: "required",
    providerKinds: ["agent_native"],
    permissionPolicies: ["default", "dangerously_skip_permissions"],
    binaryId: "agy",
    launchCommandHint: ["agy", "acp"],
    modelChannel: "set_session_model",
    resumeStrategy: "session_resume_pending_smoke",
    // Verified against agy 1.5.20 (`agy acp` session/new, 2026-12-06): accepts
    // untagged stdio, sse, and http.
    mcpTransports: ["stdio", "sse", "http"],
    fsPolicy: "none",
    capabilitySurface: { skills: true, subagents: false, skillSigil: "/" },
    materialization: { mode: "cwd-dir", dir: ".agents" },
    readOnlyMaterializer: "none",
  },
] as const satisfies readonly AdapterSupport[];

export function getAdapterSupport(): readonly AdapterSupport[] {
  return ADAPTER_SUPPORT;
}

export function getAdapterSupportById(
  adapterId: string,
): AdapterSupport | undefined {
  return ADAPTER_SUPPORT.find((adapter) => adapter.id === adapterId);
}

/** Assigned sessions can continue in place only with verified adapter support. */
export function supportsAssignedSessionResume(adapter: string | null | undefined): boolean {
  return !!adapter && getAdapterSupportById(adapter)?.resumeStrategy === "session_resume";
}

// ADR-179: the accessor that makes `mcpTransports` load-bearing. It was dead
// data with zero readers repo-wide, which is why the documented
// "agent-unsupported transport" edge case was never implemented. An unknown
// adapter falls back to every transport rather than none: withholding
// everything for a catalog row we do not recognize would be a worse failure
// than forwarding it.
export function mcpTransportsForAdapter(
  adapter: AdapterId,
): readonly AdapterMcpTransport[] {
  return (
    getAdapterSupportById(adapter)?.mcpTransports ?? ["stdio", "sse", "http"]
  );
}

export function providerKindsForAdapter(
  adapter: AdapterId,
): readonly ProviderKind[] {
  return getAdapterSupportById(adapter)?.providerKinds ?? [];
}

export function permissionPoliciesForAdapter(
  adapter: AdapterId,
): readonly PermissionPolicy[] {
  return getAdapterSupportById(adapter)?.permissionPolicies ?? [];
}

const DEFAULT_CAPABILITY_SURFACE: CapabilitySurface = {
  skills: true,
  subagents: false,
  skillSigil: "/",
};

export function capabilitySurfaceFor(agent: string): CapabilitySurface {
  return (
    getAdapterSupportById(agent)?.capabilitySurface ??
    DEFAULT_CAPABILITY_SURFACE
  );
}
