import type { ProjectMcpProbe } from "../../../runtime/execution-host-project-operation";
import type { HostState } from "../../src/host-state";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

type Witness = Readonly<{
  runId: string;
  workspaceId: string;
  commandId: string;
  companyId: string;
  operation: ProjectMcpProbe;
  captureId: string;
}>;

type Evidence = Readonly<{
  witness: Witness;
  view: unknown;
  bootId: string;
  snapshotId: string;
  blobPath: string;
  blobBase64: string;
}>;

const [phase, checkout, fixture] = process.argv.slice(2);
const stamp = "2026-12-21T12:00:00.000Z";
const digest = "a".repeat(64);

assert.ok(checkout && fixture);
const { HOST_STATE_FILE, HOST_STATE_SCHEMA_VERSION, openHostState } =
  (await import(
    pathToFileURL(join(checkout, "supervisor/src/host-state.ts")).href
  )) as typeof import("../../src/host-state");
const stateDir = join(fixture, "state");
const runDir = join(fixture, "run");
const databasePath = join(stateDir, HOST_STATE_FILE);
const evidencePath = join(fixture, "predecessor-evidence.json");
const candidateBootPath = join(fixture, "candidate-boot");
const reservationPath = join(fixture, "candidate-reservation.json");
const options = { stateDir, now: () => new Date(stamp) };
const sidecars = [
  "isolation_mcp_facades",
  "isolation_process_scopes",
  "protected_session_homes",
] as const;

function checkClosedDatabase(version: 31 | 34, pendingReservations = 0): void {
  using db = new DatabaseSync(databasePath);

  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, version);
  assert.deepEqual(
    db
      .prepare("PRAGMA integrity_check")
      .all()
      .map((row) => row.integrity_check),
    ["ok"],
  );
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  const present = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN (?, ?, ?) ORDER BY name",
    )
    .all(...sidecars)
    .map((row) => row.name);

  assert.deepEqual(present, version === 31 ? [] : [...sidecars]);
  if (version === 34) {
    for (const table of sidecars)
      assert.equal(
        db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count,
        table === "isolation_process_scopes" ? pendingReservations : 0,
      );
  }
  assert.equal(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy, 0);
}

function readEvidence(
  state: HostState,
  witness: Witness,
): Record<string, unknown> {
  const streamId = state.getRuntimeEventStreamId();

  return {
    hostKey: state.hostKey,
    storeId: state.storeId,
    fence: state.getFence(witness.runId),
    workspace: state.getWorkspace(witness.workspaceId),
    command: state.getReceipt(witness.commandId),
    pendingProcesses: state.pendingSessionProcesses(),
    company: state.getActiveCompanyBinding(witness.companyId),
    projectLocator: state.getProjectRepository("operational-fixture"),
    projectRevision: state.getProjectRepositoryRevision("operational-fixture"),
    operationReceipt: state.projectOperations.lookup(witness.operation),
    integrityObservation: state.operationalIntegrity.getCommand(
      witness.captureId,
    ),
    streamId,
    outbox: state.runtimeEventsAfter(streamId, null),
    pruneState: state.runtimeEventPruneState(),
  };
}

async function seed(): Promise<void> {
  assert.equal(HOST_STATE_SCHEMA_VERSION, 31);
  const { projectMcpProbeDigest } = (await import(
    pathToFileURL(join(checkout, "runtime/execution-host-project-operation.ts"))
      .href
  )) as typeof import("../../../runtime/execution-host-project-operation");
  const workspace = join(fixture, "workspace");

  await Promise.all(
    [stateDir, runDir, workspace].map((directory) =>
      mkdir(directory, { mode: 0o700 }),
    ),
  );
  await writeFile(
    join(runDir, "retained-output.log"),
    "retained local run evidence\n",
  );
  const state = openHostState(options);

  try {
    const runId = "operational-fixture";
    const assignmentId = randomUUID();
    const hostSessionId = randomUUID();
    const commandId = randomUUID();
    const workspaceId = "ws_" + "b".repeat(32);
    const companyId = "company-fixture";

    state.setFence(runId, assignmentId, 3);
    state.insertWorkspace({
      id: workspaceId,
      runId,
      projectSlug: "operational-fixture",
      kind: "directory",
      path: workspace,
      realPath: workspace,
      repoPath: null,
      runDir,
      adoptedAt: stamp,
      releasedAt: null,
      contextMounts: null,
    });
    state.reserveProducerReceipt(
      {
        commandId,
        runId,
        assignmentId,
        epoch: 3,
        kind: "session.create",
        hostKey: state.hostKey,
        hostSessionId: null,
        phase: "accepted",
        requestDigest: digest,
        eventId: null,
        httpStatus: 202,
        body: {},
        receivedAt: stamp,
        completedAt: null,
      },
      0,
    );
    // The store is disposable; no synthetic process is started or passed to recovery.
    state.registerSessionProcess({
      commandId,
      runId,
      assignmentId,
      epoch: 3,
      hostSessionId,
      processGroup: 1901,
      ...(process.platform === "win32"
        ? { processOwnerToken: "c".repeat(32) }
        : {}),
    });
    assert.equal(
      state.applyCompanyBinding({
        companyId,
        action: "install",
        grantRevision: 4,
        bindingDigest: digest,
      }),
      "applied",
    );
    assert.equal(
      state.applyProjectBinding({
        kind: "install",
        projectId: "operational-fixture",
        repositoryId: "operational-fixture",
        sourceRevision: "2",
        revision: "1",
        digest,
        locator: "https://git.example.test/operational-fixture.git",
        ref: "refs/heads/main",
      }),
      "applied",
    );
    const operationId = randomUUID();
    const unsigned = {
      operationId,
      hostId: "selected-host",
      storeId: state.storeId,
      authorityDigest: digest,
      deadline: "2026-12-21T12:10:00.000Z",
      projectId: "operational-fixture",
      sourceRevision: "2",
      grantRevision: "1",
      runnerId: "runner",
      runnerRevision: digest,
      approvedProfile: digest,
      bindingId: "binding",
      serverId: "probe",
      transport: "stdio",
      projection: { objectId: operationId, sha256: digest, byteLength: 1 },
    } as const;
    const operation: ProjectMcpProbe = {
      ...unsigned,
      requestDigest: projectMcpProbeDigest(unsigned),
    };

    assert.equal(state.projectOperations.acceptMcpProbe(operation), null);
    const saved = await state.operationalIntegrity.saveSnapshot({
      workspaceId,
      workspaceGeneration: 1,
      resourceRole: "primary",
      resourceOrdinal: 0,
      generation: 0,
      baseline: {
        version: 3,
        generation: 0,
        resourceKind: "plain_directory",
        capturedAt: stamp,
        head: null,
        branch: null,
        indexDigest: null,
        indexContentDigest: null,
        historyDigest: null,
        gitIdentity: null,
        gitConfigDigest: null,
        refs: [],
        platform: [],
        source: [
          { path: "hello.txt", type: "file", sha256: digest, mode: 0o644 },
        ],
      },
      materializationDigest: null,
      contextVectorDigest: null,
    });
    const captureId = randomUUID();

    state.operationalIntegrity.recordCommand({
      commandId: captureId,
      workspaceId,
      stage: "capture",
      verifyPhase: null,
      attempt: 1,
      verdict: "clean",
      receiptDigest: digest,
      snapshotId: saved.id,
    });
    const appendLine = (line: string) =>
      state.appendRuntimeEvent({
        draft: {
          runId,
          assignmentId,
          assignmentEpoch: 3,
          hostSessionId,
          eventType: "session.line",
          occurredAt: stamp,
          payload: { line },
        },
      });
    const first = appendLine("already acknowledged");
    const second = appendLine("still pending");

    assert.equal(
      state.ackRuntimeEvents(first.streamId, first.sequence),
      first.sequence,
    );
    assert.deepEqual(
      state
        .pendingRuntimeEvents(first.streamId)
        .map(({ sequence }) => sequence),
      [second.sequence],
    );

    const witness: Witness = {
      runId,
      workspaceId,
      commandId,
      companyId,
      operation,
      captureId,
    };
    const evidence: Evidence = {
      witness,
      view: readEvidence(state, witness),
      bootId: state.bootId,
      snapshotId: saved.id,
      blobPath: saved.blobRelPath,
      blobBase64: (
        await readFile(
          join(stateDir, "operational-integrity", saved.blobRelPath),
        )
      ).toString("base64"),
    };

    await writeFile(evidencePath, JSON.stringify(evidence));
  } finally {
    state.close();
  }
  checkClosedDatabase(31);
  process.stdout.write(
    "v31 predecessor seeded with receipts, a process obligation, V3 evidence, company binding and outbox cursor\n",
  );
}

function readPendingReservation(
  state: HostState,
  commandId: string,
  physicalKey: string,
) {
  const scope = state.isolation.getCommand(commandId);
  const receipt = state.getReceipt(commandId);

  assert.ok(scope);
  assert.equal(scope.phase, "pending");
  assert.equal(scope.native_scope_key, null);
  assert.equal(receipt?.phase, "accepted");
  assert.equal(state.isolation.hasCommandHold(commandId), true);
  assert.equal(state.isolation.hasWorkspaceHold(physicalKey), true);

  return { commandId, physicalKey, scope: { ...scope }, receipt };
}

function reserveWorkspace(
  state: HostState,
  runId: string,
  workspaceId: string,
  commandId: string,
  workspaceIsolationKey: (path: string) => string,
): { executionId: string; physicalKey: string } {
  const fence = state.getFence(runId);
  const workspace = state.getWorkspace(workspaceId);
  assert.ok(fence && workspace);
  const { assignmentId, epoch } = fence;
  const physicalKey = workspaceIsolationKey(workspace.realPath);
  const executionId = randomUUID();

  state.putReceipt(
    {
      commandId,
      runId,
      assignmentId,
      epoch,
      kind: "workspace.run",
      hostKey: state.hostKey,
      hostSessionId: null,
      phase: "accepted",
      requestDigest: digest,
      eventId: null,
      httpStatus: 202,
      body: { workspaceTarget: { kind: "workspace", handle: workspaceId, generation: 1 } },
      receivedAt: stamp,
      completedAt: null,
    },
    { kind: "new_work" },
    {
      executionId,
      owner: {
        kind: "workspace_command",
        commandId,
        runId,
        assignmentId,
        epoch,
      },
      workspace: { handle: workspaceId, generation: 1 },
      physical: { key: physicalKey, generation: 1 },
      driver:
        process.platform === "linux" ? "linux_bwrap" : "darwin_seatbelt",
      capabilityDigest: "b".repeat(64),
      authorityDigest: "c".repeat(64),
      policyDigest: "d".repeat(64),
      requestDigest: digest,
      nextRetryAt: stamp,
    },
  );
  return { executionId, physicalKey };
}

async function retainCandidateReservation(): Promise<void> {
  assert.equal(HOST_STATE_SCHEMA_VERSION, 34);
  const { workspaceIsolationKey } = (await import(
    pathToFileURL(join(checkout, "supervisor/src/isolation-store.ts")).href
  )) as typeof import("../../src/isolation-store");
  const { witness } = JSON.parse(
    await readFile(evidencePath, "utf8"),
  ) as Evidence;
  const state = openHostState(options);

  try {
    // The v31 process still owns its checkout. A new protected reservation
    // must neither displace that owner nor leave an accepted receipt behind.
    const blockedId = randomUUID();

    assert.throws(
      () => reserveWorkspace(state, witness.runId, witness.workspaceId, blockedId, workspaceIsolationKey),
      /already owns this physical workspace/u,
    );
    assert.equal(state.getReceipt(blockedId), null);
    assert.equal(state.isolation.getCommand(blockedId), null);

    const runId = randomUUID();
    const workspaceId = "ws_" + "e".repeat(32);
    const candidateRun = join(fixture, "candidate-run");
    const path = join(candidateRun, "workspace");

    await mkdir(path, { recursive: true });
    state.setFence(runId, randomUUID(), 1);
    state.insertWorkspace({
      id: workspaceId,
      runId,
      projectSlug: "operational-fixture",
      kind: "directory",
      path,
      realPath: path,
      repoPath: null,
      runDir: candidateRun,
      adoptedAt: stamp,
      releasedAt: null,
      contextMounts: null,
    });
    const commandId = randomUUID();
    const { executionId, physicalKey } = reserveWorkspace(
      state, runId, workspaceId, commandId, workspaceIsolationKey,
    );
    const retained = readPendingReservation(state, commandId, physicalKey);
    assert.equal(retained.scope.execution_id, executionId);
    await writeFile(reservationPath, JSON.stringify(retained), { flag: "wx" });
  } finally {
    state.close();
  }
  checkClosedDatabase(34, 1);
  process.stdout.write(
    "v34 candidate retained a pending native reservation with its workspace hold\n",
  );
}

async function openCandidate(oldBootId: string): Promise<void> {
  const reopening = phase === "reopen";
  assert.equal(HOST_STATE_SCHEMA_VERSION, 34);
  const evidence = JSON.parse(await readFile(evidencePath, "utf8")) as Evidence;
  const state = openHostState(options);

  try {
    assert.notEqual(state.bootId, oldBootId);
    assert.deepEqual(
      JSON.parse(JSON.stringify(readEvidence(state, evidence.witness))),
      evidence.view,
    );
    const operationReceipt = state.projectOperations.lookup(
      evidence.witness.operation,
    );

    assert.deepEqual(
      state.projectOperations.acceptMcpProbe(evidence.witness.operation),
      operationReceipt,
    );
    assert.deepEqual(
      state.projectOperations.lookup(evidence.witness.operation),
      operationReceipt,
    );
    assert.equal(state.isolation.getCommand(evidence.witness.commandId), null);
    assert.equal(
      state.isolation.hasOperationHold(evidence.witness.operation.operationId),
      false,
    );
    const snapshot = await state.operationalIntegrity.loadSnapshotById(
      evidence.snapshotId,
    );

    assert.equal(snapshot.ok, true);
    assert.equal(
      (
        await readFile(
          join(stateDir, "operational-integrity", evidence.blobPath),
        )
      ).toString("base64"),
      evidence.blobBase64,
    );
    if (reopening) {
      const retained = JSON.parse(
        await readFile(reservationPath, "utf8"),
      ) as ReturnType<typeof readPendingReservation>;
      assert.deepEqual(
        readPendingReservation(state, retained.commandId, retained.physicalKey),
        retained,
      );
    } else {
      await writeFile(candidateBootPath, state.bootId);
    }
  } finally {
    state.close();
  }
  checkClosedDatabase(34, reopening ? 1 : 0);
  process.stdout.write(
    reopening
      ? "v34 candidate reopens with predecessor evidence and the original pending reservation\n"
      : "v34 candidate preserves the predecessor evidence, and has no new isolation claims\n",
  );
}

if (phase === "seed") {
  await seed();
} else if (phase === "upgrade") {
  const { bootId } = JSON.parse(
    await readFile(evidencePath, "utf8"),
  ) as Evidence;

  await openCandidate(bootId);
} else if (phase === "reserve") {
  await retainCandidateReservation();
} else if (phase === "refuse") {
  assert.equal(HOST_STATE_SCHEMA_VERSION, 31);
  assert.throws(
    () => {
      const state = openHostState(options);

      state.close();
    },
    (error: unknown) =>
      error instanceof Error &&
      error.cause instanceof Error &&
      error.cause.message === "host state schema is newer than this supervisor",
  );
  process.stdout.write("v31 reader refused the newer store\n");
} else if (phase === "reopen") {
  await openCandidate(await readFile(candidateBootPath, "utf8"));
} else {
  throw new Error("Expected seed, upgrade, reserve, refuse, or reopen phase");
}
