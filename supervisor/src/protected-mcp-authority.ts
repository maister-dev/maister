import type { IsolationIntent } from "../../runtime/execution-isolation";
import type { CommandReceiptRow, HostState, WorkspaceRow } from "./host-state";
import type {
  IsolationProcessScope,
  IsolationReservation,
} from "./isolation-store";
import type { McpServerInput, StartSessionRequest } from "./types";

import { isAbsolute } from "node:path";

import { canonicalCommandJson } from "../../runtime/command-json";
import { parseIsolationIntent } from "../../runtime/execution-isolation";

import { ProtectedSessionCreateResultSchema } from "./runtime-events";
import { SupervisorError } from "./types";
import { resolveNativeFacade } from "./workspace-session-inputs";

type Binding = Readonly<
  | {
      kind: "project";
      repositoryId: string;
      grantRevision: string;
      sourceRevision: string;
    }
  | {
      kind: "company";
      companyId: string;
      grantRevision: number;
      digest: string;
    }
>;

/** Issued by the host's trusted grant resolver, never from a workload descriptor. */
export type ProtectedMcpGrant = Readonly<{
  executionId: string;
  authorityDigest: string;
  hostSessionId: string;
  stepId: string;
  nodeAttemptId?: string;
  mcpId: string;
  binding: Binding;
  webOrigin: string;
  facade: McpServerInput;
  /** Revalidate the approved Run, node attempt and grant, independently of the tool call. */
  isCurrent: () => boolean;
}>;

type AuthorityState = Pick<
  HostState,
  | "hostKey"
  | "storeId"
  | "bootId"
  | "getActiveCompanyBinding"
  | "boundRepository"
> &
  Readonly<{
    getFence: (
      runId: string,
    ) =>
      | Pick<
          NonNullable<ReturnType<HostState["getFence"]>>,
          "assignmentId" | "epoch"
        >
      | null
      | undefined;
    getWorkspace: (
      id: string,
    ) =>
      | Pick<
          WorkspaceRow,
          "runId" | "releasedAt" | "realPath" | "companyId" | "projectSlug"
        >
      | null
      | undefined;
    getWorkspaceExecutionState: (
      id: string,
    ) =>
      | Pick<
          NonNullable<ReturnType<HostState["getWorkspaceExecutionState"]>>,
          "inputDigest" | "materializationDigest" | "generation"
        >
      | null
      | undefined;
    getReceipt: (
      id: string,
    ) =>
      | Pick<
          CommandReceiptRow,
          "requestDigest" | "hostSessionId" | "phase" | "body"
        >
      | null
      | undefined;
    isolation: Readonly<{
      get: (
        id: string,
      ) => Pick<
        IsolationProcessScope,
        | "phase"
        | "command_id"
        | "authority_digest"
        | "request_digest"
        | "native_scope_key"
      > | null;
    }>;
  }>;

const verifiedAuthority = Symbol("verified protected MCP authority");

export type ProtectedMcpAuthority = Readonly<{
  [verifiedAuthority]: true;
  reservation: IsolationReservation;
  intent: IsolationIntent;
  hostSessionId: string;
  facade: Readonly<{
    name: string;
    command: string;
    args: readonly string[];
    env: Readonly<Record<string, string>>;
  }>;
  isOwnerCurrent: () => boolean;
  isRegisteredScope: (scopeKey: string) => boolean;
  canCallTools: () => boolean;
}>;

export function protectedMcpUnavailable(): SupervisorError {
  return new SupervisorError(
    "PRECONDITION",
    "Protected MCP authority is unavailable",
    {
      details: { reason: "isolation_unavailable", field: "mcp_owner" },
    },
  );
}

export function resolveProtectedMcpAuthority(
  input: Readonly<{
    state: AuthorityState;
    request: StartSessionRequest;
    reservation: IsolationReservation;
    intent: IsolationIntent;
    hostSessionId: string;
    grant: ProtectedMcpGrant;
    installedFacade: Readonly<{ command: string; entry: string }>;
  }>,
): ProtectedMcpAuthority {
  const { state, request, grant, hostSessionId, installedFacade } = input;
  const reservation = structuredClone(input.reservation);
  const intent = parseIsolationIntent(input.intent);
  const requested = request.mcpServers?.[0];
  const { target, owner } = intent;
  const accepted = reservation.owner;
  const toolset = requested?.env?.MAISTER_MCP_TOOLSET;
  const binding = structuredClone(grant.binding);
  const initialWorkspace =
    target.workspace && state.getWorkspace(target.workspace.id);

  if (
    !isAbsolute(installedFacade.command) ||
    !isAbsolute(installedFacade.entry) ||
    owner.kind !== "acp_session" ||
    accepted.kind !== "acp_session" ||
    !("commandId" in accepted) ||
    owner.commandId !== accepted.commandId ||
    owner.runId !== accepted.runId ||
    owner.assignmentId !== accepted.assignmentId ||
    owner.assignmentEpoch !== accepted.epoch ||
    owner.slot !== (accepted.slot ?? "default") ||
    owner.slot !== (request.sessionName ?? "default") ||
    !target.workspace ||
    target.workspace.id !== request.executionWorkspaceId ||
    target.workspace.id !== reservation.workspace?.handle ||
    target.workspace.generation !== reservation.workspace.generation ||
    reservation.driver !== "darwin_seatbelt" ||
    intent.target.capabilityDigest !== reservation.capabilityDigest ||
    intent.policyDigest !== reservation.policyDigest ||
    grant.authorityDigest !== intent.authorityDigest ||
    grant.authorityDigest !== reservation.authorityDigest ||
    grant.executionId !== reservation.executionId ||
    grant.hostSessionId !== hostSessionId ||
    grant.stepId !== request.stepId ||
    grant.nodeAttemptId !== request.nodeAttemptId ||
    intent.policy.mcpIds.length !== 1 ||
    intent.policy.mcpIds[0] !== grant.mcpId ||
    request.mcpServers?.length !== 1 ||
    requested?.name !== "maister" ||
    requested.platformOrigin !== "maister_facade" ||
    requested.command !== undefined ||
    requested.args !== undefined ||
    requested.distribution !== undefined ||
    requested.url !== undefined ||
    requested.headers !== undefined ||
    requested.bearerTokenEnv !== undefined ||
    (binding.kind === "company"
      ? toolset !== "company"
      : ![
          "project-run",
          "flow-node",
          "vault",
          "product-flow",
          "product-artifact",
        ].includes(toolset ?? "")) ||
    canonicalCommandJson(requested) !== canonicalCommandJson(grant.facade) ||
    !initialWorkspace
  )
    throw protectedMcpUnavailable();

  const address = target.workspace;
  const workspaceSnapshot = state.getWorkspaceExecutionState(address.id);
  const session = owner;
  const assertGrantCurrent = grant.isCurrent;

  function isOwnerCurrent(): boolean {
    const workspace = state.getWorkspace(address.id);
    const fence = state.getFence(session.runId);
    const scope = state.isolation.get(reservation.executionId);
    const receipt = state.getReceipt(session.commandId);
    const workspaceState = state.getWorkspaceExecutionState(address.id);
    const companyBinding =
      binding.kind === "company"
        ? state.getActiveCompanyBinding(binding.companyId)
        : undefined;

    return Boolean(
      Date.parse(intent.expiresAt) > Date.now() &&
      state.hostKey === target.hostKey &&
      state.storeId === target.storeId &&
      state.bootId === target.bootId &&
      workspace?.runId === session.runId &&
      workspace.releasedAt === null &&
      workspace.realPath === initialWorkspace?.realPath &&
      workspaceState?.inputDigest &&
      workspaceState.inputDigest === workspaceSnapshot?.inputDigest &&
      workspaceState.materializationDigest &&
      workspaceState.materializationDigest ===
        workspaceSnapshot?.materializationDigest &&
      workspaceState.generation === address.generation &&
      fence?.assignmentId === session.assignmentId &&
      fence.epoch === session.assignmentEpoch &&
      scope &&
      (scope.phase === "pending" ||
        scope.phase === "registered" ||
        scope.phase === "applied") &&
      scope.command_id === session.commandId &&
      scope.authority_digest === intent.authorityDigest &&
      scope.request_digest === reservation.requestDigest &&
      receipt?.requestDigest === reservation.requestDigest &&
      (receipt.phase === "accepted" || receipt.phase === "completed") &&
      (receipt.hostSessionId === null ||
        receipt.hostSessionId === hostSessionId) &&
      assertGrantCurrent() &&
      (binding.kind === "company"
        ? workspace.companyId === binding.companyId &&
          companyBinding?.revision === binding.grantRevision &&
          companyBinding?.digest === binding.digest
        : workspace.companyId == null &&
          workspace.projectSlug === binding.repositoryId &&
          state.boundRepository(
            binding.repositoryId,
            binding.grantRevision,
            binding.sourceRevision,
          ) !== undefined),
    );
  }
  if (!isOwnerCurrent()) throw protectedMcpUnavailable();
  const facade = resolveNativeFacade(requested, grant.webOrigin, () => ({
    command: installedFacade.command,
    args: [installedFacade.entry, "--stdio"],
  }));

  if (!facade.command || !facade.args || !facade.env)
    throw protectedMcpUnavailable();

  return Object.freeze({
    [verifiedAuthority]: true as const,
    reservation,
    intent,
    hostSessionId,
    facade: Object.freeze({
      ...facade,
      command: facade.command,
      args: Object.freeze([...facade.args]),
      env: Object.freeze({ ...facade.env }),
    }),
    isOwnerCurrent,
    isRegisteredScope: (scopeKey: string) => {
      const scope = state.isolation.get(reservation.executionId);

      return (
        isOwnerCurrent() &&
        (scope?.phase === "registered" || scope?.phase === "applied") &&
        scope.native_scope_key === scopeKey
      );
    },
    canCallTools: () => {
      if (
        !isOwnerCurrent() ||
        state.isolation.get(reservation.executionId)?.phase !== "applied"
      )
        return false;
      const receipt = state.getReceipt(session.commandId);

      if (receipt?.phase !== "completed") return false;
      const application = ProtectedSessionCreateResultSchema.safeParse(
        receipt.body,
      );

      if (!application.success) return false;
      const result = application.data;
      const evidence = result.isolationApplied;

      return (
        result.sessionId === hostSessionId &&
        evidence.hostSessionId === hostSessionId &&
        evidence.executionId === reservation.executionId &&
        evidence.driver === reservation.driver &&
        evidence.authorityDigest === intent.authorityDigest &&
        evidence.policyDigest === intent.policyDigest &&
        canonicalCommandJson(evidence.owner) ===
          canonicalCommandJson(intent.owner) &&
        canonicalCommandJson(evidence.target) ===
          canonicalCommandJson(intent.target)
      );
    },
  });
}
