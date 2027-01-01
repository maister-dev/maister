import "server-only";

import type {
  AgentQuestionActivationDeps,
  AgentQuestionResult,
  CreateAgentQuestionInput,
} from "./agent-question-types";

import { activatePersistedAgentQuestion } from "./agent-question-activate";
import { persistPendingQuestion } from "./agent-question-persist";
import { resolveDb } from "./agent-question-types";

export { activatePersistedAgentQuestion } from "./agent-question-activate";
export {
  cancelOpenAgentQuestionsForTask,
  cancelOpenAgentQuestionsForTaskInTransaction,
  recoverPendingAgentQuestions,
} from "./agent-question-lifecycle";
export type {
  AgentQuestionActivationDeps,
  AgentQuestionReTriggerMode,
  AgentQuestionResult,
  CreateAgentQuestionInput,
  PendingQuestion,
} from "./agent-question-types";

export async function createOrActivateAgentQuestion(
  input: CreateAgentQuestionInput,
  deps: AgentQuestionActivationDeps = {},
): Promise<AgentQuestionResult> {
  const db = resolveDb(deps.db);
  const pending = await persistPendingQuestion(input, db);
  const result = await activatePersistedAgentQuestion(pending, { ...deps, db });

  return { ...result, taskId: input.taskId };
}
