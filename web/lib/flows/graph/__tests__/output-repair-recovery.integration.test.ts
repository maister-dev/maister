import type { Db } from "@/lib/execution-host/db";
import type { NodeAttempt, Run } from "@/lib/db/schema";
import type { HostSessionId, SupervisorEvent } from "@/lib/execution-host";

import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { closeDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  authorizeOutputRepair,
  isProvedPreAcceptSessionLoss,
} from "@/lib/flows/graph/action-resume";
import { compactDeficiencyRecord } from "@/lib/flows/graph/output-repair";
import {
  claimFlowDriver,
  releaseFlowDriverClaim,
  type FlowDriverClaim,
} from "@/lib/flows/graph/driver-claim";
import { FlowPromptContinuationPending } from "@/lib/flows/graph/prompt-owner";
import { releaseKeptSession } from "@/lib/flows/runner-agent";
import { runFlow } from "@/lib/flows/runner";
import { claimBudgetTermination } from "@/lib/runs/budget-termination";
import { runSweepTick } from "@/lib/runs/keepalive-sweeper";
import * as stream from "@/lib/runs/run-stream-event";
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

  function seedRepairRun(name: string): Promise<SeededGraphRun> {
    return seedRun({
      schemaVersion: 1,
      name,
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
  }

  it.each(["stream append", "delete issuance"] as const)(
    "IT-EDGE-AOR-06 yields a repaired session to a same-assignment successor at %s",
    async (boundary) => {
      const { runId } = await seedRepairRun("repair-driver-takeover");
      const { hosts, fake } = await fakeExecutionHosts(db, { runId });
      const execution = await hosts.executionFor(runId);
      const assignmentId = execution.client.assignment.id;
      let prompts = 0;

      fake.setPromptBehavior(async (ctx) => {
        fake.pushEvent(ctx.sessionId, {
          type: "session.update",
          sessionId: ctx.sessionId,
          monotonicId: 1,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: ++prompts === 1 ? "missing" : block({ verdict: "ok" }),
            },
          },
        });

        return { stopReason: "end_turn", meta: null };
      });

      let successor: FlowDriverClaim | null = null;
      const takeOver = async (): Promise<void> => {
        await db
          .update(schema.runs)
          .set({
            flowDriverLeaseExpiresAt: sql`clock_timestamp() - interval '1 second'`,
          })
          .where(eq(schema.runs.id, runId));
        successor = await claimFlowDriver(db, { runId, assignmentId });
      };
      const append = stream.appendManagerRunStreamEvent;
      const publish = vi
        .spyOn(stream, "appendManagerRunStreamEvent")
        .mockImplementation(async (database, input) => {
          if (
            boundary === "stream append" &&
            input.runId === runId &&
            input.event.type === "node.output_repair.round_completed"
          )
            await takeOver();

          return append(database, input);
        });
      const remove = execution.client.deleteSession;
      const deletion = vi
        .spyOn(execution.client, "deleteSession")
        .mockImplementation(async (id, options) => {
          if (boundary === "delete issuance") await takeOver();

          return remove(id, options);
        });

      try {
        await runFlow(runId, { db, executionHosts: hosts, execution });
        expect(prompts).toBe(2);
        expect((await getAttempts(runId))[0].outputRepair?.status).toBe(
          "repaired",
        );
        expect(successor).toMatchObject({
          assignmentId,
          token: (await getRun(runId)).flowDriverToken,
        });
        expect(deletion).toHaveBeenCalledTimes(
          boundary === "stream append" ? 0 : 1,
        );
        expect(fake.callsOf("deleteSession")).toHaveLength(0);
        expect(
          await db
            .select({ id: schema.executionCommands.id })
            .from(schema.executionCommands)
            .where(
              and(
                eq(schema.executionCommands.runId, runId),
                eq(schema.executionCommands.kind, "session.delete"),
              ),
            ),
        ).toHaveLength(0);
      } finally {
        publish.mockRestore();
        deletion.mockRestore();
        if (successor) await releaseFlowDriverClaim(db, successor);
      }
    },
    60_000,
  );

  it("IT-EDGE-AOR-06 halts repair authorization on active budget termination and tears down kept session", async () => {
    const seeded = await seedRepairRun("repair-budget-stop");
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
      await claimBudgetTermination(db, {
        runId: seeded.runId,
        nodeId: "impl",
        scope: "run",
        meter: "tokens",
        limit: 100,
        current: 200,
        assignmentId: ctx.envelope.fence.assignmentId,
        sessionId: ctx.sessionId,
      });

      return { stopReason: "end_turn", meta: null };
    });

    const { hosts } = await fakeExecutionHosts(db, {
      fake,
      runId: seeded.runId,
    });

    await runFlow(seeded.runId, { db, executionHosts: hosts });

    const attempts = await getAttempts(seeded.runId);
    const finalRun = await getRun(seeded.runId);
    const [inc] = await db
      .select()
      .from(schema.runSessionIncarnations)
      .where(eq(schema.runSessionIncarnations.runId, seeded.runId))
      .limit(1);

    // Driver yielded cleanly on active budget termination without dispatching any repair round.
    expect(prompts).toHaveLength(1);
    expect(attempts[0].actionPromptOrdinal).toBe(0);
    expect(finalRun.status).toBe("Running");
    expect(finalRun.budgetState?.termination?.sessionId).toBe(
      inc.hostSessionId,
    );
    expect(fake.callsOf("deleteSession")).toHaveLength(0);
    expect(
      await db
        .select({ id: schema.executionEvents.id })
        .from(schema.executionEvents)
        .where(
          and(
            eq(schema.executionEvents.runId, seeded.runId),
            eq(schema.executionEvents.eventType, "node.output_repair.stopped"),
          ),
        ),
    ).toHaveLength(0);

    // The unscoped authorization gate must independently refuse dispatch.
    const deficiencies = [
      compactDeficiencyRecord({
        code: "structured_missing",
        summary: "missing",
      }),
    ];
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
          deficiencies,
        },
        deficiencies,
        pendingPrompt: {
          round: 1,
          deltaText: "x",
          deltaSha256: "a".repeat(64),
        },
      }),
    );

    expect(budgetAuth).toEqual({
      outcome: "stopped",
      reason: "budget_breached",
    });
    await runSweepTick({ db, executionHosts: hosts });
    expect(fake.callsOf("deleteSession").map((call) => call.args[0])).toEqual([
      inc.hostSessionId,
    ]);
    expect((await getRun(seeded.runId)).status).toBe("Failed");
    expect((await getAttempts(seeded.runId))[0].errorCode).toBe(
      "BUDGET_EXCEEDED",
    );
  }, 60_000);

  it("IT-EDGE-AOR-04 reattaches an already-accepted live_reuse repair command after restart even if its source incarnation later exited", async () => {
    const seeded = await seedRun({
      schemaVersion: 1,
      name: "repair-accepted-live-reattach",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "impl",
          type: "ai_coding",
          action: { prompt: "Emit verdict." },
          output: {
            result: { schema: SCHEMA, required: true },
            repair: { enabled: true, max_turns: 2, on_session_unavailable: "fail" },
          },
          transitions: { success: "done" },
        },
      ],
    });
    const fake = createFakeExecutionHost();
    const { hosts } = await fakeExecutionHosts(db as never, {
      fake,
      runId: seeded.runId,
    });
    const prompts: string[] = [];
    let turnCount = 0;

    fake.setPromptBehavior(async (ctx) => {
      turnCount += 1;
      prompts.push(ctx.envelope.payload.prompt);
      if (turnCount === 1) {
        fake.pushEvent(ctx.sessionId, {
          type: "session.update",
          sessionId: ctx.sessionId,
          monotonicId: 1,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "missing structured output" },
          },
        } as SupervisorEvent);
        return { stopReason: "end_turn", meta: null };
      }

      fake.pushEvent(ctx.sessionId, {
        type: "session.update",
        sessionId: ctx.sessionId,
        monotonicId: 2,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: block({ verdict: "reattached" }) },
        },
      } as SupervisorEvent);
      // Simulate Web losing its driver claim right as turn 1 completes on the host
      // (before actionCompletion / validation commits), so Pass 1 yields cleanly.
      await db
        .update(schema.runs)
        .set({ flowDriverToken: null, flowDriverLeaseExpiresAt: null })
        .where(eq(schema.runs.id, seeded.runId));
      return { stopReason: "end_turn", meta: null };
    });

    // Pass 1: turn 0 completes -> authorizeOutputRepair commits live_reuse ordinal 1 ->
    // ordinal 1 is accepted + completed on host, then Pass 1 yields on FlowDriverClaimLost.
    await runFlow(seeded.runId, { db, executionHosts: hosts });

    const midRun = await getRun(seeded.runId);
    const [midAttempt] = await getAttempts(seeded.runId);
    expect(midRun.status).toBe("Running");
    expect(midAttempt.actionPromptOrdinal).toBe(1);
    expect(midAttempt.actionResume).toMatchObject({
      kind: "output_repair",
      dispatchMode: "live_reuse",
      promptOrdinal: 1,
    });

    // Now the source incarnation exits before Web restarts (and adapter is non-resumable /
    // on_session_unavailable: "fail"). Web MUST still reattach the accepted ordinal-1 command!
    await db
      .update(schema.runSessionIncarnations)
      .set({ state: "exited" })
      .where(eq(schema.runSessionIncarnations.runId, seeded.runId));

    const createCallsBefore = fake.callsOf("createSession").length;
    const promptCallsBefore = fake.callsOf("startPrompt").length + fake.callsOf("sendPrompt").length;

    await runFlow(seeded.runId, { db, executionHosts: hosts });

    expect(fake.callsOf("createSession")).toHaveLength(createCallsBefore);
    expect(
      fake.callsOf("startPrompt").length + fake.callsOf("sendPrompt").length,
    ).toBe(promptCallsBefore);
    expect((await getRun(seeded.runId)).status).toBe("Review");
    const [finalAttempt] = await getAttempts(seeded.runId);
    expect(finalAttempt.status).toBe("Succeeded");
    expect(finalAttempt.outputRepair).toMatchObject({
      status: "repaired",
      usedTurns: 1,
    });
    expect(finalAttempt.vars).toMatchObject({ verdict: "reattached" });
  }, 60_000);

  it("isProvedPreAcceptSessionLoss requires session-loss evidence and rejects generic not-found errors", () => {
    expect(
      isProvedPreAcceptSessionLoss({
        state: "failed",
        acceptedAt: null,
        transportState: "acknowledged",
        lastError: { message: "session_not_found on host" },
      }),
    ).toBe(true);
    expect(
      isProvedPreAcceptSessionLoss({
        state: "failed",
        acceptedAt: null,
        transportState: "acknowledged",
        lastError: { message: "upstream returned error", details: { httpStatus: 404 } },
      }),
    ).toBe(true);
    expect(
      isProvedPreAcceptSessionLoss({
        state: "failed",
        acceptedAt: null,
        transportState: "acknowledged",
        lastError: { message: "model not found in catalog" },
      }),
    ).toBe(false);
    expect(
      isProvedPreAcceptSessionLoss({
        state: "failed",
        acceptedAt: null,
        transportState: "unknown",
        lastError: { message: "session_not_found", details: { httpStatus: 404 } },
      }),
    ).toBe(false);
    expect(
      isProvedPreAcceptSessionLoss({
        state: "failed",
        acceptedAt: new Date(),
        transportState: "acknowledged",
        lastError: { message: "session_not_found", details: { httpStatus: 404 } },
      }),
    ).toBe(false);
  });

  it("yields cleanly on a non-repair turn when a checkpoint teardown races a 404 session_exited error", async () => {
    const seeded = await seedRun({
      schemaVersion: 1,
      name: "non-repair-checkpoint-404",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "impl",
          type: "ai_coding",
          action: { prompt: "Implement feature." },
          transitions: { success: "done" },
        },
      ],
    });
    const fake = createFakeExecutionHost();
    const { hosts } = await fakeExecutionHosts(db as never, {
      fake,
      runId: seeded.runId,
    });

    fake.setPromptBehavior(async (ctx) => {
      fake.pushEvent(ctx.sessionId, {
        type: "session.exited",
        sessionId: ctx.sessionId,
        monotonicId: 1,
        exitCode: 0,
        reason: "checkpoint",
      } as SupervisorEvent);
      throw new MaisterError("EXECUTOR_UNAVAILABLE", "session_exited during checkpoint", {
        details: { httpStatus: 404, reason: "session_exited" },
      });
    });

    await runFlow(seeded.runId, { db, executionHosts: hosts });

    const finalRun = await getRun(seeded.runId);
    const [attempt] = await getAttempts(seeded.runId);
    // Must not fail the attempt or run when checkpoint exit is observed on a non-repair turn.
    expect(finalRun.status).not.toBe("Failed");
    expect(attempt.status).not.toBe("Failed");
  }, 30_000);

  it("yields cleanly without falling into recordActionFailure when live_reuse pre-accept promotion is fenced by Stop or refused as accepted_or_unknown", async () => {
    const manifest = {
      schemaVersion: 1 as const,
      name: "repair-not-promotable-guards",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "impl",
          type: "ai_coding" as const,
          action: { prompt: "Emit JSON." },
          output: {
            result: {
              required: true,
              schema: SCHEMA,
            },
            repair: { enabled: true, max_turns: 2 },
          },
          retry_policy: {
            attempts: 3,
            on_errors: ["EXECUTOR_UNAVAILABLE", "ACP_PROTOCOL"],
          },
          transitions: { success: "done" },
        },
      ],
    };

    // Case A: Addressed Stop claims the assignment right as Round 1 live_reuse hits pre-accept 404.
    // The driver must yield to Stop without triggering recordActionFailure or retry_policy.
    const seededStop = await seedRun(manifest);
    const fakeStop = createFakeExecutionHost();
    const { hosts: hostsStop } = await fakeExecutionHosts(db as never, {
      fake: fakeStop,
      runId: seededStop.runId,
    });
    fakeStop.setPromptBehavior(async (ctx) => {
      fakeStop.pushEvent(ctx.sessionId, {
        type: "session.update",
        sessionId: ctx.sessionId,
        monotonicId: 1,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "missing structured output" },
        },
      } as SupervisorEvent);
      fakeStop.failOnce(
        "startPrompt",
        new MaisterError("PRECONDITION", "session_not_found", {
          details: { httpStatus: 404, reason: "session_not_found" },
        }),
      );
      return { stopReason: "end_turn", meta: null };
    });
    let stopStartCalls = 0;
    fakeStop.onCall("startPrompt", async () => {
      stopStartCalls += 1;
      if (stopStartCalls === 2) {
        const [asgn] = await db
          .select()
          .from(schema.executionAssignments)
          .where(eq(schema.executionAssignments.runId, seededStop.runId))
          .limit(1);
        await db
          .update(schema.workspaces)
          .set({
            ownershipKind: "host_owned",
            worktreePath: null,
            parentRepoPath: null,
            executionHostId: asgn.executionHostId,
            executionWorkspaceId: asgn.executionWorkspaceId,
            preparationAssignmentId: asgn.id,
            workspaceGeneration: 1,
            workspaceInputDigest: "a".repeat(64),
          })
          .where(eq(schema.workspaces.runId, seededStop.runId));
        await db
          .update(schema.executionAssignments)
          .set({
            addressedStopRequestedAt: new Date(),
            addressedStopRequestedBy: "operator-1",
          })
          .where(eq(schema.executionAssignments.id, asgn.id));
      }
    });

    await runFlow(seededStop.runId, { db, executionHosts: hostsStop });
    expect(stopStartCalls).toBe(2);
    const stopAttempts = await getAttempts(seededStop.runId);
    expect(stopAttempts).toHaveLength(1);
    expect(stopAttempts[0].status).not.toBe("Failed");

    // Case B: promoteRepairOrdinalOnPreAcceptSessionLoss returns { outcome: "not_promotable", reason: "accepted_or_unknown" }
    // when the Round 1 command row already recorded acceptance before a stale 404 arrives.
    // handlePreAcceptSessionLossPromotion must yield via FlowPromptContinuationPending instead of falling into recordActionFailure/retry_policy.
    const seededUnknown = await seedRun(manifest);
    const fakeUnknown = createFakeExecutionHost();
    const { hosts: hostsUnknown } = await fakeExecutionHosts(db as never, {
      fake: fakeUnknown,
      runId: seededUnknown.runId,
    });
    fakeUnknown.setPromptBehavior(async (ctx) => {
      fakeUnknown.pushEvent(ctx.sessionId, {
        type: "session.update",
        sessionId: ctx.sessionId,
        monotonicId: 1,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "missing structured output" },
        },
      } as SupervisorEvent);
      fakeUnknown.failOnce(
        "startPrompt",
        new MaisterError("PRECONDITION", "session_not_found", {
          details: { httpStatus: 404, reason: "session_not_found" },
        }),
      );
      return { stopReason: "end_turn", meta: null };
    });
    let unknownStartCalls = 0;
    fakeUnknown.onCall("startPrompt", async (call) => {
      unknownStartCalls += 1;
      if (unknownStartCalls === 2 && call.envelope) {
        await db
          .update(schema.executionCommands)
          .set({ state: "accepted", acceptedAt: new Date() })
          .where(eq(schema.executionCommands.id, call.envelope.command.id));
      }
    });

    await runFlow(seededUnknown.runId, { db, executionHosts: hostsUnknown });
    expect(unknownStartCalls).toBe(2);
    const unknownAttempts = await getAttempts(seededUnknown.runId);
    expect(unknownAttempts).toHaveLength(1);
    expect(unknownAttempts[0].status).toBe("Running");
    expect(unknownAttempts[0].actionPromptOrdinal).toBe(1);
    expect(unknownAttempts[0].actionResume?.kind).toBe("output_repair");
  }, 30_000);
});
