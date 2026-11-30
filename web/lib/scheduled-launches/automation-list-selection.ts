import { z } from "zod";

export const automationListKindSchema = z.enum([
  "one_time_task_launch",
  "recurring_task_schedule",
  "agent",
]);

export type AutomationListKind = z.infer<typeof automationListKindSchema>;
