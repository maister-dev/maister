import type { CommandEnvelope } from "../types";
import type {
  IsolationCapability,
  IsolationIntent,
} from "../../../runtime/execution-isolation";
import type { EffectiveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import type { QualifiedProtectedCreateInput } from "../protected-create-admission";

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import pino from "pino";
import { expect, it } from "vitest";

import { isolationCapabilityDigest } from "../../../runtime/execution-isolation";
import { isolationPolicyDigest } from "../../../runtime/isolation-access-policy";
import {
  CommandReceipts,
  commandRequestDigest,
  receiptToResponse,
} from "../command-receipts";
import { HOST_STATE_FILE, openHostState } from "../host-state";
import { workspaceIsolationKey } from "../isolation-store";
import { executeQualifiedProtectedCreate } from "../protected-create-admission";
import { SessionRegistry } from "../registry";
import {
  UnsettledSessionCreateError,
  UnstartedSessionProcessError,
} from "../session-create-outcome";
import { SupervisorError } from "../types";

it("IT-EDGE-ISO-15 retains an interrupted protected create instead of rejecting its unresolved native owner", async () => {
  const root = mkdtempSync(join(tmpdir(), "maister-protected-admission-"));
  const state = openHostState({ stateDir: root });
  const logger = pino({ level: "silent" });
  const at = new Date().toISOString();
  const commandId = "22eb2cf1-2301-4d31-b286-374809bd8639";
  const executionId = "32eb2cf1-2301-4d31-b286-374809bd8639";
  const assignmentId = "42eb2cf1-2301-4d31-b286-374809bd8639";
  const workspaceId = `ws_${"1".repeat(32)}`;
  const runId = "protected-intake";
  const envelope: CommandEnvelope = {
    command: { id: commandId, kind: "session.create", issuedAt: at },
    fence: { hostKey: state.hostKey, runId, assignmentId, assignmentEpoch: 1 },
    payload: { executionWorkspaceId: workspaceId, sessionName: "default" },
  };
  const requestDigest = commandRequestDigest(envelope, null);
  const admission = { kind: "producer", outputBindingCount: 0 } as const;

  try {
    state.setFence(runId, assignmentId, 1);
    state.insertWorkspace({
      id: workspaceId,
      runId,
      projectSlug: "fixture",
      kind: "directory",
      path: root,
      realPath: root,
      runDir: root,
      repoPath: null,
      adoptedAt: at,
      releasedAt: null,
      contextMounts: null,
    });
    state.putReceipt(
      {
        commandId,
        runId,
        kind: "session.create",
        assignmentId,
        epoch: 1,
        hostKey: state.hostKey,
        hostSessionId: null,
        requestSchema: "maister.command.request.v2",
        requestDigest,
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: {},
        receivedAt: at,
        completedAt: null,
      },
      admission,
      {
        executionId,
        owner: {
          kind: "acp_session",
          commandId,
          runId,
          assignmentId,
          epoch: 1,
        },
        driver: "darwin_seatbelt",
        capabilityDigest: "a".repeat(64),
        policyDigest: "b".repeat(64),
        authorityDigest: "c".repeat(64),
        requestDigest,
        workspace: { handle: workspaceId, generation: 1 },
        physical: { key: workspaceIsolationKey(root), generation: 1 },
        nextRetryAt: at,
      },
    );
    const receipts = new CommandReceipts(state, logger);

    await expect(
      receipts.execute({
        envelope,
        admission,
        async run() {
          throw new Error("Interrupted protected owner must not execute again");
        },
      }),
    ).resolves.toEqual({ status: 202, body: {}, replayed: true });
    expect(state.getReceipt(commandId)?.phase).toBe("accepted");
    expect(state.isolation.get(executionId)?.phase).toBe("pending");
  } finally {
    state.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function protectedFixture() {
  const root = mkdtempSync(join(tmpdir(), "maister-protected-compose-"));
  let timestamp = Date.now();
  const now = () => new Date(timestamp);
  const at = now().toISOString();
  const state = openHostState({ stateDir: root, now });
  const logger = pino({ level: "silent" });
  const receipts = new CommandReceipts(state, logger, now);
  const registry = new SessionRegistry(logger);
  const commandId = randomUUID();
  const assignmentId = randomUUID();
  const workspaceId = `ws_${randomUUID().replaceAll("-", "")}`;
  const runId = "protected-qualification";
  const target = {
    hostKey: state.hostKey,
    storeId: state.storeId,
    bootId: state.bootId,
  };
  const capability = {
    ...target,
    version: 1,
    build: "fixture",
    os: "darwin",
    osVersion: "26.6.2",
    arch: "arm64",
    driver: "darwin_seatbelt",
    driverVersion: "1",
    profiles: [
      {
        workloadClass: "acp_session",
        workspace: "none",
        network: "none",
        hardLimits: [],
      },
    ],
  } as const satisfies IsolationCapability;
  const policy = {
    version: 1,
    workspace: "none",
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
  const intent = {
    version: 1,
    policy,
    policyDigest: isolationPolicyDigest(policy),
    authorityDigest: "a".repeat(64),
    expiresAt: new Date(timestamp + 60_000).toISOString(),
    owner: {
      kind: "acp_session",
      runId,
      assignmentId,
      assignmentEpoch: 1,
      commandId,
      slot: "default",
    },
    target: {
      ...target,
      capabilityDigest: isolationCapabilityDigest(capability),
      workspace: { id: workspaceId, generation: 1 },
    },
  } as const satisfies IsolationIntent;
  const envelope = {
    command: { id: commandId, kind: "session.create", issuedAt: at },
    fence: { hostKey: state.hostKey, runId, assignmentId, assignmentEpoch: 1 },
    payload: {
      isolationIntent: intent,
      executionWorkspaceId: workspaceId,
      sessionName: "default",
      stepId: "fixture",
      executor: { agent: "codex", model: "fixture" },
    },
  } as const satisfies CommandEnvelope;
  const controller = new AbortController();
  let available = true;
  let observations = 0;
  let closed = false;
  const qualification = {
    intent,
    readCurrentCapability() {
      observations += 1;

      return available ? capability : null;
    },
  };
  const base = {
    state,
    receipts,
    registry,
    envelope,
    qualification,
    signal: controller.signal,
    killGraceMs: 100,
    now,
  };

  state.setFence(runId, assignmentId, 1);
  state.insertWorkspace({
    id: workspaceId,
    runId,
    projectSlug: "fixture",
    kind: "directory",
    path: root,
    realPath: root,
    runDir: root,
    repoPath: null,
    adoptedAt: at,
    releasedAt: null,
    contextMounts: null,
  });

  return {
    root,
    state,
    envelope,
    commandId,
    workspaceId,
    controller,
    base,
    observations: () => observations,
    withdrawCapability: () => {
      available = false;
    },
    expire: () => {
      timestamp += 61_000;
    },
    reopen() {
      closed = true;
      state.close();

      return openHostState({ stateDir: root, now });
    },
    close() {
      if (!closed) state.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

it("IT-EDGE-ISO-15 joins identical qualified requests and replays a proved no-start after capability withdrawal and expiry", async () => {
  const fixture = protectedFixture();
  const { state, commandId, base, envelope } = fixture;
  let effects = 0;
  const lifecycle = { resume: () => {} };
  const proceed = new Promise<void>((resolve) => {
    lifecycle.resume = resolve;
  });
  const launch: QualifiedProtectedCreateInput["launch"] = async (owner) => {
    effects += 1;
    expect(state.getReceipt(commandId)).toMatchObject({
      phase: "accepted",
      requestDigest: commandRequestDigest(envelope, null),
    });
    expect(state.isolation.getCommand(commandId)).toMatchObject({
      execution_id: owner.reservation.executionId,
      phase: "pending",
    });
    expect(state.producerWalletOpen(commandId)).toBe(true);
    state.bindProducerSession(commandId, owner.hostSessionId);
    await proceed;
    expect(owner.assertCurrent).toThrow(/lost its current capability/u);
    throw new UnstartedSessionProcessError(
      new SupervisorError(
        "PRECONDITION",
        "fixture canceled before native startup",
      ),
    );
  };
  const owner = executeQualifiedProtectedCreate({ ...base, launch });
  const joined = executeQualifiedProtectedCreate({ ...base, launch });

  try {
    const changed = {
      ...envelope,
      payload: {
        ...envelope.payload,
        executor: { agent: "codex", model: "changed" },
      },
    };

    await expect(
      executeQualifiedProtectedCreate({ ...base, envelope: changed, launch }),
    ).rejects.toMatchObject({
      details: { reason: "command_invariant_conflict" },
    });
    fixture.withdrawCapability();
    lifecycle.resume();
    const [first, second] = await Promise.all([owner, joined]);

    expect(first).toMatchObject({
      status: 409,
      replayed: false,
      body: {
        details: { sessionCreateQuiescence: { process: "not_started" } },
      },
    });
    expect(second).toEqual({ ...first, replayed: true });
    expect(effects).toBe(1);
    expect(state.getReceipt(commandId)?.phase).toBe("rejected");
    const retained = state.getReceipt(commandId);

    if (!retained)
      throw new Error(
        "The rejected protected create requires its retained receipt",
      );
    const evidence = receiptToResponse(retained, false);

    expect(evidence).toMatchObject({
      receiptVersion: 2,
      requestSha256: commandRequestDigest(envelope, null),
      hostSessionId: null,
      terminal: { error: first.body },
    });
    const outbox = state.runtimeEventsAfter(
      state.nextRuntimeEventPosition().streamId,
      null,
    );

    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.envelope).toMatchObject({
      eventId: retained.eventId,
      hostSessionId: null,
      payloadSchema: "maister.session.command.v2",
      payload: {
        kind: "session.create",
        phase: "rejected",
        requestSha256: retained.requestDigest,
      },
    });
    expect(state.isolation.getCommand(commandId)).toMatchObject({
      phase: "retired",
      retirement_kind: "no_start",
    });
    expect(state.producerWalletOpen(commandId)).toBe(false);
    fixture.expire();
    const observations = fixture.observations();

    await expect(
      executeQualifiedProtectedCreate({ ...base, launch }),
    ).resolves.toEqual(second);
    expect(fixture.observations()).toBe(observations);
  } finally {
    lifecycle.resume();
    await Promise.allSettled([owner, joined]);
    fixture.close();
  }
});

it("IT-EDGE-ISO-15 retains the accepted receipt and workspace hold after unproved stop", async () => {
  const fixture = protectedFixture();
  const { state, commandId, workspaceId, controller, base } = fixture;
  let effects = 0;

  try {
    const before = state.nextRuntimeEventPosition();
    const launch: QualifiedProtectedCreateInput["launch"] = async ({
      signal,
    }) => {
      effects += 1;
      controller.abort();
      signal.throwIfAborted();
      throw new Error("Expected the stop signal");
    };

    await expect(
      executeQualifiedProtectedCreate({ ...base, launch }),
    ).rejects.toMatchObject({
      details: { reason: "session_create_exit_unconfirmed" },
    });
    const retained = state.getReceipt(commandId);

    expect(retained).toMatchObject({
      phase: "accepted",
      httpStatus: 202,
      requestVersion: 2,
      eventId: null,
    });
    expect(state.isolation.getCommand(commandId)).toMatchObject({
      phase: "held",
      hold_reason: "scope_unverified",
    });
    expect(state.nextRuntimeEventPosition()).toEqual(before);
    expect(state.releaseWorkspace(workspaceId, new Date().toISOString())).toBe(
      false,
    );
    expect(state.producerWalletOpen(commandId)).toBe(true);
    fixture.withdrawCapability();
    const observations = fixture.observations();

    await expect(
      executeQualifiedProtectedCreate({ ...base, launch }),
    ).resolves.toEqual({ status: 503, body: retained?.body, replayed: true });
    expect(fixture.observations()).toBe(observations);
    expect(effects).toBe(1);
  } finally {
    fixture.close();
  }
});

it("settles an interrupted v2 protected create after positive retirement during restart", async () => {
  const fixture = protectedFixture();
  const { state, commandId, base, envelope, controller } = fixture;
  let restarted: ReturnType<typeof openHostState> | undefined;

  try {
    await expect(
      executeQualifiedProtectedCreate({
        ...base,
        async launch({ signal }) {
          controller.abort();
          signal.throwIfAborted();
          throw new Error("Fixture never starts a native scope");
        },
      }),
    ).rejects.toMatchObject({
      details: { reason: "session_create_exit_unconfirmed" },
    });
    const scope = state.isolation.getCommand(commandId);

    if (!scope)
      throw new Error(
        "The interrupted create requires its durable reservation",
      );
    state.isolation.retire({
      kind: "no_start",
      executionId: scope.execution_id,
      capabilityDigest: scope.capability_digest,
      policyDigest: scope.policy_digest,
      requestDigest: scope.request_digest,
      retirementDigest: "f".repeat(64),
    });
    restarted = fixture.reopen();
    const receipts = new CommandReceipts(restarted, pino({ level: "silent" }));

    expect(receipts.recoverAcceptedPrompts()).toBe(1);
    expect(receipts.recoverAcceptedPrompts()).toBe(0);
    const terminal = restarted.getReceipt(commandId);

    if (!terminal)
      throw new Error("Restart must retain the exact original create");
    expect(receiptToResponse(terminal, false)).toMatchObject({
      receiptVersion: 2,
      requestSha256: commandRequestDigest(envelope, null),
      hostSessionId: null,
      phase: "rejected",
      terminal: {
        eventId: terminal.eventId,
        error: { details: { reason: "turn_lost" } },
      },
    });
    expect(
      restarted.runtimeEventsAfter(
        restarted.nextRuntimeEventPosition().streamId,
        null,
      ),
    ).toHaveLength(1);
  } finally {
    restarted?.close();
    fixture.close();
  }
});

it("IT-EDGE-ISO-15 rolls back an accepted receipt and wallet when the SQLite isolation reservation fails", async () => {
  const fixture = protectedFixture();
  const { state, commandId, base } = fixture;
  const connection = new DatabaseSync(join(fixture.root, HOST_STATE_FILE));

  try {
    connection.exec(`CREATE TRIGGER fixture_refuse_isolation BEFORE INSERT ON isolation_process_scopes
      BEGIN SELECT RAISE(ABORT,'fixture rejected the isolation reservation'); END;`);
    const before = state.nextRuntimeEventPosition();
    let effects = 0;

    await expect(
      executeQualifiedProtectedCreate({
        ...base,
        async launch() {
          effects += 1;
          throw new Error(
            "Reservation should have rolled back before execution",
          );
        },
      }),
    ).rejects.toThrow(/fixture rejected the isolation reservation/u);
    expect(effects).toBe(0);
    expect(state.getReceipt(commandId)).toBeNull();
    expect(state.isolation.getCommand(commandId)).toBeNull();
    expect(state.producerWalletOpen(commandId)).toBe(false);
    expect(state.nextRuntimeEventPosition()).toEqual(before);
  } finally {
    connection.close();
    fixture.close();
  }
});

it("IT-EDGE-ISO-15 refuses new admission after capability withdrawal before reserving any work", async () => {
  const fixture = protectedFixture();
  const { state, commandId, base } = fixture;
  let effects = 0;

  try {
    fixture.withdrawCapability();
    await expect(
      executeQualifiedProtectedCreate({
        ...base,
        async launch() {
          effects += 1;
          throw new Error("Unavailable capability cannot reach launch");
        },
      }),
    ).rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
    expect(effects).toBe(0);
    expect(state.getReceipt(commandId)).toBeNull();
    expect(state.isolation.getCommand(commandId)).toBeNull();
    expect(state.producerWalletOpen(commandId)).toBe(false);
  } finally {
    fixture.close();
  }
});

it("IT-EDGE-ISO-15 retains the exact unresolved teardown stage for the original protected admission", async () => {
  const fixture = protectedFixture();
  const { base, state, commandId } = fixture;
  let original: UnsettledSessionCreateError | undefined;

  try {
    await expect(
      executeQualifiedProtectedCreate({
        ...base,
        async launch({ hostSessionId }) {
          original = new UnsettledSessionCreateError({
            runId: base.envelope.fence.runId,
            sessionId: hostSessionId,
            killGraceMs: base.killGraceMs,
            stage: "terminal_output",
            cause: new Error("Waiting for the original teardown evidence"),
            retainedSession: null,
          });
          throw original;
        },
      }),
    ).rejects.toMatchObject({
      details: {
        reason: "session_create_exit_unconfirmed",
        stage: "terminal_output",
      },
    });
    expect(state.getReceipt(commandId)).toMatchObject({
      phase: "accepted",
      body: {
        details: {
          stage: "terminal_output",
          sessionId: original?.details?.sessionId,
        },
      },
    });
    expect(state.isolation.getCommand(commandId)).toMatchObject({
      phase: "held",
    });
  } finally {
    fixture.close();
  }
});

it("IT-EDGE-ISO-15 routes a failed terminal write through the unresolved receipt transition", async () => {
  const fixture = protectedFixture();
  const { base, state, envelope, commandId } = fixture;
  const database = new DatabaseSync(join(fixture.root, HOST_STATE_FILE));
  const failure = new UnsettledSessionCreateError({
    runId: envelope.fence.runId,
    sessionId: randomUUID(),
    stage: "terminal_output",
    killGraceMs: base.killGraceMs,
    cause: new Error("The terminal write failed"),
    retainedSession: null,
  });
  let handled = 0;

  try {
    database.exec(`CREATE TRIGGER fixture_refuse_completion BEFORE UPDATE ON command_receipts
      WHEN NEW.phase='completed' BEGIN SELECT RAISE(ABORT,'fixture rejected the terminal write'); END;`);
    await expect(
      base.receipts.execute({
        envelope,
        admission: { kind: "producer", outputBindingCount: 0 },
        async run() {
          return { status: 201, body: { fixture: true } };
        },
        async onCompletionFailure(cause) {
          expect(cause).toMatchObject({
            message: expect.stringContaining(
              "fixture rejected the terminal write",
            ),
          });
          handled += 1;
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(handled).toBe(1);
    expect(state.getReceipt(commandId)).toMatchObject({
      phase: "accepted",
      httpStatus: 503,
      eventId: null,
      body: {
        details: {
          reason: "session_create_exit_unconfirmed",
          stage: "terminal_output",
        },
      },
    });
  } finally {
    database.close();
    fixture.close();
  }
});

it.each([true, false])(
  "reserves the protected MCP companion only with its reviewed capability (%s)",
  async (reviewed) => {
    const fixture = protectedFixture();
    const { state, commandId, base, envelope } = fixture;
    const priorCapability = base.qualification.readCurrentCapability();
    if (!priorCapability) throw new Error("Missing fixture capability");
    const capability: IsolationCapability = {
      ...priorCapability,
      profiles: [{
        workloadClass: "acp_session",
        workspace: "worktree",
        network: "none",
        hardLimits: [],
        ...(reviewed && { projectRunMcp: true }),
      }],
    };
    const policy = { ...base.qualification.intent.policy, workspace: "worktree", mcpIds: ["maister"] } as const;
    const intent: IsolationIntent = {
      ...base.qualification.intent,
      policy,
      policyDigest: isolationPolicyDigest(policy),
      target: {
        ...base.qualification.intent.target,
        capabilityDigest: isolationCapabilityDigest(capability),
      },
    };
    const launchEnvelope = {
      ...envelope,
      payload: {
        ...envelope.payload,
        isolationIntent: intent,
        mcpServers: [{
          transport: "stdio",
          name: "maister",
          platformOrigin: "maister_facade",
          env: {
            MAISTER_API_BASE_URL: "https://web.example.invalid",
            MAISTER_PROJECT_TOKEN: "mai_" + "z".repeat(43),
            MAISTER_MCP_TOOLSET: "project-run",
          },
        }],
      },
    };
    let parentId: string | undefined;

    try {
      const result = executeQualifiedProtectedCreate({
        ...base,
        envelope: launchEnvelope,
        qualification: { intent, scopedMcp: true, readCurrentCapability: () => capability },
        async launch(admission) {
          parentId = admission.reservation.executionId;
          expect(state.getReceipt(commandId)?.phase).toBe("accepted");
          expect(state.isolationMcpFacades.get(parentId)).toMatchObject({
            phase: "pending",
            host_session_id: admission.hostSessionId,
            authority_digest: intent.authorityDigest,
          });
          throw new UnstartedSessionProcessError(new SupervisorError(
            "PRECONDITION", "fixture stopped before the native launcher",
          ));
        },
      });
      if (!reviewed) {
        await expect(result).rejects.toMatchObject({
          code: "PRECONDITION",
          details: { reason: "isolation_unavailable" },
        });
        expect(state.getReceipt(commandId)).toBeNull();
        expect(parentId).toBeUndefined();
        return;
      }
      await expect(result).resolves.toMatchObject({ status: 409 });

      expect(state.getReceipt(commandId)?.phase).toBe("rejected");
      expect(state.isolation.getCommand(commandId)).toMatchObject({
        phase: "retired",
        retirement_kind: "no_start",
      });
      expect(parentId).toEqual(expect.any(String));
      expect(state.isolationMcpFacades.get(parentId!)).toMatchObject({
        phase: "retired",
        retirement_kind: "no_start",
      });
    } finally {
      fixture.close();
    }
  },
);
