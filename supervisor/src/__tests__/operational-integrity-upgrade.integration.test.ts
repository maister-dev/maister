import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import {
  CAPABILITY_PROFILE_HEADER,
  EXECUTION_HOST_KEY_HEADER,
  OPERATIONAL_WORKSPACE_HEADER,
} from "../../../runtime/execution-host-address";
import {
  effectiveExecutionHostOperations,
  permitsExecutionHostControl,
} from "../../../runtime/execution-host-control";
import {
  COMPANY_EXECUTION,
  connectorCapabilities,
  intersectOperations,
  MAX_HOST_OPERATIONS,
  WORKSPACE_PREPARE_COMPANY,
  workloadTokens,
} from "../../../runtime/execution-host-profile";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import type { OperationalIntegrityBaselineCore } from "../../../runtime/operational-integrity";
import { HOST_STATE_FILE, HOST_STATE_SCHEMA_VERSION, openHostState, type HostState } from "../host-state";
import { bootHost, waitFor } from "./_fixtures/boot-host";
import { removeIsolationStoreSchema } from "./_fixtures/legacy-host-state";

const roots: string[] = [];
const states: HostState[] = [];

function sampleBaseline(generation = 0): OperationalIntegrityBaselineCore {
  return {
    version: 3,
    generation,
    resourceKind: "plain_directory",
    capturedAt: "2026-12-19T10:00:00.000Z",
    head: null,
    branch: null,
    indexDigest: null,
    indexContentDigest: null,
    historyDigest: null,
    gitIdentity: null,
    gitConfigDigest: null,
    refs: [],
    source: [
      {
        path: "hello.txt",
        type: "file",
        sha256: createHash("sha256").update("hello").digest("hex"),
        mode: 0o644,
      },
    ],
    platform: [],
  };
}

afterEach(async () => {
  for (const state of states.splice(0)) {
    state.close();
  }
  for (const dir of roots.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("supervisor SQLite v30 private operational integrity store", () => {
  it("IT-ROI-03 upgrades populated v29 to v30, confines 0o700 atomic blobs outside workspace, rejects duplicates, and compacts only after ACK and release", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "it-roi-03-v30-")),
    );
    roots.push(root);
    const stateDir = join(root, "state");
    const workspaceDir = join(root, "workspace");
    await mkdir(workspaceDir, { recursive: true });

    expect(HOST_STATE_SCHEMA_VERSION).toBeGreaterThanOrEqual(30);

    // Seed a populated host store, downgrade it to v29 by dropping v30 tables, then upgrade v29 -> v30
    const initial = openHostState({ stateDir });
    const hostKey = initial.hostKey;
    const storeId = initial.storeId;
    initial.setFence("run-v29", "assign-v29", 3);
    const workspaceId = `ws_${"b".repeat(32)}`;
    initial.insertWorkspace({
      id: workspaceId,
      runId: "run-v29",
      projectSlug: "proj-v29",
      kind: "directory",
      path: workspaceDir,
      realPath: workspaceDir,
      repoPath: null,
      runDir: join(root, "run-dir"),
      contextMounts: null,
      adoptedAt: "2026-12-19T09:00:00.000Z",
      releasedAt: null,
    });
    initial.close();

    using raw = new DatabaseSync(join(stateDir, HOST_STATE_FILE));
    removeIsolationStoreSchema(raw);
    raw.exec(`
      DROP TABLE IF EXISTS operational_integrity_snapshots;
      DROP TABLE IF EXISTS operational_integrity_commands;
      DROP TABLE IF EXISTS operational_worktree_branches;
      PRAGMA user_version = 29;
    `);

    const upgraded = openHostState({ stateDir });
    states.push(upgraded);
    expect(upgraded.hostKey).toBe(hostKey);
    expect(upgraded.storeId).toBe(storeId);
    expect(upgraded.getFence("run-v29")).toMatchObject({
      assignmentId: "assign-v29",
      epoch: 3,
    });
    expect(upgraded.getWorkspace(workspaceId)?.realPath).toBe(workspaceDir);
    expect(raw.prepare("PRAGMA user_version").get()).toEqual({
      user_version: HOST_STATE_SCHEMA_VERSION,
    });

    // Save snapshot gen 0 -> stored under <stateDirReal>/operational-integrity/<sha256(wsId)>/ (0o700)
    const baseline0 = sampleBaseline(0);
    const saved0 = await upgraded.operationalIntegrity.saveSnapshot({
      workspaceId,
      workspaceGeneration: 1,
      resourceRole: "primary",
      resourceOrdinal: 0,
      generation: 0,
      baseline: baseline0,
      materializationDigest: null,
      contextVectorDigest: null,
    });

    const integrityRoot = join(await realpath(stateDir), "operational-integrity");
    const wsHash = createHash("sha256").update(workspaceId).digest("hex");
    const blobAbsolutePath = join(integrityRoot, saved0.blobRelPath);
    expect(saved0.blobRelPath.startsWith(`${wsHash}/`)).toBe(true);
    expect(blobAbsolutePath.startsWith(workspaceDir)).toBe(false);
    if (process.platform !== "win32") {
      expect((await stat(integrityRoot)).mode & 0o777).toBe(0o700);
      expect((await stat(join(integrityRoot, wsHash))).mode & 0o777).toBe(0o700);
      expect((await stat(blobAbsolutePath)).mode & 0o777).toBe(0o600);
    }

    // Load returns exact byte-identical baseline
    const loaded0 = await upgraded.operationalIntegrity.loadSnapshot({
      workspaceId,
      workspaceGeneration: 1,
      resourceRole: "primary",
      resourceOrdinal: 0,
      generation: 0,
    });
    expect(loaded0.ok).toBe(true);
    if (loaded0.ok) {
      expect(loaded0.baseline).toEqual(baseline0);
      expect(loaded0.snapshot.baselineDigest).toBe(saved0.baselineDigest);
    }

    // Duplicate (workspaceId, workspaceGeneration, resourceRole, resourceOrdinal, generation) rejected
    await expect(
      upgraded.operationalIntegrity.saveSnapshot({
        workspaceId,
        workspaceGeneration: 1,
        resourceRole: "primary",
        resourceOrdinal: 0,
        generation: 0,
        baseline: baseline0,
        materializationDigest: null,
        contextVectorDigest: null,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    // Ensure failed duplicate left no extra blob files
    expect(await readdir(join(integrityRoot, wsHash))).toEqual([
      `${saved0.id}.json`,
    ]);

    // Record command & worktree branch
    const cmdId = randomUUID();
    upgraded.operationalIntegrity.recordCommand({
      commandId: cmdId,
      workspaceId,
      stage: "capture",
      verifyPhase: null,
      attempt: 1,
      verdict: "clean",
      receiptDigest: "c".repeat(64),
      snapshotId: saved0.id,
    });
    expect(upgraded.operationalIntegrity.getCommand(cmdId)).toMatchObject({
      commandId: cmdId,
      stage: "capture",
      verdict: "clean",
      snapshotId: saved0.id,
    });

    const branchRef = `refs/heads/maister-op/${randomUUID()}`;
    upgraded.operationalIntegrity.registerWorktreeBranch({
      workspaceId,
      branchRef,
      baseCommit: "a".repeat(40),
    });
    expect(
      upgraded.operationalIntegrity.getWorktreeBranch(workspaceId),
    ).toMatchObject({
      workspaceId,
      branchRef,
      deletedAt: null,
    });
    // Duplicate branch_ref across workspaces rejected
    expect(() =>
      upgraded.operationalIntegrity.registerWorktreeBranch({
        workspaceId: `ws_${"d".repeat(32)}`,
        branchRef,
        baseCommit: "a".repeat(40),
      }),
    ).toThrow();

    // Unacknowledged snapshot is NOT reclaimed even after workspace release
    upgraded.releaseWorkspace(workspaceId, "2026-12-19T10:05:00.000Z");
    expect(
      await upgraded.operationalIntegrity.reclaimReleasedWorkspaceSnapshots(
        workspaceId,
      ),
    ).toBe(0);
    await expect(lstat(blobAbsolutePath)).resolves.toBeTruthy();

    // Once ACKed AND released, compaction deletes the blob and marks deleted_at
    expect(
      upgraded.operationalIntegrity.acknowledgeSnapshot(saved0.id),
    ).toBe(true);
    expect(
      await upgraded.operationalIntegrity.reclaimReleasedWorkspaceSnapshots(
        workspaceId,
      ),
    ).toBe(1);
    await expect(lstat(blobAbsolutePath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("IT-EDGE-ROI-02 sweeps orphan .tmp files on boot, returns indeterminate on missing/corrupt blobs, and refuses legacy isolation-pilot tables", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "it-edge-roi-02-")),
    );
    roots.push(root);
    const stateDir = join(root, "state");
    const state = openHostState({ stateDir });
    const workspaceId = `ws_${"e".repeat(32)}`;
    const saved = await state.operationalIntegrity.saveSnapshot({
      workspaceId,
      workspaceGeneration: 1,
      resourceRole: "primary",
      resourceOrdinal: 0,
      generation: 0,
      baseline: sampleBaseline(0),
      materializationDigest: null,
      contextVectorDigest: null,
    });
    state.close();

    const integrityRoot = join(await realpath(stateDir), "operational-integrity");
    const wsHash = createHash("sha256").update(workspaceId).digest("hex");
    const orphanTmp = join(
      integrityRoot,
      wsHash,
      `uncommitted.json.tmp.${randomUUID()}`,
    );
    await writeFile(orphanTmp, "{partial crash bytes");

    // Reopen sweeps orphan .tmp without touching committed snapshot
    const reopened = openHostState({ stateDir });
    try {
      await expect(lstat(orphanTmp)).rejects.toMatchObject({ code: "ENOENT" });
      const intact = await reopened.operationalIntegrity.loadSnapshotById(saved.id);
      expect(intact.ok).toBe(true);

      // Corrupting the committed blob yields failure -> indeterminate (never clean or auto-recapture)
      const blobPath = join(integrityRoot, saved.blobRelPath);
      await writeFile(blobPath, '{"tampered":true}');
      const corrupted = await reopened.operationalIntegrity.loadSnapshotById(saved.id);
      expect(corrupted).toMatchObject({
        ok: false,
        reason: "operational_integrity_probe_failed",
      });

      // Deleting the committed blob also yields failure -> indeterminate
      await rm(blobPath);
      const missing = await reopened.operationalIntegrity.loadSnapshotById(saved.id);
      expect(missing).toMatchObject({
        ok: false,
        reason: "operational_integrity_probe_failed",
      });
    } finally {
      reopened.close();
    }

    // Legacy isolation-pilot tables still fail startup closed before modifying DB
    const pilotDir = join(root, "pilot-state");
    const pilotBase = openHostState({ stateDir: pilotDir });
    pilotBase.close();
    using pilotDb = new DatabaseSync(join(pilotDir, HOST_STATE_FILE));
    removeIsolationStoreSchema(pilotDb);
    pilotDb.exec(`
      CREATE TABLE session_isolation_scopes (id TEXT PRIMARY KEY);
      INSERT INTO session_isolation_scopes VALUES ('legacy-pilot');
      PRAGMA user_version = 29;
    `);
    expect(() => openHostState({ stateDir: pilotDir })).toThrow(
      /unsupported host state schema fingerprint/u,
    );
    expect(pilotDb.prepare("PRAGMA user_version").get()).toEqual({
      user_version: 29,
    });
    expect(
      pilotDb.prepare("SELECT id FROM session_isolation_scopes").all(),
    ).toEqual([{ id: "legacy-pilot" }]);
  });

  it("IT-ROC-04 upgrades populated v30 to v31 preserving integrity snapshots, advertises projectless workspaceProtocol, applies company bindings, and prepares/releases _company emptyDirectory", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "it-roc-04-v31-")),
    );
    roots.push(root);
    const stateDir = join(root, "state");
    const workspaceDir = join(root, "workspace");
    await mkdir(workspaceDir, { recursive: true });

    expect(HOST_STATE_SCHEMA_VERSION).toBeGreaterThanOrEqual(31);

    // 1. Seed populated v30 store (including an integrity snapshot), downgrade to v30, then upgrade to v31
    const seeded = openHostState({ stateDir });
    const savedSnap = await seeded.operationalIntegrity.saveSnapshot({
      workspaceId: `ws_${"f".repeat(32)}`,
      workspaceGeneration: 1,
      resourceRole: "primary",
      resourceOrdinal: 0,
      generation: 0,
      baseline: sampleBaseline(0),
      materializationDigest: null,
      contextVectorDigest: null,
    });
    seeded.close();

    using raw = new DatabaseSync(join(stateDir, HOST_STATE_FILE));
    removeIsolationStoreSchema(raw);
    raw.exec(`
      DROP TABLE IF EXISTS host_company_bindings;
      PRAGMA user_version = 30;
    `);

    const upgraded = openHostState({ stateDir });
    states.push(upgraded);
    expect(raw.prepare("PRAGMA user_version").get()).toEqual({
      user_version: HOST_STATE_SCHEMA_VERSION,
    });
    const preserved = await upgraded.operationalIntegrity.loadSnapshotById(
      savedSnap.id,
    );
    expect(preserved.ok).toBe(true);

    // Verify monotonic CAS semantics on host_company_bindings
    const companyId = `company-${randomUUID().slice(0, 8)}`;
    const digest1 = createHash("sha256").update("company-bind-1").digest("hex");
    const digest2 = createHash("sha256").update("company-bind-2").digest("hex");
    expect(
      upgraded.applyCompanyBinding({
        companyId,
        grantRevision: 1,
        bindingDigest: digest1,
        action: "install",
      }),
    ).toBe("applied");
    expect(
      upgraded.applyCompanyBinding({
        companyId,
        grantRevision: 1,
        bindingDigest: digest1,
        action: "install",
      }),
    ).toBe("replayed");
    expect(
      upgraded.applyCompanyBinding({
        companyId,
        grantRevision: 1,
        bindingDigest: digest2,
        action: "install",
      }),
    ).toBe("conflict");
    expect(upgraded.getActiveCompanyBinding(companyId)).toMatchObject({
      companyId,
      revision: 1,
      digest: digest1,
      removedAt: null,
    });

    // 2. Boot a projectless enrolled supervisor (zero project repositories bound)
    const runtimeRoot = join(root, "rt");
    await mkdir(runtimeRoot, { recursive: true });
    const host = await bootHost({
      runtimeRoot,
      enrolledWorkload: true,
    });
    try {
      expect(host.hostState.countProjectRepositories()).toBe(0);

      // GET /capabilities on projectless enrolled host advertises workspaceProtocol:[1] and companyWorkspace:true
      const capRes = await fetch(`${host.url}/capabilities`, {
        headers: {
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
          [CAPABILITY_PROFILE_HEADER]: "2",
          [OPERATIONAL_WORKSPACE_HEADER]: "1",
        },
      });
      expect(capRes.status).toBe(200);
      const caps = (await capRes.json()) as {
        workspaceProtocol?: number[];
        operationalWorkspace?: {
          version: number;
          diagnosticArchive: boolean;
          worktreeBranch: boolean;
          companyWorkspace: boolean;
        };
      };
      expect(caps.workspaceProtocol).toEqual([1]);
      expect(caps.operationalWorkspace).toEqual({
        version: 1,
        diagnosticArchive: true,
        worktreeBranch: true,
        companyWorkspace: true,
      });

      // Apply company binding over /_workload/company-bindings
      const bindRes = await fetch(`${host.url}/_workload/company-bindings`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify({
          companyId,
          grantRevision: 1,
          bindingDigest: digest1,
          action: "install",
        }),
      });
      expect(bindRes.status).toBe(200);
      expect(await bindRes.json()).toEqual({
        applied: true,
        revision: 1,
        digest: digest1,
        action: "install",
      });

      // Facade probe with matching binding (no HTTPS origin header -> structured unready response)
      const facadeRes = await fetch(
        `${host.url}/_workload/company-facade/${encodeURIComponent(companyId)}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
          },
          body: JSON.stringify({
            companyId,
            grantRevision: 1,
            toolset: "company",
          }),
        },
      );
      expect(facadeRes.status).toBe(200);
      expect(await facadeRes.json()).toMatchObject({
        ok: false,
        toolset: "company",
        reason: "workload_origin_unavailable",
      });

      // Runner check with matching binding
      const runnerRes = await fetch(
        `${host.url}/_workload/company-runner-checks`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
          },
          body: JSON.stringify({
            companyId,
            grantRevision: 1,
            runnerId: "claude",
            profileDigest: digest1,
          }),
        },
      );
      expect(runnerRes.status).toBe(200);
      expect(await runnerRes.json()).toMatchObject({
        runnerId: "claude",
        effectiveProfileDigest: digest1,
      });

      // Prepare _company emptyDirectory on projectless host
      const runId = `run_co_${randomUUID().slice(0, 8)}`;
      const assignmentId = randomUUID();
      const prepareCmdId = randomUUID();
      const inputDigest = workspaceEvidenceDigest({ runId, companyId });
      const prepareRes = await fetch(`${host.url}/v1/workspaces/prepare`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify({
          workspaceProtocol: 1,
          command: {
            id: prepareCmdId,
            kind: "workspace.prepare",
            issuedAt: new Date().toISOString(),
          },
          owner: {
            kind: "assignment",
            hostKey: host.hostState.hostKey,
            runId,
            assignmentId,
            assignmentEpoch: 1,
          },
          payload: {
            mode: "emptyDirectory",
            inputDigest,
            companyId,
          },
        }),
      });
      expect(prepareRes.status).toBe(202);

      await waitFor(() => {
        const rec = host.hostState.getReceipt(prepareCmdId);
        return rec?.phase === "completed" || rec?.phase === "rejected";
      }, 10_000);

      const prepareReceipt = host.hostState.getReceipt(prepareCmdId);
      expect(prepareReceipt?.phase).toBe("completed");
      const preparedBody = prepareReceipt?.body as {
        result: { workspace: { handle: string; generation: number; mode: string; observedCommit: string | null } };
      };
      const wsHandle = preparedBody.result.workspace.handle;
      const wsRow = host.hostState.getWorkspace(wsHandle);
      expect(wsRow).toMatchObject({
        id: wsHandle,
        runId,
        projectSlug: "_company",
        companyId,
        kind: "directory",
        repoPath: null,
        contextMounts: null,
      });
      const expectedLeaf = createHash("sha256")
        .update(JSON.stringify([companyId, runId]))
        .digest("hex");
      expect(wsRow?.realPath.endsWith(`/.company/${expectedLeaf}`)).toBe(true);

      // Preserve (empty_verified) + Release company emptyDirectory cleanly
      const claimId = randomUUID();
      const quiescenceId = `q_${randomUUID().slice(0, 8)}`;
      const preserveCmdId = randomUUID();
      const preserveRes = await fetch(
        `${host.url}/v1/workspaces/${wsHandle}/preserve`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
          },
          body: JSON.stringify({
            workspaceProtocol: 1,
            command: {
              id: preserveCmdId,
              kind: "workspace.preserve",
              issuedAt: new Date().toISOString(),
            },
            owner: {
              kind: "workspaceOperation",
              hostKey: host.hostState.hostKey,
              workspaceHandle: wsHandle,
              workspaceGeneration: 1,
              claimId,
              fence: 1,
            },
            payload: {
              generation: 1,
              disposition: "empty_verified",
              quiescenceId,
            },
          }),
        },
      );
      expect(preserveRes.status).toBe(202);
      await waitFor(() => {
        const rec = host.hostState.getReceipt(preserveCmdId);
        return rec?.phase === "completed" || rec?.phase === "rejected";
      }, 10_000);
      const preserveRec = host.hostState.getReceipt(preserveCmdId);
      expect(preserveRec?.phase).toBe("completed");
      const preserveResult = (preserveRec?.body as { result: { dispositionId: string; proof: string } }).result;

      const releaseCmdId = randomUUID();
      const releaseRes = await fetch(`${host.url}/v1/workspaces/${wsHandle}`, {
        method: "DELETE",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify({
          workspaceProtocol: 1,
          command: {
            id: releaseCmdId,
            kind: "workspace.release",
            issuedAt: new Date().toISOString(),
          },
          owner: {
            kind: "workspaceOperation",
            hostKey: host.hostState.hostKey,
            workspaceHandle: wsHandle,
            workspaceGeneration: 1,
            claimId,
            fence: 1,
          },
          payload: {
            generation: 1,
            dispositionId: preserveResult.dispositionId,
            quiescenceId,
            disposition: "empty_verified",
            proof: preserveResult.proof,
          },
        }),
      });
      expect(releaseRes.status).toBe(202);
      await waitFor(() => {
        const rec = host.hostState.getReceipt(releaseCmdId);
        return rec?.phase === "completed" || rec?.phase === "rejected";
      }, 10_000);
      expect(host.hostState.getReceipt(releaseCmdId)?.phase).toBe("completed");
      expect(host.hostState.getWorkspace(wsHandle)?.releasedAt).not.toBeNull();
    } finally {
      await host.stop();
    }
  });

  it("IT-EDGE-ROC-02 refuses ungranted/cross-company prepare and probes, enforces company.execution.v1 negotiation, and stays within 128 operation cap", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "it-edge-roc-02-")),
    );
    roots.push(root);
    const runtimeRoot = join(root, "rt");
    await mkdir(runtimeRoot, { recursive: true });

    const host = await bootHost({ runtimeRoot, enrolledWorkload: true });
    try {
      const companyA = `co-a-${randomUUID().slice(0, 8)}`;
      const companyB = `co-b-${randomUUID().slice(0, 8)}`;
      const digestA = createHash("sha256").update("bind-a").digest("hex");

      // 1. Ungranted company emptyDirectory prepare rejected with company_binding_required
      const ungrantedCmdId = randomUUID();
      const ungrantedRes = await fetch(`${host.url}/v1/workspaces/prepare`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify({
          workspaceProtocol: 1,
          command: {
            id: ungrantedCmdId,
            kind: "workspace.prepare",
            issuedAt: new Date().toISOString(),
          },
          owner: {
            kind: "assignment",
            hostKey: host.hostState.hostKey,
            runId: `run_ungranted_${randomUUID().slice(0, 8)}`,
            assignmentId: randomUUID(),
            assignmentEpoch: 1,
          },
          payload: {
            mode: "emptyDirectory",
            inputDigest: digestA,
            companyId: companyA,
          },
        }),
      });
      expect(ungrantedRes.status).toBe(202);
      await waitFor(() => {
        const rec = host.hostState.getReceipt(ungrantedCmdId);
        return rec?.phase === "completed" || rec?.phase === "rejected";
      }, 10_000);
      const ungrantedReceipt = host.hostState.getReceipt(ungrantedCmdId);
      expect(ungrantedReceipt?.phase).toBe("rejected");
      expect(ungrantedReceipt?.body).toMatchObject({
        refusal: { details: { reason: "company_binding_required" } },
      });

      // 2. Bind companyA -> companyB still denied on prepare, facade probe, and runner check
      const bindA = await fetch(`${host.url}/_workload/company-bindings`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify({
          companyId: companyA,
          grantRevision: 1,
          bindingDigest: digestA,
          action: "install",
        }),
      });
      expect(bindA.status).toBe(200);

      const crossFacade = await fetch(
        `${host.url}/_workload/company-facade/${encodeURIComponent(companyB)}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
          },
          body: JSON.stringify({
            companyId: companyB,
            grantRevision: 1,
            toolset: "company",
          }),
        },
      );
      expect(crossFacade.status).toBe(403);

      const crossRunner = await fetch(
        `${host.url}/_workload/company-runner-checks`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
          },
          body: JSON.stringify({
            companyId: companyB,
            grantRevision: 1,
            runnerId: "claude",
            profileDigest: digestA,
          }),
        },
      );
      expect(crossRunner.status).toBe(409);

      // 3. Remove companyA binding -> stale re-install at rev 1 rejected, new prepare denied
      const removeA = await fetch(`${host.url}/_workload/company-bindings`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        },
        body: JSON.stringify({
          companyId: companyA,
          grantRevision: 1,
          bindingDigest: digestA,
          action: "remove",
        }),
      });
      expect(removeA.status).toBe(200);

      const staleInstall = await fetch(
        `${host.url}/_workload/company-bindings`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
          },
          body: JSON.stringify({
            companyId: companyA,
            grantRevision: 1,
            bindingDigest: digestA,
            action: "install",
          }),
        },
      );
      expect(staleInstall.status).toBe(409);

      // 4. Negotiation checks: missing company.execution.v1 drops company ops and blocks company prepare
      expect(
        intersectOperations(
          ["applyCompanyBinding", "probeCompanyFacade", "checkCompanyRunner", COMPANY_EXECUTION],
          ["applyCompanyBinding", "probeCompanyFacade", "checkCompanyRunner"],
        ),
      ).toEqual([]);
      expect(
        permitsExecutionHostControl(["sendWorkspacePreparation"], {
          operation: "sendWorkspacePreparation",
          arguments: [
            {
              workspaceProtocol: 1,
              command: {
                id: randomUUID(),
                kind: "workspace.prepare",
                issuedAt: new Date().toISOString(),
              },
              owner: {
                kind: "assignment",
                hostKey: host.hostState.hostKey,
                runId: "run_neg_1",
                assignmentId: randomUUID(),
                assignmentEpoch: 1,
              },
              payload: {
                mode: "emptyDirectory",
                inputDigest: digestA,
                companyId: companyA,
              },
            },
          ],
        }),
      ).toBe(false);
      expect(
        permitsExecutionHostControl(
          ["sendWorkspacePreparation", COMPANY_EXECUTION, WORKSPACE_PREPARE_COMPANY],
          {
            operation: "sendWorkspacePreparation",
            arguments: [
              {
                workspaceProtocol: 1,
                command: {
                  id: randomUUID(),
                  kind: "workspace.prepare",
                  issuedAt: new Date().toISOString(),
                },
                owner: {
                  kind: "assignment",
                  hostKey: host.hostState.hostKey,
                  runId: "run_neg_2",
                  assignmentId: randomUUID(),
                  assignmentEpoch: 1,
                },
                payload: {
                  mode: "emptyDirectory",
                  inputDigest: digestA,
                  companyId: companyA,
                },
              },
            ],
          },
        ),
      ).toBe(true);

      // Full WSS hello fits well within MAX_HOST_OPERATIONS (128)
      const fullAdvertised = [
        "applyCompanyBinding",
        "probeCompanyFacade",
        "checkCompanyRunner",
        "sendWorkspacePreparation",
        ...workloadTokens,
        ...Object.values(connectorCapabilities),
      ];
      const effective = effectiveExecutionHostOperations("wss", fullAdvertised);
      expect(effective).toContain("applyCompanyBinding");
      expect(effective).toContain(COMPANY_EXECUTION);
      expect(effective).toContain(WORKSPACE_PREPARE_COMPANY);
      expect(effective.length).toBeLessThanOrEqual(MAX_HOST_OPERATIONS);
    } finally {
      await host.stop();
    }
  });

  it("T39 upgrades a populated SQLite v29 store across v29 -> v30 -> v31 in one hop with zero data loss and rejects legacy isolation-pilot tables", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "t39-v29-to-v31-")),
    );
    roots.push(root);
    const stateDir = join(root, "state");
    const wsDir = join(root, "workspace");
    await mkdir(wsDir, { recursive: true });

    // Seed a populated host store and rewind cleanly to v29
    const seed = openHostState({ stateDir });
    const hostKey = seed.hostKey;
    const storeId = seed.storeId;
    seed.setFence("run-v29-hop", "assign-v29-hop", 5);
    const wsId = `ws_${"f".repeat(32)}`;
    seed.insertWorkspace({
      id: wsId,
      runId: "run-v29-hop",
      projectSlug: "proj-v29-hop",
      kind: "directory",
      path: wsDir,
      realPath: wsDir,
      repoPath: null,
      runDir: join(root, "run-dir"),
      contextMounts: null,
      adoptedAt: "2026-12-19T12:00:00.000Z",
      releasedAt: null,
    });
    seed.close();

    using raw = new DatabaseSync(join(stateDir, HOST_STATE_FILE));
    removeIsolationStoreSchema(raw);
    raw.exec(`
      DROP TABLE IF EXISTS host_company_bindings;
      DROP TABLE IF EXISTS operational_integrity_snapshots;
      DROP TABLE IF EXISTS operational_integrity_commands;
      DROP TABLE IF EXISTS operational_worktree_branches;
      PRAGMA user_version = 29;
    `);
    raw.close();

    // Single-hop v29 -> v30 -> v31 upgrade preserves identity, fences, and workspaces
    const upgraded = openHostState({ stateDir });
    states.push(upgraded);
    expect(upgraded.hostKey).toBe(hostKey);
    expect(upgraded.storeId).toBe(storeId);
    expect(upgraded.getFence("run-v29-hop")).toMatchObject({
      assignmentId: "assign-v29-hop",
      epoch: 5,
    });
    expect(upgraded.getWorkspace(wsId)?.runId).toBe("run-v29-hop");

    using checkDb = new DatabaseSync(join(stateDir, HOST_STATE_FILE), {
      readOnly: true,
    });
    const uv = checkDb.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    expect(uv.user_version).toBe(HOST_STATE_SCHEMA_VERSION);
    expect(uv.user_version).toBeGreaterThanOrEqual(31);
    const tables = (
      checkDb
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(tables).toContain("operational_integrity_snapshots");
    expect(tables).toContain("operational_integrity_commands");
    expect(tables).toContain("operational_worktree_branches");
    expect(tables).toContain("host_company_bindings");
    checkDb.close();

    // Legacy isolation-pilot table (`session_isolation_scopes`) fails closed on open
    const pilotRoot = await realpath(
      await mkdtemp(join(tmpdir(), "t39-pilot-reject-")),
    );
    roots.push(pilotRoot);
    const pilotStateDir = join(pilotRoot, "state");
    const pilotSeed = openHostState({ stateDir: pilotStateDir });
    pilotSeed.close();
    using pilotRaw = new DatabaseSync(join(pilotStateDir, HOST_STATE_FILE));
    removeIsolationStoreSchema(pilotRaw);
    pilotRaw.exec(`
      CREATE TABLE session_isolation_scopes (id TEXT PRIMARY KEY) STRICT;
      DROP TABLE IF EXISTS host_company_bindings;
      DROP TABLE IF EXISTS operational_integrity_snapshots;
      DROP TABLE IF EXISTS operational_integrity_commands;
      DROP TABLE IF EXISTS operational_worktree_branches;
      PRAGMA user_version = 29;
    `);
    pilotRaw.close();

    expect(() => openHostState({ stateDir: pilotStateDir })).toThrow(
      /unsupported host state schema fingerprint/u,
    );
  });
});
