import type {
  CommandReceipts,
  ExecutedCommand,
  ReceiptTransition,
} from "./command-receipts";
import type { HostState } from "./host-state";
import type { IsolationMcpFacadeReservation } from "./isolation-mcp-facade-store";
import type { IsolationReservation } from "./isolation-store";
import type { PreparedProtectedSessionCreated } from "./protected-session-created";
import type { RegistryEntry, SessionRegistry } from "./registry";
import type { CommandEnvelope, CommandFence } from "./types";
import type { Logger } from "pino";
import type {
  IsolationApplied,
  IsolationCapability,
  IsolationIntent,
} from "../../runtime/execution-isolation";

import { conversationSafeLogFields } from "./private-log-fields";
import { randomUUID } from "node:crypto";

import pino from "pino";
import { ZodError } from "zod";

import { canonicalCommandJson } from "../../runtime/command-json";
import { isConversationIsolation } from "../../runtime/conversation-session";
import {
  isProtectedAcpSlot,
  parseIsolationIntent,
} from "../../runtime/execution-isolation";
import { IsolationPolicyError } from "../../runtime/isolation-access-policy";
import { GIT_OBJECT_ID } from "../../runtime/wait-head";

import { commandRequestDigest } from "./command-receipts";
import {
  protectedMcpFacadeReservation,
  retireUnstartedProtectedMcpFacade,
} from "./darwin-durable-mcp-facade";
import { terminateSessionProcess } from "./execution-fence";
import { HostRuntimeEventError } from "./host-runtime-errors";
import { workspaceIsolationKey } from "./isolation-store";
import {
  createSessionIsolationReservation,
  holdUnretiredIsolationScope,
  isolationOwnerProof,
  isolationUnavailable,
  retireNoStartIsolationScope,
  verifySessionIsolationCapability,
} from "./protected-isolation-pipeline";
import { sessionHomeRequest } from "./protected-session-home";
import { persistProtectedCreateRejection } from "./protected-create-rejection";
import {
  persistProtectedSessionCreated,
  prepareProtectedSessionCreated,
} from "./protected-session-created";
import {
  UnsettledSessionCreateError,
  UnstartedSessionProcessError,
} from "./session-create-outcome";
import {
  matchesNativeOwner,
  retireExitedSessionProcess,
} from "./session-process-ownership";
import { StartSessionRequestSchema, SupervisorError } from "./types";

export type QualifiedProtectedCreateLaunch = Readonly<{
  intent: IsolationIntent;
  reservation: IsolationReservation;
  mcpFacade?: IsolationMcpFacadeReservation;
  hostSessionId: string;
  signal: AbortSignal;
  assertCurrent: () => void;
  isCapabilityCurrent: () => boolean;
}>;

export type PendingProtectedCreate = Readonly<{
  hostSessionId: string;
  commandId: string;
  fence: Readonly<CommandFence>;
  stop: (options?: Readonly<{ fencedByEpoch?: number }>) => Promise<boolean>;
}>;

export type QualifiedProtectedCreateInput = Readonly<{
  state: HostState;
  receipts: CommandReceipts;
  registry: SessionRegistry;
  envelope: CommandEnvelope;
  qualification: Readonly<{
    intent: IsolationIntent;
    scopedMcp?: true;
    readCurrentCapability: () => IsolationCapability | null;
  }>;
  signal: AbortSignal;
  killGraceMs: number;
  logger?: Logger;
  trackPending?: (pending: PendingProtectedCreate) => () => void;
  launch: (
    admission: QualifiedProtectedCreateLaunch,
  ) => Promise<IsolationApplied>;
  now?: () => Date;
}>;

const defaultLog = pino({ name: "protected-create-admission" });

function unavailable(message: string, cause?: unknown): never {
  return isolationUnavailable(message, cause);
}

export function readOfflineIntent(value: unknown): IsolationIntent {
  try {
    return parseIsolationIntent(value);
  } catch (error) {
    if (!(error instanceof ZodError || error instanceof IsolationPolicyError))
      throw error;

    return unavailable(
      "Protected create requires a valid verified intent",
      error,
    );
  }
}

/** Compose validated offline qualification with the original receipt owner. */
export async function executeQualifiedProtectedCreate(
  input: QualifiedProtectedCreateInput,
): Promise<ExecutedCommand> {
  const { state, receipts, registry, qualification, killGraceMs, launch } =
    input;
  const stopController = new AbortController();
  const signal = AbortSignal.any([input.signal, stopController.signal]);
  const envelope = structuredClone(input.envelope);
  const now = input.now ?? (() => new Date());
  const logger = input.logger ?? defaultLog;
  const { command, fence } = envelope;
  const conversation =
    envelope.payload.purpose === "project_agent_conversation";
  const driver = conversation ? "linux_bwrap" : "darwin_seatbelt";
  const admission = { kind: "producer", outputBindingCount: 0 } as const;
  let native: QualifiedProtectedCreateLaunch | undefined;
  let prepared: PreparedProtectedSessionCreated | undefined;
  let acceptedHere = false;
  let finish: () => void = () => {};
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let untrack: (() => void) | undefined;
  let termination:
    | Readonly<{
        entry: RegistryEntry;
        settled: ReturnType<typeof terminateSessionProcess>;
      }>
    | undefined;

  if (
    command.kind !== "session.create" ||
    !Object.hasOwn(envelope.payload, "isolationIntent")
  )
    return unavailable(
      "Protected admission requires the addressed session.create variant",
    );

  function isCapabilityCurrent(intent: IsolationIntent): boolean {
    const { target, policy } = intent;

    return verifySessionIsolationCapability(
      {
        capability: qualification.readCurrentCapability(),
        hostKey: target.hostKey,
        storeId: target.storeId,
        bootId: target.bootId,
        capabilityDigest: target.capabilityDigest,
        expiresAtMs: Date.parse(intent.expiresAt),
        nowMs: now().getTime(),
        matchProfile: (profile) =>
          profile.workloadClass === "acp_session" &&
          profile.workspace === policy.workspace &&
          profile.network === policy.network &&
          (!qualification.scopedMcp || profile.projectRunMcp === true),
      },
      driver,
    );
  }

  function assertWorkspaceAndCapability(
    intent: IsolationIntent,
    ownExecutionId?: string,
  ) {
    const { target, policy } = intent;
    const address = target.workspace;
    const currentFence = state.getFence(fence.runId);
    const workspace = address && state.getWorkspace(address.id);
    const execution = address && state.getWorkspaceExecutionState(address.id);

    if (
      signal.aborted ||
      Date.parse(intent.expiresAt) <= now().getTime() ||
      target.hostKey !== state.hostKey ||
      target.storeId !== state.storeId ||
      target.bootId !== state.bootId ||
      currentFence?.assignmentId !== fence.assignmentId ||
      currentFence.epoch !== fence.assignmentEpoch ||
      !address ||
      !workspace ||
      workspace.runId !== fence.runId ||
      workspace.releasedAt !== null ||
      execution?.generation !== address.generation ||
      execution.operationClaimId !== null ||
      (conversation &&
        (workspace.kind !== "directory" ||
          workspace.companyId != null ||
          execution.preparationMode !== "emptyDirectory")) ||
      (policy.workspace === "repo_read" &&
        (workspace.kind !== "git_worktree" ||
          workspace.companyId != null ||
          execution.preparationMode !== "readOnlyCheckout" ||
          !GIT_OBJECT_ID.test(
            state.workspacePreparationBaseline(
              address.id,
              address.generation,
            ) ?? "",
          ))) ||
      !isCapabilityCurrent(intent)
    )
      return unavailable(
        "Protected create lost its current capability, assignment, workspace, or deadline",
      );

    const physicalKey = workspaceIsolationKey(workspace.realPath);
    const heldByOther = ownExecutionId
      ? state.isolation.hasOtherWorkspaceHold(physicalKey, ownExecutionId)
      : state.isolation.hasWorkspaceHold(physicalKey);

    if (
      heldByOther ||
      state.hasActiveWorkspaceGitOperation(workspace.realPath, command.id) ||
      state.hasActiveWorkspaceWorkload(physicalKey, {
        realPath: workspace.realPath,
      }) ||
      state.hasActiveSessionProcessForWorkspace(
        workspace.realPath,
        command.id,
      )
    )
      throw new SupervisorError(
        "CONFLICT",
        "Another isolated scope, session, or workspace workload already owns this physical workspace",
        { details: { reason: "workspace_in_use" } },
      );

    return { address, workspace };
  }

  function beforeAdmission(): void {
    const { isolationIntent, ...createPayload } = envelope.payload;
    const intent = readOfflineIntent(isolationIntent);
    const request = StartSessionRequestSchema.safeParse(createPayload);
    const { owner, target, policy } = intent;

    const servers = request.success ? (request.data.mcpServers ?? []) : [];
    const facadeServers = servers.filter(
      (server) => server.platformOrigin === "maister_facade",
    );
    const httpServers = servers.filter(
      (server) => server.platformOrigin !== "maister_facade",
    );
    const validHttpServers =
      httpServers.length === 0 ||
      (policy.network === "allowlist" &&
        httpServers.every((server) => {
          if (
            server.transport !== "http" ||
            server.platformOrigin !== undefined ||
            server.command !== undefined ||
            server.args !== undefined ||
            server.distribution !== undefined ||
            server.headers !== undefined ||
            server.env !== undefined ||
            server.bearerTokenEnv !== undefined ||
            typeof server.url !== "string" ||
            !URL.canParse(server.url)
          )
            return false;
          const parsed = new URL(server.url);

          return (
            parsed.protocol === "https:" &&
            parsed.username === "" &&
            parsed.password === "" &&
            parsed.hash === ""
          );
        }));
    const facade = facadeServers[0];
    const facadeToolset = facade?.env?.MAISTER_MCP_TOOLSET;
    const validFacade =
      request.success &&
      Boolean(
        facade &&
        facadeServers.length === 1 &&
        policy.mcpIds.length === 1 &&
        policy.mcpIds[0] === "maister" &&
        ((facadeToolset === "project-run" && policy.workspace === "worktree") ||
          (facadeToolset === "flow-node" &&
            policy.workspace === "worktree" &&
            request.data.nodeAttemptId !== undefined &&
            facade.env?.MAISTER_ASK_HUMAN_ORIGIN === "flow-node" &&
            facade.env?.MAISTER_SCOPED_ASK_VERSION === "2") ||
          (facadeToolset === "company" &&
            policy.workspace === "none" &&
            request.data.agentKind === "operational" &&
            request.data.readOnlySession === true)),
      );
    const validNetwork =
      (policy.network === "none" &&
        policy.serviceIds.length === 0 &&
        policy.destinationIds.length === 0) ||
      (policy.network === "allowlist" &&
        (policy.serviceIds.length > 0 || policy.destinationIds.length > 0));

    if (
      !request.success ||
      envelope.target !== undefined ||
      envelope.requestVersion !== undefined ||
      owner.kind !== "acp_session" ||
      owner.commandId !== command.id ||
      owner.runId !== fence.runId ||
      owner.assignmentId !== fence.assignmentId ||
      owner.assignmentEpoch !== fence.assignmentEpoch ||
      target.hostKey !== fence.hostKey ||
      target.workspace?.id !== request.data.executionWorkspaceId ||
      !isProtectedAcpSlot(owner.slot) ||
      owner.slot !== (request.data.sessionName ?? "default") ||
      (conversation
        ? !isConversationIsolation(intent)
        : request.data.executor.agent !== "codex" ||
          (request.data.runner !== undefined &&
            request.data.runner.adapter !== "codex")) ||
      Boolean(request.data.outputObjects?.length) ||
      (policy.workspace === "repo_read" &&
        (request.data.agentKind !== "operational" ||
          request.data.readOnlySession !== true)) ||
      !validHttpServers ||
      (qualification.scopedMcp
        ? !validFacade
        : Boolean(facadeServers.length || policy.mcpIds.length)) ||
      !validNetwork ||
      [
        policy.toolIds,
        policy.readOnlyRootIds,
        policy.writableRootIds,
        policy.hardLimits,
      ].some((grants) => grants.length > 0) ||
      canonicalCommandJson(intent) !==
        canonicalCommandJson(qualification.intent)
    )
      return unavailable(
        "Protected create differs from its verified offline qualification",
      );

    const { address, workspace } = assertWorkspaceAndCapability(intent);

    if (
      request.data.resumeSessionId !== undefined &&
      !state.protectedSessionHomes.findResume(
        sessionHomeRequest(intent, request.data),
        request.data.resumeSessionId,
      )
    )
      unavailable(
        "Protected resume requires the original confirmed checkpoint",
      );
    const reservation = createSessionIsolationReservation(
      {
        owner: {
          kind: "acp_session",
          commandId: command.id,
          slot: owner.slot,
          runId: fence.runId,
          assignmentId: fence.assignmentId,
          epoch: fence.assignmentEpoch,
        },
        capabilityDigest: target.capabilityDigest,
        policyDigest: intent.policyDigest,
        authorityDigest: intent.authorityDigest,
        requestDigest: commandRequestDigest(envelope, null),
        workspace: {
          handle: address.id,
          generation: address.generation,
        },
        physical: {
          key: workspaceIsolationKey(workspace.realPath),
          generation: address.generation,
        },
        nextRetryAt: now().toISOString(),
      },
      driver,
    );
    const assertCurrent = (): void => {
      const { workspace: currentWorkspace } = assertWorkspaceAndCapability(
        intent,
        reservation.executionId,
      );
      const receipt = state.getReceipt(command.id);
      const scope = state.isolation.getCommand(command.id);

      if (
        scope?.execution_id !== reservation.executionId ||
        (scope.phase !== "pending" && scope.phase !== "registered") ||
        scope.physical_key !==
          workspaceIsolationKey(currentWorkspace.realPath) ||
        receipt?.phase !== "accepted" ||
        receipt.requestDigest !== reservation.requestDigest
      )
        return unavailable(
          "Protected create no longer owns its accepted receipt and physical scope",
        );
    };

    const hostSessionId = randomUUID();

    native = {
      intent,
      reservation,
      ...(qualification.scopedMcp && {
        mcpFacade: protectedMcpFacadeReservation({
          parentExecutionId: reservation.executionId,
          authorityDigest: intent.authorityDigest,
          hostSessionId,
          expiresAt: intent.expiresAt,
        }),
      }),
      hostSessionId,
      signal,
      assertCurrent,
      isCapabilityCurrent: () => isCapabilityCurrent(intent),
    };
  }

  function currentNative(): QualifiedProtectedCreateLaunch {
    if (!native)
      throw new HostRuntimeEventError(
        "command_invariant_conflict",
        "Protected create has no fresh accepted admission",
      );

    return native;
  }

  function holdUncertainOwner(current: QualifiedProtectedCreateLaunch): void {
    holdUnretiredIsolationScope(
      state,
      isolationOwnerProof(current.reservation),
      { commandId: command.id, nextRetryAt: now().toISOString() },
    );
  }

  function trackPending(
    current: QualifiedProtectedCreateLaunch,
  ): (() => void) | undefined {
    return input.trackPending?.({
      hostSessionId: current.hostSessionId,
      commandId: command.id,
      fence: Object.freeze({ ...fence }),
      async stop(options) {
        const receipt = state.getReceipt(command.id);
        const scope = state.isolation.getCommand(command.id);
        const currentFence = state.getFence(fence.runId);
        const expectedEpoch = options?.fencedByEpoch ?? fence.assignmentEpoch;

        if (
          expectedEpoch < fence.assignmentEpoch ||
          !currentFence ||
          currentFence.epoch !== expectedEpoch ||
          (expectedEpoch === fence.assignmentEpoch &&
            currentFence.assignmentId !== fence.assignmentId)
        )
          throw new SupervisorError(
            "FENCED",
            "The protected create no longer owns this assignment",
            { details: { reason: "assignment_fenced" } },
          );
        if (
          receipt?.phase === "rejected" &&
          receipt.requestDigest === current.reservation.requestDigest &&
          scope?.execution_id === current.reservation.executionId &&
          scope.phase === "retired"
        )
          return true;
        if (
          receipt?.phase !== "accepted" ||
          receipt.requestDigest !== current.reservation.requestDigest ||
          scope?.execution_id !== current.reservation.executionId
        )
          return false;
        stopController.abort(
          new SupervisorError(
            "PRECONDITION",
            "Stop cancelled the protected create",
            { details: { reason: "isolation_unavailable" } },
          ),
        );
        const reachedTerminal = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), killGraceMs);

          void finished.then(() => {
            clearTimeout(timer);
            resolve(true);
          });
        });

        return (
          reachedTerminal &&
          state.isolation.get(current.reservation.executionId)?.phase ===
            "retired" &&
          state.getReceipt(command.id)?.phase === "rejected"
        );
      },
    });
  }

  function nativeEntry(
    current: QualifiedProtectedCreateLaunch,
    retained: RegistryEntry | null = null,
  ): RegistryEntry | null {
    const entry = registry.get(current.hostSessionId) ?? retained;
    const scope = state.isolation.getCommand(command.id);
    const obligation = state
      .sessionProcessesForRun(fence.runId)
      .find(({ commandId }) => commandId === command.id);

    if (
      !entry ||
      entry.record.sessionId !== current.hostSessionId ||
      scope?.execution_id !== current.reservation.executionId ||
      !obligation ||
      entry.child.pid !== obligation.processGroup ||
      entry.record.pid !== obligation.processGroup ||
      !matchesNativeOwner(state, scope, obligation, entry)
    )
      return null;

    return entry;
  }

  function stopNativeEntry(
    entry: RegistryEntry,
  ): ReturnType<typeof terminateSessionProcess> {
    if (termination?.entry === entry) return termination.settled;
    if (registry.get(entry.record.sessionId) === entry)
      registry.markIntentionalShutdown(entry.record.sessionId, "intentional");
    const settled = terminateSessionProcess(entry, killGraceMs, logger).catch(
      (error: unknown) => {
        logger.warn(
          conversationSafeLogFields(envelope.payload.purpose, {
            commandId: command.id,
            sessionId: entry.record.sessionId,
            cause: error instanceof Error ? error.name : typeof error,
          }),
          "protected-create-retirement-unconfirmed",
        );

        return "process_exit" as const;
      },
    );

    termination = { entry, settled };

    return settled;
  }

  async function failCreate(error: unknown): Promise<never> {
    const current = currentNative();
    const original =
      error instanceof UnsettledSessionCreateError &&
      error.details?.runId === fence.runId &&
      error.details.sessionId === current.hostSessionId
        ? error
        : null;
    const scope = state.isolation.getCommand(command.id);

    if (
      error instanceof UnstartedSessionProcessError &&
      scope?.registered_at === null &&
      scope.phase !== "retired"
    ) {
      const proof = isolationOwnerProof(current.reservation);

      if (current.mcpFacade)
        retireUnstartedProtectedMcpFacade(state, current.mcpFacade);
      retireNoStartIsolationScope(state, proof, {
        ...proof,
        kind: "no_start",
        source: "session_create_no_process",
      });
    }
    const entry = nativeEntry(current, original?.retainedSession);
    let stage = original?.details?.stage ?? "process_exit";

    if (entry && (!original || !entry.child.killed || termination)) {
      const stopped = await stopNativeEntry(entry);

      if (!original && stopped !== "confirmed") stage = stopped;
    }
    const retired = state.isolation.getCommand(command.id);

    if (
      retired?.phase === "retired" &&
      (retired.registered_at === null ||
        (entry
          ? entry.record.terminalPublished &&
            retireExitedSessionProcess(state, entry)
          : error instanceof SupervisorError &&
            error.details?.sessionCreateQuiescence?.process === "terminated"))
    ) {
      if (
        error instanceof SupervisorError &&
        !(error instanceof UnsettledSessionCreateError)
      )
        throw error;

      return unavailable(
        "Protected create ended before application and its original scope was retired",
        error,
      );
    }
    try {
      holdUncertainOwner(current);
    } catch (holdError) {
      if (state.runtimeStorageAvailable()) throw holdError;
      // The original committed reservation still guards this workspace. Keep
      // the native retirement observer attached even if this write is blocked.
      logger.warn(
        conversationSafeLogFields(envelope.payload.purpose, {
          commandId: command.id,
          cause: holdError instanceof Error ? holdError.name : typeof holdError,
        }),
        "protected-create-hold-write-unavailable",
      );
    }
    if (original?.retainedSession === entry) throw original;
    throw new UnsettledSessionCreateError({
      runId: fence.runId,
      sessionId: current.hostSessionId,
      stage,
      killGraceMs,
      cause: error,
      retainedSession: entry,
    });
  }

  function persistReceipt(transition: ReceiptTransition): void {
    const { row } = transition;

    if (row.phase === "accepted") {
      if (!acceptedHere) {
        const current = currentNative();

        state.putReceipt(
          row,
          transition.admission,
          current.reservation,
          current.mcpFacade,
        );
        acceptedHere = true;
      } else {
        if (
          state.isolation.getCommand(command.id)?.execution_id !==
          currentNative().reservation.executionId
        )
          throw new HostRuntimeEventError(
            "command_invariant_conflict",
            "Protected create lost its accepted receipt owner",
          );
        state.updateAcceptedReceipt(row);
      }

      return;
    }
    if (row.phase === "rejected") {
      persistProtectedCreateRejection(state, row);

      return;
    }
    const current = currentNative();

    current.assertCurrent();
    if (!prepared)
      throw new HostRuntimeEventError(
        "command_invariant_conflict",
        "Protected create has no prepared application",
      );
    persistProtectedSessionCreated(state, transition, prepared);
  }

  const execution = receipts.execute({
    envelope,
    receiptVersion: 2,
    admission,
    beforeAdmission,
    persistReceipt,
    onCompletionFailure: failCreate,
    async run() {
      const current = currentNative();
      const onAbort = (): void => {
        try {
          const entry = nativeEntry(current);

          if (entry) void stopNativeEntry(entry);
        } catch (error) {
          logger.warn(
            conversationSafeLogFields(envelope.payload.purpose, {
              commandId: command.id,
              cause: error instanceof Error ? error.name : typeof error,
            }),
            "protected-create-abort-owner-unavailable",
          );
        }
      };

      try {
        try {
          current.assertCurrent();
        } catch (error) {
          if (!(error instanceof SupervisorError)) throw error;
          throw new UnstartedSessionProcessError(error);
        }
        current.signal.addEventListener("abort", onAbort, { once: true });
        untrack = trackPending(current);
        const applied = await launch(current);

        current.assertCurrent();
        if (applied.hostSessionId !== current.hostSessionId)
          throw new HostRuntimeEventError(
            "command_invariant_conflict",
            "Protected launch changed its admitted host session",
          );
        prepared = prepareProtectedSessionCreated(
          state,
          registry,
          envelope,
          applied,
          now().toISOString(),
        );

        return { status: 201, body: prepared.result };
      } catch (error) {
        return await failCreate(error);
      } finally {
        current.signal.removeEventListener("abort", onAbort);
      }
    },
  });

  try {
    return await execution;
  } finally {
    finish();
    untrack?.();
  }
}
