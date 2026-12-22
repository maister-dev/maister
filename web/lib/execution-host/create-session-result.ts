import { z } from "zod";

import { parseIsolationApplied } from "../../../runtime/execution-isolation";

const createResultIdentity = {
  sessionId: z.string().min(1),
  acpSessionId: z.string().min(1),
};

export const OwnedCreateResultSchema = z.union([
  z.object({
    ...createResultIdentity,
    pid: z.number().int(),
    steeringSupported: z.boolean().optional(),
    isolationApplied: z.never().optional(),
  }),
  z.strictObject({
    sessionId: z.uuid(),
    acpSessionId: createResultIdentity.acpSessionId.max(128),
    steeringSupported: z.boolean(),
    isolationApplied: z.unknown().transform((value, context) => {
      try {
        return parseIsolationApplied(value);
      } catch (error) {
        if (!(error instanceof z.ZodError)) throw error;
        context.addIssue({
          code: "custom",
          message: "Invalid isolation application evidence",
        });

        return z.NEVER;
      }
    }),
  }),
]);
