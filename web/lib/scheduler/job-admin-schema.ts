import { z } from "zod";

import { CREATABLE_SCHEDULER_JOB_KINDS } from "@/lib/scheduler/job-catalog";
import { postgresTextSchema } from "@/lib/text-schema";

const MAX_PG_INT4 = 2_147_483_647;

const jobKindSchema = z.enum(CREATABLE_SCHEDULER_JOB_KINDS);

const targetSchema = z.record(z.string(), z.unknown());

export const createSchedulerJobSchema = z
  .object({
    id: postgresTextSchema
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9._-]+$/)
      .optional(),
    jobKind: jobKindSchema,
    target: targetSchema.optional(),
    cadenceIntervalSeconds: z
      .number()
      .int()
      .positive()
      .max(MAX_PG_INT4)
      .optional(),
    cronExpr: postgresTextSchema.trim().min(1).max(100).optional(),
    timezone: postgresTextSchema.trim().min(1).max(64).optional(),
    maxFailures: z.number().int().positive().max(MAX_PG_INT4).optional(),
    nextRunAt: z.string().datetime().optional(),
    projectId: postgresTextSchema.trim().min(1).max(128).nullable().optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    const hasInterval = body.cadenceIntervalSeconds !== undefined;
    const hasCron = body.cronExpr !== undefined;
    const hasTz = body.timezone !== undefined;

    if (hasInterval && (hasCron || hasTz)) {
      ctx.addIssue({
        code: "custom",
        message: "cannot combine cadenceIntervalSeconds with cronExpr/timezone",
      });

      return;
    }

    if (!hasInterval && !(hasCron && hasTz)) {
      ctx.addIssue({
        code: "custom",
        message:
          "must provide either cadenceIntervalSeconds or both cronExpr and timezone",
      });
    }
  });

export const updateSchedulerJobSchema = z
  .object({
    target: targetSchema.optional(),
    cadenceIntervalSeconds: z
      .number()
      .int()
      .positive()
      .max(MAX_PG_INT4)
      .optional(),
    cronExpr: postgresTextSchema.trim().min(1).max(100).optional(),
    timezone: postgresTextSchema.trim().min(1).max(64).optional(),
    maxFailures: z.number().int().positive().max(MAX_PG_INT4).optional(),
    nextRunAt: z.string().datetime().optional(),
    enabled: z.boolean().optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (Object.keys(body).length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "no fields to update",
      });

      return;
    }

    if (
      body.cadenceIntervalSeconds !== undefined &&
      (body.cronExpr !== undefined || body.timezone !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "cannot combine cadenceIntervalSeconds with cronExpr/timezone",
      });
    }
  });

export type CreateSchedulerJobBody = z.infer<typeof createSchedulerJobSchema>;
export type UpdateSchedulerJobBody = z.infer<typeof updateSchedulerJobSchema>;
