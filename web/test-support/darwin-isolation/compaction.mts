import type { NativeHost, NativeReceiptHost } from "#darwin-host";
import type { CommandRetirementAck } from "@/lib/execution-host/contracts";
import type { Db } from "@/lib/execution-host/db";

import { and, eq, sql } from "drizzle-orm";
import { expect } from "vitest";

import {
  executionCommands,
  executionEventStreams,
  executionHosts,
  executionIsolationBindings,
  runSessionIncarnations,
  runs,
} from "@/lib/db/schema";
import { createExecutionHosts } from "@/lib/execution-host/client";
import {
  applyCreateAck,
  OwnedCreateResultSchema,
} from "@/lib/execution-host/create-ack";
import { defaultTransport } from "@/lib/execution-host/default-transport";
import {
  COMMAND_REPLAY_GRACE_DAYS,
  retireEligibleCommands,
} from "@/lib/execution-host/retirement";

const DAY_MS = 24 * 60 * 60 * 1_000;

/** Interrupt the manager transaction only after the native receipt is compacted. */
export async function verifyNativeCompactionAcrossRestart(
  db: Db,
  supervisor: NativeHost,
  runId: string,
  restart: () => Promise<NativeReceiptHost>,
): Promise<void> {
  const commands = () =>
    db.select().from(executionCommands).where(eq(executionCommands.runId, runId));
  const incarnations = () =>
    db.select().from(runSessionIncarnations).where(eq(runSessionIncarnations.runId, runId));
  const [binding] = await db
    .select()
    .from(executionIsolationBindings)
    .where(eq(executionIsolationBindings.runId, runId));
  if (!binding?.commandId || !binding.executionId || !binding.sessionName)
    throw new Error("The native fixture requires an applied isolation binding");
  const { executionId, sessionName } = binding;
  const readCommand = async () =>
    (await commands()).find(({ id }) => id === binding.commandId);
  const readBinding = async () =>
    (await db.select().from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.id, binding.id)))[0];
  const command = await readCommand();
  if (!command?.completedAt)
    throw new Error("The native fixture requires a completed protected create");
  expect(command).toMatchObject({ state: "succeeded", retiredAt: null });
  expect(binding).toMatchObject({ state: "retired", compactedAt: null });

  const wire = defaultTransport();
  const original = (await wire.getCommandReceipt(command.id))?.evidenceV2;
  const terminal = original?.terminal;
  const proof = original?.isolationRetirement;
  if (!original || !terminal || !proof)
    throw new Error("Missing authenticated native retirement receipt");
  expect(proof.reason).toBe("scope_empty");
  const lateCreate = OwnedCreateResultSchema.parse(terminal.result);

  await expect.poll(async () => {
    const [stream] = await db
      .select({ confirmed: executionEventStreams.lastAckConfirmedSequence })
      .from(executionEventStreams)
      .where(and(
        eq(executionEventStreams.executionHostId, command.executionHostId),
        eq(executionEventStreams.streamId, terminal.streamId),
      ));
    return (stream?.confirmed ?? -1n) >= BigInt(terminal.sequence);
  }, { timeout: 8_000 }).toBe(true);

  const earliestRetirement = command.completedAt.getTime() +
    COMMAND_REPLAY_GRACE_DAYS * DAY_MS;
  const now = new Date(earliestRetirement + DAY_MS);
  const acknowledgements: CommandRetirementAck[] = [];
  const sweep = (at: Date) => {
    const transport = defaultTransport();
    const hosts = createExecutionHosts({
      db,
      transport: {
        ...transport,
        async retireCommand(id, request) {
          const reply = await transport.retireCommand(id, request);
          if (id === command.id) acknowledgements.push(reply);
          return reply;
        },
      },
    });
    return retireEligibleCommands({ db, hosts, now: at });
  };

  // Finish the fixture Run explicitly and advance only the manager's observed time.
  await expect(sweep(now)).resolves.toMatchObject({ reasons: { run_retained: expect.any(Number) } });
  await db.update(runs).set({ status: "Done" }).where(eq(runs.id, runId));
  await expect(sweep(new Date(earliestRetirement - 1)))
    .resolves.toMatchObject({ reasons: { replay_grace: expect.any(Number) } });
  expect(acknowledgements).toEqual([]);

  await db.execute(sql`
    CREATE FUNCTION fail_native_fixture_compaction() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      RAISE check_violation USING CONSTRAINT='native_fixture_compaction_fault';
    END $$;
    CREATE TRIGGER fail_native_fixture_compaction
      BEFORE UPDATE OF compacted_at ON execution_isolation_bindings
      FOR EACH ROW EXECUTE FUNCTION fail_native_fixture_compaction()
  `);
  try {
    const pass = await sweep(now);
    expect(pass.reasons.manager_compaction_failed).toBe(1);
    expect(acknowledgements).toEqual([expect.objectContaining({
      commandId: command.id,
      requestSha256: original.requestSha256,
      phase: "completed",
      compacted: true,
    })]);
    expect(await readCommand()).toEqual(command);
    expect(await readBinding()).toEqual(binding);
  } finally {
    await db.execute(sql`
      DROP TRIGGER fail_native_fixture_compaction ON execution_isolation_bindings;
      DROP FUNCTION fail_native_fixture_compaction()
    `);
  }

  const tombstone = (await wire.getCommandReceipt(command.id))?.evidenceV2;
  expect(tombstone).toEqual({
    ...original,
    terminal: { ...terminal, result: { retired: true } },
  });
  const beforeIncarnations = await incarnations();
  const beforeCreateAndPromptIds = (await commands())
    .filter(({ kind }) => kind === "session.create" || kind === "session.prompt")
    .map(({ id }) => id).sort();

  const reopened = await restart();
  expect(reopened.capability).toEqual({
    ...supervisor.capability,
    bootId: reopened.capability.bootId,
  });
  expect(reopened.capability.bootId).not.toBe(supervisor.capability.bootId);
  expect(reopened.processPhases(runId)).toEqual(["released"]);
  expect(reopened.phase(executionId)).toBe("retired");
  expect(reopened.retirementKind(executionId)).toBe("scope_empty");
  expect(reopened.isScopeCompacted(executionId)).toBe(true);
  const replay = await defaultTransport().getCommandReceipt(command.id);
  expect(replay?.evidenceV2).toEqual(tombstone);
  expect(replay?.evidenceV2?.isolationRetirement).toEqual(proof);

  await expect(sweep(now)).resolves.toMatchObject({ retired: 1, failed: 0 });
  expect(acknowledgements).toEqual([
    expect.objectContaining({ compacted: true }),
    { ...acknowledgements[0], compacted: false },
  ]);
  const [attestedHost] = await db.select().from(executionHosts)
    .where(eq(executionHosts.id, command.executionHostId));
  expect(attestedHost.lastBootId).toBe(reopened.capability.bootId);
  const compacted = await readCommand();
  const compactedBinding = await readBinding();
  expect(compacted).toEqual({
    ...command,
    retiredAt: now,
    updatedAt: now,
    requestCanonicalJson: null,
    createIntent: null,
    receiptEvidence: null,
    result: null,
    lastError: null,
    payload: {},
  });
  expect(compactedBinding).toEqual({
    ...binding,
    compactedAt: now,
    isolationIntent: null,
  });

  await expect(db.transaction((tx) => applyCreateAck(tx, {
    commandId: command.id,
    runId,
    assignmentId: command.executionAssignmentId,
    sessionName,
    nodeAttemptId: null,
    result: { ...lateCreate, steeringSupported: lateCreate.steeringSupported ?? null },
  }))).rejects.toMatchObject({ details: { invariant: "isolation_ack_mismatch" } });
  await expect(sweep(new Date(now.getTime() + 1_000)))
    .resolves.toMatchObject({ retired: 0, failed: 0 });
  expect(acknowledgements).toHaveLength(2);
  expect(await readCommand()).toEqual(compacted);
  expect(await readBinding()).toEqual(compactedBinding);
  expect(await incarnations()).toEqual(beforeIncarnations);
  expect(reopened.processPhases(runId)).toEqual(["released"]);
  expect((await commands())
    .filter(({ kind }) => kind === "session.create" || kind === "session.prompt")
    .map(({ id }) => id).sort()).toEqual(beforeCreateAndPromptIds);
}
