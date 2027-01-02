import "server-only";

import type {
  AssignedQuestionDisposition,
  HumanAskForm,
} from "./agent-question-contract";
import type * as schema from "@/lib/db/schema";
import type {
  ExecutionHosts,
  SupervisorSessionRecord,
} from "@/lib/execution-host";
import type { MediaStructuredAsk } from "@/lib/structured-ask";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { createHash } from "node:crypto";

import { getDb } from "@/lib/db/client";
import { canonicalizeJson } from "@/lib/run-results/retained-result-digest";

import { ASSIGNED_QUESTION_CONTINUATION_VERSION } from "./agent-question-contract";

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// FIXME(any): dual drizzle peer-dep variants. Integration tests inject a
// testcontainer client that is runtime-compatible with the app client.
export function resolveDb(db?: Db): Db {
  return db ?? (getDb() as unknown as Db);
}

export async function inTransaction<T>(
  db: Db,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return await db.transaction(async (tx) => await fn(tx));
}

export const TERMINAL_SOURCE_STATUSES = new Set([
  "Done",
  "Failed",
  "Crashed",
  "Abandoned",
  "Review",
]);

export const SOURCE_STATUSES_FINALIZED_BY_HUMAN_ASK: Array<
  "Running" | "Failed" | "Crashed" | "Abandoned" | "Review"
> = ["Running", "Failed", "Crashed", "Abandoned", "Review"];

export const SOURCE_STATUS_FINALIZED_BY_HUMAN_ASK_SET = new Set<string>(
  SOURCE_STATUSES_FINALIZED_BY_HUMAN_ASK,
);

export type AgentQuestionReTriggerMode = "agent" | "triage";

export type CreateAgentQuestionInput = {
  projectId: string;
  taskId: string;
  sourceRunId: string;
  sourceAgentId: string;
  sourceTokenId?: string;
  question: string;
  schema: HumanAskForm | MediaStructuredAsk;
  reTriggerMode: AgentQuestionReTriggerMode;
  requestKey?: string;
  continuationVersion?: 1;
  continuationDisposition?: AssignedQuestionDisposition;
  continuationInstruction?: string;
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

export type SourceSessionTeardown = {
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

export function stableJson(value: unknown): string {
  return JSON.stringify(canonicalizeJson(value));
}

export function questionFormSchema(value: unknown): unknown {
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
      parkedWorkspaceSnapshot: _snapshot,
      taskQuestionMediaAssignmentId: _media,
      ...form
    } = value as Record<string, unknown>;

    return form;
  }

  return value;
}

export function sameQuestionPayload(
  row: { prompt: string; schema: unknown; reTriggerMode: string | null },
  input: CreateAgentQuestionInput,
): boolean {
  return (
    row.prompt === input.question &&
    row.reTriggerMode === input.reTriggerMode &&
    stableJson(questionFormSchema(row.schema)) === stableJson(input.schema)
  );
}

export function assignedQuestionPayloadDigest(input: {
  question: string;
  schema: unknown;
  reTriggerMode: AgentQuestionReTriggerMode;
  requestedDisposition: AssignedQuestionDisposition;
  continuationInstruction: string | null;
}): string {
  return createHash("sha256")
    .update(
      stableJson({
        version: ASSIGNED_QUESTION_CONTINUATION_VERSION,
        question: input.question,
        schema: questionFormSchema(input.schema),
        reTriggerMode: input.reTriggerMode,
        requestedDisposition: input.requestedDisposition,
        continuationInstruction: input.continuationInstruction,
      }),
    )
    .digest("hex");
}
