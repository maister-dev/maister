import { z } from "zod";

import { WORKSPACE_GIT_RECOVERY } from "./execution-host-profile";
import { GIT_OBJECT_ID } from "./wait-head";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);
const generation = z.int().positive();
const checkpointId = z.guid();
const sha = z.string().regex(GIT_OBJECT_ID);
const identity = {
  variant: z.literal(WORKSPACE_GIT_RECOVERY),
  actorId: id,
  claimId: id,
  fence: generation,
  runId: id,
  assignmentId: z.guid(),
  assignmentEpoch: generation,
  hostId: id,
  storeId: id,
  checkpointId,
  expectedTree: sha,
};
const observedState = {
  ...identity,
  expectedHead: sha,
  indexDigest: z.string().regex(/^[0-9a-f]{64}$/u),
};
const checkpointRecovery = z.strictObject({
  ...observedState,
  action: z.literal("gate_chat_baseline"),
});
export const dirtyRecoverySchema = z.strictObject({
  ...observedState,
  action: z.literal("dirty_resolution"),
  choice: z.enum(["commit", "discard", "proceed"]),
});
export type DirtyRecovery = z.infer<typeof dirtyRecoverySchema>;
const restoreRecovery = z.strictObject({
  ...identity,
  action: z.enum([
    "restart",
    "rework",
    "takeover_return",
    "gate_chat_rollback",
  ]),
});
export const recoveryClaimSchema = z.union([
  restoreRecovery,
  checkpointRecovery,
  dirtyRecoverySchema,
]);
export type RecoveryClaim = z.infer<typeof recoveryClaimSchema>;

export const checkpointPayloadSchema = z.strictObject({
  generation,
  recovery: z.union([checkpointRecovery, dirtyRecoverySchema]).optional(),
});
export const restorePayloadSchema = z
  .strictObject({
    generation,
    checkpointId,
    policy: z.literal("fresh-attempt").optional(),
    recovery: restoreRecovery.optional(),
  })
  .refine(
    (value) =>
      !value.recovery ||
      (value.recovery.checkpointId === value.checkpointId &&
        value.policy === undefined),
  );
export type RecoveryCheckpointPayload = z.infer<typeof checkpointPayloadSchema>;
export type RecoveryRestorePayload = z.infer<typeof restorePayloadSchema>;
