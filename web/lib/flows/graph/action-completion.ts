import type { StepResult } from "../types";
import type { RawNodeOutputPayload } from "@/lib/flows/graph/cli-output-path";
import type { Db } from "@/lib/execution-host/db";
import type { CompiledNode } from "./compile";

import { and, eq, isNull } from "drizzle-orm";

import { HUMAN_REWORK_ACTION_SOURCE } from "./attempt-decisions";
import { cliOutputFilePath, readCliOutputFile } from "@/lib/flows/graph/cli-output-path";

import { nodeAttempts } from "@/lib/db/schema";
import { nodeOutputMaxBytes } from "@/lib/instance-config";
import { PromptOwnerInvariantError } from "@/lib/execution-host/prompt-owners";

/** Immutable action output for the current admitted turn. The attempt stays
 * open until structured-output validation, gates and graph routing finish.
 * A separately authorized turn replaces it only after advancing the ordinal.
 */
export type FlowActionCompletion = Readonly<{
  version: 1;
  commandId: string | null;
  promptOrdinal: number;
  source?: typeof HUMAN_REWORK_ACTION_SOURCE;
  result: Readonly<
    Pick<
      StepResult,
      | "ok"
      | "stdout"
      | "vars"
      | "errorCode"
      | "errorReason"
      | "exitCode"
      | "acpSessionId"
      | "sealedArtifacts"
      | "reason"
    >
  >;
  originalOutput: RawNodeOutputPayload;
}>;

export function buildHumanReworkActionCompletion(
  summary: string | null,
  sealedArtifacts?: StepResult["sealedArtifacts"],
): FlowActionCompletion {
  return {
    version: 1,
    commandId: null,
    promptOrdinal: 0,
    source: HUMAN_REWORK_ACTION_SOURCE,
    result: {
      ok: true,
      stdout: summary ?? "",
      ...(sealedArtifacts?.length ? { sealedArtifacts } : {}),
      vars: {},
    },
    originalOutput: { kind: "absent" },
  };
}

/** Capture the action before gates. Use sealed host output when it exists,
 * or read the legacy file once before the attempt can resume.
 */
export async function persistLocalActionCompletion<
  T extends StepResult,
>(input: {
  db: Db;
  runId: string;
  nodeAttemptId: string;
  node: CompiledNode;
  result: T;
  runtimeRoot: string;
  projectSlug: string;
  attempt: number;
}): Promise<T> {
  const originalOutput: RawNodeOutputPayload =
    input.result.originalOutput ??
    (input.node.output?.result
      ? await readCliOutputFile(
          cliOutputFilePath({ ...input, nodeId: input.node.id }),
          nodeOutputMaxBytes(),
        )
      : { kind: "absent" });
  const { ok, stdout, vars, errorCode, errorReason, exitCode, acpSessionId } =
    input.result;
  const completion: FlowActionCompletion = {
    version: 1,
    commandId: null,
    promptOrdinal: 0,
    result: {
      ok,
      stdout,
      vars,
      errorCode,
      errorReason,
      exitCode,
      acpSessionId,
    },
    originalOutput,
  };
  const rows = await input.db
    .update(nodeAttempts)
    .set({ actionCompletion: completion })
    .where(
      and(
        eq(nodeAttempts.id, input.nodeAttemptId),
        eq(nodeAttempts.runId, input.runId),
        eq(nodeAttempts.status, "Running"),
        eq(nodeAttempts.actionPromptOrdinal, 0),
        isNull(nodeAttempts.actionCompletion),
      ),
    )
    .returning({ id: nodeAttempts.id });

  if (rows.length !== 1)
    throw new PromptOwnerInvariantError("local_action_completion_generation");

  return { ...input.result, originalOutput };
}
