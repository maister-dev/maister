import type { SessionRecord, SessionTextFrameEvents } from "../types";

import { randomUUID } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { createWriteStream, mkdtempSync, rmSync, statSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";
import { removeWorkspaceExecutionSchema } from "./_fixtures/legacy-host-state";
import pino from "pino";

import { HostRuntimeEventError } from "../host-runtime-errors";
import { SupervisorHealthResponseSchema } from "../types";
import { ACTIVE_FRAME_SCHEMA, outboxBudgetSnapshot } from "../outbox-budget";
import { boundedAcpStream, captureAcpFrames } from "../bounded-acp-stream";
import { producerPressure } from "../producer-pressure";
import { RuntimeEventPublisher } from "../runtime-event-publisher";
import {
  openHostState,
  HOST_STATE_FILE,
  RUNTIME_EVENT_HEALTH_SNAPSHOT_SQL,
  type CommandReceiptRow,
  type HostState,
} from "../host-state";
import {
  CONTROL_EVENT_MAX_BYTES,
  SQLITE_WRITE_HEADROOM_BYTES,
  DEFAULT_RUNTIME_LIMITS,
  validateRuntimeLimits,
  runtimeLimitsFromEnv,
} from "../runtime-limits";

import {
  bootHost,
  cleanupRuntimeRoot,
  createSession,
  completePrompt,
  envelope,
} from "./_fixtures/boot-host";

const SMALL_LIMITS = validateRuntimeLimits({
  ...DEFAULT_RUNTIME_LIMITS,
  eventLowBytes: 8 * 1024,
  eventSoftBytes: 16 * 1024,
  eventHardBytes: 32 * 1024,
  eventLowRows: 2,
  eventSoftRows: 4,
  eventHardRows: 6,
});

function createReceipt(commandId = randomUUID()): CommandReceiptRow {
  return {
    commandId,
    runId: "run-event-outbox",
    kind: "session.create",
    assignmentId: "b213c794-fa0a-4907-ae7c-2cf2c2e8f87a",
    epoch: 1,
    hostSessionId: null,
    requestDigest: "digest",
    eventId: null,
    phase: "accepted",
    httpStatus: 202,
    body: {},
    receivedAt: "2026-09-05T12:00:00.000Z",
    completedAt: null,
  };
}

function eventDraft(
  eventType: "session.created" | "session.command" = "session.created",
) {
  return {
    draft: {
      runId: "run-event-outbox",
      assignmentId: "b213c794-fa0a-4907-ae7c-2cf2c2e8f87a",
      assignmentEpoch: 1,
      hostSessionId: "9f314433-b7e9-49b9-baf7-3a23879eae68",
      eventType,
      occurredAt: "2026-09-04T12:00:00.000Z",
      payload: { sourceMonotonicId: 1 },
    },
    terminal: eventType === "session.command",
  };
}

// ADR-183: the per-kind gate replaces the dead assertCanAcceptMutatingCommand;
// a `new_work` receipt runs the physical, soft and hard admission checks.
function admitNewWork(state: HostState): void {
  state.putReceipt(
    {
      commandId: randomUUID(),
      runId: "admission-probe",
      kind: "session.prompt",
      assignmentId: randomUUID(),
      epoch: 1,
      hostSessionId: null,
      requestDigest: "admission-probe",
      eventId: null,
      phase: "accepted",
      httpStatus: 202,
      body: {},
      receivedAt: new Date().toISOString(),
      completedAt: null,
    },
    { kind: "new_work" },
  );
}

describe("Stage B durable host event outbox", () => {
  // ADR-184: an open prompt no longer pins its span. Its ACKed rows go at the
  // grace like any other; the manager reads them canonically. The receipt still
  // waits for explicit retirement.
  it("prunes an accepted v2 span's ACKed rows after the grace while its prompt is open; keeps the receipt for explicit retirement", () => {
    let clock = new Date("2026-09-04T12:00:00.000Z");
    const state = openHostState({ inMemory: true, now: () => clock });
    const receipt: CommandReceiptRow = {
      ...createReceipt(),
      kind: "session.prompt",
      requestVersion: 2,
    };

    try {
      const accepted = state.putReceiptWithRuntimeEvent(
        receipt,
        eventDraft("session.command"),
        { kind: "new_work" },
      );

      state.ackRuntimeEvents(accepted.streamId, accepted.sequence);
      clock = new Date("2026-09-07T12:00:00.000Z");
      expect(state.pruneAcknowledgedRuntimeEvents(clock)).toBe(1);
      const terminal = state.putReceiptWithRuntimeEvent(
        { ...receipt, phase: "completed", completedAt: clock.toISOString() },
        eventDraft("session.command"),
      );

      // The terminal is not ACKed yet: never pruned.
      expect(state.pruneAcknowledgedRuntimeEvents(clock)).toBe(0);
      state.ackRuntimeEvents(terminal.streamId, terminal.sequence);
      clock = new Date("2026-09-10T12:00:00.000Z");
      expect(state.pruneAcknowledgedRuntimeEvents(clock)).toBe(1);
      expect(
        state.retireReceipt(receipt.commandId, {
          expectedRequestSha256: "digest",
          expectedPhase: "completed",
          assignmentEpoch: 1,
        }).outcome,
      ).toBe("retired");
      // Retirement compacts; it never removes the key, so a stale replay of
      // this command id is still recognisable after reclamation.
      expect(state.getReceipt(receipt.commandId)?.requestVersion).toBe(2);
    } finally {
      state.close();
    }
  });

  it("never reopens a completed producer wallet after its terminal receipt has been retired", () => {
    const state = openHostState({ inMemory: true });
    const receipt = createReceipt();

    try {
      state.reserveProducerReceipt(receipt, 0);
      state.putReceipt({
        ...receipt,
        phase: "completed",
        completedAt: receipt.receivedAt,
      });
      state.closeProducerWallet(receipt.commandId);
      expect(
        state.retireReceipt(receipt.commandId, {
          expectedRequestSha256: "digest",
          expectedPhase: "completed",
          assignmentEpoch: 1,
        }).outcome,
      ).toBe("retired");
      const retired = state.getReceipt(receipt.commandId);

      expect(retired).toMatchObject({ phase: "completed", body: { retired: true } });
      // Retirement compacts the body but keeps the key, so a re-issue under the
      // same command id is a RECOGNISED replay: no second execution is admitted
      // and the completed producer wallet is not reopened.
      state.reserveProducerReceipt(receipt, 0);
      for (const mismatch of [
        { requestDigest: "different" },
        { assignmentId: randomUUID() },
        { hostSessionId: randomUUID() },
        { hostKey: "different" },
        { requestVersion: 2 as const },
      ]) {
        expect(() => state.reserveProducerReceipt({ ...receipt, ...mismatch }, 0))
          .toThrow(expect.objectContaining({ reason: "command_invariant_conflict" }));
      }
      expect(() => state.reserveProducerReceipt(receipt, 1))
        .toThrow(expect.objectContaining({ reason: "command_invariant_conflict" }));
      expect(() => state.putReceipt(receipt, { kind: "producer", outputBindingCount: 0 }))
        .toThrow(expect.objectContaining({ reason: "command_invariant_conflict" }));
      expect(state.getReceipt(receipt.commandId)).toEqual(retired);
      expect(state.producerWalletOpen(receipt.commandId)).toBe(false);
      expect(state.runtimeEventOutboxStats().budget.reservedControlRows).toBe(
        0,
      );
    } finally {
      state.close();
    }
  });

  it("validates finite coupled settings and refuses to shrink below persisted terminal promises", () => {
    expect(runtimeLimitsFromEnv({})).toEqual(DEFAULT_RUNTIME_LIMITS);
    for (const value of ["", "Infinity", "1.5", "-1", "9007199254740992"]) {
      expect(() =>
        runtimeLimitsFromEnv({ MAISTER_EVENT_ACK_GRACE_MS: value }),
      ).toThrow(/integer/);
    }
    expect(() =>
      validateRuntimeLimits({
        ...SMALL_LIMITS,
        eventLowRows: SMALL_LIMITS.eventSoftRows,
      }),
    ).toThrow(/low < soft < hard/);
    expect(() =>
      validateRuntimeLimits({ ...SMALL_LIMITS, eventControlRows: 1025 }),
    ).toThrow(/16 KiB per row/);
    const stateDir = mkdtempSync(join(tmpdir(), "maister-outbox-settings-"));

    try {
      const state = openHostState({ stateDir });

      state.reserveProducerReceipt(createReceipt(), 32);
      state.close();
      expect(() =>
        openHostState({
          stateDir,
          limits: validateRuntimeLimits({
            ...DEFAULT_RUNTIME_LIMITS,
            eventControlRows: 82,
          }),
        }),
      ).toThrow(/cannot honor persisted/);
      const restored = openHostState({ stateDir });

      expect(
        restored.runtimeEventOutboxStats().budget.reservedControlRows,
      ).toBe(50);
      restored.close();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("replays bounded byte pages through the complete retained backlog", () => {
    const state = openHostState({ inMemory: true });

    try {
      for (let index = 0; index < 40; index += 1) {
        const input = eventDraft();

        state.appendRuntimeEvent({
          ...input,
          draft: { ...input.draft, payload: { text: "x".repeat(60 * 1024) } },
        });
      }
      const stream = state.getRuntimeEventStreamId();
      let cursor: string | null = null;
      const sequences: string[] = [];
      let pages = 0;

      for (;;) {
        const page = state.runtimeEventsAfter(stream, cursor, 500);

        if (page.length === 0) break;
        expect(
          page.reduce((sum, row) => sum + row.encodedBytes, 0),
        ).toBeLessThanOrEqual(1_048_576);
        cursor = page.at(-1)!.sequence;
        sequences.push(...page.map((row) => row.sequence));
        pages += 1;
      }
      expect(pages).toBeGreaterThan(1);
      expect(sequences).toEqual(
        Array.from({ length: 40 }, (_, index) => String(index)),
      );
      expect(state.hasRuntimeEventsAfter(stream, "38")).toBe(true);
      expect(state.hasRuntimeEventsAfter(stream, "39")).toBe(false);
    } finally {
      state.close();
    }
  });

  it("repairs accepted prompts and credited teardown after restart even when regular storage is full and receipts exceed seven days", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "maister-outbox-recovery-"));
    let clock = Date.parse("2026-09-05T12:00:00Z");
    let state = openHostState({
      stateDir,
      limits: SMALL_LIMITS,
      now: () => new Date(clock),
    });

    try {
      const create = createReceipt();
      const sessionId = eventDraft().draft.hostSessionId;

      state.setFence(create.runId, create.assignmentId!, create.epoch);
      state.reserveProducerReceipt(create, 0);
      state.registerSessionProcess({
        commandId: create.commandId,
        runId: create.runId,
        assignmentId: create.assignmentId!,
        epoch: create.epoch,
        hostSessionId: sessionId,
        processGroup: 54321,
      });
      state.bindProducerSession(create.commandId, sessionId);
      state.putReceipt({
        ...create,
        phase: "completed",
        completedAt: new Date(clock).toISOString(),
      });
      const prompt = {
        ...createReceipt(),
        kind: "session.prompt",
        hostSessionId: sessionId,
      };

      state.putReceipt(prompt, { kind: "new_work" });
      for (let index = 0; index < SMALL_LIMITS.eventHardRows; index += 1)
        state.appendRuntimeEvent(eventDraft());
      const teardown = {
        ...createReceipt(),
        kind: "session.checkpoint",
        hostSessionId: sessionId,
      };

      state.putReceiptWithRuntimeEvent(
        teardown,
        {
          ...eventDraft("session.command"),
          funding: {
            partition: "control",
            walletId: create.commandId,
            commandId: teardown.commandId,
          },
        },
        { kind: "teardown", walletId: create.commandId },
      );
      state.releaseSessionProcess(
        create.commandId,
        new Date(clock).toISOString(),
      );
      state.close();
      clock += 8 * 24 * 60 * 60 * 1000;
      state = openHostState({
        stateDir,
        limits: SMALL_LIMITS,
        now: () => new Date(clock),
      });
      expect(state.getReceipt(prompt.commandId)?.phase).toBe("accepted");
      expect(state.recoverAcceptedPromptReceipts()).toBe(2);
      expect(state.getReceipt(prompt.commandId)?.body).toMatchObject({
        details: { reason: "turn_lost" },
      });
      expect(state.getReceipt(teardown.commandId)?.phase).toBe("rejected");
      expect(state.runtimeEventOutboxStats().budget).toMatchObject({
        regular: { retainedCount: SMALL_LIMITS.eventHardRows },
        control: { retainedCount: 4 },
        reservedControlRows: 0,
      });
      expect(state.recoverAcceptedPromptReceipts()).toBe(0);
      expect(
        state.runtimeEventsAfter(state.getRuntimeEventStreamId(), null).at(-1)
          ?.envelope.eventType,
      ).toBe("session.crashed");
    } finally {
      state.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it.each(["rows", "bytes"] as const)(
    "bounds regular %s without spending promised terminal credit",
    (dimension) => {
      const state = openHostState({ inMemory: true, limits: SMALL_LIMITS });
      const receipt = createReceipt();

      try {
        state.reserveProducerReceipt(receipt, 32);
        const input = eventDraft();
        const regular =
          dimension === "rows"
            ? input
            : {
                ...input,
                draft: {
                  ...input.draft,
                  payload: { text: "x".repeat(10 * 1024) },
                },
              };
        const count = dimension === "rows" ? SMALL_LIMITS.eventHardRows : 3;

        for (let index = 0; index < count; index += 1)
          state.appendRuntimeEvent(regular);
        expect(() => admitNewWork(state)).toThrow(/soft limit/);
        expect(() => state.appendRuntimeEvent(regular)).toThrow(
          /regular partition is full/,
        );
        // The failed append neither allocates a sequence nor consumes a wallet.
        expect(state.runtimeEventOutboxStats().budget.reservedControlRows).toBe(
          50,
        );
        const terminal = state.appendRuntimeEvent({
          ...eventDraft("session.command"),
          funding: { partition: "control", walletId: receipt.commandId },
        });

        expect(terminal.sequence).toBe(String(count));
        expect(state.runtimeEventOutboxStats().budget).toMatchObject({
          control: { retainedCount: 1 },
          reservedControlRows: 49,
        });
      } finally {
        state.close();
      }
    },
  );

  it("reserves all maximum producer wallets before acceptance and preserves other producers' credits", () => {
    // Isolate event-wallet exhaustion from the independently enforced file quota.
    const state = openHostState({
      inMemory: true,
      limits: validateRuntimeLimits({
        ...DEFAULT_RUNTIME_LIMITS,
        objectLowBytes: 32 * 1024 ** 3,
        objectSoftBytes: 36 * 1024 ** 3,
        objectMaxBytes: 40 * 1024 ** 3,
      }),
    });
    const receipts = Array.from({ length: 20 }, () => createReceipt());

    try {
      for (const receipt of receipts.slice(0, 19))
        state.reserveProducerReceipt(receipt, 32);
      state.reserveProducerReceipt(receipts[0]!, 32);
      expect(state.runtimeEventOutboxStats().budget.reservedControlRows).toBe(
        950,
      );
      expect(() => state.reserveProducerReceipt(receipts[19]!, 32)).toThrow(
        /cannot fund another producer/,
      );
      expect(state.getReceipt(receipts[19]!.commandId)).toBeNull();
      for (let index = 0; index < 50; index += 1) {
        state.appendRuntimeEvent({
          ...eventDraft(),
          funding: { partition: "control", walletId: receipts[0]!.commandId },
        });
      }
      expect(() =>
        state.appendRuntimeEvent({
          ...eventDraft(),
          funding: { partition: "control", walletId: receipts[0]!.commandId },
        }),
      ).toThrow(/available credit/);
      expect(state.runtimeEventOutboxStats().budget.reservedControlRows).toBe(
        900,
      );
      // A consumed reservation becomes retained replay; closing does not erase it.
      state.closeProducerWallet(receipts[0]!.commandId);
      expect(() => state.reserveProducerReceipt(receipts[19]!, 32)).toThrow(
        /cannot fund another producer/,
      );
      const other = state.appendRuntimeEvent({
        ...eventDraft(),
        funding: { partition: "control", walletId: receipts[1]!.commandId },
      });

      expect(other.sequence).toBe("50");
    } finally {
      state.close();
    }
  });

  it("rolls back a wallet spend for an invalid or cross-assignment event and bounds each control row", () => {
    const state = openHostState({ inMemory: true });
    const receipt = createReceipt();
    const input = eventDraft();
    const funding = {
      partition: "control",
      walletId: receipt.commandId,
    } as const;

    try {
      state.reserveProducerReceipt(receipt, 0);
      expect(() =>
        state.appendRuntimeEvent({
          ...input,
          funding,
          draft: { ...input.draft, assignmentEpoch: 2 },
        }),
      ).toThrow(/available credit/);
      expect(() =>
        state.appendRuntimeEvent({
          ...input,
          funding,
          draft: {
            ...input.draft,
            payload: { text: "x".repeat(CONTROL_EVENT_MAX_BYTES) },
          },
        }),
      ).toThrow(/exceeds 16 KiB/);
      expect(state.runtimeEventOutboxStats().budget.reservedControlRows).toBe(
        18,
      );
      expect(state.appendRuntimeEvent({ ...input, funding }).sequence).toBe(
        "0",
      );
    } finally {
      state.close();
    }
  });

  it("keeps the emergency floor outside producer wallets", () => {
    const state = openHostState({ inMemory: true });

    try {
      for (let index = 0; index < 64; index += 1) {
        state.appendRuntimeEvent({
          ...eventDraft(),
          funding: { partition: "emergency" },
        });
      }
      expect(() =>
        state.appendRuntimeEvent({
          ...eventDraft(),
          funding: { partition: "emergency" },
        }),
      ).toThrow(/emergency floor is exhausted/);
      state.reserveProducerReceipt(createReceipt(), 32);
      expect(state.runtimeEventOutboxStats().budget.reservedControlRows).toBe(
        50,
      );
    } finally {
      state.close();
    }
  });

  it("resumes below the low watermark on ACK — never on a prune — and keeps the pressure episode across restart", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "maister-outbox-pressure-"));
    let clock = Date.now();
    let state = openHostState({
      stateDir,
      limits: SMALL_LIMITS,
      now: () => new Date(clock),
    });
    const snapshots: boolean[] = [];

    try {
      const receipt = createReceipt();

      state.reserveProducerReceipt(receipt, 0);
      for (let index = 0; index < 4; index += 1)
        state.appendRuntimeEvent(eventDraft());
      // ADR-183: unACKed 4 ≥ soft 4 enters; ACK through "1" leaves 2 = low,
      // which the hysteresis still counts as pressured.
      state.ackRuntimeEvents(state.getRuntimeEventStreamId(), "1");
      const since = state.runtimeEventHealthSnapshot().pressure?.since;

      expect(since).toBeDefined();
      state.close();
      state = openHostState({
        stateDir,
        limits: SMALL_LIMITS,
        now: () => new Date(clock),
      });
      const unsubscribe = state.subscribeRuntimeCapacity((snapshot) =>
        snapshots.push(snapshot.pressured),
      );

      expect(state.runtimeEventOutboxStats().budget).toMatchObject({
        pressured: true,
        reservedControlRows: 18,
      });
      // H1: the health SNAPSHOT is the manager's only view of pressure, so it
      // must carry the flag and its unchanged episode too.
      expect(state.runtimeEventHealthSnapshot()).toMatchObject({
        pressured: true,
        pressure: { since, unacknowledgedCountAtStart: 4, episodes: 0 },
      });
      clock += SMALL_LIMITS.eventAckGraceMs + 1;
      // Pruning the two ACKed rows relieves nothing: pressure is unACKed.
      expect(
        state.pruneAcknowledgedRuntimeEvents(
          new Date(clock - SMALL_LIMITS.eventAckGraceMs),
        ),
      ).toBe(2);
      expect(() => admitNewWork(state)).toThrow(/low watermark/);
      state.ackRuntimeEvents(state.getRuntimeEventStreamId(), "2");
      expect(() => admitNewWork(state)).not.toThrow();
      expect(state.runtimeEventHealthSnapshot()).toMatchObject({
        pressured: false,
        pressure: null,
      });
      // Notifications: the prune, the ACK, then the admitted probe receipt.
      expect(snapshots).toEqual([true, false, false]);
      unsubscribe();
    } finally {
      state.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("migrates existing version 6 events into retained regular accounting without rewriting their envelopes", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "maister-outbox-v6-"));

    try {
      const state = openHostState({ stateDir });
      const first = state.appendRuntimeEvent(eventDraft());

      state.ackRuntimeEvents(state.getRuntimeEventStreamId(), "0");
      state.close();
      // Reconstruct the exact pre-budget schema with real persisted event bytes.
      const db = new DatabaseSync(join(stateDir, "state.sqlite"));

      removeWorkspaceExecutionSchema(db);
      db.exec(`UPDATE runtime_event_outbox SET acknowledged_at = (
          SELECT a.acknowledged_at FROM runtime_event_ack_ranges a WHERE a.stream_id = runtime_event_outbox.stream_id
            AND a.first_sort_key <= runtime_event_outbox.sequence_sort_key AND a.through_sort_key >= runtime_event_outbox.sequence_sort_key);
        DROP TRIGGER runtime_file_wallet_close;
        DROP TABLE runtime_frame_file_credits;
        DROP TABLE runtime_files;
        DROP TABLE runtime_file_wallets;
        DROP TABLE runtime_file_budget;
        DROP TRIGGER runtime_event_budget_insert; DROP TRIGGER runtime_event_budget_delete_v8;
        DROP TABLE runtime_event_ack_ranges; DROP TABLE runtime_event_budget;
        DROP TABLE runtime_event_frames; DROP TABLE runtime_event_teardowns;
        DROP TABLE runtime_event_wallets; DROP TABLE runtime_event_pressure;
        DROP INDEX command_receipts_pending_session;
        ALTER TABLE command_receipts DROP COLUMN request_schema;
        ALTER TABLE command_receipts DROP COLUMN request_version;
        ALTER TABLE command_receipts DROP COLUMN host_key;
        ALTER TABLE command_receipts DROP COLUMN accepted_sequence;
        ALTER TABLE command_receipts DROP COLUMN terminal_stream_id;
        ALTER TABLE command_receipts DROP COLUMN terminal_sequence;
        ALTER TABLE command_receipts DROP COLUMN retired_at;
        ALTER TABLE workspaces DROP COLUMN company_id;
        ALTER TABLE runtime_objects DROP COLUMN producer_path;
        ALTER TABLE runtime_objects DROP COLUMN sealed_device;
        ALTER TABLE runtime_objects DROP COLUMN sealed_inode;
        ALTER TABLE runtime_event_outbox DROP COLUMN budget_partition; PRAGMA user_version = 6;`);
      db.close();
      const upgraded = openHostState({ stateDir });

      expect(
        upgraded.runtimeEventsAfter(upgraded.getRuntimeEventStreamId(), null)[0]
          ?.envelope,
      ).toEqual(first.envelope);
      expect(upgraded.runtimeEventOutboxStats().budget.regular).toEqual({
        retainedCount: 1,
        retainedBytes: first.encodedBytes,
        unacknowledgedCount: 0,
        unacknowledgedBytes: 0,
      });
      upgraded.close();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("admits new work while only acknowledged replay occupies the soft budget (ADR-183)", () => {
    const state = openHostState({ inMemory: true, limits: SMALL_LIMITS });

    try {
      let lastSequence = "0";

      while (
        state.runtimeEventOutboxStats().retainedBytes <
        SMALL_LIMITS.eventSoftBytes
      ) {
        const input = eventDraft();
        const row = state.appendRuntimeEvent({
          ...input,
          draft: { ...input.draft, payload: { text: "x".repeat(6 * 1024) } },
        });

        lastSequence = row.sequence;
      }
      state.ackRuntimeEvents(state.getRuntimeEventStreamId(), lastSequence);
      expect(state.runtimeEventOutboxStats().unacknowledgedBytes).toBe(0);
      expect(state.runtimeEventHealthSnapshot().pressured).toBe(false);
      expect(() => admitNewWork(state)).not.toThrow();
    } finally {
      state.close();
    }
  });

  it("allocates an atomic stream sequence and only acknowledges a contiguous prefix", () => {
    const state = openHostState({ inMemory: true });
    const first = state.appendRuntimeEvent(eventDraft());
    const second = state.appendRuntimeEvent(eventDraft("session.command"));
    const streamId = state.getRuntimeEventStreamId();

    expect(first.sequence).toBe("0");
    expect(second.sequence).toBe("1");
    expect(
      state.runtimeEventsAfter(streamId, null).map(({ sequence }) => sequence),
    ).toEqual(["0", "1"]);
    expect(state.ackRuntimeEvents(streamId, "1")).toBe("1");
    // Acknowledgement advances the host's durable delivery watermark without
    // destroying its replay window. A reconnect with an older Last-Event-ID
    // can therefore still be served; a fresh delivery loop asks for pending
    // events and observes none.
    expect(
      state.runtimeEventsAfter(streamId, null).map(({ sequence }) => sequence),
    ).toEqual(["0", "1"]);
    expect(state.pendingRuntimeEvents(streamId)).toEqual([]);
    state.close();
  });

  it("does not advance acknowledgement across a missing sequence", () => {
    const state = openHostState({ inMemory: true });
    const streamId = state.getRuntimeEventStreamId();

    state.appendRuntimeEvent(eventDraft());
    expect(() => state.ackRuntimeEvents(streamId, "4")).toThrow(/contiguous/i);
    state.close();
  });

  it("keeps the one host-global stream and unacknowledged replay across a supervisor restart", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "maister-event-outbox-"));

    try {
      const first = openHostState({ stateDir });
      const streamId = first.getRuntimeEventStreamId();

      first.appendRuntimeEvent(eventDraft());
      first.close();

      const restarted = openHostState({ stateDir });

      expect(restarted.getRuntimeEventStreamId()).toBe(streamId);
      expect(
        restarted
          .pendingRuntimeEvents(streamId)
          .map(({ sequence }) => sequence),
      ).toEqual(["0"]);
      restarted.close();
    } finally {
      rmSync(stateDir, { force: true, recursive: true });
    }
  });

  it("accounts boot-scoped frames without durable commits and preserves committed event replay", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "maister-frame-transactions-"));
    let state = openHostState({ stateDir });
    const receipt = createReceipt();
    const observer = new DatabaseSync(join(stateDir, HOST_STATE_FILE));

    try {
      state.reserveProducerReceipt(receipt, 0);
      const streamId = state.getRuntimeEventStreamId();
      const baseline = state.runtimeFileBudget().chargedBytes;
      const version = observer.prepare("PRAGMA data_version").get();

      for (let index = 0; index < 16; index += 1) {
        const frame = state.tryReserveRuntimeFrame(receipt.commandId, 128)!;

        expect(frame).not.toBeNull();
        expect(state.runtimeFileBudget().chargedBytes).toBe(
          baseline + 4 * 128 + 64 * 1024,
        );
        expect(state.runtimeEventOutboxStats().budget.reservedRegularRows).toBe(
          4,
        );
        state.releaseRuntimeFrame(frame);
        expect(state.runtimeFileBudget().chargedBytes).toBe(baseline);
        expect(state.runtimeEventOutboxStats().budget.reservedRegularRows).toBe(
          0,
        );
      }
      const frameOnlyVersion = observer.prepare("PRAGMA data_version").get();

      state.putReceipt({
        ...receipt,
        phase: "completed",
        completedAt: receipt.receivedAt,
      });
      const releasedFrame = state.tryReserveRuntimeFrame(
        receipt.commandId,
        128,
      )!;
      const physicalReads = vi.spyOn(fs, "statfsSync");

      syncBuiltinESMExports();
      state.releaseRuntimeFrame(releasedFrame);
      const releaseMeasurements = physicalReads.mock.calls.length;

      physicalReads.mockClear();
      const admissionReads = vi.spyOn(
        Object.getPrototypeOf(observer.prepare("SELECT 1")) as StatementSync,
        "get",
      );
      const reservationId = state.tryReserveRuntimeFrame(
        receipt.commandId,
        128,
      )!;
      const admissionMeasurements = physicalReads.mock.calls.length;
      const admissionStatements = admissionReads.mock.contexts.map(
        (statement) =>
          String(Reflect.get(statement as StatementSync, "sourceSQL")),
      );

      admissionReads.mockRestore();
      physicalReads.mockRestore();
      syncBuiltinESMExports();
      const input = {
        ...eventDraft(),
        funding: { partition: "regular" as const, reservationId },
      };

      const reads = vi.spyOn(
        Object.getPrototypeOf(observer.prepare("SELECT 1")) as StatementSync,
        "get",
      );

      state.appendRuntimeEvent(input);
      const statements = reads.mock.contexts.map((statement) =>
        String(Reflect.get(statement as StatementSync, "sourceSQL")),
      );

      reads.mockRestore();
      const remaining = state.runtimeEventOutboxStats().budget;

      expect(remaining.reservedRegularRows).toBe(3);
      expect(() =>
        state.appendRuntimeEvent({
          ...input,
          draft: { ...input.draft, assignmentId: randomUUID() },
        }),
      ).toThrow(/exceeded its event reservation/);
      expect(state.runtimeEventOutboxStats().budget).toEqual(remaining);
      expect(
        observer
          .prepare("SELECT COUNT(*) AS count FROM runtime_event_outbox")
          .get(),
      ).toEqual({ count: 1 });
      state.close();
      state = openHostState({ stateDir });
      expect(state.runtimeEventOutboxStats().budget.reservedRegularRows).toBe(
        0,
      );
      expect(state.runtimeFileBudget().chargedBytes).toBe(baseline);
      expect(
        state.pendingRuntimeEvents(streamId).map(({ sequence }) => sequence),
      ).toEqual(["0"]);
      const snapshotReads = vi.spyOn(fs, "statfsSync");

      syncBuiltinESMExports();
      state.runtimeStorageSnapshot();
      const explicitSnapshotMeasurements = snapshotReads.mock.calls.length;

      snapshotReads.mockRestore();
      syncBuiltinESMExports();
      expect(frameOnlyVersion).toEqual(version);
      // Bounded amortization reuses healthy physical snapshots across up to 16
      // back-to-back ops; explicit diagnostic snapshot always measures fresh.
      expect(admissionMeasurements).toBeLessThanOrEqual(2);
      expect(releaseMeasurements).toBeLessThanOrEqual(1);
      expect(explicitSnapshotMeasurements).toBe(1);
      expect(
        admissionStatements.filter((sql) =>
          sql.includes("FROM runtime_file_budget WHERE id = 1"),
        ),
      ).toHaveLength(3);
      expect(
        statements.filter((sql) => sql.includes("regular_retained_count")),
      ).toHaveLength(2);
      expect(
        statements.filter((sql) =>
          sql.includes("FROM runtime_file_budget WHERE id = 1"),
        ),
      ).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      observer.close();
      state.close();
      rmSync(stateDir, { force: true, recursive: true });
    }
  });

  it("reads the complete persisted admission budget in one fresh SQLite statement", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "maister-budget-snapshot-"));
    const state = openHostState({ stateDir });
    const observer = new DatabaseSync(join(stateDir, HOST_STATE_FILE));

    try {
      state.reserveProducerReceipt(createReceipt(), 0);
      state.appendRuntimeEvent(eventDraft());
      observer.exec(ACTIVE_FRAME_SCHEMA);
      const preparation = vi.spyOn(observer, "prepare");
      const first = outboxBudgetSnapshot(observer);
      const reads = preparation.mock.calls.length;

      preparation.mockRestore();
      expect(first.regular.retainedCount).toBe(1);
      expect(first.reservedControlRows).toBeGreaterThan(0);
      state.appendRuntimeEvent(eventDraft());
      const second = outboxBudgetSnapshot(observer);

      expect(second.regular.retainedCount).toBe(2);
      expect(second.regular.unacknowledgedCount).toBe(2);
      expect(second.control).toEqual(first.control);
      expect(second.emergency).toEqual(first.emergency);
      expect(second.reservedControlRows).toBe(first.reservedControlRows);
      expect(reads).toBe(1);
    } finally {
      observer.close();
      state.close();
      rmSync(stateDir, { force: true, recursive: true });
    }
  });

  it("commits one bounded frame transaction and rolls back a failed second event", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "maister-frame-pair-"));
    let state = openHostState({ stateDir });
    const observer = new DatabaseSync(join(stateDir, HOST_STATE_FILE));

    try {
      const receipt = createReceipt();

      state.reserveProducerReceipt(receipt, 0);
      const reservationId = state.tryReserveRuntimeFrame(receipt.commandId)!;
      const input = {
        ...eventDraft(),
        funding: { partition: "regular" as const, reservationId },
        draft: {
          ...eventDraft().draft,
          eventType: "session.line" as const,
          payload: {
            line: "x".repeat(60 * 1024),
            padding: Array.from({ length: 14 }, () => "x".repeat(60 * 1024)),
          },
        },
      };
      const version = (): number =>
        Number(observer.prepare("PRAGMA data_version").get()!.data_version);

      observer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      const before = version();
      const committed = state.appendRuntimeFrameEvents([input, input]);

      expect(version() - before).toBe(1);
      expect(committed.map((event) => event.sequence)).toEqual(["0", "1"]);
      expect(
        statSync(join(stateDir, `${HOST_STATE_FILE}-wal`)).size,
      ).toBeLessThan(SQLITE_WRITE_HEADROOM_BYTES);
      const budget = state.runtimeEventOutboxStats().budget;
      const priorFailure = version();

      expect(() =>
        state.appendRuntimeFrameEvents([
          input,
          { ...input, draft: { ...input.draft, assignmentId: randomUUID() } },
        ]),
      ).toThrow(/reservation/);
      expect(version()).toBe(priorFailure);
      expect(state.runtimeEventOutboxStats().budget).toEqual(budget);
      expect(state.nextRuntimeEventPosition().sequence).toBe("2");
      state.close();
      state = openHostState({ stateDir });
      expect(state.runtimeEventOutboxStats().retainedCount).toBe(2);
    } finally {
      observer.close();
      state.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("commits a real text frame pair before publishing its first event", async () => {
    const host = await bootHost({ fixtureArgs: ["--hang", "--lines", "3"] });
    const observer = new DatabaseSync(join(host.stateDir, HOST_STATE_FILE));
    const pairs: Array<{
      raw: string;
      nextType: unknown;
      rawMonotonicId: unknown;
      nextMonotonicId: unknown;
    }> = [];
    const stop = host.hostState.subscribeRuntimeEvents((event) => {
      if (event.envelope.eventType !== "session.line") return;
      const payload = event.envelope.payload as {
        line?: string;
        sourceMonotonicId?: number;
      };

      if (!payload.line || !payload.line.includes('"session/update"')) return;
      const next = observer
        .prepare(
          "SELECT envelope_json FROM runtime_event_outbox WHERE stream_id = ? AND sequence = ?",
        )
        .get(event.streamId, (BigInt(event.sequence) + 1n).toString()) as
        { envelope_json: string } | undefined;

      const sibling = next
        ? (JSON.parse(next.envelope_json) as {
            eventType: string;
            payload: { sourceMonotonicId: number };
          })
        : null;

      pairs.push({
        raw: payload.line,
        nextType: sibling?.eventType ?? null,
        rawMonotonicId: payload.sourceMonotonicId,
        nextMonotonicId: sibling?.payload.sourceMonotonicId ?? null,
      });
    });

    try {
      const session = await createSession(host, { runId: "frame-pair-commit" });
      const result = await completePrompt(
        host,
        session.sessionId,
        envelope(
          "session.prompt",
          { hostKey: host.hostState.hostKey, runId: "frame-pair-commit" },
          { stepId: "pair", prompt: "emit three text frames" },
        ),
      );

      expect(result.status).toBe(200);
      expect(pairs).toHaveLength(3);
      expect(
        pairs.map(
          (pair) => Number(pair.nextMonotonicId) - Number(pair.rawMonotonicId),
        ),
      ).toEqual([1, 1, 1]);
      expect(pairs.map((pair) => pair.nextType)).toEqual([
        "session.update",
        "session.update",
        "session.update",
      ]);
    } finally {
      stop();
      observer.close();
      await host.stop();
      await cleanupRuntimeRoot(host.runtimeRoot);
    }
  });

  it("publishes durable frame events without reading unused pressure or disabled debug counters", async () => {
    const host = await bootHost({ fixtureArgs: ["--hang", "--lines", "0"] });

    try {
      const session = await createSession(host, { runId: "publisher-reads" });
      const record = host.registry.get(session.sessionId)!.record;
      const reservationId = host.hostState.tryReserveRuntimeFrame(
        record.createdByCommandId,
        128,
      )!;

      record.outputEventReservationId = reservationId;
      const stats = vi.spyOn(host.hostState, "runtimeEventOutboxStats");
      const event = {
        type: "session.line" as const,
        sessionId: record.sessionId,
        monotonicId: 100,
        line: "funded frame",
      };
      const publisher = new RuntimeEventPublisher(
        host.hostState,
        pino({ level: "silent" }),
      );

      publisher.publishSessionEvent(record, event);
      const silentReads = stats.mock.calls.length;
      const messages: string[] = [];
      const debug = new RuntimeEventPublisher(
        host.hostState,
        pino(
          { level: "debug" },
          {
            write: (message: string) => {
              messages.push(message);
            },
          },
        ),
      );

      stats.mockClear();
      debug.publishSessionEvent(record, { ...event, monotonicId: 101 });
      const debugReads = stats.mock.calls.length;

      stats.mockRestore();
      const rows = host.hostState.pendingRuntimeEvents(
        host.hostState.getRuntimeEventStreamId(),
      );

      expect(
        rows.filter(
          ({ envelope }) =>
            envelope.eventType === "session.line" &&
            typeof envelope.payload === "object" &&
            envelope.payload !== null &&
            "line" in envelope.payload &&
            envelope.payload.line === "funded frame",
        ),
      ).toHaveLength(2);
      expect(
        messages.some((message) => {
          const logged = JSON.parse(message) as {
            msg: string;
            queueDepth: number;
          };

          return (
            logged.msg === "runtime-event-appended" && logged.queueDepth >= 2
          );
        }),
      ).toBe(true);
      record.outputEventReservationId = undefined;
      host.hostState.releaseRuntimeFrame(reservationId);
      expect(silentReads).toBe(0);
      expect(debugReads).toBe(1);
    } finally {
      await host.stop();
      await cleanupRuntimeRoot(host.runtimeRoot);
    }
  });

  it("reuses compiled SQL across durable appends without losing replay on reopen", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "maister-outbox-statements-"));
    // Observe real native preparation; every call still executes SQLite.
    const preparation = vi.spyOn(DatabaseSync.prototype, "prepare");

    try {
      const first = openHostState({ stateDir });
      const streamId = first.getRuntimeEventStreamId();
      let repeatedPreparations = 0;

      try {
        first.appendRuntimeEvent(eventDraft());
        preparation.mockClear();
        for (let index = 0; index < 32; index += 1)
          first.appendRuntimeEvent(eventDraft());
        repeatedPreparations = preparation.mock.calls.length;
      } finally {
        first.close();
      }
      preparation.mockRestore();
      const reopened = openHostState({ stateDir });

      try {
        expect(reopened.getRuntimeEventStreamId()).toBe(streamId);
        expect(
          reopened
            .pendingRuntimeEvents(streamId)
            .map(({ sequence }) => sequence),
        ).toEqual(Array.from({ length: 33 }, (_, index) => String(index)));
      } finally {
        reopened.close();
      }
      expect(repeatedPreparations).toBe(0);
    } finally {
      preparation.mockRestore();
      rmSync(stateDir, { force: true, recursive: true });
    }
  });

  it("reports an opt-in stream snapshot without changing legacy health", async () => {
    let clock = new Date("2026-09-22T09:00:00.000Z");
    const host = await bootHost({ now: () => clock });

    try {
      const legacy = (await (
        await fetch(`${host.url}/health`)
      ).json()) as Record<string, unknown>;
      const explicitLegacy = (await (
        await fetch(`${host.url}/health?includeStream=false`)
      ).json()) as Record<string, unknown>;

      expect(legacy).not.toHaveProperty("stream");
      expect(explicitLegacy).not.toHaveProperty("stream");
      expect(Object.keys(explicitLegacy).sort()).toEqual(
        Object.keys(legacy).sort(),
      );
      expect(explicitLegacy).toMatchObject({
        status: legacy.status,
        host: legacy.host,
        version: legacy.version,
        sessions: legacy.sessions,
      });

      // The producer's own strict schema is the oracle: every shape this route
      // emits must parse, so `.strict()` is a live contract rather than a
      // declaration no code ever exercises.
      for (const body of [legacy, explicitLegacy]) {
        expect(SupervisorHealthResponseSchema.safeParse(body)).toMatchObject({
          success: true,
        });
      }

      const empty = (await (
        await fetch(`${host.url}/health?includeStream=true`)
      ).json()) as { stream: Record<string, unknown> };

      expect(SupervisorHealthResponseSchema.safeParse(empty)).toMatchObject({
        success: true,
      });
      expect(empty.stream).toMatchObject({
        streamId: host.hostState.getRuntimeEventStreamId(),
        headSequence: null,
        unacknowledgedCount: 0,
        retainedCount: 0,
        pressured: false,
        oldestUnacknowledgedAgeMs: null,
      });

      const first = host.hostState.appendRuntimeEvent(eventDraft());

      clock = new Date("2026-09-22T08:59:59.000Z");
      const regressed = (await (
        await fetch(`${host.url}/health?includeStream=true`)
      ).json()) as { stream: Record<string, unknown> };

      expect(regressed.stream.oldestUnacknowledgedAgeMs).toBe(0);

      clock = new Date("2026-09-22T09:00:02.000Z");
      const second = host.hostState.appendRuntimeEvent(eventDraft());

      clock = new Date("2026-09-22T09:00:07.000Z");
      host.hostState.ackRuntimeEvents(first.streamId, first.sequence);

      const partial = (await (
        await fetch(`${host.url}/health?includeStream=true`)
      ).json()) as { stream: Record<string, unknown> };

      expect(SupervisorHealthResponseSchema.safeParse(partial)).toMatchObject({
        success: true,
      });
      expect(partial.stream).toMatchObject({
        headSequence: "1",
        unacknowledgedCount: 1,
        retainedCount: 2,
        oldestUnacknowledgedAgeMs: 5_000,
      });

      const sqlite = new DatabaseSync(join(host.stateDir, "state.sqlite"));

      try {
        const rawAcks = sqlite
          .prepare(
            "SELECT acknowledged_at FROM runtime_event_outbox ORDER BY sequence_sort_key",
          )
          .all() as Array<{ acknowledged_at: string | null }>;
        const queryPlan = sqlite
          .prepare(`EXPLAIN QUERY PLAN ${RUNTIME_EVENT_HEALTH_SNAPSHOT_SQL}`)
          .all()
          .map((row) => JSON.stringify(row))
          .join("\n");

        expect(rawAcks).toEqual([
          { acknowledged_at: null },
          { acknowledged_at: null },
        ]);
        expect(queryPlan).toContain("runtime_event_outbox_stream_replay_idx");
      } finally {
        sqlite.close();
      }

      clock = new Date(
        clock.getTime() + host.hostState.limits.eventAckGraceMs + 1,
      );
      host.hostState.pruneAcknowledgedRuntimeEvents(clock);
      const purgedPrefix = (await (
        await fetch(`${host.url}/health?includeStream=true`)
      ).json()) as { stream: Record<string, unknown> };

      expect(purgedPrefix.stream).toMatchObject({
        headSequence: "1",
        retainedCount: 1,
        unacknowledgedCount: 1,
      });

      host.hostState.ackRuntimeEvents(second.streamId, second.sequence);
      const acknowledged = (await (
        await fetch(`${host.url}/health?includeStream=true`)
      ).json()) as { stream: Record<string, unknown> };

      expect(acknowledged.stream).toMatchObject({
        headSequence: "1",
        retainedCount: 1,
        unacknowledgedCount: 0,
        oldestUnacknowledgedAgeMs: null,
      });

      clock = new Date(
        clock.getTime() + host.hostState.limits.eventAckGraceMs + 1,
      );
      host.hostState.pruneAcknowledgedRuntimeEvents(clock);
      const purgedAll = (await (
        await fetch(`${host.url}/health?includeStream=true`)
      ).json()) as { stream: Record<string, unknown> };

      expect(purgedAll.stream).toMatchObject({
        headSequence: "1",
        retainedCount: 0,
        unacknowledgedCount: 0,
        oldestUnacknowledgedAgeMs: null,
      });

      for (const query of [
        "includeStream=",
        "includeStream=yes",
        "includeStream=true&includeStream=false",
      ]) {
        const response = await fetch(`${host.url}/health?${query}`);

        expect(response.status, query).toBe(409);
        await expect(response.json(), query).resolves.toMatchObject({
          code: "PRECONDITION",
          details: { reason: "health_query_invalid" },
        });
      }
    } finally {
      await host.stop();
      await cleanupRuntimeRoot(host.runtimeRoot);
    }
  });

  it("returns a typed failure instead of impersonating an older host, and names the fault", async () => {
    // D5 keeps the typed 503 (the block is never omitted), but the reason must
    // separate a telemetry consistency fault from storage that needs repair —
    // the manager classifies on it, and only the latter is a host problem.
    const cases = [
      {
        thrown: new HostRuntimeEventError(
          "stream_corrupt",
          "runtime event health counters are inconsistent",
        ),
        reason: "stream_health_unavailable",
      },
      {
        thrown: new HostRuntimeEventError(
          "runtime_storage_unavailable",
          "runtime storage requires repair",
        ),
        reason: "runtime_storage_unavailable",
      },
      {
        thrown: new Error("sqlite read failed"),
        reason: "stream_health_unavailable",
      },
    ];

    for (const { thrown, reason } of cases) {
      const state = openHostState({ inMemory: true });
      const failingState: HostState = {
        ...state,
        runtimeEventHealthSnapshot() {
          throw thrown;
        },
      };
      const host = await bootHost({ hostState: failingState });

      try {
        expect((await fetch(`${host.url}/health`)).status).toBe(200);
        expect(
          (await fetch(`${host.url}/health?includeStream=false`)).status,
          reason,
        ).toBe(200);
        const response = await fetch(`${host.url}/health?includeStream=true`);

        expect(response.status, reason).toBe(503);
        await expect(response.json(), reason).resolves.toMatchObject({
          code: "EXECUTOR_UNAVAILABLE",
          details: { reason },
        });
      } finally {
        await host.stop();
        state.close();
        await cleanupRuntimeRoot(host.runtimeRoot);
      }
    }
  });

  it("batches consecutive text frames in a single chunk into one SQLite transaction and flushes before tool_call", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "maister-chunk-batch-"));
    const state = openHostState({ stateDir });
    const observer = new DatabaseSync(join(stateDir, HOST_STATE_FILE));
    const logger = pino({ level: "silent" });
    const publisher = new RuntimeEventPublisher(state, logger);
    const receipt = createReceipt();
    const sessionId = receipt.hostSessionId!;
    const source = new PassThrough();
    const stdin = new PassThrough();
    let resolveDrained: () => void = () => {};
    const drained = new Promise<void>((resolve) => {
      resolveDrained = resolve;
    });

    try {
      state.reserveProducerReceipt(receipt, 0);
      const record = {
        sessionId,
        runId: receipt.runId,
        sessionName: "main",
        assignmentId: receipt.assignmentId!,
        assignmentEpoch: receipt.epoch,
        createdByCommandId: receipt.commandId,
        terminalPublished: false,
      } as unknown as SessionRecord;
      const pressure = producerPressure(
        state,
        record,
        undefined,
        undefined,
        logger,
      );
      const tap = captureAcpFrames({
        source,
        directory: stateDir,
        log: createWriteStream(join(stateDir, "stdout.log")),
        beforeFrame: pressure.beforeFrame,
        beforeWrite: pressure.beforeWrite,
        shouldDrain: pressure.shouldDrain,
        onFailure: () => {},
        onDrained: resolveDrained,
      });
      let monotonic = 0;
      const order: string[] = [];
      const stream = boundedAcpStream({
        source: tap,
        stdin,
        client: {
          async requestPermission() {
            return { outcome: { outcome: "cancelled" } };
          },
          async sessionUpdate(params) {
            order.push(`update:${params.update.sessionUpdate}`);
            publisher.publishSessionEvent(record, {
              type: "session.update",
              sessionId,
              monotonicId: ++monotonic,
              update: params.update,
            });
          },
        },
        onLine(line) {
          order.push("line:non-text");
          publisher.publishSessionEvent(record, {
            type: "session.line",
            sessionId,
            monotonicId: ++monotonic,
            line,
          });
        },
        onTextFrameBatch(frames) {
          order.push(`batch:${frames.length}`);
          const pairs: SessionTextFrameEvents[] = frames.map(
            ({ line, params }) => [
              {
                type: "session.line",
                sessionId,
                monotonicId: ++monotonic,
                line,
              },
              {
                type: "session.update",
                sessionId,
                monotonicId: ++monotonic,
                update: params.update,
              },
            ],
          );

          publisher.publishTextFrames(record, pairs);
        },
        onFailure: () => {},
      });
      const reader = stream.readable.getReader();
      const textFrames = Array.from({ length: 6 }, (_, i) =>
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp-batch",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `token-${i}` },
            },
          },
        }),
      );
      const toolCallFrame = JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "acp-batch",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            title: "Read",
            kind: "read",
            status: "pending",
          },
        },
      });
      const resultFrame = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { stopReason: "end_turn" },
      });

      const version = (): number =>
        Number(observer.prepare("PRAGMA data_version").get()!.data_version);
      const appendSpy = vi.spyOn(state, "appendRuntimeFrameEvents");
      const before = version();

      source.end(`${[...textFrames, toolCallFrame, resultFrame].join("\n")}\n`);
      const next = await reader.read();

      expect(next.done).toBe(false);
      await expect(reader.read()).resolves.toEqual({
        done: true,
        value: undefined,
      });
      await drained;
      reader.releaseLock();

      // 6 text frames committed in 1 appendRuntimeFrameEvents batch of 12 events,
      // flushed BEFORE the tool_call update.
      expect(appendSpy).toHaveBeenCalledTimes(1);
      expect(appendSpy.mock.calls[0]?.[0]).toHaveLength(12);
      expect(order[0]).toBe("batch:6");
      expect(order[1]).toBe("line:non-text");
      expect(order[2]).toBe("update:tool_call");
      expect(version() - before).toBeGreaterThanOrEqual(1);
      expect(state.runtimeEventOutboxStats().retainedCount).toBe(15);

      // Atomicity: a failed event mid-batch rolls back all events & TEMP frame credits
      const batchReservation = state.tryReserveRuntimeFrame(
        receipt.commandId,
        1024,
        14,
      );

      expect(batchReservation).not.toBeNull();
      const baseEvent = {
        ...eventDraft(),
        funding: {
          partition: "regular" as const,
          reservationId: batchReservation!,
        },
      };
      const statsBeforeFail = state.runtimeEventOutboxStats();
      const budgetBeforeFail = statsBeforeFail.budget;

      expect(() =>
        state.appendRuntimeFrameEvents([
          baseEvent,
          baseEvent,
          baseEvent,
          {
            ...baseEvent,
            draft: { ...baseEvent.draft, assignmentId: randomUUID() },
          },
        ]),
      ).toThrow(/reservation/);
      expect(state.runtimeEventOutboxStats().retainedCount).toBe(
        statsBeforeFail.retainedCount,
      );
      expect(state.runtimeEventOutboxStats().budget).toEqual(budgetBeforeFail);
      state.releaseRuntimeFrame(batchReservation!);
    } finally {
      vi.restoreAllMocks();
      source.destroy();
      stdin.destroy();
      await drained;
      observer.close();
      state.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("funds a 12-frame non-text chunk slice with up to 4 events/frame and flushes prior text frames on mid-slice UTF-8 failure", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "maister-nontext-slice-"));
    const state = openHostState({ stateDir });
    const logger = pino({ level: "silent" });
    const publisher = new RuntimeEventPublisher(state, logger);
    const receipt = createReceipt();
    const sessionId = receipt.hostSessionId!;
    const source = new PassThrough();
    const stdin = new PassThrough();
    const failures: unknown[] = [];
    let resolveDrained: () => void = () => {};
    const drained = new Promise<void>((resolve) => {
      resolveDrained = resolve;
    });

    try {
      state.reserveProducerReceipt(receipt, 0);
      const record = {
        sessionId,
        runId: receipt.runId,
        sessionName: "main",
        assignmentId: receipt.assignmentId!,
        assignmentEpoch: receipt.epoch,
        createdByCommandId: receipt.commandId,
        terminalPublished: false,
      } as unknown as SessionRecord;
      const pressure = producerPressure(
        state,
        record,
        undefined,
        undefined,
        logger,
      );
      const tap = captureAcpFrames({
        source,
        directory: stateDir,
        log: createWriteStream(join(stateDir, "stdout.log")),
        beforeFrame: pressure.beforeFrame,
        maxSliceFrames: pressure.maxSliceFrames,
        beforeWrite: pressure.beforeWrite,
        shouldDrain: pressure.shouldDrain,
        onFailure: (error) => failures.push(error),
        onDrained: resolveDrained,
      });
      let monotonic = 0;
      const stream = boundedAcpStream({
        source: tap,
        stdin,
        client: {
          async requestPermission() {
            return { outcome: { outcome: "cancelled" } };
          },
          async sessionUpdate(params) {
            // Emit 3 events per non-text frame (line + update + usage) = 36 rows > 34
            publisher.publishSessionEvent(record, {
              type: "session.update",
              sessionId,
              monotonicId: ++monotonic,
              update: params.update,
            });
            publisher.publishSessionEvent(record, {
              type: "session.update",
              sessionId,
              monotonicId: ++monotonic,
              update: params.update,
            });
          },
        },
        onLine(line) {
          publisher.publishSessionEvent(record, {
            type: "session.line",
            sessionId,
            monotonicId: ++monotonic,
            line,
          });
        },
        onTextFrameBatch(frames) {
          const pairs: SessionTextFrameEvents[] = frames.map(
            ({ line, params }) => [
              {
                type: "session.line",
                sessionId,
                monotonicId: ++monotonic,
                line,
              },
              {
                type: "session.update",
                sessionId,
                monotonicId: ++monotonic,
                update: params.update,
              },
            ],
          );

          publisher.publishTextFrames(record, pairs);
        },
        onFailure: (error) => failures.push(error),
      });
      const reader = stream.readable.getReader();
      const nonTextFrames = Array.from({ length: 12 }, (_, i) =>
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp-nontext",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: `tc-${i}`,
              title: `Tool ${i}`,
              kind: "read",
              status: "pending",
            },
          },
        }),
      );
      const validTextFrames = Array.from({ length: 3 }, (_, i) =>
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp-nontext",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `before-bad-${i}` },
            },
          },
        }),
      );

      // Chunk 1: 12 non-text frames emitting 3 rows each (36 rows total in one slice)
      source.write(`${nonTextFrames.join("\n")}\n`);
      // Chunk 2: 3 valid text frames followed by invalid UTF-8 in the same slice
      source.end(
        Buffer.concat([
          Buffer.from(`${validTextFrames.join("\n")}\n`, "utf8"),
          Buffer.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a]),
        ]),
      );

      await expect(reader.read()).rejects.toMatchObject({
        code: "ACP_PROTOCOL",
      });
      await drained;
      reader.releaseLock();

      // 12 non-text * 3 rows = 36 rows + 3 flushed text frames * 2 rows = 6 rows -> 42 total
      expect(state.runtimeEventOutboxStats().retainedCount).toBe(42);
      expect(failures.length).toBeGreaterThanOrEqual(1);
    } finally {
      source.destroy();
      stdin.destroy();
      await drained;
      state.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
