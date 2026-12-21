import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, expect, it } from "vitest";

import {
  projectLookup,
  projectMcpProbeDigest,
  projectReceiptDigest,
} from "../../../runtime/execution-host-project-operation";
import {
  WORKSPACE_RUN_OPERATION,
  workspaceEvidenceDigest,
} from "../../../runtime/workspace-prepare";
import {
  HOST_STATE_FILE,
  openHostState,
  type CommandReceiptRow,
  type HostState,
  type WorkspaceRow,
} from "../host-state";
import {
  workspaceIsolationKey,
  type IsolationReservation,
} from "../isolation-store";

import {
  removeIsolationStoreSchema,
  removeProtectedSessionHomeSchema,
} from "./_fixtures/legacy-host-state";

const roots: string[] = [];
const stamp = "2026-12-21T12:00:00.000Z";
const workspaceId = "ws_" + "1".repeat(32);
const commandId = "22eb2cf1-2301-4d31-b286-374809bd8639";
const executionId = "32eb2cf1-2301-4d31-b286-374809bd8639";
const assignmentId = "42eb2cf1-2301-4d31-b286-374809bd8639";

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "maister-isolation-upgrade-"));

  roots.push(root);

  return root;
}

function workspace(root: string): WorkspaceRow {
  return {
    id: workspaceId,
    runId: "run-isolation",
    projectSlug: "example",
    kind: "directory",
    path: root,
    realPath: root,
    repoPath: null,
    runDir: root,
    adoptedAt: stamp,
    releasedAt: null,
    contextMounts: null,
  };
}

function receipt(host: HostState, kind: string): CommandReceiptRow {
  return {
    commandId,
    runId: "run-isolation",
    assignmentId,
    epoch: 3,
    kind,
    requestDigest: "a".repeat(64),
    hostSessionId: null,
    hostKey: host.hostKey,
    eventId: null,
    phase: "accepted",
    httpStatus: 202,
    body: {},
    receivedAt: stamp,
    completedAt: null,
  };
}

function reservation(
  root: string,
  ownerKind: "workspace_command" | "acp_session",
): IsolationReservation {
  return {
    executionId,
    owner: {
      kind: ownerKind,
      commandId,
      runId: "run-isolation",
      assignmentId,
      epoch: 3,
    },
    driver: "darwin_seatbelt",
    capabilityDigest: "b".repeat(64),
    policyDigest: "c".repeat(64),
    authorityDigest: "d".repeat(64),
    requestDigest: "a".repeat(64),
    workspace: { handle: workspaceId, generation: 1 },
    physical: { key: workspaceIsolationKey(root), generation: 1 },
    nextRetryAt: stamp,
  };
}

const proof = {
  executionId,
  capabilityDigest: "b".repeat(64),
  policyDigest: "c".repeat(64),
  requestDigest: "a".repeat(64),
};

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

it("IT-ISO-03 reopens a populated v31 SQLite store as v33 with the original ownership", () => {
  const root = fixtureRoot();
  const file = join(root, HOST_STATE_FILE);
  const old = openHostState({ stateDir: root });
  const { hostKey, storeId } = old;

  try {
    old.setFence("run-isolation", assignmentId, 3);
    old.insertWorkspace(workspace(root));
    old.reserveProducerReceipt(receipt(old, "session.create"), 0);
  } finally {
    old.close();
  }
  using predecessor = new DatabaseSync(file);
  removeIsolationStoreSchema(predecessor);
  predecessor.exec("PRAGMA user_version=31");

  const next = openHostState({ stateDir: root });

  try {
    expect(predecessor.prepare("PRAGMA user_version").get()).toEqual({
      user_version: 33,
    });
    expect(next.hostKey).toBe(hostKey);
    expect(next.storeId).toBe(storeId);
    expect(next.getFence("run-isolation")).toMatchObject({ epoch: 3 });
    expect(next.getWorkspace("ws_" + "1".repeat(32))?.realPath).toBe(root);
    expect(next.getReceipt("22eb2cf1-2301-4d31-b286-374809bd8639")?.phase).toBe(
      "accepted",
    );
    expect(next.pendingSessionProcesses()).toMatchObject([
      { phase: "unproven", epoch: 3 },
    ]);
    expect(predecessor.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    next.close();
  }
});

it("IT-ISO-03 refuses an overlapping pilot fingerprint without changing bytes", () => {
  const root = fixtureRoot();
  const file = join(root, HOST_STATE_FILE);

  {
    using pilot = new DatabaseSync(file);
    pilot.exec(
      "CREATE TABLE operation_receipts (id TEXT); INSERT INTO operation_receipts VALUES ('retained'); PRAGMA user_version=31",
    );
  }
  const before = readFileSync(file);

  expect(() => openHostState({ stateDir: root })).toThrow(
    /Host state|host state/u,
  );
  expect(readFileSync(file)).toEqual(before);
});

it("rolls back the v32 sidecar and version on a failed foreign-key audit, then retries the upgrade", () => {
  const root = fixtureRoot();
  const file = join(root, HOST_STATE_FILE);

  openHostState({ stateDir: root }).close();
  using predecessor = new DatabaseSync(file);
  removeIsolationStoreSchema(predecessor);
  predecessor.exec(`
    PRAGMA user_version=31;
    PRAGMA foreign_keys=OFF;
    INSERT INTO workspace_wait_witnesses(wait_id,workspace_id,run_id,assignment_id,generation,head_sha)
    VALUES ('orphan','missing-owner','run-isolation','assignment-isolation',1,'head');
  `);
  expect(() => openHostState({ stateDir: root })).toThrow(/host state/iu);
  expect(predecessor.prepare("PRAGMA user_version").get()).toEqual({
    user_version: 31,
  });
  expect(
    predecessor
      .prepare(
        "SELECT name FROM sqlite_schema WHERE name='isolation_process_scopes'",
      )
      .get(),
  ).toBeUndefined();
  expect(
    predecessor.prepare("SELECT wait_id FROM workspace_wait_witnesses").get(),
  ).toEqual({ wait_id: "orphan" });
  predecessor.exec(
    "DELETE FROM workspace_wait_witnesses WHERE wait_id='orphan'",
  );
  openHostState({ stateDir: root }).close();
  expect(predecessor.prepare("PRAGMA user_version").get()).toEqual({
    user_version: 33,
  });
});

it("retains a protected workspace and receipt through reopen until exact native retirement", () => {
  const root = fixtureRoot();
  const file = join(root, HOST_STATE_FILE);
  const first = openHostState({ stateDir: root });

  try {
    first.setFence("run-isolation", assignmentId, 3);
    first.insertWorkspace(workspace(root));
    const command = receipt(first, "workspace.run");
    const intent = reservation(root, "workspace_command");
    const unowned = { ...intent, workspace: undefined, physical: undefined };

    expect(() =>
      first.putReceipt(command, { kind: "new_work" }, unowned),
    ).toThrow(/workspace.*physical/u);
    expect(first.getReceipt(commandId)).toBeNull();
    expect(() =>
      first.putReceipt(
        command,
        { kind: "new_work" },
        {
          ...intent,
          requestDigest: "f".repeat(64),
        },
      ),
    ).toThrow(/current accepted command receipt/u);
    expect(first.getReceipt(commandId)).toBeNull();
    first.putReceipt(command, { kind: "new_work" }, intent);
    first.isolation.registerCommand({
      ...proof,
      witness: {
        driver: "darwin_seatbelt",
        scopeKey: "12345",
        monitorPid: 123,
      },
    });
    expect(() =>
      first.putReceipt({
        ...command,
        phase: "completed",
        httpStatus: 200,
        completedAt: stamp,
      }),
    ).toThrow(/requires applied isolation proof/u);
    first.putReceipt({
      ...command,
      phase: "rejected",
      httpStatus: 503,
      completedAt: stamp,
    });
    first.isolation.hold({
      ...proof,
      reason: "scope_unverified",
      nextRetryAt: null,
    });
  } finally {
    first.close();
  }

  const next = openHostState({ stateDir: root });

  try {
    expect(next.isolation.get(executionId)).toMatchObject({
      phase: "held",
      native_scope_key: "12345",
    });
    expect(
      next.checkOperationalWorkspaceQuiescence(workspaceId, "strict"),
    ).toEqual({
      quiescent: false,
      reason: "workspace_workload_active",
    });
    expect(next.releaseWorkspace(workspaceId, stamp)).toBe(false);
    expect(() =>
      next.insertWorkspace({
        ...workspace(root),
        id: "replacement",
        runId: "different-owner",
      }),
    ).toThrow(/protected process/u);
    const retirement = {
      expectedPhase: "rejected",
      assignmentEpoch: 3,
      expectedRequestSha256: proof.requestDigest,
    } as const;

    expect(next.retireReceipt(commandId, retirement)).toEqual({
      outcome: "producer_open",
    });
    {
      using raw = new DatabaseSync(file);
      expect(() =>
        raw
          .prepare("DELETE FROM command_receipts WHERE command_id=?")
          .run(commandId),
      ).toThrow(/FOREIGN KEY/u);
    }
    expect(() =>
      next.isolation.retire({
        ...proof,
        kind: "scope_empty",
        nativeScopeKey: "12346",
        retirementDigest: "e".repeat(64),
      }),
    ).toThrow(/native owner/u);
    const valid = {
      ...proof,
      kind: "scope_empty",
      nativeScopeKey: "12345",
      retirementDigest: "e".repeat(64),
    } as const;

    next.isolation.retire(valid);
    next.isolation.retire(valid);
    expect(next.retireReceipt(commandId, retirement).outcome).toBe("retired");
    expect(next.isolation.get(executionId)).toMatchObject({
      phase: "retired",
      native_scope_key: "12345",
      native_witness_json: null,
      retirement_digest: "e".repeat(64),
      compacted_at: expect.any(String),
    });
    expect(next.releaseWorkspace(workspaceId, stamp)).toBe(true);
    next.insertWorkspace({
      ...workspace(root),
      id: "replacement",
      runId: "different-owner",
    });
  } finally {
    next.close();
  }
});

it("does not recreate a legacy process obligation after a protected create was durably reserved", () => {
  const root = fixtureRoot();
  const first = openHostState({ stateDir: root });

  try {
    first.setFence("run-isolation", assignmentId, 3);
    first.insertWorkspace(workspace(root));
    first.putReceipt(
      receipt(first, "session.create"),
      { kind: "producer", outputBindingCount: 0 },
      reservation(root, "acp_session"),
    );
  } finally {
    first.close();
  }
  const next = openHostState({ stateDir: root });

  try {
    expect(next.pendingSessionProcesses()).toEqual([]);
    expect(next.recoverAcceptedPromptReceipts()).toBe(0);
    expect(next.getReceipt(commandId)?.phase).toBe("accepted");
    expect(next.producerWalletOpen(commandId)).toBe(true);
    expect(next.releaseWorkspace(workspaceId, stamp)).toBe(false);
    next.isolation.retire({
      ...proof,
      kind: "no_start",
      retirementDigest: "e".repeat(64),
    });
    expect(next.isolation.get(executionId)?.phase).toBe("retired");
    expect(next.pendingSessionProcesses()).toEqual([]);
    expect(next.releaseWorkspace(workspaceId, stamp)).toBe(true);
  } finally {
    next.close();
  }
});

it("upgrades a populated v32 protected scope without guessing its missing ACP slot", () => {
  const root = fixtureRoot();
  const file = join(root, HOST_STATE_FILE);
  const predecessor = openHostState({ stateDir: root });
  const command = receipt(predecessor, "session.create");

  try {
    predecessor.setFence(command.runId, assignmentId, 3);
    predecessor.insertWorkspace(workspace(root));
    predecessor.putReceipt(command, { kind: "producer", outputBindingCount: 0 }, reservation(root, "acp_session"));
  } finally {
    predecessor.close();
  }
  using raw = new DatabaseSync(file);

  removeProtectedSessionHomeSchema(raw);
  raw.exec("PRAGMA user_version=32");
  const upgraded = openHostState({ stateDir: root });

  try {
    expect(raw.prepare("PRAGMA user_version").get()).toEqual({ user_version: 33 });
    expect(upgraded.hostKey).toBe(predecessor.hostKey);
    expect(upgraded.storeId).toBe(predecessor.storeId);
    expect(upgraded.getReceipt(commandId)).toMatchObject({ phase: "accepted" });
    expect(upgraded.isolation.get(executionId)).toMatchObject({
      phase: "pending", acp_slot: null,
    });
    expect(upgraded.protectedSessionHomes.readBinding(commandId)).toBeNull();
  } finally {
    upgraded.close();
  }
});

it("retains the accepted ACP slot through positive no-start and receipt compaction before a HOME exists", () => {
  const root = fixtureRoot();
  const state = openHostState({ stateDir: root });
  const command = receipt(state, "session.create");
  const reserved = reservation(root, "acp_session");
  const owner = {
    kind: "acp_session", commandId, runId: command.runId, assignmentId, epoch: command.epoch, slot: "default",
  } as const;

  try {
    state.setFence(command.runId, assignmentId, command.epoch);
    state.insertWorkspace(workspace(root));
    state.putReceipt(command, { kind: "producer", outputBindingCount: 0 }, { ...reserved, owner });
    expect(state.protectedSessionHomes.readBinding(commandId)).toEqual({
      slot: "default", hostSessionId: null,
    });
    expect(() =>
      state.putReceipt(command, { kind: "producer", outputBindingCount: 0 }, { ...reserved, owner: { ...owner, slot: "other" } }),
    ).toThrow(/changed its original ACP slot/u);
    state.isolation.retire({ ...proof, kind: "no_start", retirementDigest: "e".repeat(64) });
    state.putReceipt({ ...command, phase: "rejected", httpStatus: 503, completedAt: stamp });
    expect(state.retireReceipt(commandId, {
      expectedPhase: "rejected", expectedRequestSha256: proof.requestDigest, assignmentEpoch: command.epoch,
    }).outcome).toBe("retired");
    expect(state.protectedSessionHomes.readBinding(commandId)).toEqual({
      slot: "default", hostSessionId: null,
    });
  } finally {
    state.close();
  }
});

it("IT-EDGE-ISO-15 publishes one v2 ACP creation for the registered scope, exact receipt and event", () => {
  const root = fixtureRoot();
  const state = openHostState({ stateDir: root });

  try {
    state.setFence("run-isolation", assignmentId, 3);
    state.insertWorkspace(workspace(root));
    const command = receipt(state, "session.create");

    state.putReceipt(
      command,
      { kind: "producer", outputBindingCount: 0 },
      reservation(root, "acp_session"),
    );
    const hostSessionId = "52eb2cf1-2301-4d31-b286-374809bd8639";
    const native = {
      commandId,
      runId: command.runId,
      assignmentId,
      epoch: 3,
      hostSessionId,
      processGroup: 123,
    };

    expect(() => state.registerSessionProcess(native)).toThrow(
      /requires its native isolation proof/u,
    );
    state.registerSessionProcess({
      ...native,
      isolation: {
        ...proof,
        witness: {
          driver: "darwin_seatbelt",
          scopeKey: "12345",
          monitorPid: 123,
        },
      },
    });
    const applied = {
      version: 1,
      executionId,
      driver: "darwin_seatbelt",
      class: "isolated",
      hostSessionId,
      authorityDigest: "d".repeat(64),
      policyDigest: proof.policyDigest,
      appliedAt: stamp,
      owner: {
        kind: "acp_session",
        runId: command.runId,
        commandId,
        assignmentId,
        assignmentEpoch: 3,
        slot: "default",
      },
      target: {
        hostKey: state.hostKey,
        storeId: state.storeId,
        bootId: state.bootId,
        capabilityDigest: proof.capabilityDigest,
        workspace: { id: workspaceId, generation: 1 },
      },
    } as const;
    const completed = {
      ...command,
      phase: "completed",
      httpStatus: 201,
      completedAt: stamp,
      body: { sessionId: hostSessionId, acpSessionId: "fixture-acp", steeringSupported: false, isolationApplied: applied },
    } as const;
    const event = {
      draft: {
        runId: command.runId,
        assignmentId,
        assignmentEpoch: 3,
        hostSessionId,
        occurredAt: stamp,
        eventType: "session.created",
        payload: {
          createdByCommandId: commandId, adapter: "codex", sessionName: "default",
          acpSessionId: "fixture-acp", steeringSupported: false, isolationApplied: applied,
        },
      },
    } as const;
    const application = {
      ...proof,
      appliedDigest: workspaceEvidenceDigest(applied),
    };

    expect(() =>
      state.putReceiptWithRuntimeEvent(
        completed,
        {
          draft: { ...event.draft, payload: {} },
        },
        undefined,
        application,
      ),
    ).toThrow(/event must carry the exact applied isolation evidence/u);
    const otherHostSessionId = "62eb2cf1-2301-4d31-b286-374809bd8639";
    const eventPosition = state.nextRuntimeEventPosition();
    const { isolationApplied: _proof, ...legacyPayload } = event.draft.payload;

    expect(() => state.appendRuntimeEvent({ draft: { ...event.draft, payload: legacyPayload } })).toThrow(
      /Protected ACP creation requires its completed receipt/u,
    );
    expect(() => state.putReceiptWithRuntimeEvent(
      { ...completed, body: { ...completed.body, acpSessionId: "substituted-acp" } },
      event, undefined, application,
    )).toThrow(/event must carry the exact applied isolation evidence/u);
    expect(() =>
      state.putReceiptWithRuntimeEvent(
        { ...completed, body: { ...completed.body, sessionId: otherHostSessionId } },
        { draft: { ...event.draft, hostSessionId: otherHostSessionId } },
        undefined,
        application,
      ),
    ).toThrow(/event must carry the exact applied isolation evidence/u);
    expect(state.nextRuntimeEventPosition()).toEqual(eventPosition);
    expect(state.isolation.get(executionId)?.phase).toBe("registered");
    expect(state.getReceipt(commandId)?.phase).toBe("accepted");
    const published = state.putReceiptWithRuntimeEvent(completed, event, undefined, application);

    expect(published.envelope).toMatchObject({
      payloadSchema: "maister.session.created.v2", payload: event.draft.payload,
    });
    expect(state.runtimeEventsAfter(eventPosition.streamId, null)).toEqual([published]);
    expect(state.isolation.get(executionId)).toMatchObject({
      phase: "applied",
      applied_digest: application.appliedDigest,
    });
    expect(state.getReceipt(commandId)?.phase).toBe("completed");
    expect(() =>
      state.putReceipt({
        ...completed,
        body: { isolationApplied: { substituted: true } },
      }),
    ).toThrow(/applied isolation receipt is immutable/u);
    expect(() =>
      state.putReceipt({ ...completed, phase: "rejected", httpStatus: 503, body: { code: "ACP_PROTOCOL" } }),
    ).toThrow(/applied isolation receipt is immutable/u);
    expect(() => state.releaseSessionProcess(commandId, stamp)).toThrow(
      /requires its native isolation proof/u,
    );
    state.isolation.retire({
      ...proof,
      kind: "scope_empty",
      nativeScopeKey: "12345",
      retirementDigest: "e".repeat(64),
    });
    expect(state.sessionProcessesForRun(command.runId)).toMatchObject([
      { phase: "released" },
    ]);
  } finally {
    state.close();
  }
});

it("binds workspace applied evidence to the typed terminal result digest", () => {
  const root = fixtureRoot();
  const state = openHostState({ stateDir: root });

  try {
    state.setFence("run-isolation", assignmentId, 3);
    state.insertWorkspace(workspace(root));
    const command = receipt(state, "workspace.run");

    state.putReceipt(
      command,
      { kind: "new_work" },
      reservation(root, "workspace_command"),
    );
    state.isolation.registerCommand({
      ...proof,
      witness: {
        driver: "darwin_seatbelt",
        scopeKey: "12345",
        monitorPid: 123,
      },
    });
    const applied = {
      version: 1,
      executionId,
      driver: "darwin_seatbelt",
      class: "isolated",
      authorityDigest: "d".repeat(64),
      policyDigest: proof.policyDigest,
      appliedAt: stamp,
      owner: {
        kind: "workspace_command",
        runId: command.runId,
        commandId,
        assignmentId,
        assignmentEpoch: 3,
      },
      target: {
        hostKey: state.hostKey,
        storeId: state.storeId,
        bootId: state.bootId,
        capabilityDigest: proof.capabilityDigest,
        workspace: { id: workspaceId, generation: 1 },
      },
    } as const;
    const result = { exitCode: 0, isolationApplied: applied };
    const outcomeSha256 = workspaceEvidenceDigest({ result });
    const payload = {
      commandId,
      requestSha256: proof.requestDigest,
      operationId: WORKSPACE_RUN_OPERATION,
      target: { kind: "workspace", handle: workspaceId, generation: 1 },
      owner: {
        kind: "assignment",
        hostKey: state.hostKey,
        runId: command.runId,
        assignmentId,
        assignmentEpoch: 3,
      },
      phase: "completed",
      outcomeSha256,
    } as const;
    const draft = {
      runId: command.runId,
      assignmentId,
      assignmentEpoch: 3,
      hostSessionId: null,
      eventType: "workspace.command.terminal",
      occurredAt: stamp,
    } as const;
    const completed = {
      ...command,
      phase: "completed",
      httpStatus: 200,
      completedAt: stamp,
      body: { result, outcomeSha256 },
    } as const;
    const application = {
      ...proof,
      appliedDigest: workspaceEvidenceDigest(applied),
    };

    expect(() =>
      state.putReceiptWithRuntimeEvent(
        completed,
        {
          draft: {
            ...draft,
            payload: { ...payload, outcomeSha256: "e".repeat(64) },
          },
        },
        undefined,
        application,
      ),
    ).toThrow(/event must carry the exact applied isolation evidence/u);
    expect(state.isolation.get(executionId)?.phase).toBe("registered");
    state.putReceiptWithRuntimeEvent(
      completed,
      { draft: { ...draft, payload } },
      undefined,
      application,
    );
    expect(state.isolation.get(executionId)).toMatchObject({
      phase: "applied",
      applied_digest: application.appliedDigest,
    });
    expect(state.getReceipt(commandId)?.body).toEqual(completed.body);
  } finally {
    state.close();
  }
});

it("binds a protected project probe to its native receipt and blocks acknowledgement until retirement", () => {
  const root = fixtureRoot();
  const state = openHostState({ stateDir: root, now: () => new Date(stamp) });

  try {
    state.applyProjectBinding({
      kind: "install",
      projectId: "isolation-project",
      repositoryId: "isolation-project",
      sourceRevision: "2",
      revision: "1",
      digest: "f".repeat(64),
      locator: "https://git.example.test/project.git",
      ref: "refs/heads/main",
    });
    const unsigned = {
      operationId: commandId,
      hostId: "selected-host",
      storeId: state.storeId,
      authorityDigest: "d".repeat(64),
      deadline: "2026-12-21T12:10:00.000Z",
      projectId: "isolation-project",
      sourceRevision: "2",
      grantRevision: "1",
      runnerId: "runner",
      runnerRevision: "f".repeat(64),
      approvedProfile: "f".repeat(64),
      bindingId: "binding",
      serverId: "probe",
      transport: "stdio",
      projection: {
        objectId: commandId,
        sha256: "f".repeat(64),
        byteLength: 1,
      },
    } as const;
    const claim = {
      ...unsigned,
      requestDigest: projectMcpProbeDigest(unsigned),
    };
    const intent = {
      executionId,
      owner: { kind: "mcp_probe", operationId: claim.operationId },
      capabilityDigest: proof.capabilityDigest,
      policyDigest: proof.policyDigest,
      authorityDigest: claim.authorityDigest,
      requestDigest: claim.requestDigest,
      driver: "darwin_seatbelt",
      nextRetryAt: stamp,
    } as const;

    expect(() =>
      state.projectOperations.acceptMcpProbe(claim, {
        ...intent,
        authorityDigest: "a".repeat(64),
      }),
    ).toThrow(/original authorized operation receipt/u);
    expect(state.projectOperations.lookup(claim)).toBeNull();
    expect(state.projectOperations.acceptMcpProbe(claim, intent)).toBeNull();
    expect(state.projectOperations.rejectInterruptedMcpProbes()).toEqual([]);
    const operationProof = { ...proof, requestDigest: claim.requestDigest };

    state.isolation.registerCommand({
      ...operationProof,
      witness: {
        driver: "darwin_seatbelt",
        scopeKey: "12345",
        monitorPid: 123,
      },
    });
    const result = {
      objectId: claim.operationId,
      byteLength: 1,
      sha256: "e".repeat(64),
    };

    expect(() => state.projectOperations.complete(claim, result)).toThrow(
      /requires applied isolation proof/u,
    );
    const evidence = {
      version: 1,
      executionId,
      driver: "darwin_seatbelt",
      class: "isolated",
      authorityDigest: claim.authorityDigest,
      policyDigest: proof.policyDigest,
      appliedAt: stamp,
      owner: {
        kind: "mcp_probe",
        operationId: claim.operationId,
        scope: { kind: "project", projectId: claim.projectId },
      },
      target: {
        hostKey: state.hostKey,
        storeId: state.storeId,
        bootId: state.bootId,
        capabilityDigest: proof.capabilityDigest,
        workspace: null,
      },
    } as const;
    const completion = {
      application: {
        ...operationProof,
        appliedDigest: workspaceEvidenceDigest(evidence),
      },
      evidence,
    };
    const completed = state.projectOperations.complete(
      claim,
      result,
      undefined,
      completion,
    );

    expect(state.projectOperations.lookup(claim)).toEqual(completed);
    expect(
      state.projectOperations.complete(claim, result, undefined, completion),
    ).toEqual(completed);
    const ack = {
      ...projectLookup(claim),
      appliedDigest: projectReceiptDigest(completed),
    };

    expect(() => state.projectOperations.retire(ack)).toThrow(
      /has not retired/u,
    );
    state.isolation.retire({
      ...operationProof,
      kind: "scope_empty",
      nativeScopeKey: "12345",
      retirementDigest: "e".repeat(64),
    });
    expect(state.projectOperations.retire(ack).phase).toBe("retired");
    expect(state.isolation.get(executionId)).toMatchObject({
      phase: "retired",
      native_witness_json: null,
      compacted_at: stamp,
    });
  } finally {
    state.close();
  }
});
