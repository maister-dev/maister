import type { NativeHost } from "#darwin-host";
import type { Db } from "@/lib/execution-host/db";

import { and, eq } from "drizzle-orm";
import pino from "pino";
import { expect } from "vitest";

import {
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  runSessionIncarnations,
} from "@/lib/db/schema";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { foldProtectedCreateReceipt } from "@/lib/execution-host/protected-create-receipt";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";

/** Observe the actual exit on both sides before replaying the original create receipt. */
export async function verifyNativeRetirement(
  db: Db,
  supervisor: NativeHost,
  runId: string,
): Promise<void> {
  const bindings = () =>
    db
      .select({
        id: executionIsolationBindings.id,
        commandId: executionIsolationBindings.commandId,
        incarnationId: executionIsolationBindings.incarnationId,
        executionId: executionIsolationBindings.executionId,
        state: executionIsolationBindings.state,
        retirementKind: executionIsolationBindings.retirementKind,
        retirementDigest: executionIsolationBindings.retirementDigest,
        physicalRetiredAt: executionIsolationBindings.physicalRetiredAt,
        nextRetryAt: executionIsolationBindings.nextRetryAt,
        holdReason: executionIsolationBindings.holdReason,
      })
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.runId, runId));
  const incarnations = () =>
    db
      .select({
        id: runSessionIncarnations.id,
        state: runSessionIncarnations.state,
      })
      .from(runSessionIncarnations)
      .where(eq(runSessionIncarnations.runId, runId));
  const creates = () =>
    db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "session.create"),
        ),
      );
  const [command] = await creates();
  const [host] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, command.executionHostId));
  const [initial] = await bindings();

  if (!initial.executionId || !initial.incarnationId)
    throw new Error("Missing applied native binding");
  expect(initial).toMatchObject({
    commandId: command.id,
    state: "applied",
    physicalRetiredAt: null,
    retirementDigest: null,
  });
  await expect
    .poll(() => supervisor.processPhases(runId), { timeout: 8_000 })
    .toEqual(["released"]);
  expect(supervisor.phase(initial.executionId)).toBe("retired");
  expect(supervisor.retirementKind(initial.executionId)).toBe("scope_empty");
  await expect.poll(incarnations, { timeout: 8_000 }).toMatchObject([
    {
      id: initial.incarnationId,
      state: expect.stringMatching(/^(exited|deleted)$/u),
    },
  ]);
  const closed = await incarnations();
  const wire = transportForExecutionHost(host);
  const receipt = await wire.getCommandReceipt(command.id);
  const proof = receipt?.evidenceV2?.isolationRetirement;

  if (!proof) throw new Error("Missing v2 physical retirement receipt");
  expect(proof).toMatchObject({
    reason: "scope_empty",
    executionId: initial.executionId,
    owner: { commandId: command.id },
    target: {
      storeId: supervisor.capability.storeId,
      bootId: supervisor.capability.bootId,
    },
  });
  expect(await recoverExecutionCommands({ db })).toMatchObject({
    folded: 1,
    redelivered: 0,
    errors: [],
  });
  const retired = await bindings();

  expect(retired).toMatchObject([
    {
      id: initial.id,
      state: "retired",
      incarnationId: initial.incarnationId,
      executionId: initial.executionId,
      retirementKind: proof.reason,
      physicalRetiredAt: new Date(proof.observedAt),
      retirementDigest: proof.evidenceDigest,
      holdReason: null,
      nextRetryAt: null,
    },
  ]);
  const replay = await wire.getCommandReceipt(command.id);

  expect(replay?.evidenceV2?.isolationRetirement).toEqual(proof);
  expect(
    await foldProtectedCreateReceipt(db, command, host, replay, {
      logger: pino({ name: "native-retirement" }),
      now: new Date(),
    }),
  ).toBe("retired");
  expect(await recoverExecutionCommands({ db })).toMatchObject({
    folded: 0,
    redelivered: 0,
    errors: [],
  });
  expect(await bindings()).toEqual(retired);
  expect(await incarnations()).toEqual(closed);
  expect((await creates()).map((row) => row.id)).toEqual([command.id]);
  expect(supervisor.launches()).toBe(1);
}
