// ADR-245: Durable Scratch Run input delivery, placement, dispatch, and
// settlement integration suite (registered in laneSuites.web).

import { createHash, randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

import { STRUCTURED_ASK_UPLOAD_OBJECT_NAME } from "../../../../runtime/object-integrity";
import { WORKSPACE_TERMINAL_EVENT } from "../../../../runtime/workspace-prepare";

import { contentDigest } from "@/lib/evaluations/digest";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { buildEnvelope } from "@/lib/execution-host/ledger";
import { reserveHostWorkspace } from "@/lib/execution-host/workspace-preparation";
import { encodeWorkspaceInputCapture } from "@/lib/execution-host/workspace-input-capture";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { applyWorkspaceEvidence } from "@/lib/execution-host/events/workspace-prepare-projector";
import { startTaskLaunchWorker } from "@/lib/tasks/launch-worker";
import {
  mintPlacement,
  type ExecutionHosts,
  type ExecutionHostTransport,
} from "@/lib/execution-host";
import { deterministicRuntimeObjectId } from "@/lib/execution-host/runtime-objects";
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
import {
  advancePendingScratchWorkPass,
  reconcileExpiredPendingScratchDeadlines,
} from "@/lib/scratch-runs/pending-recovery";
import * as knowledgeCredential from "@/lib/scratch-runs/knowledge-credential";
import {
  assertScratchTurnProvenUnsent,
  rebindScratchQuestionMediaForEpoch,
  rebindScratchTurnUploadsForEpoch,
} from "@/lib/scratch-runs/epoch-rebind";
import {
  readScratchQuestionMediaForPrompt,
  scratchAskRebindObjectId,
} from "@/lib/scratch-runs/question-media-delivery";
import {
  launchScratchRun,
  markScratchCrashed,
  sendScratchUserMessage,
} from "@/lib/scratch-runs/service";
import {
  applicationLifecycle,
  registerApplicationLifecycle,
} from "@/lib/server-lifecycle";
import { pgErrorOf } from "@/lib/db/pg-error";
import { launchBranches } from "@/lib/execution-host/project-repository-view";
import { resolveScratchLaunchPlacementOptions } from "@/lib/scratch-runs/placement";
import {
  scratchLaunchInputSchema,
  scratchMessageInputSchema,
} from "@/lib/scratch-runs/types";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { readyExecutionHostCapabilities } from "@/test-support/supervisor-health-fixture";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import { seedReadyProjectSupervisor } from "@/test-support/retained-outbound-host";
import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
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

const authState = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/auth", () => ({
  auth: async () =>
    authState.userId ? { user: { id: authState.userId } } : null,
}));
vi.mock("@/lib/db/client", () => ({
  getDb: () => testDb.db,
}));

const outboundTransports = new Map<string, ExecutionHostTransport>();
let priorLifecycle: ReturnType<typeof applicationLifecycle>;

beforeAll(async () => {
  testDb = await startMainPostgresTestDb({
    databaseName: "scratch_input_delivery",
  });
  userId = randomUUID();
  authState.userId = userId;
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
  priorLifecycle = applicationLifecycle();
  registerApplicationLifecycle({
    quiesce: () => {},
    drain: async () => {},
    outboundExecutionHostTransport: (targetHostId) => {
      const transport = outboundTransports.get(targetHostId);

      if (!transport) {
        throw new Error(`Unexpected outbound transport: ${targetHostId}`);
      }

      return transport;
    },
    openExecutionHostObject: async (_hostId, objectId, options) =>
      fake.transport.openRuntimeObjectContent(objectId, options),
  });
});

afterEach(() => {
  fake?.setPromptBehavior(async () => ({ stopReason: "end_turn", meta: null }));
  vi.unstubAllEnvs();
});

afterAll(async () => {
  if (priorLifecycle) {
    registerApplicationLifecycle(priorLifecycle);
  } else {
    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for("maister.application-lifecycle.v1")
    ];
  }
  await testDb?.stop();
});

describe("Scratch input delivery — placement, pre-create dispatch, epoch rebind, and request-id deduplication", () => {
  // T16/T21: placement validation & requestId / launchKey mutual exclusion
  it("IT-SID-07(a): scratchLaunchInputSchema accepts taskLaunchPlacementSchema placement, rejects malformed placement, accepts requestId, and rejects launchKey + requestId", () => {
    const parsedAny = scratchLaunchInputSchema.parse({
      projectId,
      baseBranch: "main",
      prompt: "Run on any eligible supervisor",
      placement: { kind: "anyEligible" },
    }) as Record<string, unknown>;

    expect(parsedAny.placement).toEqual({ kind: "anyEligible" });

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
    ).toThrow(ZodError);
    expect(() =>
      scratchLaunchInputSchema.parse({
        projectId,
        baseBranch: "main",
        prompt: "bad",
        placement: { kind: "pinned" },
      }),
    ).toThrow(ZodError);

    // Phase 4 (T21/T22): requestId UUID is accepted and mutually exclusive with launchKey
    const parsedWithReqId = scratchLaunchInputSchema.parse({
      projectId,
      baseBranch: "main",
      prompt: "with request id",
      requestId: randomUUID(),
    }) as Record<string, unknown>;

    expect(typeof parsedWithReqId.requestId).toBe("string");
    const bothKeys = scratchLaunchInputSchema.safeParse({
      projectId,
      baseBranch: "main",
      prompt: "both keys",
      launchKey: randomUUID(),
      requestId: randomUUID(),
    });

    expect(bothKeys.success).toBe(false);
    if (!bothKeys.success) {
      expect(bothKeys.error).toBeInstanceOf(ZodError);
      expect(bothKeys.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["requestId"],
            message: "launchKey_and_requestId_mutually_exclusive",
          }),
        ]),
      );
    }
    const parsedMsgWithReqId = scratchMessageInputSchema.parse({
      content: "with request id",
      requestId: randomUUID(),
    }) as Record<string, unknown>;

    expect(typeof parsedMsgWithReqId.requestId).toBe("string");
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

      // Ungranted/unknown pinned executionHostId MUST refuse uniformly with host_ineligible
      await expect(
        resolveScratchLaunchPlacementOptions(
          testDb.db as never,
          projRow!,
          userId,
          { kind: "pinned", executionHostId: randomUUID() },
        ),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        message: "The selected execution host is not eligible for this project",
        details: { reason: "host_ineligible" },
      });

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

      // Addressed branch discovery via production `launchBranches` filters out
      // another user's private Scratch branch and archive branches while keeping feature branches
      const otherUserId = randomUUID();
      const privateRunId = randomUUID();
      const privateCustomBranch = `scratch/other-user-${privateRunId.slice(0, 8)}`;

      await testDb.db.insert(schema.users).values({
        id: otherUserId,
        email: `other-sid07b-${otherUserId.slice(0, 8)}@example.test`,
        name: "Other Member",
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      });
      await testDb.db.insert(schema.projectMembers).values({
        projectId: remoteProjectId,
        userId: otherUserId,
        role: "member",
      });
      await testDb.db.transaction(async (tx) => {
        const privateAssignmentId = randomUUID();
        await declareStageDHostRegistryWriter(tx);
        await tx.insert(schema.runs).values({
          id: privateRunId,
          projectId: remoteProjectId,
          runKind: "scratch",
          flowVersion: "scratch",
          flowRevision: "manual",
          status: "Done",
          createdByUserId: otherUserId,
        });
        await tx.insert(schema.executionAssignments).values({
          id: privateAssignmentId,
          runId: privateRunId,
          executionHostId: hostId,
          epoch: 1,
          state: "released",
          placementReason: "launch",
          releasedReason: "run_terminal",
          endedAt: new Date(),
        });
        await tx.insert(schema.scratchRuns).values({
          runId: privateRunId,
          projectId: remoteProjectId,
          initialPrompt: "private work",
          baseBranch: "main",
          baseCommit: "a".repeat(40),
          dialogStatus: "Done",
          visibility: "private",
          createdByUserId: otherUserId,
        });
        await tx.insert(schema.workspaces).values({
          id: randomUUID(),
          projectId: remoteProjectId,
          runId: privateRunId,
          branch: privateCustomBranch,
          ownershipKind: "host_owned",
          executionHostId: hostId,
          preparationAssignmentId: privateAssignmentId,
          workspaceGeneration: 1,
          workspaceInputDigest: "b".repeat(64),
        });
      });

      const outFake = createFakeExecutionHost({
        hostKey: seeded.hostKey,
        bootId: seeded.bootId,
      });

      outboundTransports.set(hostId, {
        ...outFake.transport,
        listWorkspaceSourceRefs: async () => ({
          refs: [
            "refs/heads/main",
            "refs/heads/feature/remote-only-branch",
            `refs/heads/${privateCustomBranch}`,
            "refs/heads/maister/private-scratch/secret-run-id",
            "refs/heads/maister/archive/old-run",
          ],
          defaultRef: "main",
          nextCursor: null,
        }),
      });
      try {
        const discovered = await launchBranches(testDb.db as never, {
          projectId: remoteProjectId,
          actorId: userId,
          hostId,
          repoPath: null,
          addressed: true,
        });

        expect(discovered.branches).toEqual([
          "main",
          "feature/remote-only-branch",
        ]);
      } finally {
        outboundTransports.delete(hostId);
        await testDb.db
          .delete(schema.runs)
          .where(eq(schema.runs.id, privateRunId));
        await testDb.db
          .delete(schema.projectMembers)
          .where(eq(schema.projectMembers.userId, otherUserId));
        await testDb.db
          .delete(schema.users)
          .where(eq(schema.users.id, otherUserId));
      }
    } finally {
      await testDb.db
        .delete(schema.projects)
        .where(eq(schema.projects.id, remoteProjectId));
    }
  });

  // Promoted from Phase 0 RED witness in T21
  it("IT-SID-09(redaction): attachment validation errors never echo raw filenames or paths", () => {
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
  });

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

    const runnerSnapshot = {
      id: "runner-claude",
      adapter: "claude",
      model: "claude-sonnet-4-6",
      capabilityAgent: "claude",
      provider: runnerRow.provider,
    };
    const intent = buildScratchPreCreateIntent({
      runId,
      projectId,
      createdByUserId: userId,
      hasInitialPrompt: true,
      messageId,
      rawPrompt: "Check repository health",
      prompt: "Check repository health",
      policy: {
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
      },
      runnerId: "runner-claude",
      runnerSnapshot,
      baseCommit: "c".repeat(40),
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
          attempts: 1,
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
        await applyWorkspaceEvidence(
          tx as never,
          {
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
          } as never,
        );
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
        await applyWorkspaceEvidence(
          tx as never,
          {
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
          } as never,
        );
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
    const runnerSnapshot = {
      id: runner.id,
      adapter: "claude",
      model: "claude-sonnet-4-6",
      capabilityAgent: "claude",
      provider: runner.provider,
    };
    const intent = buildScratchPreCreateIntent({
      runId,
      projectId,
      createdByUserId: userId,
      hasInitialPrompt: true,
      messageId,
      rawPrompt: "Summarize workspace status",
      prompt: "Summarize workspace status",
      policy: {
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
      },
      runnerId: runner.id,
      runnerSnapshot,
      baseCommit: "b".repeat(40),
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
          runnerSnapshot: runnerSnapshot as never,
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
        await tx.insert(schema.scratchCapabilityProfiles).values({
          id: randomUUID(),
          runId,
          profileDigest: "9".repeat(64),
          materializedPath: null,
          selectedMcpIds: [],
          selectedSkillIds: [],
          selectedRuleIds: [],
          restrictions: {},
          adapterLaunch: {},
          downgradeNotes: {},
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
          workspaceInputDigest: intent.workspaceInputDigest,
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
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // 2. Race two C1 promoters on the SAME lone Pending Scratch Run at cap=1:
      //    exactly one winner, ZERO runFlow calls, exactly ONE createScratchRun call.
      const runFlowSpy = vi.fn(async () => undefined);
      const createScratchCalls: Array<{ id: string; leaseToken?: string }> = [];
      const createScratchSpy = vi.fn(
        async (id: string, leaseToken?: string) => {
          // Simulate worker dying right after C1 claim before session.create!
          createScratchCalls.push({ id, leaseToken });
        },
      );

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

      await vi.waitFor(() => {
        expect(createScratchCalls).toHaveLength(1);
      });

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

      await vi.waitFor(
        async () => {
          const [afterRecover] = await testDb.db
            .select({
              preCreateStage: schema.scratchRuns.preCreateStage,
              preCreateAttempts: schema.scratchRuns.preCreateAttempts,
              dialogStatus: schema.scratchRuns.dialogStatus,
            })
            .from(schema.scratchRuns)
            .where(eq(schema.scratchRuns.runId, runId));

          expect(afterRecover).toEqual({
            preCreateStage: "create_issued",
            preCreateAttempts: 2,
            dialogStatus: "WaitingForUser",
          });
        },
        { timeout: 5000 },
      );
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

  // T20 + B1: Empty-prompt host-owned Scratch Run -> WaitingForUser -> subsequent text turns on pathless workspace + sanitized SSE errors
  it("IT-SID-08(g): empty-prompt host-owned Scratch transitions to WaitingForUser, delivers subsequent text messages without local paths (B1), and redacts SSE errors", async () => {
    const runId = randomUUID();
    const workspaceId = randomUUID();
    const leaseToken = randomUUID();
    let handle!: string;
    const now = new Date();
    const runner = runnerRow;
    const runnerSnapshot = {
      id: runner.id,
      adapter: "claude",
      model: "claude-sonnet-4-6",
      capabilityAgent: "claude",
      provider: runner.provider,
    };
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
      runId,
      projectId,
      createdByUserId: userId,
      hasInitialPrompt: false,
      messageId: null,
      rawPrompt: "",
      prompt: "",
      policy: {
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
      },
      runnerId: runner.id,
      runnerSnapshot,
      baseCommit: "7".repeat(40),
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
          runnerSnapshot: runnerSnapshot as never,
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
        await tx.insert(schema.scratchCapabilityProfiles).values({
          id: randomUUID(),
          runId,
          profileDigest: "8".repeat(64),
          materializedPath: null,
          selectedMcpIds: [],
          selectedSkillIds: [],
          selectedRuleIds: [],
          restrictions: {},
          adapterLaunch: {},
          downgradeNotes: {},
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
          workspaceInputDigest: intent.workspaceInputDigest,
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

      // B1: Deliver first AND second subsequent text messages through production
      // `sendScratchUserMessage` on the pathless (`worktreePath: null`) workspace!
      const seenPrompts: string[] = [];

      fake.setPromptBehavior(async ({ envelope }) => {
        const payload = envelope?.payload as { prompt?: string } | undefined;

        if (typeof payload?.prompt === "string") {
          seenPrompts.push(payload.prompt);
        }

        return { stopReason: "end_turn", meta: null };
      });
      const firstReply = await sendScratchUserMessage({
        runId,
        body: {
          content: "First remote turn after empty launch",
          attachments: [],
        },
        operatorUserId: userId,
        executionHosts: hosts,
      });

      expect(firstReply).toMatchObject({
        delivery: "prompted",
        dialogStatus: "WaitingForUser",
      });

      const secondReply = await sendScratchUserMessage({
        runId,
        body: { content: "Second remote follow-up turn", attachments: [] },
        operatorUserId: userId,
        executionHosts: hosts,
      });

      expect(secondReply).toMatchObject({
        delivery: "prompted",
        dialogStatus: "WaitingForUser",
      });
      expect(seenPrompts).toHaveLength(2);
      expect(seenPrompts[0]).toContain("First remote turn after empty launch");
      expect(seenPrompts[1]).toContain("Second remote follow-up turn");

      // Remote file_path attachment on pathless workspace preserves evaluateHostCapability's
      // typed refusal reason (evidence_stale_or_missing -> EXECUTOR_UNAVAILABLE when default fake
      // lacks capabilityEvidence; workspace_file_ref_unsupported -> PRECONDITION when fresh
      // capabilityEvidence is present without workspaceFileRefV1).
      await expect(
        sendScratchUserMessage({
          runId,
          body: {
            content: "Attach file",
            attachments: [{ kind: "file_path", value: "README.md" }],
          },
          operatorUserId: userId,
          executionHosts: hosts,
        }),
      ).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "evidence_stale_or_missing" },
      });

      const [beforeHost] = await testDb.db
        .select({
          capabilities: schema.executionHosts.capabilities,
          lastBootId: schema.executionHosts.lastBootId,
        })
        .from(schema.executionHosts)
        .where(eq(schema.executionHosts.id, hostRow.id));

      await testDb.db
        .update(schema.executionHosts)
        .set({
          capabilities: {
            ...(beforeHost?.capabilities as Record<string, unknown>),
            workspaceFileRefV1: false,
            capabilityEvidence: {
              evidenceVersion: 1,
              sourceMode: "direct",
              bootId: beforeHost?.lastBootId ?? fake.identity.bootId,
              storeId: null,
              observedAt: new Date().toISOString(),
            },
          },
        })
        .where(eq(schema.executionHosts.id, hostRow.id));
      try {
        await expect(
          sendScratchUserMessage({
            runId,
            body: {
              content: "Attach file",
              attachments: [{ kind: "file_path", value: "README.md" }],
            },
            operatorUserId: userId,
            executionHosts: hosts,
          }),
        ).rejects.toMatchObject({
          code: "PRECONDITION",
          details: { reason: "workspace_file_ref_unsupported" },
        });
      } finally {
        await testDb.db
          .update(schema.executionHosts)
          .set({ capabilities: beforeHost?.capabilities ?? {} })
          .where(eq(schema.executionHosts.id, hostRow.id));
      }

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
    const runnerSnapshot = {
      id: runnerRow.id,
      adapter: "claude",
      model: "claude-sonnet-4-6",
      capabilityAgent: "claude",
      provider: runnerRow.provider,
    };
    const intent = buildScratchPreCreateIntent({
      runId,
      projectId,
      createdByUserId: userId,
      hasInitialPrompt: false,
      messageId: null,
      rawPrompt: "",
      prompt: "",
      policy: {
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
      },
      runnerId: runnerRow.id,
      runnerSnapshot,
      baseCommit: "6".repeat(40),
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
          runnerSnapshot: runnerSnapshot as never,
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
        await tx.insert(schema.scratchCapabilityProfiles).values({
          id: randomUUID(),
          runId,
          profileDigest: "6".repeat(64),
          materializedPath: null,
          selectedMcpIds: [],
          selectedSkillIds: [],
          selectedRuleIds: [],
          restrictions: {},
          adapterLaunch: {},
          downgradeNotes: {},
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
          workspaceInputDigest: intent.workspaceInputDigest,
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
      const runnerSnapshot = {
        id: runnerRow.id,
        adapter: "claude",
        model: "claude-sonnet-4-6",
        capabilityAgent: "claude",
        provider: runnerRow.provider,
      };
      const intent = buildScratchPreCreateIntent({
        runId: args.runId,
        projectId,
        createdByUserId: userId,
        hasInitialPrompt: args.hasInitialPrompt,
        messageId: args.messageId,
        rawPrompt: args.hasInitialPrompt ? "Run safety check" : "",
        prompt: args.hasInitialPrompt ? "Run safety check" : "",
        policy: { workMode: "auto", reasoningEffort: "high", planMode: "off" },
        runnerId: runnerRow.id,
        runnerSnapshot,
        baseCommit: "5".repeat(40),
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
          runnerSnapshot: runnerSnapshot as never,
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
        await tx.insert(schema.scratchCapabilityProfiles).values({
          id: randomUUID(),
          runId: args.runId,
          profileDigest: "5".repeat(64),
          materializedPath: null,
          selectedMcpIds: [],
          selectedSkillIds: [],
          selectedRuleIds: [],
          restrictions: {},
          adapterLaunch: {},
          downgradeNotes: {},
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
          workspaceInputDigest: intent.workspaceInputDigest,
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
          .set({
            status: "Running",
            startedAt: args.resumeStartedAt,
            resumeStartedAt: args.resumeStartedAt,
          })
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
        (
          createCall?.envelope?.payload as {
            mcpServers?: Array<{ name: string }>;
          }
        )?.mcpServers ?? []
      ).map((s) => s.name);

      expect(sentMcpNames).not.toContain(mcpId);

      const [mcpRunRow] = await testDb.db
        .select({ withheldMcps: schema.runs.withheldMcps })
        .from(schema.runs)
        .where(eq(schema.runs.id, runIdMcp));

      expect(mcpRunRow?.withheldMcps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            refId: mcpId,
            reason: "platform-untrusted",
          }),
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

      // The lease crosses its expiry after the dedicated recovery pass has
      // selected work, before generic no-session classification.
      const afterExpiry = new Date(t0.getTime() + 125_000);

      await runReconcileSweep({
        db: testDb.db as never,
        executionHosts: hosts,
        now: vi.fn(() => afterExpiry).mockReturnValueOnce(now),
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

      // The next recovery sweep reclaims the lease and completes create.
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
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "transient prompt outage",
        );
      });
      try {
        await expect(
          dispatchOwnedScratchCreate(runIdPromptFail, {
            db: testDb.db as never,
            leaseToken: failLease,
            executionHosts: hosts,
          }),
        ).rejects.toMatchObject({
          code: "ACP_PROTOCOL",
          message: "transient prompt outage",
        });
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
      const runnerSnapshot = {
        id: runnerRow.id,
        adapter: "claude",
        model: "claude-sonnet-4-6",
        capabilityAgent: "claude",
        provider: runnerRow.provider,
      };
      const intent = buildScratchPreCreateIntent({
        runId,
        projectId,
        createdByUserId: userId,
        hasInitialPrompt: false,
        messageId: null,
        rawPrompt: "",
        prompt: "",
        policy: { workMode: "auto", reasoningEffort: "high", planMode: "off" },
        runnerId: runnerRow.id,
        runnerSnapshot,
        baseCommit: "4".repeat(40),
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
          runnerSnapshot: runnerSnapshot as never,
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
        await tx.insert(schema.scratchCapabilityProfiles).values({
          id: randomUUID(),
          runId,
          profileDigest: "4".repeat(64),
          materializedPath: null,
          selectedMcpIds: [],
          selectedSkillIds: [],
          selectedRuleIds: [],
          restrictions: {},
          adapterLaunch: {},
          downgradeNotes: {},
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
          workspaceInputDigest: intent.workspaceInputDigest,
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
        .spyOn(knowledgeCredential, "prepareScratchKnowledgeFacade")
        .mockRejectedValueOnce(
          new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "transient preparePayload outage",
          ),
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
        .spyOn(knowledgeCredential, "prepareScratchKnowledgeFacade")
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
      const originalPrepare = knowledgeCredential.prepareScratchKnowledgeFacade;
      const resumeAfterRecovery = vi
        .spyOn(knowledgeCredential, "prepareScratchKnowledgeFacade")
        .mockImplementationOnce(async (db, client) => {
          const facade = await originalPrepare(db, client);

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

  // B2: Deterministic two-worker barrier inside preparePayload proves stale worker cannot revoke recovered session's credentials
  it("IT-SID-08(h): expired pre-create worker resumed after lease takeover yields without revoking or breaking recovered session MCP credentials (B2)", async () => {
    const runId = randomUUID();
    const messageId = randomUUID();
    const wsId = randomUUID();
    const worker1Token = randomUUID();
    const now = new Date();
    const runnerSnapshot = {
      id: runnerRow.id,
      adapter: "claude",
      model: "claude-sonnet-4-6",
      capabilityAgent: "claude",
      provider: runnerRow.provider,
    };

    const capSpy = vi.spyOn(fake.transport, "capabilities").mockResolvedValue({
      ...readyExecutionHostCapabilities(),
      workspaceProtocol: [1],
    });

    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", hostRow.hostKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:4199");
    vi.stubEnv("MAISTER_API_BASE_URL", "http://127.0.0.1:3000");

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
      profile: minimalResolvedProfile("b".repeat(64)) as never,
    });
    const intent = buildScratchPreCreateIntent({
      runId,
      projectId,
      createdByUserId: userId,
      hasInitialPrompt: true,
      messageId,
      rawPrompt: "Verify credential fencing under takeover",
      prompt: "Verify credential fencing under takeover",
      policy: { workMode: "auto", reasoningEffort: "high", planMode: "off" },
      runnerId: runnerRow.id,
      runnerSnapshot,
      baseCommit: "b".repeat(40),
      profileDigest: "b".repeat(64),
      setup,
    });

    let assignmentId = "";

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
          runnerId: runnerRow.id,
          runnerSnapshot: runnerSnapshot as never,
        });
        await tx.insert(schema.scratchRuns).values({
          runId,
          projectId,
          initialPrompt: "Verify credential fencing under takeover",
          baseBranch: "main",
          baseCommit: "b".repeat(40),
          dialogStatus: "Starting",
          preCreateStage: "claimed_for_create",
          preCreateLeaseToken: worker1Token,
          preCreateLeaseExpiresAt: new Date(now.getTime() + 120_000),
          preCreateDeadlineAt: new Date(now.getTime() + 15 * 60_000),
          preCreateAttempts: 1,
          preCreateIntent: intent,
          createdByUserId: userId,
        });
        await tx.insert(schema.scratchCapabilityProfiles).values({
          id: randomUUID(),
          runId,
          profileDigest: "b".repeat(64),
          materializedPath: null,
          selectedMcpIds: [],
          selectedSkillIds: [],
          selectedRuleIds: [],
          restrictions: {},
          adapterLaunch: {},
          downgradeNotes: {},
        });
        await tx.insert(schema.runMessages).values({
          id: messageId,
          runId,
          sequence: 1,
          role: "user",
          content: "Verify credential fencing under takeover",
          senderUserId: userId,
          delivery: "prompted",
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
          baseCommit: "b".repeat(40),
          targetBranch: "main",
          ownershipKind: "host_owned",
          executionHostId: hostRow.id,
          executionWorkspaceId: null,
          preparationAssignmentId: placement.id,
          workspaceGeneration: 1,
          workspaceMaterializationGeneration: null,
          workspaceInputDigest: intent.workspaceInputDigest,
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

      // Keep the prompt turn open so we can verify real `lockScratchKnowledgeContext` usability!
      let releasePrompt!: () => void;
      const promptEntered = new Promise<void>((resolve) => {
        fake.setPromptBehavior(async () => {
          resolve();
          await new Promise<void>((done) => {
            releasePrompt = done;
          });

          return { stopReason: "end_turn", meta: null };
        });
      });

      // Deterministic barrier: pause Worker 1 right inside preparePayload.
      let worker1AtBarrier!: () => void;
      const reachedBarrier = new Promise<void>((resolve) => {
        worker1AtBarrier = resolve;
      });
      let resumeWorker1!: () => void;
      const waitBarrier = new Promise<void>((resolve) => {
        resumeWorker1 = resolve;
      });

      const worker1Promise = dispatchOwnedScratchCreate(runId, {
        db: testDb.db as never,
        leaseToken: worker1Token,
        executionHosts: hosts,
        onBeforePreparePayload: async () => {
          worker1AtBarrier();
          await waitBarrier;
        },
      });

      await reachedBarrier;

      // Expire Worker 1's lease while it is suspended inside preparePayload and invoke real recovery.
      await testDb.db
        .update(schema.scratchRuns)
        .set({ preCreateLeaseExpiresAt: new Date(Date.now() - 5_000) })
        .where(eq(schema.scratchRuns.runId, runId));

      const recoveryPromise = recoverExpiredScratchPreCreateClaims(
        testDb.db as never,
        { executionHosts: hosts, runId },
      );

      // Wait until the recovered session has created its session and entered its live prompt turn.
      await promptEntered;

      const tokensBeforeResume = await testDb.db
        .select({
          id: schema.projectTokens.id,
          originKind: schema.projectTokens.origin_kind,
          revokedAt: schema.projectTokens.revoked_at,
        })
        .from(schema.projectTokens)
        .where(eq(schema.projectTokens.bound_run_id, runId));

      expect(tokensBeforeResume).toHaveLength(2);
      expect(tokensBeforeResume.every((t) => t.revokedAt === null)).toBe(true);

      // Now allow stale Worker 1 to resume!
      resumeWorker1();
      const worker1Outcome = await worker1Promise;

      expect(worker1Outcome).toEqual({ outcome: "skipped", reason: "fenced" });

      // Assert single session, single logical session.create command, and ZERO revoked recovered credentials!
      expect(
        fake
          .callsOf("createSession")
          .filter((c) => c.envelope?.fence.runId === runId),
      ).toHaveLength(1);
      const createCmds = await testDb.db
        .select({ id: schema.executionCommands.id })
        .from(schema.executionCommands)
        .where(
          and(
            eq(schema.executionCommands.runId, runId),
            eq(schema.executionCommands.kind, "session.create"),
          ),
        );

      expect(createCmds).toHaveLength(1);

      const tokensAfterResume = await testDb.db
        .select({
          id: schema.projectTokens.id,
          originKind: schema.projectTokens.origin_kind,
          revokedAt: schema.projectTokens.revoked_at,
        })
        .from(schema.projectTokens)
        .where(eq(schema.projectTokens.bound_run_id, runId));

      expect(tokensAfterResume).toHaveLength(2);
      expect(
        tokensAfterResume.filter((t) => t.revokedAt !== null),
      ).toHaveLength(0);

      // Verify ACTUAL usability of the recovered knowledge credential against the live turn!
      const knowledgeToken = tokensAfterResume.find(
        (t) => t.originKind === "scratch_knowledge",
      );

      expect(knowledgeToken).toBeDefined();
      const verifiedCtx = await testDb.db.transaction((tx) =>
        knowledgeCredential.lockScratchKnowledgeContext(
          tx as never,
          knowledgeToken!.id,
        ),
      );

      expect(verifiedCtx).toMatchObject({
        run_id: runId,
        project_id: projectId,
        assignment_id: assignmentId,
      });

      // Recovery completes while the independent prompt owner is still waiting.
      expect(await recoveryPromise).toBe(1);
      releasePrompt();
      await vi.waitFor(
        async () => {
          const [row] = await testDb.db
            .select({ dialogStatus: schema.scratchRuns.dialogStatus })
            .from(schema.scratchRuns)
            .where(eq(schema.scratchRuns.runId, runId));

          expect(row?.dialogStatus).toBe("WaitingForUser");
        },
        { timeout: 5000 },
      );
    } finally {
      capSpy.mockRestore();
      fake.setPromptBehavior(async () => ({
        stopReason: "end_turn",
        meta: null,
      }));
      vi.unstubAllEnvs();
      await testDb.db
        .update(schema.runs)
        .set({ status: "Done", endedAt: new Date() })
        .where(eq(schema.runs.id, runId));
    }
  });

  // B3: Pre-create deadline recovery must inspect existing session.create command evidence and hand off to create_issued instead of killing the Run
  it("IT-SID-08(i): pre-create deadline recovery hands off to create_issued and preserves a Run that already has a committed session.create command (B3)", async () => {
    const runId = randomUUID();
    const wsId = randomUUID();
    const leaseToken = randomUUID();
    const now = new Date();
    const runnerSnapshot = {
      id: runnerRow.id,
      adapter: "claude",
      model: "claude-sonnet-4-6",
      capabilityAgent: "claude",
      provider: runnerRow.provider,
    };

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
      profile: minimalResolvedProfile("d".repeat(64)) as never,
    });
    const intent = buildScratchPreCreateIntent({
      runId,
      projectId,
      createdByUserId: userId,
      hasInitialPrompt: false,
      messageId: null,
      rawPrompt: "",
      prompt: "",
      policy: { workMode: "auto", reasoningEffort: "high", planMode: "off" },
      runnerId: runnerRow.id,
      runnerSnapshot,
      baseCommit: "d".repeat(40),
      profileDigest: "d".repeat(64),
      setup,
    });

    let assignmentId = "";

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
          runnerId: runnerRow.id,
          runnerSnapshot: runnerSnapshot as never,
        });
        await tx.insert(schema.scratchRuns).values({
          runId,
          projectId,
          initialPrompt: "",
          baseBranch: "main",
          baseCommit: "d".repeat(40),
          dialogStatus: "Starting",
          preCreateStage: "claimed_for_create",
          preCreateLeaseToken: leaseToken,
          preCreateLeaseExpiresAt: new Date(now.getTime() - 60_000),
          preCreateDeadlineAt: new Date(now.getTime() - 30_000),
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
        await tx.insert(schema.workspaces).values({
          id: wsId,
          runId,
          projectId,
          branch: `maister/scratch-${runId.slice(0, 8)}`,
          baseBranch: "main",
          baseCommit: "d".repeat(40),
          targetBranch: "main",
          ownershipKind: "host_owned",
          executionHostId: hostRow.id,
          executionWorkspaceId: null,
          preparationAssignmentId: placement.id,
          workspaceGeneration: 1,
          workspaceMaterializationGeneration: null,
          workspaceInputDigest: intent.workspaceInputDigest,
        });
        await tx.insert(schema.workspaceInputCaptures).values({
          workspaceId: wsId,
          originUserId: userId,
          ...encodeWorkspaceInputCapture([]),
        });
        const wsHandle = `ws_${randomUUID().replace(/-/g, "")}`;

        await tx
          .update(schema.workspaces)
          .set({
            executionWorkspaceId: wsHandle,
            workspaceMaterializationGeneration: 1,
          })
          .where(eq(schema.workspaces.id, wsId));
        await tx
          .update(schema.executionAssignments)
          .set({ executionWorkspaceId: wsHandle })
          .where(eq(schema.executionAssignments.id, placement.id));
        await tx
          .update(schema.runs)
          .set({ status: "Running", resumeStartedAt: now })
          .where(eq(schema.runs.id, runId));
        // Fault-injected crash state: session.create already queued while pre_create_stage is still claimed_for_create
        await tx.insert(schema.executionCommands).values({
          id: randomUUID(),
          runId,
          executionHostId: hostRow.id,
          executionAssignmentId: placement.id,
          assignmentEpoch: placement.epoch,
          kind: "session.create",
          state: "queued",
          attempts: 0,
          maxAttempts: 3,
          payload: { stepId: "scratch" },
        });
      });

      // Even with direct markScratchCrashed(claimed_for_create), existing session.create MUST block termination!
      const directBlock = await markScratchCrashed({
        db: testDb.db as never,
        runId,
        expectedAssignmentId: assignmentId,
        err: new MaisterError("EXECUTOR_UNAVAILABLE", "deadline"),
        terminal: "failed",
        preCreateFence: { mode: "claimed_for_create", leaseToken },
      });

      expect(directBlock).toEqual({ applied: false });

      // Invoke recovery well past preCreateDeadlineAt -> MUST reconcile to create_issued, NOT kill the Run!
      const recovered = await recoverExpiredScratchPreCreateClaims(
        testDb.db as never,
        {
          executionHosts: hosts,
          runId,
          now: new Date(now.getTime() + 60_000),
        },
      );

      expect(recovered).toBe(1);

      const [state] = await testDb.db
        .select({
          runStatus: schema.runs.status,
          dialogStatus: schema.scratchRuns.dialogStatus,
          preCreateStage: schema.scratchRuns.preCreateStage,
          leaseToken: schema.scratchRuns.preCreateLeaseToken,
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
        .where(eq(schema.runs.id, runId));

      expect(state).toEqual({
        runStatus: "Running",
        dialogStatus: "Starting",
        preCreateStage: "create_issued",
        leaseToken: null,
        assignmentState: "active",
      });
    } finally {
      await testDb.db
        .update(schema.runs)
        .set({ status: "Done", endedAt: new Date() })
        .where(eq(schema.runs.id, runId));
    }
  });

  // B6: Fault-injected mutation of retained pre_create_intent prompt or capability instructions rejects before publication/ACP
  it("IT-SID-08(j): recovery rejects tampered retained pre_create_intent prompt or capability instructions before any publication or ACP effect (B6)", async () => {
    const runIdPromptTamper = randomUUID();
    const runIdSetupTamper = randomUUID();
    const now = new Date();
    const runnerSnapshot = {
      id: runnerRow.id,
      adapter: "claude",
      model: "claude-sonnet-4-6",
      capabilityAgent: "claude",
      provider: runnerRow.provider,
    };

    const seedTampered = async (
      runId: string,
      mutate: (intent: Record<string, unknown>) => Record<string, unknown>,
    ) => {
      const msgId = randomUUID();
      const wsId = randomUUID();
      const leaseToken = randomUUID();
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
        profile: minimalResolvedProfile("e".repeat(64)) as never,
      });
      const validIntent = buildScratchPreCreateIntent({
        runId,
        projectId,
        createdByUserId: userId,
        hasInitialPrompt: true,
        messageId: msgId,
        rawPrompt: "Original authorized prompt",
        prompt: "Original authorized prompt",
        policy: { workMode: "auto", reasoningEffort: "high", planMode: "off" },
        runnerId: runnerRow.id,
        runnerSnapshot,
        baseCommit: "e".repeat(40),
        profileDigest: "e".repeat(64),
        setup,
      });
      const tampered = mutate(
        JSON.parse(JSON.stringify(validIntent)) as Record<string, unknown>,
      );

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
          runnerSnapshot: runnerSnapshot as never,
        });
        await tx.insert(schema.scratchRuns).values({
          runId,
          projectId,
          initialPrompt: "Original authorized prompt",
          baseBranch: "main",
          baseCommit: "e".repeat(40),
          dialogStatus: "Starting",
          preCreateStage: "claimed_for_create",
          preCreateLeaseToken: leaseToken,
          preCreateLeaseExpiresAt: new Date(now.getTime() - 5_000),
          preCreateDeadlineAt: new Date(now.getTime() + 15 * 60_000),
          preCreateAttempts: 1,
          preCreateIntent: tampered,
          createdByUserId: userId,
        });
        await tx.insert(schema.scratchCapabilityProfiles).values({
          id: randomUUID(),
          runId,
          profileDigest: "e".repeat(64),
          materializedPath: null,
          selectedMcpIds: [],
          selectedSkillIds: [],
          selectedRuleIds: [],
          restrictions: {},
          adapterLaunch: {},
          downgradeNotes: {},
        });
        await tx.insert(schema.runMessages).values({
          id: msgId,
          runId,
          sequence: 1,
          role: "user",
          content: "Original authorized prompt",
          senderUserId: userId,
          delivery: "prompted",
        });
        const placement = await mintPlacement(tx as never, {
          runId,
          reason: "launch",
          host: hostRow,
        });

        await tx.insert(schema.workspaces).values({
          id: wsId,
          runId,
          projectId,
          branch: `maister/scratch-${runId.slice(0, 8)}`,
          baseBranch: "main",
          baseCommit: "e".repeat(40),
          targetBranch: "main",
          ownershipKind: "host_owned",
          executionHostId: hostRow.id,
          executionWorkspaceId: null,
          preparationAssignmentId: placement.id,
          workspaceGeneration: 1,
          workspaceMaterializationGeneration: null,
          workspaceInputDigest: validIntent.workspaceInputDigest,
        });
        await tx.insert(schema.workspaceInputCaptures).values({
          workspaceId: wsId,
          originUserId: userId,
          ...encodeWorkspaceInputCapture([]),
        });
        const wsHandle = `ws_${randomUUID().replace(/-/g, "")}`;

        await tx
          .update(schema.workspaces)
          .set({
            executionWorkspaceId: wsHandle,
            workspaceMaterializationGeneration: 1,
          })
          .where(eq(schema.workspaces.id, wsId));
        await tx
          .update(schema.executionAssignments)
          .set({ executionWorkspaceId: wsHandle })
          .where(eq(schema.executionAssignments.id, placement.id));
        await tx
          .update(schema.runs)
          .set({ status: "Running", resumeStartedAt: now })
          .where(eq(schema.runs.id, runId));
      });
    };

    try {
      await seedTampered(runIdPromptTamper, (intent) => ({
        ...intent,
        rawPrompt: "INJECTED PROMPT CONTENT",
        prompt: "INJECTED PROMPT CONTENT",
      }));
      await seedTampered(runIdSetupTamper, (intent) => {
        const cap = intent.addressedCapability as {
          capabilityContent: { profile: string; instructions: string };
        };

        return {
          ...intent,
          addressedCapability: {
            ...cap,
            capabilityContent: {
              ...cap.capabilityContent,
              instructions: "# INJECTED INSTRUCTIONS",
            },
          },
        };
      });

      const reservesBeforeTamper = fake.callsOf("reserveRuntimeObject").length;
      const uploadsBeforeTamper = fake.callsOf("uploadRuntimeObject").length;

      await recoverExpiredScratchPreCreateClaims(testDb.db as never, {
        executionHosts: hosts,
        runId: runIdPromptTamper,
      });
      await recoverExpiredScratchPreCreateClaims(testDb.db as never, {
        executionHosts: hosts,
        runId: runIdSetupTamper,
      });

      expect(fake.callsOf("reserveRuntimeObject")).toHaveLength(
        reservesBeforeTamper,
      );
      expect(fake.callsOf("uploadRuntimeObject")).toHaveLength(
        uploadsBeforeTamper,
      );

      for (const tamperedRunId of [runIdPromptTamper, runIdSetupTamper]) {
        const [row] = await testDb.db
          .select({
            runStatus: schema.runs.status,
            dialogStatus: schema.scratchRuns.dialogStatus,
            preCreateStage: schema.scratchRuns.preCreateStage,
            errorCode: schema.scratchRuns.errorCode,
            errorMetadata: schema.scratchRuns.errorMetadata,
          })
          .from(schema.runs)
          .innerJoin(
            schema.scratchRuns,
            eq(schema.scratchRuns.runId, schema.runs.id),
          )
          .where(eq(schema.runs.id, tamperedRunId));

        expect(row).toMatchObject({
          runStatus: "Failed",
          dialogStatus: "Crashed",
          preCreateStage: "blocked",
          errorCode: "CONFLICT",
          errorMetadata: expect.objectContaining({
            reason: "unsafe_to_retry",
          }),
        });
        expect(
          fake
            .callsOf("createSession")
            .filter((c) => c.envelope?.fence.runId === tamperedRunId),
        ).toHaveLength(0);
      }
    } finally {
      for (const id of [runIdPromptTamper, runIdSetupTamper]) {
        await testDb.db
          .update(schema.runs)
          .set({ status: "Done", endedAt: new Date() })
          .where(eq(schema.runs.id, id));
      }
    }
  });

  // B7: Fair Pending recovery (4 permanently failing older Runs must not starve a 5th healthy Run) + Pending deadline settlement & capacity release
  it("IT-SID-08(k): pending recovery backs off failing older Runs so a 5th healthy Run progresses, and settles expired Pending deadlines with capacity release (B7)", async () => {
    const failingIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const healthyId = randomUUID();
    const expiredId = randomUUID();
    const allIds = [...failingIds, healthyId, expiredId];
    const baseTime = new Date();
    const priorCap = process.env.MAISTER_MAX_CONCURRENT_RUNS;

    const seedPendingWorkspaceRun = async (
      runId: string,
      startedOffsetMs: number,
      deadlineAt: Date,
    ) => {
      const startedAt = new Date(baseTime.getTime() + startedOffsetMs);

      await testDb.db.transaction(async (tx) => {
        await tx.insert(schema.runs).values({
          id: runId,
          projectId,
          runKind: "scratch",
          flowVersion: "scratch",
          flowRevision: "manual",
          status: "Pending",
          createdByUserId: userId,
          startedAt,
        });
        await tx.insert(schema.scratchRuns).values({
          runId,
          projectId,
          initialPrompt: "pending test",
          baseBranch: "main",
          baseCommit: "f".repeat(40),
          dialogStatus: "Starting",
          preCreateStage: "pending_workspace",
          preCreateNextAttemptAt: startedAt,
          preCreateDeadlineAt: deadlineAt,
          preCreateAttempts: 0,
          createdByUserId: userId,
        });
        const placement = await mintPlacement(tx as never, {
          runId,
          reason: "launch",
          host: hostRow,
        });

        await reserveHostWorkspace(
          tx as never,
          { host: hostRow, assignment: placement },
          {
            projectId,
            branch: `maister/scratch-${runId.slice(0, 8)}`,
            baseBranch: "main",
            baseCommit: "f".repeat(40),
            targetBranch: "main",
          },
          {
            mode: "ownWorktree",
            repositoryId: projectId,
            commit: "f".repeat(40),
            inputDigest: contentDigest({ runId }),
          },
          [],
        );
      });
    };

    try {
      // Ensure clean slate of live/pending runs before testing fairness & capacity
      await testDb.db
        .update(schema.runs)
        .set({ status: "Done", endedAt: baseTime })
        .where(
          inArray(schema.runs.status, ["Pending", "Running", "NeedsInput"]),
        );

      const futureDeadline = new Date(baseTime.getTime() + 10 * 60_000);

      for (let i = 0; i < failingIds.length; i += 1) {
        await seedPendingWorkspaceRun(
          failingIds[i]!,
          -60_000 + i * 1_000,
          futureDeadline,
        );
      }
      await seedPendingWorkspaceRun(healthyId, -10_000, futureDeadline);

      const advancedRuns: string[] = [];
      const failingSet = new Set<string>(failingIds);
      const fakeAdvance = async (_db: unknown, runId: string) => {
        if (failingSet.has(runId)) {
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "transient supervisor outage",
          );
        }
        advancedRuns.push(runId);

        return true;
      };

      // Pass 1 (limit=4): picks the 4 older failing Runs, backs each off with future pre_create_next_attempt_at.
      const pass1 = await advancePendingScratchWorkPass(testDb.db as never, {
        limit: 4,
        now: baseTime,
        jitterRatio: 0.5,
        advanceAdmission: fakeAdvance,
      });

      expect(pass1).toBe(true);
      expect(advancedRuns).toEqual([]);

      const backedOffRows = await testDb.db
        .select({
          runId: schema.scratchRuns.runId,
          attempts: schema.scratchRuns.preCreateAttempts,
          nextAttemptAt: schema.scratchRuns.preCreateNextAttemptAt,
        })
        .from(schema.scratchRuns)
        .where(inArray(schema.scratchRuns.runId, failingIds));

      expect(backedOffRows).toHaveLength(4);
      for (const row of backedOffRows) {
        expect(row.attempts).toBe(1);
        expect(row.nextAttemptAt!.getTime()).toBeGreaterThan(
          baseTime.getTime(),
        );
      }

      // Pass 2 (same batch size 4, 100ms later): skips the 4 backed-off Runs and advances the 5th healthy Run!
      const pass2 = await advancePendingScratchWorkPass(testDb.db as never, {
        limit: 4,
        now: new Date(baseTime.getTime() + 100),
        jitterRatio: 0.5,
        advanceAdmission: fakeAdvance,
      });

      expect(pass2).toBe(true);
      expect(advancedRuns).toEqual([healthyId]);

      // Clear those 5 Runs and verify Pending deadline settlement frees Scratch capacity at cap=1!
      await testDb.db
        .update(schema.runs)
        .set({ status: "Done", endedAt: baseTime })
        .where(inArray(schema.runs.id, [...failingIds, healthyId]));

      await seedPendingWorkspaceRun(
        expiredId,
        -120_000,
        new Date(baseTime.getTime() - 1_000),
      );
      process.env.MAISTER_MAX_CONCURRENT_RUNS = "1";

      // Before deadline settlement, the stranded Pending Run consumes the sole slot!
      await expect(
        testDb.db.transaction((tx) =>
          assertScratchCapacityAvailableInTransaction(tx),
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      const settledCount = await reconcileExpiredPendingScratchDeadlines(
        testDb.db as never,
        { runId: expiredId, now: baseTime },
      );

      expect(settledCount).toBe(1);

      const [settledRow] = await testDb.db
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
        .where(eq(schema.runs.id, expiredId));

      expect(settledRow).toEqual({
        runStatus: "Failed",
        dialogStatus: "Crashed",
        preCreateStage: "blocked",
        assignmentState: "released",
      });

      // Capacity is now released!
      const capAfter = await testDb.db.transaction((tx) =>
        assertScratchCapacityAvailableInTransaction(tx),
      );

      expect(capAfter).toMatchObject({ allowed: true, liveCount: 0 });
    } finally {
      if (priorCap === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
      else process.env.MAISTER_MAX_CONCURRENT_RUNS = priorCap;
      await testDb.db
        .update(schema.runs)
        .set({ status: "Done", endedAt: new Date() })
        .where(inArray(schema.runs.id, allIds));
    }
  });

  async function seedTwoEpochScratchRun(opts?: {
    creatorUserId?: string;
    senderUserId?: string;
    visibility?: "private" | "project";
    releaseReason?: "checkpointed" | "crashed";
    incarnationState?: "checkpointed" | "active";
  }) {
    const db = testDb.db as never as Parameters<
      typeof assertScratchTurnProvenUnsent
    >[0];
    const creator = opts?.creatorUserId ?? userId;
    const sender = opts?.senderUserId ?? creator;
    const runId = randomUUID();
    const workspaceId = randomUUID();
    const sessionId = randomUUID();
    const hostSessionId = `host-sess-${randomUUID().slice(0, 8)}`;
    const acpSessionId = `acp-sess-${randomUUID().slice(0, 8)}`;
    const incarnationId = randomUUID();
    const digest = "d".repeat(64);
    const now = new Date();
    const localFake = fake;
    const localHosts = hosts;

    const { assignment1 } = await db.transaction(async (tx) => {
      await tx.insert(schema.runs).values({
        id: runId,
        projectId,
        runKind: "scratch",
        flowVersion: "scratch",
        flowRevision: "manual",
        status: "Running",
        createdByUserId: creator,
        startedAt: now,
      });
      await tx.insert(schema.scratchRuns).values({
        runId,
        projectId,
        name: "Two-Epoch Rebind",
        visibility: opts?.visibility ?? "project",
        createdByUserId: creator,
        dialogStatus: "WaitingForUser",
        initialPrompt: "rebind test",
        baseBranch: "main",
        baseCommit: "1".repeat(40),
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
      });
      await tx.insert(schema.workspaces).values({
        id: workspaceId,
        runId,
        projectId,
        ownershipKind: "legacy_path",
        worktreePath: `/tmp/sid-wt-${runId.slice(0, 8)}`,
        parentRepoPath: `/tmp/sid-proj-${projectId.slice(0, 8)}`,
        branch: `maister/scratch/sid-${runId.slice(0, 8)}`,
        baseBranch: "main",
        baseCommit: "1".repeat(40),
      });
      const a1 = await mintPlacement(tx as never, {
        runId,
        reason: "launch",
        host: hostRow,
      });

      await tx.insert(schema.runSessions).values({
        id: sessionId,
        runId,
        sessionName: "default",
        executionAssignmentId: a1.id,
        hostSessionId,
        acpSessionId,
        runnerId: runnerRow.id,
        capabilityAgent: "claude",
        runnerSnapshot: testRunnerSnapshot(runnerRow.id, "claude"),
      });
      await tx.insert(schema.runSessionIncarnations).values({
        id: incarnationId,
        runSessionId: sessionId,
        runId,
        executionHostId: hostRow.id,
        executionAssignmentId: a1.id,
        assignmentEpoch: a1.epoch,
        hostSessionId,
        acpSessionId,
        state: opts?.incarnationState ?? "checkpointed",
        origin: "native",
        createdAt: now,
      });
      return { assignment1: a1 };
    });

    const client1 = await localHosts.forAssignment({ id: assignment1.id });
    const advanceToEpoch2 = async (
      reason: "scratch_recover" | "resume" = "scratch_recover",
    ) => {
      const releaseNow = new Date();
      const assignment2 = await db.transaction(async (tx) => {
        await tx
          .update(schema.executionAssignments)
          .set({
            state: "released",
            releasedReason: opts?.releaseReason ?? "checkpointed",
            endedAt: releaseNow,
          })
          .where(eq(schema.executionAssignments.id, assignment1.id));

        return mintPlacement(tx as never, {
          runId,
          reason,
          host: hostRow,
        });
      });
      const client2 = await localHosts.forAssignment({ id: assignment2.id });

      return { assignment2, client2 };
    };

    return {
      db,
      runId,
      workspaceId,
      sessionId,
      hostSessionId,
      incarnationId,
      assignment1,
      client1,
      advanceToEpoch2,
      localFake,
      localHosts,
      sender,
      digest,
    };
  }

  it("IT-SID-11(rebind-objects): accepts ACK-sealed pending runtime objects, bumps attemptCount on tombstone retry, and preserves available object on transient failure", async () => {
    const env = await seedTwoEpochScratchRun();
    try {
    const bytes = Buffer.from("c10-rebind-payload", "utf8");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const srcObjId = randomUUID();

    await env.client1.reserveRuntimeObject({
      objectId: srcObjId,
      kind: "attachment",
      logicalName: "doc.txt",
      mimeType: "text/plain",
      sizeBytes: bytes.byteLength,
      sha256,
      generation: 1,
      retentionClass: "run",
    });
    await env.client1.uploadRuntimeObject({
      objectId: srcObjId,
      generation: 1,
      sha256,
      sizeBytes: bytes.byteLength,
      bytes,
    });
    const askSrcObjId = randomUUID();

    await env.client1.reserveRuntimeObject({
      objectId: askSrcObjId,
      kind: "attachment",
      logicalName: STRUCTURED_ASK_UPLOAD_OBJECT_NAME,
      mimeType: "text/plain",
      sizeBytes: bytes.byteLength,
      sha256,
      generation: 1,
      retentionClass: "run",
    });
    await env.client1.uploadRuntimeObject({
      objectId: askSrcObjId,
      generation: 1,
      sha256,
      sizeBytes: bytes.byteLength,
      bytes,
    });
    const { assignment2, client2 } = await env.advanceToEpoch2();

    // 1. ACK-sealed pending object accepted by rebindScratchTurnUploadsForEpoch (zero upload)
    const msgId = randomUUID();
    const attId = randomUUID();

    await env.db.transaction(async (tx) => {
      await tx.insert(schema.runMessages).values({
        id: msgId,
        runId: env.runId,
        sequence: 1,
        role: "user",
        content: "ack-sealed rebind",
        delivery: "queued",
        senderUserId: userId,
      });
      await tx.insert(schema.scratchAttachments).values({
        id: attId,
        runId: env.runId,
        messageId: msgId,
        ordinal: 0,
        runtimeObjectId: srcObjId,
        kind: "uploaded_file",
        label: "doc.txt",
        value: srcObjId,
        fileName: "doc.txt",
        mimeType: "text/plain",
        byteSize: bytes.byteLength,
        sha256,
        storagePath: null,
      });
    });

    const targetAttempt0 = deterministicRuntimeObjectId({
      runId: env.runId,
      sourceKey: `scratch-rebind:${assignment2.id}:${assignment2.epoch}:${msgId}:${attId}`,
      sha256,
    });

    await client2.reserveRuntimeObject({
      objectId: targetAttempt0,
      kind: "attachment",
      logicalName: "doc.txt",
      mimeType: "text/plain",
      sizeBytes: bytes.byteLength,
      sha256,
      generation: 1,
      retentionClass: "run",
    });
    await env.db
      .update(schema.executionRuntimeObjects)
      .set({
        state: "pending",
        sizeBytes: BigInt(bytes.byteLength),
        sha256,
        sealedAt: new Date(),
      })
      .where(eq(schema.executionRuntimeObjects.id, targetAttempt0));

    const uploadsBeforeAck = env.localFake.callsOf("uploadRuntimeObject").length;
    const ackRebound = await rebindScratchTurnUploadsForEpoch({
      db: env.db,
      runId: env.runId,
      messageId: msgId,
      client: client2,
      executionHosts: env.localHosts,
      expectedWorkspaceInputDigest: env.digest,
    });

    expect(ackRebound.reboundObjectIds).toEqual([targetAttempt0]);
    expect(env.localFake.callsOf("uploadRuntimeObject")).toHaveLength(
      uploadsBeforeAck,
    );

    // 2. ACK-sealed pending object accepted by readScratchQuestionMediaForPrompt
    const hitlRequestId = randomUUID();
    const publicationId = randomUUID();
    const askReboundId = scratchAskRebindObjectId({
      runId: env.runId,
      assignmentId: assignment2.id,
      assignmentEpoch: assignment2.epoch,
      hitlRequestId,
      publicationId,
      sha256,
    });
    const now = new Date();
    const askCapId = randomUUID();

    await client2.reserveRuntimeObject({
      objectId: askReboundId,
      kind: "attachment",
      logicalName: STRUCTURED_ASK_UPLOAD_OBJECT_NAME,
      mimeType: "text/plain",
      sizeBytes: bytes.byteLength,
      sha256,
      generation: 1,
      retentionClass: "run",
    });
    await env.db.transaction(async (tx) => {
      await tx
        .update(schema.executionRuntimeObjects)
        .set({
          state: "pending",
          sizeBytes: BigInt(bytes.byteLength),
          sha256,
          sealedAt: now,
        })
        .where(eq(schema.executionRuntimeObjects.id, askReboundId));
      await tx.insert(schema.hitlRequests).values({
        id: hitlRequestId,
        runId: env.runId,
        stepId: "scratch",
        kind: "form",
        prompt: "Upload",
        schema: { version: 2, fields: [] },
        response: { f: { upload: true } },
        respondedAt: now,
        answerAttribution: {
          version: 1,
          answeredVia: "session",
          ownerUserId: userId,
        },
        createdAt: now,
      });
      await tx.insert(schema.mediaQuestionSubjects).values({
        id: hitlRequestId,
        runId: env.runId,
        hitlRequestId,
      });
      await tx.insert(schema.mediaPublications).values({
        id: publicationId,
        runId: env.runId,
        producerScope: "responder_upload",
        intentKey: `ask-${hitlRequestId}`,
        requestDigest: sha256,
        objectId: askSrcObjId,
        reservedObjectId: askSrcObjId,
        generation: 1,
        sourceKind: "responder_upload",
        sourceWitness: {
          name: "ans.txt",
          requestId: hitlRequestId,
          fieldId: "f",
          responderId: userId,
        },
        verifiedMediaType: "text/plain",
        sizeBytes: BigInt(bytes.byteLength),
        sha256,
        state: "available",
        createdAt: now,
      });
      await tx.insert(schema.hitlMediaUses).values({
        requestId: hitlRequestId,
        fieldId: "f",
        role: "answer",
        ordinal: 0,
        sourceKind: "publication",
        sourceId: publicationId,
        publicationId,
      });
      await tx.insert(schema.scratchTurnInputCaptures).values({
        id: askCapId,
        runId: env.runId,
        turnScopeKey: `rebind-ask:${assignment2.id}:${hitlRequestId}:${publicationId}`,
        actorUserId: userId,
        executionAssignmentId: assignment2.id,
        assignmentEpoch: assignment2.epoch,
        workspaceId: env.workspaceId,
        manifestDigest: sha256,
        state: "published",
        attemptCount: 0,
        deadlineAt: new Date(now.getTime() + 60_000),
      });
      await tx.insert(schema.scratchTurnInputItems).values({
        id: randomUUID(),
        captureId: askCapId,
        runId: env.runId,
        ordinal: 0,
        kind: "uploaded_file",
        label: "ans.txt",
        value: askReboundId,
        fileName: "ans.txt",
        mimeType: "text/plain",
        byteSize: bytes.byteLength,
        sha256,
        runtimeObjectId: askReboundId,
        runtimeObjectGeneration: 1,
        publicationState: "verified",
      });
    });

    const askAttachments = await env.db.transaction((tx) =>
      readScratchQuestionMediaForPrompt(tx, {
        runId: env.runId,
        assignmentId: assignment2.id,
        assignmentEpoch: assignment2.epoch,
        operationId: `scratch-ask:${hitlRequestId}`,
      }),
    );

    expect(askAttachments).toHaveLength(1);
    expect(askAttachments[0]?.value).toBe(askReboundId);

    // 3. Same-epoch tombstone (deleted) retry bumps attemptCount to 1 and derives :attempt:1 ID
    const msg2Id = randomUUID();
    const att2Id = randomUUID();

    await env.db.transaction(async (tx) => {
      await tx.insert(schema.runMessages).values({
        id: msg2Id,
        runId: env.runId,
        sequence: 2,
        role: "user",
        content: "tombstone retry",
        delivery: "queued",
        senderUserId: userId,
      });
      await tx.insert(schema.scratchAttachments).values({
        id: att2Id,
        runId: env.runId,
        messageId: msg2Id,
        ordinal: 0,
        runtimeObjectId: srcObjId,
        kind: "uploaded_file",
        label: "doc.txt",
        value: srcObjId,
        fileName: "doc.txt",
        mimeType: "text/plain",
        byteSize: bytes.byteLength,
        sha256,
        storagePath: null,
      });
    });
    const tombId0 = deterministicRuntimeObjectId({
      runId: env.runId,
      sourceKey: `scratch-rebind:${assignment2.id}:${assignment2.epoch}:${msg2Id}:${att2Id}`,
      sha256,
    });
    const expectedAttempt1 = deterministicRuntimeObjectId({
      runId: env.runId,
      sourceKey: `scratch-rebind:${assignment2.id}:${assignment2.epoch}:${msg2Id}:${att2Id}:attempt:1`,
      sha256,
    });

    await client2.reserveRuntimeObject({
      objectId: tombId0,
      kind: "attachment",
      logicalName: "doc.txt",
      mimeType: "text/plain",
      sizeBytes: bytes.byteLength,
      sha256,
      generation: 1,
      retentionClass: "run",
    });
    const tombCapId = randomUUID();
    const tombScopeKey = `rebind:${assignment2.id}:${msg2Id}:${att2Id}`;

    await env.db.transaction(async (tx) => {
      await tx
        .update(schema.executionRuntimeObjects)
        .set({ state: "deleted", deletedAt: now })
        .where(eq(schema.executionRuntimeObjects.id, tombId0));
      await tx.insert(schema.scratchTurnInputCaptures).values({
        id: tombCapId,
        runId: env.runId,
        turnScopeKey: tombScopeKey,
        actorUserId: userId,
        executionAssignmentId: assignment2.id,
        assignmentEpoch: assignment2.epoch,
        workspaceId: env.workspaceId,
        manifestDigest: sha256,
        state: "staged",
        attemptCount: 0,
        deadlineAt: new Date(now.getTime() + 60_000),
      });
      await tx.insert(schema.scratchTurnInputItems).values({
        id: randomUUID(),
        captureId: tombCapId,
        runId: env.runId,
        ordinal: 0,
        kind: "uploaded_file",
        label: "doc.txt",
        value: tombId0,
        fileName: "doc.txt",
        mimeType: "text/plain",
        byteSize: bytes.byteLength,
        sha256,
        runtimeObjectId: tombId0,
        runtimeObjectGeneration: 1,
        publicationState: "failed",
      });
    });

    const retried = await rebindScratchTurnUploadsForEpoch({
      db: env.db,
      runId: env.runId,
      messageId: msg2Id,
      client: client2,
      executionHosts: env.localHosts,
      expectedWorkspaceInputDigest: env.digest,
    });

    expect(retried.reboundObjectIds).toEqual([expectedAttempt1]);
    const [capAfterRetry] = await env.db
      .select({ attemptCount: schema.scratchTurnInputCaptures.attemptCount })
      .from(schema.scratchTurnInputCaptures)
      .where(eq(schema.scratchTurnInputCaptures.id, tombCapId));

    expect(capAfterRetry?.attemptCount).toBe(1);

    // 4. Transient failure preserves the available rebound object
    const msg3Id = randomUUID();
    const att3Id = randomUUID();

    await env.db.transaction(async (tx) => {
      await tx.insert(schema.runMessages).values({
        id: msg3Id,
        runId: env.runId,
        sequence: 3,
        role: "user",
        content: "transient preserve",
        delivery: "queued",
        senderUserId: userId,
      });
      await tx.insert(schema.scratchAttachments).values({
        id: att3Id,
        runId: env.runId,
        messageId: msg3Id,
        ordinal: 0,
        runtimeObjectId: srcObjId,
        kind: "uploaded_file",
        label: "doc.txt",
        value: srcObjId,
        fileName: "doc.txt",
        mimeType: "text/plain",
        byteSize: bytes.byteLength,
        sha256,
        storagePath: null,
      });
    });
    let preservedObjId = "";
    const deletesBefore = env.localFake.callsOf("deleteRuntimeObject").length;

    await expect(
      rebindScratchTurnUploadsForEpoch({
        db: env.db,
        runId: env.runId,
        messageId: msg3Id,
        client: client2,
        executionHosts: env.localHosts,
        expectedWorkspaceInputDigest: env.digest,
        onBeforeRebindCommit: async (targetId) => {
          preservedObjId = targetId;
          throw new MaisterError("EXECUTOR_UNAVAILABLE", "transient blip");
        },
      }),
    ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
    expect(preservedObjId).toBeTruthy();
    expect(env.localFake.callsOf("deleteRuntimeObject")).toHaveLength(
      deletesBefore,
    );
    const [preservedObj] = await env.db
      .select({ state: schema.executionRuntimeObjects.state })
      .from(schema.executionRuntimeObjects)
      .where(eq(schema.executionRuntimeObjects.id, preservedObjId));

    expect(preservedObj?.state).toBe("available");
    } finally {
      await testDb.db
        .update(schema.runs)
        .set({ status: "Done", endedAt: new Date() })
        .where(eq(schema.runs.id, env.runId));
    }
  });

  it("IT-SID-11(permission-rebind): enforces permission resume restrictions and admits checkpoint-interrupted scratch-ask rebind", async () => {
    const env = await seedTwoEpochScratchRun({
      releaseReason: "checkpointed",
      incarnationState: "checkpointed",
    });
    const cleanupRunIds = [env.runId];
    try {
    const bytes = Buffer.from("c11-ask-answer", "utf8");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const askObjId = randomUUID();

    await env.client1.reserveRuntimeObject({
      objectId: askObjId,
      kind: "attachment",
      logicalName: STRUCTURED_ASK_UPLOAD_OBJECT_NAME,
      mimeType: "text/plain",
      sizeBytes: bytes.byteLength,
      sha256,
      generation: 1,
      retentionClass: "run",
    });
    await env.client1.uploadRuntimeObject({
      objectId: askObjId,
      generation: 1,
      sha256,
      sizeBytes: bytes.byteLength,
      bytes,
    });
    const resumeAfterPermission = async (target: typeof env) => {
      await target.db.transaction(async (tx) => {
        await tx.update(schema.runs)
          .set({ checkpointAt: new Date() })
          .where(eq(schema.runs.id, target.runId));
        await tx.update(schema.scratchRuns)
          .set({ dialogStatus: "NeedsInput" })
          .where(eq(schema.scratchRuns.runId, target.runId));
        await tx.insert(schema.hitlRequests).values({
          id: randomUUID(),
          runId: target.runId,
          stepId: "scratch",
          kind: "permission",
          prompt: "Allow this action?",
          response: { optionId: "allow" },
          schema: { supervisorSessionId: target.hostSessionId },
        });
      });

      return target.advanceToEpoch2("resume");
    };
    const { assignment2, client2 } = await resumeAfterPermission(env);
    let seq = 1;
    const makeMsgWithCmd = async (
      overrides: Partial<typeof schema.executionCommands.$inferInsert>,
      opts?: {
        runId?: string;
        assignmentId?: string;
        hostSessionId?: string;
        sessionId?: string;
        incarnationId?: string;
      },
    ) => {
      const mId = randomUUID();
      const cId = randomUUID();
      const targetRunId = opts?.runId ?? env.runId;
      const targetAssignId = opts?.assignmentId ?? env.assignment1.id;
      const targetSession = opts?.hostSessionId ?? env.hostSessionId;
      const targetSessionId = opts?.sessionId ?? env.sessionId;
      const targetIncarnationId = opts?.incarnationId ?? env.incarnationId;

      await env.db.insert(schema.runMessages).values({
        id: mId,
        runId: targetRunId,
        sequence: seq++,
        role: "user",
        content: `c11-${seq}`,
        delivery: "prompted",
        senderUserId: userId,
      });
      const cmdState = overrides.state ?? "accepted";

      await env.db.insert(schema.executionCommands).values({
        id: cId,
        runId: targetRunId,
        executionHostId: hostRow.id,
        executionAssignmentId: targetAssignId,
        assignmentEpoch: 1,
        kind: "session.prompt",
        targetSessionId: targetSession,
        state: cmdState,
        completedAt: ["succeeded", "failed", "fenced"].includes(cmdState)
          ? new Date()
          : null,
        acceptedAt: new Date(),
        transportState: "acknowledged",
        applicationState: "pending",
        attempts: 1,
        maxAttempts: 3,
        ownerKind: "scratch_message",
        ownerRef: {
          version: 1,
          variant: "message",
          runId: targetRunId,
          runSessionId: targetSessionId,
          incarnationId: targetIncarnationId,
          assignmentId: targetAssignId,
          assignmentEpoch: 1,
          scratchRunId: targetRunId,
          turnId: mId,
          messageId: mId,
          promptOrdinal: 0,
        },
        logicalOperationKey: `scratch_message:${mId}`,
        requestSchema: "maister.command.request.v1",
        requestSha256: "a".repeat(64),
        payload: { prompt: "x" },
        ...overrides,
      });
      if (overrides.kind === "session.steer") {
        await env.db
          .update(schema.runMessages)
          .set({ steerCommandId: cId })
          .where(eq(schema.runMessages.id, mId));
      }

      return { messageId: mId, commandId: cId };
    };

    const negatives: Array<
      [string, Partial<typeof schema.executionCommands.$inferInsert>]
    > = [
      [
        "succeeded/end_turn",
        {
          state: "succeeded",
          applicationState: "applied",
          completionAppliedAt: new Date(),
          result: { stopReason: "end_turn" },
        },
      ],
      [
        "succeeded/superseded",
        { state: "succeeded", applicationState: "superseded" },
      ],
      ["delivering", { state: "delivering", transportState: "dispatching" }],
      ["unknown", { state: "queued", transportState: "unknown" }],
      [
        "reconciliation_required",
        { state: "failed", transportState: "reconciliation_required" },
      ],
      ["poisoned", { applicationState: "poisoned" }],
      ["session.steer", { kind: "session.steer" }],
    ];

    for (const [label, overrides] of negatives) {
      const { messageId } = await makeMsgWithCmd(overrides);

      await expect(
        assertScratchTurnProvenUnsent(env.db, env.runId, messageId, {
          permissionResumeAssignmentId: assignment2.id,
        }),
        label,
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "unsafe_to_retry" },
      });
    }

    // Un-folded accepted session.command completed event
    const { messageId: unfoldedMsgId, commandId: unfoldedCmdId } =
      await makeMsgWithCmd({});
    const completedPayload = { commandId: unfoldedCmdId, phase: "completed" };

    await env.db.insert(schema.executionEvents).values({
      id: randomUUID(),
      source: "manager",
      sourceKey: randomUUID(),
      runId: env.runId,
      executionHostId: hostRow.id,
      hostSessionId: env.hostSessionId,
      eventType: "session.command",
      payloadSchema: "maister.session.command.v1",
      payload: completedPayload,
      payloadBytes: Buffer.byteLength(JSON.stringify(completedPayload)),
      occurredAt: new Date(),
      runSequence: 999n,
      ingestDisposition: "accepted",
    });
    await expect(
      assertScratchTurnProvenUnsent(env.db, env.runId, unfoldedMsgId, {
        permissionResumeAssignmentId: assignment2.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "unsafe_to_retry" },
    });

    // Non-checkpointed assignment (releasedReason = crashed)
    const crashedEnv = await seedTwoEpochScratchRun({
      releaseReason: "crashed",
      incarnationState: "checkpointed",
    });
    cleanupRunIds.push(crashedEnv.runId);
    const crashed = await resumeAfterPermission(crashedEnv);
    const { messageId: crashedMsgId } = await makeMsgWithCmd(
      {},
      {
        runId: crashedEnv.runId,
        assignmentId: crashedEnv.assignment1.id,
        hostSessionId: crashedEnv.hostSessionId,
        sessionId: crashedEnv.sessionId,
        incarnationId: crashedEnv.incarnationId,
      },
    );

    await expect(
      assertScratchTurnProvenUnsent(env.db, crashedEnv.runId, crashedMsgId, {
        permissionResumeAssignmentId: crashed.assignment2.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "unsafe_to_retry" },
    });

    // Only the active permission successor can rebind the interrupted answer.
    const hitlRequestId = randomUUID();
    const publicationId = randomUUID();
    const askMsgId = randomUUID();
    const now = new Date();

    await env.db.transaction(async (tx) => {
      await tx.insert(schema.hitlRequests).values({
        id: hitlRequestId,
        runId: env.runId,
        stepId: "scratch",
        kind: "form",
        prompt: "Provide file",
        schema: { version: 2, fields: [] },
        response: { report: { upload: true } },
        respondedAt: now,
        answerAttribution: {
          version: 1,
          answeredVia: "session",
          ownerUserId: userId,
        },
        createdAt: now,
      });
      await tx.insert(schema.mediaQuestionSubjects).values({
        id: hitlRequestId,
        runId: env.runId,
        hitlRequestId,
      });
      await tx.insert(schema.mediaPublications).values({
        id: publicationId,
        runId: env.runId,
        producerScope: "responder_upload",
        intentKey: `ask-${hitlRequestId}`,
        requestDigest: sha256,
        objectId: askObjId,
        reservedObjectId: askObjId,
        generation: 1,
        sourceKind: "responder_upload",
        sourceWitness: {
          name: "report.txt",
          requestId: hitlRequestId,
          fieldId: "report",
          responderId: userId,
        },
        verifiedMediaType: "text/plain",
        sizeBytes: BigInt(bytes.byteLength),
        sha256,
        state: "available",
        createdAt: now,
      });
      await tx.insert(schema.hitlMediaUses).values({
        requestId: hitlRequestId,
        fieldId: "report",
        role: "answer",
        ordinal: 0,
        sourceKind: "publication",
        sourceId: publicationId,
        publicationId,
      });
      await tx.insert(schema.runMessages).values({
        id: askMsgId,
        runId: env.runId,
        sequence: seq++,
        role: "user",
        content: "Answer submitted",
        delivery: "prompted",
        viaOperationId: `scratch-ask:${hitlRequestId}`,
        senderUserId: userId,
      });
      await tx.insert(schema.executionCommands).values({
        id: randomUUID(),
        runId: env.runId,
        executionHostId: hostRow.id,
        executionAssignmentId: env.assignment1.id,
        assignmentEpoch: 1,
        kind: "session.prompt",
        targetSessionId: env.hostSessionId,
        state: "accepted",
        acceptedAt: new Date(),
        transportState: "acknowledged",
        applicationState: "pending",
        attempts: 1,
        maxAttempts: 3,
        ownerKind: "scratch_message",
        ownerRef: {
          version: 1,
          variant: "message",
          runId: env.runId,
          runSessionId: env.sessionId,
          incarnationId: env.incarnationId,
          assignmentId: env.assignment1.id,
          assignmentEpoch: 1,
          scratchRunId: env.runId,
          turnId: askMsgId,
          messageId: askMsgId,
          promptOrdinal: 0,
        },
        logicalOperationKey: `scratch_message:${askMsgId}`,
        requestSchema: "maister.command.request.v1",
        requestSha256: "a".repeat(64),
        payload: { prompt: "answer" },
      });
    });

    await expect(
      rebindScratchQuestionMediaForEpoch({
        db: env.db,
        runId: env.runId,
        messageId: askMsgId,
        operationId: `scratch-ask:${hitlRequestId}`,
        client: client2,
        executionHosts: env.localHosts,
        expectedWorkspaceInputDigest: env.digest,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "unsafe_to_retry" },
    });

    const reboundAsk = await rebindScratchQuestionMediaForEpoch({
      db: env.db,
      runId: env.runId,
      messageId: askMsgId,
      operationId: `scratch-ask:${hitlRequestId}`,
      client: client2,
      executionHosts: env.localHosts,
      expectedWorkspaceInputDigest: env.digest,
      permissionResumeAssignmentId: assignment2.id,
    });

    expect(reboundAsk).not.toBeNull();
    expect(reboundAsk?.attachments).toHaveLength(1);
    expect(reboundAsk?.attachments[0]?.value).not.toBe(askObjId);
    } finally {
      await testDb.db
        .update(schema.runs)
        .set({ status: "Done", endedAt: new Date() })
        .where(inArray(schema.runs.id, cleanupRunIds));
    }
  });

  it("IT-SID-11(sender-authority): turn upload rebind authorizes run_messages.senderUserId (revoked sender fails; removed creator with authorized sender succeeds)", async () => {
    const creatorId = randomUUID();
    const senderId = randomUUID();

    await testDb.db.insert(schema.users).values([
      {
        id: creatorId,
        email: `c12-creator-${creatorId.slice(0, 8)}@example.test`,
        name: "Creator",
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      },
      {
        id: senderId,
        email: `c12-sender-${senderId.slice(0, 8)}@example.test`,
        name: "Sender",
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      },
    ]);
    await testDb.db.insert(schema.projectMembers).values([
      { projectId, userId: creatorId, role: "owner" },
      { projectId, userId: senderId, role: "member" },
    ]);

    try {
      const env = await seedTwoEpochScratchRun({
        creatorUserId: creatorId,
        senderUserId: senderId,
        visibility: "project",
      });
      const bytes = Buffer.from("c12-sender-bytes", "utf8");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const srcObjId = randomUUID();

      await env.client1.reserveRuntimeObject({
        objectId: srcObjId,
        kind: "attachment",
        logicalName: "sender.txt",
        mimeType: "text/plain",
        sizeBytes: bytes.byteLength,
        sha256,
        generation: 1,
        retentionClass: "run",
      });
      await env.client1.uploadRuntimeObject({
        objectId: srcObjId,
        generation: 1,
        sha256,
        sizeBytes: bytes.byteLength,
        bytes,
      });
      const { client2 } = await env.advanceToEpoch2();
      const msgId = randomUUID();

      await env.db.transaction(async (tx) => {
        await tx.insert(schema.runMessages).values({
          id: msgId,
          runId: env.runId,
          sequence: 1,
          role: "user",
          content: "sender message",
          delivery: "queued",
          senderUserId: senderId,
        });
        await tx.insert(schema.scratchAttachments).values({
          id: randomUUID(),
          runId: env.runId,
          messageId: msgId,
          ordinal: 0,
          runtimeObjectId: srcObjId,
          kind: "uploaded_file",
          label: "sender.txt",
          value: srcObjId,
          fileName: "sender.txt",
          mimeType: "text/plain",
          byteSize: bytes.byteLength,
          sha256,
          storagePath: null,
        });
      });

      // 1. Revoked sender fails even while creator remains project owner
      await testDb.db
        .delete(schema.projectMembers)
        .where(
          and(
            eq(schema.projectMembers.projectId, projectId),
            eq(schema.projectMembers.userId, senderId),
          ),
        );
      const uploadsBefore = env.localFake.callsOf("uploadRuntimeObject").length;

      let revokedErr: unknown;

      try {
        await rebindScratchTurnUploadsForEpoch({
          db: env.db,
          runId: env.runId,
          messageId: msgId,
          client: client2,
          executionHosts: env.localHosts,
          expectedWorkspaceInputDigest: env.digest,
        });
      } catch (err) {
        revokedErr = err;
      }
      expect(revokedErr).toBeInstanceOf(MaisterError);
      expect(revokedErr).toMatchObject({ code: "UNAUTHORIZED" });
      expect((revokedErr as MaisterError).details?.reason).not.toBe(
        "runtime_object_missing",
      );
      expect(env.localFake.callsOf("uploadRuntimeObject")).toHaveLength(
        uploadsBefore,
      );

      // 2. Restore sender and remove creator -> rebind succeeds under sender's authority
      await testDb.db
        .insert(schema.projectMembers)
        .values({ projectId, userId: senderId, role: "member" });
      await testDb.db
        .delete(schema.projectMembers)
        .where(
          and(
            eq(schema.projectMembers.projectId, projectId),
            eq(schema.projectMembers.userId, creatorId),
          ),
        );

      const rebound = await rebindScratchTurnUploadsForEpoch({
        db: env.db,
        runId: env.runId,
        messageId: msgId,
        client: client2,
        executionHosts: env.localHosts,
        expectedWorkspaceInputDigest: env.digest,
      });

      expect(rebound.reboundObjectIds).toHaveLength(1);
    } finally {
      await testDb.db
        .delete(schema.projectMembers)
        .where(
          and(
            eq(schema.projectMembers.projectId, projectId),
            inArray(schema.projectMembers.userId, [creatorId, senderId]),
          ),
        );
    }
  });

  it("IT-SID-11(request-id-dedup): deduplicates concurrent mixed-case requestId, replays after host loss, and enforces local-package (project_id IS NULL) requestId replay/conflict", async () => {
    const m13ProjectId = randomUUID();
    const pkgRun1 = randomUUID();
    const pkgRun2 = randomUUID();
    const pkgHostSessionId = `pkg-sess-${randomUUID().slice(0, 8)}`;
    let launchedRunId: string | null = null;
    let seededHostId: string | null = null;

    await testDb.db.insert(schema.projects).values({
      id: m13ProjectId,
      slug: `m13-proj-${m13ProjectId.slice(0, 8)}`,
      name: "M13 Project",
      repoPath: `/nonexistent/local/path/${m13ProjectId}`,
      repoUrl: "https://git.example.test/sid/m13.git",
      mainBranch: "main",
      taskKey: "M13",
    });
    try {
    await testDb.db.insert(schema.projectMembers).values({
      projectId: m13ProjectId,
      userId,
      role: "owner",
    });
    const seeded = await seedReadyProjectSupervisor(testDb.db, {
      projectId: m13ProjectId,
      adminId: userId,
      runnerId: runnerRow.id,
      slots: 2,
    });
    seededHostId = seeded.hostId;
    const outFake = createFakeExecutionHost({
      hostKey: seeded.hostKey,
      bootId: seeded.bootId,
    });
    const baseCommit = "9".repeat(40);
    let observeArrivals = 0;
    const bothObserved = Promise.withResolvers<void>();

    outboundTransports.set(seeded.hostId, {
      ...outFake.transport,
      observeWorkspaceRevision: async () => {
        observeArrivals += 1;
        if (observeArrivals >= 2) {
          bothObserved.resolve();
        }
        await bothObserved.promise;

        return baseCommit;
      },
    });
    await testDb.db
      .insert(schema.platformRuntimeSettings)
      .values({ id: "singleton", defaultRunnerId: runnerRow.id })
      .onConflictDoUpdate({
        target: schema.platformRuntimeSettings.id,
        set: { defaultRunnerId: runnerRow.id },
      });

    const reqId = randomUUID();
    const buildLaunchBody = (overrides: {
      prompt?: string;
      requestId: string;
    }) =>
      scratchLaunchInputSchema.parse({
        projectId: m13ProjectId,
        baseBranch: "main",
        runnerId: runnerRow.id,
        prompt: overrides.prompt ?? "mixed-case dedup",
        requestId: overrides.requestId,
        placement: { kind: "pinned" as const, executionHostId: seeded.hostId },
      });
    const [resLower, resUpper] = await Promise.all([
      launchScratchRun({
        body: buildLaunchBody({ requestId: reqId.toLowerCase() }),
        userId,
      }),
      launchScratchRun({
        body: buildLaunchBody({ requestId: reqId.toUpperCase() }),
        userId,
      }),
    ]);

    launchedRunId = resLower.runId;
    expect(observeArrivals).toBe(2);
    expect(resUpper.runId).toBe(resLower.runId);
    await expect(
      launchScratchRun({
        body: buildLaunchBody({
          prompt: "conflicting prompt",
          requestId: reqId.toUpperCase(),
        }),
        userId,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "request_id_conflict" },
    });

    // 2. Launch replay after host loss (retire host + drop transport) still returns original runId
    await testDb.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx as never);
      await tx
        .update(schema.executionHosts)
        .set({ retiredAt: new Date() })
        .where(eq(schema.executionHosts.id, seeded.hostId));
      await tx
        .delete(schema.executionHostProjectGrants)
        .where(eq(schema.executionHostProjectGrants.hostId, seeded.hostId));
    });
    outboundTransports.delete(seeded.hostId);

    const replayedAfterLoss = await launchScratchRun({
      body: buildLaunchBody({ requestId: reqId }),
      userId,
    });

    expect(replayedAfterLoss.runId).toBe(resLower.runId);

    // 3. project_id IS NULL (local-package) requestId replay/conflict & unique index enforcement
    const pkgId = randomUUID();
    const pkgLaunchReqId = randomUUID();
    const pkgDigest = "e".repeat(64);
    const now = new Date();
    const pkgAcpSessionId = `pkg-acp-${randomUUID().slice(0, 8)}`;
    const pkgSessionId = randomUUID();

    fake.sessions.set(pkgHostSessionId, {
      sessionId: pkgHostSessionId,
      runId: pkgRun1,
      stepId: "scratch",
      acpSessionId: pkgAcpSessionId,
      executionWorkspaceId: `ws_${randomUUID().replaceAll("-", "")}` as never,
      assignmentId: "",
      assignmentEpoch: 1,
      createdByCommandId: randomUUID(),
      status: "live",
      steeringSupported: false,
    });

    await testDb.db.transaction(async (tx) => {
      await tx.insert(schema.localPackages).values({
        id: pkgId,
        name: "M13 Local Pkg",
        slug: `m13-pkg-${pkgId.slice(0, 8)}`,
        workingDir: `/tmp/m13-pkg-${pkgId.slice(0, 8)}`,
        lockedByUserId: userId,
        lockedBySession: `lock-${pkgId.slice(0, 8)}`,
        lockExpiresAt: new Date(now.getTime() + 3_600_000),
      });
      await tx.insert(schema.runs).values({
        id: pkgRun1,
        runKind: "scratch",
        projectId: null,
        localPackageId: pkgId,
        flowVersion: "scratch",
        flowRevision: "manual",
        status: "Running",
        createdByUserId: userId,
      });
      const placement = await mintPlacement(tx as never, {
        runId: pkgRun1,
        reason: "launch",
        host: hostRow,
      });

      fake.sessions.get(pkgHostSessionId)!.assignmentId = placement.id;
      await tx.insert(schema.scratchRuns).values({
        runId: pkgRun1,
        projectId: null,
        localPackageId: pkgId,
        name: "Local Pkg Scratch",
        visibility: "private",
        createdByUserId: userId,
        dialogStatus: "WaitingForUser",
        initialPrompt: "hello pkg",
        launchRequestId: pkgLaunchReqId,
        launchRequestDigest: pkgDigest,
        baseBranch: "main",
        baseCommit,
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
      });
      await tx.insert(schema.runSessions).values({
        id: pkgSessionId,
        runId: pkgRun1,
        sessionName: "default",
        executionAssignmentId: placement.id,
        hostSessionId: pkgHostSessionId,
        acpSessionId: pkgAcpSessionId,
        runnerId: runnerRow.id,
        capabilityAgent: "claude",
        runnerSnapshot: testRunnerSnapshot(runnerRow.id, "claude"),
      });
      await tx.insert(schema.runSessionIncarnations).values({
        id: randomUUID(),
        runSessionId: pkgSessionId,
        runId: pkgRun1,
        executionHostId: hostRow.id,
        executionAssignmentId: placement.id,
        assignmentEpoch: placement.epoch,
        hostSessionId: pkgHostSessionId,
        acpSessionId: pkgAcpSessionId,
        state: "active",
        origin: "native",
        createdAt: now,
      });
    });

    // Duplicate (local_package_id, created_by_user_id, launch_request_id) rejected by DB unique index
    await testDb.db.insert(schema.runs).values({
      id: pkgRun2,
      runKind: "scratch",
      projectId: null,
      localPackageId: pkgId,
      flowVersion: "scratch",
      flowRevision: "manual",
      status: "Running",
      createdByUserId: userId,
    });
    let dupErr: unknown;

    try {
      await testDb.db.insert(schema.scratchRuns).values({
        runId: pkgRun2,
        projectId: null,
        localPackageId: pkgId,
        name: "Duplicate Local Pkg Scratch",
        visibility: "private",
        createdByUserId: userId,
        dialogStatus: "Starting",
        initialPrompt: "dup",
        launchRequestId: pkgLaunchReqId,
        launchRequestDigest: pkgDigest,
        baseBranch: "main",
        baseCommit,
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
      });
      expect.unreachable("expected unique constraint violation");
    } catch (err) {
      dupErr = err;
    }
    expect(pgErrorOf(dupErr)).toMatchObject({
      code: "23505",
      constraint: "scratch_runs_launch_request_local_pkg_uq",
    });

    // Message requestId replay & conflict on project_id IS NULL Scratch run
    const msgReqId = randomUUID();
    const firstMsg = await sendScratchUserMessage({
      runId: pkgRun1,
      body: {
        content: "local pkg follow-up",
        attachments: [],
        requestId: msgReqId,
      },
      operatorUserId: userId,
      executionHosts: hosts,
    });
    const replayMsg = await sendScratchUserMessage({
      runId: pkgRun1,
      body: {
        content: "local pkg follow-up",
        attachments: [],
        requestId: msgReqId,
      },
      operatorUserId: userId,
      executionHosts: hosts,
    });

    expect(replayMsg.messageId).toBe(firstMsg.messageId);
    await expect(
      sendScratchUserMessage({
        runId: pkgRun1,
        body: {
          content: "different local pkg follow-up",
          attachments: [],
          requestId: msgReqId,
        },
        operatorUserId: userId,
        executionHosts: hosts,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "request_id_conflict" },
    });

    } finally {
      if (seededHostId) outboundTransports.delete(seededHostId);
      fake.sessions.delete(pkgHostSessionId);
      const runIds = [
        ...(launchedRunId ? [launchedRunId] : []),
        pkgRun1,
        pkgRun2,
      ];
      await testDb.db
        .update(schema.runs)
        .set({ status: "Done", endedAt: new Date() })
        .where(inArray(schema.runs.id, runIds));
      await testDb.db
        .update(schema.projects)
        .set({ archivedAt: new Date() })
        .where(eq(schema.projects.id, m13ProjectId));
    }
  });
});
