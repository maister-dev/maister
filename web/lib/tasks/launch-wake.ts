import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchReceipt } from "./launch-types";

import { after } from "next/server";
import pino from "pino";

import {
  dispatchTaskLaunchIntent,
  reconcileTaskLaunchIntents,
} from "./launch-dispatch";

import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "task-launch-wake",
  level: process.env.LOG_LEVEL ?? "info",
});

/** Next owns the callback lifetime; durable recovery owns a missed or failed wake. */
export function wakeAcceptedTaskLaunch(
  db: Db,
  receipt: TaskLaunchReceipt,
): void {
  if (!["queued", "preparing", "run_bound"].includes(receipt.state)) return;
  runEventWakeBus.wakeProjection();
  after(async () => {
    try {
      await dispatchTaskLaunchIntent(db, receipt.intentId);
    } catch (error) {
      log.error(
        { intentId: receipt.intentId, ...queryErrorDiagnostics(error) },
        "task-launch-wake-failed",
      );
      throw new MaisterError("CRASH", "Accepted launch requires recovery", {
        details: { reason: "launch_wake_failed", intentId: receipt.intentId },
      });
    }
  });
}

/** Cancellation or capacity change releases slots after commit; wake the bounded queue reconciler. */
export function wakeTaskLaunchQueue(db: Db): void {
  runEventWakeBus.wakeProjection();
  try {
    after(async () => {
      try {
        await reconcileTaskLaunchIntents(db);
      } catch (error) {
        log.error(
          queryErrorDiagnostics(error),
          "task-launch-queue-wake-failed",
        );
        throw new MaisterError("CRASH", "Task launch queue requires recovery", {
          details: { reason: "launch_queue_wake_failed" },
        });
      }
    });
  } catch {
    // Non-request background callers rely on runEventWakeBus.wakeProjection()
    // plus the durable task-launch worker and system_sweep backstop.
  }
}
