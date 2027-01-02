import { z } from "zod";

import { TASK_LAUNCH_HOST_READINESS_DETAILS } from "../../../runtime/execution-host-project-binding";

import { taskLaunchPlacementSchema } from "./launch-schema";

export const TASK_LAUNCH_V2_MEDIA_TYPE = "application/vnd.maister.task-launch.v2+json";
export const TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE = "application/vnd.maister.task-launch.lifecycle.v1+json";
const base = {
  schemaVersion: z.literal(2), requestId: z.string().min(1).max(128), stateVersion: z.number().int().positive(),
};
export const taskLaunchPlacementWaitReasonSchema = z.enum([
  "launch_capacity_wait", "launch_attachment_capacity_wait", "launch_parent_capacity_wait", "launch_execution_host_capacity", "launch_execution_host_limit_required",
  "launch_execution_host_unavailable", "launch_execution_host_draining", "host_pressured",
  "project_binding_required", "host_transport_operations_unavailable", "launch_runner_readiness_required",
]);
export const taskLaunchReadinessDetailSchema = z.enum(TASK_LAUNCH_HOST_READINESS_DETAILS);
const readiness = { readinessDetail: taskLaunchReadinessDetailSchema.optional() };
const placed = {
  ...base,
  intentId: z.string().min(1).max(128), acceptedAt: z.iso.datetime(),
  settingsDigest: z.string().regex(/^[a-f0-9]{64}$/u), placement: taskLaunchPlacementSchema,
  runId: z.string().max(256).nullable(),
  queueReason: taskLaunchPlacementWaitReasonSchema.optional(),
};

export const taskLaunchV2ReceiptSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...base, ...readiness, kind: z.literal("pendingSource"), requestedAt: z.iso.datetime(), deadline: z.iso.datetime(),
    requestedRef: z.string(), placement: taskLaunchPlacementSchema, reason: z.string() }),
  z.strictObject({ ...placed, ...readiness, kind: z.literal("accepted"), actualExecutionHostId: z.null() }),
  z.strictObject({ ...placed, kind: z.literal("bound"), actualExecutionHostId: z.string().min(1).max(128) }),
  z.strictObject({ ...base, kind: z.enum(["held", "failed", "cancelled", "expired", "replaced"]),
    reason: z.string().min(1), successorRequestId: z.string().optional() }),
]);

export type TaskLaunchV2Receipt = z.infer<typeof taskLaunchV2ReceiptSchema>;

export const taskLaunchLifecycleSchema = z.strictObject({
  schemaVersion: z.literal(1),
  receipt: taskLaunchV2ReceiptSchema,
  source: z.strictObject({ requestedRef: z.string().min(1), deadline: z.iso.datetime() }),
  settlement: z.strictObject({
    originalRunId: z.string().min(1),
    runId: z.string().min(1).nullable(),
    terminalOutcome: z.enum(["Done", "Failed", "Crashed", "Abandoned"]),
  }).optional(),
});

export type TaskLaunchLifecycle = z.infer<typeof taskLaunchLifecycleSchema>;
