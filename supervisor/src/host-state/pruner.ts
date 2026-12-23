import type { Logger } from "pino";
import type { OutboxBudgetSnapshot } from "../outbox-budget";
import type {
  BoundedPruner,
  BoundedPrunerPass,
  HostState,
  RuntimeEventPruneMode,
} from "./types";

import { retainedAtThreshold } from "../outbox-budget";

import {
  HostRuntimeEventError,
  RUNTIME_EVENT_PRUNE_INTERVAL_MS,
} from "./types";

// Each page is one bounded database write; the next page yields to producers
// and ACKs with `setImmediate`. At most one pass is in flight: a kick during a
// pass is remembered once (`retained_pressure` wins over `grace`) and starts
// the next pass when this one ends. A pass ends when a page prunes nothing or
// `continuePass` says the mode's target is met.
export function startBoundedPruner(input: {
  prunePage: (mode: RuntimeEventPruneMode) => number;
  continuePass: (mode: RuntimeEventPruneMode) => boolean;
  onPassEnd?: (pass: BoundedPrunerPass) => void;
  available: () => boolean;
  reportFailure: (error: unknown) => void;
  logger: Logger;
  message: string;
  intervalMs: number;
}): BoundedPruner {
  let immediate: NodeJS.Immediate | undefined;
  let stopped = false;
  let inPage = false;
  let active: {
    mode: RuntimeEventPruneMode;
    pruned: number;
    pages: number;
  } | null = null;
  let pending: RuntimeEventPruneMode | null = null;

  const endPass = (): void => {
    const pass = active;

    active = null;
    if (pass) input.onPassEnd?.(pass);
    if (pending && !stopped) {
      const next = pending;

      pending = null;
      begin(next);
    }
  };
  const runPage = (): void => {
    immediate = undefined;
    const pass = active;

    if (stopped || !pass) return;
    if (!input.available()) {
      active = null;
      pending = null;

      return;
    }
    let pruned = 0;

    if (input.continuePass(pass.mode)) {
      inPage = true;
      try {
        pruned = input.prunePage(pass.mode);
      } catch (error) {
        active = null;
        pending = null;
        input.reportFailure(error);
        input.logger.error(
          {
            mode: pass.mode,
            reason:
              error instanceof HostRuntimeEventError
                ? error.reason
                : "runtime_storage_failure",
          },
          "runtime-pruner-failed",
        );
        if (input.available()) throw error;

        return;
      } finally {
        inPage = false;
      }
    }
    if (pruned > 0) {
      pass.pruned += pruned;
      pass.pages += 1;
      input.logger.info({ pruned, mode: pass.mode }, input.message);
      if (!stopped) immediate = setImmediate(runPage);

      return;
    }
    endPass();
  };
  const begin = (mode: RuntimeEventPruneMode): void => {
    active = { mode, pruned: 0, pages: 0 };
    immediate = setImmediate(runPage);
  };
  const kick = (mode: RuntimeEventPruneMode): void => {
    // A page's own commit notifies capacity; it never re-kicks its pass.
    if (stopped || inPage) return;
    if (active) {
      if (pending !== "retained_pressure") pending = mode;

      return;
    }
    begin(mode);
  };

  // Boot keeps its synchronous first grace page.
  active = { mode: "grace", pruned: 0, pages: 0 };
  runPage();
  const handle = setInterval(() => kick("grace"), input.intervalMs);

  handle.unref();

  return {
    kick,
    stop() {
      stopped = true;
      clearInterval(handle);
      if (immediate) clearImmediate(immediate);
      active = null;
      pending = null;
    },
  };
}

export function startRuntimeEventPruner(
  state: HostState,
  logger: Logger,
  now: () => Date = () => new Date(),
): () => void {
  const { limits } = state;
  const belowLow = (): boolean => {
    const current = state.runtimeEventPruneState();

    return (
      current.retainedCount < limits.eventLowRows &&
      current.retainedBytes < limits.eventLowBytes
    );
  };
  // In memory: one retained-pressure episode runs from the first sighting of
  // retained rows at soft until a pass leaves them below low (ADR-183 D3).
  let episode: {
    startedAtMs: number;
    retainedBefore: number;
    pruned: number;
    pages: number;
    // The ACK watermark at which a pass last stopped short of low; only a
    // newer ACK can make more rows prunable, so kicks wait for one.
    stalledAt: string | null | undefined;
    stallLogged: boolean;
  } | null = null;
  const pruner = startBoundedPruner({
    prunePage: (mode) =>
      state.pruneAcknowledgedRuntimeEvents(
        new Date(now().getTime() - limits.eventAckGraceMs),
        { mode },
      ),
    continuePass: (mode) => mode === "grace" || !belowLow(),
    onPassEnd: (pass) => {
      void state.operationalIntegrity
        .reclaimAllReleasedWorkspaceSnapshots()
        .catch(() => {});
      if (pass.mode !== "retained_pressure" || !episode) return;
      const current = state.runtimeEventPruneState();

      episode.pruned += pass.pruned;
      episode.pages += pass.pages;
      if (
        current.retainedCount < limits.eventLowRows &&
        current.retainedBytes < limits.eventLowBytes
      ) {
        logger.warn(
          {
            pruned: episode.pruned,
            retainedBefore: episode.retainedBefore,
            retainedAfter: current.retainedCount,
            oldestAgeMs:
              current.oldestRetainedCreatedAt === null
                ? null
                : Math.max(
                    0,
                    now().getTime() -
                      Date.parse(current.oldestRetainedCreatedAt),
                  ),
            pages: episode.pages,
            durationMs: Math.max(0, now().getTime() - episode.startedAtMs),
          },
          "outbox-retained-pressure-prune",
        );
        episode = null;

        return;
      }
      episode.stalledAt = current.acknowledgedThrough;
      if (pass.pruned === 0 && !episode.stallLogged) {
        episode.stallLogged = true;
        logger.warn(
          {
            retainedCount: current.retainedCount,
            unacknowledgedCount: current.unacknowledgedCount,
            acknowledgedThrough: current.acknowledgedThrough,
          },
          "outbox-retained-pressure-prune-stalled",
        );
      }
    },
    available: state.runtimeStorageAvailable,
    reportFailure: state.reportRuntimeStorageFailure,
    logger,
    message: "runtime-event-outbox-pruned",
    intervalMs: RUNTIME_EVENT_PRUNE_INTERVAL_MS,
  });
  const kickOnRetained = (snapshot: OutboxBudgetSnapshot): void => {
    if (
      !retainedAtThreshold(
        snapshot.regular,
        limits.eventSoftBytes,
        limits.eventSoftRows,
      )
    )
      return;
    if (!episode) {
      episode = {
        startedAtMs: now().getTime(),
        retainedBefore: snapshot.regular.retainedCount,
        pruned: 0,
        pages: 0,
        stalledAt: undefined,
        stallLogged: false,
      };
    } else if (
      episode.stalledAt !== undefined &&
      state.runtimeEventPruneState().acknowledgedThrough === episode.stalledAt
    ) {
      return;
    }
    pruner.kick("retained_pressure");
  };
  const unsubscribe = state.subscribeRuntimeCapacity(kickOnRetained);

  kickOnRetained(state.runtimeEventOutboxStats().budget);

  return () => {
    unsubscribe();
    pruner.stop();
  };
}
