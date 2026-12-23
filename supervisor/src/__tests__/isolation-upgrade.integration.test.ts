import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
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
  createIsolationStore,
  workspaceIsolationKey,
  type IsolationReservation,
} from "../isolation-store";

import { createIsolationMcpFacadeStore } from "../isolation-mcp-facade-store";
import { DEFAULT_RUNTIME_LIMITS } from "../runtime-limits";
import { createSqliteStorage } from "../sqlite-storage";

import {
  removeIsolationMcpFacadeSchema,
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

it("IT-ISO-03 reopens a populated v31 SQLite store as v34 with the original ownership", () => {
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
      user_version: 34,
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

it("IT-ISO-03 refuses overlapping pilot fingerprints without changing a single byte or creating WAL/SHM files", () => {
  for (const [table, sqlStatement] of [
    ["operation_receipts", "CREATE TABLE operation_receipts (id TEXT); INSERT INTO operation_receipts VALUES ('retained');"],
    ["session_isolation_scopes", "CREATE TABLE session_isolation_scopes (id TEXT); INSERT INTO session_isolation_scopes VALUES ('retained');"],
    ["workspace_root_identities", "CREATE TABLE workspace_root_identities (id TEXT); INSERT INTO workspace_root_identities VALUES ('retained');"],
  ] as const) {
    const root = fixtureRoot();
    const file = join(root, HOST_STATE_FILE);

    {
      using pilot = new DatabaseSync(file);
      pilot.exec(`${sqlStatement} PRAGMA user_version=31`);
    }
    const before = readFileSync(file);
    const beforeSha256 = createHash("sha256").update(before).digest("hex");

    expect(readdirSync(root), `pre-open files for ${table}`).toEqual([HOST_STATE_FILE]);
    expect(() => openHostState({ stateDir: root })).toThrow(
      /Host state|host state/u,
    );
    const after = readFileSync(file);
    const afterSha256 = createHash("sha256").update(after).digest("hex");

    expect(afterSha256, `byte-exact SHA-256 for ${table}`).toBe(beforeSha256);
    expect(after, `byte-exact contents for ${table}`).toEqual(before);
    expect(readdirSync(root), `no stray WAL/SHM files for ${table}`).toEqual([HOST_STATE_FILE]);
  }
});

it("IT-ISO-03 rolls back an interrupted v31 -> v34 BEGIN IMMEDIATE DDL upgrade atomically and succeeds on retry", () => {
  const root = fixtureRoot();
  const file = join(root, HOST_STATE_FILE);
  const old = openHostState({ stateDir: root, now: () => new Date(stamp) });
  const { hostKey, storeId } = old;

  try {
    old.setFence("run-isolation", assignmentId, 3);
    old.insertWorkspace(workspace(root));
    old.reserveProducerReceipt(receipt(old, "session.create"), 0);
    expect(
      old.applyCompanyBinding({
        companyId: "company-rollback",
        action: "install",
        grantRevision: 2,
        bindingDigest: "a".repeat(64),
      }),
    ).toBe("applied");
  } finally {
    old.close();
  }

  using predecessor = new DatabaseSync(file);
  removeIsolationStoreSchema(predecessor);
  // Inject a conflicting trigger name that collides mid-DDL inside installIsolationSchema's BEGIN IMMEDIATE
  // after ISOLATION_STORE_SCHEMA and ALTER TABLE acp_slot have executed in the same transaction.
  predecessor.exec(`
    PRAGMA user_version=31;
    CREATE TRIGGER protected_session_home_slot_guard BEFORE INSERT ON workspaces BEGIN SELECT 1; END;
  `);

  expect(() => openHostState({ stateDir: root })).toThrow(/host state/iu);
  expect(predecessor.prepare("PRAGMA user_version").get()).toEqual({
    user_version: 31,
  });
  expect(
    predecessor
      .prepare(
        "SELECT name FROM sqlite_schema WHERE name IN ('isolation_process_scopes','protected_session_homes','isolation_mcp_facades') OR name GLOB 'isolation_scope_*'",
      )
      .all(),
  ).toEqual([]);
  expect(predecessor.prepare("PRAGMA integrity_check").all()).toEqual([
    { integrity_check: "ok" },
  ]);
  expect(predecessor.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

  predecessor.exec("DROP TRIGGER protected_session_home_slot_guard;");

  // Also simulate BEGIN IMMEDIATE write-lock contention on v31 -> v34 upgrade.
  using lockHolder = new DatabaseSync(file);
  lockHolder.exec("BEGIN IMMEDIATE");
  try {
    expect(() => openHostState({ stateDir: root })).toThrow(/host state/iu);
    expect(predecessor.prepare("PRAGMA user_version").get()).toEqual({
      user_version: 31,
    });
    expect(
      predecessor
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name IN ('isolation_process_scopes','protected_session_homes','isolation_mcp_facades')",
        )
        .all(),
    ).toEqual([]);
  } finally {
    if (lockHolder.isTransaction) lockHolder.exec("ROLLBACK");
  }

  const upgraded = openHostState({ stateDir: root, now: () => new Date(stamp) });

  try {
    expect(predecessor.prepare("PRAGMA user_version").get()).toEqual({
      user_version: 34,
    });
    expect(upgraded.hostKey).toBe(hostKey);
    expect(upgraded.storeId).toBe(storeId);
    expect(upgraded.getFence("run-isolation")).toMatchObject({ epoch: 3 });
    expect(upgraded.getWorkspace(workspaceId)?.realPath).toBe(root);
    expect(upgraded.getReceipt(commandId)?.phase).toBe("accepted");
    expect(upgraded.getActiveCompanyBinding("company-rollback")).toMatchObject({
      companyId: "company-rollback",
      revision: 2,
    });
    expect(
      predecessor
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('isolation_process_scopes','protected_session_homes','isolation_mcp_facades') ORDER BY name",
        )
        .all(),
    ).toEqual([
      { name: "isolation_mcp_facades" },
      { name: "isolation_process_scopes" },
      { name: "protected_session_homes" },
    ]);
    expect(predecessor.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    upgraded.close();
  }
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
    user_version: 34,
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
    const other = { ...receipt(next, "workspace.run"), commandId: "52eb2cf1-2301-4d31-b286-374809bd8639" };
    const otherReservation = {
      ...reservation(root, "workspace_command"),
      executionId: "62eb2cf1-2301-4d31-b286-374809bd8639",
      owner: {
        kind: "workspace_command" as const, commandId: other.commandId,
        runId: other.runId, assignmentId, epoch: other.epoch,
      },
    };
    expect(() => next.putReceipt(other, { kind: "new_work" }, otherReservation))
      .toThrow(/physical workspace/u);
    expect(next.getReceipt(other.commandId)).toBeNull();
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
    expect(raw.prepare("PRAGMA user_version").get()).toEqual({ user_version: 34 });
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

it.each(["application", "completed", "cancelled", "indeterminate"] as const)(
  "binds workspace applied evidence to the typed terminal result digest (%s)", (mode) => {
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
    const result = {
      exitCode: mode === "cancelled" ? null : 0,
      isolationApplied: applied,
      ...(mode === "application" ? {} : { quiescence: "proved" }),
    };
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

    const retirement = mode === "application" ? undefined : {
      ...proof,
      kind: "scope_empty" as const,
      nativeScopeKey: "12345",
      retirementDigest: "e".repeat(64),
    };
    if (mode === "cancelled") state.isolation.requestRetirement(proof);
    const initialPhase = mode === "cancelled" ? "retiring" : "registered";
    const event = { draft: { ...draft, payload } };
    const streamId = state.getRuntimeEventStreamId();
    if (mode === "indeterminate") {
      const condition = "effect_unconfirmed";
      const digest = workspaceEvidenceDigest({ condition });
      const rejected = {
        ...completed, phase: "rejected",
        body: { condition, workspacePhase: "indeterminate", outcomeSha256: digest },
      } as const;
      const uncertain = { ...payload, phase: "indeterminate", outcomeSha256: digest } as const;
      expect(() => state.putReceiptWithRuntimeEvent(rejected, {
        draft: { ...draft, payload: { ...uncertain, target: { ...uncertain.target, generation: 2 } } },
      }, undefined, undefined, retirement)).toThrow(/original terminal event/u);
      expect(state.isolation.get(executionId)?.phase).toBe("registered");
      const terminal = state.putReceiptWithRuntimeEvent(rejected, {
        draft: { ...draft, payload: uncertain },
      }, undefined, undefined, retirement);
      expect(state.runtimeEventsAfter(streamId, null)).toEqual([terminal]);
      expect(state.getReceipt(commandId)?.body).toEqual(rejected.body);
      expect(state.isolation.get(executionId)).toMatchObject({
        phase: "retired", applied_digest: null, retirement_digest: retirement?.retirementDigest,
      });
      return;
    }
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
        retirement,
      ),
    ).toThrow(/event must carry the exact applied isolation evidence/u);
    if (retirement) {
      const missing = { ...result, objects: [{ objectId: "not-sealed", sha256: "f".repeat(64) }] };
      const missingDigest = workspaceEvidenceDigest({ result: missing });
      expect(() => state.putReceiptWithRuntimeEvent({
        ...completed, body: { result: missing, outcomeSha256: missingDigest },
      }, {
        draft: { ...draft, payload: { ...payload, outcomeSha256: missingDigest } },
      }, undefined, application, retirement)).toThrow(/sealed output/u);
      expect(() => state.putReceiptWithRuntimeEvent(completed, event, undefined, application))
        .toThrow(/retirement/u);
      expect(() => state.putReceiptWithRuntimeEvent(completed, event, undefined, application,
        { ...retirement, nativeScopeKey: "12346" }))
        .toThrow(/original native owner/u);
    }
    expect(state.isolation.get(executionId)).toMatchObject({
      phase: initialPhase, applied_digest: null, retirement_digest: null,
    });
    expect(state.getReceipt(commandId)?.phase).toBe("accepted");
    expect(state.runtimeEventsAfter(streamId, null)).toEqual([]);
    const published = state.putReceiptWithRuntimeEvent(completed, event, undefined, application, retirement);
    expect(state.isolation.get(executionId)).toMatchObject({
      phase: retirement ? "retired" : "applied",
      applied_digest: application.appliedDigest,
      retirement_digest: retirement?.retirementDigest ?? null,
    });
    expect(state.runtimeEventsAfter(streamId, null)).toEqual([published]);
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

it("IT-ISO-05 atomically reserves an MCP facade with its current accepted ACP owner", () => {
  const root = fixtureRoot();
  const host = openHostState({ stateDir: root, now: () => new Date(stamp) });
  const child = {
    parentExecutionId: executionId,
    executionId: "52eb2cf1-2301-4d31-b286-374809bd8639",
    authorityDigest: "d".repeat(64),
    hostSessionId: "62eb2cf1-2301-4d31-b286-374809bd8639",
    expiresAt: "2026-12-21T12:01:00.000Z",
  } as const;

  try {
    host.setFence("run-isolation", assignmentId, 3);
    host.insertWorkspace(workspace(root));

    expect(() =>
      host.putReceipt(
        receipt(host, "session.create"),
        { kind: "producer", outputBindingCount: 0 },
        reservation(root, "acp_session"),
        { ...child, executionId },
      ),
    ).toThrow();
    expect(host.getReceipt(commandId)).toBeNull();
    expect(host.isolation.get(executionId)).toBeNull();
    expect(() => host.putReceipt(
      receipt(host, "session.create"), { kind: "producer", outputBindingCount: 0 },
      reservation(root, "acp_session"), { ...child, authorityDigest: "e".repeat(64) },
    )).toThrow(/current pending ACP owner/u);
    expect(host.getReceipt(commandId)).toBeNull();
    expect(host.isolation.get(executionId)).toBeNull();
    host.putReceipt(
      receipt(host, "session.create"),
      { kind: "producer", outputBindingCount: 0 },
      reservation(root, "acp_session"),
      child,
    );
    expect(host.isolationMcpFacades.get(executionId)).toMatchObject({
      execution_id: child.executionId,
      parent_execution_id: executionId,
      phase: "pending",
      store_id: host.storeId,
    });
    const parentRetirement = {
      ...proof,
      kind: "no_start",
      retirementDigest: "f".repeat(64),
    } as const;
    expect(() => host.isolation.retire(parentRetirement)).toThrow(
      /facade retirement/u,
    );
    host.isolationMcpFacades.retire({
      parentExecutionId: child.parentExecutionId,
      executionId: child.executionId,
      authorityDigest: child.authorityDigest,
      kind: "no_start",
      retirementDigest: "1".repeat(64),
    });
    host.isolation.retire(parentRetirement);
    expect(host.isolation.get(executionId)?.phase).toBe("retired");
  } finally {
    host.close();
  }
});

it("upgrades a populated v33 store in its own transaction and rolls back on an invalid foreign key", () => {
  const root = fixtureRoot();
  const file = join(root, HOST_STATE_FILE);
  const workspaceRoot = fixtureRoot();
  const prior = openHostState({ stateDir: root });

  try {
    prior.setFence("run-isolation", assignmentId, 3);
    prior.insertWorkspace(workspace(workspaceRoot));
    prior.putReceipt(
      receipt(prior, "session.create"),
      { kind: "producer", outputBindingCount: 0 },
      reservation(workspaceRoot, "acp_session"),
    );
  } finally {
    prior.close();
  }
  using raw = new DatabaseSync(file);
  removeIsolationMcpFacadeSchema(raw);
  const homeSchema = raw
    .prepare(
      "SELECT sql FROM sqlite_schema WHERE name='protected_session_homes'",
    )
    .get();
  raw.exec(`
    PRAGMA user_version=33;
    PRAGMA foreign_keys=OFF;
    INSERT INTO workspace_wait_witnesses(wait_id,workspace_id,run_id,assignment_id,generation,head_sha)
    VALUES ('orphan','missing-owner','run-isolation','assignment-isolation',1,'head');
  `);

  expect(() => openHostState({ stateDir: root })).toThrow(/host state/iu);
  expect(raw.prepare("PRAGMA user_version").get()).toEqual({
    user_version: 33,
  });
  expect(
    raw
      .prepare(
        "SELECT name FROM sqlite_schema WHERE name LIKE 'isolation_mcp_facade%'",
      )
      .all(),
  ).toEqual([]);
  expect(
    raw
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE name='protected_session_homes'",
      )
      .get(),
  ).toEqual(homeSchema);

  raw.exec("DELETE FROM workspace_wait_witnesses WHERE wait_id='orphan'");
  for (const _attempt of [1, 2]) {
    const current = openHostState({ stateDir: root });

    try {
      expect(raw.prepare("PRAGMA user_version").get()).toEqual({
        user_version: 34,
      });
      expect(current.storeId).toBe(prior.storeId);
      expect(current.isolation.get(executionId)?.phase).toBe("pending");
      expect(current.isolationMcpFacades.get(executionId)).toBeNull();
      expect(() =>
        current.putReceipt(
          receipt(current, "session.create"),
          { kind: "producer", outputBindingCount: 0 },
          reservation(workspaceRoot, "acp_session"),
          {
            parentExecutionId: executionId,
            executionId: "52eb2cf1-2301-4d31-b286-374809bd8639",
            authorityDigest: "d".repeat(64),
            hostSessionId: "62eb2cf1-2301-4d31-b286-374809bd8639",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        ),
      ).toThrow(/original ACP owner/u);
    } finally {
      current.close();
    }
  }
  raw.exec("DROP TRIGGER isolation_mcp_facade_parent_update_guard");
  expect(() => openHostState({ stateDir: root })).toThrow(/host state/iu);
});

it.each(["facade-first", "parent-first"] as const)(
  "blocks native scope aliases in %s order and retains independent facade retirement evidence",
  (order) => {
    const root = fixtureRoot();
    const file = join(root, HOST_STATE_FILE);
    const initial = openHostState({
      stateDir: root,
      now: () => new Date(stamp),
    });
    const command = receipt(initial, "session.create");
    const child = {
      parentExecutionId: executionId,
      executionId: "52eb2cf1-2301-4d31-b286-374809bd8639",
      authorityDigest: "d".repeat(64),
    };
    const hostSessionId = "62eb2cf1-2301-4d31-b286-374809bd8639";
    const parentWitness = {
      driver: "darwin_seatbelt",
      scopeKey: "101",
      monitorPid: 301,
    } as const;
    const childWitness = {
      driver: "darwin_seatbelt",
      scopeKey: "102",
      monitorPid: 303,
    } as const;
    const registerParent = (scopeKey: string) =>
      initial.registerSessionProcess({
        commandId,
        runId: command.runId,
        assignmentId,
        epoch: command.epoch,
        hostSessionId,
        processGroup: 302,
        isolation: { ...proof, witness: { ...parentWitness, scopeKey } },
      });
    const registerChild = (scopeKey: string) =>
      initial.isolationMcpFacades.register({
        ...child,
        workerPid: 304,
        witness: { ...childWitness, scopeKey },
      });

    try {
      initial.setFence(command.runId, assignmentId, 3);
      initial.insertWorkspace(workspace(root));
      initial.putReceipt(
        command,
        { kind: "producer", outputBindingCount: 0 },
        reservation(root, "acp_session"),
        {
          ...child,
          hostSessionId,
          expiresAt: "2026-12-21T12:01:00.000Z",
        },
      );
      if (order === "facade-first") {
        registerChild(childWitness.scopeKey);
        expect(() => registerParent(childWitness.scopeKey)).toThrow(
          /companion/u,
        );
        expect(initial.pendingSessionProcesses()).toEqual([]);
        registerParent(parentWitness.scopeKey);
      } else {
        registerParent(parentWitness.scopeKey);
        using raw = new DatabaseSync(file);
        expect(() =>
          raw
            .prepare(
              `UPDATE isolation_process_scopes SET phase='applied',applied_at=?,applied_digest=? WHERE execution_id=?`,
            )
            .run(stamp, "f".repeat(64), executionId),
        ).toThrow(/registered MCP facade/u);
        expect(() => registerChild(parentWitness.scopeKey)).toThrow(
          /native owner/u,
        );
        registerChild(childWitness.scopeKey);
      }
      registerChild(childWitness.scopeKey);
      initial.isolationMcpFacades.hold(child);
      initial.putReceipt({
        ...command,
        phase: "rejected",
        httpStatus: 503,
        completedAt: stamp,
      });
    } finally {
      initial.close();
    }

    const next = openHostState({ stateDir: root });
    try {
      expect(next.isolation.get(executionId)?.phase).toBe("held");
      expect(next.isolationMcpFacades.get(executionId)).toMatchObject({
        phase: "held",
        worker_pid: 304,
        native_scope_key: "102",
      });
      const parentRetirement = {
        ...proof,
        kind: "scope_empty",
        nativeScopeKey: "101",
        retirementDigest: "3".repeat(64),
      } as const;
      expect(() => next.isolation.retire(parentRetirement)).toThrow(
        /facade retirement/u,
      );
      const childRetirement = {
        ...child,
        kind: "scope_empty",
        nativeScopeKey: "102",
        retirementDigest: "4".repeat(64),
      } as const;
      expect(() =>
        next.isolationMcpFacades.retire({
          ...childRetirement,
          nativeScopeKey: "103",
        }),
      ).toThrow(/native scope/u);
      expect(() =>
        next.isolationMcpFacades.retire({
          ...child,
          kind: "no_start",
          retirementDigest: "5".repeat(64),
        }),
      ).toThrow(/registered MCP facade/u);
      expect(() =>
        next.isolationMcpFacades.retire({
          ...child,
          kind: "os_boot_changed",
          retirementDigest: "5".repeat(64),
          observedOsBootIdentity:
            next.isolationMcpFacades.get(executionId)!.os_boot_identity,
        }),
      ).toThrow(/changed OS boot/u);
      next.isolationMcpFacades.retire(childRetirement);
      next.isolationMcpFacades.retire(childRetirement);
      next.isolation.retire(parentRetirement);
      expect(
        next.retireReceipt(commandId, {
          expectedPhase: "rejected",
          assignmentEpoch: command.epoch,
          expectedRequestSha256: proof.requestDigest,
        }).outcome,
      ).toBe("retired");
      expect(next.isolationMcpFacades.get(executionId)).toMatchObject({
        phase: "retired",
        retirement_digest: childRetirement.retirementDigest,
        native_scope_key: "102",
        worker_pid: 304,
        native_witness_json: null,
        compacted_at: expect.any(String),
      });
    } finally {
      next.close();
    }
  },
);

it("accepts paired MCP facade and ACP retirement only after a modeled OS boot change", () => {
  const root = fixtureRoot();
  const file = join(root, HOST_STATE_FILE);
  const workspaceRoot = fixtureRoot();
  const first = openHostState({ stateDir: root, now: () => new Date(stamp) });
  const child = {
    parentExecutionId: executionId,
    executionId: "52eb2cf1-2301-4d31-b286-374809bd8639",
    authorityDigest: reservation(workspaceRoot, "acp_session").authorityDigest,
  };
  const hostSessionId = "62eb2cf1-2301-4d31-b286-374809bd8639";
  let original: ReturnType<typeof first.isolationMcpFacades.get>;

  try {
    first.setFence("run-isolation", assignmentId, 3);
    first.insertWorkspace(workspace(workspaceRoot));
    first.putReceipt(receipt(first, "session.create"),
      { kind: "producer", outputBindingCount: 0 },
      reservation(workspaceRoot, "acp_session"),
      { ...child, hostSessionId, expiresAt: "2026-12-21T12:01:00.000Z" },
    );
    first.registerSessionProcess({
      commandId, runId: "run-isolation", assignmentId, epoch: 3, hostSessionId, processGroup: 302,
      isolation: { ...proof, witness: { driver: "darwin_seatbelt", scopeKey: "101", monitorPid: 301 } },
    });
    first.isolationMcpFacades.register({
      ...child, workerPid: 304, witness: { driver: "darwin_seatbelt", scopeKey: "102", monitorPid: 303 },
    });
    original = first.isolationMcpFacades.get(executionId);
  } finally {
    first.close();
  }

  using db = new DatabaseSync(file);
  const storage = createSqliteStorage({ db, file, limits: DEFAULT_RUNTIME_LIMITS });
  const osBootIdentity = "72eb2cf1-2301-4d31-b286-374809bd8639";

  expect(original?.os_boot_identity).not.toBe(osBootIdentity);
  const reopened = {
    db, storage, hostKey: first.hostKey, storeId: first.storeId,
    bootId: "82eb2cf1-2301-4d31-b286-374809bd8639", osBootIdentity,
    pidNamespace: original!.pid_namespace,
    now: () => new Date("2026-12-21T12:03:00.000Z"),
  };
  const parent = createIsolationStore(reopened);
  const facade = createIsolationMcpFacadeStore(reopened);
  const retirement = {
    kind: "os_boot_changed", observedOsBootIdentity: osBootIdentity,
  } as const;

  expect(() => parent.retire({ ...proof, ...retirement, retirementDigest: "4".repeat(64) })).toThrow(/facade retirement/u);
  facade.retire({ ...child, ...retirement, retirementDigest: "5".repeat(64) });
  parent.retire({ ...proof, ...retirement, retirementDigest: "4".repeat(64) });
  expect(facade.get(executionId)).toMatchObject({
    retirement_kind: "os_boot_changed", retired_os_boot_identity: osBootIdentity,
  });
  expect(parent.get(executionId)).toMatchObject({
    retirement_kind: "os_boot_changed", retired_os_boot_identity: osBootIdentity,
  });
});

it("enforces cross-store 256-char ':' acp_slot parity, STRICT protected_session_homes, and partial scope indexes", () => {
  const root = fixtureRoot();
  const file = join(root, HOST_STATE_FILE);
  const state = openHostState({ stateDir: root, now: () => new Date(stamp) });
  const maxSlot = `session:${"a".repeat(248)}`;

  try {
    expect(maxSlot.length).toBe(256);
    state.setFence("run-isolation", assignmentId, 3);
    state.insertWorkspace(workspace(root));

    for (const invalidSlot of [".leading", "_leading", "-leading", ":leading", "a".repeat(257)]) {
      expect(() =>
        state.putReceipt(
          {
            ...receipt(state, "session.create"),
            commandId: "72eb2cf1-2301-4d31-b286-374809bd8639",
          },
          { kind: "producer", outputBindingCount: 0 },
          {
            ...reservation(root, "acp_session"),
            executionId: "82eb2cf1-2301-4d31-b286-374809bd8639",
            owner: {
              kind: "acp_session",
              commandId: "72eb2cf1-2301-4d31-b286-374809bd8639",
              runId: "run-isolation",
              assignmentId,
              epoch: 3,
              slot: invalidSlot,
            },
          },
        ),
      ).toThrow();
    }

    const base = reservation(root, "acp_session");

    state.putReceipt(
      receipt(state, "session.create"),
      { kind: "producer", outputBindingCount: 0 },
      {
        ...base,
        owner: {
          kind: "acp_session",
          commandId,
          runId: "run-isolation",
          assignmentId,
          epoch: 3,
          slot: maxSlot,
        },
      },
    );
    expect(state.isolation.get(executionId)?.acp_slot).toBe(maxSlot);
    expect(state.protectedSessionHomes.readBinding(commandId)).toEqual({
      slot: maxSlot,
      hostSessionId: null,
    });

    using raw = new DatabaseSync(file);

    raw.exec(`
      UPDATE workspace_execution_state
      SET input_digest='${"1".repeat(64)}', materialization_generation=1, materialization_digest='${"2".repeat(64)}'
      WHERE workspace_id='${workspaceId}';
    `);

    expect(
      raw
        .prepare(
          "SELECT strict FROM pragma_table_list WHERE name='protected_session_homes'",
        )
        .get(),
    ).toEqual({ strict: 1 });
    // Test table-level STRICT and slot CHECK directly without trigger short-circuiting.
    raw.exec("DROP TRIGGER protected_session_home_insert_guard;");
    expect(() =>
      raw
        .prepare(
          `INSERT INTO protected_session_homes
           (sequence, command_id, origin_command_id, checkpoint_command_id, slot, runner_digest, workspace_digest, home_digest)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?)`,
        )
        .run("not-an-int", commandId, commandId, maxSlot, "a".repeat(64), "b".repeat(64), "c".repeat(64)),
    ).toThrow(/datatype mismatch|cannot store/iu);
    expect(() =>
      raw
        .prepare(
          `INSERT INTO protected_session_homes
           (command_id, origin_command_id, checkpoint_command_id, slot, runner_digest, workspace_digest, home_digest)
           VALUES (?, ?, NULL, ?, ?, ?, ?)`,
        )
        .run(commandId, commandId, maxSlot, Buffer.from("blob"), "b".repeat(64), "c".repeat(64)),
    ).toThrow(/cannot store BLOB/iu);
    for (const badHomeSlot of [".dot", "_under", "-dash", ":colon", "a".repeat(257)]) {
      expect(() =>
        raw
          .prepare(
            `INSERT INTO protected_session_homes
             (command_id, origin_command_id, checkpoint_command_id, slot, runner_digest, workspace_digest, home_digest)
             VALUES (?, ?, NULL, ?, ?, ?, ?)`,
          )
          .run(commandId, commandId, badHomeSlot, "a".repeat(64), "b".repeat(64), "c".repeat(64)),
      ).toThrow(/CHECK constraint/iu);
    }
    raw.exec("DROP TRIGGER protected_session_home_slot_guard;");
    for (const badScopeSlot of [".dot", "_under", "-dash", ":colon", "a".repeat(257)]) {
      expect(() =>
        raw
          .prepare(
            `UPDATE isolation_process_scopes SET acp_slot=? WHERE execution_id=?`,
          )
          .run(badScopeSlot, executionId),
      ).toThrow(/CHECK constraint/iu);
    }
    // Restore dropped triggers via openHostState or verify before closing; reopen check is not needed on this disposable DB.
    // Re-create triggers cleanly before calling state.protectedSessionHomes.retain:
    raw.exec(`
      CREATE TRIGGER protected_session_home_slot_guard BEFORE UPDATE OF acp_slot ON isolation_process_scopes
        WHEN NEW.acp_slot IS NOT OLD.acp_slot
        BEGIN SELECT RAISE(ABORT,'Protected ACP slot is immutable'); END;
    `);
    // Note: retain() does not rely on insert_guard, and we verify retain() with maxSlot (256 chars + ':') right below.

    state.protectedSessionHomes.retain(
      {
        owner: {
          kind: "acp_session",
          commandId,
          runId: "run-isolation",
          assignmentId,
          assignmentEpoch: 3,
          slot: maxSlot,
        },
        target: {
          hostKey: state.hostKey,
          storeId: state.storeId,
          bootId: state.bootId,
          capabilityDigest: proof.capabilityDigest,
          workspace: { id: workspaceId, generation: 1 },
        },
        policyDigest: proof.policyDigest,
        authorityDigest: base.authorityDigest,
        runnerDigest: "e".repeat(64),
      },
      {
        originCommandId: commandId,
        acpSessionId: null,
        checkpointCommandId: null,
        homeDigest: "f".repeat(64),
      },
    );
    expect(state.protectedSessionHomes.readBinding(commandId)).toEqual({
      slot: maxSlot,
      hostSessionId: null,
    });

    const runPlan = raw
      .prepare(
        "EXPLAIN QUERY PLAN SELECT 1 FROM isolation_process_scopes WHERE phase<>'retired' AND run_id=?",
      )
      .all() as Array<{ detail: string }>;
    const wsPlan = raw
      .prepare(
        "EXPLAIN QUERY PLAN SELECT 1 FROM isolation_process_scopes WHERE phase<>'retired' AND workspace_handle=?",
      )
      .all() as Array<{ detail: string }>;

    expect(runPlan.some((row) => row.detail.includes("isolation_scope_active_run_idx"))).toBe(true);
    expect(wsPlan.some((row) => row.detail.includes("isolation_scope_active_workspace_idx"))).toBe(true);
  } finally {
    state.close();
  }
});

it("wraps isolation-mcp-facade-store mutations in BEGIN IMMEDIATE transactions and preserves owner_conflict on parent hold", () => {
  const root = fixtureRoot();
  const file = join(root, HOST_STATE_FILE);
  const host = openHostState({ stateDir: root, now: () => new Date(stamp) });
  const child = {
    parentExecutionId: executionId,
    executionId: "52eb2cf1-2301-4d31-b286-374809bd8639",
    authorityDigest: "d".repeat(64),
    hostSessionId: "62eb2cf1-2301-4d31-b286-374809bd8639",
    expiresAt: "2026-12-21T12:01:00.000Z",
  } as const;

  try {
    host.setFence("run-isolation", assignmentId, 3);
    host.insertWorkspace(workspace(root));
    host.putReceipt(
      receipt(host, "session.create"),
      { kind: "producer", outputBindingCount: 0 },
      reservation(root, "acp_session"),
      child,
    );

    // Verify BEGIN IMMEDIATE lock contention fails atomically before any update.
    using lockHolder = new DatabaseSync(file);

    lockHolder.exec("BEGIN IMMEDIATE");
    try {
      expect(() =>
        host.isolationMcpFacades.register({
          parentExecutionId: child.parentExecutionId,
          executionId: child.executionId,
          authorityDigest: child.authorityDigest,
          workerPid: 304,
          witness: { driver: "darwin_seatbelt", scopeKey: "102", monitorPid: 303 },
        }),
      ).toThrow(/database is locked/iu);
      expect(host.isolationMcpFacades.get(executionId)?.phase).toBe("pending");
    } finally {
      if (lockHolder.isTransaction) lockHolder.exec("ROLLBACK");
    }

    // Verify mid-transaction trigger fault rolls back hold() cleanly.
    using faultDb = new DatabaseSync(file);

    faultDb.exec(`
      CREATE TRIGGER test_facade_hold_fault AFTER UPDATE ON isolation_process_scopes
      WHEN NEW.phase='held' AND NEW.hold_reason='scope_unverified'
      BEGIN SELECT RAISE(ABORT, 'injected mid-tx fault'); END;
    `);
    try {
      expect(() =>
        host.isolationMcpFacades.hold({
          parentExecutionId: child.parentExecutionId,
          executionId: child.executionId,
          authorityDigest: child.authorityDigest,
        }),
      ).toThrow(/injected mid-tx fault/u);
      expect(host.isolationMcpFacades.get(executionId)?.phase).toBe("pending");
      expect(host.isolation.get(executionId)?.phase).toBe("pending");
    } finally {
      faultDb.exec("DROP TRIGGER test_facade_hold_fault");
    }

    // Verify owner_conflict on parent is preserved when facade enters held.
    host.isolation.hold({
      ...proof,
      reason: "owner_conflict",
      nextRetryAt: stamp,
    });
    expect(host.isolation.get(executionId)).toMatchObject({
      phase: "held",
      hold_reason: "owner_conflict",
    });
    host.isolationMcpFacades.hold({
      parentExecutionId: child.parentExecutionId,
      executionId: child.executionId,
      authorityDigest: child.authorityDigest,
    });
    expect(host.isolationMcpFacades.get(executionId)?.phase).toBe("held");
    expect(host.isolation.get(executionId)).toMatchObject({
      phase: "held",
      hold_reason: "owner_conflict",
    });
  } finally {
    host.close();
  }
});

it("upgrades a pre-fix v34 store without STRICT, partial indexes, or 256-char ':' slots while preserving populated rows", () => {
  const tempRoot = fixtureRoot();
  const tempFile = join(tempRoot, HOST_STATE_FILE);
  const child = {
    parentExecutionId: executionId,
    executionId: "52eb2cf1-2301-4d31-b286-374809bd8639",
    authorityDigest: "d".repeat(64),
    hostSessionId: "62eb2cf1-2301-4d31-b286-374809bd8639",
    expiresAt: "2026-12-21T12:01:00.000Z",
  } as const;
  const seeded = openHostState({ stateDir: tempRoot, now: () => new Date(stamp) });
  try {
    seeded.setFence("run-isolation", assignmentId, 3);
    seeded.insertWorkspace(workspace(tempRoot));
    seeded.putReceipt(
      receipt(seeded, "session.create"),
      { kind: "producer", outputBindingCount: 0 },
      {
        ...reservation(tempRoot, "acp_session"),
        owner: {
          kind: "acp_session",
          commandId,
          runId: "run-isolation",
          assignmentId,
          epoch: 3,
          slot: "default",
        },
      },
      child,
    );
  } finally {
    seeded.close();
  }

  using legacy = new DatabaseSync(tempFile);
  const scopeSql = (
    legacy
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name='isolation_process_scopes'",
      )
      .get() as { sql: string }
  ).sql.replace(
    /CHECK \(acp_slot IS NULL OR \(owner_kind='acp_session' AND [^)]+\)\)/u,
    "CHECK (acp_slot IS NULL OR (owner_kind='acp_session' AND length(acp_slot) BETWEEN 1 AND 128 AND acp_slot NOT IN ('.','..') AND acp_slot NOT GLOB '*[^A-Za-z0-9._-]*'))",
  );
  const homeSql = (
    legacy
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name='protected_session_homes'",
      )
      .get() as { sql: string }
  ).sql
    .replace(/\)\s*STRICT\s*$/iu, ")")
    .replace(
      "CHECK (length(slot) BETWEEN 1 AND 256 AND substr(slot, 1, 1) GLOB '[A-Za-z0-9]' AND slot NOT GLOB '*[^A-Za-z0-9._:-]*')",
      "CHECK (length(slot) BETWEEN 1 AND 128)",
    );
  const facadeSql = (
    legacy
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name='isolation_mcp_facades'",
      )
      .get() as { sql: string }
  ).sql;
  const triggers = legacy
    .prepare(
      `SELECT name, sql FROM sqlite_schema WHERE type='trigger'
       AND (name GLOB 'isolation_scope_*' OR name GLOB 'protected_session_home_*' OR name GLOB 'isolation_mcp_facade_*')`,
    )
    .all() as Array<{ name: string; sql: string }>;

  legacy.exec("PRAGMA foreign_keys = OFF;");
  legacy.exec("BEGIN IMMEDIATE;");
  legacy.exec(`
    CREATE TEMP TABLE _bak_scopes AS SELECT * FROM isolation_process_scopes;
    CREATE TEMP TABLE _bak_homes AS SELECT * FROM protected_session_homes;
    CREATE TEMP TABLE _bak_facades AS SELECT * FROM isolation_mcp_facades;
  `);
  for (const { name } of triggers) {
    legacy.exec(`DROP TRIGGER ${name};`);
  }
  legacy.exec(`
    DROP TABLE isolation_mcp_facades;
    DROP TABLE protected_session_homes;
    DROP TABLE isolation_process_scopes;
  `);
  legacy.exec(scopeSql);
  legacy.exec(homeSql);
  legacy.exec(facadeSql);
  legacy.exec(`
    INSERT INTO isolation_process_scopes SELECT * FROM _bak_scopes;
    INSERT INTO protected_session_homes SELECT * FROM _bak_homes;
    INSERT INTO isolation_mcp_facades SELECT * FROM _bak_facades;
    DROP TABLE _bak_facades;
    DROP TABLE _bak_homes;
    DROP TABLE _bak_scopes;
    CREATE UNIQUE INDEX isolation_active_native_scope_uq
      ON isolation_process_scopes(store_id,os_boot_identity,pid_namespace,driver,native_scope_key)
      WHERE phase <> 'retired' AND native_scope_key IS NOT NULL;
    CREATE INDEX isolation_scope_recovery_idx
      ON isolation_process_scopes(store_id,next_retry_at,execution_id)
      WHERE phase <> 'retired' AND next_retry_at IS NOT NULL;
    CREATE INDEX isolation_scope_workspace_hold_idx
      ON isolation_process_scopes(store_id,physical_key,physical_generation)
      WHERE phase <> 'retired' AND physical_key IS NOT NULL;
    CREATE INDEX isolation_mcp_facade_live_native_idx
      ON isolation_mcp_facades(native_scope_key)
      WHERE phase<>'retired' AND native_scope_key IS NOT NULL;
  `);
  for (const { name, sql } of triggers) {
    if (name === "isolation_mcp_facade_hold_parent") {
      legacy.exec(
        sql.replace(
          "COALESCE(hold_reason,'scope_unverified')",
          "'scope_unverified'",
        ),
      );
    } else {
      legacy.exec(sql);
    }
  }
  legacy.exec("COMMIT;");
  legacy.exec("PRAGMA foreign_keys = ON;");
  legacy.close();

  const upgraded = openHostState({ stateDir: tempRoot, now: () => new Date(stamp) });

  try {
    expect(upgraded.isolation.get(executionId)).toMatchObject({
      acp_slot: "default",
      phase: "pending",
    });
    expect(upgraded.isolationMcpFacades.get(executionId)).toMatchObject({
      execution_id: child.executionId,
      phase: "pending",
    });
    using verifyDb = new DatabaseSync(tempFile, { readOnly: true });

    expect(
      verifyDb
        .prepare("SELECT strict FROM pragma_table_list WHERE name='protected_session_homes'")
        .get(),
    ).toEqual({ strict: 1 });
    expect(
      verifyDb
        .prepare(
          "SELECT name FROM pragma_index_list('isolation_process_scopes') WHERE name IN ('isolation_scope_active_run_idx','isolation_scope_active_workspace_idx') ORDER BY name",
        )
        .all(),
    ).toEqual([
      { name: "isolation_scope_active_run_idx" },
      { name: "isolation_scope_active_workspace_idx" },
    ]);
    expect(verifyDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    upgraded.close();
  }
});
