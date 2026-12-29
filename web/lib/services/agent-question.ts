import "server-only";

import type { HumanAskForm } from "./agent-question-contract";
import type { MediaStructuredAsk } from "@/lib/structured-ask";
import type { SupervisorSessionRecord } from "@/lib/execution-host";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import {
  isStructuredAskForm,
  isMediaStructuredAsk,
  storeHumanAskForm,
  STRUCTURED_ASK_VERSION_UNAVAILABLE,
} from "./agent-question-contract";
import { assertMediaQuestionAssignment } from "./structured-ask-media";

import { createHitlRequest } from "@/lib/runs/hitl-create";
import {
  createHitlAssignment,
  systemCloseActiveAssignmentsForHitlRequest,
} from "@/lib/assignments/service";
import { getDb } from "@/lib/db/client";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import * as schema from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { nodePermissionSourceSchema } from "@/lib/execution-host/flow-permission-source";
import { parkAssignmentQuestionNode } from "@/lib/specialist-assignments/flow-question";
import { loadFlowQuestionSession } from "@/lib/execution-host/flow-question-source";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { promoteNextPending } from "@/lib/scheduler";
import {
  createExecutionHosts,
  isFencedError,
  type ExecutionHosts,
} from "@/lib/execution-host";
import { revokeAgentRunTokensForRun } from "@/lib/agents/tokens";
import {
  assertOperationalAdapterResumeSupported,
  REMOTE_OPERATIONAL_PROFILES,
} from "@/lib/agents/operational-remote-launch";
import { evaluateAssignmentCapability } from "@/lib/execution-host/capability-decision";
import { captureAgentPauseSource } from "@/lib/execution-host/agent-pause-source";
import { markCheckpointed } from "@/lib/runs/state-transitions";
import { waitForAgentExecutionQuiescence } from "@/lib/agents/execution-quiescence";
import { humanWorkOwner } from "@/lib/assignments/company-ownership";
import { assertPendingAssignmentQuestion } from "@/lib/specialist-assignments/question-authority";

const { hitlRequests, runs, taskClarifications, tasks } = schema;

type Db = NodePgDatabase<typeof schema>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// FIXME(any): dual drizzle peer-dep variants. Integration tests inject a
// testcontainer client that is runtime-compatible with the app client.
function resolveDb(db?: Db): Db {
  return db ?? (getDb() as unknown as Db);
}

const log = pino({
  name: "agent-question",
  level: process.env.LOG_LEVEL ?? "info",
});

const TERMINAL_SOURCE_STATUSES = new Set([
  "Done",
  "Failed",
  "Crashed",
  "Abandoned",
  "Review",
]);
const SOURCE_STATUSES_FINALIZED_BY_HUMAN_ASK: Array<
  "Running" | "Failed" | "Crashed" | "Abandoned" | "Review"
> = ["Running", "Failed", "Crashed", "Abandoned", "Review"];
const SOURCE_STATUS_FINALIZED_BY_HUMAN_ASK_SET = new Set<string>(
  SOURCE_STATUSES_FINALIZED_BY_HUMAN_ASK,
);

export type AgentQuestionReTriggerMode = "agent" | "triage";

export type CreateAgentQuestionInput = {
  projectId: string;
  taskId: string;
  sourceRunId: string;
  sourceAgentId: string;
  question: string;
  schema: HumanAskForm | MediaStructuredAsk;
  reTriggerMode: AgentQuestionReTriggerMode;
};

export type AgentQuestionResult = {
  hitlRequestId: string;
  taskId: string;
  sourceRunId: string;
  activationState: "pending_termination" | "active" | "failed";
  created: boolean;
};

export type AgentQuestionActivationDeps = {
  db?: Db;
  // ADR-166: the source session is torn down through the client bound to
  // the source run's assignment (a teardown kind — released incarnations bind).
  executionHosts?: ExecutionHosts;
  recordSuccessAudit?: (tx: Tx, statusCode: number) => Promise<void>;
};

type SourceSessionTeardown = {
  sessions: () => Promise<readonly SupervisorSessionRecord[]>;
  hosts: ExecutionHosts;
};

export type PendingQuestion = {
  id: string;
  taskId: string | null;
  specialistAssignmentId?: string;

  runId: string;
  activationState: "pending_termination" | "active" | "failed";
  created: boolean;
};

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`);

    return `{${entries.join(",")}}`;
  }

  return JSON.stringify(value);
}

function questionFormSchema(value: unknown): unknown {
  if (value && typeof value === "object" && "structuredAsk" in value)
    return value.structuredAsk;
  if (
    value &&
    typeof value === "object" &&
    "kind" in value &&
    value.kind === "agent_question"
  ) {
    const {
      kind: _kind,
      agentPrompt: _prompt,
      supervisorSessionId: _session,
      ...form
    } = value as Record<string, unknown>;

    return form;
  }

  return value;
}

function sameQuestionPayload(
  row: { prompt: string; schema: unknown; reTriggerMode: string | null },
  input: CreateAgentQuestionInput,
): boolean {
  return (
    row.prompt === input.question &&
    row.reTriggerMode === input.reTriggerMode &&
    stableJson(questionFormSchema(row.schema)) === stableJson(input.schema)
  );
}

async function inTransaction<T>(
  db: Db,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return await db.transaction(async (tx) => await fn(tx));
}

async function persistPendingQuestion(
  input: CreateAgentQuestionInput,
  db: Db,
): Promise<PendingQuestion> {
  return await inTransaction(db, async (tx) => {
    const sourceRows = await tx
      .select({
        id: runs.id,
        projectId: runs.projectId,
        taskId: runs.taskId,
        agentId: runs.agentId,
        agentKind: runs.agentKind,
        executionRole: runs.executionRole,
        executionAssignmentId: runs.executionAssignmentId,
        runKind: runs.runKind,
        status: runs.status,
      })
      .from(runs)
      .where(eq(runs.id, input.sourceRunId))
      // A Structured Ask appends a transcript row. Let the concurrent
      // projector check its Run foreign key while it owns the allocator.
      .for("no key update");
    const source = sourceRows[0];

    if (
      !source ||
      source.projectId !== input.projectId ||
      source.taskId !== input.taskId ||
      source.agentId !== input.sourceAgentId ||
      source.runKind !== "agent"
    ) {
      throw new MaisterError("PRECONDITION", "bound agent run is not eligible");
    }

    if (source.executionRole === "primary") {
      log.warn(
        {
          sourceRunId: source.id,
          taskId: input.taskId,
          agentId: input.sourceAgentId,
          reason: "continuation_unsupported",
        },
        "primary task agent human ask refused before destructive teardown",
      );
      throw new MaisterError(
        "PRECONDITION",
        "Interactive human-question continuation is not yet supported for assigned primary task runs; preserve your changes and finish with a blocked result explaining the next action needed",
        { details: { reason: "continuation_unsupported" } },
      );
    }

    const taskRows = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)),
      )
      .for("update");

    if (!taskRows[0]) {
      throw new MaisterError("PRECONDITION", "task not found for human ask");
    }

    const existingRows = await tx
      .select({
        id: hitlRequests.id,
        prompt: hitlRequests.prompt,
        schema: hitlRequests.schema,
        reTriggerMode: hitlRequests.reTriggerMode,
        activationState: hitlRequests.activationState,
        supersededAt: hitlRequests.supersededAt,
        respondedAt: hitlRequests.respondedAt,
      })
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.runId, input.sourceRunId),
          eq(hitlRequests.kind, "agent_question"),
        ),
      )
      .for("update");
    const existing = existingRows.find((row) => {
      if (source.agentKind !== "operational" || row.respondedAt === null)
        return true;
      const proof = row.schema as {
        agentPrompt?: { assignmentId?: string };
      } | null;

      return proof?.agentPrompt?.assignmentId === source.executionAssignmentId;
    });

    if (existing) {
      if (
        existing.supersededAt === null &&
        sameQuestionPayload(existing, input) &&
        existing.activationState !== "failed"
      ) {
        return {
          id: existing.id,
          taskId: input.taskId,
          runId: input.sourceRunId,
          activationState:
            existing.activationState as PendingQuestion["activationState"],
          created: false,
        };
      }

      throw new MaisterError(
        "CONFLICT",
        "source agent already has a different or terminal human ask",
      );
    }

    if (source.status !== "Running") {
      throw new MaisterError(
        "PRECONDITION",
        "agent run is not Running for human ask",
      );
    }

    if (
      input.reTriggerMode === "triage" &&
      input.sourceAgentId !== "core:triager"
    ) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "triage re-trigger is restricted to the core triager",
      );
    }

    const sequenceRows = await tx
      .select({
        maxSeq: sql<number>`coalesce(max(${taskClarifications.seq}), 0)`,
      })
      .from(taskClarifications)
      .where(eq(taskClarifications.taskId, input.taskId));
    const nextSequence = Number(sequenceRows[0]?.maxSeq ?? 0) + 1;
    const hitlRequestId = randomUUID();

    let operationalSource: Awaited<ReturnType<typeof captureAgentPauseSource>> =
      null;

    const mediaQuestion = isMediaStructuredAsk(input.schema);
    if (mediaQuestion && process.env.MAISTER_R3_TASK_FILE_QUESTIONS !== "1")
      throw new MaisterError("PRECONDITION", "Structured Ask v2 is unavailable on this clarification owner", {
        details: { reason: STRUCTURED_ASK_VERSION_UNAVAILABLE },
      });
    if (source.agentKind === "operational") {
      const [hostOwnedWs] = await tx
        .select({ ownershipKind: schema.workspaces.ownershipKind })
        .from(schema.workspaces)
        .where(
          and(
            eq(schema.workspaces.runId, source.id),
            eq(schema.workspaces.ownershipKind, "host_owned"),
          ),
        )
        .limit(1);
      if (hostOwnedWs?.ownershipKind === "host_owned") {
        if (!REMOTE_OPERATIONAL_PROFILES.interactiveHitl) {
          throw new MaisterError(
            "PRECONDITION",
            "Interactive human questions for remote operational agents are not yet enabled",
            { details: { reason: "workspace_protocol_unsupported" } },
          );
        }
        const sessionForResumeCheck = await loadActiveRunSession(tx, source.id);
        const adapterId = sessionForResumeCheck?.runnerSnapshot?.adapter;
        if (adapterId) {
          assertOperationalAdapterResumeSupported(adapterId);
        }
        const checkpointDecision = await evaluateAssignmentCapability(
          tx,
          source.executionAssignmentId,
          { kind: "session_checkpoint" },
        );
        if (!checkpointDecision.allowed) {
          log.warn(
            {
              sourceRunId: source.id,
              assignmentId: source.executionAssignmentId,
              reason: checkpointDecision.reason,
            },
            "remote operational ask_human refused: host lacks session checkpoint capability",
          );
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "The selected supervisor does not support session checkpointing for human questions",
            {
              details: {
                reason: "host_transport_operations_unavailable",
                capabilityReason: checkpointDecision.reason,
              },
            },
          );
        }
      }
      const session = await loadActiveRunSession(tx, source.id);

      if (!source.executionAssignmentId || !session?.hostSessionId)
        throw new MaisterError(
          "PRECONDITION",
          "operational human questions require the current owned prompt",
          { details: { reason: "operational_question_source_missing" } },
        );
      operationalSource = await captureAgentPauseSource(tx, {
        runId: source.id,
        assignmentId: source.executionAssignmentId,
        sessionId: session.hostSessionId,
      });
      if (!operationalSource)
        throw new MaisterError(
          "PRECONDITION",
          "operational human questions require the current owned prompt",
          { details: { reason: "operational_question_source_missing" } },
        );
      if (isMediaStructuredAsk(input.schema))
        await assertMediaQuestionAssignment(tx, source.executionAssignmentId, session.runnerSnapshot, { domain: "task" });
    }
    if (mediaQuestion && !operationalSource) {
      const session = await loadActiveRunSession(tx, source.id);
      await assertMediaQuestionAssignment(tx, source.executionAssignmentId, session?.runnerSnapshot ?? null, { domain: "task" });
    }
    await createHitlRequest(tx, {
      id: hitlRequestId,
      runId: input.sourceRunId,
      stepId: "agent",
      kind: "agent_question",
      taskId: input.taskId,
      activationState: "pending_termination",
      reTriggerMode: input.reTriggerMode,
      schema: operationalSource
        ? {
            ...storeHumanAskForm(input.schema),
            kind: "agent_question",
            ...operationalSource,
          }
        : {
            ...storeHumanAskForm(input.schema),
            ...(mediaQuestion && { taskQuestionMediaAssignmentId: source.executionAssignmentId }),
          },
      prompt: input.question,
    });
    if (operationalSource)
      await tx
        .update(runs)
        .set({ status: "NeedsInput" })
        .where(and(eq(runs.id, source.id), eq(runs.status, "Running")));
    await tx.insert(taskClarifications).values({
      id: randomUUID(),
      taskId: input.taskId,
      seq: nextSequence,
      sourceHitlRequestId: hitlRequestId,
      originRunId: input.sourceRunId,
      originAgentId: input.sourceAgentId,
      originKind: "agent_run",
      question: input.question,
      questionSchema: input.schema,
      reTriggerMode: input.reTriggerMode,
    });

    log.info(
      {
        hitlRequestId,
        taskId: input.taskId,
        sourceRunId: input.sourceRunId,
        sourceAgentId: input.sourceAgentId,
        activationState: "pending_termination",
        schemaVersion: isMediaStructuredAsk(input.schema) || isStructuredAskForm(input.schema)
          ? input.schema.version
          : input.schema.schemaVersion,
        fieldCount: isMediaStructuredAsk(input.schema) || isStructuredAskForm(input.schema)
          ? input.schema.sections.reduce(
              (count, section) => count + section.questions.length,
              0,
            )
          : input.schema.fields.length,
      },
      "agent human ask persisted pending source termination",
    );

    return {
      id: hitlRequestId,
      taskId: input.taskId,
      runId: input.sourceRunId,
      activationState: "pending_termination",
      created: true,
    };
  });
}

async function terminateSourceSession(
  sourceRunId: string,
  db: Db,
  deps: SourceSessionTeardown,
): Promise<"terminated" | "gone" | "pending"> {
  const [source] = await db
    .select({
      agentKind: runs.agentKind,
      runKind: runs.runKind,
      status: runs.status,
      executionAssignmentId: runs.executionAssignmentId,
    })
    .from(runs)
    .where(eq(runs.id, sourceRunId));

  const nativeFlowQuestion =
    source?.runKind === "flow" &&
    (
      await db
        .select({ id: hitlRequests.id })
        .from(hitlRequests)
        .where(
          and(
            eq(hitlRequests.runId, sourceRunId),
            eq(hitlRequests.kind, "agent_question"),
            isNull(hitlRequests.respondedAt),
            isNull(hitlRequests.supersededAt),
            sql`${hitlRequests.specialistAssignmentId} IS NOT NULL`,
            sql`${hitlRequests.schema}->'flowQuestion' IS NOT NULL`,
          ),
        )
    ).length === 1;

  const activeSession = nativeFlowQuestion
    ? await loadFlowQuestionSession(db, sourceRunId)
    : await loadActiveRunSession(db, sourceRunId);

  if (!activeSession?.acpSessionId) return "pending";

  const sessions = await deps.sessions();
  const liveSessionsForRun = sessions.filter(
    (session) => session.runId === sourceRunId && session.status === "live",
  );
  const live = liveSessionsForRun.find(
    (session) => session.acpSessionId === activeSession.acpSessionId,
  );

  if (source?.agentKind === "operational" || nativeFlowQuestion) {
    const sessionId = live?.sessionId ?? activeSession.hostSessionId;

    if (!sessionId) return "pending";
    if (source.status === "NeedsInputIdle") {
      const retained = await db.execute(sql`
        SELECT checkpoint.id FROM execution_commands checkpoint
        JOIN execution_assignments fence ON fence.id=checkpoint.execution_assignment_id
        WHERE checkpoint.run_id=${sourceRunId} AND checkpoint.kind='session.checkpoint' AND checkpoint.state='succeeded'
          AND checkpoint.target_session_id=${sessionId} AND checkpoint.execution_assignment_id=${activeSession.executionAssignmentId}
          AND fence.run_id=${sourceRunId} AND fence.state='released' AND fence.released_reason='checkpointed'
          AND fence.epoch=checkpoint.assignment_epoch
        LIMIT 1
      `);

      if (retained.rows.length !== 1)
        throw new MaisterError(
          "PRECONDITION",
          "The parked question source has no exact successful checkpoint receipt; reconcile the original session",
          { details: { reason: "agent_question_checkpoint_unproven" } },
        );
      log.debug(
        { sourceRunId, sessionId, checkpointCommandId: retained.rows[0].id },
        "question activation adopted its retained successful checkpoint",
      );

      return "terminated";
    }
    const client = await deps.hosts.forRun(sourceRunId, { teardown: true });

    await client.checkpoint(sessionId);
    if (!source.executionAssignmentId)
      throw new MaisterError(
        "PRECONDITION",
        "The question checkpoint lost its exact execution assignment",
      );
    await waitForAgentExecutionQuiescence(
      db,
      {
        id: sourceRunId,
        executionAssignmentId: source.executionAssignmentId,
      },
      undefined,
      deps.hosts,
    );
    await markCheckpointed(sourceRunId, { db });

    return "terminated";
  }
  if (!live) {
    if (liveSessionsForRun.length > 0) {
      throw new MaisterError(
        "PRECONDITION",
        "supervisor has a live source session with a different ACP identity",
      );
    }

    return "gone";
  }

  const client = await deps.hosts.forRun(sourceRunId, { teardown: true });
  const { outcome } = await client.deleteSession(live.sessionId);

  return outcome;
}

async function markActivationFailed(
  db: Db,
  hitlRequestId: string,
): Promise<void> {
  await inTransaction(db, async (tx) => {
    const [failed] = await tx
      .update(hitlRequests)
      .set({ activationState: "failed" })
      .where(
        and(
          eq(hitlRequests.id, hitlRequestId),
          eq(hitlRequests.activationState, "pending_termination"),
        ),
      )
      .returning({
        runId: hitlRequests.runId,
        specialistAssignmentId: hitlRequests.specialistAssignmentId,
      });
    if (!failed) return;
    const otherOpen = await tx
      .select({ id: hitlRequests.id })
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.runId, failed.runId),
          isNull(hitlRequests.respondedAt),
          isNull(hitlRequests.supersededAt),
          sql`${hitlRequests.activationState} IN ('pending_termination', 'active')`,
        ),
      )
      .limit(1);
    if (otherOpen.length === 0) {
      await tx
        .update(runs)
        .set({ status: "Running" })
        .where(and(eq(runs.id, failed.runId), eq(runs.status, "NeedsInput")));
      if (failed.specialistAssignmentId) {
        await tx.execute(
          sql`UPDATE specialist_assignments
              SET status = 'active', revision = revision + 1, updated_at = clock_timestamp()
              WHERE id = ${failed.specialistAssignmentId} AND status = 'waiting_input'`,
        );
      }
    }
  });
}

async function activatePendingQuestion(
  pending: PendingQuestion,
  db: Db,
  recordSuccessAudit: AgentQuestionActivationDeps["recordSuccessAudit"],
  statusCode: number,
): Promise<"active" | "replayed" | "pending"> {
  return await inTransaction(db, async (tx) => {
    const sourceRows = await tx
      .select({
        id: runs.id,
        projectId: runs.projectId,
        companyId: runs.companyId,
        taskId: runs.taskId,
        status: runs.status,
        runKind: runs.runKind,
        agentKind: runs.agentKind,
      })
      .from(runs)
      .where(eq(runs.id, pending.runId))
      .for("update");
    const source = sourceRows[0];

    if (pending.taskId !== null)
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, pending.taskId))
        .for("update");
    const rows = await tx
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.id, pending.id))
      .for("update");
    const question = rows[0];

    if (!question || question.kind !== "agent_question") {
      throw new MaisterError(
        "PRECONDITION",
        "human ask disappeared before activation",
      );
    }
    if (question.activationState === "active") return "replayed";
    if (
      question.activationState === "failed" ||
      question.supersededAt !== null
    ) {
      throw new MaisterError("CONFLICT", "human ask cannot be activated");
    }

    if (
      !source ||
      !(
        source.runKind === "agent" ||
        (source.runKind === "flow" &&
          pending.specialistAssignmentId !== undefined)
      ) ||
      (pending.specialistAssignmentId === undefined &&
        (source.projectId === null || source.taskId !== pending.taskId))
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "source run cannot activate human ask",
      );
    }

    if (pending.specialistAssignmentId !== undefined)
      await assertPendingAssignmentQuestion(
        tx,
        question,
        pending.specialistAssignmentId,
      );

    if (source.agentKind === "operational" || source.runKind === "flow") {
      if (source.status !== "NeedsInputIdle") return "pending";
    } else if (SOURCE_STATUS_FINALIZED_BY_HUMAN_ASK_SET.has(source.status)) {
      await tx
        .update(runs)
        .set({ status: "Done", endedAt: new Date(), currentStepId: null })
        .where(
          and(
            eq(runs.id, pending.runId),
            inArray(runs.status, SOURCE_STATUSES_FINALIZED_BY_HUMAN_ASK),
          ),
        );
    } else if (!TERMINAL_SOURCE_STATUSES.has(source.status)) {
      return "pending";
    }
    if (source.runKind === "flow") {
      const envelope = question.schema as Readonly<{
        flowQuestion?: unknown;
        supervisorSessionId?: unknown;
      }> | null;
      const proof = nodePermissionSourceSchema.safeParse(
        envelope?.flowQuestion,
      );

      if (!proof.success || typeof envelope?.supervisorSessionId !== "string")
        throw new MaisterError(
          "CONFIG",
          "The retained Flow clarification checkpoint source is invalid",
        );
      await parkAssignmentQuestionNode(tx, question.id, {
        flowQuestion: proof.data,
        supervisorSessionId: envelope.supervisorSessionId,
      });
    }
    await revokeAgentRunTokensForRun(pending.runId, tx);

    await tx
      .update(hitlRequests)
      .set({ activationState: "active" })
      .where(
        and(
          eq(hitlRequests.id, pending.id),
          eq(hitlRequests.activationState, "pending_termination"),
        ),
      );
    await createHitlAssignment({
      db: tx,
      ...humanWorkOwner(source),
      runId: pending.runId,
      taskId: pending.taskId,
      stepId: question.stepId,
      hitlRequestId: pending.id,
      actionKind: "agent_question",
      title: "Agent clarification required",
    });

    if (recordSuccessAudit) await recordSuccessAudit(tx, statusCode);

    log.info(
      {
        hitlRequestId: pending.id,
        taskId: pending.taskId,
        sourceRunId: pending.runId,
        activationState: "active",
      },
      "agent human ask activated and source run finalized",
    );

    return "active";
  });
}

export async function createOrActivateAgentQuestion(
  input: CreateAgentQuestionInput,
  deps: AgentQuestionActivationDeps = {},
): Promise<AgentQuestionResult> {
  const db = resolveDb(deps.db);
  const pending = await persistPendingQuestion(input, db);
  const result = await activatePersistedAgentQuestion(pending, { ...deps, db });

  return { ...result, taskId: input.taskId };
}

/** Both task and assignment subjects use the same source checkpoint, durable activation and scheduler wake. */
export async function activatePersistedAgentQuestion(
  pending: PendingQuestion,
  deps: AgentQuestionActivationDeps,
): Promise<Omit<AgentQuestionResult, "taskId"> & { taskId: string | null }> {
  const db = resolveDb(deps.db);

  if (pending.activationState === "active") {
    return {
      hitlRequestId: pending.id,
      taskId: pending.taskId,
      sourceRunId: pending.runId,
      activationState: "active",
      created: false,
    };
  }

  const hosts = deps.executionHosts ?? createExecutionHosts({ db });
  const terminate = await terminateSourceSession(pending.runId, db, {
    sessions: () => hosts.inventoryForRun(pending.runId),
    hosts,
  }).catch(async (error: unknown) => {
    // ADR-166 E-EH-11: a fenced teardown belongs to a superseded generation —
    // the ask stays pending for the driver that owns the run.
    if (isFencedError(error)) {
      log.warn(
        { hitlRequestId: pending.id, sourceRunId: pending.runId },
        "driver-yielded",
      );
      throw error;
    }
    if (isMaisterError(error) && error.code === "EXECUTOR_UNAVAILABLE") {
      log.warn(
        {
          hitlRequestId: pending.id,
          sourceRunId: pending.runId,
          code: error.code,
        },
        "agent human ask termination remains pending after retryable supervisor failure",
      );
      throw error;
    }

    await markActivationFailed(db, pending.id);
    throw new MaisterError(
      "CONFLICT",
      "source supervisor session could not be terminated",
    );
  });

  if (terminate === "pending") {
    return {
      hitlRequestId: pending.id,
      taskId: pending.taskId,
      sourceRunId: pending.runId,
      activationState: "pending_termination",
      created: pending.created,
    };
  }

  const activation = await activatePendingQuestion(
    pending,
    db,
    deps.recordSuccessAudit,
    pending.created ? 201 : 200,
  );

  if (activation === "pending") {
    return {
      hitlRequestId: pending.id,
      taskId: pending.taskId,
      sourceRunId: pending.runId,
      activationState: "pending_termination",
      created: pending.created,
    };
  }

  if (activation === "active") {
    const [source] = await db
      .select({ kind: runs.runKind })
      .from(runs)
      .where(eq(runs.id, pending.runId));

    if (source?.kind !== "flow" && source?.kind !== "agent")
      throw new MaisterError(
        "CONFLICT",
        "The activated question lost its execution kind",
      );
    await promoteNextPending({
      db,
      pool: source.kind === "flow" ? "flow" : "agent",
    });
  }

  return {
    hitlRequestId: pending.id,
    taskId: pending.taskId,
    sourceRunId: pending.runId,
    activationState: "active",
    created: pending.created && activation === "active",
  };
}

export async function cancelOpenAgentQuestionsForTask(args: {
  db?: Db;
  taskId: string;
  supersedingRunId: string;
}): Promise<number> {
  const db = resolveDb(args.db);

  return await inTransaction(
    db,
    async (tx) => await cancelOpenAgentQuestionsForTaskInTransaction(tx, args),
  );
}

export async function cancelOpenAgentQuestionsForTaskInTransaction(
  tx: Tx,
  args: {
    taskId: string;
    supersedingRunId: string;
    supersedingExecutionRole?: "primary" | "auxiliary" | null;
    supersedingAgentId?: string | null;
    supersedingPredecessorRunId?: string | null;
  },
): Promise<number> {
  const taskRows = await tx
    .select({ id: tasks.id, projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, args.taskId))
    .for("update");
  const task = taskRows[0];

  if (!task) return 0;

  const ownerFilter = (() => {
    const predId = args.supersedingPredecessorRunId ?? null;

    if (args.supersedingExecutionRole === "primary") {
      // A primary run supersedes only prior primary/legacy non-operational
      // runs (or its explicit predecessor), never independent operational or
      // unrelated auxiliary helper runs.
      return predId
        ? sql`EXISTS (
            SELECT 1 FROM ${runs} r
            WHERE r.id = ${hitlRequests.runId}
              AND r.agent_kind IS DISTINCT FROM 'operational'
              AND (r.id = ${predId} OR r.execution_role = 'primary' OR r.execution_role IS NULL)
          )`
        : sql`EXISTS (
            SELECT 1 FROM ${runs} r
            WHERE r.id = ${hitlRequests.runId}
              AND r.agent_kind IS DISTINCT FROM 'operational'
              AND (r.execution_role = 'primary' OR r.execution_role IS NULL)
          )`;
    }

    if (args.supersedingExecutionRole === "auxiliary") {
      // An auxiliary helper run NEVER cancels a primary run's open question or
      // an unrelated agent's open question — only its explicit predecessor or
      // a prior non-primary question from the same agent.
      const sameAgentId = args.supersedingAgentId ?? null;

      if (predId && sameAgentId) {
        return sql`EXISTS (
          SELECT 1 FROM ${runs} r
          WHERE r.id = ${hitlRequests.runId}
            AND r.agent_kind IS DISTINCT FROM 'operational'
            AND r.execution_role IS DISTINCT FROM 'primary'
            AND (r.id = ${predId} OR r.agent_id = ${sameAgentId})
        )`;
      }
      if (predId) {
        return sql`EXISTS (
          SELECT 1 FROM ${runs} r
          WHERE r.id = ${hitlRequests.runId}
            AND r.agent_kind IS DISTINCT FROM 'operational'
            AND r.execution_role IS DISTINCT FROM 'primary'
            AND r.id = ${predId}
        )`;
      }
      if (sameAgentId) {
        return sql`EXISTS (
          SELECT 1 FROM ${runs} r
          WHERE r.id = ${hitlRequests.runId}
            AND r.agent_kind IS DISTINCT FROM 'operational'
            AND r.execution_role IS DISTINCT FROM 'primary'
            AND r.agent_id = ${sameAgentId}
        )`;
      }

      return sql`FALSE`;
    }

    // Legacy callers without role preserve existing non-operational behavior
    // while still protecting primary runs from untyped auxiliary wakes.
    return sql`NOT EXISTS (
      SELECT 1 FROM ${runs} r
      WHERE r.id = ${hitlRequests.runId}
        AND (r.agent_kind = 'operational' OR r.execution_role = 'primary')
    )`;
  })();

  const openRows = await tx
    .select({ id: hitlRequests.id })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.taskId, args.taskId),
        eq(hitlRequests.kind, "agent_question"),
        isNull(hitlRequests.respondedAt),
        isNull(hitlRequests.supersededAt),
        ownerFilter,
        inArray(hitlRequests.activationState, [
          "pending_termination",
          "active",
        ]),
      ),
    )
    .for("update");
  const ids = openRows.map((row) => row.id);

  if (ids.length === 0) {
    log.debug(
      {
        taskId: args.taskId,
        supersedingRunId: args.supersedingRunId,
        supersedingExecutionRole: args.supersedingExecutionRole ?? null,
      },
      "no eligible open agent questions to supersede",
    );

    return 0;
  }

  const supersededAt = new Date();

  await tx
    .update(hitlRequests)
    .set({ supersededAt, supersededByRunId: args.supersedingRunId })
    .where(inArray(hitlRequests.id, ids));
  await tx
    .update(taskClarifications)
    .set({
      supersededAt,
      supersededByRunId: args.supersedingRunId,
      status: "superseded",
    })
    .where(inArray(taskClarifications.sourceHitlRequestId, ids));

  for (const hitlRequestId of ids) {
    await systemCloseActiveAssignmentsForHitlRequest({
      db: tx,
      hitlRequestId,
      projectId: task.projectId,
      reason: "superseded by a newer task-bound agent run",
    });
  }

  log.info(
    {
      taskId: args.taskId,
      supersedingRunId: args.supersedingRunId,
      count: ids.length,
    },
    "open agent questions superseded by successor run",
  );

  return ids.length;
}

export async function recoverPendingAgentQuestions(args: {
  db?: Db;
  sessions: readonly SupervisorSessionRecord[];
  executionHosts?: ExecutionHosts;
}): Promise<number> {
  const db = resolveDb(args.db);
  const hosts = args.executionHosts ?? createExecutionHosts({ db });
  const rows = await db
    .select({
      id: hitlRequests.id,
      taskId: hitlRequests.taskId,
      specialistAssignmentId: hitlRequests.specialistAssignmentId,
      runId: hitlRequests.runId,
    })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.kind, "agent_question"),
        isNull(hitlRequests.flowNodeAttemptId),
        eq(hitlRequests.activationState, "pending_termination"),
        isNull(hitlRequests.respondedAt),
        isNull(hitlRequests.supersededAt),
      ),
    )
    .limit(100);
  let activated = 0;

  for (const row of rows) {
    if (!row.taskId && !row.specialistAssignmentId) continue;
    const pending: PendingQuestion = {
      id: row.id,
      taskId: row.taskId,
      ...(row.specialistAssignmentId
        ? { specialistAssignmentId: row.specialistAssignmentId }
        : {}),
      runId: row.runId,
      activationState: "pending_termination",
      created: false,
    };

    try {
      const [source] = await db
        .select({ status: runs.status, runKind: runs.runKind })
        .from(runs)
        .where(eq(runs.id, row.runId));

      if (!source) continue;
      const inventory = await hosts.inventoryForRun(row.runId);

      if (
        TERMINAL_SOURCE_STATUSES.has(source.status) &&
        inventory.some((session) => session.status === "live")
      )
        continue;

      if (!TERMINAL_SOURCE_STATUSES.has(source.status)) {
        const termination = await terminateSourceSession(row.runId, db, {
          sessions: async () => inventory,
          hosts,
        });

        if (termination === "pending") continue;
      }

      const result = await activatePendingQuestion(pending, db, undefined, 200);

      if (result === "active") {
        activated += 1;
        await promoteNextPending({
          db,
          pool: source.runKind === "flow" ? "flow" : "agent",
        });
      }
    } catch (error) {
      log.warn(
        {
          hitlRequestId: row.id,
          sourceRunId: row.runId,
          code: isMaisterError(error) ? error.code : undefined,
          reason: isMaisterError(error) ? error.details?.reason : undefined,
          ...queryErrorDiagnostics(error),
        },
        "pending agent human ask recovery deferred after retryable failure",
      );
    }
  }

  if (activated > 0) {
    log.info({ activated }, "pending agent human asks recovered");
  }

  return activated;
}
