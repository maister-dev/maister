import type { ExecutionRole, TaskLaunchExecutionWitness } from "./execution-witness-types";
import type { TaskLaunchSettingsSnapshot } from "./launch-types";

/** Before direct assignment, explicit agents and Flow-backed agent triggers
 * were helpers. Only the immutable request or settings can classify them. */
export function launchIntentRole(intent: Readonly<{
  executionWitness: TaskLaunchExecutionWitness | null;
  settingsSnapshot: TaskLaunchSettingsSnapshot;
}>): ExecutionRole {
  const { settingsSnapshot: settings, executionWitness } = intent;
  if (executionWitness) return executionWitness.role;

  return settings.kind === "agent" ||
    (settings.version === 2 && settings.serverExecution?.kind === "agent_trigger")
    ? "auxiliary" : "primary";
}

export function launchRequestRole(row: Readonly<{
  executionWitness: TaskLaunchExecutionWitness | null;
  requestWitness: Record<string, unknown> | null;
}>): ExecutionRole {
  if (row.executionWitness) return row.executionWitness.role;
  const request = row.requestWitness?.request;
  const source = row.requestWitness?.serverSource;

  return (request && typeof request === "object" && "agentId" in request && typeof request.agentId === "string") ||
    (source && typeof source === "object" && "kind" in source && source.kind === "agent_trigger")
    ? "auxiliary" : "primary";
}
