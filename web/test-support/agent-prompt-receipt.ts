import type { DatabaseFaultBarrier } from "./fault-barriers";
import type { Db } from "@/lib/execution-host/db";

import { and, eq } from "drizzle-orm";
import { expect } from "vitest";

import { poll } from "./durable-workers-ledger";

import {
  agentTurns,
  executionCommands,
  executionEventConsumers,
  executionEvents,
  runSessionIncarnations,
  runs,
} from "@/lib/db/schema";
import { CANONICAL_PROJECTION_CONSUMERS } from "@/lib/execution-host/events/projection-consumers";

// Inspect the turn and its current binding in one snapshot. A delayed create
// can have an incarnation before the prompt command exists.
export async function expectAcceptedAgentResume(
  db: Db,
  runId: string,
  ordinal: number,
): Promise<void> {
  const started = performance.now();
  let previous: string | undefined;
  let transitions = 0;

  await expect
    .poll(
      async () => {
        const rows = await db
          .select({
            ordinal: agentTurns.ordinal,
            variant: agentTurns.variant,
            turn: agentTurns.state,
            epoch: agentTurns.assignmentEpoch,
            incarnation: runSessionIncarnations.state,
            kind: executionCommands.kind,
            command: executionCommands.state,
            owner: executionCommands.ownerKind,
            lifecycle: executionEventConsumers.state,
            attempts: executionEventConsumers.attempts,
          })
          .from(runs)
          .leftJoin(
            agentTurns,
            and(eq(agentTurns.runId, runs.id), eq(agentTurns.ordinal, ordinal)),
          )
          .leftJoin(
            runSessionIncarnations,
            and(
              eq(runSessionIncarnations.runId, runs.id),
              eq(
                runSessionIncarnations.executionAssignmentId,
                runs.executionAssignmentId,
              ),
              eq(runSessionIncarnations.runSessionId, agentTurns.runSessionId),
              eq(
                runSessionIncarnations.assignmentEpoch,
                agentTurns.assignmentEpoch,
              ),
            ),
          )
          .leftJoin(
            executionCommands,
            and(
              eq(executionCommands.id, agentTurns.commandId),
              eq(executionCommands.runId, runs.id),
              eq(
                executionCommands.executionAssignmentId,
                runs.executionAssignmentId,
              ),
              eq(executionCommands.assignmentEpoch, agentTurns.assignmentEpoch),
              eq(
                executionCommands.targetSessionId,
                runSessionIncarnations.hostSessionId,
              ),
              eq(agentTurns.incarnationId, runSessionIncarnations.id),
            ),
          )
          .leftJoin(
            executionEventConsumers,
            and(
              eq(executionEventConsumers.runId, runs.id),
              eq(
                executionEventConsumers.consumerName,
                CANONICAL_PROJECTION_CONSUMERS.lifecycle,
              ),
            ),
          )
          .where(eq(runs.id, runId));

        if (
          process.env.MAISTER_TEST_RESOURCE_METRICS === "1" &&
          transitions < 16
        ) {
          const current = JSON.stringify(rows);

          if (previous !== current) {
            previous = current;
            transitions++;
            process.stderr.write(
              JSON.stringify({
                event: "agent-resume-observation",
                invocationId: process.env.MAISTER_TEST_WORKTREE_INVOCATION_ID,
                runId,
                ordinal,
                elapsedMs: Math.round(performance.now() - started),
                transitions,
                state: rows[0],
                count: rows.length,
              }) + "\n",
            );
          }
        }

        return rows;
      },
      { timeout: 30000, interval: 25 },
    )
    .toEqual([
      expect.objectContaining({
        ordinal,
        variant: "resume",
        turn: "dispatched",
        kind: "session.prompt",
        command: "accepted",
        owner: "agent_turn",
      }),
    ]);
}

// Keep the original prompt deadline running during the induced projection
// failure. The host may already accept the prompt in the "created" state.
async function retryBlockedActivation(
  db: Db,
  runId: string,
  activation: DatabaseFaultBarrier,
): Promise<string> {
  await activation.awaitReached();
  const eventId = await poll(
    async () => {
      const [consumer] = await db
        .select({
          state: executionEventConsumers.state,
          attempts: executionEventConsumers.attempts,
          failure: executionEventConsumers.lastError,
        })
        .from(executionEventConsumers)
        .where(
          and(
            eq(executionEventConsumers.runId, runId),
            eq(
              executionEventConsumers.consumerName,
              CANONICAL_PROJECTION_CONSUMERS.lifecycle,
            ),
          ),
        );

      if (consumer?.state === "ready") return null;
      expect(consumer).toMatchObject({
        state: "retrying",
        attempts: 1,
        failure: { reason: "projection_failure", eventId: expect.any(String) },
      });
      const id = consumer.failure?.eventId;

      if (typeof id !== "string")
        throw new Error("Missing lifecycle retry event");

      return id;
    },
    30000,
    "blocked session activation retry",
    25,
  );

  await activation.release();
  await activation.close();

  return eventId;
}

export async function expectRetriedAgentResume(
  db: Db,
  runId: string,
  ordinal: number,
  activation: DatabaseFaultBarrier,
): Promise<void> {
  const [retry, accepted] = await Promise.allSettled([
    retryBlockedActivation(db, runId, activation),
    expectAcceptedAgentResume(db, runId, ordinal),
  ]);

  if (retry.status === "rejected" && accepted.status === "rejected") {
    throw new AggregateError(
      [retry.reason, accepted.reason],
      "Activation retry and prompt acceptance both failed",
    );
  }
  if (retry.status === "rejected") throw retry.reason;
  if (accepted.status === "rejected") throw accepted.reason;

  await expect
    .poll(
      () =>
        db
          .select({
            event: executionEvents.eventType,
            incarnation: runSessionIncarnations.state,
            ordinal: agentTurns.ordinal,
          })
          .from(executionEvents)
          .innerJoin(
            runSessionIncarnations,
            eq(
              executionEvents.runSessionIncarnationId,
              runSessionIncarnations.id,
            ),
          )
          .innerJoin(
            agentTurns,
            eq(agentTurns.incarnationId, runSessionIncarnations.id),
          )
          .where(
            and(
              eq(executionEvents.runId, runId),
              eq(executionEvents.id, retry.value),
              eq(agentTurns.runId, runId),
              eq(agentTurns.ordinal, ordinal),
            ),
          ),
      { timeout: 30000, interval: 25 },
    )
    .toEqual([{ event: "session.created", incarnation: "active", ordinal }]);
}
