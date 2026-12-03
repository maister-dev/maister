import { z } from "zod";

import { taskLaunchPlacementSchema } from "./launch-schema";

export const TASK_LAUNCH_V2_MEDIA_TYPE = "application/vnd.maister.task-launch.v2+json";
const base = {
  schemaVersion: z.literal(2), requestId: z.string().min(1).max(128), stateVersion: z.number().int().positive(),
};
const placed = {
  ...base,
  intentId: z.string().min(1).max(128), acceptedAt: z.iso.datetime(),
  settingsDigest: z.string().regex(/^[a-f0-9]{64}$/u), placement: taskLaunchPlacementSchema,
  runId: z.string().max(256).nullable(),
};

export const taskLaunchV2ReceiptSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...base, kind: z.literal("pendingSource"), requestedAt: z.iso.datetime(), deadline: z.iso.datetime(),
    requestedRef: z.string(), placement: taskLaunchPlacementSchema, reason: z.string() }),
  z.strictObject({ ...placed, kind: z.literal("accepted"), actualExecutionHostId: z.null() }),
  z.strictObject({ ...placed, kind: z.literal("bound"), actualExecutionHostId: z.string().min(1).max(128) }),
  z.strictObject({ ...base, kind: z.enum(["held", "failed", "cancelled", "expired", "replaced"]),
    reason: z.string().min(1), successorRequestId: z.string().optional() }),
]);

export type TaskLaunchV2Receipt = z.infer<typeof taskLaunchV2ReceiptSchema>;
