import type { NodeAttempt, Run } from "@/lib/db/schema";
import type { SupervisorEvent } from "@/lib/execution-host";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { asc, eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { closeDb } from "@/lib/db/client";
import type { Db } from "@/lib/execution-host/db";
import { projectExecutionEvents } from "@/lib/execution-host/events/projector";
import { MaisterError } from "@/lib/errors";
import { planReviewOutputBindings } from "@/lib/flows/graph/plan-review-artifact";
import { runFlow } from "@/lib/flows/runner";
import { canonicalCostProjector } from "@/lib/runs/cost-rollups";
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

const execFileAsync = promisify(execFile);
const FIXTURE_PATH = resolve(__dirname, "_fixtures/m26-output-flow");
const SCHEMA = "./schemas/result.json";
const OPEN = "```json maister:output";
const CLOSE = "```";

const CANARY_SECRET = "ghp_RepairCanarySecret1234567890abcdef";

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;
const tempDirs: string[] = [];

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "output_repair_integration_test",
  });
  db = testDatabase.db;
  await declareCurrentTestDatabaseWriter(testDatabase);
}, 180_000);

afterAll(async () => {
  await closeDb();
  await testDatabase?.stop();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function block(obj: unknown): string {
  return `${OPEN}\n${JSON.stringify(obj)}\n${CLOSE}`;
}

function seedRun(
  manifest: unknown,
  options: SeedGraphRunOptions = {},
): Promise<SeededGraphRun> {
  return seedGraphRunShared(db, manifest, {
    flowRefId: "or",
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
    .orderBy(asc(schema.nodeAttempts.startedAt), asc(schema.nodeAttempts.attempt))) as unknown as NodeAttempt[];
}

async function getRunStreamEvents(runId: string) {
  return db
    .select()
    .from(schema.executionEvents)
    .where(eq(schema.executionEvents.runId, runId))
    .orderBy(asc(schema.executionEvents.runSequence));
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", ["-C", cwd, ...args], {
    maxBuffer: 4 * 1024 * 1024,
  });
}

async function makeGitWorktree(): Promise<{
  repoPath: string;
  worktreePath: string;
  branch: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "maister-or-git-"));

  tempDirs.push(root);
  const repoPath = join(root, "repo");
  const worktreePath = join(root, "wt");
  const branch = `maister/or-${randomUUID().slice(0, 8)}`;

  await mkdir(repoPath, { recursive: true });
  await git(repoPath, "init", "-q", "-b", "main");
  await git(repoPath, "config", "user.email", "t@t.local");
  await git(repoPath, "config", "user.name", "T");
  await git(repoPath, "config", "commit.gpgsign", "false");
  await writeFile(join(repoPath, "base.txt"), "base\n");
  await git(repoPath, "add", "-A");
  await git(repoPath, "commit", "-q", "-m", "base");
  await git(repoPath, "worktree", "add", "-q", "-b", branch, worktreePath, "HEAD");

  return { repoPath, worktreePath, branch };
}

async function attachHost(
  runId: string,
  handler: (input: {
    prompt: string;
    turn: number;
    sessionId: string;
    nodeAttemptId?: string;
    emit: (text: string) => void;
    emitExit: (exitCode?: number) => void;
  }) => Promise<{ stopReason: "end_turn" | "max_tokens" | "cancelled"; meta: null }>,
) {
  const prompts: string[] = [];
  const seqBySession = new Map<string, number>();
  const fake = createFakeExecutionHost();
  const nextSeq = (sid: string) => {
    const n = (seqBySession.get(sid) ?? 0) + 1;

    seqBySession.set(sid, n);

    return n;
  };

  fake.setPromptBehavior(async (ctx) => {
    const turn = prompts.length;
    const prompt = ctx.envelope.payload.prompt;

    prompts.push(prompt);

    return handler({
      prompt,
      turn,
      sessionId: ctx.sessionId,
      nodeAttemptId: ctx.envelope.payload.nodeAttemptId,
      emit: (text) => {
        fake.pushEvent(ctx.sessionId, {
          type: "session.update",
          sessionId: ctx.sessionId,
          monotonicId: nextSeq(ctx.sessionId),
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          },
        } as SupervisorEvent);
      },
      emitExit: (exitCode = 0) => {
        fake.pushEvent(ctx.sessionId, {
          type: "session.exited",
          sessionId: ctx.sessionId,
          monotonicId: nextSeq(ctx.sessionId),
          exitCode,
        } as SupervisorEvent);
      },
    });
  });

  const { hosts } = await fakeExecutionHosts(db, { fake, runId });

  return { fake, hosts, prompts };
}

describe("Phase 3 — AI output repair integration", () => {
  it("IT-AOR-07 fixes missing field, malformed JSON, and missing block via Tier 1 live_reuse (0 extra createSession, no task replay)", async () => {
    const cases: Array<{ name: string; bad: string; expectedCode: string }> = [
      { name: "missing field", bad: block({ score: 9 }), expectedCode: "structured_field_missing" },
      { name: "malformed JSON", bad: `${OPEN}\n{not-json ${CANARY_SECRET}\n${CLOSE}`, expectedCode: "structured_malformed" },
      { name: "missing block", bad: "I forgot the structured block.", expectedCode: "structured_missing" },
    ];

    for (const tc of cases) {
      const marker = `ORIGINAL_TASK_MARKER_${randomUUID().slice(0, 6)}`;
      const seeded = await seedRun({
        schemaVersion: 1,
        name: "repair-t1",
        compat: { engine_min: "3.18.0" },
        nodes: [
          {
            id: "extract",
            type: "ai_coding",
            action: { prompt: `${marker}: extract verdict.` },
            output: {
              result: { schema: SCHEMA, required: true },
              repair: { enabled: true, max_turns: 2 },
            },
            transitions: { success: "done" },
          },
        ],
      });
      const { fake, hosts, prompts } = await attachHost(seeded.runId, async ({ turn, emit }) => {
        emit(turn === 0 ? tc.bad : block({ verdict: "ok", score: 10 }));

        return { stopReason: "end_turn", meta: null };
      });

      await runFlow(seeded.runId, { db, executionHosts: hosts });

      const run = await getRun(seeded.runId);
      const attempts = await getAttempts(seeded.runId);

      expect(run.status, tc.name).toBe("Review");
      expect(attempts, tc.name).toHaveLength(1);
      expect(fake.callsOf("createSession"), tc.name).toHaveLength(1);
      expect(fake.callsOf("deleteSession"), tc.name).toHaveLength(1);
      expect(prompts, tc.name).toHaveLength(2);
      expect(prompts[1], tc.name).not.toContain(marker);
      expect(prompts[1], tc.name).not.toContain(CANARY_SECRET);
      expect(prompts[1], tc.name).toContain("1");
      expect(attempts[0].outputRepair, tc.name).toMatchObject({
        status: "repaired",
        maxTurns: 2,
        usedTurns: 1,
        disposition: "repaired",
      });
      expect(attempts[0].outputRepair?.originalFailure.deficiencies[0].code).toBe(tc.expectedCode);
      expect(attempts[0].outputRepair?.rounds[0]).toMatchObject({
        round: 1,
        promptOrdinal: 1,
        sessionMode: "live_reuse",
        outcome: "repaired",
      });
      expect(attempts[0].outputRepairSnapshot?.pendingPrompt).toBeNull();
      expect(attempts[0].outputRepairSnapshot?.pendingVerification).toBeNull();
      expect(attempts[0].actionResume).toBeNull();
      expect(attempts[0].vars).toMatchObject({ verdict: "ok", score: 10 });
    }
  }, 90_000);

  it("IT-AOR-07 falls back to Tier 2 session_resume when live session exited after turn 0", async () => {
    const seeded = await seedRun({
      schemaVersion: 1,
      name: "repair-t2",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "extract",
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
    const { fake, hosts, prompts } = await attachHost(seeded.runId, async ({ turn, emit, emitExit }) => {
      if (turn === 0) {
        emit(block({ score: 1 }));
        emitExit(0);
      } else {
        emit(block({ verdict: "pass", score: 2 }));
      }

      return { stopReason: "end_turn", meta: null };
    });

    await runFlow(seeded.runId, { db, executionHosts: hosts });

    const run = await getRun(seeded.runId);
    const attempts = await getAttempts(seeded.runId);
    const creates = fake.callsOf("createSession");

    expect(run.status).toBe("Review");
    expect(attempts).toHaveLength(1);
    expect(prompts).toHaveLength(2);
    expect(creates).toHaveLength(2);
    const firstSession = [...fake.sessions.values()][0];
    const secondPayload = creates[1].envelope?.payload as { resumeSessionId?: string } | undefined;

    expect(secondPayload?.resumeSessionId).toBe(firstSession.acpSessionId);
    expect(attempts[0].outputRepair?.rounds[0].sessionMode).toBe("session_resume");
  }, 60_000);

  it("IT-AOR-08 enforces pre-gate ordering, valid negative routing vs invalid routing, exhaustion history, and on_exhaustion: on_mismatch", async () => {
    const counterDir = await mkdtemp(join(tmpdir(), "maister-or-gate-"));

    tempDirs.push(counterDir);
    const counterFile = join(counterDir, "count.txt");

    // 1. Pre-gate ordering + invalid routing repaired on turn 1.
    const seeded = await seedRun({
      schemaVersion: 1,
      name: "repair-gate-order",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "review",
          type: "judge",
          action: { prompt: "Judge and emit verdict." },
          output: {
            result: { schema: SCHEMA, required: true },
            repair: { enabled: true, max_turns: 2 },
          },
          decide: { from: "output.verdict" },
          pre_finish: {
            gates: [
              {
                id: "mark",
                kind: "command_check",
                command: `echo x >> ${counterFile}`,
                mode: "blocking",
              },
            ],
          },
          transitions: { approve: "done", reject: "rejected_step" },
        },
        {
          id: "rejected_step",
          type: "cli",
          action: { command: "echo rejected" },
          transitions: { success: "done" },
        },
      ],
    });
    const { hosts } = await attachHost(seeded.runId, async ({ turn, emit }) => {
      // Turn 0: invalid routing value; Turn 1: valid negative verdict "reject".
      emit(turn === 0 ? block({ verdict: "maybe" }) : block({ verdict: "reject" }));

      return { stopReason: "end_turn", meta: null };
    });

    await runFlow(seeded.runId, { db, executionHosts: hosts });

    const { readFile } = await import("node:fs/promises");
    const gateRuns = (await readFile(counterFile, "utf8")).trim().split("\n");
    const attempts = await getAttempts(seeded.runId);

    expect(gateRuns).toHaveLength(1);
    expect(attempts.map((a) => a.nodeId)).toEqual(["review", "rejected_step"]);
    expect(attempts[0].outputRepair?.originalFailure.deficiencies[0].code).toBe("routing_value_invalid");
    expect(attempts[0].outputRepair?.status).toBe("repaired");

    // 2. Valid negative verdict takes transition immediately with 0 repair turns.
    const negSeeded = await seedRun({
      schemaVersion: 1,
      name: "repair-neg-verdict",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "review",
          type: "judge",
          action: { prompt: "Judge." },
          output: {
            result: { schema: SCHEMA, required: true },
            repair: { enabled: true, max_turns: 2 },
          },
          decide: { from: "output.verdict" },
          transitions: { approve: "done", reject: "rejected_step" },
        },
        {
          id: "rejected_step",
          type: "cli",
          action: { command: "echo rejected" },
          transitions: { success: "done" },
        },
      ],
    });
    const negHost = await attachHost(negSeeded.runId, async ({ emit }) => {
      emit(block({ verdict: "reject" }));

      return { stopReason: "end_turn", meta: null };
    });

    await runFlow(negSeeded.runId, { db, executionHosts: negHost.hosts });
    expect(negHost.prompts).toHaveLength(1);
    expect((await getAttempts(negSeeded.runId))[0].outputRepair).toBeNull();

    // 3. Budget exhaustion preserves write-once originalFailure + clears pendingPrompt, and on_exhaustion: on_mismatch routes.
    const exhSeeded = await seedRun({
      schemaVersion: 1,
      name: "repair-exhaust",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "impl",
          type: "ai_coding",
          action: { prompt: "Emit verdict." },
          output: {
            result: { schema: SCHEMA, required: true, on_mismatch: "escalate" },
            repair: { enabled: true, max_turns: 2, on_exhaustion: "on_mismatch" },
          },
          rework: {
            allowedTargets: ["triage"],
            workspacePolicies: ["keep"],
            maxLoops: 1,
            commentsVar: "notes",
          },
          transitions: { success: "done", escalate: "triage" },
        },
        {
          id: "triage",
          type: "cli",
          action: { command: "echo triaged" },
          transitions: { success: "done" },
        },
      ],
    });
    const exhHost = await attachHost(exhSeeded.runId, async ({ turn, emit }) => {
      // Turn 0: missing block; Turn 1: malformed; Turn 2: missing field.
      if (turn === 0) emit("none");
      else if (turn === 1) emit(`${OPEN}\n{bad\n${CLOSE}`);
      else emit(block({ score: 1 }));

      return { stopReason: "end_turn", meta: null };
    });

    await runFlow(exhSeeded.runId, { db, executionHosts: exhHost.hosts });
    const exhAttempts = await getAttempts(exhSeeded.runId);

    expect(exhHost.prompts).toHaveLength(3);
    expect(exhAttempts.map((a) => a.nodeId)).toEqual(["impl", "triage"]);
    expect(exhAttempts[0].outputRepair).toMatchObject({
      status: "exhausted",
      usedTurns: 2,
      maxTurns: 2,
    });
    expect(exhAttempts[0].outputRepair?.originalFailure.deficiencies[0].code).toBe("structured_missing");
    expect(exhAttempts[0].outputRepair?.rounds.map((r) => r.outcome)).toEqual([
      "still_deficient",
      "still_deficient",
    ]);
    expect(exhAttempts[0].outputRepairSnapshot?.pendingPrompt).toBeNull();

    // 4. Blocking gate failure does NOT enter repair; non-recoverable schema_unresolvable fails closed with 0 repair turns.
    const badSchemaSeeded = await seedRun({
      schemaVersion: 1,
      name: "repair-bad-schema",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "impl",
          type: "ai_coding",
          action: { prompt: "Emit verdict." },
          output: {
            result: { schema: "./schemas/does-not-exist.json", required: true },
            repair: { enabled: true, max_turns: 2 },
          },
          transitions: { success: "done" },
        },
      ],
    });
    const badSchemaHost = await attachHost(badSchemaSeeded.runId, async ({ emit }) => {
      emit(block({ verdict: "ok" }));

      return { stopReason: "end_turn", meta: null };
    });

    await runFlow(badSchemaSeeded.runId, { db, executionHosts: badSchemaHost.hosts });
    expect((await getRun(badSchemaSeeded.runId)).status).toBe("Failed");
    expect(badSchemaHost.prompts).toHaveLength(1);
    expect((await getAttempts(badSchemaSeeded.runId))[0].outputRepair?.status).toBe("non_recoverable");
  }, 120_000);

  it("IT-AOR-09 allows read-only no-op, repairs explicit output.changes, and retains validStructuredOutput across rounds", async () => {
    // 1. Read-only node succeeds with 0 edits.
    const roWt = await makeGitWorktree();
    const roSeeded = await seedRun(
      {
        schemaVersion: 1,
        name: "repair-ro",
        compat: { engine_min: "3.18.0" },
        nodes: [
          {
            id: "analyze",
            type: "ai_coding",
            action: { prompt: "Analyze only." },
            output: {
              result: { schema: SCHEMA, required: false },
              repair: { enabled: true, max_turns: 1 },
            },
            transitions: { success: "done" },
          },
        ],
      },
      {
        repoPath: roWt.repoPath,
        workspace: {
          worktreePath: roWt.worktreePath,
          parentRepoPath: roWt.repoPath,
          branch: roWt.branch,
          baseBranch: "main",
        },
      },
    );
    const roHost = await attachHost(roSeeded.runId, async ({ emit }) => {
      // Optional output omitted, 0 edits.
      emit("Nothing to change.");

      return { stopReason: "end_turn", meta: null };
    });

    await runFlow(roSeeded.runId, { db, executionHosts: roHost.hosts });
    expect((await getRun(roSeeded.runId)).status).toBe("Review");
    expect(roHost.prompts).toHaveLength(1);

    // 2. Explicit output.changes.required: true with paths: ["src/**"] — turn 0 emits valid JSON but no file;
    // turn 1 creates src/fix.ts without repeating JSON → retained validStructuredOutput is reused!
    const rwWt = await makeGitWorktree();
    const rwSeeded = await seedRun(
      {
        schemaVersion: 1,
        name: "repair-changes",
        compat: { engine_min: "3.18.0" },
        nodes: [
          {
            id: "edit",
            type: "ai_coding",
            action: { prompt: "Edit src/fix.ts and emit verdict." },
            output: {
              result: { schema: SCHEMA, required: true },
              changes: { required: true, paths: ["src/**"] },
              repair: { enabled: true, max_turns: 2 },
            },
            transitions: { success: "done" },
          },
        ],
      },
      {
        repoPath: rwWt.repoPath,
        workspace: {
          worktreePath: rwWt.worktreePath,
          parentRepoPath: rwWt.repoPath,
          branch: rwWt.branch,
          baseBranch: "main",
        },
      },
    );
    const rwHost = await attachHost(rwSeeded.runId, async ({ turn, emit }) => {
      if (turn === 0) {
        emit(block({ verdict: "ok", score: 42 }));
      } else {
        await mkdir(join(rwWt.worktreePath, "src"), { recursive: true });
        await writeFile(join(rwWt.worktreePath, "src/fix.ts"), "export const x = 1;\n");
        await git(rwWt.worktreePath, "add", "-A");
        await git(rwWt.worktreePath, "commit", "-q", "-m", "add src/fix.ts");
        emit("Created src/fix.ts.");
      }

      return { stopReason: "end_turn", meta: null };
    });

    await runFlow(rwSeeded.runId, { db, executionHosts: rwHost.hosts });
    const rwRun = await getRun(rwSeeded.runId);
    const rwAttempts = await getAttempts(rwSeeded.runId);

    expect(rwRun.status).toBe("Review");
    expect(rwHost.prompts).toHaveLength(2);
    expect(rwAttempts[0].outputRepair?.originalFailure.deficiencies[0].code).toBe("changes_missing");
    expect(rwAttempts[0].outputRepair?.status).toBe("repaired");
    expect(rwAttempts[0].vars).toMatchObject({ verdict: "ok", score: 42 });
  }, 90_000);

  it("IT-AOR-10 and IT-AOR-11 record repair accounting, canonical redacted SSE events, and run downstream exactly once", async () => {
    const wt = await makeGitWorktree();
    const seeded = await seedRun(
      {
        schemaVersion: 1,
        name: "repair-acct-sse",
        compat: { engine_min: "3.18.0" },
        nodes: [
          {
            id: "produce",
            type: "ai_coding",
            action: { prompt: `Produce verdict. Secret ${CANARY_SECRET}` },
            output: {
              result: { schema: SCHEMA, required: true },
              repair: { enabled: true, max_turns: 2 },
            },
            transitions: { success: "downstream" },
          },
          {
            id: "downstream",
            type: "cli",
            action: { command: "echo downstream-once" },
            transitions: { success: "done" },
          },
        ],
      },
      {
        repoPath: wt.repoPath,
        workspace: {
          worktreePath: wt.worktreePath,
          parentRepoPath: wt.repoPath,
          branch: wt.branch,
          baseBranch: "main",
        },
      },
    );
    const { fake, hosts } = await attachHost(seeded.runId, async ({ turn, emit }) => {
      emit(
        turn === 0
          ? `${OPEN}\n{broken ${CANARY_SECRET} https://u:${CANARY_SECRET}@example.com\n${CLOSE}`
          : block({ verdict: "done", score: 7 }),
      );

      return { stopReason: "end_turn", meta: null };
    });

    await runFlow(seeded.runId, { db, executionHosts: hosts });

    const attempts = await getAttempts(seeded.runId);
    const downstreamAttempts = attempts.filter((a) => a.nodeId === "downstream");

    expect(downstreamAttempts).toHaveLength(1);
    const round0 = attempts[0].outputRepair?.rounds[0];

    expect(round0?.authorizedAt).toBeTruthy();
    expect(round0?.completedAt).toBeTruthy();
    expect(round0?.commandId).toBeTruthy();
    expect(typeof round0?.durationMs).toBe("number");
    expect(attempts[0].endedAt).not.toBeNull();
    expect(attempts[0].endedAt!.getTime()).toBeGreaterThanOrEqual(
      attempts[0].startedAt.getTime(),
    );

    // S30: token/cost accounting across turn 0 + corrective turn 1 sums into run_cost_rollups & node_attempt_cost_rollups.
    const [runRow] = await db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, seeded.runId));
    const [hostRow] = await db
      .select()
      .from(schema.executionHosts)
      .where(eq(schema.executionHosts.hostKey, fake.identity.hostKey))
      .limit(1);
    const existingEvents = await getRunStreamEvents(seeded.runId);
    const baseSeq =
      (existingEvents[existingEvents.length - 1]?.runSequence ?? 0n) + 1n;

    const [existingStream] = await db
      .select()
      .from(schema.executionEventStreams)
      .where(eq(schema.executionEventStreams.executionHostId, hostRow!.id))
      .limit(1);
    const costStreamId = existingStream?.id ?? randomUUID();

    if (!existingStream) {
      await db.insert(schema.executionEventStreams).values({
        id: costStreamId,
        executionHostId: hostRow!.id,
        streamId: costStreamId,
        state: "active",
      });
    }
    const maxHostSeq = existingEvents.reduce(
      (max, e) =>
        e.hostSequence !== null && e.hostSequence > max ? e.hostSequence : max,
      baseSeq,
    );

    await db.insert(schema.executionEvents).values([
      {
        id: randomUUID(),
        source: "host",
        runId: seeded.runId,
        eventStreamId: costStreamId,
        hostSequence: maxHostSeq + 1n,
        runSequence: baseSeq,
        executionHostId: hostRow!.id,
        hostBootId: fake.identity.bootId,
        envelopeVersion: 1,
        executionAssignmentId: runRow.executionAssignmentId,
        assignmentEpoch: 1,
        ingestDisposition: "accepted",
        eventType: "usage.recorded",
        payloadSchema: "maister.usage.recorded.v1",
        payload: {
          inputTokens: 100,
          outputTokens: 40,
          cacheReadInputTokens: 20,
          cacheCreationInputTokens: 10,
          model: "claude-sonnet-4",
          sessionName: "default",
          nodeAttemptId: attempts[0].id,
          resumed: false,
        },
        occurredAt: new Date(),
      },
      {
        id: randomUUID(),
        source: "host",
        runId: seeded.runId,
        eventStreamId: costStreamId,
        hostSequence: maxHostSeq + 2n,
        runSequence: baseSeq + 1n,
        executionHostId: hostRow!.id,
        hostBootId: fake.identity.bootId,
        envelopeVersion: 1,
        executionAssignmentId: runRow.executionAssignmentId,
        assignmentEpoch: 1,
        ingestDisposition: "accepted",
        eventType: "usage.recorded",
        payloadSchema: "maister.usage.recorded.v1",
        payload: {
          inputTokens: 60,
          outputTokens: 30,
          cacheReadInputTokens: 15,
          cacheCreationInputTokens: 0,
          model: "claude-sonnet-4",
          sessionName: "default",
          nodeAttemptId: attempts[0].id,
          resumed: false,
        },
        occurredAt: new Date(),
      },
    ]);
    await projectExecutionEvents({
      db: db as unknown as Db,
      runId: seeded.runId,
      projector: canonicalCostProjector,
    });

    const [runCost] = await db
      .select()
      .from(schema.runCostRollups)
      .where(eq(schema.runCostRollups.runId, seeded.runId));
    const [attemptCost] = await db
      .select()
      .from(schema.nodeAttemptCostRollups)
      .where(eq(schema.nodeAttemptCostRollups.nodeAttemptId, attempts[0].id));

    expect(runCost).toMatchObject({
      inputTokens: 160,
      outputTokens: 70,
      cacheReadTokens: 35,
      cacheCreationTokens: 10,
    });
    expect(attemptCost).toMatchObject({
      inputTokens: 160,
      outputTokens: 70,
      cacheReadTokens: 35,
      cacheCreationTokens: 10,
    });

    const events = await getRunStreamEvents(seeded.runId);
    const repairEvents = events.filter((e) => e.eventType.startsWith("node.output_repair."));

    expect(repairEvents.map((e) => e.eventType)).toEqual([
      "node.output_repair.started",
      "node.output_repair.round_completed",
      "node.output_repair.resolved",
    ]);
    const serialized = JSON.stringify(repairEvents, (_k, v) =>
      typeof v === "bigint" ? v.toString() : v,
    );

    expect(serialized).not.toContain(CANARY_SECRET);
    expect(serialized).not.toContain(wt.worktreePath);
    expect(JSON.stringify(attempts[0].outputRepair)).not.toContain(CANARY_SECRET);
  }, 60_000);

  it("IT-EDGE-AOR-03 refuses silent fresh fallback on CHECKPOINT when fail and honors explicit new_session with locked fallback", async () => {
    // 1. on_session_unavailable: "fail" → CHECKPOINT closes attempt as session_unavailable (no 3rd createSession!).
    const failSeeded = await seedRun({
      schemaVersion: 1,
      name: "repair-cp-fail",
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
    const failHost = await attachHost(failSeeded.runId, async ({ turn, emit, emitExit }) => {
      emit(turn === 0 ? "missing" : block({ verdict: "ok" }));
      if (turn === 0) {
        emitExit(0);
        failHost.fake.failOnce(
          "createSession",
          new MaisterError("CHECKPOINT", "session resume rejected"),
        );
      }

      return { stopReason: "end_turn", meta: null };
    });

    await runFlow(failSeeded.runId, { db, executionHosts: failHost.hosts });
    expect((await getRun(failSeeded.runId)).status).toBe("Failed");
    expect(failHost.fake.callsOf("createSession")).toHaveLength(2);
    expect((await getAttempts(failSeeded.runId))[0].outputRepair?.status).toBe("session_unavailable");

    // 2. on_session_unavailable: "new_session" → promotes to fresh_fallback with recap prompt and succeeds.
    const fbSeeded = await seedRun({
      schemaVersion: 1,
      name: "repair-cp-new",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "impl",
          type: "ai_coding",
          action: { prompt: "RECAP_ORIGIN_TASK: emit verdict." },
          output: {
            result: { schema: SCHEMA, required: true },
            repair: { enabled: true, max_turns: 2, on_session_unavailable: "new_session" },
          },
          transitions: { success: "done" },
        },
      ],
    });
    const fbHost = await attachHost(fbSeeded.runId, async ({ turn, emit, emitExit }) => {
      emit(turn === 0 ? "missing" : block({ verdict: "recovered" }));
      if (turn === 0) {
        emitExit(0);
        fbHost.fake.failOnce(
          "createSession",
          new MaisterError("CHECKPOINT", "session resume rejected"),
        );
      }

      return { stopReason: "end_turn", meta: null };
    });

    await runFlow(fbSeeded.runId, { db, executionHosts: fbHost.hosts });
    const fbAttempts = await getAttempts(fbSeeded.runId);

    expect((await getRun(fbSeeded.runId)).status).toBe("Review");
    expect(fbHost.prompts).toHaveLength(2);
    expect(fbHost.prompts[1]).toContain("RECAP_ORIGIN_TASK");
    expect(fbAttempts[0].outputRepair).toMatchObject({
      status: "repaired",
      usedTurns: 1,
    });
    expect(fbAttempts[0].outputRepair?.rounds[0].sessionMode).toBe("fresh_fallback");
  }, 60_000);

  it("IT-EDGE-AOR-05 keeps context_exhausted and max_output_tokens out of automatic output repair", async () => {
    const maxTokSeeded = await seedRun({
      schemaVersion: 1,
      name: "repair-max-tokens",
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
    const maxTokHost = await attachHost(maxTokSeeded.runId, async ({ emit }) => {
      emit("truncated output");

      return { stopReason: "max_tokens", meta: null };
    });

    await runFlow(maxTokSeeded.runId, { db, executionHosts: maxTokHost.hosts });
    const maxTokAttempts = await getAttempts(maxTokSeeded.runId);

    expect((await getRun(maxTokSeeded.runId)).status).toBe("Failed");
    expect(maxTokHost.prompts).toHaveLength(1);
    expect(maxTokAttempts[0].errorCode).toBe("ACP_PROTOCOL");
    expect(maxTokAttempts[0].errorReason).toBe("max_output_tokens");
    expect(maxTokAttempts[0].outputRepair).toBeNull();

    const ctxSeeded = await seedRun({
      schemaVersion: 1,
      name: "repair-ctx-exhausted",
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
    const ctxHost = await attachHost(ctxSeeded.runId, async () => {
      throw new MaisterError("ACP_PROTOCOL", "prompt is too long: 250000 tokens > 200000 maximum", {
        details: { reason: "context_exhausted" },
      });
    });

    await runFlow(ctxSeeded.runId, { db, executionHosts: ctxHost.hosts });
    const ctxAttempts = await getAttempts(ctxSeeded.runId);

    expect((await getRun(ctxSeeded.runId)).status).toBe("Failed");
    expect(ctxHost.prompts).toHaveLength(1);
    expect(ctxAttempts[0].errorCode).toBe("ACP_PROTOCOL");
    expect(ctxAttempts[0].outputRepair).toBeNull();
  }, 60_000);

  it("IT-AOR-08 and IT-AOV-07 repair missing/invalid plan_review outputs in-session using report_all revisions and advance to review gate", async () => {
    const seeded = await seedRun({
      schemaVersion: 1,
      name: "plan-review-repair",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "plan",
          type: "ai_coding",
          action: { prompt: "Write the implementation plan and structured review contract.\n{{ review_comments }}" },
          output: {
            produces: [
              { id: "plan-document", kind: "plan" },
              { id: "plan-review", kind: "plan" },
            ],
            repair: { enabled: true, max_turns: 2 },
          },
          transitions: { success: "review_plan" },
        },
        {
          id: "review_plan",
          type: "human",
          finish: { human: { decisions: ["approve", "rework"] } },
          settings: {
            plan_review: {
              plan_document_artifact: "plan-document",
              plan_review_artifact: "plan-review",
              comments_var: "review_comments",
              answers_var: "plan_answers",
              rework_transition: "rework",
              max_decision_reworks: 1,
            },
          },
          rework: {
            allowedTargets: ["plan"],
            workspacePolicies: ["keep"],
            maxLoops: 1,
            commentsVar: "review_comments",
          },
          transitions: { approve: "done", rework: "plan" },
        },
      ],
    });

    const validPlanContract = {
      schemaVersion: 1,
      plan: {
        title: "Repaired Plan",
        documentArtifact: "plan-document",
      },
      assumptions: [],
      decisions: [
        {
          id: "mode",
          question: "Which repair mode?",
          options: [
            { id: "live", label: "Live", consequences: "Reuse active session." },
            { id: "resume", label: "Resume", consequences: "Resume prior handle." },
          ],
          recommendation: "live",
          blocking: true,
        },
      ],
    };

    let boundAssignmentId = "";
    const { fake, hosts, prompts } = await attachHost(
      seeded.runId,
      async ({ turn, nodeAttemptId, emit }) => {
        const bindings = planReviewOutputBindings({
          runId: seeded.runId,
          nodeAttemptId: nodeAttemptId!,
          assignmentId: boundAssignmentId,
        });

        if (turn === 0) {
          // Turn 0 omits plan-document.md and writes invalid JSON to plan-review.json.
          fake.writeRuntimeOutput(
            bindings.planReview.objectId,
            Buffer.from("{not valid json", "utf8"),
          );
          emit("Drafted plan review contract.");
        } else {
          // Repair turn 1 supplies missing plan-document.md and overwrites plan-review.json
          // with a valid V1 contract (sealed as a new immutable revisionObjectId).
          fake.writeRuntimeOutput(
            bindings.planDocument.objectId,
            Buffer.from("# Repaired Plan\n\nComplete plan body.\n", "utf8"),
          );
          fake.writeRuntimeOutput(
            bindings.planReview.objectId,
            Buffer.from(JSON.stringify(validPlanContract), "utf8"),
          );
          emit("Supplied missing plan document and fixed plan review contract.");
        }

        return { stopReason: "end_turn", meta: null };
      },
    );
    const [runWithAssign] = await db
      .select({ assignmentId: schema.runs.executionAssignmentId })
      .from(schema.runs)
      .where(eq(schema.runs.id, seeded.runId));
    boundAssignmentId = runWithAssign.assignmentId!;

    await runFlow(seeded.runId, { db, executionHosts: hosts });

    expect(prompts).toHaveLength(2);
    expect(fake.callsOf("createSession")).toHaveLength(1);
    expect(prompts[1]).toContain("plan-document.md");
    expect(prompts[1]).toContain("plan-review.json");

    const finalRun = await getRun(seeded.runId);
    expect(finalRun.status).toBe("NeedsInput");
    expect(finalRun.currentStepId).toBe("review_plan");

    const attempts = await getAttempts(seeded.runId);
    const planAttempt = attempts.find((a) => a.nodeId === "plan")!;
    expect(planAttempt.status).toBe("Succeeded");
    expect(planAttempt.outputRepair).toMatchObject({
      status: "repaired",
      usedTurns: 1,
      disposition: "repaired",
    });
    expect(
      planAttempt.outputRepair?.originalFailure.deficiencies.map((d) => d.code).sort(),
    ).toEqual(["plan_review_invalid", "plan_review_missing"]);

    const arts = await db
      .select()
      .from(schema.artifactInstances)
      .where(eq(schema.artifactInstances.runId, seeded.runId));
    const docArt = arts.find((a) => a.artifactDefId === "plan-document");
    const revArt = arts.find((a) => a.artifactDefId === "plan-review");
    expect(docArt?.validity).toBe("current");
    expect(revArt?.validity).toBe("current");
    const baseBindings = planReviewOutputBindings({
      runId: seeded.runId,
      nodeAttemptId: planAttempt.id,
      assignmentId: boundAssignmentId,
    });
    expect((revArt?.locator as { objectId?: string })?.objectId).not.toBe(
      baseBindings.planReview.objectId,
    );
  }, 60_000);

  it("preserves legacy output.result.on_mismatch retry when output.repair is disabled alongside output.changes", async () => {
    const wt = await makeGitWorktree();
    const seeded = await seedRun(
      {
        schemaVersion: 1,
        name: "legacy-on-mismatch-with-changes",
        compat: { engine_min: "3.18.0" },
        nodes: [
          {
            id: "edit",
            type: "ai_coding",
            action: { prompt: "Modify src/a.ts and return verdict.\n{{ rework_comments }}" },
            output: {
              result: { schema: SCHEMA, required: true, on_mismatch: "retry" },
              changes: { required: true, paths: ["src/**"] },
              repair: { enabled: false },
            },
            rework: {
              allowedTargets: ["edit"],
              workspacePolicies: ["keep"],
              maxLoops: 1,
              commentsVar: "rework_comments",
            },
            transitions: { success: "done" },
          },
        ],
      },
      {
        repoPath: wt.repoPath,
        workspace: {
          worktreePath: wt.worktreePath,
          parentRepoPath: wt.repoPath,
          branch: wt.branch,
          baseBranch: "main",
        },
      },
    );

    const { hosts, prompts } = await attachHost(seeded.runId, async ({ turn, emit }) => {
      if (turn === 0) {
        await mkdir(join(wt.worktreePath, "src"), { recursive: true });
        await writeFile(join(wt.worktreePath, "src/a.ts"), "export const a = 1;\n");
        await git(wt.worktreePath, "add", "-A");
        await git(wt.worktreePath, "commit", "-q", "-m", "add src/a.ts");
        emit("not valid structured output");
      } else {
        emit(block({ verdict: "ok", score: 99 }));
      }

      return { stopReason: "end_turn", meta: null };
    });

    await runFlow(seeded.runId, { db, executionHosts: hosts });
    const run = await getRun(seeded.runId);
    const attempts = await getAttempts(seeded.runId);

    expect(run.status).toBe("Review");
    expect(prompts).toHaveLength(2);
    expect(attempts).toHaveLength(2);
    expect(attempts[0].status).toBe("Reworked");
    expect(attempts[0].outputRepair).toBeNull();
    expect(attempts[1].status).toBe("Succeeded");
    expect(attempts[1].vars).toMatchObject({ verdict: "ok", score: 99 });
  }, 60_000);

  it("reconstructs prior-round plan_review revision objects durably across a Web restart", async () => {
    const seeded = await seedRun({
      schemaVersion: 1,
      name: "plan-review-multi-round-restart",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "plan",
          type: "ai_coding",
          action: { prompt: "Produce plan document and plan review contract.\n{{ review_comments }}" },
          output: {
            produces: [
              { id: "plan-document", kind: "plan" },
              { id: "plan-review", kind: "plan" },
            ],
            repair: { enabled: true, max_turns: 2 },
          },
          transitions: { success: "review_plan" },
        },
        {
          id: "review_plan",
          type: "human",
          finish: { human: { decisions: ["approve", "rework"] } },
          settings: {
            plan_review: {
              plan_document_artifact: "plan-document",
              plan_review_artifact: "plan-review",
              comments_var: "review_comments",
              answers_var: "plan_answers",
              rework_transition: "rework",
              max_decision_reworks: 1,
            },
          },
          rework: {
            allowedTargets: ["plan"],
            workspacePolicies: ["keep"],
            maxLoops: 1,
            commentsVar: "review_comments",
          },
          transitions: { approve: "done", rework: "plan" },
        },
      ],
    });

    const validPlanContract = {
      schemaVersion: 1,
      plan: { title: "Restart Safe Plan", documentArtifact: "plan-document" },
      assumptions: [],
      decisions: [
        {
          id: "scope",
          question: "Ship?",
          options: [
            { id: "yes", label: "Yes", consequences: "Proceed." },
            { id: "no", label: "No", consequences: "Hold." },
          ],
          recommendation: "yes",
          blocking: true,
        },
      ],
    };

    let boundAssignmentId = "";
    const { fake, hosts, prompts } = await attachHost(
      seeded.runId,
      async ({ turn, nodeAttemptId, emit }) => {
        const bindings = planReviewOutputBindings({
          runId: seeded.runId,
          nodeAttemptId: nodeAttemptId!,
          assignmentId: boundAssignmentId,
        });

        if (turn === 0) {
          // Turn 0 writes an empty (invalid) base plan-document and invalid plan-review.
          fake.writeRuntimeOutput(bindings.planDocument.objectId, Buffer.from("   \n", "utf8"));
          fake.writeRuntimeOutput(bindings.planReview.objectId, Buffer.from("{bad", "utf8"));
          emit("Initial incomplete attempt.");
        } else if (turn === 1) {
          // Round 1 fixes plan-document (sealed as a revision object) while plan-review stays invalid.
          fake.writeRuntimeOutput(
            bindings.planDocument.objectId,
            Buffer.from("# Restart Safe Plan\n\nComplete plan body from round 1.\n", "utf8"),
          );
          emit("Fixed plan document.");
        } else {
          // Round 2 fixes ONLY plan-review (does not touch plan-document) and simulates a
          // Web restart by clearing flowDriverToken before Round 2 evaluation commits.
          fake.writeRuntimeOutput(
            bindings.planReview.objectId,
            Buffer.from(JSON.stringify(validPlanContract), "utf8"),
          );
          emit("Fixed plan review JSON.");
          await db
            .update(schema.runs)
            .set({ flowDriverToken: null, flowDriverLeaseExpiresAt: null })
            .where(eq(schema.runs.id, seeded.runId));
        }

        return { stopReason: "end_turn", meta: null };
      },
    );

    const [runWithAssign] = await db
      .select({ assignmentId: schema.runs.executionAssignmentId })
      .from(schema.runs)
      .where(eq(schema.runs.id, seeded.runId));
    boundAssignmentId = runWithAssign.assignmentId!;

    // Pass 1 yields right after Round 2 finishes on the host (driver claim lost).
    await runFlow(seeded.runId, { db, executionHosts: hosts });
    expect((await getRun(seeded.runId)).status).toBe("Running");

    // Pass 2 starts with empty in-memory resolvedPlanReviewObjectIds, reattaches Round 2,
    // reconstructs Round 1's revision object for plan-document, and advances to review_plan.
    await runFlow(seeded.runId, { db, executionHosts: hosts });

    expect(prompts).toHaveLength(3);
    const finalRun = await getRun(seeded.runId);
    expect(finalRun.status).toBe("NeedsInput");
    expect(finalRun.currentStepId).toBe("review_plan");

    const attempts = await getAttempts(seeded.runId);
    const planAttempt = attempts.find((a) => a.nodeId === "plan")!;
    expect(planAttempt.status).toBe("Succeeded");
    expect(planAttempt.outputRepair).toMatchObject({
      status: "repaired",
      usedTurns: 2,
      disposition: "repaired",
    });

    const arts = await db
      .select()
      .from(schema.artifactInstances)
      .where(eq(schema.artifactInstances.runId, seeded.runId));
    const docArt = arts.find((a) => a.artifactDefId === "plan-document");
    const revArt = arts.find((a) => a.artifactDefId === "plan-review");
    const baseBindings = planReviewOutputBindings({
      runId: seeded.runId,
      nodeAttemptId: planAttempt.id,
      assignmentId: boundAssignmentId,
    });
    expect(docArt?.validity).toBe("current");
    expect(revArt?.validity).toBe("current");
    expect((docArt?.locator as { objectId?: string })?.objectId).not.toBe(
      baseBindings.planDocument.objectId,
    );
    expect((revArt?.locator as { objectId?: string })?.objectId).not.toBe(
      baseBindings.planReview.objectId,
    );
  }, 60_000);

  it("IT-AOV-07 rejects a Turn 0 valid plan-document deleted during Round 1 live_reuse via runtimeObjectOutcomes instead of falling back to the base object", async () => {
    const manifest = {
      schemaVersion: 1 as const,
      name: "plan-review-deleted-during-repair",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "plan",
          type: "ai_coding" as const,
          action: { prompt: "Draft the plan document and plan-review JSON.\n{{ review_comments }}" },
          output: {
            produces: [
              { id: "plan-document", kind: "plan" },
              { id: "plan-review", kind: "plan" },
            ],
            repair: { enabled: true, max_turns: 2 },
          },
          transitions: { success: "review_plan" },
        },
        {
          id: "review_plan",
          type: "human" as const,
          settings: {
            plan_review: {
              plan_document_artifact: "plan-document",
              plan_review_artifact: "plan-review",
              comments_var: "review_comments",
              answers_var: "plan_answers",
              rework_transition: "rework",
              max_decision_reworks: 1,
            },
          },
          rework: {
            allowedTargets: ["plan"],
            workspacePolicies: ["keep"],
            maxLoops: 1,
            commentsVar: "review_comments",
          },
          finish: { human: { decisions: ["approve", "rework"] } },
          transitions: { approve: "done", rework: "plan" },
        },
      ],
    };

    const seeded = await seedRun(manifest);
    const validPlanContract = {
      schemaVersion: 1,
      plan: { title: "Deletion Safe Plan", documentArtifact: "plan-document" },
      assumptions: [],
      decisions: [
        {
          id: "scope",
          question: "Ship?",
          options: [
            { id: "yes", label: "Yes", consequences: "Proceed." },
            { id: "no", label: "No", consequences: "Hold." },
          ],
          recommendation: "yes",
          blocking: true,
        },
      ],
    };

    let boundAssignmentId = "";
    const { fake, hosts, prompts } = await attachHost(
      seeded.runId,
      async ({ turn, nodeAttemptId, emit }) => {
        const bindings = planReviewOutputBindings({
          runId: seeded.runId,
          nodeAttemptId: nodeAttemptId!,
          assignmentId: boundAssignmentId,
        });

        if (turn === 0) {
          // Turn 0 writes a valid plan-document (sealed as available baseId) + invalid plan-review.
          fake.writeRuntimeOutput(
            bindings.planDocument.objectId,
            Buffer.from("# Turn 0 Plan\n\nValid body.\n", "utf8"),
          );
          fake.writeRuntimeOutput(
            bindings.planReview.objectId,
            Buffer.from("{broken", "utf8"),
          );
          emit("Turn 0: wrote plan-document and malformed plan-review.");
        } else if (turn === 1) {
          // Round 1 fixes plan-review BUT deletes plan-document from the live session output path.
          fake.deleteRuntimeOutput(bindings.planDocument.objectId);
          fake.writeRuntimeOutput(
            bindings.planReview.objectId,
            Buffer.from(JSON.stringify(validPlanContract), "utf8"),
          );
          emit("Round 1: fixed plan-review but accidentally deleted plan-document.");
        } else {
          // Round 2 restores plan-document so both outputs exist on disk.
          fake.writeRuntimeOutput(
            bindings.planDocument.objectId,
            Buffer.from("# Restored Plan\n\nRestored body.\n", "utf8"),
          );
          emit("Round 2: restored plan-document.");
        }

        return { stopReason: "end_turn", meta: null };
      },
    );

    const [runWithAssign] = await db
      .select({ assignmentId: schema.runs.executionAssignmentId })
      .from(schema.runs)
      .where(eq(schema.runs.id, seeded.runId));
    boundAssignmentId = runWithAssign.assignmentId!;

    await runFlow(seeded.runId, { db, executionHosts: hosts });

    // Must NOT advance after Round 1; must request Round 2 for missing plan-document.md.
    expect(prompts).toHaveLength(3);
    expect(prompts[2]).toContain("plan-document.md");
    const finalRun = await getRun(seeded.runId);
    expect(finalRun.status).toBe("NeedsInput");
    expect(finalRun.currentStepId).toBe("review_plan");

    const attempts = await getAttempts(seeded.runId);
    const planAttempt = attempts.find((a) => a.nodeId === "plan")!;
    expect(planAttempt.status).toBe("Succeeded");
    expect(planAttempt.outputRepair?.usedTurns).toBe(2);
    expect(planAttempt.outputRepair?.rounds[0]?.outcome).toBe("still_deficient");
    expect(planAttempt.outputRepair?.rounds[1]?.outcome).toBe("repaired");
  }, 60_000);

  it("leaves output_repair null and emits no output_repair events on non-recoverable failure when output.repair is disabled", async () => {
    const manifest = {
      schemaVersion: 1 as const,
      name: "disabled-repair-non-recoverable",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "analyze",
          type: "ai_coding" as const,
          action: { prompt: "Analyze." },
          output: {
            result: {
              schema: "missing-schema-file.json",
              required: true,
            },
          },
          transitions: { success: "done" },
        },
      ],
    };

    const seeded = await seedRun(manifest);
    const { hosts } = await attachHost(seeded.runId, async ({ emit }) => {
      emit(block({ verdict: "ok" }));
      return { stopReason: "end_turn", meta: null };
    });

    await runFlow(seeded.runId, { db, executionHosts: hosts });

    const finalRun = await getRun(seeded.runId);
    expect(finalRun.status).toBe("Failed");
    const [attempt] = await getAttempts(seeded.runId);
    expect(attempt.status).toBe("Failed");
    expect(attempt.outputRepair).toBeNull();
    const events = await getRunStreamEvents(seeded.runId);
    expect(events.some((e) => e.eventType.startsWith("node.output_repair."))).toBe(false);
  }, 30_000);
});
