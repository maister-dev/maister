import { parseEffectiveIsolationPolicy } from "../../../../runtime/isolation-access-policy";

export const conversationRunner = {
  version: 1,
  runnerId: "claude-probe",
  adapter: "claude",
  capabilityAgent: "claude",
  provider: { kind: "anthropic" },
  model: "controlled",
  permissionPolicy: "default",
} as const;
export const conversationPolicy = parseEffectiveIsolationPolicy({
  version: 1,
  workspace: "none",
  network: "allowlist",
  destinationIds: ["anthropic-api"],
  serviceIds: [],
  toolIds: [],
  mcpIds: [],
  readOnlyRootIds: [],
  writableRootIds: [],
  hardLimits: [],
  limits: {
    timeoutMs: 60000,
    memoryBytes: 1073741824,
    processes: 128,
    cpuMillicores: 1000,
  },
});
