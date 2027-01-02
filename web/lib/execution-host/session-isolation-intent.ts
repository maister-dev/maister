import "server-only";

import type { StoredIsolationDecision } from "@/lib/db/isolation-storage-types";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type {
  IsolationIntent,
  IsolationTarget,
} from "../../../runtime/execution-isolation";
import type { CreateSessionPayload } from "./contracts";
import type { SessionCreateOwner } from "./create-owner-contract";
import type { CommandEnvelope, CommandFence } from "./types";

import {
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import {
  matchesCompanyFacade,
  matchesDeclaredHttpMcpServer,
  matchesFlowNodeAskFacade,
  matchesProjectRunFacade,
} from "@/lib/execution-isolation/project-facade";
import { BOUND_PACKAGE_SLOT_PATTERN } from "@/lib/execution-isolation/flow-authority";

import { canonicalCommandJson } from "../../../runtime/command-json";
import {
  CONVERSATION_PROVIDER_DESTINATION,
  ConversationSessionSchema,
  isConversationIsolation,
} from "../../../runtime/conversation-session";
import { parseIsolationIntent } from "../../../runtime/execution-isolation";

import { createIntentError } from "./create-intent-contract";
import { isolationCreateUnavailable } from "./session-isolation-predecessor";

export type OfflineAdmission = Readonly<{
  webOrigin?: string;
  agentId?: string;
  companyId?: string;
  allowedEgress?: Readonly<{
    serviceIds?: readonly string[];
    destinationIds?: readonly string[];
    httpMcpOrigins?: readonly string[];
  }>;
  source:
    | { kind: "agent"; operational?: "none" | "repo_read" | "worktree" }
    | {
        kind: "project_agent_conversation";
        conversationId: string;
        turnRunId: string;
      }
    | { kind: "flow"; stepId: string };
  slot: StoredIsolationDecision;
  runner: RunnerSnapshot;
  target: IsolationTarget;
  authorityDigest: string;
  fence: CommandFence;
  operationalResume?: Readonly<{
    acpSessionId: string;
  }>;
  requireResumeSessionId?: boolean;
  taskResumeSessionId?: string;
}>;

export function assertOfflineCreateOwner(
  source: OfflineAdmission["source"],
  owner: SessionCreateOwner,
): void {
  if (source.kind === "project_agent_conversation") {
    if (
      owner.variant !== source.kind ||
      owner.turnRunId !== source.turnRunId ||
      owner.conversationId !== source.conversationId ||
      owner.promptOrdinal !== 0
    )
      isolationCreateUnavailable();

    return;
  }
  if (owner.variant !== (source.kind === "agent" ? "agent" : "node"))
    isolationCreateUnavailable();
}

type SessionIntentInput = OfflineAdmission &
  Readonly<{
    owner: SessionCreateOwner;
    commandId: string;
    issuedAt: Date;
    request: CreateSessionPayload;
  }>;

function conversationIntent(input: SessionIntentInput): IsolationIntent {
  const { slot, source, fence, target, authorityDigest, request } = input;
  // A replay already carries the prior intent. The caller compares it with
  // this independently reconstructed intent before contacting the host.
  const { isolationIntent: _prior, ...payload } = request;
  const parsed = ConversationSessionSchema.safeParse(payload);

  if (
    !parsed.success ||
    parsed.data.stepId !== "agent" ||
    source.kind !== "project_agent_conversation" ||
    source.turnRunId !== fence.runId ||
    !slot.required ||
    slot.runnerId !== parsed.data.runner.runnerId ||
    slot.sourceRevisions.authorityDigest !== authorityDigest ||
    target.hostKey !== fence.hostKey ||
    target.workspace?.id !== parsed.data.executionWorkspaceId ||
    !input.allowedEgress?.destinationIds?.includes(
      CONVERSATION_PROVIDER_DESTINATION,
    ) ||
    canonicalCommandJson(parsed.data.runner) !==
      canonicalCommandJson(runnerSupervisorInput({ snapshot: input.runner })) ||
    canonicalCommandJson(parsed.data.executor) !==
      canonicalCommandJson(runnerExecutorInput(input.runner))
  )
    isolationCreateUnavailable();
  const intent = createIsolationIntent(input);

  if (!isConversationIsolation(intent)) isolationCreateUnavailable();

  return intent;
}

export function buildOfflineSessionIntent(
  input: SessionIntentInput,
): IsolationIntent {
  const { request, slot, authorityDigest, target, fence } = input;
  const { policy } = slot;

  assertOfflineCreateOwner(input.source, input.owner);
  if (input.source.kind === "project_agent_conversation")
    return conversationIntent(input);
  if (request.purpose !== undefined) isolationCreateUnavailable();
  const operational =
    input.source.kind === "agent" ? input.source.operational : undefined;
  const requiresReadOnly =
    operational === "none" || operational === "repo_read";

  if (
    input.taskResumeSessionId &&
    request.resumeSessionId !== input.taskResumeSessionId
  )
    isolationCreateUnavailable();
  if (
    operational &&
    (request.agentKind !== "operational" ||
      request.stepId !== "agent" ||
      (input.requireResumeSessionId &&
        (!input.operationalResume ||
          request.resumeSessionId !== input.operationalResume.acpSessionId)) ||
      (request.resumeSessionId !== undefined &&
        (!input.operationalResume ||
          !request.resumeSessionId ||
          request.resumeSessionId !== input.operationalResume.acpSessionId)))
  )
    isolationCreateUnavailable();
  const { runner, executor, adapterLaunch } = request;
  const {
    capabilityProfileObjectId: profile,
    capabilityInstructionsObjectId: instructions,
  } = request;

  const servers = request.mcpServers ?? [];
  const facadeServers = servers.filter(
    (server) => server.platformOrigin === "maister_facade",
  );
  const otherServers = servers.filter(
    (server) => server.platformOrigin !== "maister_facade",
  );

  if (policy.network === "none") {
    if (
      otherServers.length > 0 ||
      policy.destinationIds.length > 0 ||
      policy.serviceIds.length > 0
    )
      isolationCreateUnavailable();
  } else if (policy.network === "allowlist") {
    const allowedServices = new Set(input.allowedEgress?.serviceIds ?? []);
    const allowedDestinations = new Set(
      input.allowedEgress?.destinationIds ?? [],
    );
    const allowedHttpOrigins = input.allowedEgress?.httpMcpOrigins ?? [];

    if (
      !input.allowedEgress ||
      (policy.serviceIds.length === 0 && policy.destinationIds.length === 0) ||
      policy.serviceIds.some((id) => !allowedServices.has(id)) ||
      policy.destinationIds.some((id) => !allowedDestinations.has(id)) ||
      (otherServers.length > 0 &&
        (!allowedHttpOrigins.length ||
          otherServers.some(
            (server) =>
              !matchesDeclaredHttpMcpServer(server, allowedHttpOrigins),
          )))
    )
      isolationCreateUnavailable();
  } else {
    isolationCreateUnavailable();
  }
  if (policy.mcpIds.length) {
    if (policy.mcpIds.length !== 1 || policy.mcpIds[0] !== "maister")
      isolationCreateUnavailable();
    if (input.source.kind === "agent" && !operational) {
      if (!matchesProjectRunFacade(facadeServers, input.webOrigin))
        isolationCreateUnavailable();
    } else if (
      input.source.kind === "agent" &&
      operational === "none" &&
      input.companyId
    ) {
      if (!matchesCompanyFacade(facadeServers, input.webOrigin))
        isolationCreateUnavailable();
    } else if (input.source.kind === "flow") {
      if (
        request.stepId === "agent" ||
        !matchesFlowNodeAskFacade(facadeServers, input.webOrigin)
      )
        isolationCreateUnavailable();
    } else {
      isolationCreateUnavailable();
    }
  } else if (facadeServers.length > 0) {
    isolationCreateUnavailable();
  }
  if (input.source.kind === "flow") {
    const supplied = profile !== undefined || instructions !== undefined;

    if (
      input.owner.variant !== "node" ||
      request.nodeAttemptId !== input.owner.nodeAttemptId ||
      request.stepId !== input.source.stepId ||
      (supplied && (!profile || !instructions || profile === instructions))
    )
      isolationCreateUnavailable();
  } else if (
    request.nodeAttemptId !== undefined ||
    profile !== undefined ||
    instructions !== undefined
  ) {
    isolationCreateUnavailable();
  }
  const validSlotName =
    slot.slot === "default" ||
    (input.source.kind === "flow" &&
      BOUND_PACKAGE_SLOT_PATTERN.test(slot.slot));

  if (
    !slot.required ||
    !validSlotName ||
    slot.slot !== request.sessionName ||
    !runner ||
    runner.runnerId !== slot.runnerId ||
    runner.adapter !== "codex" ||
    canonicalCommandJson(runner) !==
      canonicalCommandJson(runnerSupervisorInput({ snapshot: input.runner })) ||
    canonicalCommandJson(executor) !==
      canonicalCommandJson(runnerExecutorInput(input.runner)) ||
    runner.capabilityAgent !== "codex" ||
    runner.provider.kind !== "openai" ||
    Object.keys(runner.provider).length !== 1 ||
    runner.permissionPolicy !== "default" ||
    executor.agent !== "codex" ||
    executor.model !== runner.model ||
    [runner.env, executor.env, adapterLaunch?.env].some(
      (env) => Object.keys(env ?? {}).length > 0,
    ) ||
    adapterLaunch?.preArgs?.length ||
    adapterLaunch?.postArgs?.length ||
    request.autoApprovePermissions ||
    Boolean(request.readOnlySession) !== requiresReadOnly ||
    request.hooksConfig ||
    request.enforcementProfile ||
    request.outputObjects?.length ||
    request.packageSkillView ||
    request.addressedPackageSkills?.length ||
    target.hostKey !== fence.hostKey ||
    target.workspace?.id !== request.executionWorkspaceId ||
    authorityDigest !== slot.sourceRevisions.authorityDigest ||
    policy.workspace !== (operational ?? "worktree") ||
    [
      policy.toolIds,
      policy.readOnlyRootIds,
      policy.writableRootIds,
      policy.hardLimits,
    ].some((items) => items.length)
  )
    isolationCreateUnavailable();

  return createIsolationIntent(input);
}

function createIsolationIntent(input: SessionIntentInput): IsolationIntent {
  const { slot, issuedAt, authorityDigest, target, fence } = input;
  const { policy, policyDigest } = slot;

  return parseIsolationIntent({
    version: 1,
    policy,
    policyDigest,
    authorityDigest,
    target,
    owner: {
      kind: "acp_session",
      commandId: input.commandId,
      slot: slot.slot,
      runId: fence.runId,
      assignmentId: fence.assignmentId,
      assignmentEpoch: fence.assignmentEpoch,
    },
    expiresAt: new Date(
      issuedAt.getTime() + policy.limits.timeoutMs,
    ).toISOString(),
  });
}

/** Two first admissions may independently mint command IDs. Only the elected
 * ID and issue time may vary. Never extend the winner's original deadline. */
export function assertSameProtectedCreate(
  winner: CommandEnvelope<CreateSessionPayload>,
  candidate: CreateSessionPayload,
  issuedAt: Date,
): void {
  const proposed = candidate.isolationIntent;

  if (
    !proposed ||
    !winner.payload.isolationIntent ||
    proposed.owner.kind !== "acp_session"
  )
    throw createIntentError("create_isolation_conflict");
  const normalized = {
    ...candidate,
    isolationIntent: {
      ...proposed,
      owner: { ...proposed.owner, commandId: winner.command.id },
      expiresAt: new Date(
        Date.parse(winner.command.issuedAt) +
          (Date.parse(proposed.expiresAt) - issuedAt.getTime()),
      ).toISOString(),
    },
  };

  if (
    canonicalCommandJson(JSON.parse(JSON.stringify(normalized))) !==
    canonicalCommandJson(winner.payload)
  )
    throw createIntentError("create_isolation_conflict");
}
