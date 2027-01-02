import "server-only";

import type { UnsupportedAcpMessage } from "../../../../runtime/unsupported-acp-message";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { AgentPreparationOwner } from "@/lib/agents/preparation-workspace";
import type { RawNodeOutputPayload } from "@/lib/flows/graph/cli-output-path";
import type { OperationalFailureDiagnostic } from "@/lib/agents/operational-diagnostics";
import type { Db } from "@/lib/execution-host/db";
import type { Project, Run, Workspace } from "@/lib/db/schema";
import type { TerminalCause } from "@/lib/domain-events/taxonomy";
import type { loadAgentWorkspaceContext, quarantineAgentInTx } from "../dirty-watchdog";

import { isAcpContextFailureReason } from "../../../../runtime/acp-context-failure";
import { terminalCauseReason } from "@/lib/domain-events/taxonomy";
import { MaisterError } from "@/lib/errors";
import { isMaisterErrorCode } from "@/lib/errors-core";

export type AgentTerminalOutcome = "Done" | "Failed" | "Crashed" | "Abandoned";
export type AgentFinalStatus = AgentTerminalOutcome | "Review";

export type AgentAssignmentClose =
  | {
      kind: "user";
      actorId: string;
      eventKind?: "cancelled" | "superseded" | "system_closed";
      reason?: string;
    }
  | {
      kind: "system";
      reason: string;
    };

export type AgentFinalizeOptions = {
  db?: Db;
  executionHosts?: ExecutionHosts;
  /** Exact server-owned budget stop; ordinary prompt completion cannot settle it. */
  budgetTerminationId?: string;
  infrastructureFailure?: OperationalFailureDiagnostic;
  /** A dispatch driver's diagnosis cannot settle another assignment generation. */
  expectedAssignmentId?: string | null;
  /** Private current physical owner; retained through the pre-dispatch terminal commit. */
  expectedPreparation?: Pick<AgentPreparationOwner, "operation" | "assertHeld">;
  /** Exact retained prompt whose validated result-resume grant may settle. */
  applicationCommandId?: string;
  reason?: string;
  causeReason?: string;
  closeOpenHitl?: boolean;
  projectOperatorUserId?: string;
  undispatchedCancellation?: true;
  continuationFailure?: {
    logicalKey: string;
    claimToken: string;
    reasons: string[];
    dispatchTurnId?: string;
  };
  /** Override `execution_assignments.released_reason` (defaults to `"run_terminal"`). */
  assignmentReleaseReason?: string;
  closeAssignments?: AgentAssignmentClose;
  finalText?: string;
  /** Verified streaming output, independent of a bounded transcript preview. */
  finalOutput?: RawNodeOutputPayload;
  /** Number of completed sentinel blocks observed in the completing turn. */
  finalOutputBlockCount?: number;
};

export const TERMINAL_CAS_SOURCE: Record<
  AgentTerminalOutcome,
  Run["status"][]
> = {
  Done: ["Running", "NeedsInput"],
  Failed: ["Running", "NeedsInput"],
  Crashed: ["Running", "NeedsInput", "NeedsInputIdle", "Review"],
  Abandoned: [
    "Pending",
    "Running",
    "NeedsInput",
    "NeedsInputIdle",
    "Review",
    "Crashed",
  ],
};

export const DOMAIN_KIND_BY_OUTCOME: Record<
  AgentTerminalOutcome,
  "run.done" | "run.failed" | "run.crashed" | "run.abandoned"
> = {
  Done: "run.done",
  Failed: "run.failed",
  Crashed: "run.crashed",
  Abandoned: "run.abandoned",
};

export const WEBHOOK_TYPE_BY_STATUS: Record<
  AgentFinalStatus,
  "run.review" | "run.done" | "run.failed" | "run.crashed" | "run.abandoned"
> = {
  Review: "run.review",
  Done: "run.done",
  Failed: "run.failed",
  Crashed: "run.crashed",
  Abandoned: "run.abandoned",
};

export function agentTerminalCause(
  outcome: AgentTerminalOutcome,
  reason: string | undefined,
  resultFailure: "result_missing" | "result_invalid" | null,
): TerminalCause {
  if (resultFailure)
    return { code: "CONFIG", reason: resultFailure, source: "agent" };
  if (isAcpContextFailureReason(reason))
    return { code: "ACP_PROTOCOL", reason, source: "agent" };
  const token =
    reason !== undefined && !isMaisterErrorCode(reason)
      ? terminalCauseReason(reason)
      : undefined;

  return {
    code:
      outcome === "Crashed"
        ? "CRASH"
        : reason !== undefined && isMaisterErrorCode(reason)
          ? reason
          : null,
    ...(token ? { reason: token } : {}),
    source: "agent",
  };
}

export type AgentFinalizationApplication =
  | Readonly<{ finalized: false }>
  | Readonly<{
      finalized: true;
      status: AgentFinalStatus;
      endedAt: Date;
      wokenPromptCommandIds?: readonly string[];
    }>;

export type PreparedAgentFinalization = Readonly<{
  /** DB-only; the caller may commit its command marker in the same transaction. */
  apply: (
    tx: Db,
    unsupportedAcpMessage?: UnsupportedAcpMessage,
  ) => Promise<AgentFinalizationApplication>;
  /** Call only after the outer commit, using the pooled preparation connection. */
  afterCommit: (result: AgentFinalizationApplication) => Promise<void>;
}>;

export type FinalizationContext = Readonly<{
  run: Pick<
    Run,
    | "id"
    | "companyId"
    | "companyExecutionSnapshot"
    | "projectId"
    | "status"
    | "runKind"
    | "executionAssignmentId"
    | "workspaceMode"
    | "agentWorkspace"
    | "rootRunId"
    | "resultContract"
    | "knowledgeAccess"
    | "agentId"
    | "sourceAgentId"
    | "agentConversationId"
    | "agentActivitySnapshot"
    | "launchedAt"
    | "taskId"
    | "parentRunId"
    | "contextMounts"
    | "agentKind"
    | "executionRole"
    | "operationalIntegrityBaseline"
    | "operationalTerminal"
    | "taskQualificationSnapshot"
    | "taskLaunchIntentId"
    | "deliveryPolicySnapshot"
  >;
  workspaceRows: readonly (Pick<
    Workspace,
    "id" | "worktreePath" | "ownershipKind"
  > & {
    preparedMode: string | null;
  })[];
  workspaceContext: Awaited<ReturnType<typeof loadAgentWorkspaceContext>>;
  project: Pick<Project, "slug" | "repoPath"> | null;
}>;

export type EphemeralCleanup = { repoPath: string; worktreePath: string };
export type MaterializationCleanup = {
  cwd: string;
  workspace: "none" | "repo_read" | "worktree";
};
export type QuarantineInput = Omit<
  Parameters<typeof quarantineAgentInTx>[0],
  "tx"
>;

export function finalStatusForCleanAgentExit(
  context: FinalizationContext,
): AgentFinalStatus {
  const { run, workspaceRows } = context;
  const mode = run.agentWorkspace ?? context.workspaceContext?.workspace;
  const owner = workspaceRows.find((row) => row.ownershipKind === "host_owned");

  if (owner) {
    const expected =
      mode === "none"
        ? "emptyDirectory"
        : mode === "repo_read"
          ? "readOnlyCheckout"
          : mode === "worktree"
            ? run.workspaceMode === "shared"
              ? "sharedWorktree"
              : "ownWorktree"
            : null;

    if (
      !expected ||
      workspaceRows.length !== 1 ||
      owner.preparedMode !== expected
    )
      throw new MaisterError(
        "CONFLICT",
        "The agent workspace no longer matches its preparation receipt",
        {
          details: { reason: "agent_workspace_owner_changed", runId: run.id },
        },
      );
  }
  if (run.agentKind === "operational") return "Done";
  if (mode === "worktree") return "Review";
  if (mode === "none" || mode === "repo_read") return "Done";

  return workspaceRows.length ? "Review" : "Done";
}

export function shouldReleaseAgentMaterialization(
  status: AgentFinalStatus,
  workspace: "none" | "repo_read" | "worktree",
): boolean {
  if (status === "Review") return false;

  return status !== "Crashed" || workspace !== "worktree";
}
