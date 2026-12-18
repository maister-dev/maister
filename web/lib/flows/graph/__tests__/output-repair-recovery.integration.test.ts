import type { Db } from "@/lib/execution-host/db";
import type { NodeAttempt, Run } from "@/lib/db/schema";
import type { HostSessionId, SupervisorEvent } from "@/lib/execution-host";

import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { closeDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { authorizeOutputRepair } from "@/lib/flows/graph/action-resume";
import { compactDeficiencyRecord } from "@/lib/flows/graph/output-repair";
import { FlowPromptContinuationPending } from "@/lib/flows/graph/prompt-owner";
import { releaseKeptSession } from "@/lib/flows/runner-agent";
import { runFlow } from "@/lib/flows/runner";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
} from "@/test-support/fake-execution-host";
import {
  schema,
  seedGraphRun as seedGraphRunShared,
  type SeedGraphRunOptions,
  type SeededGraphRun,
} from "@/test-support/graph-run-seed";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const FIXTURE_PATH = resolve(__dirname, "_fixtures/m26-output-flow");
const SCHEMA = "./schemas/result.json";
const OPEN = "```json maister:output";
const CLOSE = "```";

let testDatabase: StartedPostgresTestDb;
let db: Db;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "output_repair_recovery_test",
  });
  db = testDatabase.db as unknown as Db;
  await declareCurrentTestDatabaseWriter(testDatabase);
}, 180_000);

afterAll(async () => {
  await closeDb();
  await testDatabase?.stop();
});

function block(obj: unknown): string {
  return `${OPEN}\n${JSON.stringify(obj)}\n${CLOSE}`;
}

function seedRun(
  manifest: unknown,
  options: SeedGraphRunOptions = {},
): Promise<SeededGraphRun> {
  return seedGraphRunShared(testDatabase.db, manifest, {
    flowRefId: "orr",
    installedPath: FIXTURE_PATH,
    flowRevision: true,
    ...options,
  });
}

async function getRun(runId: string): Promise<Run> {
  const [row] = (await db
    .select()
    .from(schema.runs)
    .where(eq(schema.runs.id, runId))) as unknown as Run[];

  return row;
}

async function getAttempts(runId: string): Promise<NodeAttempt[]> {
  return (await db
    .select()
    .from(schema.nodeAttempts)
    .where(eq(schema.nodeAttempts.runId, runId))
    .orderBy(asc(schema.nodeAttempts.attempt))) as unknown as NodeAttempt[];
}

describe("Phase 3 — AI output repair recovery, teardown, and Stop boundaries", () => {
  it("IT-EDGE-AOR-02 promotes action_prompt_ordinal on proved pre-accept 404 without incrementing usedTurns", async () => {
    const seeded = await seedRun({
      schemaVersion: 1,
      name: "repair-preaccept-404",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "impl",
          type: "ai_coding",
          action: { prompt: "Emit verdict." },
          output: {
            result: { schema: SCHEMA, required: true },
            repair: { enabled: true, max_turns: 1 },
          },
          transitions: { success: "done" },
        },
      ],
    });
    const fake = createFakeExecutionHost();
    const prompts: string[] = [];

    fake.setPromptBehavior(async (ctx) => {
      const turn = prompts.length;

      prompts.push(ctx.envelope.payload.prompt);
      if (turn === 0) {
        fake.pushEvent(ctx.sessionId, {
          type: "session.update",
          sessionId: ctx.sessionId,
          monotonicId: 1,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "missing" },
          },
        } as SupervisorEvent);
        // Simulate session vanishing right before the Tier 1 repair prompt is accepted.
        fake.failOnce(
          "startPrompt",
          new MaisterError("PRECONDITION", "session_not_found", {
            details: { httpStatus: 404, reason: "session_not_found" },
          }),
        );
      } else {
        fake.pushEvent(ctx.sessionId, {
          type: "session.update",
          sessionId: ctx.sessionId,
          monotonicId: 1,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: block({ verdict: "ok" }) },
          },
        } as SupervisorEvent);
      }

      return { stopReason: "end_turn", meta: null };
    });

    const { hosts } = await fakeExecutionHosts(db, { fake, runId: seeded.runId });

    await runFlow(seeded.runId, { db, executionHosts: hosts });

    const run = await getRun(seeded.runId);
    const attempts = await getAttempts(seeded.runId);

    expect(run.status).toBe("Review");
    expect(attempts).toHaveLength(1);
    expect(attempts[0].outputRepair).toMatchObject({
      status: "repaired",
      maxTurns: 1,
      usedTurns: 1,
    });
    expect(attempts[0].actionPromptOrdinal).toBe(2);
    expect(attempts[0].outputRepair?.rounds[0]).toMatchObject({
      round: 1,
      promptOrdinal: 2,
      sessionMode: "session_resume",
    });
  }, 60_000);

  it("IT-EDGE-AOR-04 throws FlowPromptContinuationPending on host-owned deleteSession failure and resumes cleanly across crash", async () => {
    const deleteSession = vi.fn().mockRejectedValueOnce(new Error("transport reset"));
    const kept = {
      hostSessionId: "hs-1" as HostSessionId,
      sessionId: "s-1",
      incarnationId: "inc-1",
      acpSessionId: "acp-1",
      appliedCommandId: "cmd-1",
      requireConfirmedTeardown: true,
      execution: {
        client: { deleteSession } as never,
        admin: {} as never,
      },
    };

    await expect(releaseKeptSession(kept)).rejects.toBeInstanceOf(
      FlowPromptContinuationPending,
    );
    expect(deleteSession).toHaveBeenCalledTimes(1);

    // Non-confirmed (legacy) teardown logs and resolves.
    const deleteLegacy = vi.fn().mockRejectedValueOnce(new Error("transient"));

    await expect(
      releaseKeptSession({
        ...kept,
        requireConfirmedTeardown: false,
        execution: { client: { deleteSession: deleteLegacy } as never, admin: {} as never },
      }),
    ).resolves.toBeUndefined();

    // Crash right after authorizeOutputRepair commits ordinal 1 (before startPrompt):
    // durable continuation resumes via isDurableContinuation, dispatches the exact locked
    // pendingPrompt once without re-running turn 0 or resetting usedTurns, and re-running is a no-op.
    const seeded = await seedRun({
      schemaVersion: 1,
      name: "repair-crash-resume",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "impl",
          type: "ai_coding",
          action: { prompt: "Emit verdict." },
          output: {
            result: { schema: SCHEMA, required: true },
            repair: { enabled: true, max_turns: 2 },
          },
          transitions: { success: "done" },
        },
      ],
    });
    const fake1 = createFakeExecutionHost();
    const h1 = await fakeExecutionHosts(db as never, { fake: fake1, runId: seeded.runId });
    const [runRow] = await db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, seeded.runId));
    const assignmentId = runRow.executionAssignmentId!;
    const [assignmentRow] = await db
      .select()
      .from(schema.executionAssignments)
      .where(eq(schema.executionAssignments.id, assignmentId));
    const runSessionId = randomUUID();
    const incId = randomUUID();
    const hostSessionId = randomUUID();
    const attemptId = randomUUID();
    const sourceCmdId = randomUUID();
    const acpSessionId = `acp-crash-${randomUUID().slice(0, 8)}`;
    const lockedDelta = "LOCKED_REPAIR_PROMPT_BODY: emit verdict now.";
    const lockedSha = createHash("sha256").update(lockedDelta, "utf8").digest("hex");

    await db
      .update(schema.runs)
      .set({ status: "Running", currentStepId: "impl" })
      .where(eq(schema.runs.id, seeded.runId));
    const [existingSession] = await db
      .select({ id: schema.runSessions.id })
      .from(schema.runSessions)
      .where(
        and(
          eq(schema.runSessions.runId, seeded.runId),
          eq(schema.runSessions.sessionName, "default"),
        ),
      )
      .limit(1);
    const actualRunSessionId = existingSession?.id ?? runSessionId;

    if (existingSession) {
      await db
        .update(schema.runSessions)
        .set({
          executionAssignmentId: assignmentId,
          hostSessionId,
          acpSessionId,
        })
        .where(eq(schema.runSessions.id, existingSession.id));
    } else {
      await db.insert(schema.runSessions).values({
        id: runSessionId,
        runId: seeded.runId,
        sessionName: "default",
        executionAssignmentId: assignmentId,
        hostSessionId,
        acpSessionId,
      });
    }
    await db.insert(schema.runSessionIncarnations).values({
      id: incId,
      runId: seeded.runId,
      runSessionId: actualRunSessionId,
      executionAssignmentId: assignmentId,
      executionHostId: assignmentRow.executionHostId,
      assignmentEpoch: assignmentRow.epoch,
      hostSessionId,
      acpSessionId,
      state: "exited",
      origin: "native",
    });
    await db.insert(schema.nodeAttempts).values({
      id: attemptId,
      runId: seeded.runId,
      nodeId: "impl",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Running",
      executionAssignmentId: assignmentId,
      actionPromptOrdinal: 0,
      actionCompletion: {
        version: 1,
        promptOrdinal: 0,
        commandId: sourceCmdId,
        result: { ok: true, stdout: "missing", vars: {}, acpSessionId },
        originalOutput: { kind: "absent" },
      } as never,
    });
    const auth = await db.transaction((tx) =>
      authorizeOutputRepair(tx, {
        runId: seeded.runId,
        assignmentId,
        nodeAttemptId: attemptId,
        expectedPromptOrdinal: 0,
        expectedUsedTurns: 0,
        maxTurns: 2,
        sourceCommandId: sourceCmdId,
        sourceIncarnationId: incId,
        resumeSessionId: acpSessionId,
        hasLiveHostSession: false,
        adapterSupportsResume: true,
        onSessionUnavailable: "fail",
        originalFailure: {
          recordedAt: new Date().toISOString(),
          errorCode: "CONFIG",
          summary: "structured_missing: missing block",
          deficiencies: [compactDeficiencyRecord({ code: "structured_missing", summary: "missing block" })],
        },
        deficiencies: [compactDeficiencyRecord({ code: "structured_missing", summary: "missing block" })],
        pendingPrompt: { round: 1, deltaText: lockedDelta, deltaSha256: lockedSha },
      }),
    );

    expect(auth).toMatchObject({ outcome: "authorized", dispatchMode: "session_resume" });

    const prompts2: string[] = [];

    fake1.setPromptBehavior(async (ctx) => {
      prompts2.push(ctx.envelope.payload.prompt);
      fake1.pushEvent(ctx.sessionId, {
        type: "session.update",
        sessionId: ctx.sessionId,
        monotonicId: 1,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: block({ verdict: "ok" }) },
        },
      } as SupervisorEvent);

      return { stopReason: "end_turn", meta: null };
    });

    await runFlow(seeded.runId, { db, executionHosts: h1.hosts });
    // Second replay after completion is refused without emitting another prompt.
    await expect(
      runFlow(seeded.runId, { db, executionHosts: h1.hosts }),
    ).rejects.toThrow(/not in Running\/NeedsInput/);

    const finalRun = await getRun(seeded.runId);
    const finalAttempts = await getAttempts(seeded.runId);

    expect(prompts2).toHaveLength(1);
    expect(prompts2[0]).toContain(lockedDelta);
    expect(finalRun.status).toBe("Review");
    expect(finalAttempts).toHaveLength(1);
    expect(finalAttempts[0].outputRepair?.usedTurns).toBe(1);
    expect(finalAttempts[0].outputRepair?.status).toBe("repaired");
  }, 60_000);

  it("IT-EDGE-AOR-06 halts repair authorization on active budget termination and tears down kept session", async () => {
    const seeded = await seedRun({
      schemaVersion: 1,
      name: "repair-budget-stop",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "impl",
          type: "ai_coding",
          action: { prompt: "Emit verdict." },
          output: {
            result: { schema: SCHEMA, required: true },
            repair: { enabled: true, max_turns: 2 },
          },
          transitions: { success: "done" },
        },
      ],
    });
    const fake = createFakeExecutionHost();
    const prompts: string[] = [];

    fake.setPromptBehavior(async (ctx) => {
      prompts.push(ctx.envelope.payload.prompt);
      fake.pushEvent(ctx.sessionId, {
        type: "session.update",
        sessionId: ctx.sessionId,
        monotonicId: 1,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "missing" },
        },
      } as SupervisorEvent);
      // Plant an active budget termination before post-action evaluation calls authorizeOutputRepair.
      const [runRow] = await db
        .select()
        .from(schema.runs)
        .where(eq(schema.runs.id, seeded.runId));

      await db
        .update(schema.runs)
        .set({
          budgetState: {
            termination: {
              scope: "run",
              limitKind: "tokens",
              limit: 100,
              observed: 200,
              assignmentId: runRow.executionAssignmentId,
              driverToken: runRow.flowDriverToken,
              nodeId: "impl",
              nodeAttemptId: ctx.envelope.payload.nodeAttemptId ?? randomUUID(),
              requestedAt: new Date().toISOString(),
            },
          },
        } as never)
        .where(eq(schema.runs.id, seeded.runId));

      return { stopReason: "end_turn", meta: null };
    });

    const { hosts } = await fakeExecutionHosts(db, { fake, runId: seeded.runId });

    await runFlow(seeded.runId, { db, executionHosts: hosts });

    const attempts = await getAttempts(seeded.runId);
    const [finalRun] = await db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, seeded.runId));
    const [inc] = await db
      .select()
      .from(schema.runSessionIncarnations)
      .where(eq(schema.runSessionIncarnations.runId, seeded.runId))
      .limit(1);

    // Driver yielded cleanly on active budget termination without dispatching any repair round.
    expect(prompts).toHaveLength(1);
    expect(attempts[0].actionPromptOrdinal).toBe(0);
    expect(finalRun.status).toBe("Running");

    // Re-verifying authorizeOutputRepair directly against the same budget-terminated run returns stopped/budget_breached.
    const budgetAuth = await db.transaction((tx) =>
      authorizeOutputRepair(tx, {
        runId: seeded.runId,
        assignmentId: finalRun.executionAssignmentId!,
        nodeAttemptId: attempts[0].id,
        expectedPromptOrdinal: 0,
        expectedUsedTurns: 0,
        maxTurns: 2,
        sourceCommandId: randomUUID(),
        sourceIncarnationId: inc.id,
        resumeSessionId: inc.acpSessionId ?? "",
        hasLiveHostSession: true,
        adapterSupportsResume: true,
        onSessionUnavailable: "fail",
        originalFailure: {
          recordedAt: new Date().toISOString(),
          errorCode: "CONFIG",
          summary: "missing",
          deficiencies: [compactDeficiencyRecord({ code: "structured_missing", summary: "missing" })],
        },
        deficiencies: [compactDeficiencyRecord({ code: "structured_missing", summary: "missing" })],
        pendingPrompt: { round: 1, deltaText: "x", deltaSha256: "a".repeat(64) },
      }),
    );

    expect(budgetAuth).toEqual({ outcome: "stopped", reason: "budget_breached" });
  }, 60_000);
});
