import { z } from "zod";

export const PRODUCT_PROJECT_CONVERSATIONS_CHANGED =
  "maister:product-project-conversations-changed";

export const SCRATCH_VISIBILITIES = ["private", "project"] as const;

export type ScratchVisibility = (typeof SCRATCH_VISIBILITIES)[number];

export const scratchVisibilitySchema = z.enum(SCRATCH_VISIBILITIES);

export const patchScratchVisibilitySchema = z
  .object({
    visibility: scratchVisibilitySchema,
  })
  .strict();

export const linkScratchTaskSchema = z
  .object({
    taskId: z.string().guid(),
  })
  .strict();
