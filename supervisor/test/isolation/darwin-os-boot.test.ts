import type { HostState } from "../../src/host-state";
import type { IsolationReservation } from "../../src/isolation-store";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { parseCommandReceiptV2 } from "../../../runtime/command-evidence";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { bootHost } from "../../src/__tests__/_fixtures/boot-host";
import { HOST_STATE_FILE, openHostState } from "../../src/host-state";
import {
  createIsolationStore,
  workspaceIsolationKey,
} from "../../src/isolation-store";
import { runtimeLimitsFromEnv } from "../../src/runtime-limits";
import { readHostProcessContext } from "../../src/session-process-context";
import { createSqliteStorage } from "../../src/sqlite-storage";

const driver = "darwin_seatbelt";
const namespace = "darwin";

function seedRegisteredScope(
  state: HostState,
  stateFile: string,
  checkout: string,
  osBootIdentity: string,
) {
  const commandId = randomUUID();
  const runId = randomUUID();
  const assignmentId = randomUUID();
  const hostSessionId = randomUUID();
  const workspaceId = `ws_${randomUUID().replaceAll("-", "")}`;
  const epoch = 1;
  const at = new Date().toISOString();
  const proof = {
    executionId: randomUUID(),
    capabilityDigest: "a".repeat(64),
    policyDigest: "b".repeat(64),
    requestDigest: workspaceEvidenceDigest({ commandId }),
  };
  const owner = {
    kind: "acp_session",
    commandId,
    runId,
    assignmentId,
    epoch,
    slot: "default",
  } as const;
  const physicalKey = workspaceIsolationKey(checkout);
  const reservation: IsolationReservation = {
    ...proof,
    owner,
    driver,
    authorityDigest: "c".repeat(64),
    workspace: { handle: workspaceId, generation: 1 },
    physical: { key: physicalKey, generation: 1 },
    nextRetryAt: at,
  };
  const witness = {
    driver,
    scopeKey: "123456",
    monitorPid: 2_147_483_646,
  } as const;

  state.setFence(runId, assignmentId, epoch);
  state.insertWorkspace({
    id: workspaceId,
    runId,
    projectSlug: "fixture",
    kind: "directory",
    path: checkout,
    realPath: checkout,
    repoPath: null,
    runDir: checkout,
    adoptedAt: at,
    releasedAt: null,
    contextMounts: null,
  });
  state.putReceipt(
    {
      commandId,
      runId,
      assignmentId,
      epoch,
      kind: "session.create",
      hostKey: state.hostKey,
      hostSessionId: null,
      requestDigest: proof.requestDigest,
      requestSchema: "maister.command.request.v2",
      requestVersion: 2,
      eventId: null,
      phase: "accepted",
      httpStatus: 202,
      body: { commandId, state: "accepted" },
      receivedAt: at,
      completedAt: null,
    },
    { kind: "producer", outputBindingCount: 0 },
  );

  // Seed historical state with the v33 writer and checks enabled. The boot
  // identity is a fixture input here. This never starts or signals a process.
  using db = new DatabaseSync(stateFile, { enableForeignKeyConstraints: true });
  const isolation = createIsolationStore({
    db,
    storage: createSqliteStorage({
      db,
      file: stateFile,
      limits: runtimeLimitsFromEnv(),
    }),
    hostKey: state.hostKey,
    storeId: state.storeId,
    bootId: state.bootId,
    osBootIdentity,
    pidNamespace: namespace,
    now: () => new Date(at),
  });

  db.exec("BEGIN IMMEDIATE");
  try {
    isolation.reserveInTransaction(reservation);
    db.prepare(
      `INSERT INTO session_process_obligations (
      command_id,run_id,assignment_id,epoch,host_session_id,process_group,
      phase,registered_at,os_boot_identity,pid_namespace
    ) VALUES (?,?,?,?,?,?,'registered',?,?,?)`,
    ).run(
      commandId,
      runId,
      assignmentId,
      epoch,
      hostSessionId,
      2_147_483_647,
      at,
      osBootIdentity,
      namespace,
    );
    isolation.registerInTransaction({ ...proof, witness }, commandId);
    db.exec("COMMIT");
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }

  return { proof, owner, physicalKey, witness };
}

function changeFixtureStoreId(stateFile: string): void {
  using db = new DatabaseSync(stateFile);

  db.prepare("UPDATE host_channel_state SET store_id=? WHERE id=1").run(
    randomUUID(),
  );
}

test("Darwin boot retirement requires an OS boot change under the original store", async () => {
  assert.equal(process.platform, "darwin");
  const current = readHostProcessContext();
  const modeledPriorBoot = randomUUID();
  const root = await realpath(await mkdtemp("/tmp/ms-os-boot."));
  const checkout = join(root, "workspace");

  assert.equal(current.pidNamespace, namespace);
  assert.notEqual(current.osBootIdentity, modeledPriorBoot);

  try {
    await mkdir(checkout);
    for (const originalOsBoot of [current.osBootIdentity, modeledPriorBoot]) {
      const stateDir = join(root, randomUUID());
      const stateFile = join(stateDir, HOST_STATE_FILE);
      const predecessor = openHostState({ stateDir });
      const identity = {
        hostKey: predecessor.hostKey,
        storeId: predecessor.storeId,
        bootId: predecessor.bootId,
      };
      const assignDir = join(checkout, randomUUID());

      let original: ReturnType<typeof seedRegisteredScope>;

      try {
        await mkdir(assignDir);
        original = seedRegisteredScope(
          predecessor,
          stateFile,
          assignDir,
          originalOsBoot,
        );
      } finally {
        predecessor.close();
      }

      const { proof, owner, physicalKey, witness } = original;
      const observation = {
        ...proof,
        kind: "os_boot_changed",
        observedOsBootIdentity: current.osBootIdentity,
        retirementDigest: workspaceEvidenceDigest({
          executionId: proof.executionId,
          ...identity,
          originalOsBoot,
          current,
        }),
      } as const;
      const foreignDir = join(root, "foreign");
      const foreignFile = join(foreignDir, HOST_STATE_FILE);

      if (originalOsBoot === modeledPriorBoot) {
        await mkdir(foreignDir);
        await copyFile(stateFile, foreignFile);
        changeFixtureStoreId(foreignFile);
      }
      const state = openHostState({ stateDir });

      try {
        assert.equal(state.hostKey, identity.hostKey);
        assert.equal(state.storeId, identity.storeId);
        assert.notEqual(state.bootId, identity.bootId);
        assert.equal(state.releaseSessionProcessesFromPriorBoot(), 0);
        assert.equal(state.isolation.hasWorkspaceHold(physicalKey), true);
        assert.equal(
          state.sessionProcessesForRun(owner.runId)[0]?.phase,
          "registered",
        );

        if (originalOsBoot === current.osBootIdentity) {
          assert.throws(
            () => state.isolation.retire(observation),
            /does not prove an OS reboot/u,
          );
          assert.equal(
            state.isolation.get(proof.executionId)?.phase,
            "registered",
          );
          continue;
        }

        assert.throws(
          () =>
            state.isolation.retire({
              ...observation,
              observedOsBootIdentity: state.bootId,
            }),
          /does not prove an OS reboot/u,
        );
        assert.throws(
          () =>
            state.isolation.retire({
              ...proof,
              kind: "scope_empty",
              nativeScopeKey: witness.scopeKey,
              retirementDigest: observation.retirementDigest,
            }),
          /does not match the original native owner/u,
        );

        const foreign = openHostState({ stateDir: foreignDir });

        try {
          assert.equal(foreign.hostKey, identity.hostKey);
          assert.notEqual(foreign.storeId, identity.storeId);
          assert.throws(
            () => foreign.isolation.retire(observation),
            /original physical owner/u,
          );
          assert.equal(
            foreign.sessionProcessesForRun(owner.runId)[0]?.phase,
            "registered",
          );
        } finally {
          foreign.close();
        }

        const host = await bootHost({
          hostState: state,
          runtimeRoot: root,
          spawnOverrides: {},
        });

        try {
          const read = async () => {
            const response = await host.app.inject({
              url: `/commands/${owner.commandId}`,
            });

            assert.equal(response.statusCode, 200, response.body);

            return parseCommandReceiptV2(response.json());
          };

          // R2-06: Startup automatically retires prior-OS-boot isolation scopes,
          // releases linked session process obligations and workspace holds,
          // and settles the interrupted create receipt without manual injection.
          const settled = state.isolation.get(proof.executionId);

          assert.ok(settled?.retired_at);
          assert.equal(settled.phase, "retired");
          assert.equal(settled.retirement_kind, "os_boot_changed");
          assert.equal(
            settled.retired_os_boot_identity,
            current.osBootIdentity,
          );
          assert.equal(state.isolation.hasWorkspaceHold(physicalKey), false);
          const [released] = state.sessionProcessesForRun(owner.runId);

          assert.equal(released.phase, "released");
          assert.equal(released.retiredAt, settled.retired_at);
          assert.equal(released.retiredOsBootIdentity, current.osBootIdentity);

          // Idempotent replay with the persisted proof succeeds; conflicting digest rejects.
          const settledObservation = {
            ...proof,
            kind: "os_boot_changed" as const,
            observedOsBootIdentity: current.osBootIdentity,
            retirementDigest: settled.retirement_digest!,
          };

          state.isolation.retire(settledObservation);
          assert.deepEqual(state.isolation.get(proof.executionId), settled);
          assert.throws(
            () =>
              state.isolation.retire({
                ...settledObservation,
                retirementDigest: "f".repeat(64),
              }),
            /differs from the original proof/u,
          );
          const receipt = await read();

          assert.equal(receipt.phase, "rejected");
          assert.equal(receipt.terminal?.status, "failed");
          assert.equal(receipt.isolationRetirement?.reason, "boot_changed");
          assert.equal(
            receipt.isolationRetirement.executionId,
            proof.executionId,
          );
          assert.equal(
            receipt.isolationRetirement.evidenceDigest,
            settled.retirement_digest,
          );
          assert.equal(
            receipt.isolationRetirement.target.bootId,
            identity.bootId,
          );
          assert.equal(
            receipt.isolationRetirement.target.storeId,
            identity.storeId,
          );
          assert.deepEqual(receipt.isolationRetirement.owner, {
            kind: owner.kind,
            commandId: owner.commandId,
            runId: owner.runId,
            assignmentId: owner.assignmentId,
            assignmentEpoch: owner.epoch,
            slot: owner.slot,
          });
          assert.ok(receipt.terminal);
          state.ackRuntimeEvents(
            receipt.terminal.streamId,
            receipt.terminal.sequence,
          );

          const compact = await host.app.inject({
            method: "POST",
            url: `/commands/${owner.commandId}/retirement`,
            payload: {
              expectedRequestSha256: proof.requestDigest,
              expectedPhase: "rejected",
              assignmentEpoch: owner.epoch,
            },
          });

          assert.equal(compact.statusCode, 200, compact.body);
          assert.equal(compact.json<{ compacted: boolean }>().compacted, true);
          assert.equal(
            state.isolation.get(proof.executionId)?.native_witness_json,
            null,
          );
          assert.deepEqual(
            (await read()).isolationRetirement,
            receipt.isolationRetirement,
          );
        } finally {
          await host.stop();
        }
      } finally {
        state.close();
      }
    }
  } finally {
    await rm(root, { recursive: true });
  }
});
