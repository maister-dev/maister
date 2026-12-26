import "server-only";

import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { DelegationSnapshot, Project } from "@/lib/db/schema";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { ConsensusDraftPayload } from "./launch-types";
import type { SessionDriverRun } from "./session-workspace-prep";

import pino from "pino";

import {
  mergeRunnerAdapterLaunch,
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { materializeAgentReadOnlySettings } from "@/lib/agents/dirty-watchdog";
import { bindAgentExecution } from "@/lib/agents/execution-binding";
import { finalizeAgentRun } from "@/lib/agents/finalization";
import { admitAgentGenerationTurn } from "@/lib/agents/generation-turn";
import { isRecord } from "@/lib/agents/launch-types";
import { consensusDraftPromptBlock } from "@/lib/agents/prompt-builder";
import { AgentPromptQuarantined } from "@/lib/agents/prompt-owner";
import { dispatchStoredAgentTurn } from "@/lib/agents/session-retained-turn";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { MaisterError } from "@/lib/errors";
import { isFencedError } from "@/lib/execution-host";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import { PromptIncarnationPending } from "@/lib/execution-host/prompt-incarnation";
import { readAddressedSharedRoot } from "@/lib/execution-host/workspace-preparation";
import { requireLocalProjectPath } from "@/lib/project-source";
import { assertTaskAdmissionForDispatch } from "@/lib/tasks/qualification-admission";

const log = pino({
  name: "agents-launch",
  level: process.env.LOG_LEVEL ?? "info",
});

export function runnerDelegationSnapshot(
  value: unknown,
): Extract<DelegationSnapshot, { kind: "runner" }> | null {
  if (!isRecord(value) || value.kind !== "runner") return null;

  if (
    typeof value.runnerId !== "string" ||
    typeof value.participantId !== "string" ||
    typeof value.nodeId !== "string" ||
    typeof value.nodeAttemptId !== "string" ||
    typeof value.round !== "number" ||
    value.workspaceMode !== "repo_read"
  ) {
    return null;
  }

  return value as Extract<DelegationSnapshot, { kind: "runner" }>;
}

export async function startConsensusRunnerDraftSession(args: {
  db: ExecutionDb;
  hosts: ExecutionHosts;
  run: SessionDriverRun;
  project: Project | undefined;
  payload: ConsensusDraftPayload;
  snapshot: RunnerSnapshot;
  assignmentId: string | null;
}): Promise<void> {
  const runId = args.run.id;
  const addressed = await readAddressedSharedRoot(args.db, runId);

  try {
    if (!addressed) {
      if (!args.project)
        throw new MaisterError("PRECONDITION", "Project context missing");
      const cwd = requireLocalProjectPath(
        args.project.repoPath,
        "agents/launch",
      );

      await materializeAgentReadOnlySettings(
        cwd,
        args.snapshot.adapter as AdapterId,
        runId,
      ).catch((err: unknown) => {
        log.warn(
          { runId, err: err instanceof Error ? err.message : String(err) },
          "L2 materialization failed — L1 carries consensus runner draft read-only contract",
        );
      });
    }
    const execution = await bindAgentExecution(
      args.hosts,
      runId,
      args.assignmentId,
    );
    // S2.7: the draft's accepted input, create and prompt belong to one durable
    // turn, so a dead consumer stack can never lose the participant's answer.
    const turn = await args.db.transaction((tx: ExecutionDb) =>
      admitAgentGenerationTurn(tx, {
        runId,
        assignmentId: execution.client.assignment.id,
        variant: "consensus_draft",
        prompt: consensusDraftPromptBlock(args.payload),
      }),
    );

    await assertTaskAdmissionForDispatch(args.db, runId);
    const session = await execution.client.createOwnedSession(
      { variant: "agent", turnId: turn.id, promptOrdinal: turn.ordinal },
      async () => ({
        stepId: "agent",
        executor: runnerExecutorInput(args.snapshot),
        runner: runnerSupervisorInput({ snapshot: args.snapshot }),
        adapterLaunch: mergeRunnerAdapterLaunch(args.snapshot),
        readOnlySession: true,
        ...(args.run.acpSessionId
          ? { resumeSessionId: args.run.acpSessionId }
          : {}),
      }),
    );

    const draft = {
      runId,
      participantId: args.payload.participantId,
      nodeId: args.payload.nodeId,
      nodeAttemptId: args.payload.nodeAttemptId,
      round: args.payload.round,
      runnerId: args.run.runnerId ?? null,
    };

    // The dispatch below AWAITS the whole turn's application, so this marker
    // has to be emitted first: logged after it, "session started" timestamps
    // the settle and reads as a session that began after its own run ended.
    log.info(draft, "consensus runner draft session started");
    await dispatchStoredAgentTurn({
      db: args.db,
      execution,
      turn,
      sessionId: session.sessionId,
    });
    log.info(draft, "consensus runner draft turn settled");
  } catch (err) {
    if (err instanceof AgentPromptQuarantined) throw err;
    if (isFencedError(err)) {
      // ADR-166: a newer driver generation owns the run — yield untouched.
      log.warn({ runId }, "consensus runner draft session fenced — yielding");

      return;
    }
    // The claimed draft turn stays claimed; the agent continuation worker
    // re-drives it once its session incarnation is durable.
    if (err instanceof PromptIncarnationPending) {
      log.warn(
        { runId, hostSessionId: err.details?.hostSessionId },
        "agent-prompt-admission-yielded",
      );

      return;
    }
    // Another caller — the agent continuation worker re-driving this claimed
    // turn — owns the in-flight create; it finishes the turn, not this one.
    if (err instanceof SessionCreatePending) {
      log.warn(
        { runId, commandId: err.details?.commandId },
        "consensus-draft-create-pending-yielded",
      );

      return;
    }
    log.error(
      { runId, ...queryErrorDiagnostics(err) },
      "consensus runner draft session spawn/prompt failed",
    );
    await finalizeAgentRun(runId, "Failed", {
      db: args.db,
      reason: "consensus_draft_spawn_failed",
      expectedAssignmentId: args.assignmentId,
    });
  }
}
