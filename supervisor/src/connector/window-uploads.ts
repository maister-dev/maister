import type { ObjectWindowOffer } from "../../../runtime/execution-host-object-transfer";

import {
  MAX_MULTI_WINDOW_COUNT,
  MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
  MULTI_WINDOW_TICKET_TTL_MS,
} from "../../../runtime/execution-host-object-transfer";
import { MAX_ACTIVE_OBJECT_READS } from "../../../runtime/object-integrity";

export const MAX_PENDING_WINDOW_OFFERS = 2;

export type WindowUploadScope = Readonly<{
  sessionId: string;
  generation: string;
  effectiveOperations: readonly string[];
}>;

export type ActiveWindowUpload = Readonly<{
  nextWindowOffer: (
    windowIndex: number,
    waitSignal: AbortSignal,
  ) => Promise<ObjectWindowOffer>;
  close: (reason?: string) => void;
}>;

type WindowWaiter = {
  resolve: (offer: ObjectWindowOffer) => void;
  reject: (error: Error) => void;
};

type ActiveEntry = {
  correlationId: string;
  attemptId: string;
  queued: Map<number, ObjectWindowOffer>;
  waiters: Map<number, WindowWaiter>;
  seenWindows: Set<number>;
  closed: boolean;
  closeReason: string;
};

type PendingEntry = {
  offer: ObjectWindowOffer;
  timer: NodeJS.Timeout;
};

function assertWindowIndex(windowIndex: number): void {
  if (
    !Number.isSafeInteger(windowIndex) ||
    windowIndex < 0 ||
    windowIndex >= MAX_MULTI_WINDOW_COUNT
  ) {
    throw new Error("Object window index is out of range");
  }
}

function assertOfferInScope(
  offer: ObjectWindowOffer,
  scope: WindowUploadScope,
): void {
  if (
    offer.sessionId !== scope.sessionId ||
    offer.generation !== scope.generation ||
    offer.payload.operation !== "uploadRuntimeObject" ||
    offer.payload.direction !== "toHost" ||
    !scope.effectiveOperations.includes("uploadRuntimeObject") ||
    !scope.effectiveOperations.includes(MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY)
  ) {
    throw new Error("Object window offer is outside the active scope");
  }
  assertWindowIndex(offer.payload.windowIndex);
}

/** Coordinates bounded staged and active multi-window upload offers per control channel. */
export class WindowUploadCoordinator {
  private readonly active = new Map<string, ActiveEntry>();
  private readonly pending = new Map<string, PendingEntry>();
  private closed = false;
  private closeReason = "upload_terminated";

  private assertOpen(): void {
    if (this.closed) {
      throw new Error(this.closeReason);
    }
  }

  private closeEntry(entry: ActiveEntry, reason: string): void {
    if (entry.closed) return;
    entry.closed = true;
    entry.closeReason = reason;
    const error = new Error(reason);

    for (const waiter of entry.waiters.values()) {
      waiter.reject(error);
    }
    entry.waiters.clear();
    entry.queued.clear();
    if (this.active.get(entry.correlationId) === entry) {
      this.active.delete(entry.correlationId);
    }
  }

  /**
   * Validates `offer` against `scope` and delivers it to a matching active upload.
   * Returns `true` when `offer.correlationId` belongs to an active upload (including
   * stale-attempt offers that are ignored), and `false` otherwise.
   */
  deliver(offer: ObjectWindowOffer, scope: WindowUploadScope): boolean {
    this.assertOpen();
    assertOfferInScope(offer, scope);
    const entry = this.active.get(offer.correlationId);

    if (!entry) return false;
    if (entry.attemptId !== offer.payload.attemptId) return true;
    const windowIndex = offer.payload.windowIndex;

    if (entry.seenWindows.has(windowIndex)) {
      throw new Error("Duplicate object window offer index");
    }
    const waiter = entry.waiters.get(windowIndex);

    if (waiter) {
      entry.waiters.delete(windowIndex);
      entry.seenWindows.add(windowIndex);
      waiter.resolve(offer);

      return true;
    }
    if (entry.queued.size >= MAX_MULTI_WINDOW_COUNT) {
      throw new Error("Queued object window offers exceeded limit");
    }
    entry.seenWindows.add(windowIndex);
    entry.queued.set(windowIndex, offer);

    return true;
  }

  /** Stages an initial window-0 offer until its paired upload command arrives or expires. */
  stage(
    offer: ObjectWindowOffer,
    scope: WindowUploadScope,
    ttlMs: number = MULTI_WINDOW_TICKET_TTL_MS,
  ): void {
    this.assertOpen();
    assertOfferInScope(offer, scope);
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error("Invalid object window offer TTL");
    }
    if (offer.payload.windowIndex !== 0) {
      throw new Error("Initial object window offer must start at index 0");
    }
    if (
      this.active.has(offer.correlationId) ||
      this.pending.has(offer.correlationId)
    ) {
      throw new Error("Duplicate object window upload correlation ID");
    }
    if (this.pending.size >= MAX_PENDING_WINDOW_OFFERS) {
      throw new Error("Pending object window offers exceeded limit");
    }
    const correlationId = offer.correlationId;
    let entry: PendingEntry;
    const timer = globalThis.setTimeout(() => {
      if (this.pending.get(correlationId) === entry) {
        this.pending.delete(correlationId);
      }
    }, ttlMs);

    timer.unref();
    entry = { offer, timer };
    this.pending.set(correlationId, entry);
  }

  /** Consumes a staged window-0 offer and cancels its expiration timer. */
  takePending(correlationId: string): ObjectWindowOffer | undefined {
    const entry = this.pending.get(correlationId);

    if (!entry) return undefined;
    globalThis.clearTimeout(entry.timer);
    if (this.pending.get(correlationId) === entry) {
      this.pending.delete(correlationId);
    }

    return entry.offer;
  }

  /** Registers an active multi-window upload after validating scope, index, and capacity. */
  begin(
    firstOffer: ObjectWindowOffer,
    scope: WindowUploadScope,
  ): ActiveWindowUpload {
    this.assertOpen();
    assertOfferInScope(firstOffer, scope);
    if (firstOffer.payload.windowIndex !== 0) {
      throw new Error("Initial object window offer must start at index 0");
    }
    if (
      this.active.has(firstOffer.correlationId) ||
      this.pending.has(firstOffer.correlationId)
    ) {
      throw new Error("Duplicate object window upload correlation ID");
    }
    if (this.active.size >= MAX_ACTIVE_OBJECT_READS) {
      throw new Error("Active object window uploads exceeded limit");
    }
    const entry: ActiveEntry = {
      correlationId: firstOffer.correlationId,
      attemptId: firstOffer.payload.attemptId,
      queued: new Map(),
      waiters: new Map(),
      seenWindows: new Set([0]),
      closed: false,
      closeReason: "upload_terminated",
    };

    this.active.set(firstOffer.correlationId, entry);

    return {
      nextWindowOffer: (windowIndex: number, waitSignal: AbortSignal) => {
        if (
          !Number.isSafeInteger(windowIndex) ||
          windowIndex < 0 ||
          windowIndex >= MAX_MULTI_WINDOW_COUNT
        ) {
          return Promise.reject(
            new Error("Object window index is out of range"),
          );
        }
        if (entry.closed) {
          return Promise.reject(new Error(entry.closeReason));
        }
        if (waitSignal.aborted) {
          return Promise.reject(new Error("window_wait_timeout"));
        }
        const existing = entry.queued.get(windowIndex);

        if (existing) {
          entry.queued.delete(windowIndex);

          return Promise.resolve(existing);
        }
        if (entry.waiters.has(windowIndex)) {
          return Promise.reject(
            new Error("Duplicate waiter for object window index"),
          );
        }

        return new Promise<ObjectWindowOffer>((resolve, reject) => {
          const onAbort = (): void => {
            if (entry.waiters.get(windowIndex) === waiter) {
              entry.waiters.delete(windowIndex);
            }
            reject(new Error("window_wait_timeout"));
          };
          const waiter: WindowWaiter = {
            resolve: (next) => {
              waitSignal.removeEventListener("abort", onAbort);
              resolve(next);
            },
            reject: (error) => {
              waitSignal.removeEventListener("abort", onAbort);
              reject(error);
            },
          };

          entry.waiters.set(windowIndex, waiter);
          waitSignal.addEventListener("abort", onAbort, { once: true });
        });
      },
      close: (reason = "upload_terminated") => {
        this.closeEntry(entry, reason);
      },
    };
  }

  /** Cancels all staged timers and rejects all active window waiters permanently. */
  abortAll(reason = "upload_terminated"): void {
    if (!this.closed) {
      this.closed = true;
      this.closeReason = reason;
    }
    for (const entry of this.pending.values()) {
      globalThis.clearTimeout(entry.timer);
    }
    this.pending.clear();
    for (const entry of [...this.active.values()]) {
      this.closeEntry(entry, reason);
    }
    this.active.clear();
  }
}
