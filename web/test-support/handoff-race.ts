import type { Db } from "@/lib/execution-host/db";
import type { TransferPredecessorTaskLaunchResult } from "@/lib/tasks/launch-handoff";

import { writeFile } from "node:fs/promises";
import path from "node:path";

import { eq, sql } from "drizzle-orm";
import { expect, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import * as handoff from "@/lib/tasks/launch-handoff";
import * as worktree from "@/lib/worktree";
import { createDeterministicBarrier } from "./remote-operational";

/** Pause a same-key retry after its initial receipt miss. The accepted handoff
 * must win over a now-stale checkout, even if the retry fails during preview. */
export async function raceHandoffAtSeedRead(
  db: Db,
  worktreePath: string,
  submit: () => Promise<TransferPredecessorTaskLaunchResult>,
): Promise<TransferPredecessorTaskLaunchResult> {
  const gate = createDeterministicBarrier("handoff receipt missed");
  const read = worktree.statusPorcelain;
  const schedulerFree: boolean[] = [];
  const probe = vi.spyOn(worktree, "statusPorcelain")
    .mockImplementationOnce(async (args) => {
      await gate.enter();

      return read(args);
    })
    .mockImplementation(async (args) => {
      const observed = await db.execute<{ free: boolean }>(
        sql`SELECT pg_try_advisory_xact_lock(${0x6d61_6973}) AS free`,
      );

      schedulerFree.push(observed.rows[0].free);

      return read(args);
    });
  const retry = submit();

  try {
    await gate.awaitReached();
    const accepted = await submit();

    await writeFile(path.join(worktreePath, "after-transfer.txt"), "unpublished work");
    gate.release();
    await expect(retry).resolves.toMatchObject({
      kind: "replayed",
      receipt: { intentId: accepted.receipt.intentId },
    });
    // Both preview and the final Git observation must release the scheduler.
    expect(schedulerFree.length).toBeGreaterThanOrEqual(2);
    expect(schedulerFree).not.toContain(false);

    return accepted;
  } finally {
    gate.release();
    probe.mockRestore();
    await Promise.allSettled([retry]);
  }
}

export async function dirtyCheckoutDuringHandoff<T>(
  db: Db,
  worktreePath: string,
  resource: "task reservation" | "workspace" | "task row" | "project grant" | "ACP runner" | "execution host",
  submit: () => Promise<T>,
): Promise<T> {
  const transfer = handoff.transferPredecessorTaskLaunchReservation;
  const admission = vi.spyOn(handoff, "transferPredecessorTaskLaunchReservation");
  let pending: Promise<T> | undefined;

  try {
    await db.transaction(async (lock) => {
      // Acquire only after preparation. An earlier grant lock could stall
      // the initial permission check, before either seed observation.
      admission.mockImplementationOnce(async (...args) => {
        const { predecessorRunId: runId, prepared } = args[1];

        if (prepared.kind === "replayed") throw new Error("Expected a new admission");
        const { projectId, request: { taskId } } = prepared;

        if (resource === "task reservation") {
          await lock.execute(sql`SELECT pg_advisory_xact_lock(1818326383, hashtext(${taskId}))`);
        } else if (resource === "workspace") {
          await lock.select({ id: schema.workspaces.id }).from(schema.workspaces)
            .where(eq(schema.workspaces.runId, runId)).for("update");
        } else if (resource === "task row") {
          await lock.select({ id: schema.tasks.id }).from(schema.tasks)
            .where(eq(schema.tasks.id, taskId)).for("update");
        } else if (resource === "ACP runner") {
          await lock.select({ id: schema.platformAcpRunners.id }).from(schema.platformAcpRunners).for("update");
        } else if (resource === "execution host") {
          if (!prepared.verifiedSource) throw new Error("Expected a versioned handoff");
          await lock.select({ id: schema.executionHosts.id }).from(schema.executionHosts)
            .where(eq(schema.executionHosts.id, prepared.verifiedSource.sourceHost.hostId)).for("update");
        } else {
          await lock.select({ id: schema.projects.id }).from(schema.projects)
            .where(eq(schema.projects.id, projectId)).for("update");
        }

        return transfer(...args);
      });
      pending = submit();
      let finished = false;
      const finish = (): void => { finished = true; };

      void pending.then(finish, finish);

      // pg_stat_activity can retain a transaction snapshot from before the
      // competing pool client connected. Wait for the live blocker without
      // the scheduler or request-key locks held across the row wait.
      await expect.poll(async () => {
        const observed = await lock.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM pg_locks waiter
          WHERE NOT waiter.granted AND pg_backend_pid() = ANY(pg_blocking_pids(waiter.pid))
          AND NOT EXISTS (SELECT 1 FROM pg_locks held WHERE held.pid = waiter.pid
            AND held.locktype = 'advisory' AND held.granted)`);

        if (finished)
          throw new Error("Handoff completed before lock contention");

        return observed.rows[0].n;
      }, { timeout: 5_000 }).toBeGreaterThan(0);
      await writeFile(path.join(worktreePath, "late.txt"), "private changes");
    });

    if (!pending) throw new Error("Missing handoff request");

    return await pending;
  } finally {
    admission.mockRestore();
    if (pending) await Promise.allSettled([pending]);
  }
}
