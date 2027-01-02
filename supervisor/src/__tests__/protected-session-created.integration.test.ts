import type {
  IsolationApplied,
  IsolationIntent,
} from "../../../runtime/execution-isolation";
import type { EffectiveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import type { AcpConnection } from "../acp-connection";
import type { CommandEnvelope, SessionRecord } from "../types";
import type { PreparedProtectedSessionCreated } from "../protected-session-created";
import type { DarwinOwnedScopeRegistration } from "../session-process-transport";

import { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pino from "pino";
import { expect, it } from "vitest";

import { isolationPolicyDigest } from "../../../runtime/isolation-access-policy";
import { CommandReceipts, commandRequestDigest } from "../command-receipts";
import { openHostState } from "../host-state";
import { workspaceIsolationKey } from "../isolation-store";
import {
  persistProtectedSessionCreated,
  prepareProtectedSessionCreated,
} from "../protected-session-created";
import { SessionRegistry } from "../registry";
import { RuntimeEventEnvelopeSchema } from "../runtime-events";
import { assertSessionIsolationEffect } from "../session-isolation-authority";

import { fixtureOwnedDarwinSession } from "./_fixtures/owned-darwin-session";

it("IT-EDGE-ISO-15 joins two protected creates and replays the one v2 creation after reopening SQLite", async () => {
  const root = mkdtempSync(join(tmpdir(), "maister-protected-created-"));
  const at = new Date().toISOString();
  const now = () => new Date(at);
  const logger = pino({ level: "silent" });
  const state = openHostState({ stateDir: root, now });
  let openState: typeof state | undefined = state;
  const registry = new SessionRegistry(logger);
  const runId = "run-created";
  const assignmentId = "42eb2cf1-2301-4d31-b286-374809bd8639";
  const commandId = "22eb2cf1-2301-4d31-b286-374809bd8639";
  const executionId = "32eb2cf1-2301-4d31-b286-374809bd8639";
  const hostSessionId = "52eb2cf1-2301-4d31-b286-374809bd8639";
  const workspaceId = `ws_${"1".repeat(32)}`;
  const version = 1;
  const assignmentEpoch = 3;
  const capabilityDigest = "b".repeat(64);
  const policy = {
    version,
    workspace: "worktree",
    network: "none",
    destinationIds: [],
    serviceIds: [],
    toolIds: [],
    mcpIds: [],
    readOnlyRootIds: [],
    writableRootIds: [],
    hardLimits: [],
    limits: {
      timeoutMs: 60_000,
      memoryBytes: 1_073_741_824,
      processes: 16,
      cpuMillicores: 1_000,
    },
  } as const satisfies EffectiveIsolationPolicy;
  const policyDigest = isolationPolicyDigest(policy);
  const authorityDigest = "d".repeat(64);
  const intent = {
    version,
    policy,
    expiresAt: new Date(Date.parse(at) + 60_000).toISOString(),
    policyDigest,
    authorityDigest,
    owner: {
      kind: "acp_session",
      commandId,
      runId,
      assignmentId,
      assignmentEpoch,
      slot: "default",
    },
    target: {
      hostKey: state.hostKey,
      storeId: state.storeId,
      bootId: state.bootId,
      capabilityDigest,
      workspace: { id: workspaceId, generation: 1 },
    },
  } as const satisfies IsolationIntent;
  const envelope: CommandEnvelope = {
    command: { id: commandId, kind: "session.create", issuedAt: at },
    fence: { runId, assignmentId, assignmentEpoch, hostKey: state.hostKey },
    payload: {
      executionWorkspaceId: workspaceId,
      sessionName: "default",
      stepId: "step",
      executor: { agent: "codex", model: "fixture" },
      isolationIntent: intent,
    },
  };
  const requestDigest = commandRequestDigest(envelope, null);
  const proof = {
    version,
    executionId,
    hostSessionId,
    driver: "darwin_seatbelt",
    class: "isolated",
    appliedAt: at,
    authorityDigest: intent.authorityDigest,
    policyDigest: intent.policyDigest,
    owner: intent.owner,
    target: intent.target,
  } as const satisfies IsolationApplied;
  const registered = {
    reservation: {
      executionId,
      owner: {
        kind: "acp_session",
        commandId,
        runId,
        assignmentId,
        epoch: assignmentEpoch,
      },
      driver: proof.driver,
      capabilityDigest,
      policyDigest,
      authorityDigest,
      requestDigest,
      workspace: { handle: workspaceId, generation: 1 },
      physical: { key: workspaceIsolationKey(root), generation: 1 },
      nextRetryAt: at,
    },
    registration: {
      executionId,
      capabilityDigest,
      policyDigest,
      requestDigest,
      witness: {
        driver: "darwin_seatbelt",
        scopeKey: "12345",
        monitorPid: 123,
      },
    },
    workerPid: 123,
  } satisfies DarwinOwnedScopeRegistration;
  let prepared: PreparedProtectedSessionCreated | undefined;
  let effects = 0;

  try {
    state.setFence(runId, assignmentId, assignmentEpoch);
    state.insertWorkspace({
      id: workspaceId,
      runId,
      projectSlug: "fixture",
      kind: "directory",
      path: root,
      realPath: root,
      repoPath: null,
      runDir: root,
      adoptedAt: at,
      releasedAt: null,
      contextMounts: null,
    });
    const receipts = new CommandReceipts(state, logger, now);
    const admission = { kind: "producer", outputBindingCount: 0 } as const;
    const pending = {
      envelope,
      admission,
      persistReceipt(
        transition: Parameters<typeof persistProtectedSessionCreated>[1],
      ) {
        if (transition.phase === "accepted") {
          state.putReceipt(
            transition.row,
            transition.admission,
            registered.reservation,
          );

          return;
        }
        const initialized = registry.get(hostSessionId);
        const completion = prepared;

        if (!initialized || !completion)
          throw new Error("Expected an initialized registry session");
        const position = state.nextRuntimeEventPosition();

        initialized.intentionalShutdown = true;
        expect(() =>
          persistProtectedSessionCreated(state, transition, completion),
        ).toThrow(/live initialized ACP session/u);
        initialized.intentionalShutdown = false;
        const originalRecord = initialized.record;

        initialized.record = {
          ...originalRecord,
          isolationExpiresAt: new Date(
            Date.parse(intent.expiresAt) + 60_000,
          ).toISOString(),
        };
        expect(() =>
          persistProtectedSessionCreated(state, transition, completion),
        ).toThrow(/original isolation deadline/u);
        initialized.record = originalRecord;
        expect(() =>
          persistProtectedSessionCreated(
            state,
            {
              ...transition,
              row: { ...transition.row, completedAt: intent.expiresAt },
            },
            completion,
          ),
        ).toThrow(/original isolation intent has expired/u);
        expect(state.nextRuntimeEventPosition()).toEqual(position);
        expect(state.isolation.get(executionId)?.phase).toBe("registered");
        expect(state.getReceipt(commandId)?.phase).toBe("accepted");
        persistProtectedSessionCreated(state, transition, completion);
      },
      async run() {
        effects += 1;
        await Promise.resolve();
        state.registerSessionProcess({
          commandId,
          runId,
          assignmentId,
          epoch: assignmentEpoch,
          hostSessionId,
          processGroup: registered.workerPid,
          isolation: registered.registration,
        });
        const record: SessionRecord = {
          sessionId: hostSessionId,
          adapter: "codex",
          runId,
          projectSlug: "fixture",
          stepId: "step",
          sessionName: "default",
          status: "live",
          pid: 123,
          startedAt: at,
          logPath: join(root, "session.log"),
          worktreePath: root,
          monotonicId: 0,
          executionWorkspaceId: workspaceId,
          workspaceGeneration: 1,
          assignmentId,
          assignmentEpoch,
          createdByCommandId: commandId,
          isolationExpiresAt: intent.expiresAt,
        };

        registry.register(record, new ChildProcess(), new EventEmitter());
        expect(() =>
          prepareProtectedSessionCreated(state, registry, envelope, proof, at),
        ).toThrow(/initialized ACP session/u);
        record.acpSessionId = "fixture-acp";
        registry.attachAcp(
          hostSessionId,
          {} as AcpConnection,
          record.acpSessionId,
          { steering: { supported: true } },
        );
        const initialized = registry.get(hostSessionId);

        if (!initialized)
          throw new Error("Expected the initialized session fixture");
        initialized.record = { ...record, isolationExpiresAt: undefined };
        expect(() =>
          prepareProtectedSessionCreated(state, registry, envelope, proof, at),
        ).toThrow(/original isolation deadline/u);
        initialized.record = record;
        expect(() =>
          prepareProtectedSessionCreated(
            state,
            registry,
            envelope,
            {
              ...proof,
              owner: { ...proof.owner, slot: "another" },
            },
            at,
          ),
        ).toThrow(/initialized ACP session/u);
        expect(() =>
          prepareProtectedSessionCreated(
            state,
            registry,
            {
              ...envelope,
              payload: {
                ...envelope.payload,
                executor: { agent: "claude", model: "fixture" },
              },
            },
            proof,
            at,
          ),
        ).toThrow(/original intent/u);
        record.terminalPublished = true;
        expect(() =>
          prepareProtectedSessionCreated(state, registry, envelope, proof, at),
        ).toThrow(/live initialized ACP session/u);
        record.terminalPublished = false;
        expect(() =>
          prepareProtectedSessionCreated(state, registry, envelope, proof, at),
        ).toThrow(/native isolation scope/u);
        initialized.child = fixtureOwnedDarwinSession(
          {
            ...registered,
            registration: {
              ...registered.registration,
              witness: { ...registered.registration.witness, monitorPid: 124 },
            },
          },
          hostSessionId,
          logger,
        );
        expect(() =>
          prepareProtectedSessionCreated(state, registry, envelope, proof, at),
        ).toThrow(/native isolation scope/u);
        initialized.child = fixtureOwnedDarwinSession(
          registered,
          hostSessionId,
          logger,
        );
        prepared = prepareProtectedSessionCreated(
          state,
          registry,
          envelope,
          proof,
          at,
        );

        return { status: 201, body: prepared.result };
      },
    };
    const first = receipts.execute(pending);
    const duplicate = receipts.execute(pending);
    const before = state.nextRuntimeEventPosition();

    expect(state.getReceipt(commandId)?.phase).toBe("accepted");
    expect(state.isolation.get(executionId)?.phase).toBe("pending");
    expect(state.runtimeEventsAfter(before.streamId, null)).toEqual([]);
    const result = {
      sessionId: hostSessionId,
      acpSessionId: "fixture-acp",
      steeringSupported: true,
      isolationApplied: proof,
    };

    await expect(Promise.all([first, duplicate])).resolves.toEqual([
      { status: 201, body: result, replayed: false },
      { status: 201, body: result, replayed: true },
    ]);
    expect(effects).toBe(1);
    const rows = state.runtimeEventsAfter(before.streamId, null);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sequence: before.sequence,
      envelope: {
        eventType: "session.created",
        payloadSchema: "maister.session.created.v2",
        payload: { createdByCommandId: commandId, isolationApplied: proof },
      },
    });
    const event = rows[0]?.envelope;

    expect(
      RuntimeEventEnvelopeSchema.safeParse({
        ...event,
        payloadSchema: "maister.session.created.v1",
      }).success,
    ).toBe(false);
    expect(
      RuntimeEventEnvelopeSchema.safeParse({
        ...event,
        hostSessionId: assignmentId,
      }).success,
    ).toBe(false);
    expect(state.getReceipt(commandId)).toMatchObject({
      phase: "completed",
      eventId: rows[0]?.eventId,
      hostSessionId: null,
      terminalStreamId: before.streamId,
      terminalSequence: before.sequence,
      body: result,
    });
    expect(state.runtimeEventsAfter(before.streamId, before.sequence)).toEqual(
      [],
    );
    expect(state.isolation.get(executionId)?.phase).toBe("applied");
    const initialized = registry.get(hostSessionId);

    if (!initialized) throw new Error("Expected the applied session fixture");
    expect(() =>
      assertSessionIsolationEffect(state, initialized, {
        version: 1,
        createCommandId: commandId,
        executionId,
        policyDigest,
      }),
    ).not.toThrow();
    state.close();
    openState = undefined;

    const reopened = openHostState({ stateDir: root, now });

    openState = reopened;
    const replay = new CommandReceipts(reopened, logger, now);

    await expect(replay.execute(pending)).resolves.toEqual({
      status: 201,
      body: result,
      replayed: true,
    });
    await expect(
      replay.execute({
        ...pending,
        envelope: {
          ...envelope,
          payload: { ...envelope.payload, sessionName: "another" },
        },
      }),
    ).rejects.toMatchObject({
      details: { reason: "command_invariant_conflict" },
    });
    expect(effects).toBe(1);
    expect(reopened.runtimeEventsAfter(before.streamId, null)).toEqual(rows);
  } finally {
    openState?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
