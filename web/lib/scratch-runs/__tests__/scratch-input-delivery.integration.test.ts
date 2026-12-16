// ADR-245: Durable Scratch Run input delivery, placement, dispatch, and
// settlement integration suite (registered in laneSuites.web).
// Phase 0 RED witnesses are marked `it.fails(...)` and promoted to normal
// `it(...)` cases carrying `IT-SID-*` / `IT-EDGE-SID-*` titles in Phases 3–5.

import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { contentDigest } from "@/lib/evaluations/digest";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { buildEnvelope } from "@/lib/execution-host/ledger";
import { encodeWorkspaceInputCapture } from "@/lib/execution-host/workspace-input-capture";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { applyWorkspaceEvidence } from "@/lib/execution-host/events/workspace-prepare-projector";
import { startTaskLaunchWorker } from "@/lib/tasks/launch-worker";
import { WORKSPACE_TERMINAL_EVENT } from "../../../../runtime/workspace-prepare";
import { mintPlacement, type ExecutionHosts } from "@/lib/execution-host";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import {
  formatScratchLaunchErrorFrame,
  sanitizeScratchLaunchError,
} from "@/lib/runs/launch-progress";
import { runReconcileSweep } from "@/lib/reconcile";
import {
  assertScratchCapacityAvailableInTransaction,
  promoteNextPending,
} from "@/lib/scheduler";
import {
  resolveScratchAttachmentPath,
  safeUploadFileName,
} from "@/lib/scratch-runs/attachments";
import {
  buildScratchPreCreateIntent,
  parseScratchPreCreateIntent,
  prepareHostOwnedScratchSetup,
} from "@/lib/scratch-runs/launch-commit";
import {
  dispatchOwnedScratchCreate,
  recoverExpiredScratchPreCreateClaims,
} from "@/lib/scratch-runs/owned-create-dispatch";
import * as knowledgeCredential from "@/lib/scratch-runs/knowledge-credential";
import {
  markScratchCrashed,
  sendScratchUserMessage,
} from "@/lib/scratch-runs/service";
import {
  filterAddressedScratchBranches,
  resolveScratchLaunchPlacementOptions,
} from "@/lib/scratch-runs/placement";
import { scratchLaunchInputSchema } from "@/lib/scratch-runs/types";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import { seedReadyProjectSupervisor } from "@/test-support/retained-outbound-host";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

function minimalResolvedProfile(
  profileDigest: string,
  supported: ReadonlyArray<Record<string, unknown>> = [],
) {
  return {
    profileDigest,
    executorAgent: "claude" as const,
    enforced: [],
    instructed: [],
    supported,
    unsupported: [],
    refused: [],
    downgraded: [],
  };
}

let testDb: StartedPostgresTestDb;
let projectId: string;
let userId: string;
let fake: FakeExecutionHost;
let hosts: ExecutionHosts;
let hostRow: schema.ExecutionHost;
let runnerRow: ReturnType<typeof testPlatformRunnerRow>;

vi.mock("@/lib/db/client", () => ({
  getDb: () => testDb.db,
}));

beforeAll(async () => {
  testDb = await startMainPostgresTestDb({
    databaseName: "scratch_input_delivery",
  });
  userId = randomUUID();
  projectId = randomUUID();
  runnerRow = testPlatformRunnerRow("sid-claude", "claude");
  await testDb.db.insert(schema.users).values({
    id: userId,
    email: "scratch-input-delivery@example.test",
    name: "Scratch Input Delivery Test",
    role: "admin",
    accountStatus: "active",
    mustChangePassword: false,
  });
  await testDb.db.insert(schema.projects).values({
    id: projectId,
    slug: `sid-proj-${projectId.slice(0, 8)}`,
    name: "Scratch Input Delivery Project",
    repoPath: `/tmp/sid-proj-${projectId.slice(0, 8)}`,
    taskKey: "SID",
  });
  await testDb.db.insert(schema.projectMembers).values({
    projectId,
    userId,
    role: "owner",
  });
  await testDb.db
    .insert(schema.platformAcpRunners)
    .values(runnerRow)
    .onConflictDoNothing();
  fake = createFakeExecutionHost();
  const setup = await fakeExecutionHosts(testDb.db, { fake });
  hosts = setup.hosts;
  hostRow = setup.host;
});

afterAll(async () => {
  await testDb?.stop();
});

describe("Scratch input delivery — baseline & Phase 0 RED witnesses", () => {
  it("baseline control: validates ordinary scratch launch input and persists scratch_runs", async () => {
    const parsed = scratchLaunchInputSchema.parse({
      projectId,
      baseBranch: "main",
      prompt: "Inspect README.md",
    });

    expect(parsed.projectId).toBe(projectId);
    expect(safeUploadFileName("notes.md")).toBe("notes.md");

    const runId = randomUUID();

    await testDb.db.transaction(async (tx) => {
      await tx.insert(schema.runs).values({
        id: runId,
        projectId,
        runKind: "scratch",
        flowVersion: "scratch",
        flowRevision: "manual",
        status: "Running",
        createdByUserId: userId,
      });
      await tx.insert(schema.scratchRuns).values({
        runId,
        projectId,
        initialPrompt: "Inspect README.md",
        baseBranch: "main",
        baseCommit: "a".repeat(40),
        dialogStatus: "Starting",
        createdByUserId: userId,
      });
    });

    const [row] = await testDb.db
      .select({ dialogStatus: schema.scratchRuns.dialogStatus })
      .from(schema.scratchRuns)
      .where(eq(schema.scratchRuns.runId, runId));

    expect(row?.dialogStatus).toBe("Starting");
    await testDb.db.delete(schema.runs).where(eq(schema.runs.id, runId));
  });

  // T16 RED -> GREEN: placement + requestId validation
  it("IT-SID-07(a): scratchLaunchInputSchema accepts taskLaunchPlacementSchema placement, ordinary requestId, and rejects malformed/conflicting inputs", () => {
    const requestId = randomUUID();
    const parsedAny = scratchLaunchInputSchema.parse({
      projectId,
      baseBranch: "main",
      prompt: "Run on any eligible supervisor",
      placement: { kind: "anyEligible" },
      requestId,
    }) as Record<string, unknown>;

    expect(parsedAny.placement).toEqual({ kind: "anyEligible" });
    expect(parsedAny.requestId).toBe(requestId);

    const parsedPinned = scratchLaunchInputSchema.parse({
      projectId,
      baseBranch: "main",
      prompt: "Pinned host",
      placement: { kind: "pinned", executionHostId: "host-123" },
    }) as Record<string, unknown>;
    expect(parsedPinned.placement).toEqual({
      kind: "pinned",
      executionHostId: "host-123",
    });

    // Omission inherits project default
    const parsedOmitted = scratchLaunchInputSchema.parse({
      projectId,
      baseBranch: "main",
      prompt: "Inherited default",
    }) as Record<string, unknown>;
    expect(parsedOmitted.placement).toBeUndefined();

    // Malformed placement combinations MUST fail
    expect(() =>
      scratchLaunchInputSchema.parse({
        projectId,
        baseBranch: "main",
        prompt: "bad",
        placement: { kind: "anyEligible", executionHostId: "host-1" },
      }),
    ).toThrow();
    expect(() =>
      scratchLaunchInputSchema.parse({
        projectId,
        baseBranch: "main",
        prompt: "bad",
        placement: { kind: "pinned" },
      }),
    ).toThrow();

    // launchKey + requestId mutual exclusion MUST fail
    expect(() =>
      scratchLaunchInputSchema.parse({
        projectId,
        baseBranch: "main",
        prompt: "conflict",
        launchKey: randomUUID(),
        requestId: randomUUID(),
      }),
    ).toThrow();
  });

  it("IT-SID-07(b): resolves inherited outbound pin, explicit anyEligible/pinned policies, blocks unauthorized pinned ref probes, and filters private addressed branches without local Web Git", async () => {
    const remoteProjectId = randomUUID();

    await testDb.db.insert(schema.projects).values({
      id: remoteProjectId,
      slug: `remote-only-${remoteProjectId.slice(0, 8)}`,
      name: "Remote Only Project",
      repoPath: `/nonexistent/local/path/${remoteProjectId}`,
      repoUrl: "https://git.example.test/team/remote-only.git",
      taskKey: "REM",
    });
    const seeded = await seedReadyProjectSupervisor(testDb.db, {
      projectId: remoteProjectId,
      adminId: userId,
      runnerId: runnerRow.id,
      slots: 2,
    });
    const hostId = seeded.hostId;
    await testDb.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx as never);
      await tx
        .update(schema.executionHosts)
        .set({ displayName: "Remote Scratch Host" })
        .where(eq(schema.executionHosts.id, hostId));
      await tx
        .update(schema.projects)
        .set({ defaultExecutionHostId: hostId })
        .where(eq(schema.projects.id, remoteProjectId));
    });

    try {
      const [projRow] = await testDb.db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, remoteProjectId));

      // Omission inherits outbound default pin and authorizes granted host
      const inherited = await resolveScratchLaunchPlacementOptions(
        testDb.db as never,
        projRow!,
        userId,
      );
      expect(inherited.inherited).toBe(true);
      expect(inherited.effectivePolicy).toEqual({
        kind: "pinned",
        executionHostId: hostId,
      });
      expect(inherited.usesAddressedCatalog).toBe(true);
      expect(inherited.branchHostId).toBe(hostId);
      expect(inherited.choices).toEqual([
        { id: hostId, displayName: "Remote Scratch Host" },
      ]);

      // Ungranted/unknown pinned executionHostId MUST NOT authorize ref probe
      const unauthorizedPin = await resolveScratchLaunchPlacementOptions(
        testDb.db as never,
        projRow!,
        userId,
        { kind: "pinned", executionHostId: randomUUID() },
      );
      expect(unauthorizedPin.branchHostId).toBeNull();

      // Explicit anyEligible overrides inherited default
      const explicitAuto = await resolveScratchLaunchPlacementOptions(
        testDb.db as never,
        projRow!,
        userId,
        { kind: "anyEligible" },
      );
      expect(explicitAuto.inherited).toBe(false);
      expect(explicitAuto.effectivePolicy).toEqual({ kind: "anyEligible" });
      expect(explicitAuto.usesAddressedCatalog).toBe(true);

      // Addressed ref filtering removes private scratch & archive branches while keeping feature branches
      const visibleBranches = await filterAddressedScratchBranches(
        testDb.db as never,
        remoteProjectId,
        [
          "refs/heads/main",
          "refs/heads/feature/remote-only-branch",
          "refs/heads/maister/private-scratch/secret-run-id",
          "refs/heads/maister/archive/old-run",
        ],
        null,
      );
      expect(visibleBranches).toEqual([
        "main",
        "feature/remote-only-branch",
      ]);
    } finally {
      await testDb.db
        .delete(schema.projects)
        .where(eq(schema.projects.id, remoteProjectId));
    }
  });

  // Phase 0 RED witness (T05 -> promoted in T21/T30)
  it.fails(
    "Phase 0 RED witness: attachment validation errors never echo raw filenames or paths",
    () => {
      const filenameCanary = "canary-secret-upload-9876.pdf";
      const pathCanary = "../../canary-secret-file-5432.env";

      let fileErr: unknown;

      try {
        safeUploadFileName(`../${filenameCanary}`);
      } catch (err) {
        fileErr = err;
      }
      expect(fileErr).toBeInstanceOf(MaisterError);
      expect((fileErr as MaisterError).message).not.toContain(filenameCanary);

      let pathErr: unknown;

      try {
        resolveScratchAttachmentPath({
          value: pathCanary,
          projectRepoPath: "/tmp/repo-root",
          worktreePath: "/tmp/worktree-root",
        });
      } catch (err) {
        pathErr = err;
      }
      expect(pathErr).toBeInstanceOf(MaisterError);
      expect((pathErr as MaisterError).message).not.toContain(pathCanary);
    },
  );

  // T17: Reproducible trusted setup capture with null Web paths
  it("IT-SID-08(a): prepareHostOwnedScratchSetup captures reproducible setup digest and round-trips preCreateIntent without local Web paths", async () => {
    const runId = randomUUID();
    const messageId = randomUUID();
    const profileDigest = "c".repeat(64);
    const setup = await prepareHostOwnedScratchSetup(testDb.db as never, {
      projectId,
      runId,
      executor: {
        agent: "claude",
        model: "claude-sonnet-4-6",
        executorRefId: "runner-claude",
      },
      workMode: "auto",
      reasoningEffort: "high",
      planMode: "off",
      profile: minimalResolvedProfile(profileDigest, [
        {
          kind: "mcp",
          capabilityRefId: "mcp-ref-1",
          source: "platform",
          slug: "docs-mcp",
          title: "Docs MCP",
          enforcementMode: "supported",
          material: {
            kind: "mcp",
            transport: "stdio",
            command: "npx",
            args: ["-y", "docs-mcp"],
          },
        },
      ]) as never,
    });

    expect(setup.setupDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(setup.capabilityContent.profile).toContain(profileDigest);
    expect(setup.capabilityContent.profile).toContain("runner-claude");
    expect(setup.supportedMcps).toEqual([
      { capabilityRefId: "mcp-ref-1", source: "platform" },
    ]);

    const intent = buildScratchPreCreateIntent({
      hasInitialPrompt: true,
      messageId,
      rawPrompt: "Check repository health",
      prompt: "Check repository health",
      policy: {
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
      },
      profileDigest,
      setup,
    });
    const parsed = parseScratchPreCreateIntent(
      JSON.parse(JSON.stringify(intent)),
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.setupDigest).toBe(setup.setupDigest);
    expect(parsed?.hasInitialPrompt).toBe(true);
    expect(parsed?.messageId).toBe(messageId);
    expect(parseScratchPreCreateIntent({ version: 99 })).toBeNull();
  });

  // T18: Workspace-prepare projector advances pre_create_stage and syncs Pending Scratch failure
  it("IT-SID-08(b): applyWorkspaceEvidence advances Pending Scratch pre_create_stage on stageCMaterialize and syncs Failed+Crashed on Pending refusal", async () => {
    const runIdOk = randomUUID();
    const runIdFail = randomUUID();
    const workspaceIdOk = randomUUID();
    const workspaceIdFail = randomUUID();
    const cmdIdOk = randomUUID();
    const cmdIdFail = randomUUID();
    const now = new Date();
    const manifestDigest = "d".repeat(64);
    const handleOk = `ws_${workspaceIdOk.replace(/-/g, "")}`;
    const handleFail = `ws_${workspaceIdFail.replace(/-/g, "")}`;

    let assignmentOk!: schema.ExecutionAssignment;
    let assignmentFail!: schema.ExecutionAssignment;

    await testDb.db.transaction(async (tx) => {
      for (const [rId, wsId, cmdId, handle, kind, payload] of [
        [
          runIdOk,
          workspaceIdOk,
          cmdIdOk,
          handleOk,
          "workspace.materialize",
          {
            generation: 1,
            manifestDigest,
            objects: [{ objectId: randomUUID(), sha256: "3".repeat(64) }],
          },
        ],
        [
          runIdFail,
          workspaceIdFail,
          cmdIdFail,
          handleFail,
          "workspace.prepare",
          {
            mode: "ownWorktree",
            repositoryId: projectId,
            commit: "e".repeat(40),
            inputDigest: "f".repeat(64),
          },
        ],
      ] as const) {
        await tx.insert(schema.runs).values({
          id: rId,
          projectId,
          runKind: "scratch",
          flowVersion: "scratch",
          flowRevision: "manual",
          status: "Pending",
          createdByUserId: userId,
        });
        await tx.insert(schema.scratchRuns).values({
          runId: rId,
          projectId,
          initialPrompt: "Pending workspace test",
          baseBranch: "main",
          baseCommit: "e".repeat(40),
          dialogStatus: "Starting",
          preCreateStage: "pending_workspace",
          createdByUserId: userId,
        });
        const placement = await mintPlacement(tx as never, {
          runId: rId,
          reason: "launch",
          host: hostRow,
        });
        await tx.insert(schema.workspaces).values({
          id: wsId,
          runId: rId,
          projectId,
          branch: `maister/scratch-${rId.slice(0, 8)}`,
          baseBranch: "main",
          baseCommit: "e".repeat(40),
          targetBranch: "main",
          ownershipKind: "host_owned",
          executionHostId: hostRow.id,
          executionWorkspaceId: null,
          preparationAssignmentId: placement.id,
          workspaceGeneration: 1,
          workspaceInputDigest: "f".repeat(64),
        });
        await tx.insert(schema.workspaceInputCaptures).values({
          workspaceId: wsId,
          originUserId: userId,
          ...encodeWorkspaceInputCapture([]),
        });
        if (kind === "workspace.materialize") {
          await tx
            .update(schema.workspaces)
            .set({ executionWorkspaceId: handle })
            .where(eq(schema.workspaces.id, wsId));
          await tx
            .update(schema.executionAssignments)
            .set({ executionWorkspaceId: handle })
            .where(eq(schema.executionAssignments.id, placement.id));
        }
        if (rId === runIdOk)
          assignmentOk = { ...placement, executionWorkspaceId: handle };
        else assignmentFail = placement;
        await tx.insert(schema.executionCommands).values({
          id: cmdId,
          runId: rId,
          executionHostId: hostRow.id,
          executionAssignmentId: placement.id,
          assignmentEpoch: placement.epoch,
          kind,
          targetSessionId: kind === "workspace.materialize" ? handle : wsId,
          state: "accepted",
          payload: payload as Record<string, unknown>,
          maxAttempts: 3,
          createdAt: now,
          updatedAt: now,
        });
      }
    });

    try {
      // 1. stageCMaterialize completed -> pre_create_stage advances to ready_for_create
      const evOkId = randomUUID();
      await testDb.db.transaction(async (tx) => {
        await applyWorkspaceEvidence(tx as never, {
          id: evOkId,
          runId: runIdOk,
          executionHostId: hostRow.id,
          executionAssignmentId: assignmentOk.id,
          assignmentEpoch: assignmentOk.epoch,
          source: "host",
          ingestDisposition: "accepted",
          eventType: WORKSPACE_TERMINAL_EVENT,
          occurredAt: now,
          payload: {
            workspaceReceipt: {
              operationId: "stageCMaterialize",
              commandId: cmdIdOk,
              requestSha256: "4".repeat(64),
              phase: "completed",
              streamId: randomUUID(),
              eventId: evOkId,
              outcomeSha256: "1".repeat(64),
              owner: {
                kind: "assignment",
                hostKey: hostRow.hostKey,
                runId: runIdOk,
                assignmentId: assignmentOk.id,
                assignmentEpoch: assignmentOk.epoch,
              },
              target: { kind: "workspace", handle: handleOk, generation: 1 },
              result: {
                generation: 1,
                inputGeneration: 1,
                manifestDigest,
              },
            },
          },
        } as never);
      });

      const [okScratch] = await testDb.db
        .select({
          preCreateStage: schema.scratchRuns.preCreateStage,
          dialogStatus: schema.scratchRuns.dialogStatus,
        })
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, runIdOk));
      expect(okScratch).toEqual({
        preCreateStage: "ready_for_create",
        dialogStatus: "Starting",
      });

      // 2. stageCPrepare rejected while Pending -> BOTH runs.status=Failed AND scratchRuns.dialogStatus=Crashed
      const evFailId = randomUUID();
      await testDb.db.transaction(async (tx) => {
        await applyWorkspaceEvidence(tx as never, {
          id: evFailId,
          runId: runIdFail,
          executionHostId: hostRow.id,
          executionAssignmentId: assignmentFail.id,
          assignmentEpoch: assignmentFail.epoch,
          source: "host",
          ingestDisposition: "accepted",
          eventType: WORKSPACE_TERMINAL_EVENT,
          occurredAt: now,
          payload: {
            workspaceReceipt: {
              operationId: "stageCPrepare",
              commandId: cmdIdFail,
              requestSha256: "5".repeat(64),
              phase: "rejected",
              streamId: randomUUID(),
              eventId: evFailId,
              outcomeSha256: "2".repeat(64),
              owner: {
                kind: "assignment",
                hostKey: hostRow.hostKey,
                runId: runIdFail,
                assignmentId: assignmentFail.id,
                assignmentEpoch: assignmentFail.epoch,
              },
              target: { kind: "prepare" },
              refusal: {
                code: "PRECONDITION",
                message: "Git revision missing",
                details: { reason: "git_revision_missing" },
              },
            },
          },
        } as never);
      });

      const [failRun] = await testDb.db
        .select({ status: schema.runs.status })
        .from(schema.runs)
        .where(eq(schema.runs.id, runIdFail));
      const [failScratch] = await testDb.db
        .select({
          dialogStatus: schema.scratchRuns.dialogStatus,
          preCreateStage: schema.scratchRuns.preCreateStage,
          errorCode: schema.scratchRuns.errorCode,
        })
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, runIdFail));
      expect(failRun?.status).toBe("Failed");
      expect(failScratch).toEqual({
        dialogStatus: "Crashed",
        preCreateStage: "blocked",
        errorCode: "PRECONDITION",
      });
    } finally {
      await testDb.db
        .update(schema.runs)
        .set({ status: "Done", endedAt: new Date() })
        .where(eq(schema.runs.id, runIdOk));
      await testDb.db
        .update(schema.runs)
        .set({ status: "Failed", endedAt: new Date() })
        .where(eq(schema.runs.id, runIdFail));
    }
  });

  // T19: Promoted from Phase 0 RED witness — Pending capacity accounting + concurrent C1 promoters + zero runFlow + expired lease recovery
  it("IT-SID-08(c): Pending Scratch counts against new Scratch cap, races two C1 promoters to exactly one scratch_create winner (never runFlow), and recovers expired claimed_for_create leases", async () => {
    const priorCap = process.env.MAISTER_MAX_CONCURRENT_RUNS;
    const runId = randomUUID();
    const workspaceId = randomUUID();
    const messageId = randomUUID();
    const now = new Date();
    let handle!: string;

    process.env.MAISTER_MAX_CONCURRENT_RUNS = "1";
    const runner = runnerRow;
    const setup = await prepareHostOwnedScratchSetup(testDb.db as never, {
      projectId,
      runId,
      executor: {
        agent: "claude",
        model: "claude-sonnet-4-6",
        executorRefId: runner.id,
      },
      workMode: "auto",
      reasoningEffort: "high",
      planMode: "off",
      profile: minimalResolvedProfile("9".repeat(64)) as never,
    });
    const intent = buildScratchPreCreateIntent({
      hasInitialPrompt: true,
      messageId,
      rawPrompt: "Summarize workspace status",
      prompt: "Summarize workspace status",
      policy: {
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
      },
      profileDigest: "9".repeat(64),
      setup,
    });

    try {
      await testDb.db.transaction(async (tx) => {
        await tx.insert(schema.runs).values({
          id: runId,
          projectId,
          runKind: "scratch",
          flowVersion: "scratch",
          flowRevision: "manual",
          status: "Pending",
          createdByUserId: userId,
        });
        await tx.insert(schema.runSessions).values({
          id: randomUUID(),
          runId,
          sessionName: "default",
          runnerId: runner.id,
          runnerSnapshot: {
            id: runner.id,
            adapter: "claude",
            model: "claude-sonnet-4-6",
            capabilityAgent: "claude",
            provider: runner.provider,
          } as never,
        });
        await tx.insert(schema.scratchRuns).values({
          runId,
          projectId,
          initialPrompt: "Summarize workspace status",
          baseBranch: "main",
          baseCommit: "b".repeat(40),
          dialogStatus: "Starting",
          preCreateStage: "ready_for_create",
          preCreateDeadlineAt: new Date(now.getTime() + 10 * 60_000),
          preCreateIntent: intent,
          createdByUserId: userId,
        });
        await tx.insert(schema.runMessages).values({
          id: messageId,
          runId,
          sequence: 1,
          role: "user",
          content: "Summarize workspace status",
          senderUserId: userId,
          delivery: "prompted",
        });
        const placement = await mintPlacement(tx as never, {
          runId,
          reason: "launch",
          host: hostRow,
        });
        const adopted = await fake.transport.adoptWorkspace(
          buildEnvelope({
            commandId: randomUUID(),
            kind: "workspace.adopt",
            hostKey: hostRow.hostKey,
            runId,
            assignmentId: placement.id,
            assignmentEpoch: placement.epoch,
            payload: {
              runId,
              projectSlug: `sid-proj-${projectId.slice(0, 8)}`,
              kind: "directory",
              path: `/host-owned-only/${runId}`,
            },
          }),
        );
        handle = adopted.executionWorkspaceId;
        const capReason = await reserveRunHostCapacity(tx as never, runId);
        expect(capReason).toBeNull();
        await tx.insert(schema.workspaces).values({
          id: workspaceId,
          runId,
          projectId,
          branch: `maister/scratch-${runId.slice(0, 8)}`,
          baseBranch: "main",
          baseCommit: "b".repeat(40),
          targetBranch: "main",
          ownershipKind: "host_owned",
          executionHostId: hostRow.id,
          executionWorkspaceId: null,
          preparationAssignmentId: placement.id,
          workspaceGeneration: 1,
          workspaceMaterializationGeneration: null,
          workspaceInputDigest: contentDigest({ runId }),
        });
        await tx.insert(schema.workspaceInputCaptures).values({
          workspaceId,
          originUserId: userId,
          ...encodeWorkspaceInputCapture([]),
        });
        await tx
          .update(schema.workspaces)
          .set({
            executionWorkspaceId: handle,
            workspaceMaterializationGeneration: 1,
          })
          .where(eq(schema.workspaces.id, workspaceId));
        await tx
          .update(schema.executionAssignments)
          .set({ executionWorkspaceId: handle })
          .where(eq(schema.executionAssignments.id, placement.id));
      });

      // 1. Incoming Scratch launch MUST see cap=1 as full while this Scratch is Pending
      await expect(
        testDb.db.transaction((tx) =>
          assertScratchCapacityAvailableInTransaction(tx),
        ),
      ).rejects.toThrow(MaisterError);

      // 2. Race two C1 promoters on the SAME lone Pending Scratch Run at cap=1:
      //    exactly one winner, ZERO runFlow calls, exactly ONE createScratchRun call.
      const runFlowSpy = vi.fn(async () => undefined);
      const createScratchCalls: Array<{ id: string; leaseToken?: string }> = [];
      const createScratchSpy = vi.fn(async (id: string, leaseToken?: string) => {
        // Simulate worker dying right after C1 claim before session.create!
        createScratchCalls.push({ id, leaseToken });
      });

      const [r1, r2] = await Promise.all([
        promoteNextPending({
          db: testDb.db,
          pool: "flow",
          runFlow: runFlowSpy,
          createScratchRun: createScratchSpy,
        }),
        promoteNextPending({
          db: testDb.db,
          pool: "flow",
          runFlow: runFlowSpy,
          createScratchRun: createScratchSpy,
        }),
      ]);
      // Flush microtask dispatch queue
      await new Promise((resolve) => setTimeout(resolve, 25));

      const winners = [r1.promotedRunId, r2.promotedRunId].filter(Boolean);
      expect(winners).toEqual([runId]);
      expect(runFlowSpy).not.toHaveBeenCalled();
      expect(createScratchCalls).toHaveLength(1);
      expect(createScratchCalls[0]?.id).toBe(runId);
      expect(createScratchCalls[0]?.leaseToken).toBeTruthy();

      const [claimed] = await testDb.db
        .select({
          preCreateStage: schema.scratchRuns.preCreateStage,
          preCreateAttempts: schema.scratchRuns.preCreateAttempts,
          preCreateLeaseToken: schema.scratchRuns.preCreateLeaseToken,
        })
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, runId));
      expect(claimed?.preCreateStage).toBe("claimed_for_create");
      expect(claimed?.preCreateAttempts).toBe(1);
      expect(claimed?.preCreateLeaseToken).toBe(
        createScratchCalls[0]?.leaseToken,
      );

      // 3. Simulate pre-create lease expiry (worker died before session.create)
      //    and verify recoverExpiredScratchPreCreateClaims reclaims & completes the first turn!
      await testDb.db
        .update(schema.scratchRuns)
        .set({ preCreateLeaseExpiresAt: new Date(Date.now() - 5_000) })
        .where(eq(schema.scratchRuns.runId, runId));

      fake.setPromptBehavior(async () => ({
        stopReason: "end_turn",
        meta: null,
      }));
      const recovered = await recoverExpiredScratchPreCreateClaims(
        testDb.db as never,
        { executionHosts: hosts, runId },
      );
      expect(recovered).toBe(1);

      const [afterRecover] = await testDb.db
        .select({
          preCreateStage: schema.scratchRuns.preCreateStage,
          preCreateAttempts: schema.scratchRuns.preCreateAttempts,
          dialogStatus: schema.scratchRuns.dialogStatus,
        })
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, runId));
      expect(afterRecover?.preCreateStage).toBe("create_issued");
      expect(afterRecover?.preCreateAttempts).toBe(2);
      expect(afterRecover?.dialogStatus).toBe("WaitingForUser");
      expect(
        fake
          .callsOf("createSession")
          .filter((c) => c.envelope?.fence.runId === runId),
      ).toHaveLength(1);
    } finally {
      await testDb.db
        .update(schema.runs)
        .set({ status: "Done", endedAt: new Date() })
        .where(eq(schema.runs.id, runId));
      if (priorCap === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
      else process.env.MAISTER_MAX_CONCURRENT_RUNS = priorCap;
    }
  });

  // T20: Empty-prompt host-owned Scratch Run + sanitized SSE launch errors
  it("IT-SID-09: empty-prompt host-owned Scratch transitions to WaitingForUser without local paths, and SSE error frames redact raw messages/paths/filenames", async () => {
    const runId = randomUUID();
    const workspaceId = randomUUID();
    const leaseToken = randomUUID();
    let handle!: string;
    const now = new Date();
    const runner = runnerRow;
    const setup = await prepareHostOwnedScratchSetup(testDb.db as never, {
      projectId,
      runId,
      executor: {
        agent: "claude",
        model: "claude-sonnet-4-6",
        executorRefId: runner.id,
      },
      workMode: "auto",
      reasoningEffort: "high",
      planMode: "off",
      profile: minimalResolvedProfile("8".repeat(64)) as never,
    });
    const intent = buildScratchPreCreateIntent({
      hasInitialPrompt: false,
      messageId: null,
      rawPrompt: "",
      prompt: "",
      policy: {
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
      },
      profileDigest: "8".repeat(64),
      setup,
    });

    try {
      await testDb.db.transaction(async (tx) => {
        await tx.insert(schema.runs).values({
          id: runId,
          projectId,
          runKind: "scratch",
          flowVersion: "scratch",
          flowRevision: "manual",
          status: "Pending",
          createdByUserId: userId,
        });
        await tx.insert(schema.runSessions).values({
          id: randomUUID(),
          runId,
          sessionName: "default",
          runnerId: runner.id,
          runnerSnapshot: {
            id: runner.id,
            adapter: "claude",
            model: "claude-sonnet-4-6",
            capabilityAgent: "claude",
            provider: runner.provider,
          } as never,
        });
        await tx.insert(schema.scratchRuns).values({
          runId,
          projectId,
          initialPrompt: "",
          baseBranch: "main",
          baseCommit: "7".repeat(40),
          dialogStatus: "Starting",
          preCreateStage: "claimed_for_create",
          preCreateLeaseToken: leaseToken,
          preCreateLeaseExpiresAt: new Date(now.getTime() + 120_000),
          preCreateDeadlineAt: new Date(now.getTime() + 15 * 60_000),
          preCreateAttempts: 1,
          preCreateIntent: intent,
          createdByUserId: userId,
        });
        const placement = await mintPlacement(tx as never, {
          runId,
          reason: "launch",
          host: hostRow,
        });
        const adopted = await fake.transport.adoptWorkspace(
          buildEnvelope({
            commandId: randomUUID(),
            kind: "workspace.adopt",
            hostKey: hostRow.hostKey,
            runId,
            assignmentId: placement.id,
            assignmentEpoch: placement.epoch,
            payload: {
              runId,
              projectSlug: `sid-proj-${projectId.slice(0, 8)}`,
              kind: "directory",
              path: `/host-owned-only/${runId}`,
            },
          }),
        );
        handle = adopted.executionWorkspaceId;
        await tx.insert(schema.workspaces).values({
          id: workspaceId,
          runId,
          projectId,
          branch: `maister/scratch-${runId.slice(0, 8)}`,
          baseBranch: "main",
          baseCommit: "7".repeat(40),
          targetBranch: "main",
          ownershipKind: "host_owned",
          executionHostId: hostRow.id,
          executionWorkspaceId: null,
          preparationAssignmentId: placement.id,
          workspaceGeneration: 1,
          workspaceMaterializationGeneration: null,
          workspaceInputDigest: contentDigest({ runId }),
        });
        await tx.insert(schema.workspaceInputCaptures).values({
          workspaceId,
          originUserId: userId,
          ...encodeWorkspaceInputCapture([]),
        });
        await tx
          .update(schema.workspaces)
          .set({
            executionWorkspaceId: handle,
            workspaceMaterializationGeneration: 1,
          })
          .where(eq(schema.workspaces.id, workspaceId));
        await tx
          .update(schema.executionAssignments)
          .set({ executionWorkspaceId: handle })
          .where(eq(schema.executionAssignments.id, placement.id));
        await tx
          .update(schema.runs)
          .set({ status: "Running" })
          .where(eq(schema.runs.id, runId));
      });

      const outcome = await dispatchOwnedScratchCreate(runId, {
        db: testDb.db as never,
        leaseToken,
        executionHosts: hosts,
      });
      expect(outcome).toMatchObject({
        outcome: "dispatched",
        prompted: false,
      });

      const [row] = await testDb.db
        .select({
          dialogStatus: schema.scratchRuns.dialogStatus,
          preCreateStage: schema.scratchRuns.preCreateStage,
        })
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, runId));
      expect(row).toEqual({
        dialogStatus: "WaitingForUser",
        preCreateStage: "create_issued",
      });

      await expect(
        sendScratchUserMessage({
          runId,
          body: {
            content: "unsupported local reference",
            attachments: [{ kind: "file_path", value: "README.md" }],
          },
          executionHosts: hosts,
          operatorUserId: userId,
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "workspace_protocol_unsupported" },
      });
      for (const content of ["first text message", "second text message"]) {
        const response = await sendScratchUserMessage({
          runId,
          body: { content, attachments: [] },
          executionHosts: hosts,
          operatorUserId: userId,
        });

        expect(response).toMatchObject({
          delivery: "prompted",
          dialogStatus: "WaitingForUser",
        });
      }
      expect(
        fake
          .callsOf("sendPrompt")
          .filter((c) => c.envelope?.fence.runId === runId),
      ).toHaveLength(2);

      // Sanitized SSE launch error frames must NEVER leak raw err.message / paths / filenames
      const canaryPath = "/Users/secret/canary-9999.pdf";
      const safe = sanitizeScratchLaunchError({
        code: "CONFLICT",
        details: { reason: "host_capacity_full", path: canaryPath },
      });
      const frame = formatScratchLaunchErrorFrame(safe);
      expect(frame).not.toContain(canaryPath);
      expect(safe).toMatchObject({
        code: "CONFLICT",
        reason: "capacity_exhausted",
        retryable: true,
      });

      const safeUnknown = sanitizeScratchLaunchError({
        code: "PRECONDITION",
        details: { reason: "internal_secret_reason_not_allowlisted" },
      });
      expect(safeUnknown.reason).toBeUndefined();
      expect(safeUnknown.message).not.toContain("internal_secret_reason");

      const safeCap = sanitizeScratchLaunchError({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "launch_execution_host_capacity" },
      });
      expect(safeCap).toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        reason: "capacity_exhausted",
        retryable: true,
      });
    } finally {
      await testDb.db
        .update(schema.runs)
        .set({ status: "Done", endedAt: new Date() })
        .where(eq(schema.runs.id, runId));
    }
  });

  // T18: Lone Pending project Scratch (companyId: null, taskLaunchIntentId: null) wakes startTaskLaunchWorker
  it("IT-SID-08(d): lone Pending project Scratch wakes startTaskLaunchWorker and progresses through C1 to create_issued", async () => {
    const runId = randomUUID();
    const workspaceId = randomUUID();
    const now = new Date();
    const setup = await prepareHostOwnedScratchSetup(testDb.db as never, {
      projectId,
      runId,
      executor: {
        agent: "claude",
        model: "claude-sonnet-4-6",
        executorRefId: runnerRow.id,
      },
      workMode: "auto",
      reasoningEffort: "high",
      planMode: "off",
      profile: minimalResolvedProfile("6".repeat(64)) as never,
    });
    const intent = buildScratchPreCreateIntent({
      hasInitialPrompt: false,
      messageId: null,
      rawPrompt: "",
      prompt: "",
      policy: {
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
      },
      profileDigest: "6".repeat(64),
      setup,
    });

    const worker = startTaskLaunchWorker({ db: testDb.db as never });
    try {
      await testDb.db.transaction(async (tx) => {
        await tx.insert(schema.runs).values({
          id: runId,
          projectId,
          companyId: null,
          taskLaunchIntentId: null,
          runKind: "scratch",
          flowVersion: "scratch",
          flowRevision: "manual",
          status: "Pending",
          createdByUserId: userId,
        });
        await tx.insert(schema.runSessions).values({
          id: randomUUID(),
          runId,
          sessionName: "default",
          runnerId: runnerRow.id,
          runnerSnapshot: {
            id: runnerRow.id,
            adapter: "claude",
            model: "claude-sonnet-4-6",
            capabilityAgent: "claude",
            provider: runnerRow.provider,
          } as never,
        });
        await tx.insert(schema.scratchRuns).values({
          runId,
          projectId,
          initialPrompt: "",
          baseBranch: "main",
          baseCommit: "6".repeat(40),
          dialogStatus: "Starting",
          preCreateStage: "ready_for_create",
          preCreateDeadlineAt: new Date(now.getTime() + 10 * 60_000),
          preCreateIntent: intent,
          createdByUserId: userId,
        });
        const placement = await mintPlacement(tx as never, {
          runId,
          reason: "launch",
          host: hostRow,
        });
        const adopted = await fake.transport.adoptWorkspace(
          buildEnvelope({
            commandId: randomUUID(),
            kind: "workspace.adopt",
            hostKey: hostRow.hostKey,
            runId,
            assignmentId: placement.id,
            assignmentEpoch: placement.epoch,
            payload: {
              runId,
              projectSlug: `sid-proj-${projectId.slice(0, 8)}`,
              kind: "directory",
              path: `/host-owned-only/${runId}`,
            },
          }),
        );
        const capReason = await reserveRunHostCapacity(tx as never, runId);
        expect(capReason).toBeNull();
        await tx.insert(schema.workspaces).values({
          id: workspaceId,
          runId,
          projectId,
          branch: `maister/scratch-${runId.slice(0, 8)}`,
          baseBranch: "main",
          baseCommit: "6".repeat(40),
          targetBranch: "main",
          ownershipKind: "host_owned",
          executionHostId: hostRow.id,
          executionWorkspaceId: null,
          preparationAssignmentId: placement.id,
          workspaceGeneration: 1,
          workspaceMaterializationGeneration: null,
          workspaceInputDigest: contentDigest({ runId }),
        });
        await tx.insert(schema.workspaceInputCaptures).values({
          workspaceId,
          originUserId: userId,
          ...encodeWorkspaceInputCapture([]),
        });
        await tx
          .update(schema.workspaces)
          .set({
            executionWorkspaceId: adopted.executionWorkspaceId,
            workspaceMaterializationGeneration: 1,
          })
          .where(eq(schema.workspaces.id, workspaceId));
        await tx
          .update(schema.executionAssignments)
          .set({ executionWorkspaceId: adopted.executionWorkspaceId })
          .where(eq(schema.executionAssignments.id, placement.id));
      });

      runEventWakeBus.wakeProjection();

      await expect
        .poll(
          async () => {
            const [row] = await testDb.db
              .select({
                runStatus: schema.runs.status,
                preCreateStage: schema.scratchRuns.preCreateStage,
                dialogStatus: schema.scratchRuns.dialogStatus,
              })
              .from(schema.runs)
              .innerJoin(
                schema.scratchRuns,
                eq(schema.scratchRuns.runId, schema.runs.id),
              )
              .where(eq(schema.runs.id, runId));
            return row;
          },
          { timeout: 10_000, interval: 50 },
        )
        .toEqual({
          runStatus: "Running",
          preCreateStage: "create_issued",
          dialogStatus: "WaitingForUser",
        });
    } finally {
      await worker.stop();
      await testDb.db
        .update(schema.runs)
        .set({ status: "Done", endedAt: new Date() })
        .where(eq(schema.runs.id, runId));
    }
  });

  // Phase 3 review regression: platform MCP trust gate, reconcile grace protection vs 120s pre-create lease, and prompt-dispatch failure recovery
  it("IT-SID-08(e): enforces platform MCP trust gate on host-owned create, protects claimed_for_create past 90s reconcile grace, and routes prompt failures through failScratchMessageTurn", async () => {
    const mcpId = `untrusted-mcp-${randomUUID().slice(0, 8)}`;
    const runIdMcp = randomUUID();
    const runIdReconcile = randomUUID();
    const runIdPromptFail = randomUUID();
    const now = new Date();

    await testDb.db.insert(schema.platformMcpServers).values({
      id: mcpId,
      description: "Untrusted platform MCP",
      transport: "stdio",
      command: "npx",
      args: ["-y", "untrusted-mcp"],
      trustStatus: "untrusted",
    });

    const seedClaimedHostOwnedScratch = async (args: {
      runId: string;
      leaseToken: string;
      leaseExpiresAt: Date;
      resumeStartedAt: Date;
      hasInitialPrompt: boolean;
      messageId: string | null;
      supported?: ReadonlyArray<Record<string, unknown>>;
    }) => {
      const wsId = randomUUID();
      const setup = await prepareHostOwnedScratchSetup(testDb.db as never, {
        projectId,
        runId: args.runId,
        executor: {
          agent: "claude",
          model: "claude-sonnet-4-6",
          executorRefId: runnerRow.id,
        },
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
        profile: minimalResolvedProfile(
          "5".repeat(64),
          args.supported ?? [],
        ) as never,
      });
      const intent = buildScratchPreCreateIntent({
        hasInitialPrompt: args.hasInitialPrompt,
        messageId: args.messageId,
        rawPrompt: args.hasInitialPrompt ? "Run safety check" : "",
        prompt: args.hasInitialPrompt ? "Run safety check" : "",
        policy: { workMode: "auto", reasoningEffort: "high", planMode: "off" },
        profileDigest: "5".repeat(64),
        setup,
      });

      await testDb.db.transaction(async (tx) => {
        await tx.insert(schema.runs).values({
          id: args.runId,
          projectId,
          runKind: "scratch",
          flowVersion: "scratch",
          flowRevision: "manual",
          status: "Pending",
          createdByUserId: userId,
        });
        await tx.insert(schema.runSessions).values({
          id: randomUUID(),
          runId: args.runId,
          sessionName: "default",
          runnerId: runnerRow.id,
          runnerSnapshot: {
            id: runnerRow.id,
            adapter: "claude",
            model: "claude-sonnet-4-6",
            capabilityAgent: "claude",
            provider: runnerRow.provider,
          } as never,
        });
        await tx.insert(schema.scratchRuns).values({
          runId: args.runId,
          projectId,
          initialPrompt: args.hasInitialPrompt ? "Run safety check" : "",
          baseBranch: "main",
          baseCommit: "5".repeat(40),
          dialogStatus: "Starting",
          preCreateStage: "claimed_for_create",
          preCreateLeaseToken: args.leaseToken,
          preCreateLeaseExpiresAt: args.leaseExpiresAt,
          preCreateDeadlineAt: new Date(now.getTime() + 15 * 60_000),
          preCreateAttempts: 1,
          preCreateIntent: intent,
          createdByUserId: userId,
        });
        if (args.messageId) {
          await tx.insert(schema.runMessages).values({
            id: args.messageId,
            runId: args.runId,
            sequence: 1,
            role: "user",
            content: "Run safety check",
            senderUserId: userId,
            delivery: "prompted",
          });
        }
        const placement = await mintPlacement(tx as never, {
          runId: args.runId,
          reason: "launch",
          host: hostRow,
        });
        const adopted = await fake.transport.adoptWorkspace(
          buildEnvelope({
            commandId: randomUUID(),
            kind: "workspace.adopt",
            hostKey: hostRow.hostKey,
            runId: args.runId,
            assignmentId: placement.id,
            assignmentEpoch: placement.epoch,
            payload: {
              runId: args.runId,
              projectSlug: `sid-proj-${projectId.slice(0, 8)}`,
              kind: "directory",
              path: `/host-owned-only/${args.runId}`,
            },
          }),
        );
        await tx.insert(schema.workspaces).values({
          id: wsId,
          runId: args.runId,
          projectId,
          branch: `maister/scratch-${args.runId.slice(0, 8)}`,
          baseBranch: "main",
          baseCommit: "5".repeat(40),
          targetBranch: "main",
          ownershipKind: "host_owned",
          executionHostId: hostRow.id,
          executionWorkspaceId: null,
          preparationAssignmentId: placement.id,
          workspaceGeneration: 1,
          workspaceMaterializationGeneration: null,
          workspaceInputDigest: contentDigest({ runId: args.runId }),
        });
        await tx.insert(schema.workspaceInputCaptures).values({
          workspaceId: wsId,
          originUserId: userId,
          ...encodeWorkspaceInputCapture([]),
        });
        await tx
          .update(schema.workspaces)
          .set({
            executionWorkspaceId: adopted.executionWorkspaceId,
            workspaceMaterializationGeneration: 1,
          })
          .where(eq(schema.workspaces.id, wsId));
        await tx
          .update(schema.executionAssignments)
          .set({ executionWorkspaceId: adopted.executionWorkspaceId })
          .where(eq(schema.executionAssignments.id, placement.id));
        await tx
          .update(schema.runs)
          .set({ status: "Running", resumeStartedAt: args.resumeStartedAt })
          .where(eq(schema.runs.id, args.runId));
      });
    };

    try {
      // 1. Untrusted platform MCP must be withheld (never executed on host)
      const mcpLease = randomUUID();
      await seedClaimedHostOwnedScratch({
        runId: runIdMcp,
        leaseToken: mcpLease,
        leaseExpiresAt: new Date(now.getTime() + 120_000),
        resumeStartedAt: now,
        hasInitialPrompt: false,
        messageId: null,
        supported: [
          {
            kind: "mcp",
            capabilityRefId: mcpId,
            source: "platform",
            slug: mcpId,
            title: "Untrusted MCP",
            enforcementMode: "supported",
            material: {
              kind: "mcp",
              transport: "stdio",
              command: "npx",
              args: ["-y", "untrusted-mcp"],
            },
          },
        ],
      });

      const mcpRes = await dispatchOwnedScratchCreate(runIdMcp, {
        db: testDb.db as never,
        leaseToken: mcpLease,
        executionHosts: hosts,
      });
      expect(mcpRes).toMatchObject({ outcome: "dispatched", prompted: false });

      const createCall = fake
        .callsOf("createSession")
        .find((c) => c.envelope?.fence.runId === runIdMcp);
      const sentMcpNames = (
        (createCall?.envelope?.payload as { mcpServers?: Array<{ name: string }> })
          ?.mcpServers ?? []
      ).map((s) => s.name);
      expect(sentMcpNames).not.toContain(mcpId);

      const [mcpRunRow] = await testDb.db
        .select({ withheldMcps: schema.runs.withheldMcps })
        .from(schema.runs)
        .where(eq(schema.runs.id, runIdMcp));
      expect(mcpRunRow?.withheldMcps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ refId: mcpId, reason: "platform-untrusted" }),
        ]),
      );

      // 2. Reconcile sweep at t = 95s (past 90s default grace, before 120s lease) MUST NOT crash;
      //    sweep at t = 125s (after lease expiry) MUST recover & dispatch create cleanly.
      const reconcileLease = randomUUID();
      const t0 = new Date(now.getTime() - 95_000);
      const leaseExpiry = new Date(t0.getTime() + 120_000); // now + 25s
      await seedClaimedHostOwnedScratch({
        runId: runIdReconcile,
        leaseToken: reconcileLease,
        leaseExpiresAt: leaseExpiry,
        resumeStartedAt: t0,
        hasInitialPrompt: false,
        messageId: null,
      });

      await runReconcileSweep({
        db: testDb.db as never,
        executionHosts: hosts,
        now: () => now,
      });
      const [midReconcile] = await testDb.db
        .select({
          status: schema.runs.status,
          preCreateStage: schema.scratchRuns.preCreateStage,
          dialogStatus: schema.scratchRuns.dialogStatus,
        })
        .from(schema.runs)
        .innerJoin(
          schema.scratchRuns,
          eq(schema.scratchRuns.runId, schema.runs.id),
        )
        .where(eq(schema.runs.id, runIdReconcile));
      expect(midReconcile).toEqual({
        status: "Running",
        preCreateStage: "claimed_for_create",
        dialogStatus: "Starting",
      });

      // Advance past lease expiry (t0 + 125s): sweep reclaims, refreshes resumeStartedAt & completes create
      const afterExpiry = new Date(t0.getTime() + 125_000);
      await runReconcileSweep({
        db: testDb.db as never,
        executionHosts: hosts,
        now: () => afterExpiry,
      });
      const [afterReconcile] = await testDb.db
        .select({
          status: schema.runs.status,
          preCreateStage: schema.scratchRuns.preCreateStage,
          dialogStatus: schema.scratchRuns.dialogStatus,
        })
        .from(schema.runs)
        .innerJoin(
          schema.scratchRuns,
          eq(schema.scratchRuns.runId, schema.runs.id),
        )
        .where(eq(schema.runs.id, runIdReconcile));
      expect(afterReconcile).toEqual({
        status: "Running",
        preCreateStage: "create_issued",
        dialogStatus: "WaitingForUser",
      });

      // 3. Prompt dispatch failure routes through failScratchMessageTurn (no stranded Running dialog)
      const failLease = randomUUID();
      const failMsgId = randomUUID();
      await seedClaimedHostOwnedScratch({
        runId: runIdPromptFail,
        leaseToken: failLease,
        leaseExpiresAt: new Date(now.getTime() + 120_000),
        resumeStartedAt: now,
        hasInitialPrompt: true,
        messageId: failMsgId,
      });
      fake.setPromptBehavior(async () => {
        throw new MaisterError("EXECUTOR_UNAVAILABLE", "transient prompt outage");
      });
      try {
        await expect(
          dispatchOwnedScratchCreate(runIdPromptFail, {
            db: testDb.db as never,
            leaseToken: failLease,
            executionHosts: hosts,
          }),
        ).rejects.toThrow(MaisterError);
      } finally {
        fake.setPromptBehavior(async () => ({
          stopReason: "end_turn",
          meta: null,
        }));
      }

      const [afterPromptFail] = await testDb.db
        .select({
          runStatus: schema.runs.status,
          dialogStatus: schema.scratchRuns.dialogStatus,
          preCreateStage: schema.scratchRuns.preCreateStage,
        })
        .from(schema.runs)
        .innerJoin(
          schema.scratchRuns,
          eq(schema.scratchRuns.runId, schema.runs.id),
        )
        .where(eq(schema.runs.id, runIdPromptFail));
      expect(afterPromptFail?.preCreateStage).toBe("create_issued");
      // Terminal prompt failure routes through failScratchMessageTurn -> Crashed (never stranded Running)
      expect(afterPromptFail?.dialogStatus).toBe("Crashed");
      expect(afterPromptFail?.runStatus).toBe("Crashed");
    } finally {
      for (const id of [runIdMcp, runIdReconcile, runIdPromptFail]) {
        await testDb.db
          .update(schema.runs)
          .set({ status: "Done", endedAt: new Date() })
          .where(eq(schema.runs.id, id));
      }
      await testDb.db
        .delete(schema.platformMcpServers)
        .where(eq(schema.platformMcpServers.id, mcpId));
    }
  });

  // Phase 3 Round 2 review regressions: atomic pre-create lease fencing inside markScratchCrashed & deferred onAdmitted create_issued transition
  it("IT-SID-08(f): stale lease/post-create blocks are atomic no-ops and pre-issueCommand preparePayload failures keep claimed_for_create recoverable", async () => {
    const runIdFence = randomUUID();
    const runIdPreCommit = randomUUID();
    const lateRunId = randomUUID();
    const now = new Date();

    const seedClaimed = async (runId: string, leaseToken: string) => {
      const wsId = randomUUID();
      const setup = await prepareHostOwnedScratchSetup(testDb.db as never, {
        projectId,
        runId,
        executor: {
          agent: "claude",
          model: "claude-sonnet-4-6",
          executorRefId: runnerRow.id,
        },
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
        profile: minimalResolvedProfile("4".repeat(64)) as never,
      });
      const intent = buildScratchPreCreateIntent({
        hasInitialPrompt: false,
        messageId: null,
        rawPrompt: "",
        prompt: "",
        policy: { workMode: "auto", reasoningEffort: "high", planMode: "off" },
        profileDigest: "4".repeat(64),
        setup,
      });

      let assignmentId = "";
      await testDb.db.transaction(async (tx) => {
        await tx.insert(schema.runs).values({
          id: runId,
          projectId,
          runKind: "scratch",
          flowVersion: "scratch",
          flowRevision: "manual",
          status: "Pending",
          createdByUserId: userId,
        });
        await tx.insert(schema.runSessions).values({
          id: randomUUID(),
          runId,
          sessionName: "default",
          runnerId: runnerRow.id,
          runnerSnapshot: {
            id: runnerRow.id,
            adapter: "claude",
            model: "claude-sonnet-4-6",
            capabilityAgent: "claude",
            provider: runnerRow.provider,
          } as never,
        });
        await tx.insert(schema.scratchRuns).values({
          runId,
          projectId,
          initialPrompt: "",
          baseBranch: "main",
          baseCommit: "4".repeat(40),
          dialogStatus: "Starting",
          preCreateStage: "claimed_for_create",
          preCreateLeaseToken: leaseToken,
          preCreateLeaseExpiresAt: new Date(now.getTime() + 120_000),
          preCreateDeadlineAt: new Date(now.getTime() + 15 * 60_000),
          preCreateAttempts: 1,
          preCreateIntent: intent,
          createdByUserId: userId,
        });
        const placement = await mintPlacement(tx as never, {
          runId,
          reason: "launch",
          host: hostRow,
        });
        assignmentId = placement.id;
        const adopted = await fake.transport.adoptWorkspace(
          buildEnvelope({
            commandId: randomUUID(),
            kind: "workspace.adopt",
            hostKey: hostRow.hostKey,
            runId,
            assignmentId: placement.id,
            assignmentEpoch: placement.epoch,
            payload: {
              runId,
              projectSlug: `sid-proj-${projectId.slice(0, 8)}`,
              kind: "directory",
              path: `/host-owned-only/${runId}`,
            },
          }),
        );
        await tx.insert(schema.workspaces).values({
          id: wsId,
          runId,
          projectId,
          branch: `maister/scratch-${runId.slice(0, 8)}`,
          baseBranch: "main",
          baseCommit: "4".repeat(40),
          targetBranch: "main",
          ownershipKind: "host_owned",
          executionHostId: hostRow.id,
          executionWorkspaceId: null,
          preparationAssignmentId: placement.id,
          workspaceGeneration: 1,
          workspaceMaterializationGeneration: null,
          workspaceInputDigest: contentDigest({ runId }),
        });
        await tx.insert(schema.workspaceInputCaptures).values({
          workspaceId: wsId,
          originUserId: userId,
          ...encodeWorkspaceInputCapture([]),
        });
        await tx
          .update(schema.workspaces)
          .set({
            executionWorkspaceId: adopted.executionWorkspaceId,
            workspaceMaterializationGeneration: 1,
          })
          .where(eq(schema.workspaces.id, wsId));
        await tx
          .update(schema.executionAssignments)
          .set({ executionWorkspaceId: adopted.executionWorkspaceId })
          .where(eq(schema.executionAssignments.id, placement.id));
        await tx
          .update(schema.runs)
          .set({ status: "Running", resumeStartedAt: now })
          .where(eq(schema.runs.id, runId));
      });
      return assignmentId;
    };

    try {
      // 1. Atomic pre-create lease fence inside markScratchCrashed
      const activeToken = randomUUID();
      const staleToken = randomUUID();
      const fenceAssignmentId = await seedClaimed(runIdFence, activeToken);

      const staleRes = await markScratchCrashed({
        db: testDb.db as never,
        runId: runIdFence,
        expectedAssignmentId: fenceAssignmentId,
        err: new MaisterError("EXECUTOR_UNAVAILABLE", "stale worker block"),
        terminal: "failed",
        preCreateFence: {
          mode: "claimed_for_create",
          leaseToken: staleToken,
        },
      });
      expect(staleRes).toEqual({ applied: false });

      const [stillClaimed] = await testDb.db
        .select({
          runStatus: schema.runs.status,
          preCreateStage: schema.scratchRuns.preCreateStage,
          preCreateLeaseToken: schema.scratchRuns.preCreateLeaseToken,
          assignmentState: schema.executionAssignments.state,
        })
        .from(schema.runs)
        .innerJoin(
          schema.scratchRuns,
          eq(schema.scratchRuns.runId, schema.runs.id),
        )
        .innerJoin(
          schema.executionAssignments,
          eq(schema.executionAssignments.id, schema.runs.executionAssignmentId),
        )
        .where(eq(schema.runs.id, runIdFence));
      expect(stillClaimed).toEqual({
        runStatus: "Running",
        preCreateStage: "claimed_for_create",
        preCreateLeaseToken: activeToken,
        assignmentState: "active",
      });

      // Now finish create -> WaitingForUser + create_issued; a racing deadline/stale block MUST be a strict no-op
      const created = await dispatchOwnedScratchCreate(runIdFence, {
        db: testDb.db as never,
        leaseToken: activeToken,
        executionHosts: hosts,
      });
      expect(created).toMatchObject({ outcome: "dispatched", prompted: false });

      for (const mode of ["claimed_for_create", "create_failed"] as const) {
        const postCreateBlock = await markScratchCrashed({
          db: testDb.db as never,
          runId: runIdFence,
          expectedAssignmentId: fenceAssignmentId,
          err: new MaisterError("EXECUTOR_UNAVAILABLE", "late racing block"),
          terminal: "failed",
          preCreateFence: { mode, leaseToken: activeToken },
        });
        expect(postCreateBlock).toEqual({ applied: false });
      }

      const [stillLive] = await testDb.db
        .select({
          runStatus: schema.runs.status,
          dialogStatus: schema.scratchRuns.dialogStatus,
          preCreateStage: schema.scratchRuns.preCreateStage,
          assignmentState: schema.executionAssignments.state,
        })
        .from(schema.runs)
        .innerJoin(
          schema.scratchRuns,
          eq(schema.scratchRuns.runId, schema.runs.id),
        )
        .innerJoin(
          schema.executionAssignments,
          eq(schema.executionAssignments.id, schema.runs.executionAssignmentId),
        )
        .where(eq(schema.runs.id, runIdFence));
      expect(stillLive).toEqual({
        runStatus: "Running",
        dialogStatus: "WaitingForUser",
        preCreateStage: "create_issued",
        assignmentState: "active",
      });

      // 2. Pre-issueCommand failure in preparePayload must NOT flip pre_create_stage to create_issued
      //    and must recover cleanly after lease expiry into a single session.create
      const preToken = randomUUID();
      await seedClaimed(runIdPreCommit, preToken);

      const facadeSpy = vi
        .spyOn(knowledgeCredential, "issueScratchKnowledgeFacade")
        .mockRejectedValueOnce(
          new MaisterError("EXECUTOR_UNAVAILABLE", "transient preparePayload outage"),
        );
      try {
        const firstTry = await dispatchOwnedScratchCreate(runIdPreCommit, {
          db: testDb.db as never,
          leaseToken: preToken,
          executionHosts: hosts,
        });
        expect(firstTry).toEqual({
          outcome: "pending",
          reason: "pre_create_retryable",
        });
      } finally {
        facadeSpy.mockRestore();
      }

      const [afterPreFailure] = await testDb.db
        .select({
          runStatus: schema.runs.status,
          preCreateStage: schema.scratchRuns.preCreateStage,
          preCreateLeaseToken: schema.scratchRuns.preCreateLeaseToken,
        })
        .from(schema.runs)
        .innerJoin(
          schema.scratchRuns,
          eq(schema.scratchRuns.runId, schema.runs.id),
        )
        .where(eq(schema.runs.id, runIdPreCommit));
      expect(afterPreFailure).toEqual({
        runStatus: "Running",
        preCreateStage: "claimed_for_create",
        preCreateLeaseToken: preToken,
      });

      const createCmdsBefore = await testDb.db
        .select({ id: schema.executionCommands.id })
        .from(schema.executionCommands)
        .where(
          and(
            eq(schema.executionCommands.runId, runIdPreCommit),
            eq(schema.executionCommands.kind, "session.create"),
          ),
        );
      expect(createCmdsBefore).toHaveLength(0);

      // Expire lease -> recoverExpiredScratchPreCreateClaims reclaims & completes create once
      await testDb.db
        .update(schema.scratchRuns)
        .set({ preCreateLeaseExpiresAt: new Date(now.getTime() - 5_000) })
        .where(eq(schema.scratchRuns.runId, runIdPreCommit));

      const recovered = await recoverExpiredScratchPreCreateClaims(
        testDb.db as never,
        { executionHosts: hosts, runId: runIdPreCommit },
      );
      expect(recovered).toBe(1);

      const [afterRecovery] = await testDb.db
        .select({
          runStatus: schema.runs.status,
          dialogStatus: schema.scratchRuns.dialogStatus,
          preCreateStage: schema.scratchRuns.preCreateStage,
        })
        .from(schema.runs)
        .innerJoin(
          schema.scratchRuns,
          eq(schema.scratchRuns.runId, schema.runs.id),
        )
        .where(eq(schema.runs.id, runIdPreCommit));
      expect(afterRecovery).toEqual({
        runStatus: "Running",
        dialogStatus: "WaitingForUser",
        preCreateStage: "create_issued",
      });
      expect(
        fake
          .callsOf("createSession")
          .filter((c) => c.envelope?.fence.runId === runIdPreCommit),
      ).toHaveLength(1);

      // 3. Stale !admitted pre-admission worker failing with a non-EXECUTOR_UNAVAILABLE error
      //    while another worker has already transitioned the row to create_issued + Starting
      //    MUST be an atomic no-op (never crash the live in-flight create or release assignment).
      const runIdStaleRace = randomUUID();
      const staleWorkerToken = randomUUID();
      await seedClaimed(runIdStaleRace, staleWorkerToken);

      const raceSpy = vi
        .spyOn(knowledgeCredential, "issueScratchKnowledgeFacade")
        .mockImplementationOnce(async () => {
          // Concurrently, Worker 2 reclaimed the lease, admitted session.create, and is
          // awaiting transport.createSession (pre_create_stage = 'create_issued', dialogStatus = 'Starting').
          await testDb.db
            .update(schema.scratchRuns)
            .set({
              preCreateStage: "create_issued",
              preCreateLeaseToken: null,
              preCreateLeaseExpiresAt: null,
              updatedAt: new Date(),
            })
            .where(eq(schema.scratchRuns.runId, runIdStaleRace));
          throw new Error("stale pre-admission network glitch");
        });
      try {
        const staleOutcome = await dispatchOwnedScratchCreate(runIdStaleRace, {
          db: testDb.db as never,
          leaseToken: staleWorkerToken,
          executionHosts: hosts,
        });
        expect(staleOutcome).toEqual({
          outcome: "skipped",
          reason: "lease_mismatch",
        });
      } finally {
        raceSpy.mockRestore();
      }

      const [inflightCreate] = await testDb.db
        .select({
          runStatus: schema.runs.status,
          dialogStatus: schema.scratchRuns.dialogStatus,
          preCreateStage: schema.scratchRuns.preCreateStage,
          assignmentState: schema.executionAssignments.state,
        })
        .from(schema.runs)
        .innerJoin(
          schema.scratchRuns,
          eq(schema.scratchRuns.runId, schema.runs.id),
        )
        .innerJoin(
          schema.executionAssignments,
          eq(schema.executionAssignments.id, schema.runs.executionAssignmentId),
        )
        .where(eq(schema.runs.id, runIdStaleRace));
      expect(inflightCreate).toEqual({
        runStatus: "Running",
        dialogStatus: "Starting",
        preCreateStage: "create_issued",
        assignmentState: "active",
      });

      await testDb.db
        .update(schema.runs)
        .set({ status: "Done", endedAt: new Date() })
        .where(eq(schema.runs.id, runIdStaleRace));

      // The first worker finishes preparing after the successor's empty create
      // and a later turn. It must leave that turn's diagnostics untouched.
      const originalIssue = knowledgeCredential.issueScratchKnowledgeFacade;
      const resumeAfterRecovery = vi
        .spyOn(knowledgeCredential, "issueScratchKnowledgeFacade")
        .mockImplementationOnce(async (db, client) => {
          const facade = await originalIssue(db, client);

          await db
            .update(schema.scratchRuns)
            .set({ preCreateLeaseExpiresAt: new Date(now.getTime() - 5_000) })
            .where(eq(schema.scratchRuns.runId, lateRunId));
          expect(
            await recoverExpiredScratchPreCreateClaims(db, {
              executionHosts: hosts,
              runId: lateRunId,
            }),
          ).toBe(1);
          const advanced = await db
            .update(schema.scratchRuns)
            .set({ errorCode: "CONFLICT", errorMessage: "later turn" })
            .where(
              and(
                eq(schema.scratchRuns.runId, lateRunId),
                eq(schema.scratchRuns.preCreateStage, "create_issued"),
                eq(schema.scratchRuns.dialogStatus, "WaitingForUser"),
              ),
            )
            .returning({ id: schema.scratchRuns.runId });

          expect(advanced).toHaveLength(1);

          return facade;
        });
      const lateToken = randomUUID();
      let result: Awaited<ReturnType<typeof dispatchOwnedScratchCreate>>;

      try {
        await seedClaimed(lateRunId, lateToken);
        result = await dispatchOwnedScratchCreate(lateRunId, {
          db: testDb.db as never,
          leaseToken: lateToken,
          executionHosts: hosts,
        });
      } finally {
        resumeAfterRecovery.mockRestore();
      }
      const [laterTurn] = await testDb.db
        .select({
          status: schema.scratchRuns.dialogStatus,
          message: schema.scratchRuns.errorMessage,
        })
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, lateRunId));

      expect(laterTurn).toEqual({
        status: "WaitingForUser",
        message: "later turn",
      });
      expect(result).toMatchObject({ outcome: "skipped" });
      expect(
        fake
          .callsOf("createSession")
          .filter((c) => c.envelope?.fence.runId === lateRunId),
      ).toHaveLength(1);
    } finally {
      for (const id of [runIdFence, runIdPreCommit, lateRunId]) {
        await testDb.db
          .update(schema.runs)
          .set({ status: "Done", endedAt: new Date() })
          .where(eq(schema.runs.id, id));
      }
    }
  });
});
