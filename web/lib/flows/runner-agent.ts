import "server-only";

import type { ChildLaunchReceipt } from "@/lib/orchestrator/child-launch-context";
import type { ClaudeNativePermissions } from "../../../runtime/claude-native-permissions";
import type {
  AddressedPackageSkill,
  PackageSkillView,
} from "../../../runtime/package-skill-tree";
import type { KnowledgeAccessCapture } from "@/lib/company/types";
import type { RunResultContract } from "@/lib/run-results/types";
import type { ScheduledAgentRequestSnapshot } from "@/lib/agents/scheduled-request";
import type { CapabilityAgent } from "@/lib/config.schema";
import type {
  CapabilityBundleContent,
  PublishedCapabilityBundle,
} from "@/lib/execution-host/capability-profile";
import type { ScratchAdapterLaunch } from "@/lib/db/schema";
import type { ExecutionCommand } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { AgentMcpServer } from "@/lib/capabilities/agent-map";
import type { PackageSkillWitness } from "@/lib/capabilities/package-delivery";
import type { SessionEnforcementProfile } from "./enforcement-profile";
import type { HooksConfig } from "./hooks-config";
import type { ExecutionFlowContext, StepResult } from "./types";
import type { CreateSessionPayload } from "@/lib/execution-host/contracts";
import type { FlowActionResume } from "./graph/action-resume";
import type { OutputRepairDispatchMode } from "./graph/output-repair";

import { randomUUID } from "node:crypto";

import { eq, and, isNull, isNotNull, sql } from "drizzle-orm";
import pino from "pino";


import { acpContextFailureReason } from "../../../runtime/acp-context-failure";

import {
  attestAddressedFlowPersona,
  readAddressedFlowPersona,
} from "@/lib/agents/addressed-flow-persona";
import { agentFacadeMcpServerForRun } from "@/lib/agents/facade-mcp";
import { resolveFlowBoundAgent } from "@/lib/agents/flow-binding";
import {
  issueFlowQuestionNodeToken,
  issueProjectVaultNodeToken,
} from "@/lib/agents/tokens";
import { admitFacadeServer } from "./enforcement-profile";
import { currentFlowNodeAnswer } from "@/lib/services/flow-node-answer";
import {
  assertFlowQuestionMedia,
  assertPackageAnswerMedia,
  prepareFlowQuestionMedia,
  preparePackageAnswerMedia,
} from "@/lib/services/flow-question-media-delivery";
import { readMediaQuestionVersion } from "@/lib/services/structured-ask-media";
import { PERMISSION_RESUME_PROMPT } from "./graph/permission-resume";
import {
  recordDispatchedPrompt,
  promptDispatchKey,
} from "./graph/prompt-record";
import { renderStrict } from "./templating";
import {
  admitNodePrompt,
  nodePromptOperationKey,
  type NodePromptOwner,
} from "./graph/node-prompt-owner";
import {
  admitGatePrompt,
  flowPromptOwners,
  FlowPromptContinuationPending,
  gatePromptOperationKey,
  waitForConsensusApplication,
  waitForGateApplication,
  waitForPromptIncarnation,
  type GatePromptOwner,
} from "./graph/prompt-owner";
import {
  admitConsensusPrompt,
  consensusPromptOperationKey,
  ConsensusGenerationPending,
  type ConsensusPromptOwner,
} from "./graph/consensus/prompt-owner";
import {
  assertFlowDriverClaim,
  assertFlowDriverCommit,
  FlowDriverClaimLost,
  isFlowDriverClaimLost,
  type FlowDriverClaim,
} from "./graph/driver-claim";
import {
  checkpointFlowPromptSession,
  closeAppliedFlowPromptSession,
  deleteFlowPromptSession,
  recoverCheckpointablePromptSession,
} from "./graph/prompt-session-cleanup";
import { settleCrashedPermissionPark } from "./graph/permission-park-crash";
import {
  handleFlowPermission,
  hasPendingFlowPermission,
  parkCheckpointedGatePermission,
  replayAdmittedFlowPermissionInputs,
  type FlowPermissionOwner,
} from "./graph/prompt-permission";
import { materializeSpecialistInputAttachments } from "@/lib/specialist-assignments/attachments";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import { formatMemoryAuthoringContext } from "@/lib/memory-authoring/settings";
import {
  retainRunMemoryAuthoring,
  recordRunMemoryAuthoringDelivery,
} from "@/lib/memory-authoring/run-context";
import { isProjectionTransactionUnavailable } from "@/lib/execution-host/events/projection-transaction";
import { usesHostWorkspacePreparation } from "@/lib/execution-host/workspace-prep-predicates";
import { requireFlowWorktree } from "@/lib/execution-host/legacy-workspace";
import {
  assertMemorySessionSources,
  stageProjectFlowMemory,
} from "@/lib/agent-memory-vault/injection";
import { appendAssignmentQuestionAnswerPrompt } from "@/lib/specialist-assignments/flow-question";
import { appendSpecialistAssignmentContextPrompt } from "@/lib/specialist-assignments/projection";
import {
  isResultProducerNode,
  usesStructuredKnowledgeContext,
} from "@/lib/run-results/contract";
import { nativeFindingsCompletionPrompt } from "@/lib/run-results/findings-prompt";
import { assertOperationalDispatchIntegrity } from "@/lib/agents/operational-context";
import {
  assembleCompanySpecialistAmbientContext,
  buildCompanyAmbientQuery,
} from "@/lib/agents/company-session-context";
import { resolveAmbientMemoryEnabled } from "@/lib/brain/ambient-config";
import { bindAmbientSnapshotToDispatch } from "@/lib/brain/snapshot-dispatch";
import {
  assembleAmbientMemoryContext,
  assertAmbientDeliveryCanBeOmitted,
  type AmbientMemoryBundle,
} from "@/lib/brain/ambient-context";
import {
  assertNativeRunKnowledgeInputs,
  recordNativeRunSourcesInTransaction,
} from "@/lib/brain/knowledge-execution-access";
import { queryErrorDiagnostics, redactQueryError } from "@/lib/db/pg-error";
import {
  parseScheduledRequestSnapshot,
  appendScheduledRequest,
} from "@/lib/agents/scheduled-request";
import {
  qualifyOwnedSkillTokens,
  resolvePackageSkillTokens,
} from "@/lib/capabilities/package-skill-tokens";
import { normalizeCapabilityTokens } from "@/lib/capabilities/token-normalizer";
import {
  appendPackageSkillsPrompt,
  workspacePackageSkillsPrompt,
} from "@/lib/capabilities/package-skills";
import { createHitlRequest } from "@/lib/runs/hitl-create";
import { closeFlowNodeQuestions } from "@/lib/runs/flow-question-lifecycle";

export async function prepareFlowSpecialistInputMedia(
  db: Parameters<typeof materializeSpecialistInputAttachments>[0],
  input: {
    promptOwner: { variant: string; promptOrdinal?: number };
    client: Parameters<typeof materializeSpecialistInputAttachments>[1]["client"];
    runId: string;
    existingBlockCount: number;
    signal?: AbortSignal;
  },
) {
  if (
    input.promptOwner.variant !== "node" ||
    input.promptOwner.promptOrdinal !== 0
  ) {
    return { contentBlocks: [], objectIds: [] };
  }
  return materializeSpecialistInputAttachments(db, {
    client: input.client,
    runId: input.runId,
    scopeKey: `specialist-input:${input.runId}`,
    existingBlockCount: input.existingBlockCount,
    signal: input.signal,
  });
}
import { readWaitPromptBlocks } from "@/lib/waits/prompt-data";
import { appendCapped } from "@/lib/flows/capped-text";
import {
  completeHitlAssignmentFromCurrentActor,
  createHitlAssignmentForRun,
  systemCloseActiveAssignmentsForRun,
} from "@/lib/assignments/service";
import { getDb } from "@/lib/db/client";
import {
  executionAssignments,
  executionCommands,
  hitlRequests,
  nodeAttempts,
  runs,
} from "@/lib/db/schema";
import { nextKeepaliveAt } from "@/lib/runs/keepalive-config";
import { markCheckpointedFromExit } from "@/lib/runs/state-transitions";
import {
  createExecutionHosts,
  isFencedError,
  publishCapabilityBundle,
  type BoundClient,
  type CreateSessionResult,
  type ExecutionHosts,
  type HostAdminClient,
  type HostSessionId,
  type PlacementReason,
  type PromptResult,
  type RuntimeObjectOutputBinding,
  type SupervisorEvent,
  type SupervisorExecutorInput,
  type SupervisorRunnerInput,
} from "@/lib/execution-host";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { publishCapabilityBundleContent } from "@/lib/execution-host/capability-profile";
import { escalateHookTrip } from "@/lib/runs/hook-trip";
import { haltRuleFromEvent } from "@/lib/runs/hook-trip-rule";
import { staleSessionBinding } from "@/lib/execution-host/session-binding";
import { PromptOwnerDeferred } from "@/lib/execution-host/prompt-owner-errors";
import {
  HOST_PRESSURED_REASON,
  isHostPressuredError,
} from "@/lib/execution-host/host-pressure";
import { PromptOwnerInvariantError } from "@/lib/execution-host/prompt-owners";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import { PromptIncarnationPending } from "@/lib/execution-host/prompt-incarnation";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

function isConsensusOwner(
  owner: GatePromptOwner | NodePromptOwner | ConsensusPromptOwner,
): owner is ConsensusPromptOwner {
  return (
    owner.variant === "consensus_verifier" ||
    owner.variant === "consensus_synthesis"
  );
}

const log = pino({
  name: "flow-runner",
  level: process.env.LOG_LEVEL ?? "info",
});

// ADR-165: the accumulator itself lives in lib/flows/capped-text.ts, shared
// with the standalone-agent capture path. The cap value stays local — this is
// the flow-node path's historic 1 MiB, and the two paths are free to differ.
const STDOUT_CAP_BYTES = 1024 * 1024;

export type AgentStepLike = {
  id: string;
  type: "agent";
  mode: "new-session";
  prompt: string;
};

// FIXME(any): dual drizzle-orm peer-dep variants (mirrors lib/scheduler.ts).
type DbClientLike = any;
export type { DbClientLike };

export type AgentSessionCapabilities = Pick<
  CreateSessionPayload,
  "mcpServers" | "enforcementProfile"
>;

export type RunAgentStepCtx = {
  waitContentNodes?: readonly string[];
  formAnswerBindings?: readonly import("@/lib/config.schema").FormAnswerBinding[];
  resultContract?: RunResultContract | null;
  knowledgeAccess?: KnowledgeAccessCapture | null;
  runtimeRoot: string;
  projectSlug: string;
  runId: string;
  scheduledRequestSnapshot?: ScheduledAgentRequestSnapshot | null;
  stepId: string;
  nodeAttemptId?: string;
  // S2.12: required. A node dispatch that cannot name its owner has no
  // prompt to send.
  promptOwner: GatePromptOwner | NodePromptOwner | ConsensusPromptOwner;
  coordinatorChildLaunchReceipts?: readonly ChildLaunchReceipt[];
  flowDriverClaim?: FlowDriverClaim;
  signal?: AbortSignal;
  worktreePath: string | undefined;
  // ADR-166: the caller's once-per-driver-generation binding, resolved lazily
  // at the first agent dispatch (so a mocked step never binds and a failed
  // binding surfaces as THIS step's failure, with its attempt in the ledger).
  bindExecution?: () => Promise<AgentExecution>;
  // M34 (ADR-089): the node's `settings.agent` catalog binding — resolved at
  // dispatch (session-mode prompt substitution / subagent materialization).
  agentBinding?: { id: string };
  // M39 (ADR-106): the run's DRIVING agent (a launch with flow_ref) — its `.md`
  // persona is injected on EVERY ai_coding node (augment-not-replace). A per-node
  // `agentBinding` wins for that node; otherwise this run-level persona applies.
  runPersonaAgentId?: string;
  executor: {
    id: string;
    agent: CapabilityAgent;
    model: string;
    env?: Record<string, string>;
  };
  runner?: SupervisorRunnerInput;
  // M42 (ADR-114): the logical Flow session this step runs in — forwarded to the
  // supervisor for per-session cost/event attribution, and the identity the
  // create ack binds. REQUIRED: a step that omits it inherits the run's
  // `default` session, rebinding that session's ACP handle to a throwaway
  // process and adding a second live incarnation to it, which
  // `run_session_incarnations_active_run_session_uq` refuses. A substep that
  // runs alongside a node's session names ITSELF (see gates-exec /
  // consensus/runtime, and `sync-${attempt}` in runs/sync-target).
  sessionName: string;
  context: ExecutionFlowContext;
  packageSkillView?: PackageSkillView;
  addressedPackageSkills?: readonly AddressedPackageSkill[];
  selectedPackageSkills?: readonly PackageSkillWitness[];
  capabilityProfilePath?: string;
  capabilityInstructionsPath?: string;
  capabilityContent?: CapabilityBundleContent;
  claudePermissions?: ClaudeNativePermissions;
  outputObjects?: RuntimeObjectOutputBinding[];
  sealMode?: "fail_fast" | "report_all";
  adapterLaunch?: ScratchAdapterLaunch;
  mcpServers?: AgentMcpServer[];
  // Prepare ephemeral credentials only when a new owned create is admitted.
  // Reattachment uses the existing canonical descriptor and its credential.
  prepareSessionCapabilities?: () => Promise<AgentSessionCapabilities>;
  profileDigest?: string;
  // M30 (ADR-081): rework `resume` — respawn the adapter and restore the
  // prior attempt's conversation via the ACP session/resume protocol call.
  // Unresumable → fall back to a fresh session and flag sessionFallback.
  resumeSessionId?: string;
  // B1 (execution-policy permissions=auto_approve): resolved from the run's
  // execution_policy snapshot in runGraph; threaded to the supervisor session
  // so the requestPermission handler auto-approves inline (L3).
  autoApprovePermissions?: boolean;
  // ADR-108 (M40): resolved guardrail rule set (resolveHooksConfig in runGraph),
  // threaded onto the supervisor session body so the hook interceptor arms.
  hooksConfig?: HooksConfig;
  // ADR-130: derived capability-enforcement set (deriveSessionEnforcementProfile in
  // runGraph), threaded onto the session body so the capability_guard interceptor arms.
  enforcementProfile?: SessionEnforcementProfile;
  /** ADR-252 (T13): defer eager deleteSession after end_turn so runner-graph can run same-session output repair. */
  keepOpenForRepair?: boolean;
  /** Isolated sessions that may later be resumed must checkpoint rather than delete on clean completion. */
  checkpointOnComplete?: boolean;
  /** ADR-252 (T13): Tier 1 live-session reuse handle returned by the immediately preceding turn. */
  reuseKeptSession?: KeptAgentSession;
  /** ADR-252 (T13): focused corrective prompt payload (skips persona/memory/ambient/task replay). */
  repairPromptOverride?: RepairPromptOverride;
  /** ADR-252 (T13): gates promptOrdinal > 0 branches (answer/media replay) on the active resume kind. */
  actionResumeKind?: FlowActionResume["kind"];
  db?: DbClientLike;
};

/** ADR-252 (T13): live ACP session kept open across post-action validation for Tier 1 repair. */
export type KeptAgentSession = Readonly<{
  hostSessionId: HostSessionId;
  sessionId: string;
  incarnationId: string | null;
  acpSessionId: string;
  appliedCommandId: string | null;
  requireConfirmedTeardown: boolean;
  checkpointOnComplete?: boolean;
  execution: AgentExecution;
}>;

/** ADR-252 (T13): corrective prompt payload locked by authorizeOutputRepair. */
export type RepairPromptOverride = Readonly<{
  text: string;
  sha256: string;
  round: number;
  dispatchMode: OutputRepairDispatchMode;
}>;

// ADR-166 D3/E-EH-11: the driver's execution seam — a client BOUND to the
// run's active assignment (every host-bound command carries that epoch, so a
// superseded driver is fenced by the host, never silently re-bound) plus the
// host-scoped admin reads (the per-session event stream). Bound ONCE per
// driver generation by the graph runner; tests inject a fake-backed pair.
export type AgentExecution = {
  client: BoundClient;
  admin: HostAdminClient;
};

export async function bindExecution(
  hosts: ExecutionHosts,
  runId: string,
  opts: { assignmentId?: string | null; reason?: PlacementReason } = {},
): Promise<AgentExecution> {
  return hosts.executionFor(runId, opts);
}

async function assignmentIsCurrent(
  db: DbClientLike,
  execution: AgentExecution,
): Promise<boolean> {
  const rows = await db
    .select({ state: executionAssignments.state })
    .from(executionAssignments)
    .where(eq(executionAssignments.id, execution.client.assignment.id))
    .limit(1);

  return rows[0]?.state === "active";
}

type PermissionDeliverer = (
  sessionId: string,
  requestId: string,
  optionId: string,
) => Promise<{ ok: true }>;

type PermissionCanceller = (
  sessionId: string,
  requestId: string,
  reason: string,
) => Promise<{ ok: true }>;

function permissionDelivererFor(client: BoundClient): PermissionDeliverer {
  return (sessionId, requestId, optionId) =>
    client.deliverInput(sessionId, {
      kind: "permission",
      action: "select",
      requestId,
      optionId,
    });
}

function permissionCancellerFor(client: BoundClient): PermissionCanceller {
  return (sessionId, requestId, reason) =>
    client.deliverInput(sessionId, {
      kind: "permission",
      action: "cancel",
      requestId,
      reason: reason.slice(0, 256),
    });
}

function synthesizePermissionPrompt(toolCall: unknown): string {
  const tc = (toolCall ?? {}) as { title?: string };

  return tc.title ? `Approve ${tc.title}?` : "Approve tool call?";
}

type PermissionContext = {
  db: DbClientLike;
  runId: string;
  stepId: string;
  // The HOST session id (the supervisor's URL key) — never the ACP resume
  // handle. It is what the permission HITL row stores and replays against.
  supervisorSessionId: string;
  cancelPermission: PermissionCanceller;
  deliverPermission: PermissionDeliverer;
  ownedPrompt?: { owner: FlowPermissionOwner; client: BoundClient };
};

// M8 T11 / D9: look for a prior hitl_requests row where the operator
// already submitted an intent (response set) but it has not been
// delivered (respondedAt null). If found, auto-deliver against the
// NEW requestId and mark the ORIGINAL row's respondedAt with audit.
async function tryAutoDeliverStoredIntent(
  ev: Extract<SupervisorEvent, { type: "session.permission_request" }>,
  pctx: PermissionContext,
): Promise<{ delivered: boolean; reason?: string }> {
  const priorRows = await pctx.db
    .select()
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.runId, pctx.runId),
        eq(hitlRequests.stepId, pctx.stepId),
        eq(hitlRequests.kind, "permission"),
        isNull(hitlRequests.respondedAt),
        isNotNull(hitlRequests.response),
      ),
    )
    .limit(1);
  const prior = priorRows[0];

  if (!prior) return { delivered: false };

  const stored = prior.response as { optionId?: string } | null;
  const optionId = stored?.optionId;

  if (!optionId) return { delivered: false };

  const priorRequestId =
    (prior.schema as { requestId?: string } | null)?.requestId ?? null;
  const startedAt = Date.now();

  try {
    await pctx.deliverPermission(
      pctx.supervisorSessionId,
      ev.requestId,
      optionId,
    );
    await pctx.db.transaction(async (tx: DbClientLike) => {
      const stamped = await tx
        .update(hitlRequests)
        .set({
          respondedAt: new Date(),
          response: {
            optionId,
            _audit: {
              originalRequestId: priorRequestId,
              reissuedRequestId: ev.requestId,
              deliveredViaResume: true,
            },
          },
        })
        .where(eq(hitlRequests.id, prior.id))
        .returning({ id: hitlRequests.id });

      if (stamped.length > 0) {
        const projectRows = await tx
          .select({ projectId: runs.projectId })
          .from(runs)
          .where(eq(runs.id, pctx.runId));

        await emitWebhookEvent({
          db: tx,
          type: "hitl.responded",
          projectId: projectRows[0].projectId,
          runId: pctx.runId,
          data: { hitlRequestId: prior.id, kind: prior.kind, via: "auto" },
        });
      }
    });
    await completeHitlAssignmentFromCurrentActor({
      db: pctx.db,
      hitlRequestId: prior.id,
      eventKind: "responded",
      payload: {
        optionId,
        originalRequestId: priorRequestId,
        reissuedRequestId: ev.requestId,
        deliveredViaResume: true,
      },
    });

    log.info(
      {
        runId: pctx.runId,
        stepId: pctx.stepId,
        originalRequestId: priorRequestId,
        reissuedRequestId: ev.requestId,
        supervisorSessionId: pctx.supervisorSessionId,
        latencyMs: Date.now() - startedAt,
      },
      "auto-delivered stored intent on resumed session",
    );

    return { delivered: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    log.warn(
      {
        runId: pctx.runId,
        stepId: pctx.stepId,
        originalRequestId: priorRequestId,
        reissuedRequestId: ev.requestId,
        err: message,
      },
      "auto-deliver supervisor 5xx — leaving intent un-acked; agent will retry",
    );

    return { delivered: false, reason: message };
  }
}

async function handlePermissionRequest(
  ev: Extract<SupervisorEvent, { type: "session.permission_request" }>,
  pctx: PermissionContext,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (pctx.ownedPrompt) {
    await handleFlowPermission({
      db: pctx.db,
      client: pctx.ownedPrompt.client,
      owner: pctx.ownedPrompt.owner,
      hostSessionId: pctx.supervisorSessionId,
      stepId: pctx.stepId,
      event: ev,
      prompt: synthesizePermissionPrompt(ev.toolCall),
    });

    return { ok: true };
  }
  const auto = await tryAutoDeliverStoredIntent(ev, pctx);

  if (auto.delivered) {
    return { ok: true } as const;
  }

  const hitlRequestId = randomUUID();
  const permissionSchema = {
    requestId: ev.requestId,
    options: ev.options,
    toolCall: ev.toolCall,
    supervisorSessionId: pctx.supervisorSessionId,
  };
  const prompt = synthesizePermissionPrompt(ev.toolCall);
  let persistedHitlId = hitlRequestId;
  let reused = false;

  try {
    await pctx.db.transaction(async (tx: DbClientLike) => {
      // Dedup on re-emit (resume/reconnect): if an UNDECIDED (response IS NULL)
      // open permission row already exists for this (run, step), refresh it in
      // place instead of inserting a duplicate. Without this, every keep-alive
      // checkpoint→resume cycle stacks another inbox card onto the same blocked
      // step. The decided-but-undelivered case is handled by
      // tryAutoDeliverStoredIntent above; here we own the still-open case.
      const priorOpen = await tx
        .select({ id: hitlRequests.id })
        .from(hitlRequests)
        .where(
          and(
            eq(hitlRequests.runId, pctx.runId),
            eq(hitlRequests.stepId, pctx.stepId),
            eq(hitlRequests.kind, "permission"),
            isNull(hitlRequests.respondedAt),
            isNull(hitlRequests.response),
          ),
        )
        .limit(1);

      reused = priorOpen[0] !== undefined;
      persistedHitlId = priorOpen[0]?.id ?? hitlRequestId;

      if (reused) {
        await tx
          .update(hitlRequests)
          .set({ schema: permissionSchema, prompt })
          .where(eq(hitlRequests.id, persistedHitlId));
      } else {
        await createHitlRequest(tx, {
          id: hitlRequestId,
          runId: pctx.runId,
          stepId: pctx.stepId,
          kind: "permission",
          schema: permissionSchema,
          prompt,
        });
        await createHitlAssignmentForRun({
          db: tx,
          runId: pctx.runId,
          hitlRequestId,
          stepId: pctx.stepId,
          actionKind: "permission",
          roleRefs: [],
          title: prompt,
        });
      }

      const flipped = await tx
        .update(runs)
        // Arm the keep-alive idle window on the Running→NeedsInput flip (the
        // status guard means this fires only on a genuine block, not a re-emit
        // while already NeedsInput). Without it keepalive_until stays null, the
        // sweeper never idles the run, and the agent runs forever re-emitting.
        // Mirrors the agent-run path (lib/agents/launch.ts).
        // The node cursor belongs to the graph runner, which stamped node.id
        // before dispatch. `pctx.stepId` is the SESSION's label — the gate id
        // for a gate, `<node>-verify` for a consensus substep — and writing it
        // here left `runs.current_step_id` naming no graph node at all, which
        // breaks every node derivation and admission fence downstream.
        .set({
          status: "NeedsInput",
          keepaliveUntil: nextKeepaliveAt(),
        })
        .where(and(eq(runs.id, pctx.runId), eq(runs.status, "Running")))
        .returning({ projectId: runs.projectId });
      const projectRows =
        flipped.length > 0
          ? flipped
          : await tx
              .select({ projectId: runs.projectId })
              .from(runs)
              .where(eq(runs.id, pctx.runId));

      // A brand-new request announces itself; a reused row is the same request
      // re-blocking, so only the run.needs_input transition (below) fires.
      if (!reused) {
        await emitWebhookEvent({
          db: tx,
          type: "hitl.requested",
          projectId: projectRows[0].projectId,
          runId: pctx.runId,
          data: { hitlRequestId, kind: "permission", nodeId: null },
        });
      }

      if (flipped.length > 0) {
        await emitWebhookEvent({
          db: tx,
          type: "run.needs_input",
          projectId: flipped[0].projectId,
          runId: pctx.runId,
          data: { reason: "permission", nodeId: null },
        });
      }
    });
    log.info(
      {
        runId: pctx.runId,
        stepId: pctx.stepId,
        hitlRequestId: persistedHitlId,
        reused,
        requestId: ev.requestId,
        supervisorSessionId: pctx.supervisorSessionId,
      },
      reused
        ? "permission_request re-emit reused open row; run kept at NeedsInput"
        : "permission_request persisted; run transitioned to NeedsInput",
    );

    return { ok: true } as const;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    log.error(
      {
        runId: pctx.runId,
        stepId: pctx.stepId,
        requestId: ev.requestId,
        err: message,
      },
      "permission persistence failed — cancelling supervisor deferred",
    );
    try {
      await pctx.cancelPermission(
        pctx.supervisorSessionId,
        ev.requestId,
        `DB_PERSIST_FAILED:${message.slice(0, 128)}`,
      );
    } catch (cancelErr) {
      const cm =
        cancelErr instanceof Error ? cancelErr.message : String(cancelErr);

      log.warn(
        {
          runId: pctx.runId,
          stepId: pctx.stepId,
          requestId: ev.requestId,
          err: cm,
        },
        "cancelPermission also failed; supervisor timeout will fire",
      );
    }
    try {
      await pctx.db.transaction(async (tx: DbClientLike) => {
        const rows = await tx
          .update(runs)
          .set({ status: "Crashed", endedAt: new Date() })
          .where(and(eq(runs.id, pctx.runId), eq(runs.status, "Running")))
          .returning({
            projectId: runs.projectId,
            taskId: runs.taskId,
            flowId: runs.flowId,
            runKind: runs.runKind,
            parentRunId: runs.parentRunId,
          });

        if (rows.length > 0) {
          if (rows[0].runKind === "flow")
            await closeFlowNodeQuestions(
              tx,
              pctx.runId,
              "permission persistence failed",
            );
          await emitWebhookEvent({
            db: tx,
            type: "run.crashed",
            projectId: rows[0].projectId,
            runId: pctx.runId,
            data: { errorCode: "CRASH" },
          });
          await emitDomainEvent({
            db: tx,
            kind: "run.crashed",
            projectId: rows[0].projectId,
            runId: pctx.runId,
            taskId: rows[0].taskId,
            actor: { type: "system", id: null },
            parentRunId: rows[0].parentRunId,
            cause: {
              code: "CRASH",
              reason: "permission_persist_failed",
              source: "graph",
            },
            payload: {
              runId: pctx.runId,
              taskId: rows[0].taskId,
              flowId: rows[0].flowId,
              runKind: rows[0].runKind,
              reason: "CRASH",
            },
          });
        }
      });
      await systemCloseActiveAssignmentsForRun({
        db: pctx.db,
        runId: pctx.runId,
        reason: "permission persistence failed before HITL wait became durable",
      });
    } catch (updateErr) {
      log.warn(
        {
          runId: pctx.runId,
          err:
            updateErr instanceof Error ? updateErr.message : String(updateErr),
        },
        "run-to-Crashed update failed after persist failure",
      );
    }

    return { ok: false, reason: message } as const;
  }
}

// The agent produced output after a permission request. That means the
// permission was ANSWERED only when its HITL row carries a response — a
// keep-alive/park checkpoint cancels the deferred with a reason instead, and
// the adapter still emits an update ("permission outcome: cancelled") on the
// way out. Flipping on that update would race the NeedsInput-guarded
// checkpoint transitions and strand the run `Running`. The response is stored
// in the respond route's Phase-1 transaction, BEFORE the wire delivery, so an
// update that beats the acknowledgement still sees it; a miss is retried on the
// next update. Returns whether the run was flipped.
async function transitionBackToRunning(
  db: DbClientLike,
  runId: string,
  requestId: string,
): Promise<boolean> {
  try {
    const answered = (
      (await db
        .select({ id: hitlRequests.id, response: hitlRequests.response })
        .from(hitlRequests)
        .where(
          and(
            eq(hitlRequests.runId, runId),
            eq(hitlRequests.kind, "permission"),
            sql`${hitlRequests.schema}->>'requestId' = ${requestId}`,
            isNotNull(hitlRequests.response),
          ),
        )
        .limit(1)) as Array<{ id: string; response: unknown }>
    ).some((row) => row.response !== null && row.response !== undefined);

    if (!answered) return false;

    await db
      .update(runs)
      .set({ status: "Running" })
      .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInput")));

    return true;
  } catch (err) {
    log.warn(
      { runId, err: err instanceof Error ? err.message : String(err) },
      "NeedsInput→Running update failed",
    );

    return false;
  }
}

type EventConsumer = {
  abort: AbortController;
  failureSignal: AbortSignal;
  done: Promise<void>;
  snapshot: () => string;
  reset: () => void;
  permissionPersistFailure: () => { reason: string } | null;
  // M8 Codex review fix #1: true iff a `session.exited` event with
  // `reason: "checkpoint"` was observed on the SSE stream. The runner
  // uses this to suppress step success even when the adapter returned
  // `stopReason: "end_turn"` (which it will, because a cancelled-with-
  // reason permission is journaled-for-replay, not denied).
  checkpointReasonObserved: () => boolean;
  // Resolves true as soon as the checkpoint exit reason is observed, or false
  // after `waitMs` (a prompt failure racing our own checkpoint teardown).
  checkpointObserved: (waitMs: number) => Promise<boolean>;
  // ADR-108 (M40): true iff a halting guardrail trip was escalated for this
  // session. escalateHookTrip already CAS'd Running→NeedsInput + opened the
  // hook_trip HITL, so the runner MUST surface STEP_CHECKPOINTED WITHOUT
  // markCheckpointedFromExit (which would flip NeedsInput→NeedsInputIdle and
  // break the runFlow NeedsInput resume).
  hookTripEscalated: () => boolean;
  // ADR-108 (M40): true iff escalateHookTrip REJECTED — the pre-tx checkpoint
  // returned EXECUTOR_UNAVAILABLE (live halt, undeliverable) or its tx threw. The
  // run is stranded Running with no hook_trip HITL, so the runner MUST surface
  // CRASH (not a clean STEP_CHECKPOINTED) — runFlow marks it Crashed and
  // crash-reconcile/recover can session/resume the retained acpSessionId.
  hookTripEscalateFailed: () => boolean;
};

function executorToSupervisorInput(
  exec: RunAgentStepCtx["executor"],
): SupervisorExecutorInput {
  return {
    agent: exec.agent,
    model: exec.model,
    ...(exec.env === undefined ? {} : { env: exec.env }),
  };
}

function startEventConsumer(
  sessionId: string,
  execution: AgentExecution,
  permissionCtx?: PermissionContext,
): EventConsumer {
  const abort = new AbortController();
  const failure = new AbortController();
  let buf = "";
  let pendingPermissionRequestId: string | null = null;
  let persistFailure: { reason: string } | null = null;
  let checkpointObserved = false;
  let streamEnded = false;
  const checkpointWaiters: Array<() => void> = [];
  let hookEscalated = false;
  let hookEscalateFailed = false;
  const pendingWork: Promise<void>[] = [];

  const done = (async () => {
    try {
      for await (const ev of execution.admin.streamSession(sessionId, {
        signal: abort.signal,
      })) {
        // ADR-108 (M40): a halting guardrail trip (repetition / no_progress)
        // checkpoints + escalates to NeedsInput; a path_guard deny is
        // record-only (the supervisor already denied inline, deny-and-continue).
        // Claim once — the supervisor halts a session a single time.
        if (ev.type === "session.hook_trip" && permissionCtx) {
          if (ev.disposition === "halt" && !hookEscalated) {
            hookEscalated = true;
            // ADR-130: capability_guard also halts (Nth deny) — carry the real rule
            // (not mislabeled repetition) via the single exhaustive mapper.
            const haltRule = haltRuleFromEvent(ev.rule);

            pendingWork.push(
              escalateHookTrip({
                db: permissionCtx.db,
                runId: permissionCtx.runId,
                stepId: permissionCtx.stepId,
                supervisorSessionId: permissionCtx.supervisorSessionId,
                rule: haltRule,
                toolCall: ev.toolCall,
                diagnostics: ev.diagnostics,
                runKind: "flow",
                checkpointSession: (id) => execution.client.checkpoint(id),
              }).then(
                (r) => {
                  // Benign no-escalate (run gone / not Running / lost CAS) →
                  // un-claim so the runner does not suppress the normal
                  // checkpoint/exit handling. (EXECUTOR_UNAVAILABLE now rejects.)
                  if (!r.escalated) hookEscalated = false;
                },
                (err: unknown) => {
                  // escalateHookTrip rejected: either the pre-tx checkpoint
                  // returned EXECUTOR_UNAVAILABLE (the halt is live but
                  // undeliverable) or its tx threw. Either way the run is stranded
                  // Running with no hook_trip HITL. Un-claim and flag the failure
                  // so the runner surfaces CRASH instead of a clean checkpoint —
                  // without this, Promise.allSettled swallows the rejection and
                  // hookEscalated stays true (false STEP_CHECKPOINTED on a
                  // stranded run).
                  hookEscalated = false;
                  hookEscalateFailed = true;
                  log.error(
                    {
                      runId: permissionCtx.runId,
                      err: err instanceof Error ? err.message : String(err),
                    },
                    "hook_trip escalation threw — surfacing CRASH",
                  );
                },
              ),
            );
          } else if (ev.disposition === "deny") {
            log.debug(
              { runId: permissionCtx.runId, rule: ev.rule },
              "path_guard deny — run continues (record-only)",
            );
          }
        }
        if (ev.type === "session.permission_request" && permissionCtx) {
          pendingPermissionRequestId = ev.requestId;
          pendingWork.push(
            handlePermissionRequest(ev, permissionCtx).then(
              (outcome) => {
                if (!outcome.ok && !persistFailure) {
                  persistFailure = { reason: outcome.reason };
                }
              },
              (error: unknown) => {
                persistFailure = {
                  reason: isMaisterError(error)
                    ? error.code
                    : "permission_handler_failed",
                };
                log.error(
                  {
                    runId: permissionCtx.runId,
                    requestId: ev.requestId,
                    reason: persistFailure.reason,
                  },
                  "owned-permission-handler-failed",
                );
                failure.abort(error);
              },
            ),
          );
        }
        if (ev.type === "session.update") {
          if (
            pendingPermissionRequestId &&
            permissionCtx &&
            !permissionCtx.ownedPrompt
          ) {
            const requestId = pendingPermissionRequestId;

            pendingWork.push(
              transitionBackToRunning(
                permissionCtx.db,
                permissionCtx.runId,
                requestId,
              ).then((flipped) => {
                if (flipped && pendingPermissionRequestId === requestId) {
                  pendingPermissionRequestId = null;
                }
              }),
            );
          }
          const update = ev.update as {
            sessionUpdate?: string;
            content?: { type?: string; text?: string };
          } | null;

          if (
            update?.sessionUpdate === "agent_message_chunk" &&
            update.content?.type === "text" &&
            typeof update.content.text === "string"
          ) {
            buf = appendCapped(buf, update.content.text, STDOUT_CAP_BYTES);
          }
        }
        if (ev.type === "session.line") {
          // Defensive: legacy raw-line events may carry text we still want to capture.
          const line = (
            ev as Extract<SupervisorEvent, { type: "session.line" }>
          ).line;

          buf = appendCapped(buf, line + "\n", STDOUT_CAP_BYTES);
        }
        if (ev.type === "session.exited" || ev.type === "session.crashed") {
          if (ev.type === "session.exited" && ev.reason === "checkpoint") {
            checkpointObserved = true;
            for (const wake of checkpointWaiters.splice(0)) wake();
          }
          break;
        }
      }
    } catch (err) {
      if (abort.signal.aborted) return;
      const error = redactQueryError(err);

      log.warn(
        {
          sessionId,
          ...queryErrorDiagnostics(err),
          err: error instanceof Error ? error.message : String(error),
        },
        "event-consumer error",
      );
      // Accepted owned prompts must yield to durable continuation when their
      // event reader fails; leaving the waiter alive strands permission HITL.
      failure.abort(err);
    } finally {
      await Promise.allSettled(pendingWork);
      streamEnded = true;
      for (const wake of checkpointWaiters.splice(0)) wake();
    }
  })();

  return {
    abort,
    failureSignal: failure.signal,
    done,
    snapshot: () => buf,
    reset: () => {
      buf = "";
    },
    permissionPersistFailure: () => persistFailure,
    checkpointReasonObserved: () => checkpointObserved,
    // Settles as soon as the checkpoint reason lands OR the stream ends (a
    // crash / clean exit is a definitive "not a checkpoint") — never sits out
    // the full grace period behind a consumer that already finished.
    checkpointObserved: (waitMs) =>
      checkpointObserved || streamEnded
        ? Promise.resolve(checkpointObserved)
        : new Promise<boolean>((resolve) => {
            const settle = () => {
              clearTimeout(timer);
              resolve(checkpointObserved);
            };
            const timer = setTimeout(settle, waitMs);

            timer.unref?.();
            checkpointWaiters.push(settle);
          }),
    hookTripEscalated: () => hookEscalated,
    hookTripEscalateFailed: () => hookEscalateFailed,
  };
}

// M30 (ADR-078/081 interplay): a resumed rework session may carry gate-chat
// turns whose L1 preamble said "read-only, do not modify the workspace" — the
// rework prompt must explicitly lift that, or the agent may refuse edits.
// Server-side constant, never user text, prepended AFTER template rendering.
const RESUME_READONLY_LIFT =
  "Note: any earlier read-only review-chat instructions no longer apply — " +
  "this is a rework turn and workspace edits are expected.\n\n";

async function findOwnedPrompt(
  db: Db,
  runId: string,
  key: string,
): Promise<ExecutionCommand | null> {
  const [command] = await db
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, runId),
        eq(executionCommands.kind, "session.prompt"),
        eq(executionCommands.logicalOperationKey, key),
      ),
    )
    .limit(1);

  return command ?? null;
}

async function waitForNodeApplication(
  db: Db,
  client: BoundClient,
  commandId: string,
  owner: NodePromptOwner,
  signal?: AbortSignal,
): Promise<StepResult> {
  let waitError: unknown;

  try {
    try {
      await client.waitForPrompt(
        { commandId },
        { owners: flowPromptOwners, signal },
      );
    } catch (error) {
      waitError = error;
    }
    const [row] = await db
      .select({ attempt: nodeAttempts, run: runs, command: executionCommands })
      .from(nodeAttempts)
      .innerJoin(runs, eq(runs.id, nodeAttempts.runId))
      .innerJoin(executionCommands, eq(executionCommands.id, commandId))
      .where(eq(nodeAttempts.id, owner.nodeAttemptId));
    const completion = row?.attempt.actionCompletion;

    if (
      !row ||
      !completion ||
      completion.commandId !== commandId ||
      completion.promptOrdinal !== owner.promptOrdinal ||
      row.command.applicationState !== "applied" ||
      row.command.runId !== row.run.id ||
      row.command.executionAssignmentId !== client.assignment.id ||
      row.run.status !== "Running" ||
      row.run.currentStepId !== row.attempt.nodeId ||
      row.run.executionAssignmentId !== client.assignment.id ||
      row.attempt.executionAssignmentId !== client.assignment.id
    )
      throw new FlowPromptContinuationPending(
        commandId,
        waitError ??
          new PromptOwnerInvariantError("node_action_completion_pending"),
      );

    return {
      ...completion.result,
      originalOutput: completion.originalOutput,
      durationMs: 0,
    };
  } catch (error) {
    if (error instanceof FlowPromptContinuationPending) throw error;
    throw new FlowPromptContinuationPending(commandId, error);
  }
}

async function replayPermissionInputsForContinuation(
  db: Db,
  client: BoundClient,
  commandId: string,
): Promise<void> {
  log.debug(
    { runId: client.assignment.runId, commandId },
    "owned-permission-input-replay",
  );
  try {
    await replayAdmittedFlowPermissionInputs(db, client, commandId);
  } catch (cause) {
    throw new FlowPromptContinuationPending(commandId, cause);
  }
}

// ADR-177: reattachment checks the shared child-crash boundary before it
// waits on an answer whose adapter session no longer exists.
async function reattachNodePrompt(
  ctx: RunAgentStepCtx,
  owner: NodePromptOwner,
  execution?: AgentExecution,
): Promise<AgentStepResult | null> {
  const db = ctx.db ?? getDb();
  const existing = await findOwnedPrompt(
    db,
    ctx.runId,
    nodePromptOperationKey(owner),
  );

  if (!existing) return null;
  // The boundary settled the run `Crashed`: this driver yields — the cause
  // names what happened, not an invariant break.
  if (
    await db.transaction((tx: Db) =>
      settleCrashedPermissionPark(tx, {
        runId: ctx.runId,
        owner,
        command: existing,
      }),
    )
  )
    throw new FlowPromptContinuationPending(
      existing.id,
      new MaisterError(
        "CRASH",
        "the node's agent session crashed; the run was settled Crashed",
        { details: { reason: "session_crashed" } },
      ),
    );
  const bound =
    execution ??
    (ctx.bindExecution
      ? await ctx.bindExecution()
      : await bindExecution(createExecutionHosts({ db }), ctx.runId));

  if (existing.executionAssignmentId !== bound.client.assignment.id)
    throw staleSessionBinding(ctx.runId, existing.executionAssignmentId);
  if (!existing.targetSessionId)
    throw new PromptOwnerInvariantError("node_permission_session_missing");
  await replayPermissionInputsForContinuation(db, bound.client, existing.id);
  const consumer = startEventConsumer(existing.targetSessionId, bound, {
    db,
    runId: ctx.runId,
    stepId: ctx.stepId,
    supervisorSessionId: existing.targetSessionId,
    cancelPermission: permissionCancellerFor(bound.client),
    deliverPermission: permissionDelivererFor(bound.client),
    ownedPrompt: { owner, client: bound.client },
  });
  let result: StepResult;

  try {
    result = await waitForNodeApplication(
      db,
      bound.client,
      existing.id,
      owner,
      AbortSignal.any([
        consumer.failureSignal,
        ...(ctx.signal ? [ctx.signal] : []),
      ]),
    );
  } finally {
    consumer.abort.abort();
    await consumer.done;
  }
  if (consumer.permissionPersistFailure())
    throw new FlowPromptContinuationPending(
      existing.id,
      new PromptOwnerInvariantError("node_permission_pending"),
    );

  if (result.ok && ctx.checkpointOnComplete) {
    const keptSession = await recoverCheckpointablePromptSession(
      db,
      bound,
      existing.id,
      owner,
    );

    if (keptSession && ctx.keepOpenForRepair)
      return { ...result, appliedCommandId: existing.id, keptSession };
    await releaseKeptSession(
      keptSession,
      { runId: ctx.runId, nodeAttemptId: owner.nodeAttemptId },
      { claim: ctx.flowDriverClaim, signal: ctx.signal },
    );
  } else {
    await closeAppliedFlowPromptSession(
      db,
      bound.client,
      existing.id,
      ctx.flowDriverClaim,
      ctx.signal,
    );
  }

  return { ...result, appliedCommandId: existing.id };
}

async function assertGatePermissionSettled(
  db: Db,
  runId: string,
  commandId: string,
): Promise<void> {
  const [run] = await db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));
  const pending = await hasPendingFlowPermission(db, runId, commandId);

  if (run?.status !== "Running" || pending)
    throw new FlowPromptContinuationPending(
      commandId,
      new PromptOwnerInvariantError("gate_permission_pending"),
    );
}

export async function reattachGatePrompt(
  ctx: Pick<
    RunAgentStepCtx,
    | "db"
    | "runId"
    | "stepId"
    | "bindExecution"
    | "signal"
    | "resultContract"
    | "knowledgeAccess"
  >,
  owner: GatePromptOwner,
  execution?: AgentExecution,
): Promise<StepResult | null> {
  const db = ctx.db ?? getDb();

  if (usesStructuredKnowledgeContext(ctx))
    await assertNativeRunKnowledgeInputs(db, ctx.runId);
  const existing = await findOwnedPrompt(
    db,
    ctx.runId,
    gatePromptOperationKey(owner),
  );

  if (!existing) return null;
  const park = await db
    .transaction(async (tx: Db) => {
      if (
        existing.applicationState === "applied" &&
        (await parkCheckpointedGatePermission(tx, existing))
      )
        return "checkpointed";

      return (await settleCrashedPermissionPark(tx, {
        runId: ctx.runId,
        owner,
        command: existing,
      }))
        ? "crashed"
        : null;
    })
    .catch((cause: unknown) => {
      if (cause instanceof PromptOwnerDeferred)
        throw new FlowPromptContinuationPending(existing.id, cause);
      throw cause;
    });

  if (park === "checkpointed")
    throw new FlowPromptContinuationPending(
      existing.id,
      new MaisterError("CHECKPOINT", "Gate permission is parked for resume"),
    );
  if (park === "crashed")
    throw new FlowPromptContinuationPending(
      existing.id,
      new MaisterError(
        "CRASH",
        "the gate's agent session crashed; the run was settled Crashed",
        { details: { reason: "session_crashed" } },
      ),
    );
  const bound =
    execution ??
    (ctx.bindExecution
      ? await ctx.bindExecution()
      : await bindExecution(createExecutionHosts({ db }), ctx.runId));

  if (existing.executionAssignmentId !== bound.client.assignment.id)
    throw staleSessionBinding(ctx.runId, existing.executionAssignmentId);
  if (!existing.targetSessionId)
    throw new PromptOwnerInvariantError("gate_permission_session_missing");
  await replayPermissionInputsForContinuation(db, bound.client, existing.id);
  const consumer = startEventConsumer(existing.targetSessionId, bound, {
    db,
    runId: ctx.runId,
    stepId: ctx.stepId,
    supervisorSessionId: existing.targetSessionId,
    cancelPermission: permissionCancellerFor(bound.client),
    deliverPermission: permissionDelivererFor(bound.client),
    ownedPrompt: { owner, client: bound.client },
  });

  try {
    await waitForGateApplication(
      db,
      bound.client,
      existing.id,
      AbortSignal.any([
        consumer.failureSignal,
        ...(ctx.signal ? [ctx.signal] : []),
      ]),
    );
  } finally {
    consumer.abort.abort();
    await consumer.done;
  }
  if (consumer.permissionPersistFailure())
    throw new FlowPromptContinuationPending(
      existing.id,
      new PromptOwnerInvariantError("gate_permission_pending"),
    );
  await assertGatePermissionSettled(db, ctx.runId, existing.id);
  await closeAppliedFlowPromptSession(db, bound.client, existing.id);
  log.info(
    {
      runId: ctx.runId,
      nodeAttemptId: owner.nodeAttemptId,
      evaluationId: owner.evaluationId,
      commandId: existing.id,
    },
    "gate-prompt-reattached",
  );

  return { ok: true, stdout: "", vars: {}, durationMs: 0 };
}

async function reattachConsensusPrompt(
  ctx: Pick<RunAgentStepCtx, "db" | "runId" | "bindExecution">,
  owner: ConsensusPromptOwner,
  execution?: AgentExecution,
): Promise<StepResult | null> {
  const db = ctx.db ?? getDb();
  const existing = await findOwnedPrompt(
    db,
    ctx.runId,
    consensusPromptOperationKey(owner),
  );

  if (!existing) return null;
  // Superseded means the immutable result already exists under another writer;
  // the runtime reads it. Anything else is still owed by its owner worker.
  if (
    existing.applicationState !== "applied" &&
    existing.applicationState !== "superseded"
  )
    throw new ConsensusGenerationPending(
      owner.variant === "consensus_verifier"
        ? owner.verdictId
        : owner.synthesisId,
    );
  const bound =
    execution ??
    (ctx.bindExecution
      ? await ctx.bindExecution()
      : await bindExecution(createExecutionHosts({ db }), ctx.runId));

  await closeAppliedFlowPromptSession(db, bound.client, existing.id);

  return { ok: true, stdout: "", vars: {}, durationMs: 0 };
}

type AgentStepResult = StepResult & {
  acpSessionId?: string;
  sessionFallback?: boolean;
  appliedCommandId?: string | null;
  keptSession?: KeptAgentSession;
};

function isHostOwnedSessionWorkspace(
  ctx: Pick<RunAgentStepCtx, "worktreePath">,
  client: BoundClient,
): boolean {
  return (
    !ctx.worktreePath ||
    client.host?.kind === "outbound" ||
    (client.host?.capabilities != null &&
      usesHostWorkspacePreparation(client.host))
  );
}

/** ADR-252 (T13): builds the exact corrective prompt dispatched for an output-repair turn. */
export function resolveRepairDispatchPrompt(
  override: RepairPromptOverride,
  hasResumeSessionId: boolean,
): string {
  return override.dispatchMode === "session_resume" && hasResumeSessionId
    ? RESUME_READONLY_LIFT + override.text
    : override.text;
}

/**
 * ADR-252 (T13): tears down a kept live ACP session, preserving PR #77's
 * `requireConfirmedTeardown` contract by yielding `FlowPromptContinuationPending`
 * when host-owned session teardown fails without fencing or driver-claim loss.
 */
export async function releaseKeptSession(
  kept: KeptAgentSession | null | undefined,
  meta?: { runId?: string; nodeId?: string; nodeAttemptId?: string },
  opts?: { claim?: FlowDriverClaim; signal?: AbortSignal; deleteOnly?: boolean },
): Promise<void> {
  if (!kept) return;
  const shouldCheckpoint = !opts?.deleteOnly && Boolean(kept.checkpointOnComplete);

  log.debug(
    {
      ...meta,
      sessionId: kept.sessionId,
      incarnationId: kept.incarnationId,
      requireConfirmedTeardown: kept.requireConfirmedTeardown,
      checkpointOnComplete: shouldCheckpoint,
    },
    "releaseKeptSession",
  );
  try {
    const teardown = shouldCheckpoint
      ? checkpointFlowPromptSession
      : deleteFlowPromptSession;

    await teardown(
      kept.execution.client,
      kept.hostSessionId,
      opts?.claim,
      opts?.signal,
    );
  } catch (err) {
    if (isFencedError(err) || isFlowDriverClaimLost(err)) {
      log.info(
        { ...meta, sessionId: kept.sessionId },
        "[FIX] kept-session teardown yielded to the current owner",
      );
      throw err;
    }
    if (kept.requireConfirmedTeardown) {
      log.warn(
        {
          ...meta,
          err: err instanceof Error ? err.message : String(err),
          sessionId: kept.sessionId,
          commandId: kept.appliedCommandId,
          teardownKind: shouldCheckpoint ? "checkpoint" : "deleteSession",
        },
        "releaseKeptSession teardown failed after applied host-owned prompt — yielding to continuation",
      );
      throw new FlowPromptContinuationPending(kept.appliedCommandId, err);
    }
    log.warn(
      {
        ...meta,
        err: err instanceof Error ? err.message : String(err),
        sessionId: kept.sessionId,
        teardownKind: shouldCheckpoint ? "checkpoint" : "deleteSession",
      },
      "releaseKeptSession teardown failed (non-fatal)",
    );
  }
}

export async function runAgentStep(
  step: AgentStepLike,
  ctx: RunAgentStepCtx,
  execution?: AgentExecution,
): Promise<AgentStepResult> {
  try {
    return await dispatchAgentStep(step, ctx, execution);
  } catch (error) {
    const failure = redactQueryError(error);

    if (failure !== error && !isFlowDriverClaimLost(failure)) {
      log.error(
        {
          runId: ctx.runId,
          stepId: ctx.stepId,
          ...queryErrorDiagnostics(error),
        },
        "agent step persistence failed",
      );
    }
    throw failure;
  }
}

async function resolveFlowRolePrompt(
  prompt: string,
  ctx: RunAgentStepCtx,
): Promise<{ prompt: string; personaId: string | null }> {
  const agentId = ctx.agentBinding?.id ?? ctx.runPersonaAgentId;
  const withPersona = (body: string): string => {
    const persona =
      ctx.selectedPackageSkills && agentId
        ? qualifyOwnedSkillTokens(
            body,
            ctx.selectedPackageSkills,
            agentId.split(":")[0],
          )
        : body;

    return `${persona}\n\n## Task\n\n${prompt}`;
  };

  if (!ctx.worktreePath && agentId) {
    const persona = await readAddressedFlowPersona(
      ctx.db,
      ctx.runId,
      ctx.stepId,
      agentId,
    );
    const rolePrompt = usesStructuredKnowledgeContext(ctx)
      ? await attestAddressedFlowPersona(ctx.db, {
          runId: ctx.runId,
          nodeAttemptId: ctx.nodeAttemptId,
          persona,
        })
      : persona.prompt;

    return persona.mode === "session"
      ? { prompt: withPersona(rolePrompt), personaId: agentId }
      : { prompt, personaId: null };
  }
  let promptTemplate = prompt;
  let personaId: string | null = null;

  // M34 (ADR-089): a catalog-agent binding substitutes the inline prompt —
  // the agent's .md body becomes the system block and the node prompt is
  // appended as the task block (mode=session), or the definition is
  // materialized into .claude/agents/ for Claude self-delegation
  // (mode=subagent; the inline prompt stays the driver).
  if (ctx.agentBinding) {
    const bound = await resolveFlowBoundAgent({
      agentId: ctx.agentBinding.id,
      runId: ctx.runId,
      nodeAttemptId: ctx.nodeAttemptId,
      executorAgent: ctx.executor.agent,
      worktreePath: requireFlowWorktree(ctx.worktreePath),
      db: ctx.db,
    });

    if (bound.mode === "session") {
      promptTemplate = withPersona(bound.prompt);
      personaId = ctx.agentBinding.id;
    }
  } else if (ctx.runPersonaAgentId) {
    // M39 (ADR-106): the run's DRIVING agent (a launch with flow_ref) augments
    // EVERY ai_coding node — its `.md` body is the persona/system block, the
    // node keeps its own task prompt (order persona-then-task). The driving
    // agent is launched by its own trigger and need not declare the "flow"
    // trigger, so that check is skipped; launch validates mode=session.
    const bound = await resolveFlowBoundAgent({
      agentId: ctx.runPersonaAgentId,
      runId: ctx.runId,
      nodeAttemptId: ctx.nodeAttemptId,
      executorAgent: ctx.executor.agent,
      worktreePath: requireFlowWorktree(ctx.worktreePath),
      db: ctx.db,
      requireFlowTrigger: false,
    });

    if (bound.mode === "session") {
      promptTemplate = withPersona(bound.prompt);
      personaId = ctx.runPersonaAgentId;
    }
  }

  return { prompt: promptTemplate, personaId };
}

async function dispatchAgentStep(
  step: AgentStepLike,
  ctx: RunAgentStepCtx,
  execution?: AgentExecution,
): Promise<AgentStepResult> {
  const isOutputRepair =
    ctx.actionResumeKind === "output_repair" &&
    ctx.repairPromptOverride !== undefined;
  const preparedPrompt =
    !isOutputRepair && usesStructuredKnowledgeContext(ctx)
      ? await resolveFlowRolePrompt(step.prompt, ctx)
      : undefined;

  if (usesStructuredKnowledgeContext(ctx))
    await assertNativeRunKnowledgeInputs(ctx.db ?? getDb(), ctx.runId);
  if ("owner" in ctx.context.run && ctx.context.run.owner.kind === "company")
    await assertOperationalDispatchIntegrity(ctx.db ?? getDb(), ctx.runId, {
      verifyPhase: "pre_prompt",
      assignmentId:
        execution?.client.assignment.id ??
        (ctx.flowDriverClaim?.scope === "assignment"
          ? ctx.flowDriverClaim.assignmentId
          : undefined),
      signal: ctx.signal,
    });
  // Existing immutable requests do not depend on today's template or context.
  // A consensus cell re-enters through its own logical operation key instead.
  if (ctx.promptOwner) {
    const completed = isConsensusOwner(ctx.promptOwner)
      ? await reattachConsensusPrompt(ctx, ctx.promptOwner, execution)
      : ctx.promptOwner.variant === "node" ||
          ctx.promptOwner.variant === "permission_resume"
        ? await reattachNodePrompt(ctx, ctx.promptOwner, execution)
        : await reattachGatePrompt(ctx, ctx.promptOwner, execution);

    if (completed) return completed;
  }
  const nodeAttemptId = ctx.nodeAttemptId;
  const isProjectNode =
    nodeAttemptId &&
    !("owner" in ctx.context.run) &&
    (ctx.promptOwner?.variant === "node" ||
      ctx.promptOwner?.variant === "permission_resume");
  const database: Db = ctx.db ?? getDb();

  let role: { prompt: string; personaId: string | null };
  let memory: Awaited<ReturnType<typeof stageProjectFlowMemory>> | null = null;
  let ambient: AmbientMemoryBundle | null = null;
  let visiblePrompt: string;
  let resolvedPrompt: string;

  if (isOutputRepair && ctx.repairPromptOverride) {
    if (isProjectNode && (ctx.resumeSessionId || ctx.reuseKeptSession))
      await database.transaction((tx) =>
        assertMemorySessionSources(tx, ctx.runId, {
          recipientAttemptId: nodeAttemptId,
        }),
      );
    role = { prompt: "", personaId: null };
    visiblePrompt = resolveRepairDispatchPrompt(
      ctx.repairPromptOverride,
      Boolean(ctx.resumeSessionId),
    );
    resolvedPrompt = visiblePrompt;
  } else {
    role = preparedPrompt ?? (await resolveFlowRolePrompt(step.prompt, ctx));

    const rendered = renderStrict(
      role.prompt,
      ctx.context as unknown as Record<string, unknown>,
      { traceLog: log },
    );
    // Cross-runner capability-token normalization is web-side only (FR-E2); the
    // supervisor still forwards the assembled prompt verbatim. A capability the
    // resolved runner cannot honor → WARN + proceed (FR-E5), never a hard fail.
    const normalized = normalizeCapabilityTokens(
      ctx.selectedPackageSkills
        ? resolvePackageSkillTokens(rendered, ctx.selectedPackageSkills)
        : rendered,
      ctx.executor.agent,
    );

    if (normalized.warnings.length > 0) {
      log.warn(
        {
          runId: ctx.runId,
          stepId: ctx.stepId,
          agent: ctx.executor.agent,
          warnings: normalized.warnings,
        },
        "[capability-tokens] referenced capability not available on runner — proceeding",
      );
    }

    const skillPrompt =
      "owner" in ctx.context.run || !ctx.worktreePath
        ? ""
        : await workspacePackageSkillsPrompt(
            ctx.worktreePath,
            ctx.runId,
            ctx.packageSkillView || ctx.addressedPackageSkills
              ? ctx.nodeAttemptId
              : undefined,
            ctx.selectedPackageSkills,
          );
    const ordinaryPrompt = appendScheduledRequest(
      nativeFindingsCompletionPrompt(
        isResultProducerNode(ctx.resultContract ?? null, ctx.stepId)
          ? ctx.resultContract
          : null,
        appendPackageSkillsPrompt(normalized.text, skillPrompt),
      ),
      parseScheduledRequestSnapshot(ctx.scheduledRequestSnapshot),
    );
    const actionPrompt =
      ctx.promptOwner?.variant === "permission_resume" ||
      ((ctx.promptOwner?.variant === "gate_ai" ||
        ctx.promptOwner?.variant === "gate_skill") &&
        ctx.promptOwner.promptOrdinal > 0)
        ? PERMISSION_RESUME_PROMPT
        : ordinaryPrompt;
    const contextualPrompt = usesStructuredKnowledgeContext(ctx)
      ? await appendSpecialistAssignmentContextPrompt(
          ctx.db ?? getDb(),
          ctx.runId,
          ctx.nodeAttemptId ?? null,
          actionPrompt,
        )
      : actionPrompt;
    let clarifiedPrompt =
      ctx.nodeAttemptId &&
      ctx.promptOwner?.variant === "node" &&
      ctx.promptOwner.promptOrdinal > 0 &&
      ctx.actionResumeKind !== "output_repair"
        ? await appendAssignmentQuestionAnswerPrompt(
            ctx.db ?? getDb(),
            ctx.runId,
            ctx.nodeAttemptId,
            contextualPrompt,
          )
        : contextualPrompt;

    if (
      ctx.nodeAttemptId &&
      ctx.promptOwner?.variant === "node" &&
      ctx.promptOwner.promptOrdinal > 0 &&
      ctx.actionResumeKind !== "output_repair"
    ) {
      const received = await (ctx.db ?? getDb()).transaction((tx: Db) =>
        currentFlowNodeAnswer(tx, ctx.runId, ctx.nodeAttemptId!),
      );

      if (received)
        clarifiedPrompt +=
          "\n\n[Human clarification for this same Flow node]\n" +
          JSON.stringify({
            question: received.question.prompt,
            response: received.question.response,
          });
    }

    if (isProjectNode && ctx.resumeSessionId)
      await database.transaction((tx) =>
        assertMemorySessionSources(tx, ctx.runId, {
          recipientAttemptId: nodeAttemptId,
        }),
      );
    memory =
      isProjectNode && role.personaId && !ctx.resumeSessionId
        ? await stageProjectFlowMemory(database, {
            runId: ctx.runId,
            nodeAttemptId,
            agentId: role.personaId,
            nodeId: ctx.stepId,
          })
        : null;
    ambient = await resolveFlowNodeAmbientPrompt({
      db: database,
      ctx,
      rolePersonaId: role.personaId ?? undefined,
      stepPromptText: renderStrict(
        step.prompt,
        ctx.context as unknown as Record<string, unknown>,
        { traceLog: log },
      ),
    });
    visiblePrompt = ctx.resumeSessionId
      ? RESUME_READONLY_LIFT + clarifiedPrompt
      : [clarifiedPrompt, memory?.text, ambient?.promptBlock]
          .filter((part): part is string => Boolean(part && part.length > 0))
          .join("\n\n");

    const memoryCapable =
      usesStructuredKnowledgeContext(ctx) ||
      !!memory?.text ||
      !!ambient?.promptBlock;
    const authoring = memoryCapable
      ? formatMemoryAuthoringContext(
          await retainRunMemoryAuthoring(database, ctx.runId),
        )
      : null;
    const contextual = authoring
      ? `${authoring}\n\n${visiblePrompt}`
      : visiblePrompt;
    resolvedPrompt =
      ctx.waitContentNodes?.length && ctx.promptOwner.variant === "node"
        ? contextual +
          (await readWaitPromptBlocks(database, ctx.runId, ctx.waitContentNodes))
        : contextual;
  }

  log.info(
    {
      runId: ctx.runId,
      stepId: ctx.stepId,
      mode: step.mode,
      promptLen: resolvedPrompt.length,
    },
    "agent step start",
  );

  // TRC-05: record THIS dispatch in the run's transcript, before it is sent.
  // Deliberately carries neither of the two restrictions below — every owner
  // variant is recorded (a gate's and a consensus turn's prompts were
  // previously never captured at all) and every dispatch within an attempt
  // gets its own row (the write-once guard kept only the first). The two
  // writes coexist: `node_attempts.resolved_prompt` still backs the run
  // centre's single-prompt disclosure (D4).
  await recordDispatchedPrompt({
    db: ctx.db ?? getDb(),
    runId: ctx.runId,
    nodeAttemptId: ctx.nodeAttemptId ?? null,
    stepId: ctx.stepId,
    ...(ctx.promptOwner ? { owner: ctx.promptOwner } : {}),
    prompt: resolvedPrompt,
  });

  // Capture the resolved prompt for this attempt before dispatch so it stays
  // visible even if the step later crashes or stalls. Best-effort: audit data,
  // a failed write must never block dispatch.
  if (
    ctx.nodeAttemptId &&
    (!ctx.promptOwner ||
      ctx.promptOwner.variant === "node" ||
      ctx.promptOwner.variant === "permission_resume")
  ) {
    try {
      // Write-once per attempt: a NeedsInput resume can re-enter the node with
      // the same nodeAttemptId; preserve the first dispatch's prompt instead of
      // overwriting it with a resume-lifted variant.
      const landed = await (ctx.db ?? getDb())
        .update(nodeAttempts)
        .set({ resolvedPrompt: visiblePrompt })
        .where(
          and(
            eq(nodeAttempts.id, ctx.nodeAttemptId),
            isNull(nodeAttempts.resolvedPrompt),
          ),
        )
        .returning({ id: nodeAttempts.id });

      log.debug(
        {
          runId: ctx.runId,
          nodeAttemptId: ctx.nodeAttemptId,
          promptLen: resolvedPrompt.length,
          landed: landed.length > 0,
        },
        "resolved_prompt persist",
      );
    } catch (err) {
      log.warn(
        {
          runId: ctx.runId,
          nodeAttemptId: ctx.nodeAttemptId,
          ...queryErrorDiagnostics(err),
        },
        "[runner-agent] resolved_prompt persist failed",
      );
    }
  }

  // A caller without a bound seam (standalone gate/consensus dispatch outside
  // the graph runner) binds to the run's ACTIVE assignment on its own db.
  const bound =
    execution ??
    (ctx.bindExecution
      ? await ctx.bindExecution()
      : await bindExecution(
          createExecutionHosts({ db: ctx.db ?? getDb() }),
          ctx.runId,
        ));

  let nodeQuestion: NodeQuestionCapability | undefined;

  if (
    isProjectNode &&
    ctx.agentBinding &&
    (role.personaId === ctx.agentBinding.id ||
      ctx.repairPromptOverride?.dispatchMode === "fresh_fallback") &&
    !ctx.prepareSessionCapabilities &&
    (ctx.promptOwner?.variant === "node" ||
      ctx.promptOwner?.variant === "permission_resume")
  ) {
    const [run] = await database
      .select({ projectId: runs.projectId })
      .from(runs)
      .where(eq(runs.id, ctx.runId));

    if (!run?.projectId)
      throw new MaisterError(
        "PRECONDITION",
        "The appointed agent requires its source project",
      );
    nodeQuestion = {
      projectId: run.projectId,
      agentId: ctx.agentBinding.id,
      promptOrdinal: ctx.promptOwner.promptOrdinal,
    };
  }

  return runNewSession(
    step,
    ctx,
    bound,
    resolvedPrompt,
    ambient?.snapshotId ?? null,
    memory?.projectId,
    nodeQuestion,
  );
}

type NodeQuestionCapability = Readonly<{
  projectId: string;
  agentId: string;
  promptOrdinal: number;
}>;

async function resolveFlowNodeAmbientPrompt(args: {
  db: Db;
  ctx: RunAgentStepCtx;
  rolePersonaId: string | undefined;
  stepPromptText: string;
}): Promise<AmbientMemoryBundle | null> {
  const { db, ctx, rolePersonaId, stepPromptText } = args;

  if (
    !ctx.nodeAttemptId ||
    ctx.promptOwner?.variant !== "node" ||
    ctx.resumeSessionId
  ) {
    return null;
  }
  if (typeof db.select !== "function" || typeof db.execute !== "function") {
    return null;
  }

  const [runRow] = await db
    .select({
      projectId: runs.projectId,
      companyId: runs.companyId,
      brainContext: runs.brainContext,
      createdByUserId: runs.createdByUserId,
      sourceAgentId: runs.sourceAgentId,
      agentId: runs.agentId,
      resultContract: runs.resultContract,
      knowledgeAccess: runs.knowledgeAccess,
    })
    .from(runs)
    .where(eq(runs.id, ctx.runId));

  if (!runRow) return null;
  const dispatchKey = promptDispatchKey(ctx.promptOwner);

  if (
    "owner" in ctx.context.run &&
    ctx.context.run.owner.kind === "company" &&
    "assignment" in ctx.context
  ) {
    const companyId = runRow.companyId ?? ctx.context.run.owner.companyId;
    const companyAgentId =
      rolePersonaId ??
      ctx.agentBinding?.id ??
      ctx.runPersonaAgentId ??
      runRow.sourceAgentId ??
      runRow.agentId;

    if (!companyId || !companyAgentId) {
      log.debug(
        {
          runId: ctx.runId,
          nodeAttemptId: ctx.nodeAttemptId,
          companyId: companyId ?? null,
          skippedReason: "missing_company_agent",
        },
        "[FlowRunnerAgent.ambient] skipped company flow ambient context",
      );

      if (companyId) {
        await assertAmbientDeliveryCanBeOmitted(
          db,
          {
            surface: "company_flow",
            companyId,
            runId: ctx.runId,
            nodeAttemptId: ctx.nodeAttemptId,
          },
          buildCompanyAmbientQuery(ctx.context.assignment),
          dispatchKey,
        );
      }
      return null;
    }

    const bundle = await assembleCompanySpecialistAmbientContext({
      db,
      companyId,
      runId: ctx.runId,
      nodeAttemptId: ctx.nodeAttemptId,
      agentId: companyAgentId,
      userId: runRow.createdByUserId,
      brainContext: runRow.brainContext,
      promptDispatchKey: dispatchKey,
      objectiveInput: ctx.context.assignment,
    });

    log.info(
      {
        runId: ctx.runId,
        nodeAttemptId: ctx.nodeAttemptId,
        companyId,
        snapshotId: bundle?.snapshotId ?? null,
        factCount: bundle?.facts.length ?? 0,
        retrievalMode: bundle?.retrievalMode ?? null,
        skippedReason: bundle?.skippedReason ?? null,
      },
      "[FlowRunnerAgent.ambient] company flow ambient context resolved",
    );

    return bundle?.promptBlock ? bundle : null;
  }

  if (!runRow.projectId) return null;

  const queryParts =
    "task" in ctx.context
      ? [ctx.context.task.title, ctx.context.task.prompt]
      : [stepPromptText];
  const queryText = queryParts
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join("\n");

  const anchor = {
    surface: "flow" as const,
    projectId: runRow.projectId,
    runId: ctx.runId,
    nodeAttemptId: ctx.nodeAttemptId,
  };
  const policy = await resolveAmbientMemoryEnabled(db, {
    projectId: runRow.projectId,
    runOverride: runRow.brainContext,
  });

  if (!policy.effective) {
    log.debug(
      {
        runId: ctx.runId,
        nodeAttemptId: ctx.nodeAttemptId,
        projectId: runRow.projectId,
        skippedReason: "ambient_disabled",
      },
      "[FlowRunnerAgent.ambient] skipped project flow ambient context",
    );

    await assertAmbientDeliveryCanBeOmitted(db, anchor, queryText, dispatchKey);
    return null;
  }

  const isNative = usesStructuredKnowledgeContext({
    resultContract: runRow.resultContract,
    knowledgeAccess: runRow.knowledgeAccess,
  });
  const flowAgentId =
    rolePersonaId ??
    ctx.agentBinding?.id ??
    ctx.runPersonaAgentId ??
    runRow.sourceAgentId ??
    runRow.agentId ??
    null;

  if (isNative && !flowAgentId) {
    await assertAmbientDeliveryCanBeOmitted(db, anchor, queryText, dispatchKey);

    return null;
  }

  if (queryText.length === 0) {
    log.debug(
      {
        runId: ctx.runId,
        nodeAttemptId: ctx.nodeAttemptId,
        projectId: runRow.projectId,
        skippedReason: "empty_query",
      },
      "[FlowRunnerAgent.ambient] skipped project flow ambient context",
    );

    await assertAmbientDeliveryCanBeOmitted(db, anchor, queryText, dispatchKey);
    return null;
  }

  let vaultId: string | undefined;

  if (flowAgentId) {
    const vaultRows = await db.execute(sql`
      SELECT id FROM agent_memory_vaults
      WHERE project_id = ${runRow.projectId} AND agent_id = ${flowAgentId}
      LIMIT 1
    `);

    if (typeof vaultRows.rows[0]?.id === "string") {
      vaultId = vaultRows.rows[0].id;
    }
  }

  const bundle = await assembleAmbientMemoryContext({
    db,
    anchor,
    promptDispatchKey: dispatchKey,
    actor:
      isNative && flowAgentId
        ? {
            type: "agent",
            id: flowAgentId,
            agentId: flowAgentId,
            userId: runRow.createdByUserId,
          }
        : {
            type: "system",
            id: ctx.runId,
            userId: runRow.createdByUserId,
          },
    queryText,
    projectScopes: [
      {
        projectId: runRow.projectId,
        ...(ctx.projectSlug ? { slug: ctx.projectSlug } : {}),
      },
    ],
    ...(vaultId
      ? {
          vaultScope: {
            vaultId,
            projectId: runRow.projectId,
            includeRefs: isNative,
          },
        }
      : {}),
    persistSnapshot: true,
  });

  if (isNative && bundle.facts.length > 0 && bundle.restrictions.length > 0) {
    await db.transaction(async (tx) => {
      await recordNativeRunSourcesInTransaction(
        tx,
        ctx.runId,
        bundle.restrictions,
        ctx.nodeAttemptId,
      );
    });
  }

  log.info(
    {
      runId: ctx.runId,
      nodeAttemptId: ctx.nodeAttemptId,
      projectId: runRow.projectId,
      snapshotId: bundle.snapshotId,
      factCount: bundle.facts.length,
      retrievalMode: bundle.retrievalMode,
      skippedReason: bundle.skippedReason ?? null,
    },
    "[FlowRunnerAgent.ambient] project flow ambient context resolved",
  );

  return bundle.promptBlock ? bundle : null;
}

async function runNewSession(
  _step: AgentStepLike,
  ctx: RunAgentStepCtx,
  execution: AgentExecution,
  resolvedPrompt: string,
  ambientSnapshotId: string | null,
  memoryProjectId?: string,
  nodeQuestion?: NodeQuestionCapability,
): Promise<AgentStepResult> {
  const startedAt = Date.now();
  const { client } = execution;
  const recipientRunner = {
    adapter: ctx.runner?.adapter ?? ctx.executor.agent,
    model: ctx.runner?.model ?? ctx.executor.model,
  };
  let session: (CreateSessionResult & { hostSessionId: HostSessionId }) | null =
    null;
  let consumer: EventConsumer | null = null;
  let sessionFallback = false;
  let fenced = false;
  let continuationPending = false;
  let deferTeardown = false;
  let checkpointOnTeardown = false;
  let nodeCompletion: StepResult | null = null;
  let appliedCommandId: string | null = null;
  let admittedIncarnationId: string | null =
    ctx.reuseKeptSession?.incarnationId ?? null;
  let returningNodeCompletion = false;

  try {
    const prepareCreatePayload = async (): Promise<
      Omit<CreateSessionPayload, "executionWorkspaceId">
    > => {
      let capabilityBundle: PublishedCapabilityBundle | undefined;
      const capabilityOwner = {
        client,
        runId: ctx.runId,
        sourceId: ctx.nodeAttemptId ?? ctx.stepId,
        profileLogicalName: `${ctx.stepId}-capability-profile.json`,
        instructionsLogicalName: `${ctx.stepId}-capability-instructions.md`,
      };

      if (ctx.capabilityContent) {
        capabilityBundle = await publishCapabilityBundleContent(
          capabilityOwner,
          ctx.capabilityContent,
        );
      } else if (ctx.capabilityProfilePath && ctx.capabilityInstructionsPath) {
        capabilityBundle = await publishCapabilityBundle({
          ...capabilityOwner,
          profilePath: ctx.capabilityProfilePath,
          instructionsPath: ctx.capabilityInstructionsPath,
        });
      }

      const sessionCapabilities = ctx.prepareSessionCapabilities
        ? await ctx.prepareSessionCapabilities()
        : {
            mcpServers: ctx.mcpServers,
            enforcementProfile: ctx.enforcementProfile,
          };

      if (
        !ctx.prepareSessionCapabilities &&
        (memoryProjectId || nodeQuestion) &&
        ctx.nodeAttemptId
      ) {
        const credential = nodeQuestion
          ? await issueFlowQuestionNodeToken({
              ...nodeQuestion,
              runId: ctx.runId,
              nodeAttemptId: ctx.nodeAttemptId,
              assignmentId: client.assignment.id,
              memoryScopes: memoryProjectId
                ? ["agent_memory:read", "agent_memory:write"]
                : undefined,
              db: ctx.db,
            })
          : await issueProjectVaultNodeToken({
              projectId: memoryProjectId!,
              runId: ctx.runId,
              nodeAttemptId: ctx.nodeAttemptId,
              db: ctx.db,
            });
        const facade = await agentFacadeMcpServerForRun(
          ctx.db ?? getDb(),
          ctx.runId,
          credential.secret,
          memoryProjectId ? "vault" : "flow-node",
        );

        if (!facade)
          throw new MaisterError(
            "PRECONDITION",
            "Flow agent capabilities require the bundled MCP facade",
          );
        if (sessionCapabilities.enforcementProfile) {
          sessionCapabilities.enforcementProfile = admitFacadeServer(
            sessionCapabilities.enforcementProfile,
            facade.name,
          );
        }
        const questionVersion = nodeQuestion
          ? await readMediaQuestionVersion(
              ctx.db ?? getDb(),
              client.assignment.id,
              recipientRunner,
              { domain: "flow" },
            )
          : undefined;
        sessionCapabilities.mcpServers = [
          ...(sessionCapabilities.mcpServers ?? []),
          nodeQuestion
            ? {
                ...facade,
                env: {
                  ...facade.env,
                  MAISTER_ASK_HUMAN_ORIGIN: "flow-node",
                  ...(questionVersion && { MAISTER_SCOPED_ASK_VERSION: questionVersion }),
                },
              }
            : facade,
        ];
      }

      // ADR-166 D7: the handle form — the worktree, repo root, and context
      // mounts are adopted ONCE per assignment (`runs.context_mounts` rides the
      // adopt payload); the session body carries no path.
      return {
        stepId: ctx.stepId,
        nodeAttemptId: ctx.nodeAttemptId,
        sessionName: ctx.sessionName,
        ...(ctx.packageSkillView
          ? { packageSkillView: ctx.packageSkillView }
          : {}),
        addressedPackageSkills: ctx.addressedPackageSkills,
        executor: executorToSupervisorInput(ctx.executor),
        runner: ctx.runner,
        capabilityProfileObjectId: capabilityBundle?.profileObjectId,
        capabilityInstructionsObjectId: capabilityBundle?.instructionsObjectId,
        claudePermissions: ctx.claudePermissions,
        outputObjects: ctx.outputObjects,
        ...(ctx.sealMode ? { sealMode: ctx.sealMode } : {}),
        adapterLaunch: ctx.adapterLaunch,
        mcpServers: sessionCapabilities.mcpServers,
        autoApprovePermissions: ctx.autoApprovePermissions,
        hooksConfig: ctx.hooksConfig,
        enforcementProfile: sessionCapabilities.enforcementProfile,
      };
    };

    if (ctx.reuseKeptSession) {
      session = {
        sessionId: ctx.reuseKeptSession.sessionId,
        hostSessionId: ctx.reuseKeptSession.hostSessionId,
        pid: 0,
        acpSessionId: ctx.reuseKeptSession.acpSessionId,
      };
      sessionFallback = false;
    } else {
      const createOwner = ctx.promptOwner;

      if (!createOwner)
        throw new PromptOwnerInvariantError("flow_create_owner_missing");
      const created = await client.createOwnedSession(
        createOwner.variant === "permission_resume"
          ? {
              variant: "node",
              nodeAttemptId: createOwner.nodeAttemptId,
              promptOrdinal: createOwner.promptOrdinal,
            }
          : createOwner.variant === "node" || isConsensusOwner(createOwner)
            ? createOwner
            : {
                variant: createOwner.variant,
                nodeAttemptId: createOwner.nodeAttemptId,
                gateId: createOwner.gateId,
                evaluationId: createOwner.evaluationId,
              },
        async () => ({
          ...(await prepareCreatePayload()),
          ...(ctx.resumeSessionId
            ? { resumeSessionId: ctx.resumeSessionId }
            : {}),
        }),
        {
          assertCommit: async (tx) => {
            if (!ctx.flowDriverClaim) return;
            if (ctx.signal?.aborted)
              throw new FlowDriverClaimLost(ctx.flowDriverClaim);
            await assertFlowDriverClaim(tx, ctx.flowDriverClaim);
          },
        },
      );

      session = created;
      sessionFallback = created.sessionFallback;
    }

    consumer = startEventConsumer(session.hostSessionId, execution, {
      db: ctx.db ?? getDb(),
      runId: ctx.runId,
      stepId: ctx.stepId,
      supervisorSessionId: session.hostSessionId,
      cancelPermission: permissionCancellerFor(client),
      deliverPermission: permissionDelivererFor(client),
      ...(ctx.promptOwner && !isConsensusOwner(ctx.promptOwner)
        ? { ownedPrompt: { owner: ctx.promptOwner, client } }
        : {}),
    });

    let promptResult: PromptResult;

    try {
      const hostSessionId = session.hostSessionId;
      const promptOwner = ctx.promptOwner;

      await waitForPromptIncarnation(
        ctx.db ?? getDb(),
        client,
        hostSessionId,
        ctx.signal,
      );
      const skipRepairMedia = ctx.actionResumeKind === "output_repair";
      const mediaRecipient = !skipRepairMedia && promptOwner.variant === "node" && promptOwner.promptOrdinal > 0 && ctx.nodeAttemptId
        ? { client, runId: ctx.runId, attemptId: ctx.nodeAttemptId, runner: recipientRunner, promptOrdinal: promptOwner.promptOrdinal }
        : null;
      const packageRecipient = !skipRepairMedia && ctx.formAnswerBindings?.length && ctx.nodeAttemptId
        ? { client, runId: ctx.runId, attemptId: ctx.nodeAttemptId, runner: recipientRunner, bindings: ctx.formAnswerBindings }
        : null;
      const answerMedia = mediaRecipient
        ? await prepareFlowQuestionMedia(ctx.db ?? getDb(), mediaRecipient, ctx.signal)
        : [];
      const packageMedia = packageRecipient
        ? await preparePackageAnswerMedia(ctx.db ?? getDb(), packageRecipient, ctx.signal)
        : [];
      const specialistMedia = await prepareFlowSpecialistInputMedia(
        ctx.db ?? getDb(),
        {
          promptOwner,
          client,
          runId: ctx.runId,
          existingBlockCount: 1 + answerMedia.length + packageMedia.length,
          signal: ctx.signal,
        },
      );
      const attachments = [
        ...answerMedia,
        ...packageMedia.map(({ objectId, mimeType, name }) => ({
          type: "runtime_object" as const,
          objectId,
          mimeType,
          name,
        })),
        ...specialistMedia.contentBlocks,
      ];
      const handle = await client.prompt(
        hostSessionId,
        {
          stepId: ctx.stepId,
          nodeAttemptId: ctx.nodeAttemptId,
          prompt: resolvedPrompt,
          ...(attachments.length > 0 ? { contentBlocks: [{ type: "text" as const, text: resolvedPrompt }, ...attachments] } : {}),
        },
        {
          admitOwner: async (tx) => {
            if (ctx.flowDriverClaim) {
              if (ctx.signal?.aborted)
                throw new FlowDriverClaimLost(ctx.flowDriverClaim);
              await assertFlowDriverClaim(tx, ctx.flowDriverClaim);
            }
            if (mediaRecipient) await assertFlowQuestionMedia(tx, mediaRecipient, answerMedia);
            if (packageRecipient) await assertPackageAnswerMedia(tx, packageRecipient, packageMedia.map(({ objectId }) => objectId));
            if (specialistMedia.objectIds.length > 0) {
              await assertRuntimeObjectsReferenceable(tx, specialistMedia.objectIds);
            }
            const admission =
              promptOwner.variant === "node" ||
              promptOwner.variant === "permission_resume"
                ? await admitNodePrompt(tx, client, hostSessionId, promptOwner)
                : isConsensusOwner(promptOwner)
                  ? await admitConsensusPrompt(
                      tx,
                      client,
                      hostSessionId,
                      promptOwner,
                    )
                  : await admitGatePrompt(
                      tx,
                      client,
                      hostSessionId,
                      promptOwner,
                    );

            if (
              promptOwner.variant === "node" ||
              promptOwner.variant === "permission_resume"
            ) {
              const ref = admission.owner.ref as { incarnationId?: string };

              if (typeof ref.incarnationId === "string") {
                admittedIncarnationId = ref.incarnationId;
              }
            }
            if (ambientSnapshotId)
              await bindAmbientSnapshotToDispatch(
                tx,
                ctx.runId,
                ambientSnapshotId,
                promptDispatchKey(promptOwner),
              );
            const claim = ctx.flowDriverClaim;

            return {
              ...admission,
              ...(ctx.coordinatorChildLaunchReceipts?.length
                ? {
                    coordinatorChildLaunchReceipts:
                      ctx.coordinatorChildLaunchReceipts,
                  }
                : {}),
              ...(claim
                ? {
                    assertCommit: async () => {
                      if (ctx.signal?.aborted)
                        throw new FlowDriverClaimLost(claim);
                      await assertFlowDriverCommit(tx, claim);
                    },
                  }
                : {}),
            };
          },
        },
      );

      if (ctx.repairPromptOverride) {
        log.info(
          {
            runId: ctx.runId,
            nodeId: ctx.stepId,
            nodeAttemptId: ctx.nodeAttemptId,
            promptOrdinal:
              promptOwner?.variant === "node"
                ? promptOwner.promptOrdinal
                : undefined,
            round: ctx.repairPromptOverride.round,
            sessionMode: ctx.repairPromptOverride.dispatchMode,
            incarnationId: admittedIncarnationId,
            commandId: handle.commandId,
          },
          "output_repair.dispatched",
        );
      }
      if (resolvedPrompt.includes("## MAIster memory-authoring ("))
        await recordRunMemoryAuthoringDelivery(
          ctx.db ?? getDb(),
          ctx.runId,
          handle.commandId,
          resolvedPrompt,
        );
      try {
        if (
          promptOwner?.variant === "node" ||
          promptOwner?.variant === "permission_resume"
        ) {
          nodeCompletion = await waitForNodeApplication(
            ctx.db ?? getDb(),
            client,
            handle.commandId,
            promptOwner,
            AbortSignal.any([
              consumer.failureSignal,
              ...(ctx.signal ? [ctx.signal] : []),
            ]),
          );
          appliedCommandId = handle.commandId;
          if (consumer.failureSignal.aborted)
            throw new FlowPromptContinuationPending(
              handle.commandId,
              consumer.failureSignal.reason,
            );
          promptResult = { stopReason: "end_turn", meta: null };
        } else if (promptOwner) {
          const ownerSignal = AbortSignal.any([
            consumer.failureSignal,
            ...(ctx.signal ? [ctx.signal] : []),
          ]);

          if (isConsensusOwner(promptOwner))
            await waitForConsensusApplication(
              ctx.db ?? getDb(),
              client,
              handle.commandId,
              ownerSignal,
            );
          else
            await waitForGateApplication(
              ctx.db ?? getDb(),
              client,
              handle.commandId,
              ownerSignal,
            );
          if (!isConsensusOwner(promptOwner))
            await assertGatePermissionSettled(
              ctx.db ?? getDb(),
              ctx.runId,
              handle.commandId,
            );
          // The gate/consensus caller reads the applied domain row, including
          // a host failure the owner already settled.
          promptResult = { stopReason: "end_turn", meta: null };
        } else {
          promptResult = await client.waitForPrompt(handle);
        }
      } catch (err) {
        if (err instanceof FlowPromptContinuationPending) throw err;
        // ADR-183: a refused admission never reached the adapter — there is no
        // checkpoint to wait for.
        if (isHostPressuredError(err)) throw err;
        // A checkpoint (keep-alive sweep, budget park, node interrupt) tears
        // the adapter down mid-turn; the host then answers the in-flight turn
        // with a failure ("ACP connection closed") that is NOT the step's — the
        // consumer sees `session.exited{reason:"checkpoint"}` on the stream.
        // Give that signal a moment to land, then treat the turn as paused.
        if (await assignmentIsCurrent(ctx.db ?? getDb(), execution)) {
          // ADR-252: Tier 1 live_reuse against a gone session fails pre-accept
          // with 404/session_not_found/session_exited; fail fast for Tier 1→2
          // promotion only when the assignment is still current.
          if (
            ctx.reuseKeptSession !== undefined &&
            isMaisterError(err) &&
            (err.details?.httpStatus === 404 ||
              /session_not_found|session_exited/i.test(
                `${String(err.details?.reason ?? "")} ${err.message}`,
              ))
          ) {
            throw err;
          }
          if (
            isFencedError(err) ||
            !(await consumer.checkpointObserved(10_000))
          ) {
            throw err;
          }
        }
        log.info(
          {
            runId: ctx.runId,
            stepId: ctx.stepId,
            err: err instanceof Error ? err.message : String(err),
          },
          "prompt ended by our own checkpoint — treating the turn as paused",
        );
        promptResult = { stopReason: "cancelled", meta: null };
      }
    } finally {
      consumer.abort.abort();
      await consumer.done;
    }

    // A checkpoint command may commit and release this assignment before its
    // terminal host event reaches the canonical stream. That event is then
    // correctly retained as stale and cannot drive projections, so the old
    // session consumer cannot rely on seeing `session.exited{checkpoint}`.
    // Re-check manager ownership after every terminal prompt result: a driver
    // whose assignment is no longer active must yield before it can mark the
    // parked node Failed or overwrite the newer resume generation.
    if (!(await assignmentIsCurrent(ctx.db ?? getDb(), execution))) {
      fenced = true;
      log.warn(
        {
          runId: ctx.runId,
          stepId: ctx.stepId,
          assignmentId: client.assignment.id,
          assignmentEpoch: client.assignment.epoch,
          hostSessionId: session.hostSessionId,
        },
        "driver-yielded after prompt completion",
      );

      return {
        ok: false,
        fenced: true,
        stdout: consumer.snapshot(),
        vars: {},
        durationMs: Date.now() - startedAt,
        errorCode: "CONFLICT" as const,
        acpSessionId: session.acpSessionId,
        sessionFallback,
      };
    }

    // Permission-persistence failure overrides the adapter's stopReason:
    // even if the agent gracefully ended after the cancelled tool call,
    // the run is in a Crashed state and the runner MUST surface that
    // to runFlow so the final transition to Review never happens.
    //
    // M8 Codex review fix #1: checkpoint observation ALSO overrides
    // stopReason. A cancelled-with-reason permission causes the adapter
    // to return end_turn — but the step is paused (journaled for replay
    // on --resume), NOT successful. Surface STEP_CHECKPOINTED so runFlow
    // does not advance and does not write terminal Review.
    const persistFailure = consumer.permissionPersistFailure();
    const checkpointed = consumer.checkpointReasonObserved();
    const hookEscalated = consumer.hookTripEscalated();
    const hookEscalateFailed = consumer.hookTripEscalateFailed();

    // ADR-108 (M40): escalateHookTrip rejected after the pre-tx checkpoint — the
    // run is stranded Running with no hook_trip HITL. Surface CRASH (not a clean
    // checkpoint) so runFlow marks it Crashed and recover can session/resume.
    if (hookEscalateFailed) {
      log.error(
        {
          runId: ctx.runId,
          stepId: ctx.stepId,
          acpSessionId: session.acpSessionId,
        },
        "hook_trip escalation failed — STEP CRASH (stranded run)",
      );

      return {
        ok: false,
        stdout: consumer.snapshot(),
        vars: {},
        durationMs: Date.now() - startedAt,
        errorCode: "CRASH" as const,
        acpSessionId: session.acpSessionId,
        sessionFallback,
      };
    }

    // ADR-108 (M40): a halting guardrail trip already CAS'd Running→NeedsInput +
    // opened the hook_trip HITL inside escalateHookTrip. Surface STEP_CHECKPOINTED
    // (runGraph persists acpSessionId + pauses) but do NOT markCheckpointedFromExit
    // — the run stays NeedsInput so the hook_trip resume (runFlow) can re-enter.
    if (hookEscalated) {
      log.info(
        {
          runId: ctx.runId,
          stepId: ctx.stepId,
          stopReason: promptResult.stopReason,
          acpSessionId: session.acpSessionId,
        },
        "step halted by guardrail trip — STEP_CHECKPOINTED (NeedsInput)",
      );

      return {
        ok: false,
        stdout: consumer.snapshot(),
        vars: {},
        durationMs: Date.now() - startedAt,
        errorCode: "STEP_CHECKPOINTED" as const,
        acpSessionId: session.acpSessionId,
        sessionFallback,
      };
    }

    // ADR-183 D-M1: the host parked this session because the manager fell
    // behind its outbox. Its exit is a checkpoint too, but no HITL owns this
    // one — the node parks on a host-paused interrupt, so it is classified
    // before the checkpoint-observed arm (which would idle a run nobody wakes).
    if (nodeCompletion?.reason === HOST_PRESSURED_REASON) {
      log.warn(
        {
          runId: ctx.runId,
          stepId: ctx.stepId,
          acpSessionId: session.acpSessionId,
          checkpointed,
        },
        "step parked by execution-host outbox pressure",
      );

      return {
        ok: false,
        stdout: consumer.snapshot(),
        vars: {},
        durationMs: Date.now() - startedAt,
        errorCode: "EXECUTOR_UNAVAILABLE" as const,
        reason: HOST_PRESSURED_REASON,
        acpSessionId: session.acpSessionId,
        sessionFallback,
      };
    }

    if (checkpointed) {
      await markCheckpointedFromExit(ctx.runId, { db: ctx.db ?? getDb() });
      log.info(
        {
          runId: ctx.runId,
          stepId: ctx.stepId,
          stopReason: promptResult.stopReason,
          acpSessionId: session.acpSessionId,
        },
        "step paused by supervisor checkpoint — STEP_CHECKPOINTED",
      );

      return {
        ok: false,
        stdout: consumer.snapshot(),
        vars: {},
        durationMs: Date.now() - startedAt,
        errorCode: "STEP_CHECKPOINTED" as const,
        acpSessionId: session.acpSessionId,
        sessionFallback,
      };
    }

    const ok =
      !persistFailure &&
      (nodeCompletion?.ok ?? promptResult.stopReason === "end_turn");
    checkpointOnTeardown = Boolean(ok && ctx.checkpointOnComplete);
    const errorCode = persistFailure
      ? ("CRASH" as const)
      : ok
        ? undefined
        : (nodeCompletion?.errorCode ?? "ACP_PROTOCOL");

    if (persistFailure) {
      log.error(
        {
          runId: ctx.runId,
          stepId: ctx.stepId,
          reason: persistFailure.reason,
        },
        "permission-persistence failure propagated to step result",
      );
    }

    returningNodeCompletion = nodeCompletion !== null;
    const keptSession: KeptAgentSession | undefined =
      ok &&
      ctx.keepOpenForRepair &&
      ctx.promptOwner?.variant === "node" &&
      session
        ? {
            hostSessionId: session.hostSessionId,
            sessionId: session.sessionId,
            incarnationId: admittedIncarnationId,
            acpSessionId: session.acpSessionId,
            appliedCommandId,
            requireConfirmedTeardown:
              returningNodeCompletion &&
              isHostOwnedSessionWorkspace(ctx, client),
            ...(ctx.checkpointOnComplete ? { checkpointOnComplete: true } : {}),
            execution,
          }
        : undefined;

    if (keptSession) deferTeardown = true;

    return {
      ...nodeCompletion,
      ok,
      stdout: nodeCompletion?.stdout ?? consumer.snapshot(),
      vars: nodeCompletion?.vars ?? {},
      durationMs: Date.now() - startedAt,
      errorCode,
      errorReason:
        errorCode === "ACP_PROTOCOL"
          ? (nodeCompletion?.errorReason ??
            (promptResult.stopReason === "max_tokens"
              ? "max_output_tokens"
              : undefined))
          : undefined,
      acpSessionId: session.acpSessionId,
      sessionFallback,
      appliedCommandId,
      ...(keptSession ? { keptSession } : {}),
    };
  } catch (err) {
    if (err instanceof SessionCreatePending) {
      continuationPending = true;
      throw new FlowPromptContinuationPending(
        String(err.details?.commandId),
        err,
      );
    }
    // No durable incarnation yet: the session is live and still ours, so it
    // must survive for the continuation worker's re-drive. An OWNED create is
    // re-admitted on the same session once its ACK (or its fold) is durable;
    // every consensus cell and resume fallback retains that same owned
    // create as well. The ACK-authored row normally closes this window.
    if (err instanceof PromptIncarnationPending) {
      continuationPending = true;
      log.warn(
        {
          runId: ctx.runId,
          stepId: ctx.stepId,
          assignmentId: client.assignment.id,
          hostSessionId: session?.hostSessionId ?? null,
        },
        "flow-prompt-admission-yielded",
      );
      throw new FlowPromptContinuationPending(null, err);
    }
    if (
      err instanceof FlowPromptContinuationPending ||
      isProjectionTransactionUnavailable(err)
    ) {
      continuationPending = true;
      throw err;
    }
    // ADR-166 E-EH-11 (driver yield rule): `assignment_fenced` means a newer
    // driver generation owns this run — this incarnation must write no run,
    // ledger, HITL, or scratch state, and must not even tear the session down
    // (the host already evicted it under the newer epoch).
    if (isFencedError(err) || isFlowDriverClaimLost(err)) {
      fenced = true;
      log.warn(
        {
          runId: ctx.runId,
          stepId: ctx.stepId,
          assignmentId: client.assignment.id,
          assignmentEpoch: client.assignment.epoch,
          hostSessionId: session?.hostSessionId ?? null,
        },
        "driver-yielded",
      );

      return {
        ok: false,
        fenced: true,
        stdout: consumer?.snapshot() ?? "",
        vars: {},
        durationMs: Date.now() - startedAt,
        errorCode: "CONFLICT" as const,
        acpSessionId: session?.acpSessionId,
        sessionFallback,
      };
    }
    const errorReason = acpContextFailureReason(err);

    if (errorReason && session)
      return {
        ok: false,
        stdout: consumer?.snapshot() ?? "",
        vars: {},
        durationMs: Date.now() - startedAt,
        errorCode: "ACP_PROTOCOL",
        errorReason,
        acpSessionId: session.acpSessionId,
        sessionFallback,
      };
    throw err;
  } finally {
    if (session && !fenced && !continuationPending && !deferTeardown) {
      const requireConfirmedTeardown =
        returningNodeCompletion && isHostOwnedSessionWorkspace(ctx, client);

      try {
        const teardown = checkpointOnTeardown
          ? checkpointFlowPromptSession
          : deleteFlowPromptSession;

        await teardown(
          client,
          session.hostSessionId,
          ctx.flowDriverClaim,
          ctx.signal,
        );
      } catch (err) {
        if (isFlowDriverClaimLost(err)) throw err;
        if (isFencedError(err) && ctx.flowDriverClaim) throw err;
        if (requireConfirmedTeardown && !isFencedError(err)) {
          log.warn(
            {
              err: err instanceof Error ? err.message : String(err),
              sessionId: session.sessionId,
              commandId: appliedCommandId,
              teardownKind: checkpointOnTeardown ? "checkpoint" : "deleteSession",
            },
            `${checkpointOnTeardown ? "checkpoint" : "deleteSession"} failed after applied host-owned prompt — yielding to continuation`,
          );
          throw new FlowPromptContinuationPending(appliedCommandId, err);
        }
        log.warn(
          {
            err: err instanceof Error ? err.message : String(err),
            sessionId: session.sessionId,
            teardownKind: checkpointOnTeardown ? "checkpoint" : "deleteSession",
          },
          `${checkpointOnTeardown ? "checkpoint" : "deleteSession"} failed (non-fatal)`,
        );
      }
    }
  }
}
