import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const statement =
  /^Applied vault revision ([0-9a-f-]{36}) sha256:([a-f0-9]{64})\.$/u;

/** A statement identifies a candidate only. No claim proves its own application. */
export function lessonStatements(summary: string): Map<string, string> {
  const candidates = new Map<string, string>();

  for (const line of summary.split(/\r?\n/u)) {
    const match = statement.exec(line);

    if (match && z.uuid().safeParse(match[1]).success)
      candidates.set(match[1], match[2]);
  }

  return candidates;
}

export const lessonRequest = z.strictObject({
  action: z.enum(["review", "confirm", "withdraw"]),
  runId: z
    .string()
    .min(1)
    .max(256)
    .refine((value) => !value.includes("\0")),
  revisionId: z.uuid(),
  resultSha256: digest,
});

export const lessonReview = z.strictObject({
  state: z.enum(["eligible", "verified", "withdrawn"]),
  path: z.string().max(512),
  text: z.string().max(16_384),
});

export type LessonRequest = z.infer<typeof lessonRequest>;
export type LessonReview = z.infer<typeof lessonReview>;
