import type { Db } from "@/lib/execution-host/db";
import { randomUUID } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { expect, vi } from "vitest";
import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";
import { mintAssignment, releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { advanceAddressedWorkspaceAdmission } from "@/lib/execution-host/workspace-dispatch";
import { publishUserWorkspaceMedia, readPublishedRunMedia } from "@/lib/services/workspace-media";
import { readRuntimeObjectContent } from "@/lib/execution-host/runtime-objects";
import * as workspacePreparation from "@/lib/execution-host/workspace-preparation";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import * as captureOwnership from "@/lib/execution-host/workspace-retained-capture";
import { claimAddressedRunStop } from "@/lib/execution-host/workspace-stop";
import { recoverAddressedSyncResolvers } from "@/lib/runs/sync-addressed-resolver";
import { syncRunTarget } from "@/lib/runs/sync-target";
import { seedRun } from "@/test-support/execution-host-seed";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import * as schema from "@/lib/db/schema";
import { createExecutionHosts } from "@/lib/execution-host";
import { listCommandsForRun } from "@/lib/execution-host/commands";
import { archiveExpiredAddressedWorkbench } from "@/lib/workbench-lifecycle/service";
import { git } from "@/test-support/git-fixture";

interface RetainedFlowHarness {
  db: Db;
  projectId: string;
  userId: string;
  runnerId: string;
  hostId: string;
  repoDir: string;
  supervisorRuntimeRoot: string;
  restartWeb: () => Promise<void>;
  restartSupervisor: () => Promise<void>;
}

export async function verifyRetainedFlowDisposal(harness: RetainedFlowHarness): Promise<void> {
  const { db, hostId, projectId, userId, repoDir, supervisorRuntimeRoot } = harness;
  const [host] = await db.select().from(schema.executionHosts).where(eq(schema.executionHosts.id, hostId));
  for (const allocation of ["readOnlyCheckout", "emptyDirectory", "ownWorktree"] as const) {
    const runId = await seedRun(db, { projectId, runKind: "flow", status: "Pending", createdByUserId: userId });
    const commit = await git(repoDir, "rev-parse", "HEAD");
    const inputDigest = "a".repeat(64);
    await db.transaction(async (tx) => {
      const assignment = await mintAssignment(tx, { runId, hostId, reason: "launch" });
      await workspacePreparation.reserveHostWorkspace(tx, { host, assignment }, {
        projectId, branch: "retained-" + allocation, baseBranch: "main",
        baseCommit: allocation === "emptyDirectory" ? null : commit,
      }, allocation === "emptyDirectory" ? { mode: allocation, inputDigest }
        : { mode: allocation, repositoryId: projectId, commit, inputDigest });
    });
    await advanceAddressedWorkspaceAdmission(db, runId);
    const prepare = await vi.waitFor(async () => {
      const [step] = await listCommandsForRun(db, runId);
      expect(step).toMatchObject({ kind: "workspace.prepare", state: "succeeded" });
      return step;
    }, { timeout: 15_000, interval: 250 });
    const checkout = join(supervisorRuntimeRoot, ".maister", "managed-workspaces", "runs",
      workspaceEvidenceDigest([runId, prepare.id]));
    const stopped = allocation === "ownWorktree";
    if (stopped) await claimAddressedRunStop(db, runId, userId);
    const now = new Date();
    const id = await db.transaction(async (tx) => {
      await tx.update(schema.runs).set({ status: "Done", endedAt: now }).where(eq(schema.runs.id, runId));
      await releaseAssignmentForRun(tx, runId, stopped ? "stopped" : "run_terminal");
      const [workspace] = await tx.update(schema.workspaces).set({ scheduledRemovalAt: now })
        .where(eq(schema.workspaces.runId, runId)).returning({ id: schema.workspaces.id });
      return workspace.id;
    });
    const dispose = () => archiveExpiredAddressedWorkbench(db, id, now);
    let retainedId: string | undefined;
    const bytes = Buffer.from("the original retained evidence\n");
    if (allocation === "ownWorktree") {
      // IT-RPC-08. Lose the acknowledgement after a real seal, before publication.
      await writeFile(join(checkout, "evidence.txt"), bytes);
      const [source] = await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, id));
      const page = await workspacePreparation.readAddressedWorkspaceChangePreview(db, source, {
        mode: "changes", base: commit,
      });
      const declaration = {
        name: "evidence.txt", intentKey: randomUUID(),
        source: { kind: "workspace_capture", workspaceId: id, path: "evidence.txt",
          witness: page.sourceWitness, side: "worktree" },
      } as const;
      const reconcile = async () => {
        const now = new Date(Date.now() + 6 * 60_000);
        const result = await recoverExecutionCommands({ db, now: () => now });
        expect(result.errors).toEqual([]);
      };
      const publisher = randomUUID();
      await db.insert(schema.users).values({
        id: publisher, email: publisher + "@maister.local", role: "member", accountStatus: "active",
      });
      const grant = () => db.insert(schema.projectMembers).values({ projectId, userId: publisher, role: "admin" });
      const revoke = () => db.delete(schema.projectMembers).where(eq(schema.projectMembers.userId, publisher));
      await grant();
      const staleIntent = randomUUID();
      const lostRejection = vi.spyOn(captureOwnership, "recordCaptureRejection").mockResolvedValueOnce();
      try {
        await expect(publishUserWorkspaceMedia(db, {
          runId, userId: publisher, declaration: { ...declaration, intentKey: staleIntent,
            source: { ...declaration.source, witness: "b".repeat(64) } },
          signal: AbortSignal.timeout(30_000),
        })).rejects.toMatchObject({ code: "CONFLICT" });
      } finally {
        lostRejection.mockRestore();
      }
      await expect(dispose()).rejects.toMatchObject({ code: "CONFLICT" });
      await revoke();
      await reconcile();
      const pendingClaims = () => db.select().from(schema.retainedWorkspaceCaptures)
        .where(eq(schema.retainedWorkspaceCaptures.runId, runId));
      expect(await pendingClaims()).toMatchObject([{ state: "failed", settledAt: expect.any(Date) }]);
      await grant();
      const unsent = vi.spyOn(workspacePreparation, "captureAddressedWorkspaceAttachment")
        .mockRejectedValueOnce(new Error("interrupted before dispatch"));
      try {
        await expect(publishUserWorkspaceMedia(db, {
          runId, userId: publisher, declaration: { ...declaration, intentKey: randomUUID() },
          signal: AbortSignal.timeout(30_000),
        })).rejects.toThrow("interrupted before dispatch");
      } finally {
        unsent.mockRestore();
      }
      await revoke();
      await reconcile();
      const abandoned = await pendingClaims();
      expect(abandoned).toHaveLength(2);
      expect(abandoned.every((claim) => claim.state === "failed")).toBe(true);
      const rejectedIntent = randomUUID();
      await expect(publishUserWorkspaceMedia(db, {
        runId, userId, declaration: { ...declaration, intentKey: rejectedIntent,
          source: { ...declaration.source, witness: "b".repeat(64) } },
        signal: AbortSignal.timeout(30_000),
      })).rejects.toMatchObject({ code: "CONFLICT" });
      const rejected = (await pendingClaims()).find((entry) =>
        !abandoned.some((other) => other.commandId === entry.commandId));
      expect(rejected).toMatchObject({ state: "failed", settledAt: expect.any(Date) });
      const publish = () => publishUserWorkspaceMedia(db, {
        runId, userId, declaration, signal: AbortSignal.timeout(30_000),
      });
      const seal = workspacePreparation.captureAddressedWorkspaceAttachment;
      const lost = new Error("lost original capture acknowledgement");
      await grant();
      const revokedIntent = { ...declaration, intentKey: randomUUID() };
      const memberPublish = () => publishUserWorkspaceMedia(db, {
        runId, userId: publisher, declaration: revokedIntent, signal: AbortSignal.timeout(30_000),
      });
      const missing = vi.spyOn(workspacePreparation, "captureAddressedWorkspaceAttachment")
        .mockImplementationOnce(async (...args) => {
          await seal(...args);
          throw lost;
        });
      try {
        await expect(memberPublish()).rejects.toBe(lost);
      } finally {
        missing.mockRestore();
      }
      await revoke();
      const unpublished = (await pendingClaims()).find((claim) => !claim.settledAt)!;
      await vi.waitFor(async () => {
        const [object] = await db.select().from(schema.executionRuntimeObjects)
          .where(eq(schema.executionRuntimeObjects.id, unpublished.objectId));
        expect(object.state).toBe("available");
      }, { timeout: 20_000, interval: 250 });
      await reconcile();
      expect((await pendingClaims()).find((claim) => claim.commandId === unpublished.commandId))
        .toMatchObject({ state: "failed", settledAt: expect.any(Date) });
      const [unshared] = await db.select().from(schema.mediaPublications)
        .where(eq(schema.mediaPublications.id, unpublished.publicationId));
      expect(unshared).toMatchObject({ state: "pending", objectId: null });
      await expect(memberPublish()).rejects.toMatchObject({ code: "PRECONDITION" });
      await expect(readPublishedRunMedia(db, { runId, userId, attachmentId: unpublished.publicationId }))
        .rejects.toMatchObject({ code: "PRECONDITION" });
      const intercept = vi.spyOn(workspacePreparation, "captureAddressedWorkspaceAttachment")
        .mockImplementationOnce(async (...args) => {
          await seal(...args);
          throw lost;
        });
      try {
        await expect(publish()).rejects.toBe(lost);
      } finally {
        intercept.mockRestore();
      }
      const claims = async () => (await pendingClaims()).filter((claim) => claim.state !== "failed");
      const [first] = await claims();
      expect(first).toMatchObject({ workspaceId: id, actorUserId: userId, settledAt: null });
      await expect(dispose()).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await readFile(join(checkout, "evidence.txt"))).toEqual(bytes);
      await writeFile(join(checkout, "evidence.txt"), "different after seal\n");
      await vi.waitFor(async () => {
        const [object] = await db.select().from(schema.executionRuntimeObjects)
          .where(eq(schema.executionRuntimeObjects.id, first.objectId));
        expect(object.state).toBe("available");
      }, { timeout: 20_000, interval: 250 });
      await reconcile();
      expect(await claims()).toMatchObject([{ commandId: first.commandId, state: "sealed" }]);
      const recovered = await publish();
      retainedId = recovered.publication.id;
      expect(recovered).toMatchObject({ replayed: true, publication: {
        id: first.publicationId, objectId: first.objectId, state: "available",
      } });
      expect((await publish()).publication.id).toBe(retainedId);
      expect(await claims()).toMatchObject([{ commandId: first.commandId, state: "sealed" }]);
    }
    const outcome = allocation === "ownWorktree" ? "snapshot_created" : "not_needed";
    expect(await dispose()).toMatchObject({ workspaceRemoved: true, preservationOutcome: outcome, idempotent: false });
    await expect(stat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await dispose()).toMatchObject({ idempotent: true, preservationOutcome: outcome });
    if (retainedId) {
      const attachment = await readPublishedRunMedia(db, { runId, userId, attachmentId: retainedId });
      const result = await readRuntimeObjectContent({
        db, runId, objectId: attachment.objectId,
        authorizeWindow: () => db.transaction(attachment.authorize),
      });
      expect(Buffer.from(result.content.bytes)).toEqual(bytes);
    }
    const [workspace] = await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, id));
    const disposition = allocation === "ownWorktree" ? "archive" :
      allocation === "readOnlyCheckout" ? "clean_verified" : "empty_verified";
    const commands = await listCommandsForRun(db, runId);
    const preserved = commands.filter((item) => item.kind === "workspace.preserve");
    expect(preserved).toHaveLength(1);
    expect(workspace.archivedCommit).toEqual(disposition === "archive" ? expect.stringMatching(/^[a-f0-9]{40}$/) : null);
    expect(commands.filter((item) => item.kind === "workspace.release")).toMatchObject([{
      executionHostId: hostId, state: "succeeded", result: {
        disposition, dispositionId: preserved[0].id, proof: preserved[0].result?.proof, removed: true,
        gitRegistration: allocation === "emptyDirectory" ? "never_registered" : "removed",
      },
    }]);
  }
}

export async function verifyRetainedFlowSync(harness: RetainedFlowHarness, supervisorDir: string): Promise<void> {
  const { db, hostId, projectId, userId, repoDir, supervisorRuntimeRoot } = harness;
  const [host] = await db.select().from(schema.executionHosts).where(eq(schema.executionHosts.id, hostId));
  const runId = await seedRun(db, { projectId, runKind: "flow", status: "Pending", createdByUserId: userId });
  const commit = await git(repoDir, "rev-parse", "HEAD");
  const owner = await db.transaction(async (tx) => {
    const assignment = await mintAssignment(tx, { runId, hostId, reason: "launch" });
    await workspacePreparation.reserveHostWorkspace(tx, { host, assignment }, {
      projectId, branch: "retained-sync", baseBranch: "main", targetBranch: "main", baseCommit: commit,
    }, { mode: "ownWorktree", repositoryId: projectId, commit, inputDigest: "a".repeat(64) });
    return assignment;
  });
  for (const kind of ["workspace.prepare", "workspace.materialize"] as const) {
    await advanceAddressedWorkspaceAdmission(db, runId);
    await vi.waitFor(async () => {
      const command = (await listCommandsForRun(db, runId)).find((item) => item.kind === kind);
      expect(command, kind + JSON.stringify(command?.lastError)).toMatchObject({ state: "succeeded" });
    }, { timeout: 15_000, interval: 250 });
  }
  const [prepare] = await listCommandsForRun(db, runId);
  const checkout = join(supervisorRuntimeRoot, ".maister", "managed-workspaces", "runs",
    workspaceEvidenceDigest([runId, prepare.id]));
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(commit);
  await db.transaction(async (tx) => {
    await tx.update(schema.runs).set({ status: "Review", reviewEnteredAt: new Date() }).where(eq(schema.runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
  });
  await harness.restartWeb();
  await git(repoDir, "commit", "--allow-empty", "-m", "Advance the sync target");
  const request = { db, runId, actor: { type: "user", id: userId }, push: false, strategy: "merge" } as const;
  const observe = workspacePreparation.readAddressedWorkspacePublicationTarget;
  const movement = vi.spyOn(workspacePreparation, "readAddressedWorkspacePublicationTarget")
    .mockImplementationOnce(async (...args) => {
      const pinned = await observe(...args);
      await git(repoDir, "commit", "--allow-empty", "-m", "Advance after preflight");
      return pinned;
    });
  try {
    await expect(syncRunTarget({ ...request, agent: false, strategy: "rebase" })).rejects
      .toMatchObject({ details: { reason: "target_ref_changed" } });
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(commit);
  } finally {
    movement.mockRestore();
  }
  const target = await git(repoDir, "rev-parse", "HEAD");
  expect(await syncRunTarget({ ...request, agent: false })).toMatchObject({ outcome: "synced", pushed: false });
  expect(await git(checkout, "rev-parse", "HEAD^2")).toBe(target);
  expect((await listCommandsForRun(db, runId)).filter((item) => item.kind === "workspace.sync"))
    .toMatchObject(["failed", "succeeded"].map((state) => ({
      executionAssignmentId: owner.id, executionHostId: hostId, state,
    })));
  await db.update(schema.workspaces).set({ publishedBranch: "main", publishedRemote: "origin", publishedAt: new Date() })
    .where(eq(schema.workspaces.runId, runId));
  await expect(syncRunTarget({ ...request, push: true, agent: false })).rejects
    .toMatchObject({ details: { reason: "source_ref_unapproved" } });
  expect(await git(repoDir, "rev-parse", "HEAD")).toBe(target);
  await db.update(schema.workspaces).set({ publishedBranch: null, publishedRemote: null, publishedAt: null })
    .where(eq(schema.workspaces.runId, runId));
  for (const [path, content] of [[checkout, "local"], [repoDir, "upstream"]] as const) {
    await writeFile(join(path, "README.md"), content + "\n");
    await git(path, "add", "--", "README.md");
    await git(path, "commit", "-m", content);
  }
  const local = await git(checkout, "rev-parse", "HEAD");
  const resolver = { ...request, runnerId: harness.runnerId, agent: true,
    schedule: () => { /* Simulate loss of the worker before the ACP turn. */ } };
  await db.transaction(async (tx) => {
    // Keep the automatic lease refresher from repairing the old direct-only advertisement during the Git probe.
    await tx.execute(sql`CREATE OR REPLACE FUNCTION fixture_stale_resolver() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW.capabilities := (NEW.capabilities - 'capabilityEvidence') || '{"workspaceSyncResolver":1}'::jsonb;
        RETURN NEW;
      END $$`);
    await tx.execute(sql`DROP TRIGGER IF EXISTS fixture_stale_resolver ON execution_hosts`);
    await tx.execute(sql`CREATE TRIGGER fixture_stale_resolver BEFORE UPDATE OF capabilities ON execution_hosts
      FOR EACH ROW EXECUTE FUNCTION fixture_stale_resolver()`);
    await declareStageDHostRegistryWriter(tx);
    await tx.update(schema.executionHosts).set({
      capabilities: sql`${schema.executionHosts.capabilities}`,
    }).where(eq(schema.executionHosts.id, hostId));
  });
  try {
    await expect(syncRunTarget(resolver)).rejects.toMatchObject({ details: { reason: "workspace_protocol_unsupported" } });
  } finally {
    await db.execute(sql`DROP TRIGGER IF EXISTS fixture_stale_resolver ON execution_hosts`);
    await db.execute(sql`DROP FUNCTION IF EXISTS fixture_stale_resolver()`);
  }
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(local);
  expect(await git(checkout, "status", "--porcelain")).toBe("");
  expect((await listCommandsForRun(db, runId)).some((step) => step.payload.resolverProbeId)).toBe(false);
  await harness.restartSupervisor();
  await vi.waitFor(async () => {
    const [current] = await db.select().from(schema.executionHosts).where(eq(schema.executionHosts.id, hostId));
    expect(current.capabilities.workspaceSyncResolver).toBe(1);
    expect(current.capabilities.capabilityEvidence).toBeDefined();
  }, { timeout: 15_000, interval: 250 });
  const wrapper = join(supervisorRuntimeRoot, "bin", "claude-agent-acp");
  const original = await readFile(wrapper, "utf8");
  try {
    const fixture = join(supervisorDir, "test", "fixtures", "mock-acp-resolve-retained-merge.mjs");
    await writeFile(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' --leave-staged "$@"\n`);
    const refused = await syncRunTarget({ ...resolver, schedule: undefined });
    await vi.waitFor(async () => {
      const [attempt] = await db.select().from(schema.runSyncAttempts)
        .where(eq(schema.runSyncAttempts.id, refused.attemptId));
      expect(attempt).toMatchObject({ phase: "aborted", mode: "agent", pushed: false, errorCode: "CONFLICT" });
    }, { timeout: 35_000, interval: 500 });
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(local);
    expect(await git(checkout, "status", "--porcelain")).toBe("");
    expect((await listCommandsForRun(db, runId)).filter((item) => item.result?.resolverSettlement === "aborted"))
      .toMatchObject([{ executionHostId: hostId, state: "succeeded" }]);
    await writeFile(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`);
    const admitted = await syncRunTarget(resolver);
    expect(admitted.outcome).toBe("agent_launched");
    await harness.restartWeb();
    expect(await recoverAddressedSyncResolvers(db, createExecutionHosts({ db }), runId)).toBe(1);
    await vi.waitFor(async () => {
      const [attempt] = await db.select().from(schema.runSyncAttempts)
        .where(eq(schema.runSyncAttempts.id, admitted.attemptId));
      const steps = await listCommandsForRun(db, runId);
      expect(attempt, JSON.stringify(steps.map((item) => [item.kind, item.state, item.lastError])))
        .toMatchObject({ phase: "succeeded", mode: "agent", pushed: false });
    }, { timeout: 35_000, interval: 500 });
    expect(await readFile(join(checkout, "README.md"), "utf8")).toBe("both changes retained\n");
    expect((await listCommandsForRun(db, runId)).filter((step) => step.kind === "session.prompt"))
      .toMatchObject([
        { executionHostId: hostId, state: "succeeded" }, { executionHostId: hostId, state: "succeeded" },
      ]);
  } finally {
    await writeFile(wrapper, original);
  }
}
