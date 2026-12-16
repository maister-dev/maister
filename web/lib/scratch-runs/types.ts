import "server-only";

import type {
  ScratchAttachmentKind,
  ScratchDialogStatus,
  ScratchMessageRole,
  ScratchPlanMode,
  ScratchReasoningEffort,
  ScratchWorkMode,
} from "@/lib/db/schema";

import { z } from "zod";

import {
  SCRATCH_MAX_ATTACHMENT_LABEL_LENGTH,
  SCRATCH_MAX_ATTACHMENT_VALUE_LENGTH,
  SCRATCH_MAX_METADATA_ATTACHMENTS,
  SCRATCH_MAX_PROMPT_LENGTH,
} from "@/lib/scratch-runs/canonical-input";
import { scratchVisibilitySchema } from "@/lib/scratch-runs/visibility-contract";
import { taskLaunchPlacementSchema } from "@/lib/tasks/launch-schema";

export const scratchPlanModeSchema = z.enum(["off", "plan-first"]);
export const scratchWorkModeSchema = z.enum([
  "auto",
  "plan_first",
  "manual_approval",
]);
export const scratchReasoningEffortSchema = z.enum([
  "low",
  "high",
  "extra",
  "ultra",
]);

export const scratchAttachmentInputSchema = z.object({
  kind: z.enum(["issue_url", "file_path", "text_note"]),
  label: z.string().max(SCRATCH_MAX_ATTACHMENT_LABEL_LENGTH).optional(),
  value: z.string().min(1).max(SCRATCH_MAX_ATTACHMENT_VALUE_LENGTH),
});
const optionalNonEmptyString = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim().length === 0 ? undefined : value,
  z.string().min(1).max(255).optional(),
);

export const scratchLaunchInputSchema = z
  .object({
    projectId: z.string().guid(),
    launchKey: z.string().uuid().optional(),
    requestId: z.string().uuid().optional(),
    placement: taskLaunchPlacementSchema.optional(),
    productSource: z
      .object({
        revisionId: z.string().uuid(),
        targetId: z.string().regex(/^[1-9][0-9]{0,2}$/),
      })
      .strict()
      .optional(),
    baseBranch: z.string().min(1).max(255),
    branchName: optionalNonEmptyString,
    name: z.string().max(200).optional(),
    runnerId: z.string().min(1).optional(),
    workMode: scratchWorkModeSchema.optional(),
    reasoningEffort: scratchReasoningEffortSchema.default("high"),
    planMode: scratchPlanModeSchema.optional(),
    prompt: z.string().max(SCRATCH_MAX_PROMPT_LENGTH).default(""),
    linkedTaskId: z.string().guid().optional(),
    linkedIssueUrl: z.string().url().max(2048).optional(),
    visibility: scratchVisibilitySchema.optional(),
    attachments: z
      .array(scratchAttachmentInputSchema)
      .max(SCRATCH_MAX_METADATA_ATTACHMENTS)
      .default([]),
    capabilities: z
      .object({
        mcpIds: z.array(z.string().min(1)).optional(),
        skillIds: z.array(z.string().min(1)).optional(),
        ruleIds: z.array(z.string().min(1)).optional(),
        agentDefinitionIds: z.array(z.string().min(1)).optional(),
        restrictionIds: z.array(z.string().min(1)).optional(),
      })
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.launchKey && data.requestId) {
      ctx.addIssue({
        code: "custom",
        message: "launchKey_and_requestId_mutually_exclusive",
        path: ["requestId"],
      });
    }
  });

export const scratchMessageInputSchema = z
  .object({
    content: z.string().max(SCRATCH_MAX_PROMPT_LENGTH),
    requestId: z.string().uuid().optional(),
    attachments: z
      .array(scratchAttachmentInputSchema)
      .max(SCRATCH_MAX_METADATA_ATTACHMENTS)
      .default([]),
  })
  .strict();

export type ScratchAttachmentInput = {
  kind: Exclude<ScratchAttachmentKind, "uploaded_file">;
  label?: string;
  value: string;
};
export type ScratchUploadedFileInput = {
  fileName: string;
  mimeType: string;
  byteSize: number;
  bytes: Uint8Array;
  sourceProvenance?: import("@/lib/product-workspace/live-preview-capture").LivePreviewCapture;
};
export type StoredScratchAttachment = {
  kind: ScratchAttachmentKind;
  label: string | null;
  value: string;
  fileName: string | null;
  mimeType: string | null;
  byteSize: number | null;
  sha256: string | null;
  storagePath: string | null;
  ordinal?: number | null;
  runtimeObjectId?: string | null;
  sourceProvenance?:
    | import("@/lib/product-workspace/live-preview-capture").LivePreviewCapture
    | null;
};

export type ScratchLaunchInput = z.infer<typeof scratchLaunchInputSchema>;
export type ScratchMessageInput = z.infer<typeof scratchMessageInputSchema>;

export type ScratchMessageDraft = {
  role: ScratchMessageRole;
  content: string;
  supervisorEventId?: string;
};

export type ScratchRunState = {
  runId: string;
  runStatus: string;
  dialogStatus: ScratchDialogStatus;
  hostSessionId: string | null;
};

export type PromptPolicy = {
  planMode: ScratchPlanMode;
  workMode?: ScratchWorkMode;
  reasoningEffort?: ScratchReasoningEffort;
  prompt: string;
};
