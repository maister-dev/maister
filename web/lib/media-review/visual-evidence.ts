import { z } from "zod";

const pair = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u);

export const namedVisualEvidence = z.discriminatedUnion("role", [
  z.strictObject({ role: z.literal("screenshot") }),
  z.strictObject({ role: z.literal("recording") }),
  z.strictObject({ role: z.literal("report") }),
  z.strictObject({ role: z.literal("baseline"), pair }),
  z.strictObject({ role: z.literal("actual"), pair }),
]);
export type NamedVisualEvidence = z.infer<typeof namedVisualEvidence>;

export const visualEvidence = z.union([
  namedVisualEvidence,
  z.strictObject({ role: z.enum(["before", "after"]), pair }),
]);
export type VisualEvidence = z.infer<typeof visualEvidence>;
