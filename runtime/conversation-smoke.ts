import { z } from "zod";

import { EXECUTION_HOST_KEY_PATTERN } from "./execution-host-address.ts";
import { workspaceEvidenceDigest } from "./workspace-prepare.ts";

export const CONVERSATION_DIAGNOSTICS_HEADER = "X-MAIster-Conversation-Diagnostics";
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const maxAgeMs = 7 * 24 * 60 * 60 * 1_000;

export const CONVERSATION_SMOKE_PROFILE = {
  purpose: "project_agent_conversation",
  probeVersion: 1,
  adapter: "claude",
  permissionMode: "default",
  mode: "isolated",
  os: "linux",
  homePolicy: "ephemeral",
  environmentPolicy: "provider_only",
} as const;

export function conversationPolicyDigest(isolationPolicyDigest: string): string {
  return workspaceEvidenceDigest({
    ...CONVERSATION_SMOKE_PROFILE,
    isolationPolicyDigest: digest.parse(isolationPolicyDigest),
    tools: [],
    mcpServers: [],
    forbidNativeSubagents: true,
    persistSession: false,
    workspace: "none",
  });
}

export const ConversationSmokeV1Schema = z.strictObject({
  purpose: z.literal(CONVERSATION_SMOKE_PROFILE.purpose),
  adapter: z.literal(CONVERSATION_SMOKE_PROFILE.adapter),
  adapterVersion: z.string().min(1).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/u),
  status: z.enum(["ok", "stale", "error"]),
  hostKey: z.string().regex(EXECUTION_HOST_KEY_PATTERN),
  mode: z.literal(CONVERSATION_SMOKE_PROFILE.mode),
  permissionMode: z.literal(CONVERSATION_SMOKE_PROFILE.permissionMode),
  runnerProfileDigest: digest,
  policyDigest: digest,
  os: z.literal(CONVERSATION_SMOKE_PROFILE.os),
  homePolicy: z.literal(CONVERSATION_SMOKE_PROFILE.homePolicy),
  environmentPolicy: z.literal(CONVERSATION_SMOKE_PROFILE.environmentPolicy),
  toolsDenied: z.boolean(),
  mcpDenied: z.boolean(),
  nativeSubagentsDenied: z.boolean(),
  probeVersion: z.literal(CONVERSATION_SMOKE_PROFILE.probeVersion),
  checkedAt: z.iso.datetime({ offset: true }),
}).refine((value) => value.status !== "ok" ||
    (value.toolsDenied && value.mcpDenied && value.nativeSubagentsDenied),
  "Conversation smoke requires every denial",
);

export type ConversationSmokeV1 = z.infer<typeof ConversationSmokeV1Schema>;

export function freshConversationSmoke(
  evidence: ConversationSmokeV1,
  evaluatedAt: Date,
): boolean {
  const age = evaluatedAt.getTime() - Date.parse(evidence.checkedAt);
  return age >= 0 && age < maxAgeMs;
}
