import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { expect, it } from "vitest";

import { projectMcpProbeDigest } from "../../../runtime/execution-host-project-operation";
import {
  HOST_STATE_FILE,
  HOST_STATE_SCHEMA_VERSION,
  openHostState,
  type CommandReceiptRow,
} from "../host-state";

import {
  removeIsolationMcpFacadeSchema,
  removeIsolationStoreSchema,
  removeProtectedSessionHomeSchema,
} from "./_fixtures/legacy-host-state";

const stamp = "2026-12-21T12:00:00.000Z";
const digest = "a".repeat(64);

it.each([31, 32, 33] as const)(
  "retains legacy control, integrity and process ownership through a rejected and retried SQLite v%i upgrade",
  async (version) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "maister-retained-upgrade-")),
    );

    try {
      const stateDir = join(root, "state");
      const file = join(stateDir, HOST_STATE_FILE);
      const workspace = await mkdtemp(join(root, "workspace-"));
      const runId = "legacy-operational-run";
      const assignmentId = randomUUID();
      const hostSessionId = randomUUID();
      const commandId = randomUUID();
      const workspaceId = "ws_" + "b".repeat(32);
      const companyId = "company-fixture";
      const binding = {
        companyId,
        action: "install",
        grantRevision: 4,
        bindingDigest: digest,
      } as const;

      async function seed() {
        const initial = openHostState({ stateDir, now: () => new Date(stamp) });

        try {
          const command: CommandReceiptRow = {
            commandId,
            runId,
            assignmentId,
            epoch: 3,
            kind: "session.create",
            hostKey: initial.hostKey,
            hostSessionId: null,
            phase: "accepted",
            requestDigest: digest,
            eventId: null,
            httpStatus: 202,
            body: {},
            receivedAt: stamp,
            completedAt: null,
          };

          initial.setFence(runId, assignmentId, 3);
          initial.insertWorkspace({
            id: workspaceId,
            runId,
            projectSlug: "operational-fixture",
            kind: "directory",
            path: workspace,
            realPath: workspace,
            repoPath: null,
            runDir: root,
            adoptedAt: stamp,
            releasedAt: null,
            contextMounts: null,
          });
          initial.reserveProducerReceipt(command, 0);
          initial.registerSessionProcess({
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
          expect(initial.applyCompanyBinding(binding)).toBe("applied");
          initial.applyProjectBinding({
            kind: "install",
            projectId: "operational-fixture",
            repositoryId: "operational-fixture",
            sourceRevision: "2",
            revision: "1",
            digest,
            locator: "https://git.example.test/operational-fixture.git",
            ref: "refs/heads/main",
          });

          const operationId = randomUUID();
          const unsigned = {
            operationId,
            hostId: "selected-host",
            storeId: initial.storeId,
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
            projection: {
              objectId: operationId,
              sha256: digest,
              byteLength: 1,
            },
          } as const;
          const operation = {
            ...unsigned,
            requestDigest: projectMcpProbeDigest(unsigned),
          };

          expect(
            initial.projectOperations.acceptMcpProbe(operation),
          ).toBeNull();

          const saved = await initial.operationalIntegrity.saveSnapshot({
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
                {
                  path: "hello.txt",
                  type: "file",
                  sha256: digest,
                  mode: 0o644,
                },
              ],
            },
            materializationDigest: null,
            contextVectorDigest: null,
          });
          const captureId = randomUUID();

          initial.operationalIntegrity.recordCommand({
            commandId: captureId,
            workspaceId,
            stage: "capture",
            verifyPhase: null,
            attempt: 1,
            verdict: "clean",
            receiptDigest: digest,
            snapshotId: saved.id,
          });

          return {
            hostKey: initial.hostKey,
            storeId: initial.storeId,
            bootId: initial.bootId,
            command: initial.getReceipt(commandId),
            processes: initial.pendingSessionProcesses(),
            company: initial.getActiveCompanyBinding(companyId),
            operation,
            operationReceipt: initial.projectOperations.lookup(operation),
            saved,
            captureId,
            observation: initial.operationalIntegrity.getCommand(captureId),
          };
        } finally {
          initial.close();
        }
      }

      const seeded = await seed();
      const blob = join(
        stateDir,
        "operational-integrity",
        seeded.saved.blobRelPath,
      );
      const blobBytes = await readFile(blob);

      expect(seeded.processes).toMatchObject([
        { commandId, hostSessionId, phase: "registered", processGroup: 1901 },
      ]);
      expect(seeded.operationReceipt?.phase).toBe("accepted");
      expect(seeded.company?.revision).toBe(4);
      expect(seeded.observation).toMatchObject({
        commandId: seeded.captureId,
        stage: "capture",
        verdict: "clean",
        snapshotId: seeded.saved.id,
      });
      {
        using raw = new DatabaseSync(file);

        // Keep the v31 records intact while removing only the newer, empty sidecars.
        switch (version) {
          case 31:
            removeIsolationStoreSchema(raw);
            break;
          case 32:
            removeProtectedSessionHomeSchema(raw);
            break;
          case 33:
            removeIsolationMcpFacadeSchema(raw);
            break;
        }
        raw.exec(`
          PRAGMA user_version=${version};
          PRAGMA foreign_keys=OFF;
          INSERT INTO workspace_wait_witnesses(wait_id,workspace_id,run_id,assignment_id,generation,head_sha)
          VALUES ('orphan','missing-workspace','missing-run','missing-assignment',1,'head');
        `);
      }
      const rejectedImage = await readFile(file);

      expect(() => openHostState({ stateDir })).toThrow(/host state/iu);
      expect(await readFile(file)).toEqual(rejectedImage);
      expect(await readFile(blob)).toEqual(blobBytes);

      {
        using raw = new DatabaseSync(file);

        expect(raw.prepare("PRAGMA user_version").get()).toEqual({
          user_version: version,
        });
        raw.exec("DELETE FROM workspace_wait_witnesses WHERE wait_id='orphan'");
      }
      let lastBootId = seeded.bootId;

      for (let reopen = 0; reopen < 2; reopen++) {
        const current = openHostState({ stateDir, now: () => new Date(stamp) });

        try {
          expect(current.hostKey).toBe(seeded.hostKey);
          expect(current.storeId).toBe(seeded.storeId);
          expect(current.bootId).not.toBe(lastBootId);
          lastBootId = current.bootId;
          expect(current.getReceipt(commandId)).toEqual(seeded.command);
          expect(current.pendingSessionProcesses()).toEqual(seeded.processes);
          expect(current.projectOperations.lookup(seeded.operation)).toEqual(
            seeded.operationReceipt,
          );
          expect(
            current.projectOperations.acceptMcpProbe(seeded.operation),
          ).toEqual(seeded.operationReceipt);
          expect(current.getActiveCompanyBinding(companyId)).toEqual(
            seeded.company,
          );
          expect(current.applyCompanyBinding(binding)).toBe("replayed");
          expect(
            current.applyCompanyBinding({ ...binding, grantRevision: 3 }),
          ).toBe("stale");
          expect(current.isolation.getCommand(commandId)).toBeNull();
          expect(
            current.isolation.hasOperationHold(seeded.operation.operationId),
          ).toBe(false);
          expect(
            current.operationalIntegrity.getCommand(seeded.captureId),
          ).toEqual(seeded.observation);
          expect(
            await current.operationalIntegrity.loadSnapshotById(
              seeded.saved.id,
            ),
          ).toMatchObject({ ok: true });
          expect(await readFile(blob)).toEqual(blobBytes);
        } finally {
          current.close();
        }
      }
      using currentSchema = new DatabaseSync(file, { readOnly: true });

      expect(currentSchema.prepare("PRAGMA user_version").get()).toEqual({
        user_version: HOST_STATE_SCHEMA_VERSION,
      });
      expect(currentSchema.prepare("PRAGMA foreign_key_check").all()).toEqual(
        [],
      );
      expect(
        currentSchema
          .prepare("SELECT count(*) AS count FROM isolation_process_scopes")
          .get(),
      ).toEqual({ count: 0 });
      expect(
        currentSchema
          .prepare("SELECT count(*) AS count FROM protected_session_homes")
          .get(),
      ).toEqual({ count: 0 });
      expect(
        currentSchema
          .prepare("SELECT count(*) AS count FROM isolation_mcp_facades")
          .get(),
      ).toEqual({ count: 0 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
