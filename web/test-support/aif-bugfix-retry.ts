// Entry policy from aif/v3.0.0, flows/bugfix/flow.yaml. Keep the full digest in the RPE plan.
export const bugfixEntryRetry = {
  attempts: 2,
  on_errors: ["SPAWN", "EXECUTOR_UNAVAILABLE", "CHECKPOINT", "ACP_PROTOCOL"],
  workspace: "rewind-to-node-checkpoint",
} as const;
