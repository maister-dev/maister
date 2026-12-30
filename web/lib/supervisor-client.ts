import "server-only";

import type { NoProgressDiagnostics } from "@/lib/runs/no-progress-diagnostics";
import type { IsolationApplied } from "../../runtime/execution-isolation";
import type { WorkspaceFileValidation } from "../../runtime/repository-path";
import type { ClaudeNativePermissions } from "../../runtime/claude-native-permissions";
import type { SharedMediaReceipt, SharedMediaWrite } from "../../runtime/s3-media-store";
import type { LivePreviewContainer, LivePreviewProfile } from "../../runtime/live-preview-profile";
import type { McpDistribution, McpPreparationReceipt } from "../../runtime/mcp-distribution";
import type {
  AddressedPackageSkill,
  PackageSkillView,
} from "../../runtime/package-skill-tree";
import type {
  WorkspaceChangeSummary,
  WorkspaceChangeSummaryQuery,
  WorkspaceCheckpointRequest,
  WorkspaceRestoreRequest,
  WorkspaceRetainedRequest,
  WorkspacePublicationTarget,
  WorkspacePublicationObservation,
  WorkspaceReviewFingerprint,
  WorkspaceRevisionObservation,
  WorkspaceSourceRefPage,
} from "../../runtime/workspace-prepare";
import type { WorkspaceCommandReceipt, WorkspaceCommandRequest, WorkspaceDiffQuery, WorkspaceEvidenceObject, WorkspaceLogQuery, WorkspaceMaterializeRequest, WorkspacePrepareRequest, WorkspaceStatus, WorkspaceWorkloadRequest, WorkspaceCancelWorkloadRequest, WorkspaceWorkloadRetirementReceipt } from "../../runtime/workspace-prepare";
import type { WorkspaceIntegrityRequest } from "../../runtime/operational-workspace";
import type { WorkspaceAttachmentCapture, WorkspaceAttachmentSeal, WorkspaceChangePreview, WorkspaceChangeQuery, WorkspaceFileMediaQuery } from "../../runtime/workspace-change-preview";
import type { WorkspacePullRequestQuery, WorkspacePullRequestStatus } from "../../runtime/workspace-prepare";
import type {
  WorkspacePublicationRequest,
  WorkspacePublicationSnapshot,
} from "../../runtime/workspace-publication";
import type {
  WaitHeadObservation,
  WaitHeadObservationRequest,
} from "../../runtime/wait-head";
import type {
  PlatformStatus,
  PlatformUnavailableReason,
  RuntimeEventCloseReason,
} from "@/types/platform-status";
import type { AgentMcpServer } from "@/lib/capabilities/agent-map";
import type { ContextMountSnapshot } from "@/lib/context-mounts/types";
import type { SessionEnforcementProfile } from "@/lib/flows/enforcement-profile";
import type { HooksConfig } from "@/lib/flows/hooks-config";
import type {
  RuntimeObjectContent,
  RuntimeObjectContentStream,
} from "@/lib/execution-host/contracts";
import type { SelectedExecutionEndpoint } from "@/lib/execution-host/selected-endpoint";

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

import pino from "pino";
import {
  Agent,
  Request as UndiciRequest,
  fetch as undiciFetch,
  type RequestInit as UndiciRequestInit,
  type Response as UndiciResponse,
} from "undici";
import { z } from "zod";

import {
  parseCommandReceiptV2,
  type CommandReceiptV2,
} from "../../runtime/command-evidence";
import {
  CAPABILITY_PROFILE_HEADER,
  EXECUTION_ISOLATION_HEADER,
  WORKSPACE_BRANCH_UPDATE_HEADER,
  WORKSPACE_GIT_RECOVERY_HEADER,
  OPERATIONAL_WORKSPACE_HEADER,
  WORKSPACE_OUTPUT_VERIFICATION_HEADER,
  EXECUTION_HOST_KEY_HEADER,
  EXECUTION_HOST_KEY_PATTERN,
  WORKLOAD_WEB_ORIGIN_HEADER,
} from "../../runtime/execution-host-address";
import { GIT_OBJECT_ID } from "../../runtime/wait-head";
import {
  CONVERSATION_DIAGNOSTICS_HEADER,
  ConversationSmokeV1Schema,
} from "../../runtime/conversation-smoke";
import type {
  WorkspaceOutputVerificationRequest,
  WorkspaceOutputVerificationResponse,
} from "../../runtime/workspace-output-verification";
import {
  parseExecutionHostCapabilities,
  STRUCTURED_ASK_FILE_RUNNER,
  type ExecutionHostCapabilitiesWire,
} from "../../runtime/structured-ask-capability";
import {
  MAX_OBJECT_RESPONSE_BYTES,
  parseObjectContentLength,
} from "../../runtime/object-integrity";

import {
  assertRuntimeObjectResponseIdentity,
  runtimeObjectResponseIntegrityError,
  verifyRuntimeObjectResponse,
} from "@/lib/execution-host/runtime-object-response";
import { ADAPTER_IDS, type AdapterId } from "@/lib/acp-runners/adapter-support";
import { contextMountsToWire } from "@/lib/context-mounts/types";
import {
  isMaisterError,
  MaisterError,
  type MaisterErrorCode,
} from "@/lib/errors";
import { configuredSelectedExecutionEndpoint } from "@/lib/execution-host/selected-endpoint";
import { legacyReceiptInFlight } from "@/lib/execution-host/receipt-primitives";
import {
  WorkspaceRepositoryFilesSchema,
  WorkspaceChangePreviewSchema,
  WorkspaceMediaEvidenceSchema,
  WorkspacePrepareAcceptanceSchema,
  WorkspaceCommandReceiptSchema,
  WorkspaceWorkloadRetirementReceiptSchema,
  WorkspaceEvidenceObjectSchema,
  WorkspaceAttachmentSealSchema,
  WorkspaceOutputVerificationResponseSchema,
  WorkspacePublicationTargetSchema,
  WorkspacePullRequestStatusSchema,
  WorkspaceChangeSummarySchema,
  WorkspaceReviewFingerprintSchema,
  WorkspaceRevisionObservationSchema,
  WorkspaceSourceRefPageSchema,
  WorkspaceStatusSchema,
} from "@/lib/execution-host/workspace-prepare-schema";
import {
  DEFAULT_EVENT_STREAM_LAG_AGE_MS,
  isHostBacklogLagEligible,
} from "@/lib/execution-host/events/lag";
import { NEW_WORK_REFUSALS } from "@/types/platform-status";

const logger = pino({
  name: "supervisor-client",
  level: process.env.LOG_LEVEL ?? "info",
});
const supervisorEndpointScope = new AsyncLocalStorage<SelectedExecutionEndpoint>();

/** Preserve the selected origin and stable key for the full async wire call. */
export function withPinnedSupervisorEndpoint<T>(endpoint: SelectedExecutionEndpoint, action: () => T): T {
  return supervisorEndpointScope.run(endpoint, action);
}

function supervisorEndpoint(): SelectedExecutionEndpoint | null {
  return supervisorEndpointScope.getStore() ?? configuredSelectedExecutionEndpoint();
}

const DEFAULT_BASE_URL = "http://localhost:7777";
const DEFAULT_HEALTH_TIMEOUT_MS = 1_000;
// /diagnostics probes every adapter binary (~0.75 s idle on a five-adapter
// host); under the 1 s health budget the admin reconcile and create-time
// readiness silently degraded to "unavailable" whenever the host was busy.
const DEFAULT_DIAGNOSTICS_TIMEOUT_MS = 5_000;
const longLivedDispatcher = new Agent({
  headersTimeout: 0,
  bodyTimeout: 0,
});
const binaryDispatcher = new Agent({
  headersTimeout: 10_000,
  bodyTimeout: 10_000,
});

export type SupervisorExecutorInput = {
  agent: AdapterId;
  model: string;
  env?: Record<string, string>;
};

export type SupervisorAdapterLaunchInput = {
  env?: Record<string, string>;
  preArgs?: string[];
  postArgs?: string[];
};

export type SupervisorRunnerInput = {
  version: 1;
  runnerId: string;
  adapter: AdapterId;
  capabilityAgent: AdapterId;
  model: string;
  provider:
    | { kind: "anthropic" }
    | {
        kind: "anthropic_compatible";
        baseUrl?: string;
        authTokenEnv?: string;
      }
    | { kind: "openai" }
    | {
        kind: "openai_compatible";
        baseUrl?: string;
        apiKeyEnv?: string;
        wireApi?: "responses";
      }
    | { kind: "google_gemini"; apiKeyEnv?: string }
    | {
        kind: "google_vertex";
        projectId?: string;
        location?: string;
        apiKeyEnv?: string;
      }
    | { kind: "google_gateway"; baseUrl?: string; apiKeyEnv?: string }
    | { kind: "agent_native" };
  permissionPolicy: "default" | "dangerously_skip_permissions";
  env?: Record<string, string>;
};

// ADR-166 (strict): the `session.create` payload minus its workspace address —
// `CreateSessionPayload` (execution-host contracts) adds the opaque
// `executionWorkspaceId`. Every path the host needs (cwd, confinement roots,
// run dir, context mounts) derives from the adopted handle; only the
// `workspace.adopt` payload built in `execution-host/adoption.ts` carries one.
export type CreateSessionInput = {
  purpose?: "project_agent_conversation";
  packageSkillView?: PackageSkillView;
  addressedPackageSkills?: readonly AddressedPackageSkill[];
  validateWorkspaceFiles?: readonly WorkspaceFileValidation[];
  stepId: string;
  nodeAttemptId?: string;
  // M42 (ADR-114): the logical Flow session this ACP process serves — stamped
  // into canonical usage and session events. Absent → supervisor defaults to "default".
  sessionName?: string;
  executor: SupervisorExecutorInput;
  runner?: SupervisorRunnerInput;
  resumeSessionId?: string;
  workspaceFileChecks?: readonly string[];
  capabilityProfileObjectId?: string;
  capabilityInstructionsObjectId?: string;
  claudePermissions?: ClaudeNativePermissions;
  outputObjects?: SupervisorRuntimeOutputBinding[];
  sealMode?: "fail_fast" | "report_all";
  adapterLaunch?: SupervisorAdapterLaunchInput;
  mcpServers?: AgentMcpServer[];
  // M34 (ADR-090 L1): session-scoped read-only — the supervisor auto-denies
  // write-class tool permission requests for the whole session. Used for
  // none/repo_read platform-agent runs; operational MAIster MCP retains HITL.
  readOnlySession?: boolean;
  agentKind?: "code_delivery" | "operational";
  // B1 (execution-policy permissions=auto_approve): the supervisor auto-selects
  // the allow option for every permission request in this session (below the
  // read-only layers). Derived from the run's execution_policy snapshot.
  autoApprovePermissions?: boolean;
  // M34 lifecycle: reap the idle adapter on a clean `end_turn` for a one-shot
  // (non-persistent) standalone agent session, so the run finalizes/parks
  // instead of lingering `Running` and leaking an agent slot.
  reapOnEndTurn?: boolean;
  // ADR-108 (M40): resolved guardrail rule set. The supervisor arms the hook
  // interceptor (path_guard / repetition / no_progress) for this session; each
  // rule key is optional and an absent key means that rule is not armed.
  hooksConfig?: HooksConfig;
  // ADR-130: derived capability-enforcement set. The supervisor arms the
  // capability_guard interceptor (strict tools/mcps by tool identity) for this
  // session; absent → capability_guard is inert.
  enforcementProfile?: SessionEnforcementProfile;
};

export type CreateSessionResult = {
  sessionId: string;
  acpSessionId: string;
} & (
  // Older hosts predate the steering advertisement (ADR-182).
  | { pid: number; steeringSupported?: boolean; isolationApplied?: never }
  | { pid?: never; steeringSupported: boolean; isolationApplied: IsolationApplied }
);

export type PromptStopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  // Interrupt (session/cancel): a user-requested cancel ends the turn cleanly —
  // the session stays live and the scratch dialog returns to WaitingForUser.
  | "cancelled";

export type PromptResult = {
  stopReason: PromptStopReason;
  meta?: unknown;
  runtimeObjects?: RuntimeObjectWireMetadata[];
  runtimeObjectOutcomes?: Array<{
    objectId: string;
    status:
      | "sealed"
      | "already_sealed"
      | "revision_sealed"
      | "missing"
      | "invalid"
      | "storage_unavailable";
    revisionObjectId?: string;
    metadata?: RuntimeObjectWireMetadata;
    reason?: string;
  }>;
};

export type SupervisorRuntimeOutputBinding = {
  objectId: string;
  kind:
    | "session_log"
    | "raw_transcript"
    | "cost_diagnostic"
    | "checkpoint"
    | "attachment"
    | "capability_profile"
    | "agent_memory_snapshot"
    | "node_result"
    | "evidence"
    | "generated_artifact"
    | "plan_review"
    | "diagnostic";
  logicalName: string;
  mimeType: string;
  generation: number;
  retentionClass: "run" | "delivery" | "ephemeral";
  expiresAt?: string | null;
  envName:
    | "MAISTER_OUTPUT_FILE"
    | "MAISTER_PLAN_DOCUMENT_FILE"
    | "MAISTER_PLAN_REVIEW_FILE";
};

// T5.4: structured ACP prompt content the web tier assembles (text + a
// worktree-confined file reference). Mirrors the ACP ContentBlock fields the
// web emits; the supervisor validates + forwards verbatim. `prompt` stays the
// string fallback (and the human-readable transcript record).
export type PromptContentBlock =
  | { type: "text"; text: string }
  | {
      type: "resource_link";
      uri: string;
      name: string;
      mimeType?: string;
      description?: string;
    }
  // A manager-owned opaque object reference. The supervisor resolves it to a
  // confined file URI only after checking the run and assignment fence; this
  // variant is never forwarded to ACP verbatim.
  | {
      type: "runtime_object";
      objectId: string;
      name: string;
      mimeType?: string;
      description?: string;
    }
  // Negotiated workspace-relative file reference (ADR-245): resolved and
  // confined strictly on the owning supervisor into a turn-bound private
  // read-only view; never forwarded to ACP verbatim.
  | {
      type: "workspace_file_ref";
      relativePath: string;
      ordinal: number;
      name?: string;
      mimeType?: string;
      description?: string;
    };

export type SendPromptInput = {
  stepId: string;
  nodeAttemptId?: string;
  prompt: string;
  contentBlocks?: PromptContentBlock[];
  // M30 (ADR-078 L2): answer-only gate-chat turn — the supervisor
  // auto-rejects unambiguous mutating toolCall kinds while it is in flight.
  readOnlyTurn?: boolean;
};

// The `GET /sessions` projection (mirrors `SessionListEntry` in
// supervisor/src/types.ts). Host-private paths never cross the wire.
export type SupervisorSessionRecord = {
  sessionId: string;
  adapter?: string;
  runId: string;
  projectSlug: string;
  stepId: string;
  nodeAttemptId?: string;
  sessionName?: string;
  status: "live" | "exited" | "crashed";
  pid: number;
  processGroup?: number;
  adapterPid?: number;
  startedAt: string;
  exitedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  monotonicId: number;
  // M8 T6: keep-alive sweeper looks up sessions by acpSessionId. This
  // is the post-newSession ACP-level id the supervisor stored on
  // record.acpSessionId; mirrors supervisor/src/types.ts.
  acpSessionId?: string;
  // ADR-166: the adopted handle this session runs in and the fence of the
  // `session.create` command that spawned it.
  executionWorkspaceId?: string;
  assignmentId?: string;
  assignmentEpoch?: number;
  createdByCommandId?: string;
  // ADR-182: what the connection advertised on `initialize`.
  capabilities?: { steering?: { supported?: boolean } };
};

export type SupervisorModelCatalogDraft = {
  adapter: AdapterId;
  provider: Record<string, unknown>;
};

export type SupervisorModelCatalog = {
  models: { id: string; displayName?: string; origins: string[] }[];
  sources: {
    kind: string;
    status: "ok" | "skipped" | "error";
    reason?: string;
    count?: number;
  }[];
  resolvedAt: string;
  ttlSeconds: number;
};

// ADR-166 (Implemented): the durable execution-host identity reported on
// `/health`. Optional on the transport parse so a pre-ADR-166 supervisor still
// reads as ready; the registrar (lib/execution-host) REQUIRES it to register.
export const ExecutionHostIdentitySchema = z
  .object({
    hostKey: z.string().regex(EXECUTION_HOST_KEY_PATTERN),
    bootId: z.string().guid(),
    protocolVersion: z.literal(1),
  })
  .strict();

export type ExecutionHostIdentity = z.infer<typeof ExecutionHostIdentitySchema>;

export const ExecutionHostDataPlaneCapabilitiesSchema: z.ZodType<ExecutionHostCapabilitiesWire> =
  z.unknown().transform((raw, ctx) => {
    const parsed = parseExecutionHostCapabilities(raw);

    if (!parsed.ok) {
      ctx.addIssue({
        code: "custom",
        message: `invalid execution-host capabilities: ${parsed.reason}`,
      });

      return z.NEVER;
    }

    return parsed.value;
  });

export type ExecutionHostDataPlaneCapabilities = ExecutionHostCapabilitiesWire;

export const SupervisorHealthSchema = z
  .object({
    status: z.literal("ready"),
    host: ExecutionHostIdentitySchema.optional(),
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
    stream: z
      .object({
        streamId: z.string().min(1),
        headSequence: z
          .string()
          .regex(/^(0|[1-9][0-9]{0,18})$/)
          .refine(
            (value) => BigInt(value) <= (1n << 63n) - 1n,
            "headSequence exceeds signed BIGINT",
          )
          .nullable(),
        unacknowledgedCount: z.number().int().nonnegative().safe(),
        retainedCount: z.number().int().nonnegative().safe(),
        pressured: z.boolean(),
        oldestUnacknowledgedAgeMs: z
          .number()
          .int()
          .nonnegative()
          .safe()
          .nullable(),
        // ADR-167 amendment 2026-09-25: optional so an older host, which
        // omits them, still parses; validated whenever present.
        subscriberPauses: z.number().int().nonnegative().safe().optional(),
        closes: z
          .object({
            disconnect: z.number().int().nonnegative().safe(),
            protocol: z.number().int().nonnegative().safe(),
            floor: z.number().int().nonnegative().safe(),
            shutdown: z.number().int().nonnegative().safe(),
          } satisfies Record<RuntimeEventCloseReason, z.ZodTypeAny>)
          .passthrough()
          .optional(),
        // ADR-183: the host's current pressure episode, null while not
        // pressured. Optional so an older host, which omits it, still parses.
        pressure: z
          .object({
            since: z.string().datetime(),
            unacknowledgedCountAtStart: z.number().int().nonnegative().safe(),
            unacknowledgedBytesAtStart: z.number().int().nonnegative().safe(),
            episodes: z.number().int().nonnegative().safe(),
          })
          .passthrough()
          .nullable()
          .optional(),
        // ADR-183 amendment 2026-09-28: what refuses new work now, or null.
        // Optional so an older host, which omits it, still parses.
        newWorkRefusedBy: z.enum(NEW_WORK_REFUSALS).nullable().optional(),
      })
      .passthrough()
      .superRefine((value, ctx) => {
        if (value.pressured && value.newWorkRefusedBy === null) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["newWorkRefusedBy"],
            message: "a pressured host refuses new work",
          });
        }
        if (
          value.pressure !== undefined &&
          (value.pressure === null) === value.pressured
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["pressure"],
            message: "pressure must be null exactly when pressured is false",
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
      })
      .optional(),
  })
  .passthrough();

const ReadOnlySmokeEvidenceBaseSchema = z
  .object({
    reason: z.string().nullable(),
    checkedAt: z.string().datetime().nullable(),
    protocolVersion: z.number().int().positive().nullable(),
    probeVersion: z.number().int().positive().nullable(),
  })
  .strict();

const ReadOnlySmokeEvidenceSchema = z.discriminatedUnion("status", [
  ReadOnlySmokeEvidenceBaseSchema.extend({
    status: z.literal("stale"),
    staleReason: z.enum(["probe_contract", "freshness"]),
  }).strict(),
  ReadOnlySmokeEvidenceBaseSchema.extend({
    status: z.enum(["not_required", "pending", "ok", "skipped", "error"]),
    staleReason: z.null(),
  }).strict(),
]);

export const SupervisorDiagnosticsSchema = z
  .object({
    status: z.literal("ready"),
    version: z.string().min(1),
    checkedAt: z.string().datetime(),
    adapters: z.array(
      z
        .object({
          id: z.enum(ADAPTER_IDS),
          binary: z.string().min(1),
          source: z.enum(["path", "override"]),
          path: z.string().nullable(),
          available: z.boolean(),
          version: z.string().nullable(),
          error: z.string().nullable(),
          smoke: z
            .object({
              status: z.enum([
                "not_required",
                "pending",
                "ok",
                "skipped",
                "error",
              ]),
              reason: z.string().nullable(),
              checkedAt: z.string().datetime().nullable(),
              protocolVersion: z.number().int().positive().nullable(),
              readOnlySession: ReadOnlySmokeEvidenceSchema,
              conversationV1: ConversationSmokeV1Schema.optional(),
              // capabilityEnforcement is a simple dimension (no probe version /
              // staleness) — distinct from the richer read-only-session evidence.
              capabilityEnforcement: z
                .object({
                  status: z.enum([
                    "not_required",
                    "pending",
                    "ok",
                    "skipped",
                    "error",
                  ]),
                  reason: z.string().nullable(),
                  checkedAt: z.string().datetime().nullable(),
                  protocolVersion: z.number().int().positive().nullable(),
                })
                .strict(),
              // ADR-255 (P6/EDGE-DAD-01): optional native subagent prohibition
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
                  reason: z.string().nullable(),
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
                  staleReason: z
                    .enum(["probe_contract", "freshness"])
                    .nullable(),
                })
                .strict()
                .optional(),
              attestedRunnerProfiles: z.array(z.strictObject({
                profileDigest: z.string().regex(/^[a-f0-9]{64}$/u), checkedAt: z.iso.datetime(),
              })).max(20).optional(),
              // ADR-182: optional so a host older than the steering contract
              // still parses; `supported: null` = no smoke evidence.
              steering: z
                .object({
                  supported: z.boolean().nullable(),
                  checkedAt: z.string().datetime().nullable(),
                })
                .strict()
                .optional(),
            })
            .strict(),
        })
        .strict(),
    ),
    envRefs: z.array(
      z
        .object({
          name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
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

// ADR-179: `POST /diagnostics/env-refs` — host env-var PRESENCE by name. The
// route answers in REQUEST order after de-duplication, one entry per DISTINCT
// name, at most 64 per call. A value is never returned.
const SupervisorEnvRefsSchema = z
  .object({
    refs: z.array(
      z
        .object({
          name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
          present: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();

export type SupervisorEnvRefPresence = z.infer<
  typeof SupervisorEnvRefsSchema
>["refs"][number];

export const ENV_REFS_MAX_PER_CALL = 64;

export type {
  PlatformStatus,
  PlatformUnavailableReason,
  SupervisorHealth,
} from "@/types/platform-status";

export type SupervisorDiagnostics = z.infer<typeof SupervisorDiagnosticsSchema>;

export type SupervisorDiagnosticsStatus =
  | { kind: "ready"; diagnostics: SupervisorDiagnostics }
  | {
      kind: "unavailable";
      reason: PlatformUnavailableReason;
      message: string;
    };

export type SupervisorPermissionOption = {
  optionId: string;
  kind?: string;
  name?: string;
};

export type SupervisorEvent =
  | {
      type: "session.line";
      sessionId: string;
      monotonicId: number;
      line: string;
    }
  | {
      type: "session.update";
      sessionId: string;
      monotonicId: number;
      update: unknown;
    }
  | {
      type: "session.permission_request";
      sessionId: string;
      monotonicId: number;
      requestId: string;
      options: ReadonlyArray<SupervisorPermissionOption>;
      toolCall: unknown;
    }
  | {
      type: "session.exited";
      sessionId: string;
      monotonicId: number;
      exitCode: number;
      // M8 review fix: optional supervisor-side intentional-shutdown
      // marker. "checkpoint" = graceful checkpoint via
      // POST /sessions/{id}/checkpoint (sweeper or manual). "intentional"
      // = plain DELETE /sessions/{id}. Absent on natural process exit.
      // Mirrors supervisor/src/types.ts and docs/api/async/supervisor-sse
      // .asyncapi.yaml SessionExitedEvent. ADR-166: "fenced" = evicted by a
      // command carrying a higher assignment epoch.
      reason?: "checkpoint" | "intentional" | "fenced";
      stopReason?:
        | "path_guard"
        | "repetition"
        | "no_progress"
        | "capability_guard"
        | "checkpoint";
    }
  | {
      type: "session.crashed";
      sessionId: string;
      monotonicId: number;
      exitCode: number | null;
      signal: string | null;
    }
  // M30 (ADR-078 DD4): answer-only gate-chat turn — rendered in the chat
  // surface, never the flow timeline. Mirrors supervisor/src/types.ts and
  // both AsyncAPI files.
  | {
      type: "session.chat_turn";
      sessionId: string;
      monotonicId: number;
      hitlRequestId: string;
      role: "user" | "agent";
      body: string;
      seq?: number;
      mutationReverted?: boolean;
    }
  // ADR-108 (M40): a guardrail rule tripped at the supervisor ACP seam. `halt`
  // (repetition / no_progress) is escalated by the web tier (checkpoint +
  // NeedsInput, Phase 3); `deny` (path_guard) is record-only. Mirrors
  // supervisor/src/types.ts + docs/api/async/supervisor-sse.asyncapi.yaml.
  | {
      type: "session.hook_trip";
      sessionId: string;
      monotonicId: number;
      rule: "path_guard" | "repetition" | "no_progress" | "capability_guard";
      diagnostics?: NoProgressDiagnostics;
      lifecycle: "pre_tool_call" | "post_turn";
      disposition: "deny" | "halt";
      toolCall: unknown;
    }
  // ADR-166 (Implemented): command acceptance / completion for the enveloped
  // session routes — the durable completion signal beside the long-lived HTTP
  // response. Mirrors supervisor/src/types.ts + supervisor-sse.asyncapi.yaml.
  // Consumed by the execution-host command ledger; every other consumer
  // ignores it.
  | {
      type: "session.command";
      sessionId: string;
      monotonicId: number;
      commandId: string;
      kind:
        | "session.prompt"
        | "session.input"
        | "session.steer"
        | "session.cancel"
        | "session.checkpoint"
        | "session.delete";
      phase: "accepted" | "completed";
      status?: "succeeded" | "failed" | "fenced";
      result?: Record<string, unknown>;
      error?: {
        code: string;
        message: string;
        details?: Record<string, unknown>;
      };
    };

function baseUrl(): string {
  const selected = supervisorEndpoint();
  if (selected) return selected.url;
  const configured = process.env.MAISTER_SUPERVISOR_URL;

  if (configured) return configured;

  // A test that reaches the real transport without naming a host used to fall
  // through to the well-known dev port and drive whatever supervisor happened
  // to be listening there. That host then emitted runtime events carrying run
  // ids only the test's own database knows, and the developer's manager wedged
  // its event stream on them (ingest refuses an unknown run, and the refusal is
  // permanent, so every later event stays locked behind it). Fail loudly here
  // instead: under a test runner the default is not a host, it is a mistake.
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    throw new MaisterError(
      "CONFIG",
      "MAISTER_SUPERVISOR_URL must be set explicitly under a test runner — " +
        "the default host would be a live supervisor on the developer's machine",
    );
  }

  return DEFAULT_BASE_URL;
}

function supervisorAddressOptions(headers?: Record<string, string>): {
  headers?: Record<string, string>;
  redirect?: "error";
} {
  const endpoint = supervisorEndpoint();

  if (!endpoint) return { headers };

  return {
    headers: { ...headers, [EXECUTION_HOST_KEY_HEADER]: endpoint.hostKey },
    redirect: "error",
  };
}

function fetchSupervisor(
  url: string,
  init: Omit<RequestInit, "headers"> & {
    headers?: Record<string, string>;
  } = {},
): Promise<Response> {
  return fetch(url, {
    ...init,
    ...supervisorAddressOptions(init.headers),
  });
}

const KNOWN_SUPERVISOR_CODES: ReadonlySet<MaisterErrorCode> = new Set([
  // ADR-182: the host's definitive `session.steer` refusals.
  "CONFLICT",
  "PRECONDITION",
  "SPAWN",
  "NEEDS_INPUT",
  "EXECUTOR_UNAVAILABLE",
  "ACP_PROTOCOL",
  "CHECKPOINT",
  "CRASH",
]);

function isKnownCode(value: unknown): value is MaisterErrorCode {
  return (
    typeof value === "string" &&
    KNOWN_SUPERVISOR_CODES.has(value as MaisterErrorCode)
  );
}

// ADR-166 D5: the ONE status+body → MaisterError mapping. The supervisor's
// `details` travel through untouched (reason tokens are the contract), and the
// wire-only `FENCED` code lands as `CONFLICT {details.reason:"assignment_fenced"}`
// — no new MaisterError member. `details.httpStatus` lets an endpoint apply
// its own status-specific rule (input 410 → HITL_TIMEOUT) without re-parsing.
export function supervisorErrorToMaister(
  status: number,
  body: unknown,
  fallbackCode: MaisterErrorCode,
): MaisterError {
  const record =
    body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const wireCode = typeof record.code === "string" ? record.code : null;
  const wireDetails =
    record.details && typeof record.details === "object"
      ? (record.details as Record<string, unknown>)
      : {};
  const message =
    typeof record.message === "string"
      ? record.message
      : `supervisor ${status}`;

  if (wireCode === "FENCED") {
    return new MaisterError("CONFLICT", message, {
      details: {
        ...wireDetails,
        reason: "assignment_fenced",
        httpStatus: status,
      },
    });
  }

  return new MaisterError(
    isKnownCode(wireCode) ? wireCode : fallbackCode,
    message,
    { details: { ...wireDetails, httpStatus: status } },
  );
}

async function asMaisterError(
  res: Response,
  fallbackCode: MaisterErrorCode,
): Promise<MaisterError> {
  let body: unknown = null;

  try {
    body = await res.json();
  } catch {
    /* non-JSON body, fall through */
  }

  return supervisorErrorToMaister(res.status, body, fallbackCode);
}

// A failure whose outcome on the host is UNKNOWN (the request may or may not
// have executed): network error, timeout, non-JSON 5xx. The execution-host
// deliverer retries the SAME command id on this marker and on nothing else.
export const UNKNOWN_OUTCOME_TRANSPORT = "unknown_outcome" as const;

function unknownOutcomeError(
  err: unknown,
  ctx: string,
  reason: "network" | "timeout" | "non_json_5xx",
): MaisterError {
  const message = err instanceof Error ? err.message : String(err);

  return new MaisterError("EXECUTOR_UNAVAILABLE", `${ctx}: ${message}`, {
    cause: err instanceof Error ? err : undefined,
    details: { transport: UNKNOWN_OUTCOME_TRANSPORT, reason },
  });
}

function networkErrorToMaister(err: unknown, ctx: string): MaisterError {
  if (isMaisterError(err) && err.code === "CONFIG") return err;

  return unknownOutcomeError(
    err,
    ctx,
    isAbortError(err) ? "timeout" : "network",
  );
}

async function fetchLongLivedSupervisor(
  url: string,
  init: Omit<UndiciRequestInit, "dispatcher" | "headers"> & {
    headers?: Record<string, string>;
  },
  ctx: string,
): Promise<Response> {
  logger.debug(
    { url, ctx },
    "[FIX:supervisor-long-lived-fetch] using undici dispatcher without headers/body timeout",
  );

  return (await undiciFetch(url, {
    ...init,
    ...supervisorAddressOptions(init.headers),
    dispatcher: longLivedDispatcher,
  })) as unknown as Response;
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.message.includes("aborted"))
  );
}

// P0-7: `includeStream` defaults OFF so a readiness probe can never be refused
// by a telemetry fault — the host answers an opt-in snapshot failure with a
// typed 503 (D5), and only the telemetry callers ask for it.
export async function checkSupervisorHealth(
  opts: {
    timeoutMs?: number;
    lagAgeMs?: number;
    includeStream?: boolean;
  } = {},
): Promise<PlatformStatus> {
  const url = `${baseUrl()}/health?includeStream=${
    opts.includeStream === true ? "true" : "false"
  }`;
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    opts.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
  );
  let res: Response;

  logger.debug({ url }, "checkSupervisorHealth");

  try {
    res = await fetch(url, {
      redirect: supervisorEndpoint() ? "error" : undefined,
      method: "GET",
      cache: "no-store",
      signal: controller.signal,
    });
  } catch (err) {
    if (isMaisterError(err) && err.code === "CONFIG") throw err;
    const message = err instanceof Error ? err.message : String(err);

    return {
      kind: "unavailable",
      reason: isAbortError(err) ? "timeout" : "network",
      message,
    };
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) {
    const message = await readErrorMessage(res, `supervisor ${res.status}`);

    return { kind: "unavailable", reason: "http", message };
  }

  let body: unknown;

  try {
    body = await res.json();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    return { kind: "unavailable", reason: "malformed", message };
  }

  const parsed = SupervisorHealthSchema.safeParse(body);

  if (!parsed.success) {
    const incompatible =
      supervisorEndpoint() &&
      parsed.error.issues.some(
        ({ path }) => path[0] === "host" && path[1] === "protocolVersion",
      );

    return {
      kind: "unavailable",
      reason: incompatible ? "workspace_protocol_unsupported" : "malformed",
      message: parsed.error.message,
    };
  }

  return platformStatusFromSupervisorHealth(parsed.data, opts.lagAgeMs);
}

export function platformStatusFromSupervisorHealth(
  health: z.infer<typeof SupervisorHealthSchema>,
  lagAgeMs = DEFAULT_EVENT_STREAM_LAG_AGE_MS,
): PlatformStatus {
  const stream = health.stream;
  // `unknown` means the host told us nothing (a pre-P0-7 supervisor, or one
  // whose telemetry snapshot failed). A present block with a null age is the
  // healthy steady state — zero backlog — and reads `clear`, not `unknown`.
  const lag = {
    scope: "host_backlog" as const,
    status:
      stream === undefined
        ? ("unknown" as const)
        : isHostBacklogLagEligible(
              stream,
              lagAgeMs,
            )
          ? ("behind" as const)
          : ("clear" as const),
    sampledAt: health.checkedAt,
  };

  return { kind: "ready", health, lag };
}

function diagnosticsUrl(refresh?: boolean): string {
  const path = refresh ? "/diagnostics?refresh=1" : "/diagnostics";

  return `${baseUrl()}${path}`;
}

export async function checkSupervisorDiagnostics(
  opts: { timeoutMs?: number; refresh?: boolean; conversationV1?: true } = {},
): Promise<SupervisorDiagnosticsStatus> {
  const refresh = Boolean(opts.refresh);
  const url = diagnosticsUrl(refresh);
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    opts.timeoutMs ?? DEFAULT_DIAGNOSTICS_TIMEOUT_MS,
  );
  let res: Response;

  logger.debug({ url, refresh }, "checkSupervisorDiagnostics");

  try {
    res = await fetchSupervisor(url, {
      method: "GET",
      ...(opts.conversationV1 ? { headers: { [CONVERSATION_DIAGNOSTICS_HEADER]: "1" } } : {}),
      cache: "no-store",
      signal: controller.signal,
    });
  } catch (err) {
    if (isMaisterError(err) && err.code === "CONFIG") throw err;
    const message = err instanceof Error ? err.message : String(err);

    return {
      kind: "unavailable",
      reason: isAbortError(err) ? "timeout" : "network",
      message,
    };
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) {
    const message = await readErrorMessage(res, `supervisor ${res.status}`);

    return { kind: "unavailable", reason: "http", message };
  }

  let body: unknown;

  try {
    body = await res.json();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    return { kind: "unavailable", reason: "malformed", message };
  }

  const parsed = SupervisorDiagnosticsSchema.safeParse(body);

  if (!parsed.success) {
    return {
      kind: "unavailable",
      reason: "malformed",
      message: opts.conversationV1 ? "Invalid supervisor diagnostics" : parsed.error.message,
    };
  }

  return { kind: "ready", diagnostics: parsed.data };
}

// ADR-179: one WIRE call — exactly `ENV_REFS_MAX_PER_CALL` names at most. The
// de-duplication, chunking and merge live in the execution-host transport so
// every caller may pass any number of names.
export async function checkSupervisorEnvRefs(
  names: readonly string[],
  opts: { timeoutMs?: number } = {},
): Promise<SupervisorEnvRefPresence[]> {
  const url = `${baseUrl()}/diagnostics/env-refs`;
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    opts.timeoutMs ?? DEFAULT_DIAGNOSTICS_TIMEOUT_MS,
  );

  // Names only — never a value, and never the map they came from.
  logger.debug({ url, count: names.length }, "checkSupervisorEnvRefs");

  let res: Response;

  try {
    res = await fetchSupervisor(url, {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ names }),
      signal: controller.signal,
    });
  } catch (err) {
    throw networkErrorToMaister(err, "checkSupervisorEnvRefs");
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) {
    const message = await readErrorMessage(res, `supervisor ${res.status}`);

    throw new MaisterError("EXECUTOR_UNAVAILABLE", message);
  }

  const parsed = SupervisorEnvRefsSchema.safeParse(await res.json());

  if (!parsed.success) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `malformed env-refs response: ${parsed.error.message}`,
    );
  }

  return parsed.data.refs;
}

export async function listSessions(): Promise<SupervisorSessionRecord[]> {
  const url = `${baseUrl()}/sessions`;

  logger.debug({ url }, "listSessions");
  let res: Response;

  try {
    res = await fetchSupervisor(url);
  } catch (err) {
    throw networkErrorToMaister(err, "listSessions");
  }
  if (res.status >= 500) {
    const message = await readErrorMessage(
      res,
      `supervisor ${res.status} while listing sessions`,
    );

    throw new MaisterError("EXECUTOR_UNAVAILABLE", message);
  }
  if (!res.ok) {
    throw await asMaisterError(res, "ACP_PROTOCOL");
  }

  return (await res.json()) as SupervisorSessionRecord[];
}

/** An empty scoped inventory is usable only when the host attests native process ownership checks. */
export async function listSessionsForRun(
  runId: string,
): Promise<SupervisorSessionRecord[]> {
  const response = await request<SupervisorSessionRecord[]>({
    method: "GET",
    path: `/sessions?runId=${encodeURIComponent(runId)}`,
    ctx: "listSessionsForRun",
    fallbackCode: "EXECUTOR_UNAVAILABLE",
    timeoutMs: ADMIN_READ_TIMEOUT_MS,
  });

  return readScopedSessionInventory(
    runId,
    response.headers.get("x-maister-session-ownership-version"),
    response.body,
  );
}

export function readScopedSessionInventory(
  runId: string,
  version: unknown,
  body: unknown,
): SupervisorSessionRecord[] {
  if (version === null)
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The execution host cannot attest this run's process inventory; upgrade or reconcile the original host before continuing",
      { details: { reason: "session_inventory_unproven", runId } },
    );
  if (version !== "1")
    throw new MaisterError(
      "CONFIG",
      "Unsupported execution host session-ownership contract",
      { details: { reason: "session_inventory_version_unsupported", runId } },
    );
  const parsed = z
    .array(
      z
        .object({
          runId: z.literal(runId),
          sessionId: z.string().min(1),
          status: z.enum(["live", "exited", "crashed"]),
          pid: z.number().int().positive(),
        })
        .passthrough(),
    )
    .safeParse(body);

  if (!parsed.success)
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The execution host returned an invalid scoped process inventory",
      { details: { reason: "session_inventory_invalid", runId } },
    );

  return body as SupervisorSessionRecord[];
}

export async function resolveModelSuggestions(
  draft: SupervisorModelCatalogDraft,
  opts?: { force?: boolean },
): Promise<SupervisorModelCatalog> {
  const url = `${baseUrl()}/model-catalog/resolve`;

  logger.debug({ url, adapter: draft.adapter }, "resolveModelSuggestions");
  let res: Response;

  try {
    res = await fetchSupervisor(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...draft, force: opts?.force ?? false }),
    });
  } catch (err) {
    throw networkErrorToMaister(err, "resolveModelSuggestions");
  }
  if (!res.ok) {
    throw await asMaisterError(res, "EXECUTOR_UNAVAILABLE");
  }

  return (await res.json()) as SupervisorModelCatalog;
}

// ADR-129 (W-F), amended by ADR-179: proxy an MCP health probe to the
// supervisor. `env`/`headers` are VALUE maps: an `env:NAME` reference travels
// the wire UNRESOLVED and a literal travels verbatim, so the value behind a
// reference never leaves the host. The exec-trust gate is enforced web-side
// BEFORE this call.
export type SupervisorMcpProbeRequest = {
  distribution?: McpDistribution;
  transport: "stdio" | "sse" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  bearerTokenEnv?: string;
  requiredTools?: readonly string[];
};

export type SupervisorMcpProbeResult = {
  ok: boolean;
  latencyMs?: number;
  serverInfo?: { name: string; version: string } | null;
  reason?: string;
};

export async function probeMcpViaSupervisor(
  req: SupervisorMcpProbeRequest,
): Promise<SupervisorMcpProbeResult> {
  const url = `${baseUrl()}/mcp-probe`;

  logger.debug({ url, transport: req.transport }, "probeMcpViaSupervisor");
  let res: Response;

  try {
    res = await fetchSupervisor(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
  } catch (err) {
    throw networkErrorToMaister(err, "probeMcpViaSupervisor");
  }
  if (!res.ok) {
    throw await asMaisterError(res, "EXECUTOR_UNAVAILABLE");
  }

  return (await res.json()) as SupervisorMcpProbeResult;
}

async function readErrorMessage(
  res: Response,
  fallback: string,
): Promise<string> {
  try {
    const body = (await res.json()) as { message?: unknown };

    if (typeof body?.message === "string") return body.message;
  } catch {
    /* non-JSON body */
  }

  return fallback;
}

// M8 T5: typed CheckpointResponse mirrors the supervisor's response shape so
// callers (the keep-alive sweeper, the resume helper) can branch on
// `alreadyCheckpointed` without re-parsing the body.
//
// HTTP status translation (D7 + D11):
//   200  → { alreadyCheckpointed, sessionId, monotonicId }
//   404  → MaisterError("CHECKPOINT") — unknown session; terminal (sweeper marks markCheckpointed directly)
//   409  → MaisterError("CHECKPOINT") — body validation rejected
//   5xx  → MaisterError("EXECUTOR_UNAVAILABLE") — retryable, sweeper retries on next tick
//   network/abort → MaisterError("EXECUTOR_UNAVAILABLE") — retryable
export type CheckpointResponse = {
  alreadyCheckpointed: boolean;
  sessionId: string;
  monotonicId: number;
};

export async function* streamSession(
  sessionId: string,
  opts: { lastEventId?: number; signal?: AbortSignal } = {},
): AsyncGenerator<SupervisorEvent, void, void> {
  const url = `${baseUrl()}/sessions/${encodeURIComponent(sessionId)}/stream`;
  const headers: Record<string, string> = {};

  if (opts.lastEventId !== undefined) {
    headers["Last-Event-ID"] = String(opts.lastEventId);
  }
  logger.debug(
    { url, sessionId, lastEventId: opts.lastEventId },
    "streamSession",
  );
  let res: Response;

  try {
    res = await fetchLongLivedSupervisor(
      url,
      { headers, signal: opts.signal },
      "streamSession",
    );
  } catch (err) {
    throw networkErrorToMaister(err, "streamSession");
  }
  if (!res.ok || !res.body) {
    throw await asMaisterError(res, "ACP_PROTOCOL");
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentData = "";

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");

      while (nl !== -1) {
        const rawLine = buffer.slice(0, nl);

        buffer = buffer.slice(nl + 1);
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

        if (line === "") {
          if (currentData) {
            try {
              yield JSON.parse(currentData) as SupervisorEvent;
            } catch (err) {
              logger.warn(
                { err: (err as Error).message },
                "stream-parse-failed",
              );
            }
            currentData = "";
          }
        } else if (line.startsWith("data:")) {
          const chunk = line.slice(5).trimStart();

          currentData = currentData ? `${currentData}\n${chunk}` : chunk;
        }
        nl = buffer.indexOf("\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export async function* streamRuntimeEvents(
  opts: { afterSequence?: string; signal?: AbortSignal } = {},
): AsyncGenerator<Record<string, unknown>, void, void> {
  const url = `${baseUrl()}/runtime-events`;
  const headers: Record<string, string> = {};

  if (opts.afterSequence !== undefined) {
    headers["Last-Event-ID"] = opts.afterSequence;
  }
  logger.debug(
    { url, afterSequence: opts.afterSequence },
    "streamRuntimeEvents",
  );

  let res: Response;

  try {
    res = await fetchLongLivedSupervisor(
      url,
      { headers, signal: opts.signal },
      "streamRuntimeEvents",
    );
  } catch (error) {
    throw networkErrorToMaister(error, "streamRuntimeEvents");
  }
  if (!res.ok || !res.body) {
    throw await asMaisterError(res, "ACP_PROTOCOL");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let frameId: string | null = null;
  let currentData = "";

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");

      while (newline !== -1) {
        const rawLine = buffer.slice(0, newline);

        buffer = buffer.slice(newline + 1);
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

        if (line === "") {
          if (!currentData || frameId === null) {
            throw new MaisterError(
              "ACP_PROTOCOL",
              "runtime event SSE frame is missing an id or data",
            );
          }
          let data: unknown;

          try {
            data = JSON.parse(currentData);
          } catch (error) {
            throw new MaisterError(
              "ACP_PROTOCOL",
              `runtime event SSE payload is not JSON: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
          if (!data || typeof data !== "object") {
            throw new MaisterError(
              "ACP_PROTOCOL",
              "runtime event SSE payload must be an object",
            );
          }
          if ((data as { sequence?: unknown }).sequence !== frameId) {
            throw new MaisterError(
              "ACP_PROTOCOL",
              "runtime event SSE id does not match envelope sequence",
            );
          }
          yield data as Record<string, unknown>;
          frameId = null;
          currentData = "";
        } else if (line.startsWith("id:")) {
          frameId = line.slice(3).trim();
        } else if (line.startsWith("data:")) {
          const chunk = line.slice(5).trimStart();

          currentData = currentData ? `${currentData}\n${chunk}` : chunk;
        }
        newline = buffer.indexOf("\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

// ============================================================================
// ADR-166 (Implemented) — enveloped wire. Importable ONLY from
// `web/lib/execution-host/**` (the local-direct transport); domain code goes
// through `BoundClient` / `HostAdminClient`. Every enveloped variant shares the
// ONE `request()` helper below, so status classification (definitive vs
// unknown-outcome), replay detection, and `details` pass-through live in one
// place. The legacy path-bearing functions above are deleted at the strict
// flip (T5.3) once no importer remains.
// ============================================================================

export type WireCommandFence = {
  hostKey: string;
  assignmentId: string;
  assignmentEpoch: number;
  runId: string;
};

export type WireEnvelope<TPayload = unknown> = {
  requestVersion?: 2;
  target?: { hostSessionId: string };
  command: { id: string; kind: string; issuedAt: string };
  fence: WireCommandFence;
  payload: TPayload;
};

export type WorkspaceKindWire = "git_worktree" | "repo_checkout" | "directory";

export type AdoptWorkspaceWirePayload = {
  owner?: Readonly<{ kind: "company"; companyId: string }>;
  runId: string;
  projectSlug: string;
  kind: WorkspaceKindWire;
  path: string;
  repoPath?: string;
  contextMounts?: ContextMountSnapshot[];
};

export type AdoptWorkspaceWireResult = {
  executionWorkspaceId: string;
  kind: WorkspaceKindWire;
  replayed: boolean;
};

export type WorkspaceRecordWire = {
  owner?: Readonly<{ kind: "company"; companyId: string }>;
  executionWorkspaceId: string;
  runId: string;
  projectSlug: string;
  kind: WorkspaceKindWire;
  adoptedAt: string;
  releasedAt: string | null;
};

export type CommandReceiptWire = CommandReceiptV2 | LegacyCommandReceiptWire;

export type LegacyCommandReceiptWire = {
  commandId: string;
  runId: string;
  kind: string;
  assignmentEpoch: number;
  phase: "accepted" | "completed" | "rejected";
  httpStatus: number;
  body: Record<string, unknown>;
  receivedAt: string;
  completedAt: string | null;
  eventId: string | null;
  // `accepted` + `inflight:false` = the host restarted mid-turn (turn_lost).
  inflight: boolean;
};

export type DeleteSessionOutcome = "terminated" | "gone";

export type PromptAccepted = {
  commandId: string;
  state: "accepted";
};

export const COMMAND_REPLAYED_HEADER = "x-maister-command-replayed";

type WireRequest = {
  method: "GET" | "POST" | "DELETE" | "PUT";
  path: string;
  body?: unknown;
  ctx: string;
  fallbackCode: MaisterErrorCode;
  timeoutMs?: number | null;
  longLived?: boolean;
  signal?: AbortSignal;
  headers?: Readonly<Record<string, string>>;
};

type WireResponse<T> = {
  status: number;
  body: T;
  replayed: boolean;
  headers: Headers;
};

function combineSignals(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined,
): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);

  return a ?? b;
}

async function request<T>(spec: WireRequest): Promise<WireResponse<T>> {
  const url = `${baseUrl()}${spec.path}`;
  const controller = spec.timeoutMs ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), spec.timeoutMs ?? undefined)
    : null;
  const headers: Record<string, string> = {
    ...(spec.body !== undefined && { "content-type": "application/json" }),
    ...spec.headers,
  };
  const init = {
    method: spec.method,
    headers,
    body: spec.body !== undefined ? JSON.stringify(spec.body) : undefined,
    signal: combineSignals(spec.signal, controller?.signal),
  };
  let res: Response;

  try {
    logger.debug({ url, method: spec.method, ctx: spec.ctx }, "wire-request");

    try {
      res = spec.longLived
        ? await fetchLongLivedSupervisor(url, init, spec.ctx)
        : await fetchSupervisor(url, { ...init, cache: "no-store" });
    } catch (err) {
      throw networkErrorToMaister(err, spec.ctx);
    }

    const replayed = res.headers.get(COMMAND_REPLAYED_HEADER) === "true";

    if (res.ok) {
      if (res.status === 204) {
        return {
          status: res.status,
          body: null as T,
          replayed,
          headers: res.headers,
        };
      }

      try {
        return {
          status: res.status,
          body: (await res.json()) as T,
          replayed,
          headers: res.headers,
        };
      } catch (error) {
        // A truncated/timed-out success body may follow an already applied
        // effect. Keep the original request unknown rather than guessing failure.
        throw networkErrorToMaister(error, spec.ctx);
      }
    }

    let errorBody: unknown = null;
    let parsed = false;

    try {
      errorBody = await res.json();
      parsed = true;
    } catch {
      /* non-JSON error body */
    }

    if (!parsed && res.status >= 500) {
      throw unknownOutcomeError(
        new Error(`supervisor ${res.status} (non-JSON body)`),
        spec.ctx,
        "non_json_5xx",
      );
    }

    throw supervisorErrorToMaister(res.status, errorBody, spec.fallbackCode);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function httpStatusOf(err: unknown): number | null {
  const status =
    err instanceof MaisterError ? err.details?.httpStatus : undefined;

  return typeof status === "number" ? status : null;
}

// A parsed 5xx is DEFINITIVE (the host answered): EXECUTOR_UNAVAILABLE without
// the unknown-outcome marker, so the ledger records `failed` after one attempt
// and the caller's own retry issues a NEW command (D5).
function definitiveUnavailable(err: unknown): never {
  const status = httpStatusOf(err);

  if (err instanceof MaisterError && status !== null && status >= 500) {
    throw new MaisterError("EXECUTOR_UNAVAILABLE", err.message, {
      details: err.details,
    });
  }

  throw err;
}

function sessionPath(sessionId: string, suffix = ""): string {
  return `/sessions/${encodeURIComponent(sessionId)}${suffix}`;
}

// Admin reads (receipts, handles) carry no command policy; this is their only
// timeout. Command routes take theirs from the caller (ADR-166 D5 policy table).
const ADMIN_READ_TIMEOUT_MS = 10_000;

export type CommandWireOptions = { timeoutMs?: number | null };

export type RuntimeObjectWireMetadata = {
  objectId: string;
  kind: string;
  logicalName: string;
  mimeType: string;
  sizeBytes: number | null;
  sha256: string | null;
  generation: number;
  retentionClass: string;
  state: string;
  createdAt: string;
  sealedAt: string | null;
  expiresAt: string | null;
  deletedAt: string | null;
};

const RuntimeObjectWireMetadataSchema = z
  .object({
    objectId: z.string().guid(),
    kind: z.string().min(1),
    logicalName: z.string().min(1),
    mimeType: z.string().min(1),
    sizeBytes: z.number().int().nonnegative().nullable(),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    generation: z.number().int().min(1),
    retentionClass: z.string().min(1),
    state: z.string().min(1),
    createdAt: z.string().datetime({ offset: true }),
    sealedAt: z.string().datetime({ offset: true }).nullable(),
    expiresAt: z.string().datetime({ offset: true }).nullable(),
    deletedAt: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();

export function parseRuntimeObjectWireMetadata(
  value: unknown,
): RuntimeObjectWireMetadata {
  const parsed = RuntimeObjectWireMetadataSchema.safeParse(value);

  if (!parsed.success) {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "supervisor returned invalid runtime object metadata",
    );
  }

  return parsed.data;
}

export async function dispatchStandRestart(
  envelope: WireEnvelope,
  opts: CommandWireOptions = {},
): Promise<unknown> {
  const response = await request<unknown>({
    method: "POST",
    path: "/stand-operations/dispatch",
    body: envelope,
    ctx: "dispatchStandRestart",
    fallbackCode: "EXECUTOR_UNAVAILABLE",
    timeoutMs: opts.timeoutMs,
  });

  return response.body;
}

export async function readStandReceipt(
  selector: Readonly<{
    operationId: string;
    targetIncarnation: string;
    requestDigest: string;
    ownerEpoch: number;
  }>,
): Promise<unknown> {
  const response = await request<{ receipt: unknown }>({
    method: "POST",
    path: "/stand-operations/receipt",
    body: selector,
    ctx: "readStandReceipt",
    fallbackCode: "EXECUTOR_UNAVAILABLE",
    timeoutMs: 18_000,
  });

  if (!response.body || !Object.hasOwn(response.body, "receipt"))
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Stand receipt response is unavailable",
    );

  return response.body.receipt;
}

export async function observeStandOperation(
  selector: Readonly<{
    operationId: string;
    targetIncarnation: string;
    requestDigest: string;
    ownerEpoch: number;
    componentId: string;
    resourceKey: string;
  }>,
): Promise<unknown> {
  const response = await request<unknown>({
    method: "POST",
    path: "/stand-operations/observe",
    body: selector,
    ctx: "observeStandOperation",
    fallbackCode: "EXECUTOR_UNAVAILABLE",
    timeoutMs: 7000,
  });

  return response.body;
}

export async function verifyStandOperation(
  selector: Readonly<{
    operationId: string;
    targetIncarnation: string;
    requestDigest: string;
    ownerEpoch: number;
    componentId: string;
    verificationNonce: string;
    kind?: "inspection";
    issuedAt: string;
  }>,
): Promise<unknown> {
  const response = await request<unknown>({
    method: "POST",
    path: "/stand-operations/verify",
    body: selector,
    ctx: "verifyStandOperation",
    fallbackCode: "EXECUTOR_UNAVAILABLE",
    timeoutMs: 7000,
  });

  return response.body;
}

export async function readStandLogs(
  selector: Readonly<{
    operationId: string;
    targetIncarnation: string;
    requestDigest: string;
    ownerEpoch: number;
    componentId: string;
  }>,
): Promise<unknown> {
  const response = await request<unknown>({
    method: "POST",
    path: "/stand-operations/logs",
    body: selector,
    ctx: "readStandLogs",
    fallbackCode: "EXECUTOR_UNAVAILABLE",
    timeoutMs: 7000,
  });

  return response.body;
}

export async function adoptWorkspace(
  envelope: WireEnvelope<AdoptWorkspaceWirePayload>,
  opts: CommandWireOptions = {},
): Promise<AdoptWorkspaceWireResult> {
  const { contextMounts, ...rest } = envelope.payload;
  // ADR-157: the supervisor's ContextMountSchema is strict and wire-shaped;
  // this is the one place the adopt body is built.
  const body: WireEnvelope = {
    ...envelope,
    payload:
      contextMounts && contextMounts.length > 0
        ? { ...rest, contextMounts: contextMountsToWire(contextMounts) }
        : rest,
  };
  const res = await request<AdoptWorkspaceWireResult>({
    method: "POST",
    path: "/workspaces/adopt",
    body,
    ctx: "adoptWorkspace",
    fallbackCode: "PRECONDITION",
    timeoutMs: opts.timeoutMs,
  });

  return { ...res.body, replayed: res.body.replayed || res.replayed };
}

export async function getWorkspace(
  executionWorkspaceId: string,
): Promise<WorkspaceRecordWire | null> {
  try {
    const res = await request<WorkspaceRecordWire>({
      method: "GET",
      path: `/workspaces/${encodeURIComponent(executionWorkspaceId)}`,
      ctx: "getWorkspace",
      fallbackCode: "PRECONDITION",
      timeoutMs: ADMIN_READ_TIMEOUT_MS,
    });

    return res.body;
  } catch (err) {
    if (httpStatusOf(err) === 404) return null;
    throw err;
  }
}

export async function workspacePublication(
  executionWorkspaceId: string,
  envelope: WireEnvelope<WorkspacePublicationRequest>,
  opts: CommandWireOptions = {},
): Promise<WorkspacePublicationSnapshot> {
  const response = await request<WorkspacePublicationSnapshot>({
    method: "POST",
    path: `/workspaces/${encodeURIComponent(executionWorkspaceId)}/publication`,
    body: envelope,
    ctx: "workspacePublication",
    fallbackCode: "EXECUTOR_UNAVAILABLE",
    timeoutMs: opts.timeoutMs,
  });

  return response.body;
}

export async function observeWaitWorkspaceHead(
  executionWorkspaceId: string,
  envelope: WireEnvelope<WaitHeadObservationRequest>,
  opts: CommandWireOptions = {},
): Promise<WaitHeadObservation> {
  const response = await request<WaitHeadObservation>({
    method: "POST",
    path: `/workspaces/${encodeURIComponent(executionWorkspaceId)}/head`,
    body: envelope,
    ctx: "observeWaitWorkspaceHead",
    fallbackCode: "EXECUTOR_UNAVAILABLE",
    timeoutMs: opts.timeoutMs,
  });

  return response.body;
}

export async function releaseWorkspace(
  executionWorkspaceId: string,
  envelope: WireEnvelope,
  opts: CommandWireOptions = {},
): Promise<{ released: boolean }> {
  try {
    const res = await request<{ released: boolean }>({
      method: "DELETE",
      path: `/workspaces/${encodeURIComponent(executionWorkspaceId)}`,
      body: envelope,
      ctx: "releaseWorkspace",
      fallbackCode: "PRECONDITION",
      timeoutMs: opts.timeoutMs,
    });

    return { released: res.body.released === true };
  } catch (err) {
    if (httpStatusOf(err) === 404) return { released: false };
    throw err;
  }
}

export async function getCommandReceipt(
  commandId: string,
): Promise<CommandReceiptWire | null> {
  try {
    const res = await request<CommandReceiptWire>({
      method: "GET",
      path: `/commands/${encodeURIComponent(commandId)}`,
      ctx: "getCommandReceipt",
      fallbackCode: "PRECONDITION",
      timeoutMs: ADMIN_READ_TIMEOUT_MS,
    });

    if ("receiptVersion" in res.body) return parseCommandReceiptV2(res.body);

    return { ...res.body, inflight: legacyReceiptInFlight(res.body) };
  } catch (err) {
    if (httpStatusOf(err) === 404) return null;
    throw err;
  }
}

async function sendWorkspaceCommand(
  path: string,
  input: WorkspaceCommandRequest | WorkspaceRetainedRequest | WorkspaceIntegrityRequest,
  method: "POST" | "DELETE" = "POST",
): Promise<void> {
  const commandPath = `/v1/commands/${encodeURIComponent(input.command.id)}`;
  const res = await request<unknown>({
    method,
    path,
    body: input,
    ctx: input.command.kind,
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: 10_000,
  });
  const received = WorkspacePrepareAcceptanceSchema.safeParse(res.body);
  if (!received.success || received.data.commandId !== input.command.id ||
      res.status !== 202 || res.headers.get("location") !== commandPath)
    throw new MaisterError("ACP_PROTOCOL", "Selected host returned an invalid workspace acceptance");
}

export function stopWorkspacePreparation(handle: string | null, input: WorkspacePrepareRequest | WorkspaceMaterializeRequest): Promise<void> {
  const path = handle === null ? "/v1/workspaces/prepare/stop" :
    "/v1/workspaces/" + encodeURIComponent(handle) + "/materialization/stop";
  return sendWorkspaceCommand(path, input);
}

export function sendWorkspacePreparation(input: WorkspacePrepareRequest): Promise<void> {
  return sendWorkspaceCommand("/v1/workspaces/prepare", input);
}

export function sendWorkspaceMaterialization(handle: string, input: WorkspaceMaterializeRequest): Promise<void> {
  return sendWorkspaceCommand(`/v1/workspaces/${encodeURIComponent(handle)}/materialization`, input);
}

export function sendWorkspaceWorkload(handle: string, input: WorkspaceWorkloadRequest): Promise<void> {
  return sendWorkspaceCommand(`/v1/workspaces/${encodeURIComponent(handle)}/commands`, input);
}

export function sendWorkspaceGitCommand(handle: string, input: WorkspaceCheckpointRequest | WorkspaceRestoreRequest): Promise<void> {
  const operation = input.command.kind === "workspace.checkpoint" ? "checkpoint" : "restore";

  return sendWorkspaceCommand(`/v1/workspaces/${encodeURIComponent(handle)}/${operation}`, input);
}

export function sendRetainedWorkspaceCommand(input: WorkspaceRetainedRequest): Promise<void> {
  const workspace = `/v1/workspaces/${encodeURIComponent(input.owner.workspaceHandle)}`;
  if (input.command.kind === "workspace.release") return sendWorkspaceCommand(workspace, input, "DELETE");
  const action = input.command.kind === "workspace.preserve" ? "preserve"
    : input.command.kind === "workspace.sync" ? "sync" : "publication";

  return sendWorkspaceCommand(`${workspace}/${action}`, input);
}

export function sendWorkspaceIntegrityCommand(
  handle: string,
  input: WorkspaceIntegrityRequest,
): Promise<void> {
  return sendWorkspaceCommand(
    `/v1/workspaces/${encodeURIComponent(handle)}/integrity/${input.payload.stage}`,
    input,
  );
}

export async function getWorkspacePublicationTarget(
  handle: string,
  input: Omit<WorkspacePublicationTarget, "priorTarget">,
): Promise<WorkspacePublicationObservation> {
  const query = new URLSearchParams({ ...input, generation: String(input.generation) });
  const result = await request<unknown>({
    method: "GET",
    path: `/v1/workspaces/${encodeURIComponent(handle)}/publication-target?${query}`,
    ctx: "getWorkspacePublicationTarget",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: ADMIN_READ_TIMEOUT_MS,
  });
  const parsed = WorkspacePublicationTargetSchema.safeParse(result.body);
  if (!parsed.success || parsed.data.generation !== input.generation ||
    parsed.data.remoteId !== input.remoteId || parsed.data.targetRef !== input.targetRef)
    throw new MaisterError("ACP_PROTOCOL", "Selected host returned a different publication target");

  return parsed.data;
}

export async function getWorkspacePullRequest(
  handle: string,
  input: WorkspacePullRequestQuery,
): Promise<WorkspacePullRequestStatus> {
  const query = new URLSearchParams({
    ...input,
    generation: String(input.generation),
    number: String(input.number),
  });
  const result = await request<unknown>({
    method: "GET",
    path: `/v1/workspaces/${encodeURIComponent(handle)}/pull-request?${query}`,
    ctx: "getWorkspacePullRequest",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: ADMIN_READ_TIMEOUT_MS,
  });
  const observed = WorkspacePullRequestStatusSchema.safeParse(result.body);
  if (!observed.success ||
    observed.data.generation !== input.generation ||
    observed.data.remoteId !== input.remoteId ||
    observed.data.number !== input.number ||
    observed.data.url !== input.url ||
    observed.data.baseRef !== input.baseRef)
    throw new MaisterError("ACP_PROTOCOL", "Selected host returned a different pull request");

  return observed.data;
}

export function cancelWorkspaceWorkload(handle: string, targetCommandId: string, input: WorkspaceCancelWorkloadRequest): Promise<void> {
  return sendWorkspaceCommand(
    `/v1/workspaces/${encodeURIComponent(handle)}/commands/${encodeURIComponent(targetCommandId)}/cancel`, input,
  );
}

export async function resolveWorkspaceRevision(repositoryId: string, ref: string, pinnedCommit?: string): Promise<WorkspaceRevisionObservation> {
  const res = await request<unknown>({
    method: "POST",
    path: "/v1/repositories/resolve-revision",
    body: { repositoryId, ref, ...(pinnedCommit === undefined ? {} : { pinnedCommit }) },
    ctx: "resolveWorkspaceRevision",
    fallbackCode: "PRECONDITION",
    timeoutMs: pinnedCommit === undefined ? 10_000 : 75_000,
  });
  const received = WorkspaceRevisionObservationSchema.safeParse(res.body);
  if (res.status !== 200 || !received.success ||
      received.data.repositoryId !== repositoryId || received.data.ref !== ref ||
      (pinnedCommit === undefined
        ? received.data.pinnedCommit !== undefined
        : !received.data.pinnedCommit?.startsWith(pinnedCommit.toLowerCase())))
    throw new MaisterError("ACP_PROTOCOL", "Selected host returned an invalid Git revision witness");

  return received.data;
}

export async function observeWorkspaceRevision(repositoryId: string, ref: string): Promise<string> {
  return (await resolveWorkspaceRevision(repositoryId, ref)).commit;
}

export async function listWorkspaceSourceRefs(repositoryId: string, cursor?: string): Promise<WorkspaceSourceRefPage> {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
  const res = await request<unknown>({
    method: "GET",
    path: `/v1/repositories/${encodeURIComponent(repositoryId)}/refs${query}`,
    ctx: "listWorkspaceSourceRefs",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: ADMIN_READ_TIMEOUT_MS,
  });
  const received = WorkspaceSourceRefPageSchema.safeParse(res.body);
  if (res.status !== 200 || !received.success)
    throw new MaisterError("ACP_PROTOCOL", "Selected host returned an invalid repository branch page");

  return received.data;
}

export async function getWorkspaceStatus(handle: string, generation: number): Promise<WorkspaceStatus> {
  const res = await request<unknown>({
    method: "GET",
    path: `/v1/workspaces/${encodeURIComponent(handle)}/status?generation=${generation}`,
    ctx: "getWorkspaceStatus",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: ADMIN_READ_TIMEOUT_MS,
  });
  const status = WorkspaceStatusSchema.safeParse(res.body);
  if (res.status !== 200 || !status.success || status.data.workspace.handle !== handle ||
      status.data.workspace.generation !== generation)
    throw new MaisterError("ACP_PROTOCOL", "Selected host returned a different workspace status");

  return status.data;
}

export async function getWorkspaceDiff(handle: string, input: WorkspaceDiffQuery): Promise<WorkspaceEvidenceObject> {
  const query = new URLSearchParams({
    generation: String(input.generation),
    ...(input.base ? { base: input.base } : {}),
    ...(input.head ? { head: input.head } : {}),
    ...(input.checkpointId ? { checkpointId: input.checkpointId } : {}),
    ...(input.format ? { format: input.format } : {}),
  });
  return getWorkspaceEvidence(handle, "diff", query, input.generation);
}

export async function getWorkspaceLog(handle: string, input: WorkspaceLogQuery): Promise<WorkspaceEvidenceObject> {
  const query = new URLSearchParams({
    generation: String(input.generation),
    ...(input.cursor ? { cursor: input.cursor } : {}),
    ...(input.limit !== undefined ? { limit: String(input.limit) } : {}),
    ...(input.base ? { base: input.base } : {}),
    ...(input.head ? { head: input.head } : {}),
  });

  return getWorkspaceEvidence(handle, "log", query, input.generation);
}

export async function getWorkspaceChangeSummary(
  handle: string,
  input: WorkspaceChangeSummaryQuery,
  signal: AbortSignal,
): Promise<WorkspaceChangeSummary> {
  const query = new URLSearchParams({ generation: String(input.generation) });
  if (input.base) query.set("base", input.base);
  if (input.checkpointId) query.set("checkpointId", input.checkpointId);
  if (input.fingerprint) query.set("fingerprint", input.fingerprint);
  const res = await request<unknown>({
    method: "GET",
    path: `/v1/workspaces/${encodeURIComponent(handle)}/change-summary?${query}`,
    ctx: "getWorkspaceChangeSummary",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: ADMIN_READ_TIMEOUT_MS,
    signal,
  });
  const parsed = WorkspaceChangeSummarySchema.safeParse(res.body);
  if (
    res.status !== 200 ||
    !parsed.success ||
    parsed.data.handle !== handle ||
    parsed.data.generation !== input.generation ||
    parsed.data.checkpointId !== input.checkpointId ||
    (input.base !== undefined && parsed.data.baseCommit !== input.base) ||
    (parsed.data.restart !== undefined) !==
      (input.fingerprint === "restart" || input.fingerprint === "current") ||
    (parsed.data.sha256 !== undefined) !== (input.fingerprint === "review")
  )
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Selected host returned a different workspace summary range",
    );

  return parsed.data;
}

export async function getWorkspaceReviewFingerprint(
  handle: string,
  input: { generation: number; base: string },
): Promise<WorkspaceReviewFingerprint> {
  const query = new URLSearchParams({ generation: String(input.generation), base: input.base });
  const res = await request<unknown>({
    method: "GET",
    path: `/v1/workspaces/${encodeURIComponent(handle)}/review-fingerprint?${query}`,
    ctx: "getWorkspaceReviewFingerprint",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: ADMIN_READ_TIMEOUT_MS,
  });
  const parsed = WorkspaceReviewFingerprintSchema.safeParse(res.body);
  if (!parsed.success || parsed.data.baseCommit !== input.base || parsed.data.generation !== input.generation)
    throw new MaisterError("ACP_PROTOCOL", "Selected host returned a different review fingerprint range");

  return parsed.data;
}

export async function getWorkspaceChangePreview(
  handle: string,
  input: WorkspaceChangeQuery,
): Promise<WorkspaceChangePreview> {
  const query = new URLSearchParams();
  const { includeIndexWitness, ...selection } = input;

  for (const [key, value] of Object.entries(selection)) {
    if (value !== undefined) query.set(key, String(value));
  }
  if (includeIndexWitness) query.set("includeIndexWitness", "1");
  const result = await request<unknown>({
    method: "GET",
    path: `/v1/workspaces/${encodeURIComponent(handle)}/change-preview?${query}`,
    ctx: "getWorkspaceChangePreview",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: ADMIN_READ_TIMEOUT_MS,
  });
  const preview = WorkspaceChangePreviewSchema.safeParse(result.body);

  if (
    !preview.success ||
    preview.data.workspaceId !== handle ||
    (input.sourceWitness !== undefined &&
      preview.data.sourceWitness !== input.sourceWitness) ||
    (input.mode === "changes") !== "items" in preview.data ||
    ("items" in preview.data &&
      (preview.data.indexWitness !== undefined) !== Boolean(includeIndexWitness)) ||
    ("preview" in preview.data &&
      (input.mode === "file") !== (preview.data.entry !== undefined))
  )
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Selected host returned an invalid workspace preview",
    );

  return preview.data;
}

export async function getWorkspaceRepositoryFiles(
  handle: string,
  input: { generation: number; base: string },
): Promise<readonly string[]> {
  const query = new URLSearchParams({
    generation: String(input.generation),
    base: input.base,
  });
  const result = await request<unknown>({
    method: "GET",
    path: `/v1/workspaces/${encodeURIComponent(handle)}/repository-files?${query}`,
    ctx: "getWorkspaceRepositoryFiles",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: ADMIN_READ_TIMEOUT_MS,
  });
  const catalog = WorkspaceRepositoryFilesSchema.safeParse(result.body);

  if (
    !catalog.success ||
    catalog.data.generation !== input.generation ||
    catalog.data.baseCommit !== input.base
  )
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Selected host returned a different workspace repository catalog",
    );

  return catalog.data.paths;
}

export async function captureWorkspaceAttachment(
  handle: string,
  input: WorkspaceAttachmentCapture,
): Promise<WorkspaceAttachmentSeal> {
  const result = await request<unknown>({
    method: "POST",
    path: `/v1/workspaces/${encodeURIComponent(handle)}/attachment-captures`,
    body: input,
    ctx: "captureWorkspaceAttachment",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: 15_000,
  });
  const receipt = WorkspaceAttachmentSealSchema.safeParse(result.body);
  if (!receipt.success || receipt.data.objectId !== input.commandId)
    throw new MaisterError("ACP_PROTOCOL", "Selected host returned an invalid attachment capture seal");

  return receipt.data;
}

export async function verifyWorkspaceOutputs(
  handle: string,
  input: WorkspaceOutputVerificationRequest,
): Promise<WorkspaceOutputVerificationResponse> {
  const result = await request<unknown>({
    method: "POST",
    path: `/v1/workspaces/${encodeURIComponent(handle)}/output-verifications`,
    body: input,
    ctx: "verifyWorkspaceOutputs",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: 60_000,
  });
  const parsed = WorkspaceOutputVerificationResponseSchema.safeParse(result.body);
  if (
    !parsed.success ||
    parsed.data.commandId !== input.commandId ||
    parsed.data.mode !== input.payload.mode ||
    parsed.data.workspaceGeneration !== input.payload.workspaceGeneration
  ) {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Selected host returned an invalid output verification response",
    );
  }

  return parsed.data;
}

async function getWorkspaceEvidence(handle: string, resource: "diff" | "log", query: URLSearchParams, generation: number): Promise<WorkspaceEvidenceObject> {
  const res = await request<unknown>({
    method: "GET",
    path: `/v1/workspaces/${encodeURIComponent(handle)}/${resource}?${query}`,
    ctx: `getWorkspaceEvidence/${resource}`,
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: ADMIN_READ_TIMEOUT_MS,
  });
  const evidence = WorkspaceEvidenceObjectSchema.safeParse(res.body);
  if (res.status !== 200 || !evidence.success || evidence.data.generation !== generation)
    throw new MaisterError("ACP_PROTOCOL", "Selected host returned an invalid workspace evidence reference");

  return evidence.data;
}

export async function getWorkspaceCommandReceipt(
  commandId: string,
  eventId?: string,
): Promise<WorkspaceCommandReceipt | null> {
  try {
    const res = await request<unknown>({
      method: "GET",
      path: `/v1/commands/${encodeURIComponent(commandId)}${eventId ? `?eventId=${encodeURIComponent(eventId)}` : ""}`,
      ctx: "getWorkspaceCommandReceipt",
      fallbackCode: "ACP_PROTOCOL",
      timeoutMs: ADMIN_READ_TIMEOUT_MS,
    });
    const receipt = WorkspaceCommandReceiptSchema.safeParse(res.body);
    if (!receipt.success || receipt.data.commandId !== commandId)
      throw new MaisterError("ACP_PROTOCOL", "Selected host returned an invalid workspace receipt");

    return receipt.data;
  } catch (error) {
    if (httpStatusOf(error) === 404) return null;
    throw error;
  }
}

export async function getWorkspaceCommandRetirementReceipt(
  commandId: string,
): Promise<WorkspaceWorkloadRetirementReceipt | null> {
  try {
    const res = await request<unknown>({
      method: "GET",
      path: `/v1/commands/${encodeURIComponent(commandId)}`,
      ctx: "getWorkspaceCommandRetirementReceipt",
      fallbackCode: "ACP_PROTOCOL",
      timeoutMs: ADMIN_READ_TIMEOUT_MS,
    });
    const receipt = WorkspaceWorkloadRetirementReceiptSchema.safeParse(res.body);
    if (!receipt.success || receipt.data.commandId !== commandId)
      throw new MaisterError("ACP_PROTOCOL", "Selected host returned an invalid workspace receipt");

    return receipt.data;
  } catch (error) {
    if (httpStatusOf(error) === 404) return null;
    throw error;
  }
}

/** ADR-167 D5 amendment: the raw span body; the transport validates it. */
export async function readRuntimeEventSpan(input: {
  streamId: string;
  after: string;
  through: string;
  signal?: AbortSignal;
}): Promise<unknown> {
  const query = new URLSearchParams({
    streamId: input.streamId,
    after: input.after,
    through: input.through,
  });
  const res = await request<unknown>({
    method: "GET",
    path: `/runtime-events/span?${query}`,
    ctx: "readRuntimeEventSpan",
    fallbackCode: "EXECUTOR_UNAVAILABLE",
    timeoutMs: ADMIN_READ_TIMEOUT_MS,
    signal: input.signal,
  });

  return res.body;
}

// Structural twins of the `contracts.ts` retirement pair. This module is the
// lower layer (contracts imports from it, never the reverse), so the shapes are
// declared here and flow outward by assignability.
export type CommandRetirementRequest = {
  expectedRequestSha256: string | null;
  expectedPhase: "completed" | "rejected";
  assignmentEpoch: number;
};

export type CommandRetirementAck = {
  commandId: string;
  requestSha256: string | null;
  phase: "completed" | "rejected";
  retiredAt: string;
  compacted: boolean;
};

export async function retireCommand(
  commandId: string,
  proof: CommandRetirementRequest,
): Promise<CommandRetirementAck> {
  const res = await request<CommandRetirementAck>({
    method: "POST",
    path: `/commands/${encodeURIComponent(commandId)}/retirement`,
    body: proof,
    ctx: "retireCommand",
    fallbackCode: "PRECONDITION",
    timeoutMs: ADMIN_READ_TIMEOUT_MS,
  });

  return res.body;
}

export async function retireWorkspaceCommand(
  commandId: string,
  proof: CommandRetirementRequest,
): Promise<CommandRetirementAck> {
  const res = await request<CommandRetirementAck>({
    method: "POST",
    path: `/v1/commands/${encodeURIComponent(commandId)}/retirement`,
    body: proof,
    ctx: "retireWorkspaceCommand",
    fallbackCode: "PRECONDITION",
    timeoutMs: ADMIN_READ_TIMEOUT_MS,
  });

  return res.body;
}

export async function getRuntimeObject(
  objectId: string,
): Promise<RuntimeObjectWireMetadata | null> {
  try {
    const response = await request<unknown>({
      method: "GET",
      path: `/runtime-objects/${encodeURIComponent(objectId)}`,
      ctx: "getRuntimeObject",
      fallbackCode: "PRECONDITION",
      timeoutMs: ADMIN_READ_TIMEOUT_MS,
    });

    return parseRuntimeObjectWireMetadata(response.body);
  } catch (error) {
    if (httpStatusOf(error) === 404) return null;
    throw error;
  }
}

export async function writeSharedMedia(input: SharedMediaWrite, signal?: AbortSignal): Promise<SharedMediaReceipt> {
  const response = await request<unknown>({
    method: "POST", path: `/runtime-objects/${encodeURIComponent(input.objectId)}/shared-publication`,
    body: input, ctx: "writeSharedMedia", fallbackCode: "EXECUTOR_UNAVAILABLE", timeoutMs: 120_000, signal,
  });
  return z.strictObject({
    objectId: z.guid(), generation: z.number().int().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/), sizeBytes: z.number().int().nonnegative(),
    profileId: z.string(), fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    versionId: z.string().min(1).max(1024),
  }).parse(response.body);
}

const livePreviewReceipt = z.strictObject({
  leaseId: z.guid(), containerId: z.string(), state: z.enum(["starting", "ready", "stopped"]),
});

function livePreviewControlHeaders(): Record<string, string> {
  const key = process.env.MAISTER_LIVE_PREVIEW_CONTROL_KEY;
  if (!key || !/^[A-Za-z0-9_-]{43,128}$/u.test(key))
    throw new MaisterError("CONFIG", "Live preview control authentication is unavailable");
  return { authorization: `Bearer ${key}` };
}

export async function readHostLivePreviewCapability(): Promise<boolean> {
  const response = await request<unknown>({
    method: "GET", path: "/runtime-live-preview-capability", ctx: "readHostLivePreviewCapability",
    fallbackCode: "EXECUTOR_UNAVAILABLE", timeoutMs: 4000, headers: livePreviewControlHeaders(),
  });
  return z.strictObject({ available: z.boolean() }).parse(response.body).available;
}

export async function startHostLivePreview(
  leaseId: string, input: { runId: string; assignmentId: string; epoch: number; workspaceId: string;
    expiresAt: number; profile: LivePreviewProfile }, signal?: AbortSignal,
): Promise<LivePreviewContainer> {
  const response = await request<unknown>({ method: "POST", path: `/runtime-live-previews/${encodeURIComponent(leaseId)}`,
    body: input, ctx: "startHostLivePreview", fallbackCode: "EXECUTOR_UNAVAILABLE", timeoutMs: 50_000,
    headers: livePreviewControlHeaders(), signal });
  return livePreviewReceipt.parse(response.body);
}

export async function stopHostLivePreview(leaseId: string, containerId?: string): Promise<LivePreviewContainer> {
  const query = containerId ? "?" + new URLSearchParams({ containerId }) : "";
  const response = await request<unknown>({
    method: "DELETE", path: `/runtime-live-previews/${encodeURIComponent(leaseId)}${query}`,
    ctx: "stopHostLivePreview", fallbackCode: "EXECUTOR_UNAVAILABLE", timeoutMs: 40_000, headers: livePreviewControlHeaders(),
  });
  return livePreviewReceipt.parse(response.body);
}

export async function readHostLivePreviewLogs(leaseId: string, containerId?: string): Promise<string> {
  const query = containerId ? "?" + new URLSearchParams({ containerId }) : "";
  const response = await request<unknown>({
    method: "GET", path: `/runtime-live-previews/${encodeURIComponent(leaseId)}/logs${query}`,
    ctx: "readHostLivePreviewLogs", fallbackCode: "EXECUTOR_UNAVAILABLE", timeoutMs: 15_000, headers: livePreviewControlHeaders(),
  });
  return z.object({ text: z.string().max(32000) }).parse(response.body).text;
}

export async function requestHostLivePreview(
  leaseId: string, input: { containerId: string; port: number; path: string; method: string;
    contentType?: string; body?: string }, signal?: AbortSignal,
) {
  const response = await request<unknown>({
    method: "POST", path: `/runtime-live-previews/${encodeURIComponent(leaseId)}/http`,
    ctx: "requestHostLivePreview", fallbackCode: "EXECUTOR_UNAVAILABLE", timeoutMs: 25_000, body: input,
    headers: livePreviewControlHeaders(), signal,
  });
  return z.object({ status: z.number().int().min(200).max(599), type: z.string().nullable(),
    location: z.string().nullable(), bytes: z.string().max(12 * 1024 * 1024) }).parse(response.body);
}

export async function openHostLivePreviewSocket(
  leaseId: string, input: { containerId: string; port: number; path: string; protocols: string[] },
) {
  const response = await request<unknown>({ method: "POST", path: `/runtime-live-previews/${leaseId}/socket`,
    ctx: "openHostLivePreviewSocket", fallbackCode: "EXECUTOR_UNAVAILABLE", timeoutMs: 8000,
    body: input, headers: livePreviewControlHeaders() });
  return z.object({ socketId: z.guid() }).parse(response.body).socketId;
}

export async function readHostLivePreviewSocket(leaseId: string, socketId: string, after: number) {
  const response = await request<unknown>({
    method: "GET", path: `/runtime-live-previews/${leaseId}/socket/${socketId}?after=${after}`,
    ctx: "readHostLivePreviewSocket", fallbackCode: "EXECUTOR_UNAVAILABLE", timeoutMs: 3000, headers: livePreviewControlHeaders(),
  });
  return z.object({ closed: z.boolean(), frames: z.array(z.object({
    seq: z.number().int().positive(), type: z.enum(["text", "binary"]), value: z.string().max(65536),
  })).max(96) }).parse(response.body);
}

export async function writeHostLivePreviewSocket(leaseId: string, socketId: string, frame: {
  type: "text" | "binary"; value: string;
}) {
  await request<unknown>({ method: "POST", path: `/runtime-live-previews/${leaseId}/socket/${socketId}`,
    ctx: "writeHostLivePreviewSocket", fallbackCode: "EXECUTOR_UNAVAILABLE", timeoutMs: 3000, body: frame,
    headers: livePreviewControlHeaders() });
}

export async function closeHostLivePreviewSocket(leaseId: string, socketId: string) {
  await request<unknown>({ method: "DELETE", path: `/runtime-live-previews/${leaseId}/socket/${socketId}`,
    ctx: "closeHostLivePreviewSocket", fallbackCode: "EXECUTOR_UNAVAILABLE", timeoutMs: 3000, headers: livePreviewControlHeaders() });
}

export async function reserveRuntimeObject(
  envelope: WireEnvelope,
  opts: CommandWireOptions = {},
): Promise<RuntimeObjectWireMetadata> {
  const response = await request<unknown>({
    method: "POST",
    path: "/runtime-objects",
    body: envelope,
    ctx: "reserveRuntimeObject",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: opts.timeoutMs,
  });

  return parseRuntimeObjectWireMetadata(response.body);
}

function invalidBinaryRequest(ctx: string): MaisterError {
  logger.warn(
    { ctx, transport: "not_sent", reason: "transport_request_invalid" },
    "runtime-object-request-refused",
  );

  return new MaisterError("ACP_PROTOCOL", `${ctx}: invalid binary request`, {
    details: { transport: "not_sent", reason: "transport_request_invalid" },
  });
}

type BinaryReply = { response: UndiciResponse; finish: () => void };

async function runtimeObjectBinaryResponse(input: {
  path: string;
  method: "GET" | "PUT";
  headers?: Record<string, string>;
  bytes?: Uint8Array;
  timeoutMs?: number | null;
  signal?: AbortSignal;
  ctx: string;
}): Promise<BinaryReply> {
  if (
    input.timeoutMs !== undefined &&
    input.timeoutMs !== null &&
    (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0)
  ) {
    throw invalidBinaryRequest(input.ctx);
  }
  const timeoutMs = input.timeoutMs ?? ADMIN_READ_TIMEOUT_MS;
  const controller = new AbortController();
  let request: UndiciRequest;

  // Construction is synchronous and cannot have reached the peer. Do not
  // classify malformed local headers/URLs as uncertain remote execution.
  try {
    request = new UndiciRequest(`${baseUrl()}${input.path}`, {
      method: input.method,
      ...supervisorAddressOptions(input.headers),
      body: input.bytes,
      cache: "no-store",
    });
  } catch {
    throw invalidBinaryRequest(input.ctx);
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const finish = () => clearTimeout(timer);

  try {
    // Undici clones the preflight Request and follows its signal weakly.
    // Bind cancellation directly to the fetch that owns the response body.
    const response = await undiciFetch(request, {
      signal: combineSignals(input.signal, controller.signal),
      dispatcher: timeoutMs > 10_000 ? longLivedDispatcher : binaryDispatcher,
    });

    logger.debug(
      {
        ctx: input.ctx,
        method: input.method,
        bytes: input.bytes?.byteLength,
        status: response.status,
      },
      "runtime-object-response",
    );

    // The deadline covers body consumption, not only response headers.
    return { response, finish };
  } catch (error) {
    finish();
    throw networkErrorToMaister(error, input.ctx);
  }
}

async function throwRuntimeObjectWireError(
  response: UndiciResponse,
  ctx: string,
): Promise<never> {
  let body: unknown = null;

  try {
    body = await response.json();
  } catch {
    // A non-JSON 5xx cannot prove whether host state advanced.
    if (response.status >= 500) {
      throw unknownOutcomeError(
        new Error(`supervisor ${response.status} (non-JSON body)`),
        ctx,
        "non_json_5xx",
      );
    }
  }
  throw supervisorErrorToMaister(response.status, body, "ACP_PROTOCOL");
}

export async function uploadRuntimeObject(input: {
  objectId: string;
  envelope: WireEnvelope<{
    generation: number;
    sizeBytes: number;
    sha256: string;
  }>;
  bytes: Uint8Array;
  timeoutMs?: number | null;
}): Promise<RuntimeObjectWireMetadata> {
  const uploadSchema = z.object({
    objectId: z.string().guid(),
    commandId: z.string().guid(),
    assignmentId: z.string().guid(),
    assignmentEpoch: z.number().int().positive(),
    generation: z.number().int().positive(),
    sizeBytes: z.number().int().min(0).max(26_214_400),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  });
  const parsed = uploadSchema.safeParse({
    objectId: input.objectId,
    commandId: input.envelope.command.id,
    assignmentId: input.envelope.fence.assignmentId,
    assignmentEpoch: input.envelope.fence.assignmentEpoch,
    ...input.envelope.payload,
  });

  if (
    !parsed.success ||
    input.envelope.payload.sizeBytes !== input.bytes.byteLength ||
    createHash("sha256").update(input.bytes).digest("hex") !==
      input.envelope.payload.sha256
  ) {
    throw invalidBinaryRequest("uploadRuntimeObject");
  }
  const digest = `sha-256=:${Buffer.from(input.envelope.payload.sha256, "hex").toString("base64")}:`;
  const { response, finish } = await runtimeObjectBinaryResponse({
    path: `/runtime-objects/${encodeURIComponent(input.objectId)}/content`,
    method: "PUT",
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(input.bytes.byteLength),
      "content-digest": digest,
      "x-maister-command-id": input.envelope.command.id,
      "x-maister-command-issued-at": input.envelope.command.issuedAt,
      "x-maister-assignment-id": input.envelope.fence.assignmentId,
      "x-maister-assignment-epoch": String(
        input.envelope.fence.assignmentEpoch,
      ),
      "x-maister-object-generation": String(input.envelope.payload.generation),
      "x-maister-sha256": input.envelope.payload.sha256,
    },
    bytes: input.bytes,
    timeoutMs: input.timeoutMs,
    ctx: "uploadRuntimeObject",
  });

  try {
    if (!response.ok)
      return await throwRuntimeObjectWireError(response, "uploadRuntimeObject");

    return parseRuntimeObjectWireMetadata(await response.json());
  } catch (error) {
    if (error instanceof MaisterError) throw error;
    throw networkErrorToMaister(error, "uploadRuntimeObject");
  } finally {
    finish();
  }
}

export async function getRuntimeObjectContent(
  objectId: string,
  opts: { range?: { start: number; end?: number }; signal?: AbortSignal } = {},
): Promise<RuntimeObjectContent> {
  const opened = await verifyRuntimeObjectResponse(
    await openRuntimeObjectContent(objectId, opts),
    opts,
  );

  return {
    bytes: new Uint8Array(await new Response(opened.body).arrayBuffer()),
    contentRange: opened.contentRange,
    contentDigest: opened.contentDigest,
    reprDigest: opened.reprDigest,
    etag: opened.etag,
  };
}

export async function openRuntimeObjectContent(
  objectId: string,
  opts: { range?: { start: number; end?: number }; signal?: AbortSignal } = {},
): Promise<RuntimeObjectContentStream> {
  return openBoundedHostContent(`/runtime-objects/${encodeURIComponent(objectId)}/content`, "getRuntimeObjectContent", opts);
}

export async function getWorkspaceFileObject(
  handle: string,
  input: WorkspaceFileMediaQuery,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({
    ...input,
    generation: String(input.generation),
  });
  signal?.throwIfAborted();
  const result = await request<unknown>({
    method: "GET",
    path: `/v1/workspaces/${encodeURIComponent(handle)}/media-object?${query}`,
    ctx: "getWorkspaceFileMedia",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: ADMIN_READ_TIMEOUT_MS,
  });
  signal?.throwIfAborted();
  return WorkspaceMediaEvidenceSchema.parse(result.body);
}

export async function getWorkspaceFileMedia(
  handle: string,
  input: WorkspaceFileMediaQuery,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const query = new URLSearchParams({ ...input, generation: String(input.generation) });
  const content = await verifyRuntimeObjectResponse(
    await openBoundedHostContent(`/v1/workspaces/${encodeURIComponent(handle)}/file-content?${query}`, "getWorkspaceFileMedia", { signal }),
    {},
  );
  return new Uint8Array(await new Response(content.body).arrayBuffer());
}

async function openBoundedHostContent(
  path: string,
  ctx: string,
  opts: { range?: { start: number; end?: number }; signal?: AbortSignal },
): Promise<RuntimeObjectContentStream> {
  const range = opts.range
    ? `bytes=${opts.range.start}-${opts.range.end ?? ""}`
    : undefined;
  const { response, finish } = await runtimeObjectBinaryResponse({
    path,
    method: "GET",
    headers: { "accept-encoding": "identity", ...(range ? { range } : {}) },
    timeoutMs: ADMIN_READ_TIMEOUT_MS,
    ctx,
    signal: opts.signal,
  });

  if (!response.ok) {
    try {
      return await throwRuntimeObjectWireError(
        response,
        ctx,
      );
    } finally {
      finish();
    }
  }
  if (!response.body) {
    finish();
    throw new MaisterError(
      "ACP_PROTOCOL",
      "runtime object content response is missing its body stream",
      { details: { reason: "runtime_object_missing" } },
    );
  }
  const contentLength = response.headers.get("content-length");
  const parsedContentLength = parseObjectContentLength(contentLength);
  const headers = {
    contentLength: parsedContentLength,
    contentRange: response.headers.get("content-range"),
    contentDigest: response.headers.get("content-digest"),
    reprDigest: response.headers.get("repr-digest"),
    etag: response.headers.get("etag"),
  };

  try {
    if (
      response.status !== (range ? 206 : 200) ||
      (contentLength !== null && parsedContentLength === null) ||
      ![null, "identity"].includes(response.headers.get("content-encoding"))
    ) {
      throw runtimeObjectResponseIntegrityError();
    }
    assertRuntimeObjectResponseIdentity(headers, opts.range);
  } catch (error) {
    try {
      await response.body.cancel();
    } catch {
      logger.warn(
        { reason: "network" },
        "runtime object peer cancellation failed",
      );
    } finally {
      finish();
    }
    throw error;
  }

  const reader = response.body.getReader();
  let receivedBytes = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(stream) {
        try {
          const chunk = await reader.read();

          if (chunk.done) {
            if (
              parsedContentLength !== null &&
              receivedBytes !== parsedContentLength
            ) {
              throw runtimeObjectResponseIntegrityError();
            }
            finish();
            reader.releaseLock();
            stream.close();
          } else if (chunk.value instanceof Uint8Array) {
            receivedBytes += chunk.value.byteLength;
            if (
              receivedBytes > MAX_OBJECT_RESPONSE_BYTES ||
              (parsedContentLength !== null &&
                receivedBytes > parsedContentLength)
            ) {
              throw runtimeObjectResponseIntegrityError();
            }
            stream.enqueue(chunk.value);
          } else {
            throw new MaisterError(
              "ACP_PROTOCOL",
              "runtime object body is not binary",
            );
          }
        } catch (error) {
          try {
            await reader.cancel();
          } catch {
            logger.warn(
              { reason: "network" },
              "runtime object peer cancellation failed",
            );
          } finally {
            finish();
            reader.releaseLock();
          }
          stream.error(
            error instanceof MaisterError
              ? error
              : networkErrorToMaister(error, ctx),
          );
        }
      },
      async cancel(reason: unknown) {
        try {
          await reader.cancel(reason);
        } catch (error) {
          throw networkErrorToMaister(error, ctx);
        } finally {
          finish();
          reader.releaseLock();
        }
      },
    },
    { highWaterMark: 0 },
  );

  return {
    body,
    ...headers,
  };
}

export async function deleteRuntimeObject(
  objectId: string,
  envelope: WireEnvelope<{ generation: number }>,
  opts: CommandWireOptions = {},
): Promise<void> {
  await request<null>({
    method: "DELETE",
    path: `/runtime-objects/${encodeURIComponent(objectId)}`,
    body: envelope,
    ctx: "deleteRuntimeObject",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: opts.timeoutMs,
  });
}

export async function getExecutionHostCapabilities(): Promise<ExecutionHostDataPlaneCapabilities | null> {
  try {
    const res = await request<unknown>({
      method: "GET",
      path: "/capabilities",
      headers: {
        [CAPABILITY_PROFILE_HEADER]: "2",
        ...(supervisorEndpoint() ? { [EXECUTION_ISOLATION_HEADER]: "1" } : {}),
        [WORKSPACE_GIT_RECOVERY_HEADER]: "1",
        [WORKSPACE_BRANCH_UPDATE_HEADER]: "1",
        [OPERATIONAL_WORKSPACE_HEADER]: "1",
        [WORKSPACE_OUTPUT_VERIFICATION_HEADER]: "1",
      },
      ctx: "getExecutionHostCapabilities",
      fallbackCode: "ACP_PROTOCOL",
      timeoutMs: ADMIN_READ_TIMEOUT_MS,
    });

    return ExecutionHostDataPlaneCapabilitiesSchema.parse(res.body);
  } catch (err) {
    if (httpStatusOf(err) === 404) return null;
    throw err;
  }
}

export type RuntimeEventAckWire = {
  streamId: string;
  acknowledgedThrough: string;
};

export async function acknowledgeRuntimeEvents(input: {
  streamId: string;
  throughSequence: string;
}): Promise<RuntimeEventAckWire> {
  const res = await request<unknown>({
    method: "POST",
    path: "/runtime-events/ack",
    body: input,
    ctx: "acknowledgeRuntimeEvents",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: ADMIN_READ_TIMEOUT_MS,
  });
  const parsed = z
    .object({
      streamId: z.string().guid(),
      acknowledgedThrough: z.string().regex(/^(0|[1-9][0-9]{0,18})$/),
    })
    .strict()
    .safeParse(res.body);

  if (!parsed.success) {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "supervisor returned a malformed runtime event acknowledgement",
    );
  }

  return parsed.data;
}

export async function prepareMcpEnveloped(
  envelope: WireEnvelope,
  opts: CommandWireOptions = {},
): Promise<McpPreparationReceipt> {
  const res = await request<McpPreparationReceipt>({
    method: "POST",
    path: "/mcp/prepare",
    body: envelope,
    ctx: "prepareMcp",
    fallbackCode: "EXECUTOR_UNAVAILABLE",
    timeoutMs: opts.timeoutMs,
  });
  const parsed = z
    .object({
      hostId: z.string(),
      commandId: z.string().uuid(),
      assignmentEpoch: z.number().int().positive(),
      artifactDigest: z.string().regex(/^[a-f0-9]{64}$/),
      runtime: z.string(),
      cacheHit: z.boolean(),
    })
    .strict()
    .safeParse(res.body);

  if (
    !parsed.success ||
    parsed.data.commandId !== envelope.command.id ||
    parsed.data.hostId !== envelope.fence.hostKey ||
    parsed.data.assignmentEpoch !== envelope.fence.assignmentEpoch
  )
    throw new MaisterError(
      "ACP_PROTOCOL",
      "MCP preparation returned a mismatched receipt",
    );

  return parsed.data;
}

export async function createSessionEnveloped(
  envelope: WireEnvelope,
  opts: CommandWireOptions & { protectedWebOrigin?: string } = {},
): Promise<CreateSessionResult> {
  const res = await request<CreateSessionResult>({
    method: "POST",
    path: "/sessions",
    headers: opts.protectedWebOrigin ? { [WORKLOAD_WEB_ORIGIN_HEADER]: opts.protectedWebOrigin } : undefined,
    body: envelope,
    ctx: "createSession",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: opts.timeoutMs,
  });

  return res.body;
}

export async function startPromptEnveloped(
  sessionId: string,
  envelope: WireEnvelope<SendPromptInput>,
  opts: CommandWireOptions = {},
): Promise<PromptAccepted> {
  const response = await request<PromptAccepted>({
    method: "POST",
    path: sessionPath(sessionId, "/prompts"),
    body: envelope,
    ctx: "startPrompt",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: opts.timeoutMs ?? 10_000,
  });
  const body = response.body;

  if (
    response.status !== 202 ||
    body?.commandId !== envelope.command.id ||
    body?.state !== "accepted"
  ) {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "supervisor returned an invalid asynchronous prompt acceptance",
      {
        details: {
          reason: "prompt_admission_mismatch",
          commandId: envelope.command.id,
        },
      },
    );
  }

  return body;
}

// Input keeps its status-specific rules: 410 (and the pre-M7 404) is a
// genuinely expired deferred → terminal HITL_TIMEOUT; a parsed 5xx is the
// "unknown session" answer → definitive EXECUTOR_UNAVAILABLE.
export async function deliverInputEnveloped(
  sessionId: string,
  envelope: WireEnvelope,
  opts: CommandWireOptions = {},
): Promise<{ ok: true; replayed: boolean }> {
  try {
    const res = await request<{ ok: true }>({
      method: "POST",
      path: sessionPath(sessionId, "/input"),
      body: envelope,
      ctx: "deliverInput",
      fallbackCode: "ACP_PROTOCOL",
      timeoutMs: opts.timeoutMs,
    });

    return { ok: true, replayed: res.replayed };
  } catch (err) {
    const status = httpStatusOf(err);

    if (
      err instanceof MaisterError &&
      (status === 410 || status === 404) &&
      err.details?.reason !== "assignment_fenced"
    ) {
      throw new MaisterError("HITL_TIMEOUT", err.message, {
        details: err.details,
      });
    }

    return definitiveUnavailable(err);
  }
}

export type SteerWireResult = {
  outcome: "injected";
  parentCommandId: string;
  latencyMs: number;
  replayed: boolean;
};

const SteerWireBodySchema = z
  .object({
    outcome: z.literal("injected"),
    parentCommandId: z.string().guid(),
    latencyMs: z.number().int().nonnegative(),
  })
  .strict();

// ADR-182 C14: a host refusal (409 CONFLICT steer_*, FENCED, PRECONDITION) is
// DEFINITIVE through the shared mapping and is never retried; only a transport
// failure is an unknown outcome. A 200 whose body does not parse is kept
// unknown too — the host did answer, so converting the message could deliver
// it twice; the same-id retry replays the receipt instead.
export async function steerEnveloped(
  sessionId: string,
  envelope: WireEnvelope,
  opts: CommandWireOptions = {},
): Promise<SteerWireResult> {
  const res = await request<unknown>({
    method: "POST",
    path: sessionPath(sessionId, "/steer"),
    body: envelope,
    ctx: "steer",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: opts.timeoutMs,
  });
  const parsed = SteerWireBodySchema.safeParse(res.body);

  if (!parsed.success)
    throw unknownOutcomeError(
      new Error("supervisor returned a malformed steer outcome"),
      "steer",
      "non_json_5xx",
    );

  return { ...parsed.data, replayed: res.replayed };
}

export async function cancelPromptEnveloped(
  sessionId: string,
  envelope: WireEnvelope,
  opts: CommandWireOptions = {},
): Promise<{ cancelled: boolean }> {
  const res = await request<{ cancelled?: boolean }>({
    method: "POST",
    path: sessionPath(sessionId, "/cancel"),
    body: envelope,
    ctx: "cancelPrompt",
    fallbackCode: "ACP_PROTOCOL",
    timeoutMs: opts.timeoutMs,
  });

  return { cancelled: res.body?.cancelled === true };
}

export async function checkpointSessionEnveloped(
  sessionId: string,
  envelope: WireEnvelope,
  opts: CommandWireOptions = {},
): Promise<CheckpointResponse> {
  let body: Partial<CheckpointResponse>;

  try {
    body = (
      await request<Partial<CheckpointResponse>>({
        method: "POST",
        path: sessionPath(sessionId, "/checkpoint"),
        body: envelope,
        ctx: "checkpointSession",
        fallbackCode: "CHECKPOINT",
        timeoutMs: opts.timeoutMs,
      })
    ).body;
  } catch (err) {
    return definitiveUnavailable(err);
  }

  if (
    typeof body.alreadyCheckpointed !== "boolean" ||
    typeof body.sessionId !== "string" ||
    typeof body.monotonicId !== "number"
  ) {
    throw new MaisterError(
      "CHECKPOINT",
      `supervisor returned malformed CheckpointResponse: ${JSON.stringify(body)}`,
    );
  }

  return body as CheckpointResponse;
}

// 404 is an OUTCOME, not a failure: the session already exited in the
// list/delete interval (the `deleteSessionIfPresent` semantics).
export async function deleteSessionEnveloped(
  sessionId: string,
  envelope: WireEnvelope,
  opts: CommandWireOptions = {},
): Promise<{ outcome: DeleteSessionOutcome }> {
  try {
    await request<unknown>({
      method: "DELETE",
      path: sessionPath(sessionId),
      body: envelope,
      ctx: "deleteSession",
      fallbackCode: "ACP_PROTOCOL",
      timeoutMs: opts.timeoutMs,
    });

    return { outcome: "terminated" };
  } catch (err) {
    if (httpStatusOf(err) === 404) return { outcome: "gone" };

    return definitiveUnavailable(err);
  }
}
