import "server-only";

import type { Db } from "../db";

import { EventEmitter } from "node:events";

type PendingPromotionHandler = (
  db: Db,
  pool: "agent" | "flow",
) => Promise<unknown>;

// Wakeups are deliberately advisory. Every reader replays PostgreSQL after a
// wake (and after its bounded timeout), so an event emitted by another web
// process or lost during a restart cannot lose durable stream history.
class RunEventWakeBus {
  private readonly emitter = new EventEmitter();
  private pendingPromotionHandler: PendingPromotionHandler | null = null;

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  registerPendingPromotionHandler(handler: PendingPromotionHandler): void {
    this.pendingPromotionHandler = handler;
  }

  async promotePending(db: Db, pool: "agent" | "flow"): Promise<void> {
    if (!this.pendingPromotionHandler) return;
    await this.pendingPromotionHandler(db, pool);
  }

  wake(runId: string): void {
    this.emitter.emit(runId);
    this.wakeProjection();
  }

  wakeProjection(): void {
    this.emitter.emit("projection-work");
    this.emitter.emit("task-launch-source");
  }

  wakeLaunchSource(): void {
    this.emitter.emit("task-launch-source");
  }

  waitForProjection(timeoutMs: number, signal: AbortSignal): Promise<void> {
    return this.wait("projection-work", timeoutMs, signal);
  }

  waitForLaunchSource(timeoutMs: number, signal: AbortSignal): Promise<void> {
    return this.wait("task-launch-source", timeoutMs, signal);
  }

  wait(runId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const listener = () => cleanup();
      const cleanup = () => {
        if (timeout) clearTimeout(timeout);
        this.emitter.off(runId, listener);
        signal?.removeEventListener("abort", cleanup);
        resolve();
      };

      if (signal?.aborted) {
        resolve();

        return;
      }
      this.emitter.once(runId, listener);
      signal?.addEventListener("abort", cleanup, { once: true });
      timeout = setTimeout(cleanup, timeoutMs);
    });
  }

  waiterCount(runId: string): number {
    return this.emitter.listenerCount(runId);
  }
}

declare global {
  var __maisterRunEventWakeBus: RunEventWakeBus | undefined;
}

export const runEventWakeBus: RunEventWakeBus =
  globalThis.__maisterRunEventWakeBus ?? new RunEventWakeBus();

globalThis.__maisterRunEventWakeBus = runEventWakeBus;
