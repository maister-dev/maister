import type { NativeHost } from "#darwin-host";
import type { ExecutionCommand } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";

import { and, asc, eq, isNotNull } from "drizzle-orm";
import { expect, vi } from "vitest";

import {
  executionCommands,
  executionIsolationBindings,
  runSessionIncarnations,
} from "@/lib/db/schema";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { readCreateIntent } from "@/lib/execution-host/create-intent";
import * as supervisor from "@/lib/supervisor-client";

async function checkpointFirstPrompt(
  db: Db,
  host: NativeHost,
  runId: string,
  attemptId: string,
): Promise<void> {
  const client = await createExecutionHosts({ db }).forRun(runId);
  const [prompt] = await db
    .select({
      target: executionCommands.targetSessionId,
      owner: executionCommands.ownerRef,
      state: executionCommands.state,
    })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, runId),
        eq(executionCommands.kind, "session.prompt"),
      ),
    );

  expect(prompt).toMatchObject({
    state: "succeeded",
    owner: { nodeAttemptId: attemptId, promptOrdinal: 0 },
  });
  const sessionId = prompt.target;

  if (!sessionId) throw new Error("First prompt has no session");
  expect(await client.checkpoint(sessionId)).toMatchObject({
    alreadyCheckpointed: false,
    sessionId,
  });
  const observed = () =>
    db
      .select({
        state: runSessionIncarnations.state,
        execution: executionIsolationBindings.executionId,
        physical: executionIsolationBindings.state,
      })
      .from(runSessionIncarnations)
      .innerJoin(
        executionIsolationBindings,
        eq(executionIsolationBindings.incarnationId, runSessionIncarnations.id),
      )
      .where(
        and(
          eq(runSessionIncarnations.runId, runId),
          eq(runSessionIncarnations.hostSessionId, sessionId),
        ),
      );

  await expect
    .poll(observed, { timeout: 8_000 })
    .toMatchObject([{ state: "checkpointed", physical: "applied" }]);
  const [checkpoint] = await observed();

  if (!checkpoint.execution)
    throw new Error("Checkpoint has no physical execution");
  expect(host.phase(checkpoint.execution)).toBe("retired");
  expect(host.retirementKind(checkpoint.execution)).toBe("scope_empty");
}

type CheckpointHandle = Readonly<{
  hostId: string;
  acpId: string | null;
  session: string;
}>;
type CheckpointSequence = Readonly<{
  first: CheckpointHandle;
  second: CheckpointHandle;
  creates: readonly (Pick<ExecutionCommand, "id" | "state"> & {
    resume: string | undefined;
  })[];
}>;

export async function readCheckpointSuccessors(
  db: Db,
  host: NativeHost,
  runId: string,
  nodeAttemptId: string,
): Promise<CheckpointSequence> {
  const incarnations = await db
    .select({
      hostId: runSessionIncarnations.hostSessionId,
      acpId: runSessionIncarnations.acpSessionId,
      session: runSessionIncarnations.runSessionId,
    })
    .from(runSessionIncarnations)
    .where(
      and(
        eq(runSessionIncarnations.runId, runId),
        isNotNull(runSessionIncarnations.acpSessionId),
      ),
    )
    .orderBy(asc(runSessionIncarnations.createdAt));

  expect(incarnations).toHaveLength(2);
  const [first, second] = incarnations;

  expect(second.session).toBe(first.session);
  expect(first.acpId).toEqual(expect.any(String));
  expect(second.acpId).toEqual(expect.any(String));
  const commands = await db
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, runId),
        eq(executionCommands.kind, "session.create"),
      ),
    )
    .orderBy(asc(executionCommands.createdAt));
  const creates = commands.map((row, index) => {
    const {
      intent,
      envelope: { payload },
    } = readCreateIntent(row, host.capability.hostKey);

    if (!intent.isolationIntent)
      throw new Error("Missing isolation on corrective create");
    if (row.state === "failed") expect(row.lastError?.code).toBe("CHECKPOINT");
    expect(intent.owner).toEqual({
      variant: "node",
      nodeAttemptId,
      promptOrdinal: index,
    });
    expect(row.executionAssignmentId).toBe(commands[0].executionAssignmentId);
    expect(intent.isolationIntent.target).toEqual(
      commands[0].createIntent?.isolationIntent?.target,
    );
    expect(payload.executionWorkspaceId).toBe(
      intent.isolationIntent.target.workspace?.id,
    );

    return {
      id: row.id,
      state: row.state,
      resume: payload.resumeSessionId,
    };
  });

  return { first, second, creates };
}

/** Delay only the first verification until the real checkpoint and its terminal event are durable. */
export async function runWithCheckpoint(
  db: Db,
  host: NativeHost,
  run: () => Promise<string>,
): Promise<string> {
  const verify = supervisor.verifyWorkspaceOutputs;
  const reads = vi.spyOn(supervisor, "getCommandReceipt");
  const creates = vi.spyOn(supervisor, "createSessionEnveloped");
  const observed = vi
    .spyOn(supervisor, "verifyWorkspaceOutputs")
    .mockImplementation(async (handle, request) => {
      if (
        request.payload.mode === "verify" &&
        request.payload.promptOrdinal === 0
      ) {
        await checkpointFirstPrompt(
          db,
          host,
          request.runId,
          request.payload.nodeAttemptId,
        );
      }

      return verify(handle, request);
    });

  try {
    const runId = await run();

    // Web must collect the predecessor's actual v2 exit before sending each successor.
    expect(creates.mock.calls.length).toBeGreaterThan(1);
    for (const [index, [previous]] of creates.mock.calls
      .slice(0, -1)
      .entries()) {
      const priorRead = reads.mock.calls.findIndex(
        ([id], i) =>
          id === previous.command.id &&
          reads.mock.invocationCallOrder[i] <
            creates.mock.invocationCallOrder[index + 1],
      );

      expect(priorRead).toBeGreaterThanOrEqual(0);
      expect(reads.mock.settledResults[priorRead]).toMatchObject({
        type: "fulfilled",
        value: {
          receiptVersion: 2,
          commandId: previous.command.id,
          runId,
          isolationRetirement: {
            reason: "scope_empty",
            owner: { commandId: previous.command.id },
          },
        },
      });
    }

    return runId;
  } finally {
    observed.mockRestore();
    creates.mockRestore();
    reads.mockRestore();
  }
}
