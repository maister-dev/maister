import { z } from "zod";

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
