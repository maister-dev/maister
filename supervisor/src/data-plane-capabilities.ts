import { z } from "zod";
import { STRUCTURED_ASK_FILE_RUNNER } from "../../runtime/structured-ask-capability";

const qualifiedRunners = z.array(z.string().regex(STRUCTURED_ASK_FILE_RUNNER))
  .min(1).max(20).refine((runners) => new Set(runners).size === runners.length);

// Additive Stage B discovery starts conservatively. Each feature flips only in
// the task that exposes its complete durable implementation; `/health` stays
// protocol v1 so an old web process remains compatible with a new supervisor.
export const EXECUTION_HOST_DATA_PLANE_VERSION = "execution-host-data-plane.v1";
export const EXECUTION_HOST_CAPABILITY_LIMITS = {
  maxEventBytes: 1_048_576,
  maxObjectBytes: 26_214_400,
  maxReplayBatch: 500,
} as const;

export const ExecutionHostCapabilitiesSchema = z
  .object({
    dataPlaneVersion: z.literal(EXECUTION_HOST_DATA_PLANE_VERSION),
    eventStream: z.boolean(),
    asyncPrompt: z.boolean(),
    runtimeObjects: z.boolean(),
    structuredAskMediaVersion: z.literal(2).optional(),
    structuredAskFileRunners: qualifiedRunners.optional(),
    limits: z
      .object({
        maxEventBytes: z.literal(
          EXECUTION_HOST_CAPABILITY_LIMITS.maxEventBytes,
        ),
        maxObjectBytes: z.literal(
          EXECUTION_HOST_CAPABILITY_LIMITS.maxObjectBytes,
        ),
        maxReplayBatch: z.literal(
          EXECUTION_HOST_CAPABILITY_LIMITS.maxReplayBatch,
        ),
      })
      .strict(),
  })
  .strict();

export type ExecutionHostCapabilities = z.infer<
  typeof ExecutionHostCapabilitiesSchema
>;

export function executionHostCapabilities(): ExecutionHostCapabilities {
  const configured = process.env.MAISTER_STRUCTURED_ASK_FILE_RUNNERS;
  const fileRunners = configured
    ? qualifiedRunners.parse(configured.split(",").map((runner) => runner.trim()))
    : undefined;

  return {
    dataPlaneVersion: EXECUTION_HOST_DATA_PLANE_VERSION,
    eventStream: true,
    asyncPrompt: true,
    runtimeObjects: true,
    ...(fileRunners ? { structuredAskMediaVersion: 2 as const, structuredAskFileRunners: fileRunners } : {}),
    limits: EXECUTION_HOST_CAPABILITY_LIMITS,
  };
}
