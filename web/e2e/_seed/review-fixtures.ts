import { z } from "zod";

import { readBrowserFixtureData } from "./fixtures";

const id = z.string().uuid();
const text = z.string().min(1);
const worktree = z.object({
  runId: id,
  projectSlug: text,
  branch: text,
  worktreePath: text,
});
const pending = worktree.extend({ hitlRequestId: id });
const line = z.object({ line: z.number().int().positive(), body: text });
const comments = pending.extend({
  filePath: text,
  inline: line.extend({ reply: text }),
  second: line,
  outdated: line.extend({ staleContent: text }),
  composeLine: z.number().int().positive(),
  maxLoops: z.number().int().positive(),
  gateAttempt: z.number().int().positive(),
});

const records = z.object({
  m11a: pending,
  rework: pending,
  m11b: pending,
  m11cVisible: pending,
  m11cRefuse: z.object({
    projectSlug: text,
    taskId: id,
    nodeId: text,
    refusedClass: text,
  }),
  m12: pending.extend({ implDiffArtifactId: id, gateResultId: id }),
  m15: z.object({
    projectSlug: text,
    failedRunId: id,
    failedHitlRequestId: id,
    overriddenRunId: id,
    overriddenHitlRequestId: id,
    gateId: text,
  }),
  adr160: worktree,
  adr161: pending,
  runSync: worktree,
  prReopen: worktree,
  reviewComments: comments,
  reviewDiffScopes: comments,
  gateChat: comments,
});

export type ReviewRecords = z.infer<typeof records>;
const schemas: { [K in keyof ReviewRecords]: z.ZodType<ReviewRecords[K]> } =
  records.shape;
const envelope = z.object({ byKey: z.record(z.string(), z.unknown()) });

export function loadReview<K extends keyof ReviewRecords>(
  key: K,
): ReviewRecords[K] {
  const record = envelope.parse(readBrowserFixtureData()).byKey[key];

  if (!record) throw new Error(`Missing browser review fixture: ${key}`);

  return schemas[key].parse(record);
}
