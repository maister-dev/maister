// Platform-agent definition parsing (ADR-089; re-keyed per-package in ADR-106).
// The canonical definition is `maister-agents/<stem>.md` at a package ROOT; the
// platform id is package-qualified `<packageName>:<stem>`. This module parses
// frontmatter + body into the typed shape the registry indexes into the
// `agents` table. Parsing NEVER executes definition content.
// Client-import-safe (no fs, no node:*).

import type {
  AgentConfigParam,
  AgentMode,
  AgentRecommended,
  AgentRiskTier,
  AgentTriggerKind,
  AgentWorkspace,
} from "@/lib/db/schema";

import { z } from "zod";

import {
  AGENT_KINDS,
  operationalCompletionSchema,
  taskQualificationDeclarationSchema,
  type AgentTaskQualification,
  type AgentKind,
  type OperationalCompletion,
} from "@/lib/agents/kind";
import {
  capabilityRefIdSchema,
  hooksSettingsSchema,
  type HooksSettings,
} from "@/lib/config.schema";
import {
  agentEventMatchFiltersSchema,
  normalizeAgentEventFilters,
  type AgentEventMatchFilters,
} from "@/lib/agents/event-match";
import { AGENT_TRIGGER_EVENT_KINDS } from "@/lib/domain-events/taxonomy";
import {
  agentSpecialistSchema,
  type AgentSpecialist,
} from "@/lib/agents/specialist";
// errors-core, not @/lib/errors: this module is imported by the client-side
// artifact validator (Studio editor bundle); the server re-export preserves
// class identity so server-side catch/instanceof still works.
import { MaisterError } from "@/lib/errors-core";
import {
  serializeFrontmatter,
  splitFrontmatter,
} from "@/lib/flows/artifact-frontmatter";

// One optional `:` separates the package qualifier from the file stem.
export const AGENT_ID_PATTERN = /^[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)?$/;
export const AGENT_STEM_PATTERN = /^[A-Za-z0-9._-]+$/;

export const AGENT_TRIGGER_KINDS = [
  "manual",
  "cron",
  "domain_event",
  "webhook",
  "flow",
] as const;

// Closed value sets the Studio editor renders as Select controls — single
// source of truth (the schema below consumes them too).
export const AGENT_WORKSPACE_KINDS = ["none", "repo_read", "worktree"] as const;
export const AGENT_MODE_KINDS = ["session", "subagent"] as const;
export const AGENT_RISK_TIER_KINDS = [
  "read_only",
  "standard",
  "destructive",
] as const;
// workspace_ref is a free branch name in the schema; `trigger` is the special
// resolve-from-event sentinel. Offered as Select options; other values kept.
export const AGENT_WORKSPACE_REF_KINDS = [
  "trigger",
  "task_target",
  "branch",
] as const;
// ADR-152: the agent-memory axis a package author recommends.
export const AGENT_MEMORY_KINDS = ["none", "enabled"] as const;

export type AgentMemoryKind = (typeof AGENT_MEMORY_KINDS)[number];

// ADR-255 (DAR-01): bounded untrusted routing guidance on agent definitions
// and nullable per-project link replacements.
export const AGENT_ROUTE_WHEN_MAX_CHARS = 2000;

export const agentRouteWhenSchema = z
  .string()
  .max(
    AGENT_ROUTE_WHEN_MAX_CHARS,
    `route_when must be at most ${AGENT_ROUTE_WHEN_MAX_CHARS} characters`,
  )
  .refine(
    (value) => value.trim().length > 0,
    "route_when must contain at least 1 non-whitespace character",
  );

export type AgentRouteWhenSource = "project_override" | "definition" | "none";

export function resolveEffectiveRouteWhen(input: {
  definitionRouteWhen: string | null | undefined;
  linkRouteWhenOverride: string | null | undefined;
}): Readonly<{ routeWhen: string | null; source: AgentRouteWhenSource }> {
  if (
    typeof input.linkRouteWhenOverride === "string" &&
    input.linkRouteWhenOverride.trim().length > 0
  ) {
    return {
      routeWhen: input.linkRouteWhenOverride,
      source: "project_override",
    };
  }
  if (
    typeof input.definitionRouteWhen === "string" &&
    input.definitionRouteWhen.trim().length > 0
  ) {
    return {
      routeWhen: input.definitionRouteWhen,
      source: "definition",
    };
  }

  return { routeWhen: null, source: "none" };
}

const agentIdSchema = z
  .string()
  .min(1)
  .max(192)
  .regex(
    AGENT_ID_PATTERN,
    "agent id must match /^[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)?$/",
  )
  .refine(
    (s) => !s.split(":").some((part) => part === "." || part === ".."),
    "agent id segments must not be '.' or '..'",
  )
  .refine((s) => !s.includes(".."), "agent id must not contain '..'");

export function assertAgentId(id: string): string {
  const parsed = agentIdSchema.safeParse(id);

  if (!parsed.success) {
    throw new MaisterError(
      "CONFIG",
      `invalid agent id "${id}": ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    );
  }

  return parsed.data;
}

export function assertAgentStem(stem: string): string {
  if (!AGENT_STEM_PATTERN.test(stem) || stem === "." || stem.includes("..")) {
    throw new MaisterError(
      "CONFIG",
      `invalid agent file stem "${stem}": must match /^[A-Za-z0-9._-]+$/`,
    );
  }

  return stem;
}

// Compose the platform-unique id from the providing package + file stem
// (ADR-106: the prefix is the package name, was flowRefId).
export function qualifyAgentId(packageName: string, stem: string): string {
  return `${packageName}:${assertAgentStem(stem)}`;
}

/** Logical package-relative path safe for browser/API DTOs. */
export function agentDefinitionArtifactPath(agentId: string): string {
  const id = assertAgentId(agentId);
  const stem = assertAgentStem(id.split(":").at(-1) ?? id);

  return agentDefinitionArtifactPathForStem(stem);
}

/**
 * Creates a display-only logical path for a directory entry that failed the
 * agent-id contract. Its filename is escaped as one path segment so invalid
 * package input can be reported without exposing a host path or throwing.
 */
export function agentDefinitionArtifactPathForStem(stem: string): string {
  // `.` is valid inside a real agent filename (`review.v2.md`), but the two
  // traversal-shaped standalone segments must remain encoded in this
  // display-only path for malformed directory entries.
  const safeSegment =
    stem === "." ? "%2E" : stem === ".." ? "%2E%2E" : encodeURIComponent(stem);

  return `maister-agents/${safeSegment}.md`;
}

// Same-package flow id (a manifest `flows[].id`) — capabilityRefId-shaped.
// Membership in the providing package's manifest is validated at registration
// (it needs the manifest), not here; this only guards the value's shape since
// it flows into a filesystem/resolution path.
const flowRefValueSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/, "flow must match /^[A-Za-z0-9._-]+$/")
  .refine(
    (s) => s !== "." && s !== ".." && !s.includes(".."),
    "flow must not be '.', '..' or contain '..'",
  );

const profileRefsSchema = z
  .array(capabilityRefIdSchema)
  .max(32)
  .transform((items) => [...new Set(items)]);

export const capabilityProfileSchema = z
  .object({
    mcps: profileRefsSchema.optional(),
    skills: profileRefsSchema.optional(),
  })
  .strict();

export type AgentCapabilityProfile = z.infer<typeof capabilityProfileSchema>;

// Per-agent runner-policy recommendation (ADR-106): seeds the per-project
// instance. `autoApply` maps to the B1/B2 axes, `onBudgetBreach` is the new
// budget terminal-handling axis; both resolved + enforced in Phase 5.
export const recommendedExecutionPolicySchema = z
  .object({
    autoApply: z.enum(["off", "permissions", "full"]).optional(),
    onBudgetBreach: z
      .enum(["escalate", "terminate", "terminate_restorable"])
      .optional(),
  })
  .strict();

const recommendedSchema = z
  .object({
    runner: z.string().min(1).max(128).optional(),
    branch_base: z.string().min(1).max(255).optional(),
    cron: z
      .object({
        expr: z.string().min(1).max(128),
        timezone: z.string().min(1).max(64),
      })
      .strict()
      .optional(),
    events: z
      .array(z.enum(AGENT_TRIGGER_EVENT_KINDS))
      .min(1)
      .refine(
        (kinds) => new Set(kinds).size === kinds.length,
        "recommended events must not repeat",
      )
      .optional(),
    eventFilters: agentEventMatchFiltersSchema.optional(),
    // ADR-151: prefills a `trigger_type='mention'` binding row in the attach
    // modal. Adding any sub-field here also obliges `editRecommended` in
    // components/flows/artifact-editors/frontmatter-artifact-editor.tsx — it
    // rebuilds this whole object from the sub-fields it knows, so an unknown
    // key is silently stripped on the next Studio edit.
    mention: z.boolean().optional(),
    executionPolicy: recommendedExecutionPolicySchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.eventFilters !== undefined &&
      (!value.events || value.events.length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["eventFilters"],
        message: "recommended.eventFilters requires non-empty recommended.events",
      });
    }
  })
  .transform((value) => {
    const normalized = normalizeAgentEventFilters(value.eventFilters);

    if (normalized === undefined) {
      const { eventFilters: _empty, ...rest } = value;

      return rest as Omit<typeof value, "eventFilters"> & {
        eventFilters?: AgentEventMatchFilters;
      };
    }

    return {
      ...value,
      eventFilters: normalized as AgentEventMatchFilters,
    };
  });

// ADR-111: re-export the canonical type (declared in schema.ts, the base
// layer) so callers can `import { AgentConfigParam } from "@/lib/agents/definition"`.
export type { AgentConfigParam };

// `default` (when present) must be in `values` for an enum; `values` is
// required+meaningful only for `enum`.
const configParamDeclSchema = z
  .object({
    key: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9_]+$/, "config key must match /^[A-Za-z0-9_]+$/"),
    type: z.enum(["boolean", "enum", "string", "number"]),
    default: z.union([z.boolean(), z.string(), z.number()]).optional(),
    label: z.string().min(1).max(128).optional(),
    description: z.string().min(1).max(512).optional(),
    values: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.type === "enum" && (!value.values || value.values.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "config enum param requires a non-empty `values` array",
        path: ["values"],
      });
    }

    if (value.type !== "enum" && value.values !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "config `values` is only valid for type=enum",
        path: ["values"],
      });
    }

    // ADR-111: a declared `default` must match its declared `type` — otherwise a
    // mistyped default (e.g. `type: number, default: "x"`) would be projected to
    // `agents.config_schema`, copied verbatim into the immutable `runs.agent_config`
    // snapshot, and injected into the agent prompt. enum defaults must be strings.
    if (value.default !== undefined) {
      const expected = value.type === "enum" ? "string" : value.type;

      if (typeof value.default !== expected) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `config default must be a ${expected} for type=${value.type}`,
          path: ["default"],
        });
      }
    }

    if (
      value.type === "enum" &&
      value.default !== undefined &&
      value.values &&
      !value.values.includes(String(value.default))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "config enum default must be one of `values`",
        path: ["default"],
      });
    }
  });

// Strict (no passthrough): this schema is MAIster's own contract, not a
// vendor file — unknown keys are refused at registration (ADR-089). The
// pre-rework `scope`/`project` keys are therefore refused loudly too.
export const agentDefinitionFrontmatterSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().min(1),
    route_when: agentRouteWhenSchema.optional(),
    kind: z.enum(AGENT_KINDS).optional(),
    completion: operationalCompletionSchema.optional(),
    task_qualification: taskQualificationDeclarationSchema.optional(),
    specialist: agentSpecialistSchema.optional(),
    runner: z.string().min(1).max(128).optional(),
    workspace: z.enum(AGENT_WORKSPACE_KINDS),
    // `trigger` resolves the ref from the triggering event (ADR-090 rework);
    // anything else is a literal branch name.
    workspace_ref: z.string().min(1).max(255).optional(),
    mode: z.enum(AGENT_MODE_KINDS),
    triggers: z.array(z.enum(AGENT_TRIGGER_KINDS)).min(1),
    capability_profile: capabilityProfileSchema.optional(),
    // Whether the platform MCP facade (triage/comments/runs/... over the ext
    // API) is injected into this agent's session. Default true; an agent that
    // uses no MAIster domain tools opts out with `platform_mcp: false`, and a
    // missing facade is then NOT a launch error (fail-loud applies only when
    // the agent actually requires it).
    platform_mcp: z.boolean().optional(),
    ambient_memory_enabled: z.boolean().optional(),
    risk_tier: z.enum(AGENT_RISK_TIER_KINDS),
    // (ADR-106) Optional same-package flow this agent drives. Membership in the
    // package manifest's flows[] is enforced at registration.
    flow: flowRefValueSchema.optional(),
    recommended: recommendedSchema.optional(),
    // ADR-108 (M40): explicit per-agent guardrail hooks. Agent runs have no
    // execution-policy preset, so there is no `unattended` auto-arm — only what
    // the agent declares here arms (path_guard / repetition / no_progress).
    hooks: hooksSettingsSchema.optional(),
    // ADR-111: declared agent-config parameters (generic config framework).
    config: z.array(configParamDeclSchema).optional(),
    // ADR-152: the package author's RECOMMENDATION for the agent-memory axis.
    // `attachAgent` applies it once as the server-side default; the stored
    // `agent_project_links.memory_enabled` is effective thereafter, so a package
    // upgrade never re-enables memory an operator turned off.
    memory: z.enum(AGENT_MEMORY_KINDS).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.task_qualification &&
      (value.kind !== "operational" ||
        value.mode !== "session" ||
        (value.task_qualification.role === "qualifier" &&
          (value.workspace !== "repo_read" ||
            value.workspace_ref !== "task_target")))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["task_qualification"],
        message:
          "Task qualification requires an operational session; qualifiers require repo_read and workspace_ref=task_target",
      });
    }
    if ((value.kind === "operational") !== (value.completion !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["completion"],
        message:
          "operational kind requires a supported completion.contract; code_delivery has no operational completion",
      });
    }
    if (
      value.kind === "operational" &&
      (value.mode !== "session" || value.flow !== undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["kind"],
        message: "operational agents require a standalone session without flow",
      });
    }
    if (new Set(value.triggers).size !== value.triggers.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "triggers must not repeat",
        path: ["triggers"],
      });
    }

    if (value.config) {
      const keys = value.config.map((p) => p.key);

      if (new Set(keys).size !== keys.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "config keys must be unique",
          path: ["config"],
        });
      }
    }

    // Standalone triggers require an own ACP session; a subagent definition
    // is materialized into a host run's worktree and can only be flow-bound.
    if (value.mode === "subagent" && value.triggers.some((t) => t !== "flow")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "mode=subagent allows only the `flow` trigger",
        path: ["triggers"],
      });
    }

    // An ephemeral checkout only exists for repo_read: `none` has no repo
    // context and `worktree` already owns a writable branch checkout.
    if (value.workspace_ref !== undefined && value.workspace !== "repo_read") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "workspace_ref is only valid with workspace=repo_read",
        path: ["workspace_ref"],
      });
    }

    // `workspace_ref: task_target` is reserved exclusively for task qualifiers
    // (`workspace-ref.ts:44`); non-qualifiers using it cannot launch (F24).
    if (
      value.workspace_ref === "task_target" &&
      value.task_qualification?.role !== "qualifier"
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "workspace_ref=task_target is supported only for task qualifier agents",
        path: ["workspace_ref"],
      });
    }
  });

export type AgentDefinitionFrontmatter = z.infer<
  typeof agentDefinitionFrontmatterSchema
>;

export type ParsedAgentDefinition = {
  id: string;
  name: string;
  description: string;
  routeWhen: string | null;
  kind: AgentKind;
  completion: OperationalCompletion | null;
  taskQualification: AgentTaskQualification | null;
  specialist?: AgentSpecialist;
  runner: string | null;
  workspace: AgentWorkspace;
  workspaceRef: string | null;
  mode: AgentMode;
  triggers: AgentTriggerKind[];
  capabilityProfile: AgentCapabilityProfile | null;
  platformMcp: boolean;
  ambientMemoryEnabled?: boolean;
  riskTier: AgentRiskTier;
  flow: string | null;
  recommended: AgentRecommended | null;
  hooks: HooksSettings | null;
  config: AgentConfigParam[] | null;
  memory: AgentMemoryKind;
  prompt: string;
};

export function parseAgentDefinition(
  id: string,
  content: string,
): ParsedAgentDefinition {
  return parseAgentDefinitionSource(id, content).parsed;
}

/** Retain explicit opt-in separately from the legacy default and snapshot format. */
export function parseAgentDefinitionSource(
  id: string,
  content: string,
): Readonly<{ parsed: ParsedAgentDefinition; requestedPlatformMcp?: true }> {
  assertAgentId(id);

  const split = splitFrontmatter(content);

  if (!split.ok) {
    throw new MaisterError(
      "CONFIG",
      `agent "${id}": malformed frontmatter — ${split.reason}`,
    );
  }

  if (!split.frontmatter) {
    throw new MaisterError(
      "CONFIG",
      `agent "${id}": missing frontmatter block`,
    );
  }

  const parsed = agentDefinitionFrontmatterSchema.safeParse(split.frontmatter);

  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join(".") || "frontmatter"}: ${i.message}`)
      .join("; ");

    throw new MaisterError("CONFIG", `agent "${id}": ${detail}`);
  }

  const prompt = split.body.trim();

  if (prompt.length === 0) {
    throw new MaisterError(
      "CONFIG",
      `agent "${id}": body prompt must not be empty`,
    );
  }

  const fm = parsed.data;
  const definition: ParsedAgentDefinition = {
    id,
    name: fm.name,
    description: fm.description,
    routeWhen: fm.route_when ?? null,
    kind: fm.kind ?? "code_delivery",
    completion: fm.completion ?? null,
    taskQualification: fm.task_qualification ?? null,
    ...(fm.specialist === undefined ? {} : { specialist: fm.specialist }),
    runner: fm.runner ?? null,
    workspace: fm.workspace,
    workspaceRef: fm.workspace_ref ?? null,
    mode: fm.mode,
    triggers: fm.triggers,
    capabilityProfile: fm.capability_profile ?? null,
    platformMcp: fm.platform_mcp ?? true,
    ...(fm.ambient_memory_enabled === undefined
      ? {}
      : { ambientMemoryEnabled: fm.ambient_memory_enabled }),
    riskTier: fm.risk_tier,
    flow: fm.flow ?? null,
    recommended: fm.recommended ?? null,
    hooks: fm.hooks ?? null,
    config: fm.config ?? null,
    memory: fm.memory ?? "none",
    prompt: split.body,
  };
  return { parsed: definition, ...(fm.platform_mcp === true && { requestedPlatformMcp: true }) };
}

export type AgentDefinitionInput = {
  id: string;
  name: string;
  description: string;
  routeWhen?: string | null;
  kind?: AgentKind;
  completion?: OperationalCompletion | null;
  taskQualification?: AgentTaskQualification | null;
  specialist?: AgentSpecialist;
  runner?: string | null;
  workspace: AgentWorkspace;
  workspaceRef?: string | null;
  mode: AgentMode;
  triggers: AgentTriggerKind[];
  capabilityProfile?: AgentCapabilityProfile | null;
  platformMcp?: boolean;
  ambientMemoryEnabled?: boolean;
  riskTier: AgentRiskTier;
  flow?: string | null;
  recommended?: AgentRecommended | null;
  hooks?: HooksSettings | null;
  config?: AgentConfigParam[] | null;
  memory?: AgentMemoryKind | null;
  prompt: string;
};

// Render-then-parse keeps the `.md` the single source: the caller writes the
// rendered file (test fixtures, seeds) and registration re-parses it.
export function renderAgentDefinition(input: AgentDefinitionInput): string {
  const frontmatter: Record<string, unknown> = {
    name: input.name,
    description: input.description,
    ...(input.routeWhen ? { route_when: input.routeWhen } : {}),
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.completion ? { completion: input.completion } : {}),
    ...(input.taskQualification
      ? { task_qualification: input.taskQualification }
      : {}),
    ...(input.specialist ? { specialist: input.specialist } : {}),
    ...(input.runner ? { runner: input.runner } : {}),
    workspace: input.workspace,
    ...(input.workspaceRef ? { workspace_ref: input.workspaceRef } : {}),
    mode: input.mode,
    triggers: input.triggers,
    ...(input.capabilityProfile
      ? { capability_profile: input.capabilityProfile }
      : {}),
    ...(input.platformMcp === false ? { platform_mcp: false } : {}),
    ...(input.ambientMemoryEnabled === undefined
      ? {}
      : { ambient_memory_enabled: input.ambientMemoryEnabled }),
    risk_tier: input.riskTier,
    ...(input.flow ? { flow: input.flow } : {}),
    ...(input.recommended ? { recommended: input.recommended } : {}),
    ...(input.hooks ? { hooks: input.hooks } : {}),
    ...(input.config && input.config.length > 0
      ? { config: input.config }
      : {}),
    // ADR-152: `none` is the parse default, so emitting it would add noise to
    // every rendered file. Rendering it only when enabled keeps the round trip
    // byte-stable in both directions.
    ...(input.memory && input.memory !== "none"
      ? { memory: input.memory }
      : {}),
  };

  const body = input.prompt.endsWith("\n") ? input.prompt : `${input.prompt}\n`;
  const rendered = serializeFrontmatter({ frontmatter, body });

  // Fail fast on anything that would not survive the round-trip.
  parseAgentDefinition(input.id, rendered);

  return rendered;
}
