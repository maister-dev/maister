import type { WorkspaceFileRoot } from "./workspace-file-root";
import type { ProgressState } from "./guardrail-progress";
import type { SessionCreateQuiescence } from "../../runtime/session-create-quiescence";
import type { SessionCreateFailure } from "../../runtime/session-create-failure";
import type { HostProcessContext } from "./session-process-context";
import type { SessionContentReference } from "./runtime-events";

import { z } from "zod";
import {
  parseIsolationRetirement,
  type IsolationRetirement,
} from "../../runtime/execution-isolation";

import {
  isMcpDistribution,
  type McpDistribution,
} from "../../runtime/mcp-distribution";
import { WORKSPACE_FILE_REF_MAX_LENGTH } from "../../runtime/repository-path";
import { COMMAND_KINDS } from "../../runtime/command-kinds";
import { CLAUDE_NATIVE_MODES } from "../../runtime/claude-native-permissions";
import { packageSkillAlias } from "../../runtime/package-names";
import { ADDRESSED_PACKAGE_SKILL_SLUG } from "../../runtime/package-skill-tree";
import { WORKSPACE_INPUT_MAX_FILES } from "../../runtime/workspace-input-policy";
import { MAX_ATTESTED_RUNNER_PROFILES } from "../../runtime/runner-smoke-profile";
import { ConversationSmokeV1Schema } from "../../runtime/conversation-smoke";
import {
  ConversationSessionSchema,
  type ConversationSession,
} from "../../runtime/conversation-session";

import { AttestedRunnerProfileSchema } from "./adapter-smoke-cache";
import { NEW_WORK_REFUSALS, type OutboxLimit } from "./host-runtime-errors";
import { RuntimeEventSequenceSchema } from "./runtime-events";

export const EXECUTOR_AGENTS = [
  "claude",
  "codex",
  "gemini",
  "opencode",
  "mimo",
  "agy",
] as const;

export const ExecutorAgentSchema = z.enum(EXECUTOR_AGENTS);

// A bare `.` / `..` is made of allowed characters but names the directory
// itself or its parent, so it must never reach a path join as an id.
const SAFE_PATH_SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

function safeSegmentMessage(field: string): string {
  return `${field} must match /${SAFE_PATH_SEGMENT.source}/`;
}

export const ExecutorSchema = z
  .object({
    agent: ExecutorAgentSchema,
    model: z.string().min(1),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();

const envNameSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be an environment variable name");

const runnerEnvValueSchema = z
  .string()
  .refine(
    (value) => !value.includes("\0"),
    "env value must not contain null byte",
  )
  .refine(
    (value) =>
      !value.startsWith("env:") || /^env:[A-Za-z_][A-Za-z0-9_]*$/.test(value),
    "env ref value must be env:NAME",
  );

// A value that must be a reference, never a literal (ADR-179 bearerTokenEnv).
const envRefSchema = z
  .string()
  .regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/, "must be an env:NAME reference");

// Adoption paths (the workspace path, `repoPath`, and every context-mount
// path) are shape-validated only here: the workspace registry owns the D7
// rule tokens (`relative_path`, `parent_segment`, …) so a refusal always
// names its rule.
const adoptPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((p) => !p.includes("\0"), "path must not contain null byte");

const RuntimeObjectOutputBindingSchema = z
  .object({
    objectId: z.string().guid(),
    kind: z.enum([
      "session_log",
      "raw_transcript",
      "cost_diagnostic",
      "checkpoint",
      "attachment",
      "capability_profile",
      "agent_memory_snapshot",
      "node_result",
      "evidence",
      "generated_artifact",
      "plan_review",
      "diagnostic",
    ]),
    logicalName: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "logicalName must be a basename"),
    mimeType: z.string().min(1).max(255),
    generation: z.number().int().min(1),
    retentionClass: z.enum(["run", "delivery", "ephemeral"]),
    expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
    envName: z.enum([
      "MAISTER_OUTPUT_FILE",
      "MAISTER_PLAN_DOCUMENT_FILE",
      "MAISTER_PLAN_REVIEW_FILE",
    ]),
  })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.retentionClass === "ephemeral") !== Boolean(value.expiresAt)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["expiresAt"],
        message:
          "expiresAt must be present exactly for ephemeral runtime objects",
      });
    }
  });

export type RuntimeObjectOutputBinding = z.infer<
  typeof RuntimeObjectOutputBindingSchema
>;

export const RunnerProviderSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("anthropic") }).strict(),
  z
    .object({
      kind: z.literal("anthropic_compatible"),
      baseUrl: z.string().url().optional(),
      authTokenEnv: envNameSchema.optional(),
    })
    .strict(),
  z.object({ kind: z.literal("openai") }).strict(),
  z
    .object({
      kind: z.literal("openai_compatible"),
      baseUrl: z.string().url().optional(),
      apiKeyEnv: envNameSchema.optional(),
      wireApi: z.literal("responses").optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("google_gemini"),
      apiKeyEnv: envNameSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("google_vertex"),
      projectId: z.string().min(1).optional(),
      location: z.string().min(1).optional(),
      apiKeyEnv: envNameSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("google_gateway"),
      baseUrl: z.string().url().optional(),
      apiKeyEnv: envNameSchema.optional(),
    })
    .strict(),
  z.object({ kind: z.literal("agent_native") }).strict(),
]);

export const RunnerLaunchSchema = z
  .object({
    version: z.literal(1),
    runnerId: z.string().min(1).max(128).regex(SAFE_PATH_SEGMENT),
    adapter: ExecutorAgentSchema,
    capabilityAgent: ExecutorAgentSchema,
    model: z.string().min(1),
    provider: RunnerProviderSchema,
    permissionPolicy: z.enum(["default", "dangerously_skip_permissions"]),
    env: z.record(envNameSchema, runnerEnvValueSchema).optional(),
  })
  .strict();

const launchArgSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((v) => !v.includes("\0"), "launch arg must not contain null byte");

const SERVER_DERIVED_RUNTIME_ENV_NAMES = new Set([
  "MAISTER_CAPABILITY_PROFILE_PATH",
  "MAISTER_CAPABILITY_INSTRUCTIONS_PATH",
  "MAISTER_OUTPUT_FILE",
  "MAISTER_PLAN_DOCUMENT_FILE",
  "MAISTER_PLAN_REVIEW_FILE",
]);

export const AdapterLaunchSchema = z
  .object({
    env: z.record(z.string().min(1), z.string()).optional(),
    preArgs: z.array(launchArgSchema).max(32).optional(),
    postArgs: z.array(launchArgSchema).max(32).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const name of Object.keys(value.env ?? {})) {
      if (!SERVER_DERIVED_RUNTIME_ENV_NAMES.has(name)) continue;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${name} is server-derived from an opaque runtime object`,
        path: ["env", name],
      });
    }
  });

// ADR-179: MCP values are whole-value `literal | env:NAME`, the same grammar
// runner env values already use — so `mcpValueSchema` is an alias, not a twin.
export const mcpValueSchema = runnerEnvValueSchema;

const mcpEnvNameSchema = envNameSchema.max(256);

// RFC 7230 token. A header name that is not a token cannot be put on the wire.
const mcpHeaderNameSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, "must be an RFC 7230 header token");

// RFC 7230 field-value alphabet, applied to a LITERAL header value so a CR/LF
// injection is refused here rather than discovered as a runtime fetch failure.
// A reference is exempt: its value is only known after resolution, which no
// write-time check can predict.
const mcpHeaderValueSchema = mcpValueSchema.refine(
  (value) =>
    value.startsWith("env:") || /^[\t\x20-\x7e\x80-\xff]*$/.test(value),
  "header value must not contain CR, LF, or another control character",
);

const mcpEnvMapSchema = z
  .record(mcpEnvNameSchema, mcpValueSchema)
  .refine((m) => Object.keys(m).length <= 64, "at most 64 env entries");

const mcpHeaderMapSchema = z
  .record(mcpHeaderNameSchema, mcpHeaderValueSchema)
  .refine((m) => Object.keys(m).length <= 64, "at most 64 header entries");

function hasAuthorizationHeader(headers: Record<string, string> | undefined) {
  return Object.keys(headers ?? {}).some(
    (name) => name.toLowerCase() === "authorization",
  );
}

// M27/T-C4 + ADR-179: transport-tagged. stdio uses command/args/env; sse/http
// use url/headers/bearerTokenEnv. A value is `literal | env:NAME`; the VALUE
// behind a reference is resolved here, host-side, from process.env and never
// crosses the wire. A literal is the operator's declaration that the value is
// not a secret — that channel also carries server-GENERATED secrets existing in
// no process.env (M34, ADR-089: the per-launch ephemeral agent token on the MCP
// facade entry), same trust channel as executor.env/adapterLaunch.env.
export const McpDistributionSchema = z.custom<McpDistribution>(
  isMcpDistribution,
  "invalid pinned npm MCP distribution",
);

const mcpServerFields = {
  distribution: McpDistributionSchema.optional(),
  transport: z.enum(["stdio", "sse", "http"]).default("stdio"),
  command: z.string().min(1).max(1024).optional(),
  args: z.array(launchArgSchema).max(64).optional(),
  env: mcpEnvMapSchema.optional(),
  url: z.string().url().max(2048).optional(),
  headers: mcpHeaderMapSchema.optional(),
  bearerTokenEnv: envRefSchema.optional(),
} as const;

type McpServerShape = {
  platformOrigin?: "maister_facade";
  distribution?: McpDistribution;
  transport: "stdio" | "sse" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  bearerTokenEnv?: string;
};

// Normalization is by transport and is ENFORCED, not silently applied: the web
// form drops the other transport's fields before sending, so their presence
// here is a caller bug worth naming.
function refineMcpServerFields(
  value: McpServerShape,
  ctx: z.RefinementCtx,
): void {
  const remote = value.transport === "sse" || value.transport === "http";

  if (!remote) {
    if (
      !value.command &&
      !value.distribution &&
      value.platformOrigin !== "maister_facade"
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "stdio MCP server requires a command",
        path: ["command"],
      });
    }
    for (const field of ["url", "headers", "bearerTokenEnv"] as const) {
      if (value[field] === undefined) continue;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `stdio MCP server must not carry ${field}`,
        path: [field],
      });
    }

    return;
  }

  if (!value.url) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${value.transport} MCP server requires a url`,
      path: ["url"],
    });
  }
  for (const field of ["command", "args", "env", "distribution"] as const) {
    if (value[field] === undefined) continue;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${value.transport} MCP server must not carry ${field}`,
      path: [field],
    });
  }
  // One source of truth for the header: the MCP authorization spec fixes its
  // name and scheme, so a declared row and the composed one cannot coexist.
  if (value.bearerTokenEnv && hasAuthorizationHeader(value.headers)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        "bearerTokenEnv and an Authorization header row must not both be set",
      path: ["bearerTokenEnv"],
    });
  }
}

export const McpServerInputSchema = z
  .object({
    name: z.string().min(1).max(128),
    platformOrigin: z.literal("maister_facade").optional(),
    ...mcpServerFields,
  })
  .strict()
  .superRefine(refineMcpServerFields);

// ADR-129 (W-F) + ADR-179: the probe body is the same field set minus `name`.
// Derived from one object so the two schemas cannot drift again (C5).
export const McpProbeRequestSchema = z
  .object({
    ...mcpServerFields,
    requiredTools: z
      .array(z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/u))
      .min(1)
      .max(32)
      .optional(),
  })
  .strict()
  .superRefine(refineMcpServerFields);

// ADR-179: host env-var PRESENCE by name. Presence only — a value is never
// returned. `names` is body-controlled and allow-listed by the env-name regex;
// it names no run, session, workspace, or path.
export const EnvRefsRequestSchema = z
  .object({ names: z.array(envNameSchema.max(256)).min(1).max(64) })
  .strict();

export const EnvRefsResponseSchema = z
  .object({
    refs: z.array(
      z.object({ name: z.string(), present: z.boolean() }).strict(),
    ),
  })
  .strict();

// ADR-130: derived capability-enforcement set for the capability_guard seam
// interceptor. Flow restrictions, agent allowlists and native subagent prohibition
// can each arm the guard. Seeded onto SessionRecord like hooksConfig and read at the
// requestPermission seam. An empty `tools.allow` is a deliberate deny-all
// profile for tool-less summary turns. `escalationThreshold` (N) is
// web-resolved and delivered here so the supervisor stays config-free.
export const SessionEnforcementProfileSchema = z
  .object({
    allowedToolApproval: z.literal("execution_policy").optional(),
    tools: z
      .object({ allow: z.array(z.string().min(1)) })
      .strict()
      .optional(),
    mcps: z
      .object({ allowServers: z.array(z.string().min(1)) })
      .strict()
      .optional(),
    forbidNativeSubagents: z.boolean().optional(),
    enforcedClasses: z.array(z.enum(["tools", "mcps"])).min(1),
    escalationThreshold: z.number().int().min(1),
  })
  .strict();

export type SessionEnforcementProfile = z.infer<
  typeof SessionEnforcementProfileSchema
>;

// ADR-157: ONE read-only sibling-repo context mount the web tier already
// materialized for this session. A first-class request field (the
// opaque capability-input precedent) — never an `executor.env` overload, which
// is the provider-secret channel. The supervisor derives
// `MAISTER_CONTEXT_REPOS` + the prompt preamble from it and denies write-class
// tool calls resolving under `path`; it never resolves a slug or a ref, and
// never creates or removes a worktree. Bounds mirror
// `StartSessionRequest.contextMounts[]` in docs/api/supervisor.openapi.yaml.
export const ContextMountSchema = z
  .object({
    slug: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "mount slug must be kebab-case"),
    path: adoptPathSchema,
    ref: z.string().min(1).max(255),
    // 7..64 per the spec: an abbreviated sha and a sha-256 object id are both
    // in-contract, so this deliberately carries no 40-hex pattern.
    commit: z.string().min(7).max(64),
  })
  .strict();

export type ContextMount = z.infer<typeof ContextMountSchema>;

export const EXECUTION_WORKSPACE_ID_PATTERN = /^ws_[0-9a-f]{32}$/;

export const ExecutionWorkspaceIdSchema = z
  .string()
  .regex(
    EXECUTION_WORKSPACE_ID_PATTERN,
    "executionWorkspaceId must be ws_<32 hex>",
  );

const runIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(SAFE_PATH_SEGMENT, safeSegmentMessage("runId"));

// ADR-185: the personal librarian's project-less conversation workspaces live
// under the ONE reserved slug `_librarian`, which no kebab-case project slug
// can collide with.
export const LIBRARIAN_PROJECT_SLUG = "_librarian";

const projectSlugSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (slug) =>
      slug === LIBRARIAN_PROJECT_SLUG ||
      slug === "_company" ||
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug),
    "projectSlug must be kebab-case",
  );

// ADR-166 (strict): a session addresses its workspace ONLY through the opaque
// handle minted by `POST /workspaces/adopt`. The pre-ADR-166 path fields are
// refused by name (`legacy_field`) BEFORE schema parsing so a stale client
// learns which field to drop instead of a generic unknown-key rejection.
export const LEGACY_SESSION_PATH_FIELDS = [
  "runId",
  "projectSlug",
  "worktreePath",
  "repoPath",
  "confineRoot",
  "contextMounts",
  "capabilityProfilePath",
  "capabilityInstructionsPath",
] as const;

export function legacySessionPathField(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;

  for (const field of LEGACY_SESSION_PATH_FIELDS) {
    if ((payload as Record<string, unknown>)[field] !== undefined) return field;
  }

  return null;
}

const workspaceRelativePath = z
  .string()
  .min(1)
  .max(WORKSPACE_FILE_REF_MAX_LENGTH);

export const StartSessionRequestSchema = z
  .object({
    purpose: z.literal("project_agent_conversation").optional(),
    // The host derives cwd, the confinement roots, the run dir, and the
    // context mounts from the handle (server state) — never from the body.
    executionWorkspaceId: ExecutionWorkspaceIdSchema,
    validateWorkspaceFiles: z
      .array(
        z.union([
          workspaceRelativePath,
          z.strictObject({
            root: z.literal("repo"),
            relativePath: workspaceRelativePath,
          }),
        ]),
      )
      .min(1)
      .max(20)
      .optional(),
    stepId: z
      .string()
      .min(1)
      .max(128)
      .regex(SAFE_PATH_SEGMENT, safeSegmentMessage("stepId")),
    packageSkillView: z
      .object({
        skillsDigest: z.string().regex(/^[a-f0-9]{64}$/),
        settingsDigest: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      })
      .strict()
      .optional(),
    addressedPackageSkills: z
      .array(
        z
          .object({
            slug: z.string().max(128).regex(ADDRESSED_PACKAGE_SKILL_SLUG),
            treeDigest: z.string().regex(/^[a-f0-9]{64}$/),
            projection: z
              .strictObject({
                version: z.literal(1),
                packageName: z
                  .string()
                  .min(1)
                  .max(128)
                  .regex(SAFE_PATH_SEGMENT),
                alias: z
                  .string()
                  .max(63)
                  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
              })
              .optional(),
          })
          .strict()
          .refine(
            ({ slug, projection }) =>
              !projection ||
              projection.alias ===
                packageSkillAlias(projection.packageName, slug),
            "addressed package skill alias must match its package and slug",
          ),
      )
      .max(WORKSPACE_INPUT_MAX_FILES)
      .refine(
        (skills) =>
          new Set(
            skills.map(({ slug, projection }) => projection?.alias ?? slug),
          ).size === skills.length,
        "addressed package skill destinations must be unique",
      )
      .optional(),
    nodeAttemptId: z
      .string()
      .min(1)
      .max(128)
      .regex(SAFE_PATH_SEGMENT, safeSegmentMessage("nodeAttemptId"))
      .optional(),
    // M42 (ADR-114): logical Flow session this ACP process serves. Stamped onto
    // canonical usage and session-event envelopes so a multi-session run
    // attributes spend and events per session. Absent → "default" (a
    // single-session run).
    sessionName: z
      .string()
      .min(1)
      .max(128)
      .regex(SAFE_PATH_SEGMENT, safeSegmentMessage("sessionName"))
      .optional(),
    executor: ExecutorSchema,
    runner: RunnerLaunchSchema.optional(),
    resumeSessionId: z
      .string()
      .min(1)
      .max(128)
      .regex(SAFE_PATH_SEGMENT, safeSegmentMessage("resumeSessionId"))
      .optional(),
    workspaceFileChecks: z.array(z.string().min(1).max(1024)).min(1).max(30).optional(),
    capabilityProfileObjectId: z.string().guid().optional(),
    capabilityInstructionsObjectId: z.string().guid().optional(),
    claudePermissions: z
      .object({
        allow: z
          .array(
            z
              .string()
              .min(1)
              .max(512)
              .regex(/^[^\p{Cc}]+$/u),
          )
          .min(1)
          .max(128)
          .optional(),
        defaultMode: z.enum(CLAUDE_NATIVE_MODES).optional(),
      })
      .strict()
      .optional(),
    outputObjects: z.array(RuntimeObjectOutputBindingSchema).max(32).optional(),
    sealMode: z.enum(["fail_fast", "report_all"]).optional(),
    adapterLaunch: AdapterLaunchSchema.optional(),
    mcpServers: z.array(McpServerInputSchema).max(64).optional(),
    // M34 (ADR-090 L1): session-scoped read-only — the requestPermission
    // handler auto-denies write-class tool kinds and auto-approves the
    // read-safe allow-list for the WHOLE session. Used for none/repo_read
    // platform-agent runs; scoped operational MAIster MCP requests still use HITL.
    readOnlySession: z.boolean().optional(),
    agentKind: z.enum(["code_delivery", "operational"]).optional(),
    // B1 (execution-policy permissions=auto_approve): the requestPermission
    // handler auto-selects the allow option for every request in this session
    // (L3, below the read-only layers — read-only always wins). Resolved from
    // the run's execution_policy snapshot at launch.
    autoApprovePermissions: z.boolean().optional(),
    // M34 lifecycle fix: a one-shot standalone agent session (non-persistent)
    // has no external driver that acts on a bare `end_turn` — unlike a flow
    // session driven by the flow runner. When set, the supervisor reaps the idle
    // adapter on `end_turn` so the heartbeat emits `session.exited` and the web
    // consumer finalizes/parks the run instead of leaking a live slot.
    reapOnEndTurn: z.boolean().optional(),
    // ADR-108 (M40): the web tier's resolved guardrail rule set. Mirrors
    // `StartSessionRequest.hooksConfig` in supervisor.openapi.yaml + the web
    // `HooksConfig` type. The acceptor must land WITH the emitter so an armed
    // run can spawn; the interceptor that enforces these arrives in Phase 2.
    // Accept-and-ignore until then (no behavioral coupling yet).
    hooksConfig: z
      .object({
        repetition: z.object({ max: z.number().int().min(1) }).strict(),
        noProgress: z.object({ maxTurns: z.number().int().min(1) }).strict(),
        // allowedPaths mirrors the web authoring schema: non-empty array of
        // non-empty globs. The resolver always fills it (>= ["**"]), so this only
        // rejects a malformed direct-POST — the two wire ends stay symmetric.
        pathGuard: z
          .object({ allowedPaths: z.array(z.string().min(1)).min(1) })
          .strict(),
      })
      .partial()
      .strict()
      .optional(),
    // ADR-130: derived capability-enforcement set (capability_guard). Optional;
    // present only for a session enforcing strict tools/mcps.
    enforcementProfile: SessionEnforcementProfileSchema.optional(),
  })
  .strict()
  .refine(
    (session) =>
      session.purpose === undefined ||
      ConversationSessionSchema.safeParse(session).success,
    "Conversation sessions require the closed zero-tool launch profile",
  )
  .refine(
    ({ packageSkillView, addressedPackageSkills }) =>
      packageSkillView === undefined || addressedPackageSkills === undefined,
    "legacy and addressed package skill views are mutually exclusive",
  );

// --- ADR-166: execution-host contract (envelope, fences, adoption, receipts) ---

export const HOST_KEY_SCHEMA = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,64}$/, "hostKey must match ^[A-Za-z0-9_-]{8,64}$");

export { COMMAND_KINDS };

export const CommandKindSchema = z.enum(COMMAND_KINDS);
export type CommandKind = z.infer<typeof CommandKindSchema>;

export const FenceSchema = z
  .object({
    hostKey: HOST_KEY_SCHEMA,
    assignmentId: z.string().guid(),
    assignmentEpoch: z.number().int().min(1),
    runId: runIdSchema,
  })
  .strict();

export type CommandFence = z.infer<typeof FenceSchema>;

export const CommandHeaderSchema = z
  .object({
    id: z.string().guid(),
    kind: CommandKindSchema,
    issuedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const CommandEnvelopeSchema = z
  .object({
    requestVersion: z.literal(2).optional(),
    target: z
      .object({ hostSessionId: z.string().min(1).max(128) })
      .strict()
      .optional(),
    command: CommandHeaderSchema,
    fence: FenceSchema,
    payload: z.record(z.string(), z.unknown()),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      (value.requestVersion === 2) !== (value.target !== undefined) ||
      (value.requestVersion === 2 && value.command.kind !== "session.prompt")
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "request v2 requires a prompt target",
      });
    }
  });

export type CommandEnvelope = z.infer<typeof CommandEnvelopeSchema>;

export const RUNTIME_OBJECT_KINDS = [
  "session_log",
  "raw_transcript",
  "cost_diagnostic",
  "checkpoint",
  "attachment",
  "capability_profile",
  "capability_instructions",
  "agent_memory_snapshot",
  "node_result",
  "evidence",
  "generated_artifact",
  "plan_review",
  "diagnostic",
] as const;

export const RuntimeObjectKindSchema = z.enum(RUNTIME_OBJECT_KINDS);
export const RuntimeObjectRetentionClassSchema = z.enum([
  "run",
  "delivery",
  "ephemeral",
]);
const runtimeObjectIdSchema = z.string().guid();
const runtimeObjectLogicalNameSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "logicalName must be a basename");
const sha256Schema = z
  .string()
  .regex(/^[a-f0-9]{64}$/, "sha256 must be lowercase hex");

// D6 retirement proof. Strict: an unexpected field means the manager and host
// disagree about the protocol, which must refuse rather than retire.
export const CommandRetirementProofSchema = z
  .object({
    expectedRequestSha256: sha256Schema.nullable(),
    expectedPhase: z.enum(["completed", "rejected"]),
    assignmentEpoch: z.number().int().min(0),
  })
  .strict();

export const ReserveRuntimeObjectPayloadSchema = z
  .object({
    objectId: runtimeObjectIdSchema,
    kind: RuntimeObjectKindSchema,
    logicalName: runtimeObjectLogicalNameSchema,
    mimeType: z.string().min(1).max(255),
    sizeBytes: z.number().int().min(0).max(26_214_400),
    sha256: sha256Schema,
    generation: z.number().int().min(1),
    retentionClass: RuntimeObjectRetentionClassSchema,
    expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.retentionClass === "ephemeral") !== Boolean(value.expiresAt)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["expiresAt"],
        message:
          "expiresAt must be present exactly for ephemeral runtime objects",
      });
    }
  });

export type ReserveRuntimeObjectPayload = z.infer<
  typeof ReserveRuntimeObjectPayloadSchema
>;

export const RuntimeObjectUploadHeadersSchema = z
  .object({
    commandId: z.string().guid(),
    commandIssuedAt: z.string().datetime({ offset: true }),
    assignmentId: z.string().guid(),
    assignmentEpoch: z.coerce.number().int().min(1),
    generation: z.coerce.number().int().min(1),
    sizeBytes: z.coerce.number().int().min(0).max(26_214_400),
    sha256: sha256Schema,
    contentDigest: z.string().regex(/^sha-256=:[A-Za-z0-9+/]+={0,2}:$/),
  })
  .strict();

export const DeleteRuntimeObjectPayloadSchema = z
  .object({ generation: z.number().int().min(1) })
  .strict();

// A body is enveloped iff it carries a `command` header; anything else is
// refused by name (`missing_envelope`).
export function isEnvelopedBody(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;

  const command = (body as { command?: unknown }).command;

  return (
    typeof command === "object" &&
    command !== null &&
    typeof (command as { id?: unknown }).id === "string" &&
    typeof (command as { kind?: unknown }).kind === "string"
  );
}

export const REASON_TOKENS = [
  "host_mismatch",
  "assignment_mismatch",
  "run_mismatch",
  "assignment_fenced",
  "turn_lost",
  "unknown_workspace",
  "workspace_released",
  "workspace_in_use",
  "invalid_librarian_workspace",
  "workspace_rejected",
  "invalid_file_reference",
  "source_ref_unapproved",
  "source_commit_unavailable",
  "addressed_stop_before_workspace_delivery",
  "invalid_request",
  "request_too_large",
  "stale_assignment_epoch",
  "stale_workspace_generation",
  "workspace_generation_mismatch",
  "stale_source",
  "stale_witness",
  "command_digest_mismatch",
  "resource_unavailable",
  "changed_file_deleted",
  "unsupported_representation",
  "change_inventory_too_large",
  "workspace_preparation_pending",
  "workspace_input_changed",
  "read_only_process_unavailable",
  "isolation_unavailable",
  "workspace_diff_range_invalid",
  "unsupported_checkout",
  "workspace_diff_too_large",
  "restart_checkpoint_ignored_files",
  "workspace_log_cursor_invalid",
  "workspace_log_too_large",
  "workspace_template_context_invalid",
  "workspace_setup_unavailable",
  "workspace_checkpoint_unknown",
  "workspace_writer_active",
  "workspace_workload_cancelled",
  "target_ref_changed",
  "publication_provider_unavailable",
  "publication_refused",
  "sync_conflict",
  "non_fast_forward",
  "head_changed",
  "stale_workspace_claim",
  "retained_disposition_required",
  "tool_not_declared",
  "workspace_protocol_unsupported",
  "legacy_field",
  "missing_envelope",
  "health_query_invalid",
  "diagnostics_query_invalid",
  "stream_health_unavailable",
  "invalid_event_sequence",
  "invalid_event_span",
  "replay_floor_lost",
  "stream_identity_conflict",
  "ack_not_contiguous",
  "ack_beyond_emitted",
  "unsupported_event_schema",
  "event_redaction_failed",
  "event_payload_oversize",
  "event_outbox_backpressure",
  "runtime_storage_unavailable",
  "runtime_storage_pressure",
  "command_invariant_conflict",
  "command_in_progress",
  "runtime_object_delete_failed",
  "runtime_object_missing",
  "runtime_object_range_invalid",
  "runtime_object_integrity_mismatch",
  "runtime_object_too_large",
  "runtime_output_buffer_capacity",
  "runtime_output_frame_too_large",
  "required_output_incomplete",
  "session_delete_exit_unconfirmed",
  "session_create_exit_unconfirmed",
  "session_eviction_exit_unconfirmed",
  "process_identity_unavailable",
  "session_process_owner_unconfirmed",
  // S4.3 (D9): the operator-only historical import path. Admission is enabled
  // out of band at boot and revoked for good; nothing here is reachable from an
  // ordinary session or an active assignment.
  "import_admission_disabled",
  "import_admission_revoked",
  "import_generation_stale",
  "import_manifest_mismatch",
  "import_item_unknown",
  "import_item_sealed",
  "import_item_incomplete",
  "import_offset_mismatch",
  "import_chunk_conflict",
  "import_seal_conflict",
  "import_chunk_too_large",
  // ADR-180: the session terminated INTENTIONALLY with its deferreds
  // cancelled, so a late answer is a RESUME, not a failure. It rides the
  // unchanged 410 HITL_TIMEOUT.
  "session_checkpointed",
  // ADR-177 2026-09-26 amendment: why else no deferred exists — the child
  // died (`session_ended`, a crashed or exited entry that is not parking) or
  // the live session holds no such request (`permission_not_pending`). Same
  // 410; the web never fails a run on either.
  "session_ended",
  "permission_not_pending",
  // ADR-182: the three definitive `session.steer` refusals (409 CONFLICT).
  "steer_unsupported",
  "steer_no_active_turn",
  "steer_timeout",
  "mcp_distribution_unsupported",
  "mcp_distribution_runtime",
  "mcp_distribution_untrusted",
  "mcp_distribution_integrity",
  "package_skill_view_integrity",
  "unsupported_adapter_skill_discovery",
  "dangerous_permissions_incompatible",
  "context_exhausted",
  "max_output_tokens",
  "runtime_object_upload_interrupted",
  "operational_preparation_path_unsafe",
  "operation_busy",
  "operational_integrity_limits_expired",
  "operational_execution_not_quiescent",
  "operational_integrity_probe_failed",
  "operational_integrity_limit",
  "operational_evidence_limit",
  "operational_evidence_race",
  "operational_source_changed",
  "operational_history_changed",
  "operational_index_changed",
  "operational_owned_refs_changed",
  "operational_context_integrity_refused",
  "operational_materialization_conflict",
  "operational_integrity_refused",
  "operational_delivery_forbidden",
  "company_binding_required",
] as const;

export type ReasonToken = (typeof REASON_TOKENS)[number];

export const WORKSPACE_RULES = [
  "relative_path",
  "parent_segment",
  "not_found",
  "outside_roots",
  "symlink_escape",
  "gitdir_mismatch",
  "not_a_repo",
  "repo_path_mismatch",
  "inside_state_dir",
  "outside_workspace",
  "owner_mismatch",
] as const;

export type WorkspaceRule = (typeof WORKSPACE_RULES)[number];

export type SupervisorErrorDetails = {
  reason?: ReasonToken;
  adapter?: ExecutorAgent;
  artifactDigest?: string;
  outputFailure?:
    | "producer_retained_limit"
    | "producer_chunk_limit"
    | "producer_frame_limit"
    | "producer_spool_incomplete"
    | "producer_frame_incomplete"
    | "producer_output_storage"
    | "producer_json_complexity"
    | "producer_frame_invalid"
    | "producer_permission_limit"
    | "producer_permission_invalid"
    | "producer_permission_failed"
    | "producer_response_failed"
    | "producer_update_invalid"
    | "producer_method_unsupported"
    | "producer_output_incomplete";
  acpMethod?: string;
  acpMessageKind?: "request" | "notification";
  rule?: WorkspaceRule;
  // `legacy_field`: the refused pre-ADR-166 path field, by name.
  field?: string;
  // `workspace_rejected` on a context mount: the offending mount's slug.
  mount?: string;
  runId?: string;
  sessionId?: string;
  stage?:
    | "process_exit"
    | "terminal_output"
    | "process_group_active"
    | "process_group_unavailable";
  killGraceMs?: number;
  sessionCreateQuiescence?: SessionCreateQuiescence;
  sessionCreateFailure?: SessionCreateFailure;
  commandEpoch?: number;
  processGroup?: number;
  hostEpoch?: number;
  // ADR-182: every steer refusal names the parent prompt it targeted.
  parentCommandId?: string;
  activePromptCommandId?: string | null;
  adapterOutcome?: SteerAdapterOutcome;
  // ADR-183: a prompt rejected `session_checkpointed` because the host's own
  // pause bound parked its session names that cause.
  cause?: "outbox_pressure";
  stopReason?: HookRule | "checkpoint";
  // ADR-183 amendment 2026-09-28: which limit refused an
  // `event_outbox_backpressure` admission.
  outboxLimit?: OutboxLimit;
};

export const STEER_ADAPTER_OUTCOMES = [
  "promptRequired",
  "startedNewTurn",
  "failed",
  "error",
] as const;

export type SteerAdapterOutcome = (typeof STEER_ADAPTER_OUTCOMES)[number];

export const WORKSPACE_KINDS = [
  "git_worktree",
  "repo_checkout",
  "directory",
] as const;

export const WorkspaceKindSchema = z.enum(WORKSPACE_KINDS);
export type WorkspaceKind = z.infer<typeof WorkspaceKindSchema>;

export const AdoptWorkspacePayloadSchema = z
  .object({
    runId: runIdSchema,
    projectSlug: projectSlugSchema,
    owner: z
      .object({
        kind: z.literal("company"),
        companyId: z
          .string()
          .min(1)
          .max(128)
          .regex(/^[^\0]+$/u),
      })
      .strict()
      .optional(),
    kind: WorkspaceKindSchema,
    path: adoptPathSchema,
    repoPath: adoptPathSchema.optional(),
    contextMounts: z.array(ContextMountSchema).max(8).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      (value.projectSlug === "_company") !==
        (value.owner?.kind === "company") ||
      (value.owner !== undefined &&
        (value.kind !== "directory" ||
          value.repoPath !== undefined ||
          value.contextMounts !== undefined))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["owner"],
        message:
          "Company workspaces require an explicit company owner, _company runtime namespace and an isolated directory without repository mounts",
      });
    }

    if (value.kind === "directory" && value.repoPath !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["repoPath"],
        message: "repoPath is forbidden for a directory workspace",
      });
    }
    if (value.kind !== "directory" && value.repoPath === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["repoPath"],
        message: `repoPath is required for a ${value.kind} workspace`,
      });
    }
  });

export type AdoptWorkspacePayload = z.infer<typeof AdoptWorkspacePayloadSchema>;

export const AdoptWorkspaceRequestSchema = z
  .object({
    command: CommandHeaderSchema.extend({
      kind: z.literal("workspace.adopt"),
    }).strict(),
    fence: FenceSchema,
    payload: AdoptWorkspacePayloadSchema,
  })
  .strict();

export type AdoptWorkspaceResponse = {
  executionWorkspaceId: string;
  kind: WorkspaceKind;
  replayed: boolean;
};

export type WorkspaceRecordResponse = {
  executionWorkspaceId: string;
  runId: string;
  projectSlug: string;
  kind: WorkspaceKind;
  adoptedAt: string;
  releasedAt: string | null;
  owner?: { kind: "company"; companyId: string };
};

export const CommandReceiptSchema = z
  .object({
    commandId: z.string().guid(),
    runId: z.string().min(1),
    kind: CommandKindSchema,
    assignmentEpoch: z.number().int().min(1),
    phase: z.enum(["accepted", "completed", "rejected"]),
    httpStatus: z.number().int().min(100).max(599),
    body: z.record(z.string(), z.unknown()),
    receivedAt: z.string().datetime({ offset: true }),
    completedAt: z.string().datetime({ offset: true }).nullable().optional(),
    eventId: z.string().guid().nullable(),
    // Missing in-memory execution is not process retirement proof. A create
    // with unconfirmed durable ownership remains accepted across restart.
    inflight: z.boolean(),
    isolationRetirement: z
      .custom<IsolationRetirement>((value) => {
        try {
          parseIsolationRetirement(value);
          return true;
        } catch {
          return false;
        }
      }, "invalid isolation retirement")
      .optional(),
  })
  .strict();

export type CommandReceiptResponse = z.infer<typeof CommandReceiptSchema>;

export const SESSION_COMMAND_KINDS = [
  "session.prompt",
  "session.input",
  "session.steer",
  "session.cancel",
  "session.checkpoint",
  "session.delete",
] as const;

export const SessionCommandEventSchema = z
  .object({
    type: z.literal("session.command"),
    sessionId: z.string().min(1),
    monotonicId: z.number().int().min(1),
    commandId: z.string().guid(),
    kind: z.enum(SESSION_COMMAND_KINDS),
    phase: z.enum(["accepted", "completed"]),
    status: z.enum(["succeeded", "failed", "fenced"]).optional(),
    result: z.record(z.string(), z.unknown()).optional(),
    error: z.record(z.string(), z.unknown()).optional(),
    sessionName: z.string().optional(),
    nodeAttemptId: z.string().optional(),
  })
  .strict();

// T5.4: structured ACP prompt content blocks. The web tier assembles these
// (text + worktree-confined resource_link/resource). A local file link keeps
// its metadata but names a host-pinned copy. Validation here is shape-only;
// `.passthrough()` preserves the ACP-optional fields (annotations, mimeType,
// _meta, …) the supervisor must not strip. A `text` literal discriminates the
// union, so the closed set rejects unknown block types.
const PromptContentBlockSchema = z.union([
  z.object({ type: z.literal("text"), text: z.string() }).passthrough(),
  z
    .object({
      type: z.literal("resource_link"),
      uri: z.string().min(1),
      name: z.string().min(1),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("resource"),
      resource: z.object({ uri: z.string().min(1) }).passthrough(),
    })
    .passthrough(),
  // This is a supervisor-private indirection, not an ACP content block. It
  // lets the manager supply an opaque object ID while the host derives the
  // actual confined file URI from its own object registry.
  z
    .object({
      type: z.literal("runtime_object"),
      objectId: z.string().guid(),
      name: z.string().min(1).max(255),
      mimeType: z.string().min(1).max(255).optional(),
      description: z.string().max(4_000).optional(),
    })
    .strict(),
  // Negotiated workspace-relative file reference (ADR-245): resolved and
  // confined strictly on the owning supervisor into a turn-bound private
  // read-only view; never forwarded to ACP verbatim.
  z
    .object({
      type: z.literal("workspace_file_ref"),
      relativePath: workspaceRelativePath,
      ordinal: z.number().int().min(0).max(29),
      name: z.string().min(1).max(255).optional(),
      mimeType: z.string().min(1).max(255).optional(),
      description: z.string().max(4_000).optional(),
    })
    .strict(),
]);

export const SendPromptRequestSchema = z
  .object({
    stepId: z
      .string()
      .min(1)
      .max(128)
      .regex(SAFE_PATH_SEGMENT, safeSegmentMessage("stepId")),
    nodeAttemptId: z
      .string()
      .min(1)
      .max(128)
      .regex(SAFE_PATH_SEGMENT, safeSegmentMessage("nodeAttemptId"))
      .optional(),
    prompt: z.string().max(1_000_000),
    contentBlocks: z.array(PromptContentBlockSchema).max(64).optional(),
    // M30 (ADR-078 L2): the prompt is an answer-only gate-chat turn — while it
    // is in flight, requestPermission auto-rejects unambiguous mutating
    // toolCall kinds BEFORE any SSE emit / pending-permission registration.
    readOnlyTurn: z.boolean().optional(),
  })
  .strict();

// ADR-182: a message injected into the session's running owned prompt. The
// content-block shape is the prompt route's; `parentCommandId` is compared with
// the session's active prompt, never trusted.
export const SteerBodySchema = z
  .object({
    contentBlocks: z.array(PromptContentBlockSchema).min(1).max(64),
    parentCommandId: z.string().guid(),
  })
  .strict();

export type SteerBody = z.infer<typeof SteerBodySchema>;

// M30 (ADR-078 DD4): gate-chat prompts are tagged with this server-derived
// stepId marker (dash, not colon — SAFE_PATH_SEGMENT). The suffix is the web
// hitl_requests id; the marker also names the per-step log file.
export const GATE_CHAT_STEP_PREFIX = "gate-chat-";

export function parseGateChatHitlId(stepId: string): string | null {
  if (!stepId.startsWith(GATE_CHAT_STEP_PREFIX)) return null;
  const id = stepId.slice(GATE_CHAT_STEP_PREFIX.length);

  return id.length > 0 ? id : null;
}

export type ExecutorAgent = z.infer<typeof ExecutorAgentSchema>;
export type Executor = z.infer<typeof ExecutorSchema>;
export type RunnerLaunch = z.infer<typeof RunnerLaunchSchema>;
export type AdapterLaunch = z.infer<typeof AdapterLaunchSchema>;
export type McpServerInput = z.infer<typeof McpServerInputSchema>;
export type McpProbeRequestInput = z.infer<typeof McpProbeRequestSchema>;
export type EnvRefsRequest = z.infer<typeof EnvRefsRequestSchema>;
export type EnvRefsResponse = z.infer<typeof EnvRefsResponseSchema>;
export type StartSessionRequest = z.infer<typeof StartSessionRequestSchema>;
export type SendPromptRequest = z.infer<typeof SendPromptRequestSchema>;

// ADR-108 (M40): the resolved, flat guardrail rule set delivered on
// StartSessionRequest.hooksConfig. Derived from the schema so the wire shape
// and the in-memory type cannot drift. Each key absent = that rule not armed.
export type HooksConfig = NonNullable<StartSessionRequest["hooksConfig"]>;

// ADR-108 (M40): a guardrail rule and its frozen lifecycle/disposition — see the
// rule × lifecycle matrix in docs/system-analytics/guardrail-hooks.md.
export type NoProgressDiagnostics = {
  threshold: number;
  countedOperations: number;
  turnsSinceProgress: number;
  progressResets: number;
  pendingOperations: number;
  ignoredUpdates: number;
  progressMode: "investigation" | "read_only";
  stopReason: "no_progress";
  recentOperations: Array<{
    toolCallId: string;
    kind: string;
    status: string;
    progress: boolean;
    reason: string;
  }>;
};

export type HookRule =
  "path_guard" | "repetition" | "no_progress" | "capability_guard";
export type HookLifecycle = "pre_tool_call" | "post_turn";
export type HookDisposition = "deny" | "halt";

export type StartSessionResponse = {
  sessionId: string;
  pid: number;
  acpSessionId: string;
};

export type SendPromptResponse = {
  stopReason: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal";
  meta?: unknown;
};

export type SessionStatus = "live" | "exited" | "crashed";

export const ExecutionHostIdentitySchema = z
  .object({
    hostKey: HOST_KEY_SCHEMA,
    bootId: z.string().guid(),
    protocolVersion: z.literal(1),
  })
  .strict();

export type ExecutionHostIdentity = z.infer<typeof ExecutionHostIdentitySchema>;

// ADR-167 amendment 2026-09-25: why the host closed a `GET /runtime-events`
// connection. Exhaustive — the counters, this schema, the OpenAPI schema and
// the web's parser and admin labels each spell every member.
export const RUNTIME_EVENT_CLOSE_REASONS = [
  "disconnect",
  "protocol",
  "floor",
  "shutdown",
] as const;

export type RuntimeEventCloseReason =
  (typeof RUNTIME_EVENT_CLOSE_REASONS)[number];

export const SupervisorEventStreamHealthSchema = z
  .object({
    streamId: z.string().min(1),
    headSequence: RuntimeEventSequenceSchema.nullable(),
    unacknowledgedCount: z.number().int().nonnegative().safe(),
    retainedCount: z.number().int().nonnegative().safe(),
    pressured: z.boolean(),
    oldestUnacknowledgedAgeMs: z.number().int().nonnegative().safe().nullable(),
    // ADR-167 amendment 2026-09-25: `GET /runtime-events` subscriber
    // telemetry since boot; never lifecycle authority.
    subscriberPauses: z.number().int().nonnegative().safe(),
    closes: z
      .object({
        disconnect: z.number().int().nonnegative().safe(),
        protocol: z.number().int().nonnegative().safe(),
        floor: z.number().int().nonnegative().safe(),
        shutdown: z.number().int().nonnegative().safe(),
      } satisfies Record<RuntimeEventCloseReason, z.ZodTypeAny>)
      .strict(),
    // ADR-183: the pressure episode (SQLite v14), null while not pressured.
    pressure: z
      .object({
        since: z.string().datetime(),
        unacknowledgedCountAtStart: z.number().int().nonnegative().safe(),
        unacknowledgedBytesAtStart: z.number().int().nonnegative().safe(),
        episodes: z.number().int().nonnegative().safe(),
      })
      .strict()
      .nullable(),
    // ADR-183 amendment 2026-09-28: what refuses new work now, or null.
    newWorkRefusedBy: z.enum(NEW_WORK_REFUSALS).nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.pressure === null) === value.pressured) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["pressure"],
        message: "pressure must be null exactly when pressured is false",
      });
    }
    if (value.pressured && value.newWorkRefusedBy === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["newWorkRefusedBy"],
        message: "a pressured host refuses new work",
      });
    }
    if (value.unacknowledgedCount > value.retainedCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["unacknowledgedCount"],
        message: "unacknowledgedCount must not exceed retainedCount",
      });
    }
    if (
      (value.unacknowledgedCount === 0) !==
      (value.oldestUnacknowledgedAgeMs === null)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["oldestUnacknowledgedAgeMs"],
        message:
          "oldestUnacknowledgedAgeMs must be null exactly when the unacknowledged count is zero",
      });
    }
  });

export type SupervisorEventStreamHealth = z.infer<
  typeof SupervisorEventStreamHealthSchema
>;

export const SupervisorHealthResponseSchema = z
  .object({
    status: z.literal("ready"),
    host: ExecutionHostIdentitySchema,
    version: z.string().min(1),
    uptimeMs: z.number().int().nonnegative(),
    checkedAt: z.string().datetime(),
    sessions: z
      .object({
        live: z.number().int().nonnegative(),
        exited: z.number().int().nonnegative(),
        crashed: z.number().int().nonnegative(),
      })
      .strict(),
    stream: SupervisorEventStreamHealthSchema.optional(),
  })
  .strict();

export type SupervisorHealthResponse = z.infer<
  typeof SupervisorHealthResponseSchema
>;

const AdapterSmokeReadOnlySessionBaseSchema = z
  .object({
    reason: z.string().min(1).nullable(),
    checkedAt: z.string().datetime().nullable(),
    protocolVersion: z.number().int().positive().nullable(),
    probeVersion: z.number().int().positive().nullable(),
  })
  .strict();

const AdapterSmokeReadOnlySessionSchema = z.discriminatedUnion("status", [
  AdapterSmokeReadOnlySessionBaseSchema.extend({
    status: z.literal("stale"),
    staleReason: z.enum(["probe_contract", "freshness"]),
  }).strict(),
  AdapterSmokeReadOnlySessionBaseSchema.extend({
    status: z.enum(["not_required", "pending", "ok", "skipped", "error"]),
    staleReason: z.null(),
  }).strict(),
]);

const AdapterSmokeDiagnosticSchema = z
  .object({
    status: z.enum(["not_required", "pending", "ok", "skipped", "error"]),
    reason: z.string().min(1).nullable(),
    checkedAt: z.string().datetime().nullable(),
    protocolVersion: z.number().int().positive().nullable(),
    attestedRunnerProfiles: z.array(AttestedRunnerProfileSchema).max(MAX_ATTESTED_RUNNER_PROFILES).readonly().optional(),
    readOnlySession: AdapterSmokeReadOnlySessionSchema,
    conversationV1: ConversationSmokeV1Schema.optional(),
    // ADR-130: capabilityEnforcement is a simple dimension (no probe version /
    // staleness) — distinct from the richer read-only-session evidence.
    capabilityEnforcement: z
      .object({
        status: z.enum(["not_required", "pending", "ok", "skipped", "error"]),
        reason: z.string().min(1).nullable(),
        checkedAt: z.string().datetime().nullable(),
        protocolVersion: z.number().int().positive().nullable(),
      })
      .strict(),
    // ADR-255 (P6/EDGE-DAD-01): optional native subagent prohibition smoke
    // evidence bound to host, adapter version, mode, policy digest, and resume.
    nativeSubagentProhibition: z
      .object({
        status: z.enum([
          "not_required",
          "pending",
          "ok",
          "skipped",
          "error",
          "stale",
        ]),
        reason: z.string().min(1).nullable(),
        checkedAt: z.string().datetime().nullable(),
        probeVersion: z.number().int().positive().nullable(),
        hostId: z.string().min(1).nullable(),
        adapterVersion: z.string().min(1).nullable(),
        mode: z.enum(["native", "isolated"]).nullable(),
        policyDigest: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .nullable(),
        resumeVerified: z.boolean().nullable(),
        staleReason: z.enum(["probe_contract", "freshness"]).nullable(),
      })
      .strict()
      .optional(),
    // ADR-182: informational family-level steering evidence from the smoke
    // cache; `supported: null` = no evidence. The per-session advertisement is
    // what the manager acts on.
    steering: z
      .object({
        supported: z.boolean().nullable(),
        checkedAt: z.string().datetime().nullable(),
      })
      .strict(),
  })
  .strict();

export const SupervisorDiagnosticsResponseSchema = z
  .object({
    status: z.literal("ready"),
    version: z.string().min(1),
    checkedAt: z.string().datetime(),
    adapters: z.array(
      z
        .object({
          id: ExecutorAgentSchema,
          binary: z.string().min(1),
          source: z.enum(["path", "override"]),
          path: z.string().min(1).nullable(),
          available: z.boolean(),
          version: z.string().min(1).nullable(),
          error: z.string().min(1).nullable(),
          smoke: AdapterSmokeDiagnosticSchema,
        })
        .strict(),
    ),
    envRefs: z.array(
      z
        .object({
          name: envNameSchema,
          present: z.boolean(),
        })
        .strict(),
    ),
    workloadReadiness: z
      .object({
        ghCli: z
          .object({
            available: z.boolean(),
            authenticated: z.boolean(),
            reason: z
              .enum(["gh_cli_missing", "gh_auth_missing", "gh_probe_timeout"])
              .nullable(),
            checkedAt: z.string().datetime(),
          })
          .strict(),
        allowedMcpDigests: z
          .array(z.string().regex(/^[a-f0-9]{64}$/u))
          .max(256),
      })
      .strict()
      .optional(),
  })
  .strict();

export type SupervisorDiagnosticsResponse = z.infer<
  typeof SupervisorDiagnosticsResponseSchema
>;

// ADR-182: what the session's ACP connection advertised on `initialize`.
export type SessionCapabilities = {
  steering: { supported: boolean };
};

export type SessionRecord = {
  purpose?: ConversationSession["purpose"];
  sessionId: string;
  processGroup?: number;
  processOwnerToken?: string;
  adapterPid?: number;
  processContext?: HostProcessContext;
  drainSessionOutput?: () => void;
  adapter: ExecutorAgent;
  contextWindowAdvisory?: "window_unverified";
  runId: string;
  projectSlug: string;
  stepId: string;
  nodeAttemptId?: string;
  // M42 (ADR-114): logical Flow session this record serves ("default" for a
  // single-session run), echoed from StartSessionRequest.sessionName.
  sessionName: string;
  status: SessionStatus;
  pid: number;
  startedAt: string;
  exitedAt?: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  logPath: string;
  runFileRoot?: WorkspaceFileRoot;
  // Session-bound roots for prompt content-block URI confinement (set at
  // creation; a per-prompt caller cannot change them). See prompt-confinement.ts.
  worktreePath: string;
  repoPath?: string;
  // ADR-097: project-less local-package session — the sole confinement root.
  confineRoot?: string;
  monotonicId: number;
  acpSessionId?: string;
  // ADR-166: the adopted handle this session runs in, and the fence of the
  // `session.create` command that spawned it.
  executionWorkspaceId: string;
  workspaceGeneration?: number;
  workspaceOwnershipKind?: "host_owned";
  assignmentId: string;
  assignmentEpoch: number;
  createdByCommandId: string;
  /** Deadline from the original accepted isolation intent, valid on this boot only. */
  readonly isolationExpiresAt?: string;
  activePromptCommandId?: string;
  activePromptCommandIds?: Set<string>;
  injectedSteerViewIds?: Map<string, string>;
  // ADR-182: recorded from `initialize` when the ACP connection attaches.
  capabilities?: SessionCapabilities;
  // Local to this ACP connection. A resumed session negotiates afresh.
  promptImageSupported?: boolean;
  // ADR-182 stdin-order barrier: set while a steer's ACP call is in flight so
  // the next prompt is never written to the adapter before the steer answers.
  steerInFlight?: Promise<void>;
  outputDrained?: Promise<void>;
  outputEventReservationId?: string;
  stopOutputForTeardown?: () => void;
  outputTeardownStarted?: boolean;
  outputPaused?: boolean;
  // ADR-183: epoch ms of the first unanswered capacity wait; cleared on wake.
  outputPausedSince?: number;
  outputTerminal?: Promise<void>;
  // Bounded ACP permission continuations settle after terminal purge.
  settlePermissionCallbacks?: () => Promise<void>;
  terminalPublished?: boolean;
  outputFailure?: SupervisorErrorBody;
  abortOutput?: (error: SupervisorError) => void;
  // ADR-166: set when a command with a HIGHER assignment epoch evicted this
  // session; its pending prompt answers 409 FENCED instead of a stop reason.
  fencedByEpoch?: number;
  // M30 (ADR-078 L2): true while a read-only gate-chat prompt is in flight on
  // this session — drives the requestPermission auto-reject.
  readOnlyTurn?: boolean;
  // M34 (ADR-090 L1): the whole session is read-only — every permission
  // request is decided inline (write-class denied, read-safe approved); no
  // file/shell deferred is created; operational MAIster MCP uses ordinary HITL.
  readOnlySession?: boolean;
  agentKind?: "code_delivery" | "operational";
  // B1 (execution-policy permissions=auto_approve): auto-select the allow
  // option for every permission request in this session, BELOW the read-only
  // layers. Resolved from the run's execution_policy snapshot in spawn.ts.
  autoApprovePermissions?: boolean;
  // M34 lifecycle: reap the idle adapter on a clean `end_turn` — set only for
  // one-shot (non-persistent) standalone agent sessions. See StartSessionRequest.
  reapOnEndTurn?: boolean;
  // ADR-108 (M40): the resolved guardrail rule set for this session. Arms the
  // universal supervisor interceptor; absent → the interceptor is a no-op
  // (byte-identical to a pre-hook run). Mirrors StartSessionRequest.hooksConfig.
  hooksConfig?: HooksConfig;
  // ADR-130: the derived capability-enforcement set for this session. Arms the
  // capability_guard interceptor; absent → capability_guard is inert. Mirrors
  // StartSessionRequest.enforcementProfile.
  enforcementProfile?: SessionEnforcementProfile;
  // ADR-130: out-of-profile denial counter — reset only by an in-profile ALLOW
  // (a governed call that cleared the allow-list). An UNGOVERNED pass_through call
  // does NOT reset it (deliberate: an agent must not evade the breaker by
  // interleaving reads between forbidden calls). The Nth
  // (enforcementProfile.escalationThreshold) latches a halt. In-memory only (lost
  // on crash, reset on resume) — mirrors the M40 counters.
  capabilityDenyCount?: number;
  // ADR-130: D5 always-ask sentinel — WRITE_KINDS toolCallIds announced by a
  // streaming `tool_call` (status:"pending") that have NOT yet reached the
  // always-ask seam. An id is added when the pending write streams and removed
  // when it reaches `requestPermission` (arbitrated). The sentinel halts iff such
  // an id is still present when its execution `tool_call_update`
  // (status completed|failed) arrives — i.e. the adapter ran a write without ever
  // asking. Keyed off the EXECUTION event (which post-dates requestPermission),
  // NOT the pre-permission pending notification, so a legitimately arbitrated
  // write never false-halts on its own streamed announcement.
  capabilityPendingWriteIds?: Set<string>;
  // ADR-108 (M40): in-memory guardrail counters — lost on supervisor crash (run
  // reconciled Crashed) and reset on resume (a respawn builds a fresh record).
  lastToolCallSig?: string;
  repeatCount?: number;
  turnsSinceProgress?: number;
  noProgressState?: ProgressState;
  intentionalStopRequested?: boolean;
  // ADR-108 (M40): set once a repetition/no_progress halt fires; every later
  // permission request is cancelled until the web tier checkpoints (the
  // supervisor never self-kills on a trip — D1).
  hookHalted?: boolean;
  hookHaltRule?: HookRule;
  // ADR-108 (M40): WARN-once-per-session guard for the kind-only path-guard
  // fallback (adapters that do not populate toolCall.locations).
  hookFallbackWarned?: boolean;
  // ADR-157: the read-only sibling-repo mounts materialized for this session.
  // Arms the UNCONDITIONAL L2 write guard in the permission handler (not opt-in
  // via hooksConfig — read-only is the mount's whole point) and the prompt
  // preamble. Absent/empty → both are inert.
  contextMounts?: ContextMount[];
  workspacePackageInstructions?: string;
  runtimeOutputObjectIds?: string[];
  sealMode?: "fail_fast" | "report_all";
  /** Latest sealed revision metadata per base predeclared objectId (ADR-252 `report_all`). */
  runtimeOutputLatest?: Map<string, { objectId: string; sha256: string }>;
  // ADR-157: the mount preamble is rendered onto the FIRST prompt of this
  // session only. A resume rebuilds this record, so a respawn re-grounds.
  contextMountPreambleSent?: boolean;
  // ADR-157: WARN-once-per-session guard for a write-class call whose path the
  // adapter never reported (no toolCall.locations) — the mount guard cannot
  // verify such a call, and L3 (terminal dirty check) is the backstop.
  contextMountFallbackWarned?: boolean;
  // Private conversation sessions are strictly one-shot: remember the first
  // admitted prompt commandId so a second distinct prompt cannot reuse the
  // session, and record end-turn result.usage without emitting raw session.line.
  conversationPromptCommandId?: string;
  recordPromptUsage?: (result: unknown) => void;
  // Interrupt (session/cancel): set by POST /sessions/:id/cancel just before the
  // protocol-level cancel notification, so the in-flight prompt's `cancelled`
  // stop reason is classified as a user interrupt (turn ends, session stays
  // live) rather than an unexpected protocol abort (which marks the run crashed).
  // Cleared once the prompt request settles.
  cancelRequested?: boolean;
};

// ADR-166: the `GET /sessions` projection. Host-private paths (`logPath`,
// `worktreePath`, `repoPath`, `confineRoot`, `contextMounts`) never leave the
// host; the web tier addresses the workspace through `executionWorkspaceId`.
export type SessionListEntry = Pick<
  SessionRecord,
  | "sessionId"
  | "adapter"
  | "runId"
  | "projectSlug"
  | "stepId"
  | "nodeAttemptId"
  | "sessionName"
  | "status"
  | "pid"
  | "processGroup"
  | "adapterPid"
  | "startedAt"
  | "exitedAt"
  | "exitCode"
  | "signal"
  | "monotonicId"
  | "acpSessionId"
  | "executionWorkspaceId"
  | "assignmentId"
  | "assignmentEpoch"
  | "createdByCommandId"
> & { capabilities: SessionCapabilities };

export function sessionSteeringSupported(record: SessionRecord): boolean {
  return record.capabilities?.steering.supported === true;
}

export function toSessionListEntry(record: SessionRecord): SessionListEntry {
  return {
    sessionId: record.sessionId,
    adapter: record.adapter,
    runId: record.runId,
    projectSlug: record.projectSlug,
    stepId: record.stepId,
    nodeAttemptId: record.nodeAttemptId,
    sessionName: record.sessionName,
    status: record.status,
    pid: record.pid,
    ...(record.processGroup ? { processGroup: record.processGroup } : {}),
    ...(record.adapterPid ? { adapterPid: record.adapterPid } : {}),
    startedAt: record.startedAt,
    exitedAt: record.exitedAt,
    exitCode: record.exitCode,
    signal: record.signal,
    monotonicId: record.monotonicId,
    acpSessionId: record.acpSessionId,
    executionWorkspaceId: record.executionWorkspaceId,
    assignmentId: record.assignmentId,
    assignmentEpoch: record.assignmentEpoch,
    createdByCommandId: record.createdByCommandId,
    capabilities: {
      steering: { supported: sessionSteeringSupported(record) },
    },
  };
}

export type PermissionOptionDescriptor = {
  optionId: string;
  kind?: string;
  name?: string;
};

export type SessionTextFrameEvents = readonly [
  Extract<SessionEvent, { type: "session.line" }>,
  Extract<SessionEvent, { type: "session.update" }>,
];

export type SessionEvent =
  | {
      type: "session.content";
      sessionId: string;
      monotonicId: number;
      eventType: string;
      contentRef: SessionContentReference;
    }
  | {
      type: "session.line";
      sessionId: string;
      monotonicId: number;
      line: string;
      contextUsageOnly?: true;
    }
  | {
      type: "session.update";
      sessionId: string;
      monotonicId: number;
      update: unknown;
      contextReplay?: true;
    }
  | {
      type: "session.permission_request";
      sessionId: string;
      monotonicId: number;
      requestId: string;
      options: ReadonlyArray<PermissionOptionDescriptor>;
      toolCall: unknown;
    }
  // ADR-108 (M40): a guardrail rule tripped at the supervisor ACP seam. `deny`
  // (path_guard) is resolved inline and the run continues; `halt` (repetition /
  // no_progress) is escalated by the web tier (checkpoint + NeedsInput). The web
  // consumer branches on `disposition`. `toolCall` is present for pre_tool_call
  // rules (path_guard / repetition), null for no_progress.
  | {
      type: "session.hook_trip";
      sessionId: string;
      monotonicId: number;
      rule: HookRule;
      diagnostics?: NoProgressDiagnostics;
      lifecycle: HookLifecycle;
      disposition: HookDisposition;
      toolCall: unknown;
    }
  | {
      type: "session.exited";
      sessionId: string;
      monotonicId: number;
      exitCode: number;
      // M8 T4 + T17: optional reason — `"checkpoint"` for sweeper-/
      // checkpoint-endpoint-driven exits, `"intentional"` for plain
      // DELETE /sessions/:id. Absent on natural process exit (process
      // ran to completion). Web tier branches: `"checkpoint"` triggers
      // `markCheckpointed` reconciliation; `"intentional"` is the plain
      // operator-cancel path. ADR-166: `"fenced"` = evicted by a command with a
      // higher assignment epoch.
      reason?: "checkpoint" | "intentional" | "fenced";
      stopReason?: HookRule | "checkpoint";
      // ADR-180 / ADR-183: diagnostic only — present exactly when the host
      // itself started the teardown: its absolute permission cap, or a
      // producer paused by outbox pressure past its bound. Nothing branches on
      // it, and it is deliberately NOT a new `reason` value: the web's SSE
      // decoder validates `reason` against the three above and drops the
      // whole terminal event for anything else.
      cause?: "permission_cap" | "outbox_pressure";
    }
  // ADR-166: command acceptance / completion for the enveloped session routes
  // — the durable completion signal that is NOT the long-lived HTTP response.
  | {
      type: "session.command";
      sessionId: string;
      monotonicId: number;
      commandId: string;
      kind: (typeof SESSION_COMMAND_KINDS)[number];
      phase: "accepted" | "completed";
      status?: "succeeded" | "failed" | "fenced";
      result?: Record<string, unknown>;
      error?: SupervisorErrorBody;
    }
  | {
      type: "session.crashed";
      sessionId: string;
      monotonicId: number;
      exitCode: number | null;
      signal: NodeJS.Signals | null;
    }
  // M30 (ADR-078 DD4): answer-only gate-chat turn — rendered in the chat
  // surface, never the flow timeline. Emitted at gate-chat prompt completion
  // with the accumulated agent reply; `mutationReverted` stays unset here
  // (the web-side L3 sensor owns it on the persisted row).
  | {
      type: "session.chat_turn";
      sessionId: string;
      monotonicId: number;
      hitlRequestId: string;
      role: "user" | "agent";
      body: string;
      seq?: number;
      mutationReverted?: boolean;
    };

export type SupervisorErrorCode =
  | "PRECONDITION"
  | "SPAWN"
  | "EXECUTOR_UNAVAILABLE"
  | "ACP_PROTOCOL"
  | "CHECKPOINT"
  | "CRASH"
  | "HITL_TIMEOUT"
  // ADR-166: stale assignment epoch at the execution boundary (HTTP 409).
  | "FENCED"
  // ADR-182: a definitive `session.steer` refusal (HTTP 409), never retried.
  | "CONFLICT";

export class SupervisorError extends Error {
  readonly code: SupervisorErrorCode;
  // ADR-166: typed refusal discriminator passed through to the web tier's
  // MaisterError.details — tests assert the token, never the message.
  readonly details?: SupervisorErrorDetails;

  constructor(
    code: SupervisorErrorCode,
    message: string,
    options?: ErrorOptions & { details?: SupervisorErrorDetails },
  ) {
    super(message, options);
    this.name = "SupervisorError";
    this.code = code;
    this.details = options?.details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isSupervisorError(err: unknown): err is SupervisorError {
  return err instanceof SupervisorError;
}

export type SupervisorErrorBody = {
  code: SupervisorErrorCode;
  message: string;
  details?: SupervisorErrorDetails;
};

export function errorBody(err: SupervisorError): SupervisorErrorBody {
  return err.details
    ? { code: err.code, message: err.message, details: err.details }
    : { code: err.code, message: err.message };
}

export function httpStatusForCode(code: SupervisorErrorCode): number {
  switch (code) {
    case "PRECONDITION":
    case "FENCED":
    case "CONFLICT":
      return 409;
    case "EXECUTOR_UNAVAILABLE":
      return 503;
    case "HITL_TIMEOUT":
      return 410;
    case "SPAWN":
    case "ACP_PROTOCOL":
    case "CHECKPOINT":
    case "CRASH":
      return 500;
  }
}
