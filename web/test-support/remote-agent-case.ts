import type { RemoteOperationalHostPair } from "./remote-operational";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { Db } from "@/lib/execution-host/db";
import type {
  PostgresTestDbTemplate,
  StartedPostgresTestDb,
} from "./pg-container";

import { rm } from "node:fs/promises";

import { and, eq, inArray, sql } from "drizzle-orm";
import { onTestFinished, vi } from "vitest";

import { insertActivePrincipal } from "./active-principal";
import { poll } from "./durable-workers-ledger";
import { withEventPump } from "./remote-operational";
import { mkdtempReal } from "./worktree-test-root";

import { startAgentSession } from "@/lib/agents/launch";
import {
  executionAssignments,
  executionCommands,
  executionEvents,
  runSessionIncarnations,
  runs,
} from "@/lib/db/schema";
import { occupiesExecutionHostSlot } from "@/lib/execution-host/host-capacity-evidence";
import { reconcilePromptCommand } from "@/lib/execution-host/prompt-reconciliation";
import { isPermissionResultCommand } from "@/lib/execution-host/permission-handoff-evidence";
import { stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import { recoverWorkspaceInputCaptures } from "@/lib/execution-host/workspace-input-recovery";
import { recoverWorkspacePreparation } from "@/lib/execution-host/workspace-prepare-delivery";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import { resetApplicationLifecycleForTests } from "@/lib/server-lifecycle";

type RemoteHostCase = Readonly<{
  database: StartedPostgresTestDb;
  tmpRoot: string;
  resources: AsyncDisposableStack;
}>;

/** Stop each enrolled host before closing the clone that owns its delivery ledger. */
export async function startRemoteHostCase(
  template: PostgresTestDbTemplate,
): Promise<RemoteHostCase> {
  const resources = new AsyncDisposableStack();

  onTestFinished(() => resources.disposeAsync());
  resources.defer(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  const tmpRoot = await mkdtempReal("maister-remote-agent-");

  resources.defer(() => rm(tmpRoot, { recursive: true, force: true }));
  const database = await template.createDatabase();

  resources.defer(() => database.stop());
  resources.defer(resetApplicationLifecycleForTests);
  resources.defer(stopRuntimeEventConsumers);

  return { database, tmpRoot, resources };
}

export async function startRemoteAgentCase(
  template: PostgresTestDbTemplate,
): Promise<RemoteHostCase & Readonly<{ adminId: string }>> {
  const fixture = await startRemoteHostCase(template);
  const actor = await insertActivePrincipal(fixture.database.db, {
    role: "admin",
  });

  return { ...fixture, adminId: actor.id };
}

type HeldPrompt = Readonly<{
  pair: RemoteOperationalHostPair;
  db: Db;
  runId: string;
  assignmentId: string | null;
  executionHosts: ExecutionHosts;
}>;

async function acceptedPrompt(
  input: HeldPrompt,
): Promise<Readonly<{ id: string; session: string }>> {
  const { db, runId, assignmentId, pair } = input;

  if (!assignmentId)
    throw new Error(`Missing promoted assignment for ${runId}`);

  return poll(
    async () => {
      const [prompt] = await db
        .select({
          id: executionCommands.id,
          session: runSessionIncarnations.acpSessionId,
        })
        .from(executionCommands)
        .innerJoin(
          runSessionIncarnations,
          and(
            eq(runSessionIncarnations.runId, executionCommands.runId),
            eq(
              runSessionIncarnations.executionAssignmentId,
              executionCommands.executionAssignmentId,
            ),
            eq(
              runSessionIncarnations.hostSessionId,
              executionCommands.targetSessionId,
            ),
          ),
        )
        .where(
          and(
            eq(executionCommands.runId, runId),
            eq(executionCommands.executionHostId, pair.hostId),
            eq(executionCommands.executionAssignmentId, assignmentId),
            eq(executionCommands.kind, "session.prompt"),
            eq(executionCommands.state, "accepted"),
          ),
        );

      return prompt?.session
        ? { id: prompt.id, session: prompt.session }
        : null;
    },
    10_000,
    `accepted prompt for ${runId} on ${pair.hostId} assignment ${assignmentId}`,
    100,
  );
}

async function withPromptDriver<T>(
  input: HeldPrompt,
  operation: (
    prompt: Awaited<ReturnType<typeof acceptedPrompt>>,
    signalYield: () => void,
  ) => Promise<T>,
): Promise<T> {
  const { runId, db, assignmentId, executionHosts } = input;

  const controller = new AbortController();
  const session = startAgentSession(runId, {
    db,
    assignmentId,
    executionHosts,
    signal: controller.signal,
  });
  const flow = async (): Promise<T> => {
    try {
      return await operation(await acceptedPrompt(input), () =>
        controller.abort(),
      );
    } catch (error) {
      controller.abort();
      throw error;
    }
  };
  const [question, driver] = await Promise.allSettled([flow(), session]);

  if (question.status === "rejected" && driver.status === "rejected")
    throw new AggregateError(
      [question.reason, driver.reason],
      `Question and driver failed for ${runId}`,
    );
  if (driver.status === "rejected") throw driver.reason;
  if (question.status === "rejected") throw question.reason;

  return question.value;
}

/** A resumed Run still needs the original prompt's terminal proof after parking. */
export async function withParkedPrompt<T>(
  input: HeldPrompt,
  activate: (sessionId: string) => Promise<T>,
): Promise<T> {
  return withEventPump(input.pair, input.runId, async () => {
    const { id, result } = await withPromptDriver(
      input,
      async (prompt, yieldDriver) => {
        const result = await activate(prompt.session);
        const [run] = await input.db
          .select({ status: runs.status })
          .from(runs)
          .where(eq(runs.id, input.runId));

        if (run?.status !== "NeedsInputIdle") {
          throw new Error(
            `Run ${input.runId} did not park after activation (status ${run?.status})`,
          );
        }
        yieldDriver();

        return { id: prompt.id, result };
      },
    );

    await settleParkedPrompt(input, id);

    return result;
  });
}

/** Keep the original driver alive until the scenario has finalized the parked Run. */
export async function withTerminalQuestion<T>(
  input: HeldPrompt,
  activate: () => Promise<T>,
  finalize: (question: T) => Promise<void>,
): Promise<string> {
  return withEventPump(input.pair, input.runId, () =>
    withPromptDriver(input, async ({ id }) => {
      const question = await activate();

      await settleParkedPrompt(input, id);
      await finalize(question);

      return id;
    }),
  );
}

async function settleParkedPrompt(
  input: HeldPrompt,
  id: string,
): Promise<void> {
  // No recovery worker runs in this fixture. Observe the terminal receipt
  // and expiry of any earlier read claim before one production recovery pass.
  await poll(
    async () => {
      const [command] = await input.db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.id, id));

      if (!command || command.executionAssignmentId !== input.assignmentId) {
        throw new Error(`Lost prompt ${id} for Run ${input.runId}`);
      }
      if (isPermissionResultCommand(command)) return true;
      if (command.nextAttemptAt && command.nextAttemptAt.getTime() > Date.now())
        return null;
      const receipt = await input.pair.transport.getCommandReceipt(id);

      if (!receipt || receipt.phase === "accepted") return null;
      if (
        receipt.commandId !== id ||
        receipt.runId !== input.runId ||
        receipt.assignmentEpoch !== command.assignmentEpoch ||
        receipt.kind !== "session.prompt"
      ) {
        throw new Error(
          `Unexpected receipt for prompt ${id} on Run ${input.runId}`,
        );
      }

      const eventId = receipt.evidenceV2?.terminal?.eventId ?? receipt.eventId;

      if (!eventId) return true;
      // A permission request requires canonical projection. Ingestion alone
      // does not bind the terminal event to the parked prompt.
      if (!command.terminalEventId) return null;
      if (command.terminalEventId !== eventId) {
        throw new Error(
          `Terminal event mismatch for prompt ${id} on Run ${input.runId}: projected ${command.terminalEventId}, receipt ${eventId}`,
        );
      }
      const [event] = await input.db
        .select({ id: executionEvents.id })
        .from(executionEvents)
        .where(
          and(
            eq(executionEvents.id, eventId),
            eq(
              executionEvents.executionAssignmentId,
              command.executionAssignmentId,
            ),
          ),
        );

      return event ? true : null;
    },
    10_000,
    `terminal receipt for prompt ${id} on Run ${input.runId}`,
    100,
  );

  const { command, disposition } = await reconcilePromptCommand({
    db: input.db,
    commandId: id,
    lookupReceipt: (commandId) =>
      input.pair.transport.getCommandReceipt(commandId),
  });

  if (disposition !== "settled" || !isPermissionResultCommand(command)) {
    throw new Error(
      `Unsettled parked prompt ${id} on Run ${input.runId} (${disposition}, ${command.state})`,
    );
  }
  await poll(
    async () => {
      const [assignment] = await input.db
        .select({
          occupied: occupiesExecutionHostSlot(),
          reason: executionAssignments.releasedReason,
        })
        .from(executionAssignments)
        .where(eq(executionAssignments.id, command.executionAssignmentId));

      if (assignment?.reason !== "checkpointed") {
        throw new Error(
          `Missing checkpoint for assignment ${command.executionAssignmentId}`,
        );
      }

      return assignment.occupied === false ? true : null;
    },
    5_000,
    `host slot retirement for ${command.executionAssignmentId}`,
    100,
  );
}

/** Drive the missing preparation worker only. The host owns accepted deliveries. */
export async function driveRemotePreparation(
  db: Db,
  pair: RemoteOperationalHostPair,
  runId: string,
  timeoutMs: number,
): Promise<typeof runs.$inferSelect> {
  return poll(
    async () => {
      const queued = await db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, runId),
            eq(executionCommands.executionHostId, pair.hostId),
            eq(executionCommands.state, "queued"),
            inArray(executionCommands.kind, [
              "workspace.prepare",
              "workspace.materialize",
              "workspace.integrity.capture",
              "workspace.integrity.advance",
            ]),
          ),
        );

      for (const command of queued) {
        await recoverWorkspacePreparation(
          db,
          command,
          pair.transport,
          new Date(),
        );
      }
      await recoverWorkspaceInputCaptures(
        db,
        pair.transport,
        (_id, error) => {
          throw error;
        },
        runId,
      );
      await pair.drainEvents(runId);
      const [current] = await db
        .select({
          run: runs,
          ready: workspacePreparationReadySql(sql`${runs.id}`),
        })
        .from(runs)
        .where(eq(runs.id, runId));

      if (!current || current.run.status !== "Pending") {
        throw new Error(
          `Expected pending preparation for ${runId} on ${pair.hostId}, got ${current?.run.status ?? "missing"}`,
        );
      }

      return current.ready ? current.run : null;
    },
    timeoutMs,
    `preparation of ${runId} on ${pair.hostId}`,
    80,
  );
}
