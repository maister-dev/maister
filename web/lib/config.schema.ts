import { z } from "zod";

import {
  isMcpDistribution,
  type McpDistribution,
} from "../../runtime/mcp-distribution";
import { ACP_CONTEXT_FAILURE_REASONS } from "../../runtime/acp-context-failure";

import {
  capabilityRefIdSchema,
  SAFE_PATH_SEGMENT,
} from "@/lib/manifest-path-segments";
import { waitConditionSchema, waitSeconds } from "@/lib/waits/manifest";
import {
  classifyFlowManifestShape,
  LEGACY_STEPS_REFUSAL_MESSAGE,
} from "@/lib/flows/manifest-shape";
import { CONTEXT_REPOS_MAX } from "@/lib/context-mounts/types";
import { ADAPTER_IDS, PROVIDER_KINDS } from "@/lib/acp-runners/adapter-support";
import {
  envRefSchema,
  hasAuthorizationHeader,
  mcpEnvMapSchema,
  mcpHeaderMapSchema,
} from "@/lib/mcp/value-grammar";
import { validatePublicBranchTemplate } from "@/lib/workbench-git/public-branch-name";
import {
  findingsContractSchema,
  FINDINGS_ENGINE_MIN,
} from "@/lib/run-results/findings-contract";
import { semverGte } from "@/lib/flows/semver";
import { flowNativeContractSchema } from "@/lib/run-results/flow-native-contract";
import { flowCompletionDeclaration } from "@/lib/auto-promotion/completion-policy";
import { namedVisualEvidence } from "@/lib/media-review/visual-evidence";
import {
  transitionFailureReason,
  transitionTargetSchema,
} from "@/lib/flows/graph/transition-target";

export { TERMINAL_TRANSITION_TARGET } from "@/lib/flows/graph/transition-target";

export { capabilityRefIdSchema } from "@/lib/manifest-path-segments";

export const flowEntrySchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  version: z.string().min(1),
  runner: z.string().min(1).optional(),
  executor_override: z.never().optional(),
});

export const flowRoleSchema = z.object({
  ref: z
    .string()
    .min(1)
    .regex(/^[A-Za-z0-9._-]+$/, "role ref must match /^[A-Za-z0-9._-]+$/"),
  label: z.string().min(1).optional(),
  description: z.string().min(1).optional(),
});

export const capabilityAgentSchema = z.enum(ADAPTER_IDS);

export const capabilitySourceSchema = z.enum([
  "platform",
  "project",
  "flow-package",
  "flow",
  "git",
  "local",
  "system",
]);

export const capabilityEnforceabilitySchema = z.enum([
  "enforced",
  "instructed",
  "unsupported",
]);

export const capabilityKindSchema = z.enum([
  "mcp",
  "skill",
  "rule",
  "setting",
  "restriction",
  "tool",
  "agent_definition",
  "env_profile",
]);

const capabilityAgentsSchema = z
  .union([
    z.array(capabilityAgentSchema).min(1),
    z.partialRecord(capabilityAgentSchema, z.string().min(1)),
  ])
  .default([...ADAPTER_IDS]);

const capabilityCommonSchema = z.object({
  id: capabilityRefIdSchema,
  label: z.string().min(1).optional(),
  source: capabilitySourceSchema.default("project"),
  version: z.string().min(1).optional(),
  revision: z.string().min(1).optional(),
  agents: capabilityAgentsSchema,
  enforceability: capabilityEnforceabilitySchema.default("instructed"),
  selected_by_default: z.boolean().default(true),
});

export const mcpCapabilitySchema = capabilityCommonSchema.extend({
  kind: z.literal("mcp").default("mcp"),
  // M27/T-C4: transport. Absent ⇒ `stdio` (back-compat) — readers default via
  // `?? "stdio"`. `stdio` uses command/args/env; `sse`/`http` use
  // url/headers/bearerTokenEnv.
  // ADR-179 (D31): env/header VALUES are carried as declared under the shared
  // `literal | env:NAME` grammar — `maister.yaml` is the operator's own host
  // file, at the same trust level as `supervisor/.env`. Before the change they
  // were reduced to their NAMES here; `configuration.md` states the exposure a
  // literal accepts (it is returned by the project catalog read).
  transport: z.enum(["stdio", "sse", "http"]).optional(),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: mcpEnvMapSchema.optional(),
  url: z.string().url().optional(),
  headers: mcpHeaderMapSchema.optional(),
  bearerTokenEnv: envRefSchema.optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  enforceability: capabilityEnforceabilitySchema.default("enforced"),
});

export const skillCapabilitySchema = capabilityCommonSchema.extend({
  kind: z.literal("skill").default("skill"),
  url: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  content: z.string().min(1).optional(),
});

export const ruleCapabilitySchema = capabilityCommonSchema.extend({
  kind: z.literal("rule").default("rule"),
  path: z.string().min(1).optional(),
  content: z.string().min(1).optional(),
});

export const restrictionCapabilitySchema = capabilityCommonSchema.extend({
  kind: z.literal("restriction").default("restriction"),
  path: z.string().min(1).optional(),
  content: z.string().min(1).optional(),
  // M29 (ADR-074): machine-readable subset the mutation sensor can check
  // (`diff ∩ paths`). Free-text-only restrictions (no paths) are reported
  // `unmatchable`, never failed on. Capability config — no engine floor.
  paths: z.array(z.string().min(1)).optional(),
});

export const settingCapabilitySchema = capabilityCommonSchema.extend({
  kind: z.literal("setting").default("setting"),
  agent: capabilityAgentSchema,
  path: z.string().min(1),
  enforceability: capabilityEnforceabilitySchema.default("enforced"),
});

export const toolCapabilitySchema = capabilityCommonSchema.extend({
  kind: z.literal("tool").default("tool"),
});

export const agentDefinitionCapabilitySchema = capabilityCommonSchema.extend({
  kind: z.literal("agent_definition").default("agent_definition"),
});

export const envProfileCapabilitySchema = capabilityCommonSchema.extend({
  kind: z.literal("env_profile").default("env_profile"),
  env: z.record(z.string(), z.string()).optional(),
});

export const maisterCapabilitiesSchema = z
  .object({
    mcps: z.array(mcpCapabilitySchema).default([]),
    skills: z.array(skillCapabilitySchema).default([]),
    rules: z.array(ruleCapabilitySchema).default([]),
    restrictions: z.array(restrictionCapabilitySchema).default([]),
    settings: z.array(settingCapabilitySchema).default([]),
    tools: z.array(toolCapabilitySchema).default([]),
    agent_definitions: z.array(agentDefinitionCapabilitySchema).default([]),
    env_profiles: z.array(envProfileCapabilitySchema).default([]),
  })
  .prefault({});

// M18 (§3.4): project-level promotion defaults materialized at registration.
// SPARSE — keys are `.optional()` with no per-key `.default()`; the
// `local_merge` default is folded at the launch-time resolver
// (resolvePromotionMode), not injected here, so an absent `mode` materializes
// to NULL on projects.promotion_mode (SET/CLEAR symmetry). `remote` is parsed
// now but consumed only in Phase 3 (PR mode).
export const projectPromotionSchema = z
  .object({
    mode: z.enum(["local_merge", "rebase_merge", "pull_request"]).optional(),
    remote: z.string().min(1).optional(),
  })
  .strict();

// ADR-181 D5: validated here, at parse, so an unusable template refuses
// registration before any row is written — not first at publish time.
// SPARSE like `promotion`: absent → the column default at registration.
const publicBranchTemplateSchema = z
  .string()
  .min(1)
  .superRefine((template, ctx) => {
    try {
      validatePublicBranchTemplate(template);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

export const projectBlockSchema = z.object({
  name: z.string().min(1),
  main_branch: z.string().min(1).default("main"),
  branch_prefix: z.string().min(1).default("maister/"),
  public_branch_template: publicBranchTemplateSchema.optional(),
  task_qualification: z.enum(["legacy", "required"]).optional(),
  promotion: projectPromotionSchema.optional(),
  default_runner: z.string().min(1).optional(),
});

// A git-pinned capability package declared in `maister.yaml capability_imports[]`.
// `id` and `version` both flow into git operations / filesystem paths, so both
// use capabilityRefIdSchema (SAFE_PATH_SEGMENT + notDotRef) — validated here at
// the Zod layer and again inside systemCapabilityCachePath (R-PATH, ADR-042).
export const capabilityImportEntrySchema = z.object({
  id: capabilityRefIdSchema,
  source: z.string().min(1),
  version: capabilityRefIdSchema,
  trust: z.enum(["explicit"]).optional(),
});

// --- packages[] (ADR-088): multi-flow package import entries ---------------

const isSafeRelativeSubpath = (p: string): boolean =>
  p.length > 0 &&
  !p.startsWith("/") &&
  !p.includes("\\") &&
  p
    .split("/")
    .every(
      (seg) =>
        seg.length > 0 &&
        seg !== "." &&
        seg !== ".." &&
        SAFE_PATH_SEGMENT.test(seg),
    );

export const packageRelativePathSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    isSafeRelativeSubpath,
    "path must be a safe relative subpath (no '..', no absolute, safe segments)",
  );

// Per-package tag (e.g. "aif/v2.0.0") — "/" is ALLOWED here, unlike
// versionTagSchema. Member sub-installs receive the path-safe label
// (slashes replaced); the raw tag is used only for `git clone --branch`
// and the package row.
export const packageVersionSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(
    /^[A-Za-z0-9._+/-]+$/,
    "package version must match /^[A-Za-z0-9._+/-]+$/",
  )
  .refine(
    (v) => !v.includes("..") && !v.startsWith("/") && !v.startsWith("-"),
    "package version must not contain '..' or start with '/' or '-'",
  );

export const packageEntrySchema = z
  .object({
    id: capabilityRefIdSchema,
    source: z.string().min(1),
    version: packageVersionSchema,
    path: packageRelativePathSchema.optional(),
  })
  .strict();

export const maisterYamlV2Schema = z.object({
  schemaVersion: z.literal(2),
  project: projectBlockSchema,
  executors: z.never().optional(),
  default_executor: z.never().optional(),
  capabilities: maisterCapabilitiesSchema,
  flow_roles: z.array(flowRoleSchema).default([]),
  capability_imports: z.array(capabilityImportEntrySchema).default([]),
  packages: z.array(packageEntrySchema).default([]),
  flows: z.array(flowEntrySchema),
});

// Engine/API compatibility range a Flow package declares. Enforced (engine +
// schemaVersion) at enablement in M10; see ADR-021.
export const flowCompatSchema = z
  .object({
    engine_min: z.string().min(1).optional(),
    engine_max: z.string().min(1).optional(),
  })
  .passthrough();

// --- M12: typed artifact kinds (produces[]) — ADR-TBD --------------------
// `mutation_report` added in M29 (ADR-074): the deterministic post-condition
// evidence of an artifact_required gate with mutation assertions.
export const ARTIFACT_KINDS = [
  "diff",
  "log",
  "test_report",
  "lint_report",
  "ai_judgment",
  "human_note",
  "commit_set",
  "checkpoint",
  "preview",
  "generic_file",
  "mutation_report",
  "plan",
  "wait-result",
] as const;

// --- Flow graph v1 (`nodes[]`) — ADR-026 ---------------------------------
// Cross-reference + cycle validation lives in `loadFlowManifest`
// (`config.ts`); zod here covers shape only.

// Reserved transition target meaning "the run is done" (reaches `Review`). A
// transition (e.g. `approve`) may point here instead of a node id; the runner
// treats it as terminal. Not a node — exempt from unknown-node-id validation.
export const workspacePolicySchema = z.enum([
  "keep",
  "rewind-to-node-checkpoint",
  "fresh-attempt",
]);

// M30 (ADR-080): error codes retry_policy may auto-retry on. An ALLOW-list —
// infra-flavored, transient-by-nature codes only. PRECONDITION/CONFIG/CRASH
// and friends stay non-retryable: retrying them repeats a deterministic
// failure (or worse, replays side effects).
export const RETRYABLE_ERROR_CODES = [
  "SPAWN",
  "EXECUTOR_UNAVAILABLE",
  "CHECKPOINT",
  "ACP_PROTOCOL",
] as const;

// M30 (ADR-080): node-level auto-retry, only on ai_coding/cli nodes.
// `attempts` is the TOTAL attempt bound (1 = no retry). `workspace` is
// applied via the ADR-079 checkpoint engine BEFORE each retry; the
// rewind-to-node-checkpoint default restores the exact pre-attempt state.
// Declaring this key requires compat.engine_min >= 1.4.0 (validated in
// validateGraphManifest).
export const retryPolicySchema = z
  .object({
    attempts: z.number().int().min(1),
    on_errors: z.array(z.enum(RETRYABLE_ERROR_CODES)).min(1).optional(),
    on_reasons: z.array(z.enum(ACP_CONTEXT_FAILURE_REASONS)).min(1).optional(),
    workspace: workspacePolicySchema.default("rewind-to-node-checkpoint"),
  })
  .strict()
  .refine(
    (policy) =>
      policy.on_errors !== undefined || policy.on_reasons !== undefined,
    "retry_policy requires on_errors or on_reasons",
  );

export type RetryPolicy = z.infer<typeof retryPolicySchema>;

// ADR-080/081 share the same floor for retry_policy, session_policy and defaults.
export const POLICY_ENGINE_MIN = "1.4.0";

export function manifestSupportsPolicies(
  engineMin: string | undefined,
): boolean {
  return semverGte(engineMin ?? "", POLICY_ENGINE_MIN);
}

// M30 (ADR-081): rework session policy — whether a rework re-entry of an
// agent node RESUMES the prior attempt's ACP session (critique context
// preserved; ~$0.28 respawn when idle) or starts clean. Resolved
// highest-wins: rework-transition > node > flow defaults > engine default
// `resume` (a deliberate flip). Declaring it requires engine_min >= 1.4.0.
export const sessionPolicySchema = z.enum(["resume", "new_session"]);

export type SessionPolicy = z.infer<typeof sessionPolicySchema>;

const gateKindSchema = z.enum([
  "command_check",
  "skill_check",
  "ai_judgment",
  "artifact_required",
  "external_check",
  "human_review",
]);

// --- M16 §A: additive `external` block (only on kind: external_check) -------
// Describes a CI/external system whose verdict is reported via the M16
// operations API. Additive — NO engine bump. `staleOnNewCommit` defaults to
// true so an omitted value re-stales a passed gate when a fresh commit arrives.
const gateExternalSchema = z
  .object({
    description: z.string().min(1).optional(),
    staleOnNewCommit: z.boolean().default(true),
  })
  .strict();

const gateCalibrationSchema = z
  .object({
    confidence_min: z.number().min(0).max(1).optional(),
    allow_missing_confidence: z.boolean().optional(),
  })
  .strict();

export const gateSchema = z
  .object({
    id: z.string().min(1),
    kind: gateKindSchema,
    mode: z.enum(["blocking", "advisory"]).default("blocking"),
    command: z.string().min(1).optional(),
    prompt: z.string().min(1).optional(),
    skill: z.string().min(1).optional(),
    inputArtifacts: z.array(z.string().min(1)).optional(),
    output: z
      .object({ id: z.string().min(1), kind: z.string().min(1) })
      .passthrough()
      .optional(),
    // node ids whose rework marks this gate stale
    staleFrom: z.array(z.string().min(1)).optional(),
    external: gateExternalSchema.optional(),
    calibration: gateCalibrationSchema.optional(),
    // M29 (ADR-074): deterministic mutation assertions, valid ONLY on
    // kind: artifact_required (superRefine below). `must_not_touch` v1 accepts
    // only the literal "restrictions" — it reads the node's resolved M14
    // restriction set, never an own path list.
    must_touch: z.array(z.string().min(1)).min(1).optional(),
    must_not_touch: z.literal("restrictions").optional(),
  })
  .passthrough()
  .superRefine((gate, ctx) => {
    if (gate.external && gate.kind !== "external_check") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["external"],
        message: "`external` block is only valid on kind: external_check",
      });
    }

    if (
      gate.calibration &&
      gate.kind !== "ai_judgment" &&
      gate.kind !== "skill_check"
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["calibration"],
        message: `\`calibration\` block is only valid on kind: ai_judgment or skill_check (got: ${gate.kind})`,
      });
    }

    const hasMutationAssertions =
      gate.must_touch !== undefined || gate.must_not_touch !== undefined;

    if (hasMutationAssertions && gate.kind !== "artifact_required") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["must_touch"],
        message: `\`must_touch\`/\`must_not_touch\` are only valid on kind: artifact_required (got: ${gate.kind})`,
      });
    }

    if (gate.output?.kind === "mutation_report" && !hasMutationAssertions) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["output", "kind"],
        message:
          'gate output kind "mutation_report" requires must_touch or must_not_touch assertions',
      });
    }

    if (
      hasMutationAssertions &&
      gate.output !== undefined &&
      gate.output.kind !== "mutation_report"
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["output", "kind"],
        message: `a gate declaring must_touch/must_not_touch must declare output kind "mutation_report" (got: ${gate.output.kind})`,
      });
    }
  });

const formAnswerBindingSchema = z.strictObject({
  form: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u),
  field: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/u),
  as: z.string().regex(/^[A-Z][A-Z0-9_]{0,31}$/u),
});

export type FormAnswerBinding = z.infer<typeof formAnswerBindingSchema>;

const nodeInputSchema = z
  .object({
    form_answers: z.array(formAnswerBindingSchema).min(1).max(8).optional(),
    requires: z
      .array(
        z.union([
          z.string().min(1),
          z
            .object({
              artifact: z.string().min(1),
              kind: z.string().min(1),
              // ADR-120 (P2): auto-append the artifact body to the node's
              // rendered prompt as an XML-tag block. Typed boolean so a
              // non-boolean is a zod error (NOT silently passed through). Valid
              // only on prompt-bearing nodes (ai_coding/judge/orchestrator) —
              // enforced in validateGraphManifest (D12). Declaring it requires
              // compat.engine_min >= 2.2.0 (ARTIFACT_INLINE_ENGINE_MIN).
              inline: z.boolean().optional(),
            })
            .passthrough(),
        ]),
      )
      .optional(),
  })
  .passthrough();

// ADR-252: opt-in bounded automatic output repair policy (engine_min >= 3.18.0).
// Kept sparse: defaults (max_turns=2, on_session_unavailable=fail,
// on_exhaustion=fail) are applied at evaluation time, not injected during parse.
export const outputRepairPolicySchema = z
  .object({
    enabled: z.boolean(),
    max_turns: z.number().int().min(1).max(5).optional(),
    on_session_unavailable: z.enum(["fail", "new_session"]).optional(),
    on_exhaustion: z.enum(["fail", "on_mismatch"]).optional(),
  })
  .strict()
  .superRefine((policy, ctx) => {
    if (policy.enabled) return;
    for (const key of [
      "max_turns",
      "on_session_unavailable",
      "on_exhaustion",
    ] as const) {
      if (policy[key] !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `output repair "${key}" cannot be set when enabled is false`,
        });
      }
    }
  });

export type OutputRepairPolicy = z.infer<typeof outputRepairPolicySchema>;

// ADR-252: explicit verifiable repository-change expectation for an AI node.
export const outputChangesSchema = z
  .object({
    required: z.boolean(),
    paths: z.array(z.string().min(1)).min(1).max(32).optional(),
  })
  .strict();

export type OutputChanges = z.infer<typeof outputChangesSchema>;

export const nodeOutputSchema = z
  .object({
    produces: z
      .array(
        z
          .object({
            id: z.string().min(1),
            kind: z
              .enum(ARTIFACT_KINDS)
              .refine(
                (kind) => kind !== "wait-result",
                "wait-result is produced by the wait engine",
              ),
            schema: z.string().min(1).optional(),
            path: z.string().optional(),
            ref: z.string().optional(),
            visibility: z.enum(["internal", "shared"]).optional(),
            retention: z.enum(["run", "ephemeral"]).optional(),
            requiredFor: z.array(z.enum(["review", "merge"])).optional(),
            current: z.boolean().optional(),
            visual_evidence: namedVisualEvidence.optional(),
            // ADR-252 (engine_min >= 3.18.0): kept sparse; evaluated defaults
            // are allow_empty=true and root="workspace" (AI) / "attempt" (cli/check).
            allow_empty: z.boolean().optional(),
            required_sections: z
              .array(z.string().min(1).max(160))
              .min(1)
              .max(25)
              .optional(),
            root: z.enum(["attempt", "workspace"]).optional(),
          })
          .passthrough()
          .refine((output) => !output.visual_evidence || !!output.path?.trim(), {
            path: ["path"],
            message: "A visual evidence role requires a declared file path",
          }),
      )
      .optional(),
    // M26 (ADR-063): opt-in structured-output declaration. `schema` is a
    // relative `./path` resolved+validated as a formSchemaSchema doc at runtime
    // (resolveOutputResultSchema). `required` defaults to false at the seam.
    result: z
      .object({
        schema: z.string().min(1),
        required: z.boolean().optional(),
        // M38 (ADR-103): opt-in malformed-output rework. `retry` (reserved
        // literal) = self-target re-run; any other string = a transition outcome
        // routed via transitions[<outcome>] (∈ rework.allowedTargets). Both require
        // a `rework` block (compile-enforced). Absent = today's hard CONFIG fail.
        on_mismatch: z
          .union([z.literal("retry"), z.string().min(1)])
          .optional(),
      })
      .strict()
      .optional(),
    // ADR-252 (engine_min >= 3.18.0): bounded same-attempt output repair policy.
    repair: outputRepairPolicySchema.optional(),
    // ADR-252 (engine_min >= 3.18.0): explicit verifiable change expectation.
    changes: outputChangesSchema.optional(),
  })
  .passthrough();

export const humanDecisionSchema = z.string().min(1);

const finishHumanSchema = z
  .object({
    role: z.string().min(1).optional(),
    decisions: z.array(humanDecisionSchema).min(1),
    commentsVar: z.string().min(1).optional(),
  })
  .passthrough();

export const reworkSchema = z
  .object({
    allowedTargets: z.array(z.string().min(1)).min(1),
    workspacePolicies: z.array(workspacePolicySchema).min(1),
    maxLoops: z.number().int().positive(),
    commentsVar: z.string().min(1).optional(),
    // M30 (ADR-081): transition-level session policy — highest precedence.
    session_policy: sessionPolicySchema.optional(),
    // ADR-252 (engine_min >= 3.18.0): allow an operator at a human Gate to
    // override an explicit `new_session` policy when the target is eligible.
    allow_session_override: z.boolean().optional(),
    // ADR-118: on effective-attempt exhaustion of THIS loop node, route via
    // transitions[<onExhaustion>] (typically to a human node) INSTEAD of the
    // execution-policy A1 reworkExhaustion action. A free transition key;
    // compile validates it is ∈ this node's transitions. Engine floor 2.1.0.
    onExhaustion: z.string().min(1).optional(),
    // ADR-118: on a HUMAN node, a rework decision re-baselines each listed loop
    // node's attempt counter → a fresh maxLoops budget. Compile validates each
    // id is a reachable rework-loop node. Engine floor 2.1.0.
    resetTargets: z.array(z.string().min(1)).min(1).optional(),
  })
  .passthrough();

// --- M11c: typed per-node-type `settings` (replaces M11a opaque passthrough) ---
// ADR-031/032. Each node `type` carries a distinct, strict settings shape;
// unknown keys are rejected (M11a recorded them opaquely + WARNed). Capability-
// bearing settings (ai_coding/judge) also carry a per-class `enforcement` intent
// resolved at launch (M11c refusal boundary); enforcement defaults to `instruct`.

export const enforcementModeSchema = z.enum(["strict", "instruct", "off"]);

// Per-class enforcement INTENT. Kept SPARSE: only the classes the flow author
// explicitly set survive the parse, so the audit snapshot and run-detail panel
// never over-report intents the author never declared. The `instruct` default
// is applied at EVALUATION (evaluateNodeEnforcement) for a class declared by its
// data field with no explicit intent — NOT injected here as a per-key default
// (that would make every sparse map claim all six classes).
export const enforcementMapSchema = z
  .object({
    mcps: enforcementModeSchema.optional(),
    tools: enforcementModeSchema.optional(),
    restrictions: enforcementModeSchema.optional(),
    permissionMode: enforcementModeSchema.optional(),
    workspaceAccess: enforcementModeSchema.optional(),
    hooks: enforcementModeSchema.optional(),
  })
  .strict();

// ADR-108 (M40): the `hooks` capability class — per-tool-call guardrail rules
// enforced at the supervisor<->ACP seam. SPARSE: every key optional, no per-key
// default (the two-tier `unattended` auto-arm + the `instruct` enforcement
// default are applied at resolution/evaluation, never injected here). A node
// declaring `hooks` requires `compat.engine_min >= 1.8.0` (HOOKS_ENGINE_MIN).
export const hooksSettingsSchema = z
  .object({
    // Opt out entirely (suppresses the `unattended`-preset auto-arm for this node).
    disabled: z.boolean().optional(),
    // Liveness breaker: consecutive-identical tool-call cap before halt.
    repetition: z
      .object({ max: z.number().int().positive() })
      .strict()
      .optional(),
    // Liveness breaker: completed operations without new mutation/investigation evidence.
    noProgress: z
      .object({ maxTurns: z.number().int().positive() })
      .strict()
      .optional(),
    // Path guard: ALWAYS opt-in. `allowedPaths` is optional — a node may opt in
    // without listing paths and inherit MAISTER_HOOK_DEFAULT_WRITABLE_PATHS (else
    // the worktree root) at resolution. Non-empty when present.
    pathGuard: z
      .object({ allowedPaths: z.array(z.string().min(1)).min(1).optional() })
      .strict()
      .optional(),
  })
  .strict();

const agentToolsSchema = z
  .object({
    claude: z.array(z.string().min(1)).optional(),
    codex: z.array(z.string().min(1)).optional(),
    gemini: z.array(z.string().min(1)).optional(),
    opencode: z.array(z.string().min(1)).optional(),
    mimo: z.array(z.string().min(1)).optional(),
    agy: z.array(z.string().min(1)).optional(),
  })
  .strict();

const settingsLimitsSchema = z
  .object({
    maxDurationMinutes: z.number().positive().optional(),
    maxCostUsd: z.number().positive().optional(),
  })
  .strict();

const thinkingEffortSchema = z.enum(["low", "medium", "high"]);
const permissionModeSchema = z.enum(["ask", "allow", "deny"]);
const runnerPermissionPolicySchema = z.enum([
  "default",
  "dangerously_skip_permissions",
]);

const runnerProviderRequirementSchema = z
  .object({
    kind: z.enum(PROVIDER_KINDS),
    base_url: z.string().url().optional(),
    project_id: z.string().min(1).optional(),
    location: z.string().min(1).optional(),
    wire_api: z.enum(["responses"]).optional(),
    requires_auth_token: z.boolean().optional(),
    requires_api_key: z.boolean().optional(),
  })
  .strict();

const runnerProfileCapabilitiesSchema = z
  .object({
    mcps: z.array(z.string().min(1)).optional(),
    tools: agentToolsSchema.optional(),
    skills: z.array(z.string().min(1)).optional(),
    restrictions: z.array(z.string().min(1)).optional(),
  })
  .strict();

// M42 (ADR-114): flow-authored runner `env` values are `env:NAME` references
// only — flow.yaml is a git artifact, so secrets are never inlined; the NAME
// resolves from the supervisor environment at launch.
const runnerEnvRefSchema = z.string().regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/, {
  message:
    "runner env values must be `env:NAME` references (never literal secrets)",
});

// M42 (ADR-114): the ONE unified runner config. Reuses the existing profile
// shape and adds `effort` (thinking effort) + `env` (a passthrough NAME ->
// `env:NAME` map). Used for `runner_profiles` values, `sessions[].runner`, node
// `settings.runner`, and consensus participant/synthesizer `runner`.
export const flowRunnerConfigSchema = z
  .object({
    runner_type: z.literal("acp").default("acp"),
    capability_agent: capabilityAgentSchema,
    adapter: capabilityAgentSchema.optional(),
    model: z.string().min(1).optional(),
    model_family: z.string().min(1).optional(),
    provider: runnerProviderRequirementSchema.optional(),
    permission_policy: runnerPermissionPolicySchema.default("default"),
    effort: thinkingEffortSchema.optional(),
    env: z.record(z.string().min(1), runnerEnvRefSchema).optional(),
    capabilities: runnerProfileCapabilitiesSchema.optional(),
  })
  .strict();

// Back-compat alias — a runner profile IS the unified runner config.
export const flowRunnerProfileSchema = flowRunnerConfigSchema;

// M42 (ADR-114): a runner slot accepts a `runner_profiles` ref string OR an
// inline unified runner config object.
export const runnerSlotSchema = z.union([
  z.string().min(1),
  flowRunnerConfigSchema,
]);
export type RunnerSlot = z.infer<typeof runnerSlotSchema>;

// M42 (ADR-114): extract the `runner_profiles` ref string from a runner slot.
// An inline-object slot (the unified config form) has no profile ref and returns
// undefined — it resolves through the per-session resolver (M42 Phase 2), not the
// legacy single-runner remap path.
export function runnerSlotProfileRef(
  slot: RunnerSlot | undefined,
): string | undefined {
  return typeof slot === "string" ? slot : undefined;
}

// M42 (ADR-114): a named session key in the top-level `sessions:` map.
export const sessionNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/);

// M27/T-C6 (§3.2): a node's MCP selection is either a bare `string[]`
// (back-compat — treated as `additional`) or a `{ required?, additional? }`
// split. REQUIRED MCPs gate launch (T-C8); ADDITIONAL are best-effort. Both
// branches are validated against the project registry by the hard-gate.
const nodeMcpsSchema = z.union([
  z.array(z.string().min(1)),
  z
    .object({
      required: z.array(z.string().min(1)).optional(),
      additional: z.array(z.string().min(1)).optional(),
    })
    .strict(),
]);

export type NodeMcpsConfig = z.infer<typeof nodeMcpsSchema>;

export function normalizeNodeMcps(mcps: NodeMcpsConfig | undefined): {
  required: string[];
  additional: string[];
} {
  if (mcps === undefined) return { required: [], additional: [] };
  if (Array.isArray(mcps)) return { required: [], additional: [...mcps] };

  return { required: mcps.required ?? [], additional: mcps.additional ?? [] };
}

// Deduped union of required + additional — the full selected set for a node.
export function allNodeMcpRefs(mcps: NodeMcpsConfig | undefined): string[] {
  const { required, additional } = normalizeNodeMcps(mcps);

  return [...new Set([...required, ...additional])];
}

// ADR-157: read-only sibling-repo context mounts. `project` is a project SLUG
// resolved at launch — never an id, because a declaration travels inside
// portable flow packages that cannot know an installation's project ids.
// Available on `ai_coding`, `judge`, and `orchestrator` only: all three dispatch
// to the same ACP-session arm. `cli`/`check` are excluded by construction —
// their settings schemas are `.strict()` and simply have no such key.
export const contextRepoSchema = z
  .object({
    project: z.string().min(1),
    ref: z.string().min(1).optional(),
  })
  .strict();

export const contextReposSchema = z
  .array(contextRepoSchema)
  .max(CONTEXT_REPOS_MAX);

export const aiCodingSettingsSchema = z
  .object({
    runner_type: z.literal("acp").default("acp"),
    runner: runnerSlotSchema.optional(),
    // M34 (ADR-089): bind the node to a catalog agent — the agent's .md body
    // substitutes the inline prompt (mode=session) or materializes into
    // .claude/agents/ (mode=subagent). Requires compat.engine_min >= 1.5.0.
    // Package-qualified `<packageName>:<stem>` (ADR-106 re-key); no bare-stem
    // same-package sugar in v1.
    agent: z
      .string()
      .min(1)
      .max(192)
      .regex(/^[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)?$/)
      .optional(),
    executors: z.never().optional(),
    model: z.string().min(1).optional(),
    thinkingEffort: thinkingEffortSchema.optional(),
    productArtifacts: z.literal(true).optional(),
    mcps: nodeMcpsSchema.optional(),
    tools: agentToolsSchema.optional(),
    settingsProfile: z.string().min(1).optional(),
    workspaceAccess: z.enum(["read", "write", "none"]).optional(),
    artifactAccess: z.array(z.string().min(1)).optional(),
    permissionMode: permissionModeSchema.optional(),
    limits: settingsLimitsSchema.optional(),
    restrictions: z.array(z.string().min(1)).optional(),
    enforcement: enforcementMapSchema.optional(),
    hooks: hooksSettingsSchema.optional(),
    context_repos: contextReposSchema.optional(),
  })
  .strict();

// M37 (ADR-098): orchestrator settings inherit the full ai_coding capability
// shape (mcps/tools/restrictions/permissionMode/enforcement) plus an
// optional `delegation` block bounding the run-tree (defaults from the env
// MAISTER_MAX_ORCHESTRATOR_FANOUT / MAISTER_ORCHESTRATOR_MAX_DEPTH at runtime).
export const orchestratorSettingsSchema = aiCodingSettingsSchema
  .omit({ productArtifacts: true })
  .extend({
    delegation: z
      .object({
        max_fanout: z.number().int().positive().optional(),
        max_depth: z.number().int().positive().optional(),
        // ADR-165 (D5/D7): the per-orchestrator active-children cap. Not a
        // refusal — a child over it stays `Pending` and starts when a sibling
        // frees a slot. Requires engine_min >= 3.7.0.
        max_active_children: z.number().int().positive().optional(),
        // ADR-165 (D5/D8): REQUIRED and COMPLETE for an orchestrator node in a
        // >= 3.7.0 manifest (enforced at load, not here — the grammar itself
        // stays version-agnostic so an older document keeps parsing). All four
        // keys are required INSIDE the block: a half-declared budget is the
        // shape that silently leaves a dimension unbounded.
        budget: z
          .object({
            max_tokens: z.number().int().positive(),
            wall_clock_minutes: z.number().int().positive(),
            max_child_runs: z.number().int().positive(),
            consecutive_failures: z.number().int().positive(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const judgeSettingsSchema = z
  .object({
    // M42 (ADR-114): judge is now a runner-bearing node. `settings.model` is
    // REMOVED (it was never read at runtime); the judge resolves its runner via
    // `settings.runner` (or its `session`), falling back to the default-session
    // runner when unset.
    runner: runnerSlotSchema.optional(),
    mcps: nodeMcpsSchema.optional(),
    tools: agentToolsSchema.optional(),
    restrictions: z.array(z.string().min(1)).optional(),
    permissionMode: permissionModeSchema.optional(),
    thinkingEffort: thinkingEffortSchema.optional(),
    limits: settingsLimitsSchema.optional(),
    enforcement: enforcementMapSchema.optional(),
    hooks: hooksSettingsSchema.optional(),
    context_repos: contextReposSchema.optional(),
  })
  .strict();

export const planReviewSettingsSchema = z
  .object({
    plan_document_artifact: z.string().min(1),
    plan_review_artifact: z.string().min(1),
    comments_var: z.string().min(1),
    answers_var: z.string().min(1),
    rework_transition: z.string().min(1),
    max_decision_reworks: z.number().int().positive(),
  })
  .strict();

export type PlanReviewSettings = z.infer<typeof planReviewSettingsSchema>;

export const humanSettingsSchema = z
  .object({
    roles: z.array(z.string().min(1)).optional(),
    assignees: z.array(z.string().min(1)).optional(),
    decisions: z.array(z.string().min(1)).optional(),
    allowFurtherTracks: z.boolean().optional(),
    allowTakeover: z.boolean().optional(),
    slaHours: z.number().positive().optional(),
    stalenessHint: z.string().min(1).optional(),
    returnRequires: z.array(z.string().min(1)).optional(),
    // M17 ADR-054: flow-author-declared criticality for this HITL node.
    criticality: z.enum(["low", "medium", "high", "critical"]).optional(),
    plan_review: planReviewSettingsSchema.optional(),
  })
  .strict();

// T4: form-collection (intake) HITL node settings. Unlike humanSettingsSchema
// (decision-driven review), a form node only declares the JSON form_schema doc
// it collects against; it finishes on `transitions.success` with the submitted
// values exposed as the node's output vars. `settings` is REQUIRED on a form
// node (the form_schema is the whole point), unlike the optional settings on a
// human node.
export const formSettingsSchema = z
  .object({
    form_schema: z.string().min(1),
    form_attachment_bindings: z.record(
      z.string().min(1).max(128),
      z.strictObject({
        node: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
        output: z.string().min(1).max(128),
      }),
    ).refine((value) => Object.keys(value).length <= 16).optional(),
    roles: z.array(z.string().min(1)).optional(),
    criticality: z.enum(["low", "medium", "high", "critical"]).optional(),
  })
  .strict();

export const cliCheckSettingsSchema = z
  .object({
    command: z.string().min(1).optional(),
    timeoutMs: z.number().positive().optional(),
    environmentPolicy: z.enum(["inherit", "clean", "whitelist"]).optional(),
    inputArtifacts: z.array(z.string().min(1)).optional(),
    outputArtifacts: z.array(z.string().min(1)).optional(),
    failureClass: z.enum(["blocking", "advisory", "retryable"]).optional(),
  })
  .strict();

// M38 (ADR-103): node-level dynamic routing table. `from` selects the routing
// signal — `verdict` (a verdict-producing gate) or `output.<dot.path>` (a nested
// path into the node's validated structured output). `cases` (verdict only) are
// evaluated in order at the outcome site, first `when`-match wins, else the single
// `default`. Cross-references (case.target ∈ transitions, `when` parses,
// engine_min floor) are enforced at compile/load — see compile.ts / config.ts.
const DECIDE_OUTPUT_FROM_RE =
  /^output\.[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

const decideCaseSchema = z.union([
  z.object({ when: z.string().min(1), target: z.string().min(1) }).strict(),
  z.object({ default: z.literal(true), target: z.string().min(1) }).strict(),
]);

export const decideSchema = z
  .object({
    from: z
      .string()
      .min(1)
      .refine((s) => s === "verdict" || DECIDE_OUTPUT_FROM_RE.test(s), {
        message:
          'decide.from must be "verdict" or "output.<dot.path>" (e.g. output.triage.outcome)',
      }),
    cases: z.array(decideCaseSchema).optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    const isVerdict = d.from === "verdict";

    if (!isVerdict) {
      // `from: output.<path>` routes on the raw resolved value — no `cases` table.
      if (d.cases !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["cases"],
          message: "decide.cases is only valid for `from: verdict`",
        });
      }

      return;
    }

    // `from: verdict` requires a `cases` table with EXACTLY ONE `default`.
    const cases = d.cases ?? [];
    const defaults = cases.filter(
      (c) => (c as { default?: unknown }).default === true,
    ).length;

    if (defaults !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cases"],
        message: `decide.cases (from: verdict) must contain exactly one \`default\` case (got ${defaults})`,
      });
    }
  });

export type DecideDef = z.infer<typeof decideSchema>;

// Node ids become both keys in the `steps` template namespace and filesystem
// path segments for run artifacts. Keep the author-facing kebab/snake/dot
// convention, but reject traversal/prototype-polluting names at the shared
// manifest boundary.
export const flowNodeIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "node id must be a safe path segment")
  .refine(
    (id) => id !== "__proto__" && id !== "constructor" && id !== "prototype",
    "node id is reserved",
  );

// Fields common to every node type. `settings` is NOT here — it is typed per
// node-type member below (M11c).
const nodeCommon = {
  id: flowNodeIdSchema,
  // M38 (ADR-103): optional dynamic-routing table (any node declaring
  // output.result for `from: output`, or a verdict gate for `from: verdict`).
  decide: decideSchema.optional(),
  input: nodeInputSchema.optional(),
  output: nodeOutputSchema.optional(),
  pre_finish: z
    .object({ gates: z.array(gateSchema).optional() })
    .passthrough()
    .optional(),
  finish: z
    .object({ human: finishHumanSchema.optional() })
    .passthrough()
    .optional(),
  // decision/outcome -> target node id
  transitions: z.record(z.string(), transitionTargetSchema).optional(),
  rework: reworkSchema.optional(),
  // M19 crash-recover (ADR-034): opt-in that lets an operator Recover re-dispatch
  // this node after a crash. Session-less nodes (cli/check/judge/guard/human)
  // have no `--resume` handle, so re-running them repeats their side effects;
  // recovery is offered ONLY when the Flow author marks the node retry-safe.
  // Default false → such a crashed node is discard-only. Ignored for `ai_coding`
  // (recovered via `--resume`, not re-dispatch).
  retry_safe: z.boolean().optional(),
  // M42 (ADR-114): the named session this node joins (a key in top-level
  // `sessions:`). Neither `session` nor `settings.runner` -> implicit `default`
  // session; `settings.runner` + no `session` -> a solo session. Validated
  // against `sessions:` (and consensus-excluded) in loadFlowManifest.
  session: sessionNameSchema.optional(),
};

const aiCodingNodeSchema = z
  .object({
    ...nodeCommon,
    type: z.literal("ai_coding"),
    action: z.object({ prompt: z.string().min(1) }).passthrough(),
    settings: aiCodingSettingsSchema.optional(),
    // M30 (ADR-080): auto-retry — agent + cli nodes only.
    retry_policy: retryPolicySchema.optional(),
    // M30 (ADR-081): node-level rework session policy.
    session_policy: sessionPolicySchema.optional(),
  })
  .passthrough();

// M37 (ADR-098): a long-lived SUPERVISORY node — runs as an ACP session (like
// ai_coding) but parks on `WaitingOnChildren` while its delegated child Runs
// execute, and transitions downstream only when the agent declares the goal met.
const orchestratorNodeSchema = z
  .object({
    ...nodeCommon,
    type: z.literal("orchestrator"),
    action: z.object({ prompt: z.string().min(1) }).passthrough(),
    settings: orchestratorSettingsSchema.optional(),
  })
  .passthrough();

const consensusWorkspaceSchema = z
  .object({
    mode: z.literal("repo_read"),
  })
  .strict();

const consensusParticipantSchema = z
  .object({
    id: z.string().min(1),
    agent: z.string().min(1).optional(),
    runner: runnerSlotSchema.optional(),
    workspace: consensusWorkspaceSchema.optional(),
  })
  .strict()
  .superRefine((participant, ctx) => {
    const refs = [participant.agent, participant.runner].filter(
      (ref) => ref !== undefined,
    );

    if (refs.length !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["agent"],
        message:
          "consensus participant must declare exactly one of agent or runner",
      });
    }
  });

const consensusSynthesizerSchema = z
  .object({
    agent: z.string().min(1).optional(),
    runner: runnerSlotSchema.optional(),
  })
  .strict()
  .superRefine((synthesizer, ctx) => {
    const refs = [synthesizer.agent, synthesizer.runner].filter(
      (ref) => ref !== undefined,
    );

    if (refs.length !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["agent"],
        message:
          "consensus synthesizer must declare exactly one of agent or runner",
      });
    }
  });

const consensusRoundsSchema = z
  .object({
    mode: z.enum(["single_pass", "iterate"]).default("single_pass"),
    max: z.number().int().positive().default(1),
  })
  .strict();

const consensusNodeSchema = z
  .object({
    ...nodeCommon,
    type: z.literal("consensus"),
    prompt: z.string().min(1),
    participants: z.array(consensusParticipantSchema).min(2),
    workspace: consensusWorkspaceSchema.default({ mode: "repo_read" }),
    material_axes: z.array(z.string().min(1)).min(1),
    rounds: consensusRoundsSchema.default({ mode: "single_pass", max: 1 }),
    on_no_consensus: z.literal("escalate").default("escalate"),
    synthesizer: consensusSynthesizerSchema,
  })
  .passthrough();

const judgeNodeSchema = z
  .object({
    ...nodeCommon,
    type: z.literal("judge"),
    action: z.object({ prompt: z.string().min(1) }).passthrough(),
    settings: judgeSettingsSchema.optional(),
  })
  .passthrough();

const cliNodeSchema = z
  .object({
    ...nodeCommon,
    type: z.literal("cli"),
    action: z.object({ command: z.string().min(1) }).passthrough(),
    settings: cliCheckSettingsSchema.optional(),
    // M30 (ADR-080): auto-retry — agent + cli nodes only.
    retry_policy: retryPolicySchema.optional(),
  })
  .passthrough();

const checkNodeSchema = z
  .object({
    ...nodeCommon,
    type: z.literal("check"),
    action: z.object({ command: z.string().min(1) }).passthrough(),
    settings: cliCheckSettingsSchema.optional(),
  })
  .passthrough();

const humanNodeSchema = z
  .object({
    ...nodeCommon,
    type: z.literal("human"),
    action: z.object({}).passthrough().optional(),
    settings: humanSettingsSchema.optional(),
  })
  .passthrough();

// T4: form intake node — collects values against `settings.form_schema` and
// finishes on `transitions.success`. No `action` (it is a HITL collection node,
// like human); `settings` is required.
const formNodeSchema = z
  .object({
    ...nodeCommon,
    type: z.literal("form"),
    settings: formSettingsSchema,
  })
  .passthrough();

const waitNodeSchema = z.strictObject({
  id: flowNodeIdSchema,
  type: z.literal("wait"),
  on: waitConditionSchema,
  timeout: waitSeconds,
  transitions: z.record(z.string(), transitionTargetSchema),
  rework: reworkSchema.optional(),
  action: z.never().optional(),
  // Compatibility with callers that access fields common to all graph nodes.
  decide: z.never().optional(),
  input: z.never().optional(),
  output: z.never().optional(),
  pre_finish: z.never().optional(),
  finish: z.never().optional(),
  settings: z.never().optional(),
  session: z.never().optional(),
  retry_safe: z.never().optional(),
});

const publishNodeSchema = waitNodeSchema
  .omit({ on: true, timeout: true, type: true })
  .extend({
    type: z.literal("publish"),
    remote: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/)
      .optional(),
    pr: z.enum(["draft", "ready"]).optional(),
    transitions: z.record(z.string(), transitionTargetSchema).optional(),
  });

// Historical Run snapshots retain their original node selection and enforcement.
const storedSkillSettings = {
  skills: z.array(z.string().min(1)).optional(),
  enforcement: enforcementMapSchema
    .extend({ skills: enforcementModeSchema.optional() })
    .optional(),
};
const storedAiSettings = aiCodingSettingsSchema.extend(storedSkillSettings);
const storedJudgeSettings = judgeSettingsSchema.extend(storedSkillSettings);
const sharedNodeVariants = [
  consensusNodeSchema,
  cliNodeSchema,
  checkNodeSchema,
  humanNodeSchema,
  formNodeSchema,
  waitNodeSchema,
  publishNodeSchema,
] as const;
const nodeSchemaBase = z.discriminatedUnion("type", [
  aiCodingNodeSchema,
  orchestratorNodeSchema,
  judgeNodeSchema,
  ...sharedNodeVariants,
]);
const storedNodeSchemaBase = z.discriminatedUnion("type", [
  aiCodingNodeSchema.extend({ settings: storedAiSettings.optional() }),
  orchestratorNodeSchema.extend({
    settings: orchestratorSettingsSchema.extend(storedSkillSettings).optional(),
  }),
  judgeNodeSchema.extend({ settings: storedJudgeSettings.optional() }),
  ...sharedNodeVariants,
]);

type NodeSchemaBase = z.infer<typeof storedNodeSchemaBase>;

function omitReservedPolicyKeys(node: NodeSchemaBase): NodeSchemaBase {
  if (node.type === "ai_coding") return node;

  const { session_policy: _sessionPolicy, ...withoutSessionPolicy } =
    node as NodeSchemaBase & { session_policy?: unknown };

  if (node.type === "cli") return withoutSessionPolicy;

  const { retry_policy: _retryPolicy, ...withoutPolicyKeys } =
    withoutSessionPolicy as NodeSchemaBase & { retry_policy?: unknown };

  return withoutPolicyKeys;
}

export const nodeSchema = nodeSchemaBase.transform(
  (node): z.infer<typeof nodeSchemaBase> => omitReservedPolicyKeys(node),
);

// M22 (ADR-064): additive, runner-ignored presentation section — per-node
// canvas display options (position/size/color) keyed by node `id`, authored
// WITH the flow and shipped in the bundle. The flow-graph view reads it; dagre
// seeds any node without an entry. The engine never reads this, so the
// logic-only DSL invariant holds with no engine bump. Per-project runtime
// drag-persist deliberately does NOT live here: a pinned bundle is shared and
// immutable, so layout EDITING belongs to the flow editor on the source
// flow.yaml, not a runtime write into this section.
export const flowNodePresentationSchema = z
  .object({
    id: z.string().min(1),
    x: z.number().optional(),
    y: z.number().optional(),
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
    color: z.string().min(1).optional(),
  })
  .passthrough();

export const flowPresentationSchema = z
  .object({
    nodes: z.array(flowNodePresentationSchema).optional(),
  })
  .passthrough();

// Optional manifest `metadata` block: routing hints + provenance links. Additive
// and runner-ignored — stored verbatim in `flow_revisions.manifest`. Modeled
// (not passthrough) so the strict sub-objects reject malformed links/sources.
export const flowMetadataLinkSchema = z
  .object({
    kind: z.string().min(1).optional(),
    title: z.string().min(1),
    url: z.string().url(),
  })
  .strict();

export const flowMetadataSourceSchema = z
  .object({
    component: z.string().min(1),
    origin: z.string().min(1),
  })
  .strict();

export const flowMetadataSchema = z
  .object({
    title: z.string().min(1).optional(),
    summary: z.string().min(1).optional(),
    labels: z.array(z.string().min(1)).optional(),
    route_when: z.string().min(1).optional(),
    links: z.array(flowMetadataLinkSchema).optional(),
    sources: z.array(flowMetadataSourceSchema).optional(),
  })
  .strict();

// ADR-091: a launch-time host/runtime requirement. `probe` is a shell command
// run (bash -c, in the project repo) BEFORE any worktree/session is created; a
// non-zero exit (or timeout) refuses the launch with PRECONDITION. `hint` is
// surfaced as remediation. Additive + launch-checked (never read at compile) →
// no engine floor. Probes run with runner authority, like command_check gates,
// so only trusted flows reach this path (trustStatus is gated earlier).
export const flowRequirementSchema = z
  .object({
    name: z.string().min(1),
    probe: z.string().min(1),
    hint: z.string().min(1).optional(),
  })
  .strict();

export type FlowRequirement = z.infer<typeof flowRequirementSchema>;

const graphOnlyManifestInputSchema = z.unknown().superRefine((value, ctx) => {
  const shape = classifyFlowManifestShape(value);

  if (shape !== "legacy_steps" && shape !== "mixed") return;

  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message: LEGACY_STEPS_REFUSAL_MESSAGE,
    fatal: true,
  });
});

// ADR-165 floor: the flow-level `result.export` key, the package-level
// `result_profiles` block, and the orchestrator node's LIVE delegation bounds
// (`max_active_children` + the required `budget`) require this
// `compat.engine_min`. It lives beside the grammar it gates so the server
// loader (config.ts) and the client-side authoring validators
// (flows/artifact-validate.ts) share one literal.
export const RAH_ENGINE_MIN = "3.7.0";

/** Declared plain-workspace result execution is distinct from native findings. */
export const COMPANY_EXECUTION_ENGINE_MIN = "3.12.0";
export const companyFlowExecutionSchema = z
  .object({ workspace: z.literal("none"), completion: z.literal("result") })
  .strict();

// A `result_profiles` entry name. It is a body-controlled identifier at
// delegation time (`resultProfile`), resolved through an allow-list — so it is
// validated at the SINK's invariant here, not merely as a non-empty string.
export const resultProfileNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[A-Za-z0-9._-]+$/,
    "result profile name must match /^[A-Za-z0-9._-]{1,64}$/",
  );

// A package-root schema document reference: `./schemas/<name>.json` and
// nothing else. `ROOT_SCHEMA_PATTERN` (flows/editor/reference-sources.ts) is
// the same shape; this is its schema-side twin, kept here so the manifest
// parser has no import into the editor layer. A normalizer is not a validator
// (patch 2026-06-08-13.05) — the `..`-free namespace predicate is the point.
export const packageRootSchemaRefSchema = z
  .string()
  .min(1)
  .regex(
    /^\.\/schemas\/[^/]+\.json$/,
    "schema must be a package-root document of the form ./schemas/<name>.json",
  );

export const flowYamlV1Schema = graphOnlyManifestInputSchema.pipe(
  z
    .object({
      schemaVersion: z.literal(1),
      name: z.string().min(1),
      metadata: flowMetadataSchema.optional(),
      ambient_memory_enabled: z.boolean().optional(),
      recommended_executor: z.never().optional(),
      runner_profiles: z
        .record(capabilityRefIdSchema, flowRunnerProfileSchema)
        .optional(),
      // M42 (ADR-114): named, runner-bearing sessions. A node joins one via
      // `session: <name>`; the session `runner` is a profile-ref or inline unified
      // runner config. Undefined-ref / consensus-excluded / engine-floor checks
      // run in loadFlowManifest (config.ts). Requires compat.engine_min >= 2.0.0.
      sessions: z
        .record(
          sessionNameSchema,
          z.object({ runner: runnerSlotSchema }).strict(),
        )
        .optional(),
      setup: z.string().min(1).optional(),
      // Package contract (M10): recorded + displayed as opaque metadata; only
      // `compat` and `schemaVersion` are enforced today. Semantic validation of
      // capabilities/gates/artifacts/external_ops lands with M11+ (see ADR-021).
      compat: flowCompatSchema.optional(),
      execution: companyFlowExecutionSchema.optional(),
      capabilities: z.array(z.string().min(1)).optional(),
      gates: z.array(z.string().min(1)).optional(),
      artifacts: z.array(z.string().min(1)).optional(),
      external_ops: z.array(z.string().min(1)).optional(),
      // M27/T-C6 (ADR-070): package-level REQUIRED MCP declaration — capability
      // ref ids the flow package needs. The hard-gate rejects unknown refs
      // (CONFIG); launch refuses a required MCP that cannot materialize (T-C8).
      mcps: z.array(z.string().min(1)).optional(),
      // M15: flow-level calibration default, folded into each ai_judgment/skill_check
      // gate's effective calibration at compile time.
      verdict_calibration: z
        .object({ confidence_min: z.number().min(0).max(1).optional() })
        .strict()
        .optional(),
      // M30 (ADR-081) + ADR-252: flow-level defaults. Lowest declared
      // precedence (above engine defaults only).
      defaults: z
        .object({
          session_policy: sessionPolicySchema.optional(),
          output_repair: outputRepairPolicySchema.optional(),
        })
        .strict()
        .optional(),
      nodes: z.array(nodeSchema).min(1),
      autonomous_completion: flowCompletionDeclaration.optional(),
      // ADR-165: the flow's PUBLIC run result — the schema and the producer set
      // an orchestrator reads through `run_collect`, and the fact that lets the
      // run finish without a human review step. Flow-level, like `reentry`, so
      // the engine floor and the cross-reference checks are gated on the
      // MANIFEST in validateGraphManifest (config.ts) rather than per node.
      result: z
        .object({
          export: z
            .object({
              schema: packageRootSchemaRefSchema,
              native_contract: flowNativeContractSchema.optional(),
              from: z.array(z.string().min(1)).min(1),
              required: z.boolean().default(true),
            })
            .strict(),
        })
        .strict()
        .optional(),
      // ADR-160: the node an operator's rework claim re-enters the graph at.
      // Compile-time only — never persisted to a DB column, so the SET/CLEAR
      // symmetry rule does not apply. Cross-referenced against `nodes` and
      // engine-gated in validateGraphManifest (flow-level, not per-node).
      reentry: z.string().min(1).optional(),
      // Additive presentation metadata (ADR-064); runner/engine never reads it.
      presentation: flowPresentationSchema.optional(),
      // ADR-091: launch-time host/runtime requirements (e.g. an external CLI the
      // flow shells out to). Probed before worktree/session creation; additive +
      // launch-checked (never read at compile) → no engine floor.
      requirements: z.array(flowRequirementSchema).optional(),
    })
    .passthrough()
    .superRefine((manifest, ctx) => {
      const completion = manifest.autonomous_completion;

      for (const [index, node] of manifest.nodes.entries()) {
        for (const [outcome, target] of Object.entries(
          node.transitions ?? {},
        )) {
          const reason = transitionFailureReason(target);

          if (
            reason &&
            (!completion?.failure_reasons?.includes(reason) ||
              (reason === "wait_timeout" &&
                (node.type !== "wait" || outcome !== "timeout")) ||
              (reason === "rework_exhausted" &&
                outcome !== node.rework?.onExhaustion))
          )
            ctx.addIssue({
              code: "custom",
              path: ["nodes", index, "transitions", outcome],
              message:
                "Classified failure requires a matching declared timeout or rework exhaustion",
            });
        }
      }

      if (completion) {
        const nodes = new Map(manifest.nodes.map((node) => [node.id, node]));
        const ci = nodes.get(completion.ci);
        const findGate = ({ node, gate }: { node: string; gate: string }) =>
          nodes
            .get(node)
            ?.pre_finish?.gates?.find(
              (candidate) =>
                candidate.id === gate && candidate.mode === "blocking",
            );

        if (manifest.execution || ci?.type !== "wait" || ci.on.kind !== "ci")
          ctx.addIssue({
            code: "custom",
            path: ["autonomous_completion", "ci"],
            message: "Completion requires a project CI wait node",
          });
        else if (ci.on.transport === "push" && !ci.on.provider_issuer)
          ctx.addIssue({
            code: "custom",
            path: ["autonomous_completion", "ci"],
            message: "Completion using push CI requires provider_issuer",
          });
        if (completion.gates.some((reference) => !findGate(reference)))
          ctx.addIssue({
            code: "custom",
            path: ["autonomous_completion", "gates"],
            message: "Each completion gate must name a declared blocking gate",
          });
        if (findGate(completion.review)?.kind !== "ai_judgment")
          ctx.addIssue({
            code: "custom",
            path: ["autonomous_completion", "review"],
            message: "Completion review must name a blocking AI judgment gate",
          });
      }
      if (manifest.execution === undefined) return;
      if (
        !semverGte(
          manifest.compat?.engine_min ?? "",
          COMPANY_EXECUTION_ENGINE_MIN,
        )
      )
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["compat", "engine_min"],
          message: `Plain-workspace result execution requires compat.engine_min >= ${COMPANY_EXECUTION_ENGINE_MIN}`,
        });
      if (manifest.result?.export.required !== true)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["result", "export"],
          message:
            "Plain-workspace result execution requires a mandatory result export",
        });
      if (
        manifest.setup !== undefined ||
        (manifest.requirements?.length ?? 0) > 0
      )
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [manifest.setup !== undefined ? "setup" : "requirements"],
          message:
            "Plain-workspace result execution does not support setup or shell probes",
        });
      if ((manifest.mcps?.length ?? 0) > 0)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["mcps"],
          message:
            "Plain-workspace result execution uses reviewed native company tools, not project MCP references",
        });
      for (const [index, node] of manifest.nodes.entries()) {
        if (
          node.type !== "ai_coding" &&
          node.type !== "orchestrator" &&
          node.type !== "human" &&
          node.type !== "form"
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["nodes", index, "type"],
            message:
              "Plain-workspace result execution supports ai_coding, orchestrator, human and form nodes",
          });
          continue;
        }
        for (const [artifactIndex, artifact] of (
          node.output?.produces ?? []
        ).entries()) {
          if (artifact.kind === "diff" || artifact.kind === "commit_set")
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [
                "nodes",
                index,
                "output",
                "produces",
                artifactIndex,
                "kind",
              ],
              message:
                "Plain-workspace result execution cannot produce repository diff or commit-set artifacts",
            });
        }
        if (node.type === "human" && node.settings?.plan_review !== undefined)
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["nodes", index, "settings", "plan_review"],
            message:
              "Plain-workspace result execution does not support repository plan review",
          });
        if (
          (node.type === "ai_coding" || node.type === "orchestrator") &&
          node.finish?.human !== undefined
        )
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["nodes", index, "finish", "human"],
            message:
              "Plain-workspace result execution requires an explicit human node for review",
          });
        if ((node.pre_finish?.gates?.length ?? 0) > 0)
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["nodes", index, "pre_finish", "gates"],
            message:
              "Plain-workspace result execution uses explicit human/form nodes and required result validation instead of pre-finish gates",
          });
        if (
          node.type === "ai_coding" &&
          node.retry_policy !== undefined &&
          node.retry_policy.workspace !== "keep"
        )
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["nodes", index, "retry_policy", "workspace"],
            message:
              "Plain-workspace result execution requires an explicit keep workspace policy for retry",
          });
        if (node.rework?.workspacePolicies.some((policy) => policy !== "keep"))
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["nodes", index, "rework", "workspacePolicies"],
            message:
              "Plain-workspace result execution requires keep workspace policies for rework",
          });
        if (
          node.type === "human" &&
          (node.settings?.allowTakeover === true ||
            node.settings?.allowFurtherTracks === true)
        )
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["nodes", index, "settings"],
            message:
              "Plain-workspace result execution does not support repository takeover or further tracks",
          });
        if (node.type !== "ai_coding" && node.type !== "orchestrator") continue;
        // The same execution constraint applies to retained revisions.
        const settings: AiCodingSettings | undefined = node.settings;
        const unsupported = (
          [
            "mcps",
            "skills",
            "restrictions",
            "tools",
            "settingsProfile",
            "artifactAccess",
            "enforcement",
            "hooks",
          ] as const
        ).filter((key) => settings?.[key] !== undefined);

        if (
          unsupported.length > 0 ||
          settings?.permissionMode === "allow" ||
          settings?.permissionMode === "deny"
        )
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["nodes", index, "settings"],
            message:
              "Plain-workspace result execution uses server-owned MCP-only enforcement; project capability selections and permission overrides are unsupported",
          });
        if ((node.settings?.context_repos?.length ?? 0) > 0)
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["nodes", index, "settings", "context_repos"],
            message:
              "Plain-workspace result execution cannot mount repository context",
          });
        if (node.settings?.workspaceAccess === "write")
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["nodes", index, "settings", "workspaceAccess"],
            message:
              "Plain-workspace result execution cannot grant writable workspace access",
          });
      }
    }),
);

// safeExtend preserves the graph-level refinements for retained revisions.
export const storedFlowYamlV1Schema = graphOnlyManifestInputSchema.pipe(
  flowYamlV1Schema.out.safeExtend({
    nodes: z
      .array(storedNodeSchemaBase.transform(omitReservedPolicyKeys))
      .min(1),
  }),
);

// M26 (ADR-063): the grammar gains a nested `object` type with recursive
// `fields`, so a structured node output can declare a tree. Recursion needs an
// explicit element type for `z.lazy`; all prior flat types are unchanged.
// ADR-162: `json` (any JSON value) and a nameless recursive `items` element
// declaration for `array` join the same grammar. Both require
// `compat.engine_min >= 3.6.0`, enforced where a manifest meets the document
// (package install + Studio lifecycle validation) — the grammar itself stays
// version-agnostic so an older document keeps parsing.
// ADR-162 floor: `output.result` on an `orchestrator`/`consensus` node, and a
// referenced form-schema document using the `json` field type or typed array
// `items`, require this `compat.engine_min`. It lives beside the grammar it
// gates so the server loader (config.ts) and the client-side authoring
// validators (flows/artifact-validate.ts) share one literal.
export const OUTPUT_COORDINATOR_ENGINE_MIN = "3.6.0";

const FORM_FIELD_TYPES = [
  "string",
  "number",
  "boolean",
  "enum",
  "array",
  "object",
  "json",
] as const;

type FormFieldType = (typeof FORM_FIELD_TYPES)[number];

type FormItemsShape = {
  type: FormFieldType;
  options?: string[];
  fields?: FormFieldShape[];
  items?: FormItemsShape;
};

type FormFieldShape = {
  name: string;
  label?: string;
  type: FormFieldType;
  required?: boolean;
  default?: unknown;
  options?: string[];
  fields?: FormFieldShape[];
  items?: FormItemsShape;
};

const formFieldSchema: z.ZodType<FormFieldShape> = z.lazy(() =>
  z
    .object({
      name: z.string().min(1),
      label: z.string().min(1).optional(),
      type: z.enum(FORM_FIELD_TYPES),
      required: z.boolean().optional(),
      default: z.unknown().optional(),
      options: z.array(z.string()).optional(),
      fields: z.array(formFieldSchema).optional(),
      items: formItemsSchema.optional(),
    })
    .passthrough(),
);

// An array element declaration: same shape as a field minus the authoring-only
// keys (`name`/`label`/`required`/`default`) — an element has no name and is
// never optional.
const formItemsSchema: z.ZodType<FormItemsShape> = z.lazy(() =>
  z
    .object({
      type: z.enum(FORM_FIELD_TYPES),
      options: z.array(z.string()).optional(),
      fields: z.array(formFieldSchema).optional(),
      items: formItemsSchema.optional(),
    })
    .passthrough(),
);

export const formSchemaSchema = z
  .object({
    schemaVersion: z.number().int().positive(),
    fields: z.array(formFieldSchema),
  })
  .passthrough();

export type MaisterYamlV2 = z.infer<typeof maisterYamlV2Schema>;
export type FlowEntry = z.infer<typeof flowEntrySchema>;
export type FlowRunnerProfile = z.infer<typeof flowRunnerProfileSchema>;
export type FlowRunnerConfig = z.infer<typeof flowRunnerConfigSchema>;
export type CapabilityImportEntry = z.infer<typeof capabilityImportEntrySchema>;
export type CapabilityAgent = z.infer<typeof capabilityAgentSchema>;
export type CapabilitySource = z.infer<typeof capabilitySourceSchema>;
export type CapabilityKind = z.infer<typeof capabilityKindSchema>;
export type CapabilityEnforceability = z.infer<
  typeof capabilityEnforceabilitySchema
>;
export type McpCapabilityConfig = z.infer<typeof mcpCapabilitySchema>;
export type SkillCapabilityConfig = z.infer<typeof skillCapabilitySchema>;
export type RuleCapabilityConfig = z.infer<typeof ruleCapabilitySchema>;
export type RestrictionCapabilityConfig = z.infer<
  typeof restrictionCapabilitySchema
>;
export type SettingCapabilityConfig = z.infer<typeof settingCapabilitySchema>;
export type ToolCapabilityConfig = z.infer<typeof toolCapabilitySchema>;
export type AgentDefinitionCapabilityConfig = z.infer<
  typeof agentDefinitionCapabilitySchema
>;
export type EnvProfileCapabilityConfig = z.infer<
  typeof envProfileCapabilitySchema
>;
export type MaisterCapabilitiesConfig = z.infer<
  typeof maisterCapabilitiesSchema
>;
export type FlowYamlV1 = z.infer<typeof flowYamlV1Schema>;
export type FlowMetadata = z.infer<typeof flowMetadataSchema>;
export type FlowPresentation = z.infer<typeof flowPresentationSchema>;
export type FlowNodePresentation = z.infer<typeof flowNodePresentationSchema>;
export type FlowCompat = z.infer<typeof flowCompatSchema>;
export type FormSchema = z.infer<typeof formSchemaSchema>;
export type FormFieldItems = z.infer<typeof formItemsSchema>;
export type NodeDef = z.infer<typeof nodeSchema>;
export type GateDef = z.infer<typeof gateSchema>;
export type WorkspacePolicy = z.infer<typeof workspacePolicySchema>;
export type HumanDecision = z.infer<typeof humanDecisionSchema>;
export type EnforcementMode = z.infer<typeof enforcementModeSchema>;
export type EnforcementMap = z.infer<typeof enforcementMapSchema>;
export type HooksSettings = z.infer<typeof hooksSettingsSchema>;
export type AiCodingSettings = z.infer<typeof storedAiSettings>;
export type JudgeSettings = z.infer<typeof storedJudgeSettings>;
export type HumanSettings = z.infer<typeof humanSettingsSchema>;
export type FormSettings = z.infer<typeof formSettingsSchema>;
export type CliCheckSettings = z.infer<typeof cliCheckSettingsSchema>;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];
export type NodeOutput = z.infer<typeof nodeOutputSchema>;

// --- maister-package.yaml v1 (ADR-088) -------------------------------------
// Multi-flow package manifest at the package root. Importable anywhere (no
// server-only) — the fs-reading loader lives in web/lib/packages/manifest.ts.

export const packageManifestEntrySchema = z
  .object({
    id: capabilityRefIdSchema,
    path: packageRelativePathSchema,
  })
  .strict();

export const packageManifestMcpSchema = z
  .object({
    id: capabilityRefIdSchema,
    scope: z.enum(["package", "project"]).optional(),
    distribution: z.custom<McpDistribution>(isMcpDistribution).optional(),
    // ADR-132 (D3): all three impl fields are optional — an entry with NEITHER
    // command NOR url NOR transport is a REQUIREMENT (a needed ref, no impl).
    transport: z.enum(["stdio", "http"]).optional(),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    url: z.string().min(1).optional(),
    // ADR-179 (D4/D27): the legacy `string[]` of `env:NAME` stays accepted and
    // is normalized to `{ NAME: "env:NAME" }` at LOAD, so `attach.ts` and
    // Studio see ONE shape (`loadMaisterPackageManifest`). The union is kept
    // here rather than a `.transform` so the zod OUTPUT type stays honest about
    // what a manifest file may contain. Names are now case-insensitive under
    // the shared grammar — a relaxation of the old uppercase-only rule.
    env: z.union([z.array(envRefSchema), mcpEnvMapSchema]).optional(),
    headers: mcpHeaderMapSchema.optional(),
    bearerTokenEnv: envRefSchema.optional(),
    description: z.string().min(1).optional(),
    // ADR-132 (D3): optional hint pre-selecting a platform server to match this
    // requirement in the project MCP hub match dialog.
    recommendedPlatformServerId: capabilityRefIdSchema.optional(),
  })
  .strict()
  .superRefine((mcp, ctx) => {
    if (
      mcp.distribution &&
      (mcp.transport !== "stdio" || mcp.command !== mcp.distribution.executable)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["distribution"],
        message:
          "A reviewed npm distribution requires stdio and its declared executable as command",
      });
    }
    const hasImplementation =
      mcp.command !== undefined ||
      mcp.url !== undefined ||
      mcp.transport !== undefined;

    // Requirement-only: id (+ env/description/recommendedPlatformServerId). No
    // transport-specific fields — `args` without a command/transport is invalid.
    if (!hasImplementation) {
      if (mcp.args !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["args"],
          message:
            "`args` requires a transport/command (template), not a requirement-only entry",
        });
      }

      if (mcp.headers !== undefined || mcp.bearerTokenEnv !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [mcp.headers !== undefined ? "headers" : "bearerTokenEnv"],
          message:
            "`headers`/`bearerTokenEnv` require a transport (template), not a requirement-only entry",
        });
      }

      return;
    }

    // ADR-179: `bearerTokenEnv` is http-only and is the ONE source of truth for
    // the Authorization header, so it cannot coexist with a declared row.
    if (mcp.transport === "stdio") {
      for (const field of ["headers", "bearerTokenEnv"] as const) {
        if (mcp[field] === undefined) continue;
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `\`${field}\` is only valid on transport: http`,
        });
      }
    } else if (
      mcp.bearerTokenEnv !== undefined &&
      hasAuthorizationHeader(mcp.headers)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["bearerTokenEnv"],
        message:
          "bearerTokenEnv and an Authorization header row must not both be set",
      });
    }

    // Template: transport is required and drives command/url validation.
    if (mcp.transport === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["transport"],
        message: "an mcp template with `command`/`url` requires `transport`",
      });

      return;
    }

    if (mcp.transport === "stdio") {
      if (!mcp.command) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["command"],
          message: "stdio mcp template requires `command`",
        });
      }
      if (mcp.url !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["url"],
          message: "`url` is only valid on transport: http",
        });
      }
    } else {
      if (!mcp.url) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["url"],
          message: "http mcp template requires `url`",
        });
      }
      if (mcp.command !== undefined || mcp.args !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["command"],
          message: "`command`/`args` are only valid on transport: stdio",
        });
      }
    }
  });

export const packageManifestRestrictionSchema = z
  .object({
    id: capabilityRefIdSchema,
    paths: z.array(z.string().min(1)).min(1),
  })
  .strict();

function addDuplicateIdIssues(
  ctx: z.RefinementCtx,
  section: string,
  entries: ReadonlyArray<{ id: string }>,
): void {
  const seen = new Set<string>();

  for (const entry of entries) {
    if (seen.has(entry.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [section],
        message: `duplicate ${section} id "${entry.id}"`,
      });
    }
    seen.add(entry.id);
  }
}

export const maisterPackageManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    delivery: z
      .object({
        version: z.literal(1),
        shareSkills: z.boolean().default(true),
      })
      .strict()
      .optional(),
    name: capabilityRefIdSchema,
    compat: flowCompatSchema.optional(),
    metadata: flowMetadataSchema.optional(),
    // A package may ship zero flows (capability/agent-only, or a fresh in-Studio
    // draft) — empty is valid (ADR-105/M39). Other entry arrays already default.
    flows: z.array(packageManifestEntrySchema).default([]),
    capabilities: z.array(packageManifestEntrySchema).default([]),
    mcps: z.array(packageManifestMcpSchema).default([]),
    restrictions: z.array(packageManifestRestrictionSchema).default([]),
    // Package-sourced Evaluation Methods (M46, ADR-143). Optional and
    // default-empty: a package that predates the entity parses unchanged, and an
    // engine that knows the entity treats older packages as `evaluationMethods:
    // []`. Each entry points at `<path>/evaluation-method.yaml` + referenced
    // prompt/schema assets; content is INERT until trusted + compatible.
    evaluationMethods: z.array(packageManifestEntrySchema).default([]),
    // ADR-165 (D4): NAMED public result contracts for delegated AGENT children.
    // `run_delegate` / `run_plan` select one by NAME; the name is resolved
    // through this map on the PARENT run's pinned revision, so it is never a
    // path. Sparse and optional — a package that predates the entity parses
    // unchanged and its member revisions get a NULL `result_profiles`.
    result_profiles: z
      .record(
        resultProfileNameSchema,
        z
          .object({
            schema: packageRootSchemaRefSchema,
            native_contract: findingsContractSchema.optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    if (
      Object.values(manifest.result_profiles ?? {}).some(
        (profile) => profile.native_contract !== undefined,
      ) &&
      !semverGte(manifest.compat?.engine_min ?? "", FINDINGS_ENGINE_MIN)
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["compat", "engine_min"],
        message: `Native findings profiles require compat.engine_min >= ${FINDINGS_ENGINE_MIN}`,
      });
    addDuplicateIdIssues(ctx, "flows", manifest.flows);
    addDuplicateIdIssues(ctx, "capabilities", manifest.capabilities);
    addDuplicateIdIssues(ctx, "mcps", manifest.mcps);
    addDuplicateIdIssues(ctx, "restrictions", manifest.restrictions);
    addDuplicateIdIssues(ctx, "evaluationMethods", manifest.evaluationMethods);

    const flowIds = new Set(manifest.flows.map((f) => f.id));

    for (const cap of manifest.capabilities) {
      if (flowIds.has(cap.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["capabilities"],
          message: `capability id "${cap.id}" collides with a flow id`,
        });
      }
    }
  });

export type MaisterPackageManifest = z.infer<
  typeof maisterPackageManifestSchema
>;
