import type {
  HookDisposition,
  HookLifecycle,
  HookRule,
  HooksConfig,
  SessionEnforcementProfile,
} from "./types";

import path from "node:path";

import { SupervisorError } from "./types";

// ADR-108 (M40): the canonical write-class ACP toolCall kind set — the single
// source of truth for "is this tool call mutating?". Consumed here by path_guard
// / no_progress AND by the ADR-078 L2 read-only-turn auto-reject in acp-client.ts
// (it imports this set rather than re-declaring it). Reads, searches, and
// `execute` (bash, which can be read-only) are NOT write-class and pass.
export const WRITE_KINDS: ReadonlySet<string> = new Set([
  "edit",
  "write",
  "create",
  "delete",
  "move",
]);

/**
 * No conversation tool may run, even if an adapter skips the initial pending
 * notification. A pending announcement alone precedes permission arbitration.
 */
export function conversationToolExecuted(update: {
  status?: string | null;
  rawOutput?: unknown;
  content?: readonly unknown[] | null;
}): boolean {
  return (
    update.status === "in_progress" ||
    update.status === "completed" ||
    update.status === "failed" ||
    update.rawOutput != null ||
    Boolean(update.content?.length)
  );
}

// The standardized ACP toolCall fields the guardrail reads. `kind` classifies
// the call; `locations[0].path` is the standardized write-path field (verified
// for claude, schema-backed for codex; absent for the kind-only-fallback
// adapters gemini / opencode / mimo). See the SDD spec §1.1.
export type GuardrailToolCall = {
  kind?: string;
  locations?: Array<{ path?: string; line?: number }>;
  // ADR-130: capability_guard reads tool IDENTITY. No first-class ACP field
  // carries a tool name, so it is extracted from `_meta.claudeCode.toolName`
  // (claude) or `title` (the same fields the web transcript parses). Optional —
  // path_guard/repetition ignore them.
  title?: string;
  _meta?: unknown;
};

// ADR-130: single-sourced tool-identity extractor, reused by the capability_guard
// evaluator AND the capabilityEnforcement smoke probe. Returns `name: null` when
// no stable identity is surfaced → the caller fail-closes (conservative deny for a
// governed strict class).
export type ToolIdentity = {
  readonly name: string | null;
  readonly mcpServer: string | null;
};

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

// MCP tool names follow the `mcp__<server>__<tool>` convention (claude-agent-acp /
// Claude Code). Returns the server namespace, or null for a non-MCP or malformed
// name (empty server or no tool segment).
export function mcpServerFromToolName(name: string): string | null {
  const prefix = "mcp__";

  if (!name.startsWith(prefix)) return null;

  const rest = name.slice(prefix.length);
  const sep = rest.indexOf("__");

  if (sep <= 0) return null;

  const tool = rest.slice(sep + 2);

  if (tool.length === 0) return null;

  return rest.slice(0, sep);
}

export function extractToolIdentity(toolCall: unknown): ToolIdentity {
  const tc = asObject(toolCall);

  if (!tc) return { name: null, mcpServer: null };

  const meta = asObject(tc._meta);
  const claudeCode = meta ? asObject(meta.claudeCode) : null;
  const metaName =
    claudeCode && typeof claudeCode.toolName === "string" && claudeCode.toolName
      ? claudeCode.toolName
      : null;
  const titleName = typeof tc.title === "string" && tc.title ? tc.title : null;
  const name = metaName ?? titleName;

  return { name, mcpServer: name ? mcpServerFromToolName(name) : null };
}

// ADR-130: the pure capability_guard decision. SOLID single-responsibility —
// evaluate only, no I/O, no record mutation. `pass_through` means no strict class
// governs this call (fall through to B1/HITL unchanged). Governance is by field
// PRESENCE (`profile.tools`/`profile.mcps`), never `enforcedClasses` (audit-only).
export type CapabilityGuardDecision =
  | { readonly decision: "allow" }
  | {
      readonly decision: "deny";
      readonly reason: string;
      readonly governedClass: "tools" | "mcps";
    }
  | { readonly decision: "pass_through" };

// ADR-255 (P6/EDGE-DAD-01): recognized native runner subagent spawning tools
// denied before child execution whenever `profile.forbidNativeSubagents` is set.
export const NATIVE_SUBAGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "agent",
  "task",
  "subagent",
  "spawn_agent",
  "delegate_subagent",
  "subagent_spawn",
]);

/** Even a malformed adapter call or a policy mismatch must latch the halt first. */
export function denyConversationPermission(
  toolCall: GuardrailToolCall,
  profile: SessionEnforcementProfile,
  halt: () => void,
): { outcome: { outcome: "cancelled" } } {
  halt();
  if (resolveCapabilityGuardDecision(profile, toolCall).decision !== "deny")
    throw new SupervisorError(
      "PRECONDITION",
      "Invalid conversation capability policy",
      {
        details: { reason: "isolation_unavailable" },
      },
    );

  return { outcome: { outcome: "cancelled" } };
}

export function resolveCapabilityGuardDecision(
  profile: SessionEnforcementProfile,
  toolCall: GuardrailToolCall,
): CapabilityGuardDecision {
  const identity = extractToolIdentity(toolCall);
  const isMcpCall = identity.mcpServer !== null;

  // ADR-255 (EDGE-DAD-01): explicit native subagent prohibition denies native
  // runner spawn tools before child execution even when no general tools
  // allowlist is set.
  if (
    profile.forbidNativeSubagents === true &&
    (!identity.name?.trim() ||
      NATIVE_SUBAGENT_TOOL_NAMES.has(identity.name.trim().toLowerCase()))
  ) {
    return {
      decision: "deny",
      reason: identity.name?.trim()
        ? `capability_guard: native subagent tool "${identity.name}" is forbidden by policy`
        : "capability_guard: tool identity unresolved (fail-closed)",
      governedClass: "tools",
    };
  }

  // `tools` governs EVERY call reaching the seam (matched by name). `mcps` governs
  // only MCP calls (matched by server namespace).
  const governedByTools = profile.tools !== undefined;
  const governedByMcps = profile.mcps !== undefined && isMcpCall;

  if (!governedByTools && !governedByMcps) {
    return { decision: "pass_through" };
  }

  // tools allow-list over tool NAME. Missing identity for a governed call →
  // fail-closed deny (never a silent allow).
  if (governedByTools && profile.tools) {
    if (identity.name === null) {
      return {
        decision: "deny",
        reason: "capability_guard: tool identity unresolved (fail-closed)",
        governedClass: "tools",
      };
    }

    if (!profile.tools.allow.includes(identity.name)) {
      return {
        decision: "deny",
        reason: `capability_guard: tool "${identity.name}" not in the tools allow-list`,
        governedClass: "tools",
      };
    }
  }

  // mcps allow-list over the server namespace (AND-of-allows: a call governed by
  // both classes must clear both — most-restrictive wins).
  if (governedByMcps && profile.mcps && identity.mcpServer) {
    if (!profile.mcps.allowServers.includes(identity.mcpServer)) {
      return {
        decision: "deny",
        reason: `capability_guard: MCP server "${identity.mcpServer}" not in the mcps allow-list`,
        governedClass: "mcps",
      };
    }
  }

  return { decision: "allow" };
}

// Adapter-agnostic write-path extraction (SDD spec §1.1). `path` is undefined
// when the adapter omits `locations` → the caller applies the kind-only
// fallback (conservative deny for an armed path_guard).
export function extractWritePath(tc: GuardrailToolCall): {
  isWrite: boolean;
  path?: string;
} {
  const isWrite = tc.kind !== undefined && WRITE_KINDS.has(tc.kind);
  const writePath = tc.locations?.[0]?.path;

  return { isWrite, path: writePath };
}

// Minimal glob → RegExp for the path-guard allow-set. `*` matches a run of
// non-separator chars, `**` matches any chars including separators. The MVP
// allowedPaths are simple repo-relative globs ("src/**", "tests/**"); the "**"
// sentinel is handled by resolvePathGuardDecision as an in-tree check, NOT here
// (S5), so this never has to interpret a bare "**" specially.
function globToRegExp(glob: string): RegExp {
  let re = "";

  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];

    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i += 1;
      } else {
        re += "[^/]*";
      }
    } else if (/[.+?^${}()|[\]\\]/.test(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }

  return new RegExp(`^${re}$`);
}

// Resolve a toolCall path to a root-relative POSIX path, or null when it escapes
// the root (an absolute path outside it, or a `..` traversal, or the root
// itself). An out-of-tree write is never in-lane. THE single containment
// resolver: path_guard reads the relative path to match its globs, and the
// ADR-157 context-mount guard reads only "not null" — two resolvers would
// diverge.
export function toRootRelative(root: string, p: string): string | null {
  const abs = path.isAbsolute(p) ? p : path.resolve(root, p);
  const rel = path.relative(root, abs);

  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return null;

  return rel;
}

export type PathGuardDecision =
  | { decision: "allow" }
  | { decision: "deny"; reason: "out_of_lane" | "kind_only_fallback" }
  | null;

// Rule 2 — path_guard (deny-and-continue). Returns null when the rule is not
// armed or the call is not a write (pass through to repetition / HITL). A write
// outside `allowedPaths` (or with no extractable path) is denied; the run
// continues. The "**" sentinel = "any in-tree write allowed" (NOT a literal
// glob): the in-tree check below is the gate, out-of-tree is always denied.
export function resolvePathGuardDecision(args: {
  pathGuard: HooksConfig["pathGuard"];
  toolCall: GuardrailToolCall;
  worktreePath: string;
}): PathGuardDecision {
  const { pathGuard, toolCall, worktreePath } = args;

  if (!pathGuard) return null;

  const { isWrite, path: writePath } = extractWritePath(toolCall);

  if (!isWrite) return null;

  // Kind-only fallback: an armed path_guard cannot verify the lane → conservative
  // deny-and-continue (the adapter omitted toolCall.locations).
  if (writePath === undefined) {
    return { decision: "deny", reason: "kind_only_fallback" };
  }

  const rel = toRootRelative(worktreePath, writePath);

  // Out-of-tree writes are never in-lane, regardless of the allow-set.
  if (rel === null) return { decision: "deny", reason: "out_of_lane" };

  // Sentinel "**" = any in-tree write allowed (the in-tree check already passed).
  if (pathGuard.allowedPaths.includes("**")) return { decision: "allow" };

  const allowed = pathGuard.allowedPaths.some((g) => globToRegExp(g).test(rel));

  return allowed
    ? { decision: "allow" }
    : { decision: "deny", reason: "out_of_lane" };
}

// ADR-108 (M40): a stable signature for the repetition breaker. The volatile
// per-call `toolCallId` is stripped; an identical repeated tool call (same kind,
// title, args, locations) yields an identical signature. A volatile non-id field
// (e.g. a per-call timestamp) would defeat the match — acceptable: a missed
// repeat is caught by the no_progress breaker, whereas a false match would halt a
// healthy run.
export function toolCallSignature(toolCall: unknown): string {
  if (toolCall === null || typeof toolCall !== "object") {
    return JSON.stringify(toolCall ?? null);
  }

  const rest: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(
    toolCall as Record<string, unknown>,
  )) {
    if (key !== "toolCallId") rest[key] = value;
  }

  return JSON.stringify(rest);
}

// Rule 1 — repetition. Increments the run of consecutive identical signatures;
// resets to 1 on a differing signature. Trips at EXACTLY `max` consecutive
// identical calls (repeatCount counts the current call inclusively).
export function repetitionTick(
  prev: { lastToolCallSig?: string; repeatCount: number },
  sig: string,
  max: number,
): { lastToolCallSig: string; repeatCount: number; tripped: boolean } {
  const repeatCount = sig === prev.lastToolCallSig ? prev.repeatCount + 1 : 1;

  return { lastToolCallSig: sig, repeatCount, tripped: repeatCount >= max };
}

// Rule 3 — no_progress. Resets to 0 on an evidenced completed operation;
// otherwise increments. Trips at EXACTLY `maxTurns` turns since the last
// progress. Called once per deduplicated completed operation.
export function noProgressTick(
  prev: { turnsSinceProgress: number },
  isProgress: boolean,
  maxTurns: number,
): { turnsSinceProgress: number; tripped: boolean } {
  if (isProgress) return { turnsSinceProgress: 0, tripped: false };

  const turnsSinceProgress = prev.turnsSinceProgress + 1;

  return { turnsSinceProgress, tripped: turnsSinceProgress >= maxTurns };
}

// The frozen rule × lifecycle × disposition matrix (SDD spec §2.4). The
// supervisor stamps every session.hook_trip from this map.
export const HOOK_RULE_META: Record<
  HookRule,
  { lifecycle: HookLifecycle; disposition: HookDisposition }
> = {
  path_guard: { lifecycle: "pre_tool_call", disposition: "deny" },
  repetition: { lifecycle: "pre_tool_call", disposition: "halt" },
  no_progress: { lifecycle: "post_turn", disposition: "halt" },
  // ADR-130: dual-disposition. The frozen value is the per-call `deny`; the
  // Nth-consecutive-deny `halt` is emitted with an explicit disposition override.
  capability_guard: { lifecycle: "pre_tool_call", disposition: "deny" },
};
