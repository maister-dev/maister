import type { ContextManifest } from "./inputs";
import type { EvidenceSource } from "./source";
import type { ThreadOwner } from "./citations";
import type { CONVERSATION_CHANGE_DESTINATIONS } from "@/lib/db/schema";

import { z } from "zod";

import { memoryNotePath } from "@/lib/agent-memory-vault/paths";
import { isMaisterError } from "@/lib/errors";
import { postgresTextSchema } from "@/lib/text-schema";

import { evidenceHandle } from "./inputs";
import { conversationRefusal } from "./http-errors";

export function reviewedNotePath(path: string): string {
  try {
    return memoryNotePath(path.startsWith("/") ? path : "/memories/" + path);
  } catch (error) {
    if (isMaisterError(error) && error.code === "CONFIG")
      throw conversationRefusal("invalid_body");
    throw error;
  }
}

const text = (max: number) =>
  postgresTextSchema
    .min(1)
    .refine((value) => /\S/u.test(value) && [...value].length <= max);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const common = {
  rationale: text(2000),
  sourceHandles: z
    .array(evidenceHandle)
    .min(1)
    .max(24)
    .refine((handles) => new Set(handles).size === handles.length),
};
const path = text(1024);
const body = text(65536);
const noteBase = z.strictObject({
  noteId: text(256),
  revisionId: text(256),
  contentSha256: digest,
});
const promptBase = z.strictObject({
  installRevision: text(256),
  linkId: text(256),
  expectedRevision: z.number().int().positive(),
  schedulesRevision: z.number().int().nonnegative(),
  impactDigest: digest,
  priorPromptSha256: digest.nullable(),
});

export const changeIntentSchema = z.discriminatedUnion("action", [
  z.strictObject({
    ...common,
    action: z.literal("vault_create"),
    path,
    base: z.null(),
    body,
  }),
  z.strictObject({
    ...common,
    action: z.literal("vault_edit"),
    path,
    base: noteBase,
    body,
  }),
  z.strictObject({
    ...common,
    action: z.literal("vault_retire"),
    path,
    base: noteBase,
  }),
  z.strictObject({
    ...common,
    action: z.literal("prompt_replace"),
    base: promptBase,
    prompt: body,
  }),
  z.strictObject({
    ...common,
    action: z.literal("prompt_restore"),
    base: promptBase,
    prompt: z.null(),
  }),
  z.strictObject({
    ...common,
    action: z.literal("promote"),
    path,
    base: noteBase,
    destination: z.enum(["brain", "knowledge_add"]),
  }),
]);
export const confirmChangeSchema = z.strictObject({
  intent: changeIntentSchema,
  proof: z.string().min(1).max(2048),
});
export type ChangeIntent = z.infer<typeof changeIntentSchema>;
export type VaultChange = Extract<
  ChangeIntent,
  { action: "vault_create" | "vault_edit" | "vault_retire" }
>;
export type PromptChange = Extract<
  ChangeIntent,
  { action: "prompt_replace" | "prompt_restore" }
>;
export type PromotionChange = Extract<ChangeIntent, { action: "promote" }>;
export type ChangeOwner = ThreadOwner & { turnId: string };
export type ChangeContext = ChangeOwner & {
  slug: string;
  agentLinkId: string;
  sources: EvidenceSource[];
  restrictions: ContextManifest["restrictions"];
};
type Destination = (typeof CONVERSATION_CHANGE_DESTINATIONS)[number];
export type ChangeDraft = {
  destination: Destination;
  audience: string;
  before: string | null;
  after: string | null;
  limitations: string[];
  instructions?: {
    inherited: string;
    historicalSha256: string | null;
    currentSha256: string;
    historical: string | null;
    historicalOrigin: "project" | "package" | "unavailable";
    currentOrigin: "project" | "package";
  };
};
export type ChangeReceipt = {
  destination: Destination;
  id: string;
  state: "pending" | "rejected" | "applied" | "accepted" | "stale" | "redacted";
  revision: string | null;
};
