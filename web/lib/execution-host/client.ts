import type { ProjectOperationRelay } from "../../../runtime/execution-host-project-operation";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";
import type { Db } from "./db";
import type { ExecutionCommand, ExecutionRuntimeObject } from "@/lib/db/schema";
import type { ExecutionAssignment, ExecutionHost } from "@/lib/db/schema";
import type {
  CreateSessionResult,
  PromptResult,
  SendPromptInput,
  SupervisorEvent,
  SupervisorDiagnosticsStatus,
  SupervisorEnvRefPresence,
  SupervisorMcpProbeRequest,
  SupervisorMcpProbeResult,
  SupervisorModelCatalog,
  SupervisorModelCatalogDraft,
  SupervisorSessionRecord,
} from "@/lib/supervisor-client";
import type { PlatformStatus } from "@/types/platform-status";
import type {
  AdoptWorkspaceResult,
  AdoptWorkspaceWire,
  CheckpointResult,
  CommandReceipt,
  CommandRetirementAck,
  CommandRetirementRequest,
  CreateSessionPayload,
  DeleteSessionOutcome,
  ExecutionHostTransport,
  HostHealth,
  InputDeliveryResult,
  ReserveRuntimeObjectPayload,
  RuntimeObjectMetadata,
  InputPayload,
  SteerPayload,
  SteerResult,
  WorkspaceRecord,
} from "./contracts";
import type { SessionBindingDisposition } from "./session-binding";
import type { PromptOwnerRegistry } from "./prompt-owners";
import type { PromptHandle } from "./deliverer";
import type {
  CommandEnvelope,
  CommandKind,
  ExecutionWorkspaceId,
  HostSessionId,
  PlacementReason,
} from "./types";
import type { SessionCreateOwner } from "./create-intent";
import type {
  WorkspacePublicationRequest,
  WorkspacePublicationSnapshot,
} from "../../../runtime/workspace-publication";
import type {
  WaitHeadObservation,
  WaitHeadObservationRequest,
} from "../../../runtime/wait-head";

import { createHash } from "node:crypto";

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import pino, { type Logger } from "pino";

import { canonicalCommandJson } from "../../../runtime/command-json";
import { SCRATCH_UPLOAD_PREFIX } from "../../../runtime/passive-media-profile";
import { hasSessionCreateQuiescence } from "../../../runtime/session-create-quiescence";
import { GIT_OBJECT_ID } from "../../../runtime/wait-head";

import { waitWorkspaceGeneration } from "./command-authority";
import { assertAddressedWorkspaceSessionAuthority } from "./workspace-input-authority";
import {
  ensureWorkspaceAdopted,
  isReadoptableWorkspaceError,
} from "./adoption";
import {
  getActiveAssignment,
  getAssignmentById,
  getLatestAssignment,
  setAssignmentWorkspace,
} from "./assignments";
import { applyCreateAck } from "./create-ack";
import { ensureSessionOutputIntents } from "./session-output-intents";
import {
  createOwnedSession,
  type OwnedSessionOptions,
} from "./owned-session-create";
import {
  casTransition,
  getCommand,
  isTerminalCommandState,
  requeueDelivering,
} from "./commands";
import { COMMAND_POLICY } from "@/lib/execution-host/deliverer-policy";
import { deliverCommand, startAsyncPrompt, waitForPromptCompletion, waitForPromptOwnerApplication } from "./deliverer";
import {
  issueCommand,
  buildEnvelope,
  issueOwnedPrompt,
  type IssuedCommand,
  type PromptOwnerAdmission,
} from "./ledger";
import { ensureAssignment } from "./placement";
import { hostForAssignment } from "./resolver";
import { commandSignals } from "./signals";
import {
  reduceRuntimeObjectEvidence,
  runtimeObjectBindingMatches,
  type RuntimeObjectBinding,
} from "./runtime-object-evidence";
import {
  assertAbandonedAttachmentUnreferenced,
  assertRuntimeObjectHasNoMediaHold,
  isAbandonedScratchAttachment,
} from "./runtime-object-holds";
import { readRuntimeObjectMetadata } from "./runtime-object-metadata";
import {
  isRuntimeObjectMissingError,
  settleLostReserveDelete,
} from "./runtime-objects";
import { runEventWakeBus } from "./events/run-wake";
import {
  defaultTransport,
  transportForExecutionHost,
} from "./default-transport";
import { streamCanonicalSessionEvents } from "./events/session-stream";
import { asExecutionWorkspaceId, asHostSessionId } from "./types";

import { isMaisterError, MaisterError } from "@/lib/errors";
import { assertReadOnlySessionCreateEvidence } from "@/lib/agents/runner-readonly-evidence";
import {
  assertNativeRunKnowledgeInputs,
  assertNativeRunKnowledgeInputsInTransaction,
} from "@/lib/brain/knowledge-execution-access";
import { getDb } from "@/lib/db/client";
import {
  executionAssignments,
  executionCommands,
  executionRuntimeObjects,
  runs,
} from "@/lib/db/schema";

const defaultLog = pino({
  name: "execution-host",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "client" });

export type CreateSessionOptions = {
  // The run_sessions row the create ack binds (`host_session_id`,
  // `acp_session_id`, `execution_assignment_id`). Defaults to the payload's
  // `sessionName`, else "default" (M42 single-session runs).
  sessionName?: string;
};

// ADR-166 D5 ordering for `session.input`: the command row is queued inside the
// caller's own transaction (the HITL Phase-1 claim) and delivered after it
// commits; `onAck` runs in the ack transaction together with `succeeded`.
export type PreparedInput = {
  readonly commandId: string;
  readonly payload: InputPayload;
  deliver(opts?: {
    onAck?: (tx: Db, result: InputDeliveryResult) => Promise<void>;
  }): Promise<InputDeliveryResult>;
};

// ADR-182: a steer is issued inside the caller's intent transaction (the ledger
// row is `queued` before the wire) and delivered after it commits. `onAck` and
// `onReject` each run in the transaction that writes the ledger's terminal
// state, so the steer's domain outcome can never lag its command.
export type PreparedSteer = {
  readonly commandId: string;
  readonly payload: SteerPayload;
  deliver(opts?: {
    authorize?: () => Promise<void>;
    onAck?: (tx: Db, result: SteerResult) => Promise<void>;
    onReject?: (tx: Db, error: unknown) => Promise<void>;
  }): Promise<SteerResult>;
};

// ADR-166 D3/D4: every host-bound command of a run goes through the client
// bound to the run's ACTIVE assignment. Each method is a thin wrapper over
// ONE `issue → deliver` path; kind differences live in `COMMAND_POLICY`.
/** Evaluated under the catalogue row lock inside the deletion claim; a throw
 * leaves the object untouched (S3.6 retention holds). */
export type ReserveRuntimeObjectOptions = {
  assertCommit?: (tx: Db) => Promise<void>;
  onIntent?: (tx: Db) => Promise<void>;
  /** Internal-only opt-in for Scratch upload reservations; never serialized to the wire. */
  allowScratchUploadPrefix?: boolean;
};

export type UploadRuntimeObjectOptions = {
  assertCommit?: (tx: Db) => Promise<void>;
};

export type RuntimeObjectDeleteOptions = {
  guard?: (tx: Db, object: ExecutionRuntimeObject) => Promise<void>;
};

export interface BoundClient {
  readonly assignment: ExecutionAssignment;
  readonly host: ExecutionHost;
  adoptWorkspace(spec: AdoptWorkspaceWire): Promise<AdoptWorkspaceResult>;
  ensureWorkspace(opts?: { force?: boolean }): Promise<ExecutionWorkspaceId>;
  releaseWorkspace(
    executionWorkspaceId: ExecutionWorkspaceId | string,
  ): Promise<{ released: boolean }>;
  registerWaitWorkspaceHead(waitId: string): Promise<WaitHeadObservation>;
  observeWaitWorkspaceHead(waitId: string): Promise<WaitHeadObservation>;
  workspacePublication(
    request: WorkspacePublicationRequest,
  ): Promise<WorkspacePublicationSnapshot>;
  createSession(
    payload: Omit<CreateSessionPayload, "executionWorkspaceId">,
    opts?: CreateSessionOptions,
  ): Promise<CreateSessionResult & { hostSessionId: HostSessionId }>;
  createOwnedSession(
    owner: SessionCreateOwner,
    preparePayload: () => Promise<
      Omit<CreateSessionPayload, "executionWorkspaceId">
    >,
    options?: OwnedSessionOptions,
  ): Promise<
    CreateSessionResult & {
      hostSessionId: HostSessionId;
      sessionFallback: boolean;
    }
  >;
  // ADR-167 S2.12: every prompt carries a durable owner. There is no unowned
  // branch left — a continuation that cannot name its owner must refuse rather
  // than start a turn nothing can finish after a restart.
  prompt(
    sessionId: HostSessionId | string,
    input: SendPromptInput,
    opts: {
      admitOwner: (tx: Db) => Promise<PromptOwnerAdmission>;
      signal?: AbortSignal;
    },
  ): Promise<PromptHandle>;
  waitForPrompt(
    handle: PromptHandle,
    opts?: { signal?: AbortSignal; owners?: PromptOwnerRegistry },
  ): Promise<PromptResult>;
  waitForPromptOwnerApplication(
    handle: PromptHandle,
    opts?: { signal?: AbortSignal; owners?: PromptOwnerRegistry },
  ): Promise<PromptResult | null>;
  deliverInput(
    sessionId: HostSessionId | string,
    payload: InputPayload,
  ): Promise<InputDeliveryResult>;
  prepareInput(
    tx: Db,
    sessionId: HostSessionId | string,
    payload: InputPayload,
  ): Promise<PreparedInput>;
  reattachPermissionInput(
    tx: Db,
    commandId: string,
    sessionId: string,
    payload: {
      kind: "permission";
      action: "select";
      requestId: string;
      optionId: string;
    },
  ): Promise<PreparedInput>;
  prepareSteer(
    tx: Db,
    sessionId: HostSessionId | string,
    payload: SteerPayload,
  ): Promise<PreparedSteer>;
  // The host's session records for THIS run (any status); callers pick the
  // live one for the node they act on.
  sessionsForRun(): Promise<SupervisorSessionRecord[]>;
  cancelPrompt(
    sessionId: HostSessionId | string,
    options?: {
      assertCommit: (tx: Db) => Promise<void>;
      onIssued?: (tx: Db, commandId: string) => Promise<void>;
    },
  ): Promise<{ cancelled: boolean }>;
  checkpoint(sessionId: HostSessionId | string): Promise<CheckpointResult>;
  prepareQuestionCheckpoint(
    tx: Db,
    sessionId: string,
    commandId: string | null,
  ): Promise<{ commandId: string; deliver: () => Promise<void> }>;
  deleteSession(
    sessionId: HostSessionId | string,
    options?: {
      assertCommit: (tx: Db) => Promise<void>;
      onIssued?: (tx: Db, commandId: string) => Promise<void>;
    },
  ): Promise<{ outcome: DeleteSessionOutcome }>;
  reserveRuntimeObject(
    payload: ReserveRuntimeObjectPayload,
    options?: ReserveRuntimeObjectOptions,
  ): Promise<RuntimeObjectMetadata>;
  uploadRuntimeObject(
    input: {
      objectId: string;
      generation: number;
      bytes?: Uint8Array;
      sizeBytes?: number;
      readWindow?: UploadReader;
      sha256: string;
    },
    options?: UploadRuntimeObjectOptions,
  ): Promise<RuntimeObjectMetadata>;
  deleteRuntimeObject(
    input: { objectId: string; generation: number },
    opts?: RuntimeObjectDeleteOptions,
  ): Promise<void>;
}

// Host-scoped reads that carry no fence: health, the live session list, the
// per-session event stream (which feeds `commandSignals`), receipts, handles.
export interface HostAdminClient {
  health(opts?: { timeoutMs?: number }): Promise<HostHealth>;
  /**
   * Host adapter diagnostics (ADR-224, docs/system-analytics/host-diagnostics.md).
   * Pass `{ refresh: true }` only from fresh-class callers (readiness reconcile,
   * admin runner routes, launch evidence); snapshot-class callers omit it.
   */
  diagnostics(opts?: {
    timeoutMs?: number;
    refresh?: boolean;
  }): Promise<SupervisorDiagnosticsStatus>;
  // ADR-179: host env-var PRESENCE by name — MCP readiness' only consumer.
  // Accepts ANY number of names; the transport dedupes, chunks by the route's
  // cap and merges the answers in request order. Never returns a value.
  checkEnvRefs(
    names: readonly string[],
    opts?: { timeoutMs?: number },
  ): Promise<SupervisorEnvRefPresence[]>;
  platformStatus(opts?: { timeoutMs?: number }): Promise<PlatformStatus>;
  resolveModelSuggestions(
    draft: SupervisorModelCatalogDraft,
    opts?: { force?: boolean },
  ): Promise<SupervisorModelCatalog>;
  probeMcp(req: SupervisorMcpProbeRequest): Promise<SupervisorMcpProbeResult>;
  listSessions(): Promise<SupervisorSessionRecord[]>;
  listSessionsForRun(runId: string): Promise<SupervisorSessionRecord[]>;
  streamSession(
    sessionId: HostSessionId | string,
    opts?: { lastEventId?: number; signal?: AbortSignal },
  ): AsyncGenerator<SupervisorEvent, void, void>;
  getCommandReceipt(commandId: string): Promise<CommandReceipt | null>;
  // D6: the host's half of retirement. Host-scoped and fenceless by design —
  // the command's own epoch travels in the request as evidence, and the host
  // re-derives eligibility from its receipt rather than trusting the caller.
  retireCommand(
    commandId: string,
    request: CommandRetirementRequest,
  ): Promise<CommandRetirementAck>;
  getWorkspace(
    executionWorkspaceId: ExecutionWorkspaceId | string,
  ): Promise<WorkspaceRecord | null>;
}

// A driver's execution seam: the client bound to ITS assignment plus the
// host-scoped admin reads (the per-session event stream).
export type ExecutionBinding = {
  client: BoundClient;
  admin: HostAdminClient;
};

export type BindRunOptions = {
  // The assignment the caller's own claim minted (or the run's
  // `execution_assignment_id` read at driver entry). Binding by id makes the
  // fence structural: a driver never adopts a NEWER epoch minted behind its
  // back — the host fences it instead.
  assignmentId?: string | null;
  reason?: PlacementReason;
  // Binds the newest assignment even when it is `released` (X-EH-20: teardown
  // kinds stay admissible there) instead of minting a new epoch.
  teardown?: boolean;
};

export type ExecutionHosts = {
  readonly transport: ExecutionHostTransport;
  forAssignment(
    assignment: ExecutionAssignment | { id: string },
  ): Promise<BoundClient>;
  // The run's ACTIVE assignment; a never-placed (pre-ADR-166) run is assigned
  // lazily (D9), a placed run without an active assignment is refused.
  forRun(runId: string, opts?: BindRunOptions): Promise<BoundClient>;
  // `forAssignment` when the caller carries the assignment id, else `forRun`,
  // paired with the admin client — the ONE composition every driver binds.
  executionFor(runId: string, opts?: BindRunOptions): Promise<ExecutionBinding>;
  // Read the active or released host inventory without minting a placement.
  inventoryForRun(runId: string): Promise<SupervisorSessionRecord[]>;
  local(): HostAdminClient;
};

export type ExecutionHostsDeps = {
  db?: Db;
  owners?: PromptOwnerRegistry;
  transport?: ExecutionHostTransport;
  logger?: Logger;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
};

type UploadReader = (offset: number, length: number) => Promise<Uint8Array>;

function guardUploadSource(
  readWindow: UploadReader,
  hadPriorAttempt: () => boolean,
): UploadReader {
  return async (offset, length) => {
    try {
      return await readWindow(offset, length);
    } catch (error) {
      if (
        isMaisterError(error) &&
        error.details?.reason === "runtime_object_integrity_mismatch"
      )
        throw error;
      const isAssignmentFenced =
        isMaisterError(error) && error.details?.reason === "assignment_fenced";

      // Revocation or abort after window 0 (or on a retry attempt) cannot prove
      // the host fenced its upload writer; hold for receipt reconciliation.
      if (!isAssignmentFenced && offset === 0 && !hadPriorAttempt())
        throw error;
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Upload source ownership changed",
        {
          cause: error,
          details: {
            reason: "runtime_object_upload_interrupted",
            sourceRevoked: true,
          },
        },
      );
    }
  };
}

function throwSessionCreateFailure(
  error: unknown,
  assignment: Pick<ExecutionAssignment, "id" | "runId">,
): never {
  if (
    (isReadoptableWorkspaceError(error) ||
      (isMaisterError(error) && error.code === "CHECKPOINT")) &&
    !hasSessionCreateQuiescence(error)
  )
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The original session create has no confirmed process retirement; reconcile its execution host before retrying",
      {
        cause: error,
        details: {
          reason: "session_create_quiescence_unproven",
          runId: assignment.runId,
          assignmentId: assignment.id,
        },
      },
    );
  throw error;
}

/** A withdrawn source grant cannot turn a previous unknown delivery into proof of rejection. */
async function assertSteerDeliverySources(
  db: Db,
  command: Readonly<{ id: string; runId: string }>,
  authorize?: () => Promise<void>,
): Promise<void> {
  try {
    await authorize?.();
    await assertNativeRunKnowledgeInputs(db, command.runId);
  } catch (error) {
    const [currentAttempt] = await db
      .select({ attempts: executionCommands.attempts })
      .from(executionCommands)
      .where(eq(executionCommands.id, command.id));

    if (currentAttempt && currentAttempt.attempts > 1)
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Steering source authority is unavailable after a possible delivery; reconcile the existing command receipt before recovery",
        {
          cause: error,
          details: {
            reason: "native_steer_reconciliation_required",
            commandId: command.id,
          },
        },
      );
    throw error;
  }
}

export function createExecutionHosts(
  deps: ExecutionHostsDeps = {},
): ExecutionHosts {
  const resolveDefaultHostTransport = (): ExecutionHostTransport =>
    deps.transport ?? defaultTransport();
  const logger = deps.logger ?? defaultLog;
  const dbOf = () => deps.db ?? getDb();

  function bind(
    assignment: ExecutionAssignment,
    host: ExecutionHost,
  ): BoundClient {
    const hostTransport = transportForExecutionHost(
      host,
      resolveDefaultHostTransport(),
    );
    const transport: ExecutionHostTransport = {
      ...hostTransport,
      async createSession(envelope, options) {
        for (const server of envelope.payload.mcpServers ?? []) {
          if (!server.distribution) continue;
          const prepare = hostTransport.prepareMcp;

          if (!prepare) {
            throw new MaisterError(
              "EXECUTOR_UNAVAILABLE",
              "Assigned supervisor lacks MCP preparation",
            );
          }
          const payload = { ...server.distribution, refId: server.name };
          const receipt = await immediate(
            "mcp.prepare",
            payload,
            (req) => prepare(req, timeoutFor("mcp.prepare")),
            {
              resultSummary: (result) => ({
                artifactDigest: result.artifactDigest,
                hostId: result.hostId,
                cacheHit: result.cacheHit,
              }),
            },
          );

          if (receipt.artifactDigest !== payload.artifactDigest) {
            throw new MaisterError(
              "ACP_PROTOCOL",
              "MCP preparation receipt references a different distribution",
            );
          }
        }

        return hostTransport.createSession(envelope, options);
      },
    };
    let current = assignment;
    const db = dbOf();

    function objectBinding(
      objectId: string,
      generation: number,
    ): RuntimeObjectBinding {
      return {
        objectId,
        generation,
        runId: current.runId,
        executionHostId: host.id,
        executionAssignmentId: current.id,
        assignmentEpoch: current.epoch,
      };
    }

    type ImmediateOptions<TResult> = {
      targetSessionId?: string;
      assertCommit?: (tx: Db) => Promise<void>;
      onIssued?: (tx: Db, commandId: string) => Promise<void>;
      onAck?: (
        tx: Db,
        result: TResult,
      ) => Promise<void | SessionBindingDisposition>;
      onReject?: (tx: Db, error: unknown) => Promise<void>;
      deferBeforeSend?: (error: unknown) => boolean;
      resultSummary?: (result: TResult) => Record<string, unknown> | null;
    };

    // S2.12: `session.prompt` is deliberately not issuable here — a prompt is
    // minted only by `issueOwnedPrompt`, which requires its owner.
    function issue<TPayload>(
      issueDb: Db,
      kind: Exclude<CommandKind, "session.prompt">,
      payload: TPayload,
      targetSessionId: string | null,
    ) {
      const policy = COMMAND_POLICY[kind];

      return issueCommand(issueDb, {
        assignment: current,
        host,
        kind,
        payload,
        maxAttempts: policy.maxAttempts,
        driverless: policy.driverless,
        targetSessionId,
        logger,
      });
    }

    function deliver<TPayload, TResult>(
      issued: IssuedCommand<TPayload>,
      send: (envelope: CommandEnvelope<TPayload>) => Promise<TResult>,
      opts: ImmediateOptions<TResult>,
    ): Promise<TResult> {
      return deliverCommand<TResult>({
        db,
        command: issued.row,
        envelope: issued.envelope,
        send: (env) => send(env as CommandEnvelope<TPayload>),
        onAck: opts.onAck,
        onReject: opts.onReject,
        retainForReceipt:
          issued.row.kind === "session.cancel" && Boolean(opts.onIssued),
        deferBeforeSend: opts.deferBeforeSend,
        resultSummary: opts.resultSummary,
        logger,
        sleep: deps.sleep,
        now: deps.now,
      });
    }

    async function immediate<TPayload, TResult>(
      kind: Exclude<CommandKind, "session.prompt">,
      payload: TPayload,
      send: (envelope: CommandEnvelope<TPayload>) => Promise<TResult>,
      opts: ImmediateOptions<TResult> = {},
    ): Promise<TResult> {
      const issueForSession = (tx: Db) =>
        issue(tx, kind, payload, opts.targetSessionId ?? null);
      const { assertCommit } = opts;
      const issued = assertCommit
        ? await db.transaction(async (tx) => {
            await assertCommit(tx);

            const command = await issueForSession(tx);

            await opts.onIssued?.(tx, command.row.id);

            return command;
          })
        : await issueForSession(db);

      return deliver(issued, send, opts);
    }

    async function deliverRetained<TPayload, TResult>(
      input: Readonly<{
        kind: "session.delete" | "runtime_object.upload";
        original: ExecutionCommand;
        payload: TPayload;
        send: (request: CommandEnvelope<TPayload>) => Promise<TResult>;
        readResult: (result: unknown) => TResult;
        pendingReason: string;
        onAck?: ImmediateOptions<TResult>["onAck"];
      }>,
    ): Promise<TResult> {
      const { original, kind } = input;
      const until = performance.now() + COMMAND_POLICY[kind].timeoutMs;
      let row: ExecutionCommand | null = original;

      while (row) {
        if (row.state === "succeeded") return input.readResult(row.result);
        if (isTerminalCommandState(row.state) || performance.now() >= until)
          break;
        if (
          row.state === "queued" &&
          row.attempts < row.maxAttempts &&
          (!row.nextAttemptAt || row.nextAttemptAt.getTime() <= Date.now())
        ) {
          const envelope = buildEnvelope({
            commandId: row.id,
            kind,
            issuedAt: row.createdAt,
            hostKey: host.hostKey,
            assignmentId: current.id,
            assignmentEpoch: current.epoch,
            runId: current.runId,
            payload: input.payload,
          });

          try {
            return await deliver({ row, envelope }, input.send, {
              onAck: input.onAck,
            });
          } catch (error) {
            if (
              !isMaisterError(error) ||
              error.details?.reason !== "command_not_claimable"
            )
              throw error;
          }
        }
        await runEventWakeBus.wait(
          current.runId,
          Math.max(0, Math.min(250, until - performance.now())),
        );
        row = await getCommand(db, original.id);
      }
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The retained execution command is awaiting a verified result",
        {
          details: { reason: input.pendingReason, commandId: original.id },
        },
      );
    }

    // ADR-166 D5 transport timeouts come from the ONE per-kind policy table.
    const timeoutFor = (kind: CommandKind) => ({
      timeoutMs: COMMAND_POLICY[kind].timeoutMs,
    });

    async function observeWaitHead(
      request: Omit<WaitHeadObservationRequest, "workspaceGeneration">,
    ): Promise<WaitHeadObservation> {
      const workspaceId = current.executionWorkspaceId;

      const workspaceGeneration = await waitWorkspaceGeneration(db, current);

      if (!workspaceId || !workspaceGeneration)
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "Wait has no adopted execution workspace",
        );

      const result = await immediate(
        "workspace.observe_head",
        { ...request, workspaceGeneration },
        (env) =>
          transport.observeWaitWorkspaceHead(
            workspaceId,
            env,
            timeoutFor("workspace.observe_head"),
          ),
        {
          targetSessionId: workspaceId,
          resultSummary: ({ headSha }) => ({ headSha }),
        },
      );

      if (!GIT_OBJECT_ID.test(result.headSha))
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "Execution host returned an invalid Git object ID",
        );

      return result;
    }

    async function assignmentIsCurrent(): Promise<boolean> {
      const rows = await db
        .select({ id: executionAssignments.id })
        .from(executionAssignments)
        .where(
          and(
            eq(executionAssignments.id, current.id),
            eq(executionAssignments.runId, current.runId),
            eq(executionAssignments.executionHostId, host.id),
            eq(executionAssignments.epoch, current.epoch),
            eq(executionAssignments.state, "active"),
          ),
        )
        .limit(1);

      return Boolean(rows[0]);
    }

    async function sealPromptRuntimeObjects(
      result: PromptResult,
    ): Promise<void> {
      if (!result.runtimeObjects?.length) return;
      await db.transaction(async (tx) => {
        for (const metadata of result.runtimeObjects ?? []) {
          await reduceRuntimeObjectEvidence(
            tx,
            objectBinding(metadata.objectId, metadata.generation),
            { kind: "seal", source: "ack", metadata },
          );
        }
      });
      runEventWakeBus.wake(current.runId);
    }

    const client: BoundClient = {
      get assignment() {
        return current;
      },
      host,
      adoptWorkspace(spec) {
        return immediate<AdoptWorkspaceWire, AdoptWorkspaceResult>(
          "workspace.adopt",
          spec,
          (env) => transport.adoptWorkspace(env, timeoutFor("workspace.adopt")),
          {
            onAck: async (tx, result) => {
              await setAssignmentWorkspace(
                tx,
                current.id,
                result.executionWorkspaceId,
                deps.now?.() ?? new Date(),
              );
              current = {
                ...current,
                executionWorkspaceId: result.executionWorkspaceId,
                workspaceAdoptedAt: deps.now?.() ?? new Date(),
              };
            },
          },
        );
      },
      ensureWorkspace(opts) {
        return ensureWorkspaceAdopted({
          db,
          client,
          force: opts?.force,
          logger,
        });
      },
      releaseWorkspace(executionWorkspaceId) {
        return immediate<Record<string, never>, { released: boolean }>(
          "workspace.release",
          {},
          (env) =>
            transport.releaseWorkspace(
              executionWorkspaceId,
              env,
              timeoutFor("workspace.release"),
            ),
          { targetSessionId: executionWorkspaceId },
        );
      },
      async registerWaitWorkspaceHead(waitId) {
        await client.ensureWorkspace();

        return observeWaitHead({
          waitId,
          register: true,
        });
      },
      observeWaitWorkspaceHead(waitId) {
        return observeWaitHead({ waitId });
      },
      async workspacePublication(request) {
        const workspaceId =
          request.action === "evidence" && current.state === "released"
            ? current.executionWorkspaceId
            : await client.ensureWorkspace();

        if (!workspaceId)
          throw new MaisterError(
            "PRECONDITION",
            "Release has no retained execution workspace",
          );

        return immediate(
          "workspace.publication",
          request,
          (envelope) =>
            transport.workspacePublication(
              workspaceId,
              envelope,
              timeoutFor("workspace.publication"),
            ),
          {
            targetSessionId: workspaceId,
            resultSummary: ({ headSha, remoteHeadSha }) => ({
              headSha,
              remoteHeadSha,
            }),
          },
        );
      },
      async createSession(payload, opts) {
        await assertReadOnlySessionCreateEvidence(payload, () =>
          transport.diagnostics({ refresh: true }),
        );
        const sessionName =
          opts?.sessionName ?? payload.sessionName ?? "default";
        const attempt = async (executionWorkspaceId: ExecutionWorkspaceId) => {
          await assertAddressedWorkspaceSessionAuthority(db, current.runId);
          await ensureSessionOutputIntents(db, client, payload);

          return immediate<CreateSessionPayload, CreateSessionResult>(
            "session.create",
            { ...payload, sessionName, executionWorkspaceId },
            (env) => transport.createSession(env, timeoutFor("session.create")),
            {
              onAck: (tx, result) =>
                applyCreateAck(tx, {
                  runId: current.runId,
                  sessionName,
                  assignmentId: current.id,
                  nodeAttemptId: payload.nodeAttemptId ?? null,
                  result: {
                    ...result,
                    steeringSupported: result.steeringSupported ?? null,
                  },
                }),
              resultSummary: (result) => ({
                sessionId: result.sessionId,
                acpSessionId: result.acpSessionId,
                pid: result.pid,
                ...(typeof result.steeringSupported === "boolean"
                  ? { steeringSupported: result.steeringSupported }
                  : {}),
              }),
            },
          ).catch((error: unknown) =>
            throwSessionCreateFailure(error, current),
          );
        };
        const withHostSessionId = (result: CreateSessionResult) => ({
          ...result,
          hostSessionId: asHostSessionId(result.sessionId),
        });

        try {
          return withHostSessionId(
            await attempt(await client.ensureWorkspace()),
          );
        } catch (err) {
          // X-EH-11/X-EH-12: the host refused the stored handle (store wiped,
          // or the handle released and the path re-created) — re-adopt ONCE
          // and issue a NEW create; a second refusal surfaces as-is.
          if (!isReadoptableWorkspaceError(err)) throw err;
          logger.warn(
            {
              runId: current.runId,
              assignmentId: current.id,
              assignmentEpoch: current.epoch,
              executionWorkspaceId: current.executionWorkspaceId,
              reason: (err as MaisterError).details?.reason,
            },
            "workspace-readopting",
          );

          return withHostSessionId(
            await attempt(await client.ensureWorkspace({ force: true })),
          );
        }
      },
      createOwnedSession(owner, preparePayload, options) {
        return createOwnedSession({
          db,
          client,
          transport,
          owner,
          preparePayload,
          options,
          logger,
        });
      },
      async prompt(sessionId, input, opts) {
        const policy = COMMAND_POLICY["session.prompt"];
        const commandInput = {
          assignment: current,
          host,
          payload: input,
          maxAttempts: policy.maxAttempts,
          targetSessionId: sessionId,
          logger,
        };
        const { row, envelope } = await issueOwnedPrompt(db, {
          ...commandInput,
          admitOwner: opts.admitOwner,
        });

        return startAsyncPrompt({
          db,
          command: row,
          envelope,
          start: (env) =>
            transport.startPrompt(
              sessionId,
              env as CommandEnvelope<SendPromptInput>,
              timeoutFor("session.prompt"),
            ),
          lookupReceipt: (id) => transport.getCommandReceipt(id),
          logger,
          sleep: deps.sleep,
          now: deps.now,
        });
      },
      async waitForPrompt(handle, opts) {
        const result = await waitForPromptCompletion({
          db,
          handle,
          owners: opts?.owners ?? deps.owners,
          signal: opts?.signal,
          assignmentIsCurrent,
          lookupReceipt: (commandId) => transport.getCommandReceipt(commandId),
          logger,
        });

        await sealPromptRuntimeObjects(result);

        return result;
      },
      async waitForPromptOwnerApplication(handle, opts) {
        const result = await waitForPromptOwnerApplication({
          db,
          handle,
          owners: opts?.owners ?? deps.owners,
          signal: opts?.signal,
          assignmentIsCurrent,
          lookupReceipt: (commandId) => transport.getCommandReceipt(commandId),
          logger,
        });

        if (result) await sealPromptRuntimeObjects(result);

        return result;
      },
      deliverInput(sessionId, payload) {
        return immediate<InputPayload, InputDeliveryResult>(
          "session.input",
          payload,
          (env) =>
            transport.deliverInput(sessionId, env, timeoutFor("session.input")),
          { targetSessionId: sessionId },
        );
      },
      async prepareInput(tx, sessionId, payload) {
        const issued = await issue(tx, "session.input", payload, sessionId);

        return {
          commandId: issued.row.id,
          payload,
          deliver: (opts) =>
            deliver<InputPayload, InputDeliveryResult>(
              issued,
              (env) =>
                transport.deliverInput(
                  sessionId,
                  env,
                  timeoutFor("session.input"),
                ),
              { targetSessionId: sessionId, onAck: opts?.onAck },
            ),
        };
      },
      async prepareSteer(tx, sessionId, payload) {
        await assertNativeRunKnowledgeInputsInTransaction(tx, current.runId);
        const issued = await issue(tx, "session.steer", payload, sessionId);

        return {
          commandId: issued.row.id,
          payload,
          deliver: (opts) =>
            deliver<SteerPayload, SteerResult>(
              issued,
              async (env) => {
                await assertSteerDeliverySources(
                  db,
                  issued.row,
                  opts?.authorize,
                );

                return transport.steer(
                  sessionId,
                  env,
                  timeoutFor("session.steer"),
                );
              },
              {
                targetSessionId: sessionId,
                onAck: opts?.onAck,
                onReject: opts?.onReject,
                resultSummary: (result) => ({
                  outcome: result.outcome,
                  parentCommandId: result.parentCommandId,
                  latencyMs: result.latencyMs,
                }),
              },
            ),
        };
      },
      async reattachPermissionInput(tx, commandId, sessionId, payload) {
        const [original] = await tx
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, commandId))
          .for("update");

        if (
          !original ||
          original.kind !== "session.input" ||
          original.runId !== current.runId ||
          original.executionAssignmentId !== current.id ||
          original.assignmentEpoch !== current.epoch ||
          original.executionHostId !== host.id ||
          original.targetSessionId !== sessionId ||
          canonicalCommandJson(original.payload) !==
            canonicalCommandJson(payload)
        )
          throw new MaisterError(
            "CONFLICT",
            "permission replay does not match its stored delivery",
            { details: { reason: "permission_delivery_identity", commandId } },
          );
        if (original.state === "succeeded") {
          if (original.result?.ok !== true)
            throw new MaisterError(
              "CONFLICT",
              "permission receipt has no successful delivery result",
            );

          return {
            commandId,
            payload,
            deliver: async (opts) => {
              const result: InputDeliveryResult = { ok: true, replayed: true };

              await db.transaction(async (ackTx) => {
                await opts?.onAck?.(ackTx, result);
              });

              return result;
            },
          };
        }
        if (original.state !== "queued" && original.state !== "delivering")
          throw new MaisterError(
            "CONFLICT",
            "permission delivery requires an explicit retry decision",
            {
              details: {
                reason: "permission_delivery_terminal",
                commandId,
                state: original.state,
              },
            },
          );
        // A permission selection carries its complete persisted request. The
        // host deduplicates the same ID even if the lost delivery did arrive.
        const row =
          original.state === "delivering"
            ? (await requeueDelivering(tx, commandId, { logger })).row
            : original;

        if (!row)
          throw new MaisterError(
            "CONFLICT",
            "permission delivery disappeared during reattachment",
          );
        const issued: IssuedCommand<InputPayload> = {
          row,
          envelope: buildEnvelope({
            commandId,
            kind: "session.input",
            hostKey: host.hostKey,
            assignmentId: current.id,
            assignmentEpoch: current.epoch,
            runId: current.runId,
            payload,
            issuedAt: original.createdAt,
          }),
        };

        return {
          commandId,
          payload,
          deliver: (opts) =>
            deliver<InputPayload, InputDeliveryResult>(
              issued,
              (env) =>
                transport.deliverInput(
                  sessionId,
                  env,
                  timeoutFor("session.input"),
                ),
              { targetSessionId: sessionId, onAck: opts?.onAck },
            ),
        };
      },
      async sessionsForRun() {
        return transport.listSessionsForRun(current.runId);
      },
      cancelPrompt(sessionId, options) {
        return immediate<Record<string, never>, { cancelled: boolean }>(
          "session.cancel",
          {},
          (env) =>
            transport.cancelPrompt(
              sessionId,
              env,
              timeoutFor("session.cancel"),
            ),
          {
            targetSessionId: sessionId,
            assertCommit: options?.assertCommit,
            onIssued: options?.onIssued,
          },
        );
      },
      async prepareQuestionCheckpoint(tx, sessionId, commandId) {
        const send = (issued: IssuedCommand<Record<string, never>>) => ({
          commandId: issued.row.id,
          deliver: async () => {
            await deliver(
              issued,
              (env) =>
                transport.checkpointSession(
                  sessionId,
                  env,
                  timeoutFor("session.checkpoint"),
                ),
              {
                targetSessionId: sessionId,
                deferBeforeSend: (error) =>
                  isMaisterError(error) &&
                  error.code === "EXECUTOR_UNAVAILABLE" &&
                  (error.details?.reason ===
                    "execution_host_lease_unavailable" ||
                    (error.details?.reason ===
                      "waiting_for_transport_capability" &&
                      error.details.operation === "checkpointSession")),
              },
            );
          },
        });

        if (commandId === null)
          return send(await issue(tx, "session.checkpoint", {}, sessionId));
        const [prior] = await tx
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, commandId))
          .for("update");

        if (
          !prior ||
          prior.kind !== "session.checkpoint" ||
          prior.runId !== current.runId ||
          prior.executionAssignmentId !== current.id ||
          prior.assignmentEpoch !== current.epoch ||
          prior.executionHostId !== host.id ||
          prior.targetSessionId !== sessionId
        )
          throw new MaisterError(
            "CONFLICT",
            "Checkpoint command belongs to another session or assignment",
          );
        if (prior.state === "succeeded")
          return { commandId, deliver: async () => {} };
        if (prior.state !== "queued" && prior.state !== "delivering")
          throw new MaisterError(
            "CONFLICT",
            "Flow question checkpoint command is terminal",
            { details: { reason: "question_checkpoint_failed" } },
          );
        const row =
          prior.state === "queued"
            ? prior
            : (await requeueDelivering(tx, commandId, { logger })).row;

        if (!row)
          throw new MaisterError(
            "CONFLICT",
            "Checkpoint command changed during recovery",
          );

        return send({
          row,
          envelope: buildEnvelope({
            commandId,
            kind: "session.checkpoint",
            hostKey: host.hostKey,
            assignmentId: current.id,
            assignmentEpoch: current.epoch,
            runId: current.runId,
            issuedAt: prior.createdAt,
            payload: {},
          }),
        });
      },
      checkpoint(sessionId) {
        return immediate<Record<string, never>, CheckpointResult>(
          "session.checkpoint",
          {},
          (env) =>
            transport.checkpointSession(
              sessionId,
              env,
              timeoutFor("session.checkpoint"),
            ),
          { targetSessionId: sessionId },
        );
      },
      async deleteSession(sessionId, options) {
        const kind = "session.delete";
        const original = await db.transaction(async (tx) => {
          await options?.assertCommit?.(tx);
          await tx
            .select({ id: executionAssignments.id })
            .from(executionAssignments)
            .where(eq(executionAssignments.id, current.id))
            .for("no key update");
          const [existing] = await tx
            .select()
            .from(executionCommands)
            .where(
              and(
                eq(executionCommands.executionAssignmentId, current.id),
                eq(executionCommands.executionHostId, host.id),
                eq(executionCommands.assignmentEpoch, current.epoch),
                eq(executionCommands.kind, kind),
                eq(executionCommands.targetSessionId, sessionId),
                inArray(executionCommands.state, [
                  "queued",
                  "delivering",
                  "accepted",
                  "succeeded",
                ]),
              ),
            )
            .orderBy(
              sql`${executionCommands.state} = 'succeeded' DESC`,
              asc(executionCommands.createdAt),
              asc(executionCommands.id),
            )
            .limit(1);
          const command =
            existing ?? (await issue(tx, kind, {}, sessionId)).row;

          await options?.onIssued?.(tx, command.id);

          return command;
        });

        return deliverRetained({
          kind,
          original,
          payload: {},
          send: (request) =>
            transport.deleteSession(sessionId, request, timeoutFor(kind)),
          readResult: (result) => {
            const outcome = (result as { outcome?: unknown } | null)?.outcome;

            if (outcome !== "gone" && outcome !== "terminated")
              throw new MaisterError(
                "ACP_PROTOCOL",
                "The retained session deletion has no verified result",
                {
                  details: { commandId: original.id },
                },
              );

            return { outcome };
          },
          pendingReason: "agent_execution_quiescence_unproven",
        });
      },
      async reserveRuntimeObject(payload, options) {
        const usesScratchUploadPrefix = payload.logicalName.startsWith(
          SCRATCH_UPLOAD_PREFIX,
        );

        if (
          usesScratchUploadPrefix &&
          options?.allowScratchUploadPrefix !== true
        ) {
          throw new MaisterError(
            "PRECONDITION",
            "runtime object logical name uses a reserved scratch upload prefix",
            { details: { reason: "runtime_object_logical_name_reserved" } },
          );
        }
        const expiresAt = payload.expiresAt
          ? new Date(payload.expiresAt)
          : null;

        if (
          !Number.isSafeInteger(payload.sizeBytes) ||
          payload.sizeBytes < 0 ||
          !Number.isSafeInteger(payload.generation) ||
          payload.generation < 1 ||
          !/^[a-f0-9]{64}$/.test(payload.sha256) ||
          (expiresAt !== null && !Number.isFinite(expiresAt.getTime()))
        )
          throw new MaisterError(
            "PRECONDITION",
            "runtime object declaration is invalid",
          );
        const issued = await db.transaction(async (tx) => {
          await options?.assertCommit?.(tx);
          if (usesScratchUploadPrefix) {
            const [run] = await tx
              .select({ runKind: runs.runKind })
              .from(runs)
              .where(eq(runs.id, current.runId))
              .limit(1);

            if (run?.runKind !== "scratch") {
              throw new MaisterError(
                "PRECONDITION",
                "runtime object logical name uses a reserved scratch upload prefix",
                { details: { reason: "runtime_object_logical_name_reserved" } },
              );
            }
          }
          await tx
            .insert(executionRuntimeObjects)
            .values({
              id: payload.objectId,
              runId: current.runId,
              executionHostId: host.id,
              executionAssignmentId: current.id,
              assignmentEpoch: current.epoch,
              kind: payload.kind,
              logicalName: payload.logicalName,
              mimeType: payload.mimeType,
              declaredSizeBytes: BigInt(payload.sizeBytes),
              declaredSha256: payload.sha256,
              generation: payload.generation,
              retentionClass: payload.retentionClass,
              state: "pending",
              expiresAt,
            })
            // As in content projection, both id and (run_id, id, generation)
            // arbitrate concurrent inserts before we validate the locked row.
            .onConflictDoNothing();
          const rows = await tx
            .select()
            .from(executionRuntimeObjects)
            .where(eq(executionRuntimeObjects.id, payload.objectId))
            .for("update")
            .limit(1);
          const existing = rows[0];

          if (existing) {
            const sameIntent =
              runtimeObjectBindingMatches(
                existing,
                objectBinding(payload.objectId, payload.generation),
              ) &&
              existing.declaredSizeBytes === BigInt(payload.sizeBytes) &&
              existing.declaredSha256 === payload.sha256 &&
              existing.kind === payload.kind &&
              existing.logicalName === payload.logicalName &&
              existing.mimeType === payload.mimeType &&
              existing.generation === payload.generation &&
              existing.retentionClass === payload.retentionClass &&
              existing.expiresAt?.getTime() === expiresAt?.getTime() &&
              (existing.state === "pending" ||
                (existing.state === "available" &&
                  existing.sizeBytes === BigInt(payload.sizeBytes) &&
                  existing.sha256 === payload.sha256));

            if (!sameIntent) {
              logger.warn(
                {
                  ...objectBinding(payload.objectId, payload.generation),
                  evidenceSource: "reserve",
                  conflictReason: "declaration_or_identity_conflict",
                },
                "runtime-object-intent-refused",
              );
              throw new MaisterError(
                "CONFLICT",
                "runtime object ID is already bound to different metadata",
                { details: { reason: "command_invariant_conflict" } },
              );
            }
          } else {
            throw new MaisterError(
              "CONFLICT",
              "runtime object intent disappeared during reservation",
            );
          }

          await options?.onIntent?.(tx);

          return issue(tx, "runtime_object.reserve", payload, payload.objectId);
        });

        const metadata = await deliver(
          issued,
          (env) =>
            transport.reserveRuntimeObject(
              env as CommandEnvelope<ReserveRuntimeObjectPayload>,
              timeoutFor("runtime_object.reserve"),
            ),
          {
            targetSessionId: payload.objectId,
            onAck: async (tx, metadata) => {
              if (metadata.state === "available")
                await reduceRuntimeObjectEvidence(
                  tx,
                  objectBinding(payload.objectId, payload.generation),
                  {
                    kind: "seal",
                    source: "ack",
                    metadata,
                  },
                );
            },
          },
        );

        runEventWakeBus.wake(current.runId);

        return metadata;
      },
      async uploadRuntimeObject(input, options) {
        const kind = "runtime_object.upload";
        const resolvedSizeBytes =
          input.bytes !== undefined ? input.bytes.byteLength : input.sizeBytes;

        if (
          resolvedSizeBytes === undefined ||
          !Number.isSafeInteger(resolvedSizeBytes) ||
          resolvedSizeBytes < 0 ||
          (input.bytes === undefined && input.readWindow === undefined)
        ) {
          throw new MaisterError(
            "PRECONDITION",
            "Runtime upload requires bytes or a lazy window reader with exact size",
            { details: { reason: "runtime_object_integrity_mismatch" } },
          );
        }
        const payload = {
          objectId: input.objectId,
          generation: input.generation,
          sizeBytes: resolvedSizeBytes,
          sha256: input.sha256,
        };
        const binding = objectBinding(input.objectId, input.generation);

        if (
          input.bytes !== undefined &&
          createHash("sha256").update(input.bytes).digest("hex") !==
            input.sha256
        )
          throw new MaisterError(
            "PRECONDITION",
            "Runtime upload bytes differ from the declared digest",
            {
              details: { reason: "runtime_object_integrity_mismatch" },
            },
          );
        const original = await db.transaction(async (tx) => {
          await options?.assertCommit?.(tx);
          const [object] = await tx
            .select()
            .from(executionRuntimeObjects)
            .where(eq(executionRuntimeObjects.id, input.objectId))
            .for("no key update");

          if (
            !object ||
            !runtimeObjectBindingMatches(object, binding) ||
            object.declaredSizeBytes !== BigInt(payload.sizeBytes) ||
            object.declaredSha256 !== payload.sha256 ||
            (object.state !== "pending" && object.state !== "available")
          )
            throw new MaisterError(
              "CONFLICT",
              "Runtime object upload differs from its retained declaration",
              {
                details: {
                  reason: "runtime_object_integrity_mismatch",
                  objectId: input.objectId,
                },
              },
            );
          const [existing] = await tx
            .select()
            .from(executionCommands)
            .where(
              and(
                eq(executionCommands.executionAssignmentId, current.id),
                eq(executionCommands.executionHostId, host.id),
                eq(executionCommands.assignmentEpoch, current.epoch),
                eq(executionCommands.kind, kind),
                eq(executionCommands.targetSessionId, input.objectId),
                sql`${executionCommands.payload}->'generation' = to_jsonb(${input.generation}::integer)`,
                inArray(executionCommands.state, [
                  "queued",
                  "delivering",
                  "accepted",
                  "succeeded",
                ]),
              ),
            )
            .orderBy(
              sql`${executionCommands.state} = 'succeeded' DESC`,
              asc(executionCommands.createdAt),
              asc(executionCommands.id),
            )
            .limit(1);

          if (!existing)
            return (await issue(tx, kind, payload, input.objectId)).row;
          if (
            existing.payload.sizeBytes !== payload.sizeBytes ||
            existing.payload.sha256 !== payload.sha256
          )
            throw new MaisterError(
              "CONFLICT",
              "Runtime object upload differs from its original command",
              {
                details: {
                  reason: "runtime_object_integrity_mismatch",
                  commandId: existing.id,
                },
              },
            );
          if (
            existing.state === "delivering" &&
            existing.transportState === "reconciliation_required" &&
            (!existing.nextAttemptAt ||
              existing.nextAttemptAt.getTime() <= Date.now())
          ) {
            const rearmed = await casTransition(
              tx,
              existing.id,
              ["delivering"],
              existing.attempts,
              {
                state: "queued",
                deliveringSince: null,
                nextAttemptAt: null,
                maxAttempts: Math.max(
                  existing.maxAttempts,
                  existing.attempts + 1,
                ),
              },
            );

            return rearmed.row ?? existing;
          }

          return existing;
        });

        let priorUploadAttempts = original.attempts;
        const metadata = await deliverRetained({
          kind,
          original,
          payload,
          send: async (env) => {
            const isRetry = priorUploadAttempts > 0;

            priorUploadAttempts += 1;
            const readWindow =
              input.readWindow &&
              guardUploadSource(input.readWindow, () => isRetry);
            const directBytes =
              input.bytes !== undefined
                ? input.bytes
                : host.kind !== "outbound" && readWindow
                  ? await readWindow(0, resolvedSizeBytes)
                  : undefined;

            if (
              directBytes !== undefined &&
              input.bytes === undefined &&
              (directBytes.byteLength !== resolvedSizeBytes ||
                createHash("sha256").update(directBytes).digest("hex") !==
                  input.sha256)
            ) {
              throw new MaisterError(
                "PRECONDITION",
                "Runtime upload bytes differ from the declared digest",
                { details: { reason: "runtime_object_integrity_mismatch" } },
              );
            }

            return transport.uploadRuntimeObject({
              objectId: input.objectId,
              envelope: {
                command: env.command,
                fence: env.fence,
                payload: {
                  generation: input.generation,
                  sizeBytes: resolvedSizeBytes,
                  sha256: input.sha256,
                },
              },
              ...(directBytes !== undefined ? { bytes: directBytes } : {}),
              ...(readWindow ? { readWindow } : {}),
              timeoutMs: COMMAND_POLICY[kind].timeoutMs,
            });
          },
          readResult: readRuntimeObjectMetadata,
          pendingReason: "delivery_deferred",
          onAck: async (tx, metadata) => {
            await reduceRuntimeObjectEvidence(tx, binding, {
              kind: "seal",
              source: "ack",
              metadata,
            });
          },
        });

        runEventWakeBus.wake(current.runId);

        return metadata;
      },
      async deleteRuntimeObject(input, opts) {
        const binding = objectBinding(input.objectId, input.generation);
        const issued = await db.transaction(async (tx) => {
          const rows = await tx
            .select()
            .from(executionRuntimeObjects)
            .where(eq(executionRuntimeObjects.id, input.objectId))
            .for("update")
            .limit(1);
          const object = rows[0];

          if (
            !object ||
            object.runId !== current.runId ||
            object.executionHostId !== host.id ||
            object.executionAssignmentId !== current.id ||
            object.assignmentEpoch !== current.epoch ||
            object.generation !== input.generation
          ) {
            throw new MaisterError(
              "CONFLICT",
              "runtime object deletion does not match its immutable assignment binding",
              { details: { reason: "assignment_fenced" } },
            );
          }
          const abandoned =
            (object.state === "pending" ||
              object.state === "available" ||
              object.state === "deleting") &&
            object.kind === "attachment" &&
            (await isAbandonedScratchAttachment(tx, object.id));

          if (
            !abandoned &&
            object.state !== "available" &&
            object.state !== "deleting" &&
            object.state !== "deleted"
          ) {
            throw new MaisterError(
              "PRECONDITION",
              `runtime object ${input.objectId} cannot be deleted from state ${object.state}`,
              { details: { reason: "runtime_object_missing" } },
            );
          }
          if (abandoned)
            await assertAbandonedAttachmentUnreferenced(tx, object);
          if (abandoned || object.state === "available")
            await assertRuntimeObjectHasNoMediaHold(tx as Db, object);
          await opts?.guard?.(tx as Db, object);
          await reduceRuntimeObjectEvidence(tx, binding, {
            kind: "state",
            source: abandoned ? "abandoned_scratch_input" : "delete_intent",
            state: "deleting",
            deletedAt: null,
          });

          return issue(
            tx,
            "runtime_object.delete",
            { generation: input.generation },
            input.objectId,
          );
        });

        let settled = false;

        try {
          return await deliver(
            issued,
            (env) =>
              transport.deleteRuntimeObject(
                input.objectId,
                env as CommandEnvelope<{ generation: number }>,
                timeoutFor("runtime_object.delete"),
              ),
            {
              targetSessionId: input.objectId,
              onAck: async (tx) => {
                await reduceRuntimeObjectEvidence(tx, binding, {
                  kind: "state",
                  source: "delete_ack",
                  state: "deleted",
                  deletedAt: deps.now?.() ?? new Date(),
                });
              },
              onReject: async (tx, error) => {
                settled = false;
                settled = await settleLostReserveDelete(
                  tx,
                  binding,
                  error,
                  deps.now?.() ?? new Date(),
                );
              },
            },
          );
        } catch (error) {
          if (settled && isRuntimeObjectMissingError(error)) return;
          throw error;
        }
      },
    };

    return client;
  }

  function adminForRun(
    runId?: string,
    explicitTransport?: ExecutionHostTransport,
  ): HostAdminClient {
    const transportOf = (): ExecutionHostTransport =>
      explicitTransport ?? resolveDefaultHostTransport();
    return {
      health(opts) {
        return transportOf().health(opts);
      },
      diagnostics(opts) {
        return transportOf().diagnostics(opts);
      },
      checkEnvRefs(names, opts) {
        return transportOf().checkEnvRefs(names, opts);
      },
      platformStatus(opts) {
        return transportOf().platformStatus(opts);
      },
      resolveModelSuggestions(draft, opts) {
        return transportOf().resolveModelSuggestions(draft, opts);
      },
      probeMcp(req) {
        return transportOf().probeMcp(req);
      },
      listSessions() {
        return transportOf().listSessions();
      },
      listSessionsForRun(runId) {
        return transportOf().listSessionsForRun(runId);
      },
      async *streamSession(sessionId, opts) {
        if (runId) {
          const modeRows = await dbOf()
            .select({ executionDataPlaneMode: runs.executionDataPlaneMode })
            .from(runs)
            .where(eq(runs.id, runId))
            .limit(1);

          if (!modeRows[0]) {
            throw new MaisterError(
              "PRECONDITION",
              `run ${runId} is missing while streaming an execution session`,
              { details: { reason: "run_missing", runId } },
            );
          }
          yield* streamCanonicalSessionEvents({
            db: dbOf(),
            runId,
            hostSessionId: sessionId,
            lastEventId: opts?.lastEventId,
            signal: opts?.signal,
          });

          return;
        }
        for await (const event of transportOf().streamSession(sessionId, opts)) {
          commandSignals.publishLegacy(event);
          yield event;
        }
      },
      getCommandReceipt(commandId) {
        return transportOf().getCommandReceipt(commandId);
      },
      retireCommand(commandId, request) {
        return transportOf().retireCommand(commandId, request);
      },
      getWorkspace(executionWorkspaceId) {
        return transportOf().getWorkspace(executionWorkspaceId);
      },
    };
  }

  const admin = adminForRun();

  async function forAssignment(
    assignmentOrId: ExecutionAssignment | { id: string },
  ): Promise<BoundClient> {
    const db = dbOf();
    const assignment =
      "runId" in assignmentOrId
        ? assignmentOrId
        : await getAssignmentById(db, assignmentOrId.id);

    if (!assignment) {
      throw new MaisterError(
        "PRECONDITION",
        `execution assignment ${assignmentOrId.id} not found`,
        {
          details: {
            reason: "assignment_missing",
            assignmentId: assignmentOrId.id,
          },
        },
      );
    }

    return bind(
      assignment,
      await hostForAssignment(db, assignment, {
        logger,
        transport: resolveDefaultHostTransport(),
      }),
    );
  }

  async function forRun(
    runId: string,
    opts?: BindRunOptions,
  ): Promise<BoundClient> {
    const db = dbOf();
    const assignment =
      (await getActiveAssignment(db, runId)) ??
      (opts?.teardown ? await getLatestAssignment(db, runId) : null) ??
      (await ensureAssignment(db, runId, opts?.reason ?? "legacy_backfill", {
        logger,
        transport: resolveDefaultHostTransport(),
      }));

    return bind(
      assignment,
      await hostForAssignment(db, assignment, {
        logger,
        transport: resolveDefaultHostTransport(),
      }),
    );
  }

  return {
    get transport() {
      return resolveDefaultHostTransport();
    },
    forAssignment,
    forRun,
    async executionFor(runId, opts) {
      const client = opts?.assignmentId
        ? await forAssignment({ id: opts.assignmentId })
        : await forRun(runId, opts);

      return {
        client,
        admin: adminForRun(
          runId,
          transportForExecutionHost(client.host, resolveDefaultHostTransport()),
        ),
      };
    },
    async inventoryForRun(runId) {
      const previous = await getLatestAssignment(dbOf(), runId);

      return previous
        ? (await forAssignment(previous)).sessionsForRun()
        : admin.listSessionsForRun(runId);
    },
    local() {
      return admin;
    },
  };
}

declare global {
  var __maisterExecutionHosts: ExecutionHosts | undefined;
}

// HMR-safe process singleton over the local-direct transport.
export const executionHosts: ExecutionHosts =
  globalThis.__maisterExecutionHosts ?? createExecutionHosts();

globalThis.__maisterExecutionHosts = executionHosts;

export { asExecutionWorkspaceId };

/** Send a durable reference. The delivering replica loads and authorizes the private payload. */
export async function dispatchProjectOperation(
  transport: ExecutionHostTransport,
  request: ProjectOperationRelay,
): Promise<ExecutionHostReadResult> {
  const method = request.operation;

  if (
    method === "inspectRegistrationSource" &&
    transport.inspectRegistrationSource
  )
    return transport.inspectRegistrationSource({
      ...request,
      operation: method,
    });
  if (method === "disposeProjectCheckout" && transport.disposeProjectCheckout)
    return transport.disposeProjectCheckout({ ...request, operation: method });
  if (method === "runProjectSetup" && transport.runProjectSetup)
    return transport.runProjectSetup({ ...request, operation: method });
  if (method === "probeProjectMcp" && transport.probeProjectMcp)
    return transport.probeProjectMcp({ ...request, operation: method });
  if (method === "persistProjectConfig" && transport.persistProjectConfig)
    return transport.persistProjectConfig({ ...request, operation: method });
  if (method === "pushProjectConfig" && transport.pushProjectConfig)
    return transport.pushProjectConfig({ ...request, operation: method });
  if (method === "manageProjectRemotes" && transport.manageProjectRemotes)
    return transport.manageProjectRemotes({ ...request, operation: method });
  if (
    method === "getProjectOperationReceipt" &&
    transport.getProjectOperationReceipt
  )
    return transport.getProjectOperationReceipt({
      ...request,
      operation: method,
    });
  if (method === "settleProjectOperation" && transport.settleProjectOperation)
    return transport.settleProjectOperation({ ...request, operation: method });
  if (method === "retireProjectOperation" && transport.retireProjectOperation)
    return transport.retireProjectOperation({ ...request, operation: method });
  if (method === "transferProjectWindow" && transport.transferProjectWindow)
    return transport.transferProjectWindow({ ...request, operation: method });
  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "Project delivery is unavailable on the original host",
    { details: { reason: "project_binding_required" } },
  );
}
