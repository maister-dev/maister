import "server-only";

export {
  assertAssistantCapacityAvailable,
  assertAssistantCapacityAvailableInTransaction,
  assertScratchCapacityAvailable,
  assertScratchCapacityAvailableInTransaction,
  capForPool,
  countLiveAssistantRuns,
  countLiveRuns,
  effectivePoolCap,
  maxConcurrentAgentRunsCap,
  maxConcurrentAssistantRunsCap,
  maxConcurrentRunsCap,
  POOL_RUN_KINDS,
  poolForRunKind,
  scratchCapacityDecision,
  type EffectivePoolCap,
  type PoolCapFence,
  type SchedulerPool,
  type ScratchCapacityDecision,
} from "@/lib/scheduler/capacity";
export { takeSchedulerLock } from "@/lib/scheduler/lock";
export {
  queuedRunFifo,
  scratchPreCreateReadySql,
} from "@/lib/scheduler/promotion-candidates";
export {
  releaseSlotOnIdle,
  tryStartRun,
  type ReleaseSlotOnIdleOptions,
  type TryStartRunResult,
} from "@/lib/scheduler/admission";
export {
  promoteNextPending,
  type PromoteNextPendingOptions,
} from "@/lib/scheduler/promotion-dispatch";
