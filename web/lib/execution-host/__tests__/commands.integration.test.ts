// ADR-166 T1.2 — execution_commands ledger (C1–C5): the E-EH-12 payload
// projection and the CAS state machine.

import type { Db } from "@/lib/execution-host/db";
import type { ExecutionCommand, ExecutionEvent } from "@/lib/db/schema";
import type { CommandReceipt } from "@/lib/execution-host/contracts";
import type { CommandKind } from "@/lib/execution-host/types";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as fullSchema from "@/lib/db/schema";
import { freshQualificationSafetyReason } from "@/lib/agents/retry-guards";
import {
  holdOutboundCommandForReceipt,
  recordOutboundPreflightRefusal,
  wasProvenUnsent,
} from "../outbound-command-continuity";
import { MaisterError } from "@/lib/errors";
import { mintAssignment } from "@/lib/execution-host/assignments";
import {
  casTransition,
  claimDelivering,
  failRetryable,
  getCommand,
  insertCommand,
  loadOpenCommands,
  markAccepted,
  markFailed,
  markFenced,
  markSucceeded,
  requeueDelivering,
} from "@/lib/execution-host/commands";
import { UNKNOWN_OUTCOME_DETAIL } from "@/lib/execution-host/contracts";
import { redactPayload } from "@/lib/execution-host/redact";
import {
  startAsyncPrompt,
  waitForPromptCompletion,
} from "@/lib/execution-host/deliverer";
import { buildEnvelope } from "@/lib/execution-host/ledger";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { createLocalDirectTransport } from "@/lib/execution-host/transports/local-direct";
import {
  depositPromptReceipt,
  recordPromptEvent,
  reconcileStoredPromptEvidence,
} from "@/lib/execution-host/prompt-evidence";
import { ingestRuntimeEvent } from "@/lib/execution-host/events/ingest";
import {
  seedLocalHost,
  seedProject,
  seedRun,
} from "@/test-support/execution-host-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = fullSchema as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: Db;
let projectId: string;
let hostId: string;
let hostKey: string;
const terminalStreamId = randomUUID();
let terminalSequence = 0;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "eh_commands_test",
  });
  db = testDatabase.db as unknown as Db;
  projectId = await seedProject(testDatabase.db);
  const host = await seedLocalHost(testDatabase.db);

  hostId = host.id;
  hostKey = host.hostKey;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

async function seedAssignment() {
  const runId = await seedRun(testDatabase.db, { projectId });
  const assignment = await db.transaction((tx) =>
    mintAssignment(tx as unknown as Db, { runId, hostId, reason: "launch" }),
  );

  return { runId, assignment };
}

// S2.12: a prompt row carries an owner, so this suite mints one the way the
// ledger constraint requires instead of reaching for the unowned insert path.
async function insertOwnedPrompt(input: {
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
  payload: unknown;
  targetSessionId?: string;
}): Promise<ExecutionCommand> {
  const id = randomUUID();
  const rows = (await db
    .insert(schema.executionCommands)
    .values({
      id,
      runId: input.runId,
      executionAssignmentId: input.assignmentId,
      executionHostId: hostId,
      assignmentEpoch: input.assignmentEpoch,
      kind: "session.prompt",
      targetSessionId: input.targetSessionId ?? null,
      // The same projection `insertCommand` applies, so redaction stays under
      // test on the owned path too.
      payload: redactPayload("session.prompt", input.payload),
      maxAttempts: 3,
      ownerKind: "flow_node_attempt",
      ownerRef: {
        version: 1,
        variant: "node",
        nodeAttemptId: randomUUID(),
        promptOrdinal: 0,
        runId: input.runId,
        runSessionId: randomUUID(),
        incarnationId: randomUUID(),
        assignmentId: input.assignmentId,
        assignmentEpoch: input.assignmentEpoch,
      },
      logicalOperationKey: `flow_node_attempt:node:${id}:0`,
      requestSchema: "maister.command.request.v1",
      requestSha256: "d".repeat(64),
    })
    .returning()) as unknown as ExecutionCommand[];

  return rows[0];
}

async function persistTerminalEvent(
  command: ExecutionCommand,
  receipt: CommandReceipt,
): Promise<ExecutionEvent> {
  await ingestTerminalEvent(command, receipt);
  const [event] = await db
    .select()
    .from(fullSchema.executionEvents)
    .where(eq(fullSchema.executionEvents.id, receipt.eventId!));

  expect(event.ingestDisposition).toBe("accepted");

  return event;
}

// A real Postgres refusal of one command's terminal payload (22P05, as for an
// untranslatable escape), so ingest records a `payload_unstorable` skip.
async function refuseTerminalOf(commandId: string): Promise<void> {
  await testDatabase.pool.query(`
    create table if not exists test_unstorable_commands (command_id text primary key);
    create or replace function test_refuse_unstorable() returns trigger language plpgsql as $$
    begin
      if new.event_type = 'session.command' and exists (
        select 1 from test_unstorable_commands where command_id = new.payload ->> 'commandId'
      ) then
        raise exception 'unsupported Unicode escape sequence' using errcode = '22P05';
      end if;
      return new;
    end $$;
    drop trigger if exists test_refuse_unstorable on execution_events;
    create trigger test_refuse_unstorable before insert on execution_events
      for each row execute function test_refuse_unstorable();
  `);
  await testDatabase.pool.query(
    "insert into test_unstorable_commands values ($1) on conflict do nothing",
    [commandId],
  );
}

async function ingestTerminalEvent(
  command: ExecutionCommand,
  receipt: CommandReceipt,
): Promise<void> {
  await testDatabase.pool.query(
    "update runs set execution_data_plane_mode = 'canonical_events_v1', execution_assignment_id = $2 where id = $1",
    [command.runId, command.executionAssignmentId],
  );
  await ingestRuntimeEvent({
    db,
    executionHostId: hostId,
    envelope: {
      envelopeVersion: 1,
      eventId: receipt.eventId!,
      hostKey,
      hostBootId: randomUUID(),
      streamId: terminalStreamId,
      sequence: String(terminalSequence++),
      runId: command.runId,
      assignmentId: command.executionAssignmentId,
      assignmentEpoch: command.assignmentEpoch,
      hostSessionId: command.targetSessionId ?? randomUUID(),
      eventType: "session.command",
      occurredAt: new Date().toISOString(),
      payloadSchema: "maister.session.command.v1",
      payload: {
        commandId: command.id,
        kind: "session.prompt",
        phase: "completed",
        ...(receipt.phase === "completed"
          ? { status: "succeeded", result: receipt.body }
          : { status: "failed", error: receipt.body }),
      },
    },
  });
}

async function readCommand(id: string) {
  const rows = (await db
    .select()
    .from(schema.executionCommands)
    .where(eq(schema.executionCommands.id, id))) as unknown as Array<{
    state: string;
    attempts: number;
    payload: Record<string, unknown>;
    completedAt: Date | null;
    acceptedAt: Date | null;
    nextAttemptAt: Date | null;
    result: Record<string, unknown> | null;
    lastError: Record<string, unknown> | null;
  }>;

  return rows[0];
}

const SENTINEL_TOKEN = "sk-live-SENTINEL-1234567890";
const SENTINEL_PROMPT = "PROMPT-BODY-SENTINEL do the thing";
const SENTINEL_PATH = "/secret/worktree/SENTINEL-PATH";

// Keys that carry a path, a body, a secret, or an argv token: none may
// survive the projection at any depth.
const FORBIDDEN_KEYS = [
  "path",
  "repoPath",
  "worktreePath",
  "confineRoot",
  "capabilityProfilePath",
  "prompt",
  "contentBlocks",
  "env",
  "args",
  "command",
  "apiKey",
  "mcpServers",
  "adapterLaunch",
  "hooksConfig",
  "enforcementProfile",
  "contextMounts",
];

function deepKeys(value: unknown, prefix = ""): string[] {
  if (!value || typeof value !== "object") return [];
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => deepKeys(item, `${prefix}[${i}]`));
  }

  return Object.entries(value as Record<string, unknown>).flatMap(
    ([key, child]) => [
      `${prefix}${key}`,
      ...deepKeys(child, `${prefix}${key}.`),
    ],
  );
}

function leafNames(value: unknown): string[] {
  return deepKeys(value).map((k) =>
    k
      .split(".")
      .pop()!
      .replace(/\[\d+\]$/, ""),
  );
}

describe("insertCommand", () => {
  it("C1: the per-kind ALLOW-list projection — ids, names and counts survive; no path, body, secret or argv key does", async () => {
    const { runId, assignment } = await seedAssignment();
    const insert = (kind: CommandKind, payload: unknown) =>
      kind === "session.prompt"
        ? insertOwnedPrompt({
            runId,
            assignmentId: assignment.id,
            assignmentEpoch: assignment.epoch,
            payload,
          })
        : insertCommand(db, {
            runId,
            assignmentId: assignment.id,
            hostId,
            assignmentEpoch: assignment.epoch,
            kind,
            maxAttempts: 3,
            payload,
          });

    const create = await insert("session.create", {
      executionWorkspaceId: "ws_" + "b".repeat(32),
      stepId: "plan",
      nodeAttemptId: "attempt-1",
      sessionName: "default",
      resumeSessionId: "acp-prior",
      readOnlySession: false,
      autoApprovePermissions: true,
      reapOnEndTurn: false,
      executor: {
        agent: "claude",
        model: "claude-sonnet-4-6",
        env: { ANTHROPIC_AUTH_TOKEN: SENTINEL_TOKEN },
      },
      runner: {
        adapter: "claude",
        model: "claude-sonnet-4-6",
        provider: {
          kind: "anthropic_compatible",
          baseUrl: "https://x/" + SENTINEL_TOKEN,
        },
        env: { ZAI_API_KEY: SENTINEL_TOKEN },
        apiKey: SENTINEL_TOKEN,
      },
      capabilityProfileObjectId: "f7f4ea9b-598b-4f97-97b5-5ca52d46056e",
      outputObjects: [
        {
          objectId: "75cb17b1-ea05-45af-9209-15f181b10925",
          kind: "plan_review",
          logicalName: "plan-review.json",
          mimeType: "application/json",
          generation: 1,
          retentionClass: "run",
          envName: "MAISTER_PLAN_REVIEW_FILE",
        },
      ],
      adapterLaunch: {
        env: { MAISTER_CAPABILITY_PROFILE: SENTINEL_PATH },
        preArgs: ["--x"],
      },
      // ADR-179 (E-EH-12): the value maps must survive the projection no better
      // than anything else. A LITERAL is stored and returned by catalog reads
      // (D1) — but the command LEDGER reduces `mcpServers` to a count, so
      // neither a literal nor a reference reaches `execution_commands.payload`.
      mcpServers: [
        {
          name: "maister",
          command: "/bin/" + SENTINEL_PATH,
          args: [SENTINEL_TOKEN],
          env: { T: SENTINEL_TOKEN },
        },
        {
          name: "other",
          transport: "http",
          url: "https://h/" + SENTINEL_TOKEN,
          headers: { "X-Api-Key": SENTINEL_TOKEN },
          bearerTokenEnv: "env:SENTINEL_REF",
        },
      ],
      hooksConfig: { repetition: { max: 3 } },
      // A stray body on the wrong kind never leaks either.
      prompt: SENTINEL_PROMPT,
    });
    const prompt = await insert("session.prompt", {
      stepId: "plan",
      nodeAttemptId: "attempt-1",
      prompt: SENTINEL_PROMPT,
      contentBlocks: [
        { type: "text", text: SENTINEL_PROMPT },
        { type: "resource_link", uri: "file://" + SENTINEL_PATH, name: "f" },
      ],
      readOnlyTurn: true,
    });
    const adopt = await insert("workspace.adopt", {
      runId,
      projectSlug: "demo",
      kind: "git_worktree",
      path: SENTINEL_PATH,
      repoPath: SENTINEL_PATH + "/repo",
      contextMounts: [
        {
          slug: "api",
          mountPath: SENTINEL_PATH + "/ctx",
          repoPath: SENTINEL_PATH,
          committish: "0123456789abcdef",
          ref: "main",
          projectId: "p",
        },
      ],
    });
    const input = await insert("session.input", {
      kind: "permission",
      action: "select",
      requestId: "r1",
      optionId: "allow",
      reason: "because",
      extra: SENTINEL_TOKEN,
    });
    const teardown = await Promise.all([
      insert("session.cancel", { anything: SENTINEL_TOKEN }),
      insert("session.checkpoint", { anything: SENTINEL_TOKEN }),
      insert("session.delete", { anything: SENTINEL_TOKEN }),
      insert("workspace.release", { anything: SENTINEL_TOKEN }),
    ]);

    expect(create.state).toBe("queued");
    expect(create.attempts).toBe(0);
    expect(create.completedAt).toBeNull();

    for (const row of [create, prompt, adopt, input, ...teardown]) {
      const persisted = await readCommand(row.id);
      const json = JSON.stringify(persisted.payload);

      expect(json, row.kind).not.toContain(SENTINEL_TOKEN);
      expect(json, row.kind).not.toContain(SENTINEL_PROMPT);
      expect(json, row.kind).not.toContain(SENTINEL_PATH);
      for (const key of leafNames(persisted.payload)) {
        expect(FORBIDDEN_KEYS, `${row.kind} leaked key ${key}`).not.toContain(
          key,
        );
      }
    }

    expect((await readCommand(create.id)).payload).toEqual({
      executionWorkspaceId: "ws_" + "b".repeat(32),
      stepId: "plan",
      nodeAttemptId: "attempt-1",
      sessionName: "default",
      resumeSessionId: "acp-prior",
      readOnlySession: false,
      autoApprovePermissions: true,
      reapOnEndTurn: false,
      executor: { agent: "claude", model: "claude-sonnet-4-6" },
      runner: {
        adapter: "claude",
        model: "claude-sonnet-4-6",
        provider: { kind: "anthropic_compatible" },
      },
      mcpServerCount: 2,
      hasCapabilityProfile: true,
      hasCapabilityInstructions: false,
      runtimeOutputCount: 1,
      hasAdapterLaunch: true,
      hasHooksConfig: true,
      hasEnforcementProfile: false,
    });
    expect((await readCommand(prompt.id)).payload).toEqual({
      stepId: "plan",
      promptBytes: Buffer.byteLength(SENTINEL_PROMPT, "utf8"),
      contentBlockCount: 2,
    });
    expect((await readCommand(adopt.id)).payload).toEqual({
      runId,
      projectSlug: "demo",
      kind: "git_worktree",
      contextMountCount: 1,
    });
    expect((await readCommand(input.id)).payload).toEqual({
      kind: "permission",
      action: "select",
      requestId: "r1",
      optionId: "allow",
      reason: "because",
    });
    for (const row of teardown) {
      expect((await readCommand(row.id)).payload, row.kind).toEqual({});
    }
  });
});

describe("CAS transitions", () => {
  it("C2: queued→delivering→succeeded with the attempts predicate; a stale attempt number is ignored", async () => {
    const { runId, assignment } = await seedAssignment();
    const row = await insertCommand(db, {
      runId,
      assignmentId: assignment.id,
      hostId,
      assignmentEpoch: assignment.epoch,
      kind: "session.checkpoint",
      maxAttempts: 3,
      payload: {},
    });

    const claimed = await claimDelivering(db, row.id, 0);

    expect(claimed.changed).toBe(true);
    expect(claimed.row?.state).toBe("delivering");
    expect(claimed.row?.attempts).toBe(1);
    expect(claimed.row?.deliveringSince).not.toBeNull();

    // A stale ack (attempt 0) after the claim bumped attempts to 1.
    const stale = await markSucceeded(db, row.id, 0, { ok: true });

    expect(stale.changed).toBe(false);
    expect((await readCommand(row.id)).state).toBe("delivering");

    const acked = await markSucceeded(db, row.id, 1, {
      alreadyCheckpointed: false,
    });

    expect(acked.changed).toBe(true);

    const final = await readCommand(row.id);

    expect(final.state).toBe("succeeded");
    expect(final.completedAt).not.toBeNull();
    expect(final.result).toEqual({ alreadyCheckpointed: false });
  });

  it("C3: a signal on a terminal row changes nothing and logs command-late-signal", async () => {
    const { runId, assignment } = await seedAssignment();
    const row = await insertOwnedPrompt({
      runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      payload: { stepId: "plan", prompt: "x" },
    });

    await claimDelivering(db, row.id, 0);
    await markAccepted(db, row.id, 1);
    await markSucceeded(db, row.id, 1, { stopReason: "end_turn" });

    const logger = pino({ level: "silent" });
    const warn = vi.spyOn(logger, "warn");

    const late = await markFenced(
      db,
      row.id,
      null,
      { code: "FENCED" },
      { logger },
    );

    expect(late.changed).toBe(false);
    expect(late.row?.state).toBe("succeeded");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toBe("command-late-signal");
    expect((warn.mock.calls[0][0] as { terminal: boolean }).terminal).toBe(
      true,
    );

    const persisted = await readCommand(row.id);

    expect(persisted.state).toBe("succeeded");
    expect(persisted.result).toEqual({ stopReason: "end_turn" });
    expect(persisted.lastError).toBeNull();
  });

  it("C4: failRetryable re-queues with next_attempt_at while attempts < max, then fails", async () => {
    const { runId, assignment } = await seedAssignment();
    const row = await insertCommand(db, {
      runId,
      assignmentId: assignment.id,
      hostId,
      assignmentEpoch: assignment.epoch,
      kind: "session.input",
      maxAttempts: 2,
      payload: { action: "select", requestId: "r1", optionId: "allow" },
    });
    const later = new Date(Date.now() + 5_000);

    await claimDelivering(db, row.id, 0);
    const first = await failRetryable(
      db,
      row.id,
      1,
      { code: "ECONNREFUSED" },
      { nextAttemptAt: later },
    );

    expect(first.exhausted).toBe(false);
    expect(first.row?.state).toBe("queued");
    expect(first.row?.nextAttemptAt?.getTime()).toBe(later.getTime());
    expect(first.row?.deliveringSince).toBeNull();
    expect(first.row?.lastError).toEqual({ code: "ECONNREFUSED" });

    await claimDelivering(db, row.id, 1);
    const second = await failRetryable(
      db,
      row.id,
      2,
      { code: "ECONNREFUSED" },
      { nextAttemptAt: later },
    );

    expect(second.exhausted).toBe(true);
    expect(second.row?.state).toBe("failed");
    expect(second.row?.completedAt).not.toBeNull();
    expect((await readCommand(row.id)).attempts).toBe(2);
  });

  it("C5: loadOpenCommands returns only queued|delivering|accepted", async () => {
    const { runId, assignment } = await seedAssignment();
    const mk = (kind: "session.cancel" | "session.delete") =>
      insertCommand(db, {
        runId,
        assignmentId: assignment.id,
        hostId,
        assignmentEpoch: assignment.epoch,
        kind,
        maxAttempts: 3,
        payload: {},
      });
    const queued = await mk("session.cancel");
    const delivering = await mk("session.cancel");
    const accepted = await mk("session.cancel");
    const succeeded = await mk("session.delete");
    const fenced = await mk("session.delete");

    await claimDelivering(db, delivering.id, 0);
    await claimDelivering(db, accepted.id, 0);
    await markAccepted(db, accepted.id, 1);
    await claimDelivering(db, succeeded.id, 0);
    await markSucceeded(db, succeeded.id, 1, null);
    await markFenced(db, fenced.id, null, { code: "FENCED" });

    const open = (await loadOpenCommands(db)).filter((c) => c.runId === runId);
    const ids = new Set(open.map((c) => c.id));

    expect(ids.has(queued.id)).toBe(true);
    expect(ids.has(delivering.id)).toBe(true);
    expect(ids.has(accepted.id)).toBe(true);
    expect(ids.has(succeeded.id)).toBe(false);
    expect(ids.has(fenced.id)).toBe(false);
    expect(open.map((c) => c.state).sort()).toEqual([
      "accepted",
      "delivering",
      "queued",
    ]);
  });
});

describe("prompt receipt reconciliation", () => {
  // ADR-184 amendment 2026-09-28: the frontier walks past a terminal the
  // manager could not store, and the canonical feed can never settle it —
  // before this it waited forever with no verdict. A v1 receipt names the
  // terminal only by its event id.
  it("a v1 prompt whose terminal is a payload_unstorable skip is quarantined terminal_unstorable", async () => {
    const { runId, assignment } = await seedAssignment();
    const row = await insertOwnedPrompt({
      runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      targetSessionId: randomUUID(),
      payload: { stepId: "unstorable-terminal" },
    });

    await claimDelivering(db, row.id, 0);
    await markAccepted(db, row.id, 1);
    const receipt = {
      commandId: row.id,
      runId,
      kind: "session.prompt" as const,
      assignmentEpoch: assignment.epoch,
      phase: "completed" as const,
      httpStatus: 200,
      body: { stopReason: "end_turn" },
      receivedAt: row.createdAt.toISOString(),
      completedAt: new Date().toISOString(),
      eventId: randomUUID(),
      inflight: false,
    };

    expect((await depositPromptReceipt(db, row.id, receipt)).disposition).toBe(
      "waiting",
    );
    await refuseTerminalOf(row.id);
    await ingestTerminalEvent(row, receipt);
    const skipped = await testDatabase.pool.query(
      "select reason from execution_event_skips where event_id = $1",
      [receipt.eventId],
    );

    expect(skipped.rows).toEqual([{ reason: "payload_unstorable" }]);
    const result = await reconcileStoredPromptEvidence(
      db,
      row.id,
      AbortSignal.timeout(1000),
    );

    expect(result.disposition).toBe("quarantined");
    expect(await readCommand(row.id)).toMatchObject({
      state: "accepted",
      applicationState: "poisoned",
      applicationError: {
        reason: "prompt_terminal_conflict",
        causeCode: "terminal_unstorable",
      },
    });
  });

  it.each(["completed", "rejected"] as const)(
    "AT-06: recovery preserves %s receipt-first evidence without settling the prompt",
    async (phase) => {
      const { runId, assignment } = await seedAssignment();
      const row = await insertOwnedPrompt({
        runId,
        assignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        targetSessionId: randomUUID(),
        payload: { stepId: "receipt-first" },
      });

      await claimDelivering(db, row.id, 0);
      await markAccepted(db, row.id, 1);
      const body =
        phase === "completed"
          ? { stopReason: "end_turn" }
          : {
              code: "PRECONDITION",
              message: "turn could not complete",
              details: { reason: "turn_lost", context: { generation: 7 } },
            };
      const receipt = {
        commandId: row.id,
        runId,
        kind: "session.prompt" as const,
        assignmentEpoch: assignment.epoch,
        phase,
        httpStatus: phase === "completed" ? 200 : 409,
        body,
        receivedAt: row.createdAt.toISOString(),
        completedAt: new Date().toISOString(),
        eventId: randomUUID(),
        inflight: false,
      };

      await recoverExecutionCommands({
        db,
        graceMs: 0,
        transport: {
          ...createLocalDirectTransport(),
          getCommandReceipt: async (id) => (id === row.id ? receipt : null),
        },
      });

      expect(await readCommand(row.id)).toMatchObject({
        state: "accepted",
        result: null,
        lastError: null,
      });
      const event = await persistTerminalEvent(row, receipt);
      const projected = await db.transaction((tx) =>
        recordPromptEvent(tx, event),
      );

      expect(projected.disposition).toBe("settled");
      expect(projected.command.terminalEventId).toBe(event.id);
      expect(projected.command.terminalEvidenceSha256).toMatch(
        /^[a-f0-9]{64}$/,
      );
      expect(projected.command.receiptEvidence?.body).toEqual(body);
      expect(
        phase === "completed"
          ? projected.command.result
          : projected.command.lastError,
      ).toEqual(body);
      const replays = await Promise.all(
        [1, 2].map(() =>
          reconcileStoredPromptEvidence(db, row.id, AbortSignal.timeout(1000)),
        ),
      );

      expect(replays.map((replay) => replay.disposition)).toEqual([
        "settled",
        "settled",
      ]);
      const changedBody =
        phase === "completed"
          ? { stopReason: "cancelled" }
          : {
              ...body,
              details: { reason: "turn_lost", context: { generation: 8 } },
            };
      const conflict = await depositPromptReceipt(db, row.id, {
        ...receipt,
        body: changedBody,
      });

      expect(conflict.disposition).toBe("quarantined");
      expect(conflict.command.receiptEvidence?.body).toEqual(body);
      expect(
        phase === "completed"
          ? conflict.command.result
          : conflict.command.lastError,
      ).toEqual(body);
      await expect(
        testDatabase.pool.query(
          "update execution_commands set terminal_evidence_sha256 = null where id = $1",
          [row.id],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "execution_commands_immutable_terminal_evidence",
      });
    },
  );

  it("keeps a terminal admission receipt as evidence until its canonical event arrives", async () => {
    const { runId, assignment } = await seedAssignment();
    const row = await insertOwnedPrompt({
      runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      payload: { stepId: "plan", prompt: "lost admission acknowledgement" },
    });
    const terminalBody = { stopReason: "end_turn", meta: null };
    const handle = await startAsyncPrompt({
      db,
      command: row,
      envelope: buildEnvelope({
        commandId: row.id,
        kind: "session.prompt",
        hostKey: "eh_test",
        assignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        runId,
        payload: row.payload,
      }),
      start: async () => {
        throw new MaisterError("EXECUTOR_UNAVAILABLE", "admission ACK lost", {
          details: { transport: UNKNOWN_OUTCOME_DETAIL },
        });
      },
      lookupReceipt: async () => ({
        commandId: row.id,
        runId,
        kind: "session.prompt",
        assignmentEpoch: assignment.epoch,
        phase: "completed",
        httpStatus: 200,
        body: terminalBody,
        receivedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        eventId: randomUUID(),
        inflight: false,
      }),
      sleep: async () => {},
    });

    expect(handle).toEqual({ commandId: row.id });
    expect(await readCommand(row.id)).toMatchObject({
      state: "accepted",
      result: null,
      lastError: null,
    });
  });

  it("keeps canonical event authority after release, then accepts its agreeing terminal receipt", async () => {
    const { runId, assignment } = await seedAssignment();
    const row = await insertOwnedPrompt({
      runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      payload: { stepId: "plan", prompt: "checkpoint race" },
    });

    await claimDelivering(db, row.id, 0);
    await markAccepted(db, row.id, 1);
    await testDatabase.pool.query(
      `update execution_assignments
       set state = 'released', ended_at = now(), released_reason = 'checkpointed'
       where id = $1`,
      [assignment.id],
    );

    const terminalBody = { stopReason: "cancelled" };
    const terminalReceipt = {
      commandId: row.id,
      runId,
      kind: "session.prompt" as const,
      assignmentEpoch: assignment.epoch,
      phase: "completed" as const,
      httpStatus: 200,
      body: terminalBody,
      receivedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      eventId: randomUUID(),
      inflight: false,
    };
    const abort = new AbortController();
    const abortTimer = setTimeout(() => abort.abort(), 25);

    await expect(
      waitForPromptCompletion({
        db,
        handle: { commandId: row.id },
        signal: abort.signal,
        assignmentIsCurrent: async () => false,
        lookupReceipt: async () => terminalReceipt,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "prompt_wait_aborted" },
    });
    clearTimeout(abortTimer);
    expect(await readCommand(row.id)).toMatchObject({
      state: "accepted",
      result: null,
      lastError: null,
    });

    const event = await persistTerminalEvent(row, terminalReceipt);

    await db.transaction((tx) => recordPromptEvent(tx, event));
    const result = await waitForPromptCompletion({
      db,
      handle: { commandId: row.id },
      assignmentIsCurrent: async () => false,
      lookupReceipt: async () => {
        throw new Error("verified receipt must survive an unavailable host");
      },
    });

    expect(result).toEqual(terminalBody);
    expect(await readCommand(row.id)).toMatchObject({
      state: "succeeded",
      result: terminalBody,
      lastError: null,
    });
  });

  it("outbound preflight refusal clears nextAttemptAt and cannot be clobbered by a concurrent holdOutboundCommandForReceipt", async () => {
    const { runId, assignment } = await seedAssignment();
    const row = await insertCommand(db, {
      runId,
      assignmentId: assignment.id,
      hostId,
      assignmentEpoch: assignment.epoch,
      kind: "session.cancel",
      payload: { reason: "outbound-preflight-refusal-race" },
      maxAttempts: 3,
    });

    const claimed = await claimDelivering(db, row.id, 0, {
      transportState: "dispatching",
    });
    expect(claimed.changed).toBe(true);
    expect(claimed.row?.transportState).toBe("dispatching");

    const now = new Date();
    const retry = await casTransition(db, row.id, ["delivering"], 1, {
      attempts: 2,
      nextAttemptAt: new Date(now.getTime() + 30_000),
      transportState: "dispatching",
      deliveringSince: now,
    });
    expect(retry.changed).toBe(true);
    const staleSnapshot = retry.row!;

    await recordOutboundPreflightRefusal(
      db,
      staleSnapshot,
      new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The connector refused local admission before dispatch",
        {
          details: {
            reason: "admission_refused",
            operation: "stageCPrepare",
            transport: "not_sent",
          },
        },
      ),
    );

    const afterRefusal = await getCommand(db, row.id);
    expect(afterRefusal).toMatchObject({
      state: "delivering",
      attempts: 2,
      transportState: "not_sent",
      nextAttemptAt: null,
    });
    expect(wasProvenUnsent(afterRefusal!)).toBe(true);

    // Simulate a second replica holding a stale pre-refusal snapshot of the
    // same delivering attempt and trying to park it in reconciliation_required.
    await holdOutboundCommandForReceipt(db, staleSnapshot, now);

    const afterRace = await getCommand(db, row.id);
    expect(afterRace).toMatchObject({
      state: "delivering",
      attempts: 2,
      transportState: "not_sent",
      nextAttemptAt: null,
    });
    expect(wasProvenUnsent(afterRace!)).toBe(true);
  });

  it("R2-02: markSucceeded transitions dispatching transportState to acknowledged so fresh_qualification retry stays eligible", async () => {
    const taskId = `task-r2-02-${randomUUID().slice(0, 8)}`;
    await db.insert(fullSchema.tasks).values({
      id: taskId,
      projectId,
      number: 99,
      title: "R2-02 retry eligibility",
      prompt: "Verify R2-02 fresh_qualification eligibility after immediate ACK",
      status: "InFlight",
    });
    const runId = `run-r2-02-${randomUUID().slice(0, 8)}`;
    await db.insert(fullSchema.runs).values({
      id: runId,
      projectId,
      taskId,
      runKind: "agent",
      workspaceMode: "own",
      flowVersion: "1.0.0",
      status: "Running",
      startedAt: new Date(),
    });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx as unknown as Db, { runId, hostId, reason: "launch" }),
    );
    const cmd = await insertCommand(db, {
      runId,
      assignmentId: assignment.id,
      hostId,
      assignmentEpoch: assignment.epoch,
      kind: "session.cancel",
      payload: { reason: "r2-02-immediate-ack" },
      maxAttempts: 3,
    });

    const claimed = await claimDelivering(db, cmd.id, 0);
    expect(claimed.changed).toBe(true);
    expect(claimed.row?.transportState).toBe("dispatching");

    const succeeded = await markSucceeded(db, cmd.id, 1, { ok: true });
    expect(succeeded.changed).toBe(true);
    expect(succeeded.row?.state).toBe("succeeded");
    expect(succeeded.row?.transportState).toBe("acknowledged");

    const endedAt = new Date();
    await db
      .update(fullSchema.executionAssignments)
      .set({ state: "released", endedAt, releasedReason: "failed" })
      .where(eq(fullSchema.executionAssignments.id, assignment.id));
    const [failedRun] = await db
      .update(fullSchema.runs)
      .set({ status: "Failed", endedAt })
      .where(eq(fullSchema.runs.id, runId))
      .returning();

    expect(await freshQualificationSafetyReason(db, failedRun!)).toBeNull();
  });

  it("R3-02: requeueDelivering, markFailed, markFenced, and reachable-404 orphan never leave dispatching on terminal or queued commands", async () => {
    const taskId = `task-r3-02-${randomUUID().slice(0, 8)}`;
    await db.insert(fullSchema.tasks).values({
      id: taskId,
      projectId,
      number: 100,
      title: "R3-02 sibling transport transitions",
      prompt: "Verify R3-02 dispatching coercion and orphan 404 retry safety",
      status: "InFlight",
    });
    const runId = `run-r3-02-${randomUUID().slice(0, 8)}`;
    await db.insert(fullSchema.runs).values({
      id: runId,
      projectId,
      taskId,
      runKind: "agent",
      workspaceMode: "own",
      flowVersion: "1.0.0",
      status: "Running",
      startedAt: new Date(),
    });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx as unknown as Db, { runId, hostId, reason: "launch" }),
    );

    // 1. requeueDelivering without explicit transportState coerces dispatching -> unknown.
    const cmdRequeue = await insertCommand(db, {
      runId,
      assignmentId: assignment.id,
      hostId,
      assignmentEpoch: assignment.epoch,
      kind: "session.cancel",
      payload: { reason: "r3-02-requeue" },
      maxAttempts: 3,
    });
    await claimDelivering(db, cmdRequeue.id, 0);
    const requeued = await requeueDelivering(db, cmdRequeue.id);
    expect(requeued.changed).toBe(true);
    expect(requeued.row).toMatchObject({
      state: "queued",
      transportState: "unknown",
    });

    // 2. markFailed without explicit transportState coerces dispatching -> reconciliation_required.
    const cmdFail = await insertCommand(db, {
      runId,
      assignmentId: assignment.id,
      hostId,
      assignmentEpoch: assignment.epoch,
      kind: "session.cancel",
      payload: { reason: "r3-02-fail" },
      maxAttempts: 3,
    });
    await claimDelivering(db, cmdFail.id, 0);
    const failed = await markFailed(db, cmdFail.id, 1, { code: "CRASH" });
    expect(failed.changed).toBe(true);
    expect(failed.row).toMatchObject({
      state: "failed",
      transportState: "reconciliation_required",
    });

    // 3. markFenced without explicit transportState coerces dispatching -> reconciliation_required.
    const cmdFence = await insertCommand(db, {
      runId,
      assignmentId: assignment.id,
      hostId,
      assignmentEpoch: assignment.epoch,
      kind: "session.cancel",
      payload: { reason: "r3-02-fence" },
      maxAttempts: 3,
    });
    await claimDelivering(db, cmdFence.id, 0);
    const fenced = await markFenced(db, cmdFence.id, 1, { code: "FENCED" });
    expect(fenced.changed).toBe(true);
    expect(fenced.row).toMatchObject({
      state: "fenced",
      transportState: "reconciliation_required",
    });

    // 4. Reachable-host 404 orphan of a non-driverless delivering command
    // settles transportState = "not_sent" so fresh_qualification retry stays eligible.
    const runId2 = `run-r3-02-orphan-${randomUUID().slice(0, 8)}`;
    await db.insert(fullSchema.runs).values({
      id: runId2,
      projectId,
      taskId,
      runKind: "agent",
      workspaceMode: "own",
      flowVersion: "1.0.0",
      status: "Running",
      startedAt: new Date(),
    });
    const assignment2 = await db.transaction((tx) =>
      mintAssignment(tx as unknown as Db, { runId: runId2, hostId, reason: "launch" }),
    );
    const cmdOrphan = await insertCommand(db, {
      runId: runId2,
      assignmentId: assignment2.id,
      hostId,
      assignmentEpoch: assignment2.epoch,
      kind: "session.cancel",
      payload: { reason: "r3-02-orphan-404" },
      driverless: false,
      maxAttempts: 3,
    });
    await claimDelivering(db, cmdOrphan.id, 0);

    await recoverExecutionCommands({
      db,
      graceMs: 0,
      transport: {
        ...createLocalDirectTransport(),
        getCommandReceipt: async () => null,
      },
    });
    expect(await getCommand(db, cmdOrphan.id)).toMatchObject({
      state: "failed",
      transportState: "not_sent",
    });

    const endedAt = new Date();
    await db
      .update(fullSchema.executionAssignments)
      .set({ state: "released", endedAt, releasedReason: "failed" })
      .where(eq(fullSchema.executionAssignments.id, assignment2.id));
    const [failedRun2] = await db
      .update(fullSchema.runs)
      .set({ status: "Failed", endedAt })
      .where(eq(fullSchema.runs.id, runId2))
      .returning();

    expect(await freshQualificationSafetyReason(db, failedRun2!)).toBeNull();
  });
});
