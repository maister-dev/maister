import type { Db } from "@/lib/execution-host/db";
import type { TransferPredecessorTaskLaunchResult } from "@/lib/tasks/launch-handoff";

import { writeFile } from "node:fs/promises";
import path from "node:path";

import { sql } from "drizzle-orm";
import { expect, vi } from "vitest";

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
