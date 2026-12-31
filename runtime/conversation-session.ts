import type { IsolationIntent } from "./execution-isolation.ts";

import { z } from "zod";

import { CONVERSATION_SMOKE_PROFILE } from "./conversation-smoke.ts";

export const CONVERSATION_PROVIDER_DESTINATION = "anthropic-api";

const enforcement = z.strictObject({
  tools: z.strictObject({ allow: z.tuple([]) }),
  mcps: z.strictObject({ allowServers: z.tuple([]) }),
  enforcedClasses: z.tuple([z.literal("tools"), z.literal("mcps")]),
  forbidNativeSubagents: z.literal(true),
  escalationThreshold: z.literal(1),
});

export function conversationEnforcementProfile(): z.infer<typeof enforcement> {
  return {
    tools: { allow: [] },
    mcps: { allowServers: [] },
    enforcedClasses: ["tools", "mcps"],
    forbidNativeSubagents: true,
    escalationThreshold: 1,
  };
}

const segment = z.string().regex(/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/u);
const model = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}\s](?:[^\p{Cc}]*[^\p{Cc}\s])?$/u);

/** Closed payload after the envelope parser has separated the mandatory isolation intent. */
export const ConversationSessionSchema = z.strictObject({
  purpose: z.literal(CONVERSATION_SMOKE_PROFILE.purpose),
  executionWorkspaceId: z.string().regex(/^ws_[0-9a-f]{32}$/u),
  sessionName: z.literal("default").optional(),
  stepId: segment,
  agentKind: z.literal("code_delivery"),
  reapOnEndTurn: z.literal(true),
  executor: z.strictObject({ agent: z.literal("claude"), model }),
  runner: z.strictObject({
    version: z.literal(1),
    runnerId: segment,
    adapter: z.literal("claude"),
    capabilityAgent: z.literal("claude"),
    provider: z.strictObject({ kind: z.literal("anthropic") }),
    permissionPolicy: z.literal("default"),
    model,
  }),
  enforcementProfile: enforcement,
}).refine(({ runner, executor }) => runner.model === executor.model);

export type ConversationSession = z.infer<typeof ConversationSessionSchema>;

export function isConversationIsolationPolicy(policy: IsolationIntent["policy"]): boolean {
  return policy.workspace === "none" && policy.network === "allowlist" &&
    policy.limits.timeoutMs <= 300_000 && policy.limits.cpuMillicores >= 10 &&
    !policy.hardLimits.length &&
    policy.destinationIds.length === 1 &&
    policy.destinationIds[0] === CONVERSATION_PROVIDER_DESTINATION &&
    !policy.serviceIds.length && !policy.toolIds.length && !policy.mcpIds.length &&
    !policy.readOnlyRootIds.length && !policy.writableRootIds.length;
}

export function isConversationIsolation({ owner, policy }: IsolationIntent): boolean {
  return owner.kind === "acp_session" && owner.slot === "default" &&
    isConversationIsolationPolicy(policy);
}
