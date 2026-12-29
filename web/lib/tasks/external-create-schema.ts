import { z } from "zod";

import { executionTargetSchema } from "@/lib/tasks/execution-target-schema";
import { taskStatementSchema } from "@/lib/tasks/statement";
import { taskSourceInputSchema } from "@/lib/tasks/external-source/validate";

export const postBodySchema = z
  .object({
    title: z.string().min(1),
    prompt: z.string().min(1).optional(),
    statement: taskStatementSchema.optional(),
    // M34 (ADR-089): optional — simple-intent creation; the task classifies
    // as `unconfigured` until triage (or a human) fills the flow.
    flowId: z.string().min(1).optional(),
    // ADR-255: explicit mutually exclusive execution target selector.
    executionTarget: executionTargetSchema.optional(),
    // ADR-206: structured external source identity, bound in the create tx.
    source: taskSourceInputSchema.optional(),
  })
  .strict()
  .refine(
    (body) => !(body.executionTarget !== undefined && body.flowId !== undefined),
    {
      message: "Provide either executionTarget or legacy flowId, not both",
    },
  );
