import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host";

import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { join } from "node:path";

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { STRUCTURED_ASK_UPLOAD_OBJECT_NAME } from "../../../../runtime/object-integrity";
import { MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY } from "../../../../runtime/object-transfer-windows";
import { CAPABILITY_EVIDENCE_VERSION } from "../../../../runtime/structured-ask-capability";
import { WORKSPACE_TERMINAL_EVENT } from "../../../../runtime/workspace-prepare";

import {
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { POST as postScratchDiscard } from "@/app/api/scratch-runs/[runId]/discard/route";
import { POST as postScratchInterrupt } from "@/app/api/scratch-runs/[runId]/interrupt/route";
import { closeDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { createExecutionHosts, mintPlacement } from "@/lib/execution-host";
import { readTransportCommandReceipt } from "@/lib/execution-host/command-receipt";
import { applyWorkspaceEvidence } from "@/lib/execution-host/events/workspace-prepare-projector";
import { createOwnedSession } from "@/lib/execution-host/owned-session-create";
import { encodeWorkspaceInputCapture } from "@/lib/execution-host/workspace-input-capture";
import { claimAddressedRunStop } from "@/lib/execution-host/workspace-stop";
import { MaisterError } from "@/lib/errors";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { reservedHostOccupancy } from "@/lib/execution-host/host-capacity-evidence";
import { executionProfileDigest } from "@/lib/execution-host/project-run-readiness";
import { evaluateRuntimeObjectHold } from "@/lib/execution-host/runtime-object-holds";
import { sweepExpiredRuntimeObjects } from "@/lib/execution-host/runtime-object-retention";
import { asExecutionWorkspaceId } from "@/lib/execution-host/types";
import {
  assertScratchTurnProvenUnsent,
  rebindScratchTurnUploadsForEpoch,
} from "@/lib/scratch-runs/epoch-rebind";
import {
  claimScratchIdleResume,
  driveScratchIdleResume,
} from "@/lib/scratch-runs/idle-resume";
import {
  buildScratchPreCreateIntent,
  computeScratchSetupDigest,
  persistScratchTurnInputCaptureInTx,
} from "@/lib/scratch-runs/launch-commit";
import { startTaskLaunchWorker } from "@/lib/tasks/launch-worker";
import { publishScratchTurnInputCaptureById } from "@/lib/scratch-runs/input-publication";
import { dispatchOwnedScratchCreate } from "@/lib/scratch-runs/owned-create-dispatch";
import { abandonActiveScratchCapturesInTx } from "@/lib/scratch-runs/pending-settlement";
import { promoteNextPending } from "@/lib/scheduler";
import {
  readScratchQuestionMediaForPrompt,
  scratchAskRebindObjectId,
} from "@/lib/scratch-runs/question-media-delivery";
import { admitScratchPrompt } from "@/lib/scratch-runs/prompt-owner";
import {
  loadScratchRecoveryRows,
  respawnScratchSession,
} from "@/lib/scratch-runs/respawn";
import {
  recoverAddressedFlowStop,
  recoverAddressedScratchStop,
} from "@/lib/runs/stop";
import {
  applicationLifecycle,
  registerApplicationLifecycle,
} from "@/lib/server-lifecycle";
import {
  dispatchQueuedScratchMessages,
  markScratchCrashed,
  sendScratchUserMessage,
  stopScratchWorkbench,
} from "@/lib/scratch-runs/service";
import { decoratePromptForPlanMode } from "@/lib/scratch-runs/launch";
import { runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import {
  testPlatformRunnerRow,
} from "@/lib/__tests__/runner-fixtures";
import {
  attachFakeCanonicalEventSink,
  createFakeExecutionHost,
  fakeExecutionHosts,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import { git, initRepo } from "@/test-support/git-fixture";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { seedReadyProjectSupervisor } from "@/test-support/retained-outbound-host";

const authState = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/auth", () => ({
  auth: async () =>
    authState.userId ? { user: { id: authState.userId } } : null,
}));

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

describe("Phase 5 — Follow-Up Turns, Queue/Steer, Resume/Recover & Settlement (T25–T28)", () => {
  let testDb: StartedPostgresTestDb;
  let db: Db;
  let tmpRoot: string;
  let repoPath: string;
  let worktreesDir: string;
  let runtimeDir: string;
  let userId: string;
  let projectId: string;
  let runnerRow: ReturnType<typeof testPlatformRunnerRow>;
  let runnerSnapshot: ReturnType<typeof snapshotRunner>;
  let baseCommit: string;
  const hostTransports = new Map<string, FakeExecutionHost["transport"]>();
  let priorLifecycle: ReturnType<typeof applicationLifecycle>;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of [
      "DB_URL",
      "MAISTER_WORKTREES_ROOT",
      "MAISTER_RUNTIME_ROOT",
      "MAISTER_MAX_CONCURRENT_RUNS",
    ]) {
      savedEnv[key] = process.env[key];
    }
    testDb = await startMainPostgresTestDb({
      databaseName: "scratch_phase5_lifecycle",
    });
    process.env.DB_URL = testDb.databaseUrl;
    db = testDb.db as unknown as Db;

    tmpRoot = await mkdtemp(path.join(tmpdir(), "maister-scratch-p5-"));
    repoPath = join(tmpRoot, "repo");
    worktreesDir = join(tmpRoot, "worktrees");
    runtimeDir = join(tmpRoot, "runtime");
    process.env.MAISTER_WORKTREES_ROOT = worktreesDir;
    process.env.MAISTER_RUNTIME_ROOT = runtimeDir;
    process.env.MAISTER_MAX_CONCURRENT_RUNS = "8";

    await initRepo(repoPath);
    await writeFile(join(repoPath, "README.md"), "# Phase 5 Repo\n", "utf8");
    await git(repoPath, "add", "README.md");
    await git(repoPath, "commit", "-m", "initial");
    baseCommit = (await git(repoPath, "rev-parse", "HEAD")).trim();

    userId = randomUUID();
    projectId = randomUUID();
    authState.userId = userId;
    runnerRow = testPlatformRunnerRow("p5-codex", "codex");

    await db.insert(schema.users).values({
      id: userId,
      email: "phase5-scratch@example.test",
      name: "Phase 5 Owner",
      role: "admin",
      accountStatus: "active",
      mustChangePassword: false,
    });
    await db.insert(schema.projects).values({
      id: projectId,
      slug: `p5-proj-${projectId.slice(0, 8)}`,
      name: "Phase 5 Project",
      repoPath,
      repoUrl: "https://git.example.test/p5/repo.git",
      mainBranch: "main",
      taskKey: "P5",
    });
    await db.insert(schema.projectMembers).values({
      projectId,
      userId,
      role: "owner",
    });
    await db
      .insert(schema.platformAcpRunners)
      .values(runnerRow)
      .onConflictDoNothing();
    const [platformRunner] = await db.select().from(schema.platformAcpRunners)
      .where(eq(schema.platformAcpRunners.id, runnerRow.id));
    if (!platformRunner) throw new Error("Missing pinned fixture runner");
    runnerSnapshot = snapshotRunner(runnerCatalogEntry(platformRunner));
    await db
      .insert(schema.platformRuntimeSettings)
      .values({ id: "singleton", defaultRunnerId: runnerRow.id })
      .onConflictDoUpdate({
        target: schema.platformRuntimeSettings.id,
        set: { defaultRunnerId: runnerRow.id },
      });

    await fakeExecutionHosts(db, { fake: createFakeExecutionHost() });
    priorLifecycle = applicationLifecycle();
    registerApplicationLifecycle({
      outboundExecutionHostTransport: (targetHostId: string) => {
        const transport = hostTransports.get(targetHostId);

        if (!transport) {
          throw new Error(`Missing test transport for host ${targetHostId}`);
        }

        return transport;
      },
      openExecutionHostObject: (
        targetHostId: string,
        objectId: string,
        options?: {
          range?: { start: number; end?: number };
          signal?: AbortSignal;
        },
      ) => {
        const transport = hostTransports.get(targetHostId);

        if (!transport) {
          throw new Error(`Missing test transport for host ${targetHostId}`);
        }

        return transport.openRuntimeObjectContent(objectId, options);
      },
      quiesce: () => {},
      drain: async () => {},
    } as never);
  });

  afterEach(async () => {
    authState.userId = userId;
    const now = new Date();
    // Leave capacity, command, capture, and retention state clean for the next scenario.
    await db
      .update(schema.runs)
      .set({ status: "Done", endedAt: now })
      .where(
        and(
          eq(schema.runs.projectId, projectId),
          inArray(schema.runs.status, [
            "Pending",
            "Running",
            "NeedsInput",
            "NeedsInputIdle",
          ]),
        ),
      );
    await db
      .update(schema.executionCommands)
      .set({
        state: "failed",
        transportState: "acknowledged",
        completedAt: now,
        updatedAt: now,
      })
      .where(
        inArray(schema.executionCommands.state, [
          "queued",
          "delivering",
          "accepted",
        ]),
      );
    await db
      .update(schema.scratchTurnInputCaptures)
      .set({
        state: "abandoned",
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: now,
      })
      .where(
        inArray(schema.scratchTurnInputCaptures.state, [
          "staged",
          "publishing",
        ]),
      );
    await db.delete(schema.executionRuntimeObjectRetentionProgress);
    hostTransports.clear();
    await db
      .insert(schema.projectMembers)
      .values({ projectId, userId, role: "owner" })
      .onConflictDoNothing();
  });

  afterAll(async () => {
    if (priorLifecycle) {
      registerApplicationLifecycle(priorLifecycle);
    } else {
      delete (globalThis as Record<symbol, unknown>)[
        Symbol.for("maister.application-lifecycle.v1")
      ];
    }
    await closeDb();
    await testDb.stop();
    await rm(tmpRoot, { recursive: true, force: true });
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /**
   * Seed a live host-owned Scratch Run (worktreePath = null, parentRepoPath = null)
   * on an enrolled outbound supervisor with an active session & incarnation.
   */
  async function seedHostOwnedActiveScratchRun(
    opts: {
      dialogStatus?: "WaitingForUser" | "Running" | "NeedsInput";
      steeringSupported?: boolean;
      workspaceFileRefV1?: boolean;
      multiWindowUploadV2?: boolean;
      ownerUserId?: string;
      omitPreCreateIntent?: boolean;
    } = {},
  ) {
    const ownerId = opts.ownerUserId ?? userId;
    const dialogStatus = opts.dialogStatus ?? "WaitingForUser";

    const seeded = await seedReadyProjectSupervisor(db, {
      projectId,
      adminId: userId,
      runnerId: runnerRow.id,
      slots: 4,
    });
    const hostId = seeded.hostId;

    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx as never);
      const lease = await readActiveDeliveryLease(tx, hostId);
      const [enrollment] = await tx
        .select()
        .from(schema.executionHostEnrollments)
        .where(eq(schema.executionHostEnrollments.hostId, hostId));
      const nextOps = new Set(lease!.effectiveOperations);

      if (opts.multiWindowUploadV2 ?? true) {
        nextOps.add(MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY);
      }
      await tx
        .update(schema.executionHostDelivery)
        .set({ effectiveOperations: [...nextOps] })
        .where(eq(schema.executionHostDelivery.hostId, hostId));
      const updatedLease = await readActiveDeliveryLease(tx, hostId);
      const profileDigest = executionProfileDigest(updatedLease!);
      await tx.update(schema.executionHostProjectReadiness)
        .set({ effectiveProfileDigest: profileDigest })
        .where(eq(schema.executionHostProjectReadiness.hostId, hostId));

      if (enrollment?.instanceId) {
        await tx
          .insert(schema.executionHostInstances)
          .values({
            id: "singleton",
            instanceId: enrollment.instanceId,
            origin: "https://maister.example.test",
          })
          .onConflictDoUpdate({
            target: schema.executionHostInstances.id,
            set: {
              instanceId: enrollment.instanceId,
              origin: "https://maister.example.test",
            },
          });
      }
      await tx
        .update(schema.executionHosts)
        .set({
          capabilities: {
            runtimeObjects: true,
            multiWindowUploadV2: opts.multiWindowUploadV2 ?? true,
            workspaceFileRefV1: opts.workspaceFileRefV1 ?? true,
            capabilityEvidence: {
              evidenceVersion: CAPABILITY_EVIDENCE_VERSION,
              sourceMode: "outbound",
              bootId: seeded.bootId,
              storeId: enrollment?.storeId ?? null,
              observationId: seeded.observationId,
              deliveryGeneration: updatedLease!.generation.toString(),
              credentialGeneration:
                updatedLease!.credentialGeneration.toString(),
              sessionId: updatedLease!.sessionId,
              mode: updatedLease!.mode,
              effectiveProfileDigest: profileDigest,
              observedAt: new Date().toISOString(),
            },
          },
        })
        .where(eq(schema.executionHosts.id, hostId));
    });

    const delivery = await readActiveDeliveryLease(db, hostId);
    const hostFake: FakeExecutionHost = createFakeExecutionHost({
      hostKey: seeded.hostKey,
      bootId: seeded.bootId,
    });
    const capturedPrompts: Array<{
      prompt: string;
      contentBlocks?: readonly Record<string, unknown>[];
    }> = [];

    hostFake.setPromptBehavior(async (ctx) => {
      capturedPrompts.push({
        prompt: ctx.envelope.payload.prompt,
        contentBlocks: ctx.envelope.payload.contentBlocks as
          readonly Record<string, unknown>[] | undefined,
      });

      return { stopReason: "end_turn", meta: null };
    });

    await attachFakeCanonicalEventSink(db, hostFake, hostId, {
      delivery: delivery!,
    });
    hostTransports.set(hostId, hostFake.transport);
    const hosts: ExecutionHosts = createExecutionHosts({
      db,
      transport: hostFake.transport,
    });

    const runId = randomUUID();
    const seededCapability = {
      profile: JSON.stringify({ version: 1, seeded: true }),
      instructions: "# Seeded Host Capability",
    };
    const seededProfileDigest = "a".repeat(64);
    const seededBundleDigest = encodeWorkspaceInputCapture([]).contentDigest;
    const seededPreCreateIntent = opts.omitPreCreateIntent
      ? null
      : buildScratchPreCreateIntent({
          runId,
          projectId,
          createdByUserId: ownerId,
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
          baseCommit,
          profileDigest: seededProfileDigest,
          setup: {
            bundleFiles: [],
            bundleContentDigest: seededBundleDigest,
            setupDigest: computeScratchSetupDigest({
              profileDigest: seededProfileDigest,
              bundleContentDigest: seededBundleDigest,
              capabilityContent: seededCapability,
              mcpServers: [],
              supportedMcps: [],
            }),
            capabilityContent: seededCapability,
            mcpServers: [],
            supportedMcps: [],
          },
        });
    const seededWorkspaceDigest =
      seededPreCreateIntent?.workspaceInputDigest ?? "a".repeat(64);

    const assignmentId = randomUUID();
    const workspaceId = randomUUID();
    const sessionId = randomUUID();
    const hostSessionId = `host-sess-${randomUUID().slice(0, 8)}`;
    const acpSessionId = `acp-sess-${randomUUID().slice(0, 8)}`;
    const incarnationId = randomUUID();
    const execWorkspaceId = asExecutionWorkspaceId(
      `ws_${randomUUID().replace(/-/g, "")}`,
    );
    const now = new Date();

    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx as never);
      await tx.insert(schema.runs).values({
        id: runId,
        projectId,
        runKind: "scratch",
        flowVersion: "scratch",
        status: "Running",
        createdByUserId: ownerId,
        currentStepId: "scratch",
        startedAt: now,
      });
      await tx.insert(schema.executionAssignments).values({
        id: assignmentId,
        runId,
        executionHostId: hostId,
        epoch: 1,
        state: "active",
        placementReason: "launch",
        executionWorkspaceId: execWorkspaceId,
        createdAt: now,
      });
      await tx
        .update(schema.runs)
        .set({ executionAssignmentId: assignmentId })
        .where(eq(schema.runs.id, runId));

      await tx.insert(schema.workspaces).values({
        id: workspaceId,
        runId,
        projectId,
        ownershipKind: "host_owned",
        executionHostId: hostId,
        executionWorkspaceId: null,
        preparationAssignmentId: assignmentId,
        workspaceGeneration: 1,
        workspaceMaterializationGeneration: null,
        workspaceInputDigest: seededWorkspaceDigest,
        worktreePath: null,
        parentRepoPath: null,
        branch: `maister/scratch/p5-${runId.slice(0, 8)}`,
        baseBranch: "main",
        baseCommit,
      });
      await tx.insert(schema.workspaceInputCaptures).values({
        workspaceId,
        originUserId: ownerId,
        files: [],
        contentDigest: seededBundleDigest,
      });
      await tx
        .update(schema.workspaces)
        .set({
          executionWorkspaceId: execWorkspaceId,
          workspaceMaterializationGeneration: 1,
        })
        .where(eq(schema.workspaces.id, workspaceId));
      await tx.insert(schema.scratchRuns).values({
        runId,
        projectId,
        name: "Phase 5 Scratch",
        visibility: "project",
        createdByUserId: ownerId,
        dialogStatus,
        preCreateStage: "create_issued",
        preCreateIntent: seededPreCreateIntent,
        initialPrompt: "",
        baseBranch: "main",
        baseCommit,
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
        createdAt: now,
        updatedAt: now,
      });
      await tx.insert(schema.runSessions).values({
        id: sessionId,
        runId,
        sessionName: "default",
        executionAssignmentId: assignmentId,
        hostSessionId,
        acpSessionId,
        runnerId: runnerRow.id,
        capabilityAgent: "codex",
        runnerSnapshot,
        createdAt: now,
        updatedAt: now,
      });
      await tx.insert(schema.runSessionIncarnations).values({
        id: incarnationId,
        runSessionId: sessionId,
        runId,
        executionHostId: hostId,
        executionAssignmentId: assignmentId,
        assignmentEpoch: 1,
        hostSessionId,
        acpSessionId,
        state: "active",
        origin: "native",
        steeringSupported: opts.steeringSupported ?? false,
        createdAt: now,
      });
    });

    // Register workspace + live session in fake execution host
    hostFake.workspaces.set(execWorkspaceId, {
      executionWorkspaceId: execWorkspaceId,
      runId,
      projectSlug: `p5-proj-${projectId.slice(0, 8)}`,
      kind: "git_worktree",
      adoptedAt: now.toISOString(),
      releasedAt: null,
      path: `/remote-host-only/ws/${runId}`,
    });
    hostFake.sessions.set(hostSessionId, {
      sessionId: hostSessionId,
      runId,
      stepId: "scratch",
      acpSessionId,
      executionWorkspaceId: execWorkspaceId,
      assignmentId,
      assignmentEpoch: 1,
      createdByCommandId: randomUUID(),
      status: "live",
      steeringSupported: opts.steeringSupported ?? false,
    });

    return {
      runId,
      hostId,
      assignmentId,
      workspaceId,
      workspaceInputDigest: seededWorkspaceDigest,
      sessionId,
      hostSessionId,
      acpSessionId,
      incarnationId,
      execWorkspaceId,
      fake: hostFake,
      hosts,
      capturedPrompts,
    };
  }

  // -------------------------------------------------------------------------
  // T25 — IT-SID-11(a): Follow-up turns with null worktreePath, requestId
  // replay/conflict, mutual exclusion, and post-upload authz denial cleanup
  // -------------------------------------------------------------------------
  describe("T25 — IT-SID-11(a): Unified follow-up turns, requestId replay & post-upload authz cleanup", () => {
    it("accepts file-only, image-only, file_path-only, and mixed follow-up turns on host-owned Scratch with worktreePath: null and exact ordinal order", async () => {
      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "WaitingForUser",
        workspaceFileRefV1: true,
      });

      // 1. File-only follow-up (content: "")
      const textBytes = Buffer.from("follow-up secret file body", "utf8");
      const textSha = createHash("sha256").update(textBytes).digest("hex");
      const r1 = await sendScratchUserMessage({
        runId: env.runId,
        body: { content: "", attachments: [] },
        uploadedFiles: [
          {
            fileName: "followup.txt",
            mimeType: "text/plain",
            byteSize: textBytes.byteLength,
            bytes: textBytes,
          },
        ],
        executionHosts: env.hosts,
      });

      expect(r1.delivery).toBe("prompted");
      const [att1] = await db
        .select()
        .from(schema.scratchAttachments)
        .where(eq(schema.scratchAttachments.messageId, r1.messageId));

      expect(att1?.sha256).toBe(textSha);
      expect(att1?.ordinal).toBe(0);
      expect(env.capturedPrompts[0]?.contentBlocks).toEqual([
        expect.objectContaining({
          type: "runtime_object",
          objectId: att1?.runtimeObjectId,
          mimeType: "text/plain",
        }),
      ]);

      await db
        .update(schema.scratchRuns)
        .set({ dialogStatus: "WaitingForUser" })
        .where(eq(schema.scratchRuns.runId, env.runId));

      // 2. Image-only follow-up (content: "")
      const imgSha = createHash("sha256").update(TINY_PNG).digest("hex");
      const r2 = await sendScratchUserMessage({
        runId: env.runId,
        body: { content: "", attachments: [] },
        uploadedFiles: [
          {
            fileName: "shot.png",
            mimeType: "image/png",
            byteSize: TINY_PNG.byteLength,
            bytes: TINY_PNG,
          },
        ],
        executionHosts: env.hosts,
      });

      expect(r2.delivery).toBe("prompted");
      const [att2] = await db
        .select()
        .from(schema.scratchAttachments)
        .where(eq(schema.scratchAttachments.messageId, r2.messageId));

      expect(att2?.sha256).toBe(imgSha);
      expect(env.capturedPrompts[1]?.contentBlocks).toEqual([
        expect.objectContaining({
          type: "runtime_object",
          objectId: att2?.runtimeObjectId,
          mimeType: "image/png",
        }),
      ]);

      await db
        .update(schema.scratchRuns)
        .set({ dialogStatus: "WaitingForUser" })
        .where(eq(schema.scratchRuns.runId, env.runId));

      // 3. file_path-only follow-up (content: "") on host-owned workspace (worktreePath = null)
      const r3 = await sendScratchUserMessage({
        runId: env.runId,
        body: {
          content: "",
          attachments: [
            { kind: "file_path", value: "src/remote-only.ts", label: "remote" },
          ],
        },
        uploadedFiles: [],
        executionHosts: env.hosts,
      });

      expect(r3.delivery).toBe("prompted");
      expect(env.capturedPrompts[2]?.contentBlocks).toEqual([
        {
          type: "workspace_file_ref",
          relativePath: "src/remote-only.ts",
          name: "remote",
          ordinal: 0,
        },
      ]);

      await db
        .update(schema.scratchRuns)
        .set({ dialogStatus: "WaitingForUser" })
        .where(eq(schema.scratchRuns.runId, env.runId));

      // 4. Mixed turn (file_path + text_note + 2 uploads) preserves exact ordinals & retires staging bytes
      const b1 = Buffer.from("first-upload", "utf8");
      const b2 = Buffer.from("second-upload", "utf8");
      const r4 = await sendScratchUserMessage({
        runId: env.runId,
        body: {
          content: "Inspect all ordered resources",
          attachments: [
            { kind: "file_path", value: "docs/spec.md" },
            { kind: "text_note", label: "Note", value: "Check order" },
          ],
        },
        uploadedFiles: [
          {
            fileName: "alpha.txt",
            mimeType: "text/plain",
            byteSize: b1.byteLength,
            bytes: b1,
          },
          {
            fileName: "beta.txt",
            mimeType: "text/plain",
            byteSize: b2.byteLength,
            bytes: b2,
          },
        ],
        executionHosts: env.hosts,
      });

      expect(r4.delivery).toBe("prompted");
      const storedRows = await db
        .select()
        .from(schema.scratchAttachments)
        .where(eq(schema.scratchAttachments.messageId, r4.messageId))
        .orderBy(asc(schema.scratchAttachments.ordinal));

      expect(
        storedRows.map((row) => ({ kind: row.kind, ordinal: row.ordinal })),
      ).toEqual([
        { kind: "file_path", ordinal: 0 },
        { kind: "text_note", ordinal: 1 },
        { kind: "uploaded_file", ordinal: 2 },
        { kind: "uploaded_file", ordinal: 3 },
      ]);
      expect(
        (env.capturedPrompts[3]?.contentBlocks ?? []).map((b) => b.type),
      ).toEqual([
        "text",
        "workspace_file_ref",
        "runtime_object",
        "runtime_object",
      ]);

      // Transient staging bytes MUST be deleted after commit
      const remainingBytes = await db
        .select({ itemId: schema.scratchTurnInputBytes.itemId })
        .from(schema.scratchTurnInputBytes)
        .innerJoin(
          schema.scratchTurnInputItems,
          eq(
            schema.scratchTurnInputItems.id,
            schema.scratchTurnInputBytes.itemId,
          ),
        )
        .innerJoin(
          schema.scratchTurnInputCaptures,
          eq(
            schema.scratchTurnInputCaptures.id,
            schema.scratchTurnInputItems.captureId,
          ),
        )
        .where(eq(schema.scratchTurnInputCaptures.runId, env.runId));

      expect(remainingBytes).toHaveLength(0);
    });

    it("deduplicates requestId replay across busy/idle transitions, rejects changed payloads with 409 request_id_conflict, and forbids requestId + viaOperationId together", async () => {
      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "WaitingForUser",
      });

      const reqId = randomUUID();
      const uploadBytes = Buffer.from("idempotent-body", "utf8");

      // Mutual exclusion: requestId + viaOperationId -> 400 CONFIG
      await expect(
        sendScratchUserMessage({
          runId: env.runId,
          body: { content: "both keys", attachments: [], requestId: reqId },
          viaOperationId: "scratch-ask:some-id",
          executionHosts: env.hosts,
        }),
      ).rejects.toMatchObject({
        code: "CONFIG",
        details: { reason: "validation_error" },
      });

      // First accepted send with requestId + upload
      const first = await sendScratchUserMessage({
        runId: env.runId,
        body: { content: "Retry me safely", attachments: [], requestId: reqId },
        uploadedFiles: [
          {
            fileName: "idem.txt",
            mimeType: "text/plain",
            byteSize: uploadBytes.byteLength,
            bytes: uploadBytes,
          },
        ],
        executionHosts: env.hosts,
      });

      expect(first.delivery).toBe("prompted");
      expect(env.capturedPrompts).toHaveLength(1);

      // Simulate dialog busy state transition before network retry arrives
      await db
        .update(schema.scratchRuns)
        .set({ dialogStatus: "Running" })
        .where(eq(schema.scratchRuns.runId, env.runId));

      // Replay while dialog is Running -> exact same message, ZERO new sends or uploads
      const replayWhileBusy = await sendScratchUserMessage({
        runId: env.runId,
        body: { content: "Retry me safely", attachments: [], requestId: reqId },
        uploadedFiles: [
          {
            fileName: "idem.txt",
            mimeType: "text/plain",
            byteSize: uploadBytes.byteLength,
            bytes: uploadBytes,
          },
        ],
        executionHosts: env.hosts,
      });

      expect(replayWhileBusy.messageId).toBe(first.messageId);
      expect(replayWhileBusy.sequence).toBe(first.sequence);
      expect(env.capturedPrompts).toHaveLength(1);
      expect(env.fake.callsOf("uploadRuntimeObject")).toHaveLength(1);

      // Replay with changed content under same requestId -> 409 CONFLICT request_id_conflict
      await expect(
        sendScratchUserMessage({
          runId: env.runId,
          body: {
            content: "Different content!",
            attachments: [],
            requestId: reqId,
          },
          uploadedFiles: [
            {
              fileName: "idem.txt",
              mimeType: "text/plain",
              byteSize: uploadBytes.byteLength,
              bytes: uploadBytes,
            },
          ],
          executionHosts: env.hosts,
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "request_id_conflict" },
      });

      const msgs = await db
        .select()
        .from(schema.runMessages)
        .where(eq(schema.runMessages.runId, env.runId));

      expect(msgs).toHaveLength(1);
    });

    it("keeps the same request ID independent for two authorized senders", async () => {
      const env = await seedHostOwnedActiveScratchRun({ dialogStatus: "Running" });
      const other = randomUUID();
      await db.insert(schema.users).values({
        id: other, email: `${other}@example.test`, name: "Second operator",
        role: "admin", accountStatus: "active", mustChangePassword: false,
      });
      await db.insert(schema.projectMembers).values({ projectId, userId: other, role: "owner" });
      const body = { content: "Same text", attachments: [], requestId: randomUUID() };
      const send = () => sendScratchUserMessage({ runId: env.runId, body, executionHosts: env.hosts });
      const first = await send();
      authState.userId = other;
      const second = await send();
      expect(second.messageId).not.toBe(first.messageId);
      expect((await send()).messageId).toBe(second.messageId);
      authState.userId = userId;
      expect((await send()).messageId).toBe(first.messageId);
      await stopScratchWorkbench(env.runId, { db, executionHosts: env.hosts, requestedBy: userId });
    });

    it("expires lost follow-up and rebind staging without delivering unaccepted turns", async () => {
      const env = await seedHostOwnedActiveScratchRun({ dialogStatus: "Running" });
      const bytes = Buffer.from("worker disappeared");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      for (const scope of ["message", "rebind", "rebind-ask"]) {
        await persistScratchTurnInputCaptureInTx(db, {
          runId: env.runId, actorUserId: userId, messageId: null,
          turnScopeKey: `${scope}:${randomUUID()}`, executionAssignmentId: env.assignmentId,
          assignmentEpoch: 1, workspaceId: env.workspaceId, now: new Date(Date.now() - 120_000),
          deadlineMs: 10_000,
          items: [{ kind: "uploaded_file", ordinal: 0, fileName: "lost.txt", originalFileName: "lost.txt",
            mimeType: "text/plain", byteSize: bytes.byteLength, bytes, sha256, sourceProvenance: null }],
        });
      }
      const worker = startTaskLaunchWorker({ db });
      try {
        await vi.waitFor(async () => {
          const pending = await db.select().from(schema.scratchTurnInputBytes)
            .where(eq(schema.scratchTurnInputBytes.runId, env.runId));
          expect(pending).toHaveLength(0);
        }, { timeout: 4000, interval: 100 });
      } finally {
        await worker.stop();
      }
      const captures = await db.select().from(schema.scratchTurnInputCaptures)
        .where(eq(schema.scratchTurnInputCaptures.runId, env.runId));
      expect(captures.map((cap) => cap.state)).toEqual(["abandoned", "abandoned", "abandoned"]);
      expect(await db.select().from(schema.scratchTurnInputBytes)
        .where(eq(schema.scratchTurnInputBytes.runId, env.runId))).toHaveLength(0);
      expect(env.fake.callsOf("uploadRuntimeObject")).toHaveLength(0);
      expect(env.capturedPrompts).toHaveLength(0);
      await stopScratchWorkbench(env.runId, { db, executionHosts: env.hosts, requestedBy: userId });
    });

    it("B14: answers an authorized follow-up retry and conflict after the outbound lease closes without resolving an execution client", async () => {
      const env = await seedHostOwnedActiveScratchRun();
      const request = {
        runId: env.runId,
        body: {
          content: "Check the file",
          requestId: randomUUID(),
          attachments: [{ kind: "file_path" as const, value: "docs/spec.md" }],
        },
        executionHosts: env.hosts,
      };
      const accepted = await sendScratchUserMessage(request);

      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx as never);
        await tx
          .update(schema.executionHostDelivery)
          .set({ closedAt: new Date() })
          .where(eq(schema.executionHostDelivery.hostId, env.hostId));
      });
      expect(await readActiveDeliveryLease(db, env.hostId)).toBeUndefined();
      const bind = vi.spyOn(env.hosts, "executionFor");

      await expect(sendScratchUserMessage(request)).resolves.toMatchObject({
        messageId: accepted.messageId,
        sequence: accepted.sequence,
        delivery: accepted.delivery,
      });
      await expect(
        sendScratchUserMessage({
          ...request,
          body: { ...request.body, content: "Changed" },
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "request_id_conflict" },
      });
      expect(bind).not.toHaveBeenCalled();
      expect(env.capturedPrompts).toHaveLength(1);
    });

    async function seedRevocableScratchMember() {
      const memberId = randomUUID();

      await db.insert(schema.users).values({
        id: memberId,
        email: `member-${memberId.slice(0, 8)}@example.test`,
        name: "Revocable Member",
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      });
      await db.insert(schema.projectMembers).values({
        projectId,
        userId: memberId,
        role: "member",
      });
      authState.userId = memberId;

      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "WaitingForUser",
        ownerUserId: memberId,
      });

      return { memberId, env };
    }

    it("B14: denies the locked replay when another request wins and the sender loses access before commit", async () => {
      const { memberId, env } = await seedRevocableScratchMember();
      const request = {
        runId: env.runId,
        body: { content: "Race", attachments: [], requestId: randomUUID() },
        executionHosts: env.hosts,
      };

      await expect(
        sendScratchUserMessage({
          ...request,
          onBeforeCommitAfterUpload: async () => {
            await sendScratchUserMessage(request);
            await db
              .delete(schema.projectMembers)
              .where(
                and(
                  eq(schema.projectMembers.projectId, projectId),
                  eq(schema.projectMembers.userId, memberId),
                ),
              );
          },
        }),
      ).rejects.toMatchObject({
        code: expect.stringMatching(/UNAUTHORIZED|NOT_FOUND/),
      });
      expect(env.capturedPrompts).toHaveLength(1);
    });

    it("abandons provisional capture, deletes staging bytes, releases GC hold, and deletes provisional runtime object when authorization is revoked after upload", async () => {
      const { memberId, env } = await seedRevocableScratchMember();
      const bytes = Buffer.from("secret-before-revocation", "utf8");
      let observedProvisionalObjectId: string | null = null;
      let holdReasonDuringUpload: string | null = null;

      await expect(
        sendScratchUserMessage({
          runId: env.runId,
          body: { content: "Should not commit", attachments: [] },
          uploadedFiles: [
            {
              fileName: "revoked.txt",
              mimeType: "text/plain",
              byteSize: bytes.byteLength,
              bytes,
            },
          ],
          executionHosts: env.hosts,
          onBeforeCommitAfterUpload: async () => {
            const [item] = await db
              .select()
              .from(schema.scratchTurnInputItems)
              .innerJoin(
                schema.scratchTurnInputCaptures,
                eq(
                  schema.scratchTurnInputCaptures.id,
                  schema.scratchTurnInputItems.captureId,
                ),
              )
              .where(eq(schema.scratchTurnInputCaptures.runId, env.runId));

            observedProvisionalObjectId =
              item?.scratch_turn_input_items.runtimeObjectId ?? null;
            if (observedProvisionalObjectId) {
              const [objRow] = await db
                .select()
                .from(schema.executionRuntimeObjects)
                .where(
                  eq(
                    schema.executionRuntimeObjects.id,
                    observedProvisionalObjectId,
                  ),
                );

              if (objRow) {
                holdReasonDuringUpload = await evaluateRuntimeObjectHold(
                  db,
                  objRow,
                );
              }
            }

            // Revoke sender's project grant between upload completion and locked commit!
            await db
              .delete(schema.projectMembers)
              .where(
                and(
                  eq(schema.projectMembers.projectId, projectId),
                  eq(schema.projectMembers.userId, memberId),
                ),
              );
          },
        }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

      expect(observedProvisionalObjectId).toBeTruthy();
      expect(holdReasonDuringUpload).toBe("referenced_attachment");

      const msgs = await db
        .select()
        .from(schema.runMessages)
        .where(eq(schema.runMessages.runId, env.runId));
      const atts = await db
        .select()
        .from(schema.scratchAttachments)
        .where(eq(schema.scratchAttachments.runId, env.runId));

      expect(msgs).toHaveLength(0);
      expect(atts).toHaveLength(0);
      expect(env.capturedPrompts).toHaveLength(0);

      const [cap] = await db
        .select()
        .from(schema.scratchTurnInputCaptures)
        .where(eq(schema.scratchTurnInputCaptures.runId, env.runId));

      expect(cap?.state).toBe("abandoned");
      const leftoverBytes = await db
        .select()
        .from(schema.scratchTurnInputBytes)
        .innerJoin(
          schema.scratchTurnInputItems,
          eq(
            schema.scratchTurnInputItems.id,
            schema.scratchTurnInputBytes.itemId,
          ),
        )
        .where(eq(schema.scratchTurnInputItems.captureId, cap.id));

      expect(leftoverBytes).toHaveLength(0);
      const [objRowAfter] = await db
        .select()
        .from(schema.executionRuntimeObjects)
        .where(
          eq(schema.executionRuntimeObjects.id, observedProvisionalObjectId!),
        );
      const holdAfter = objRowAfter
        ? await evaluateRuntimeObjectHold(db, objRowAfter)
        : null;

      // Provisional capture hold ("referenced_attachment") MUST be released after abandonment
      expect(holdAfter).not.toBe("referenced_attachment");
      expect(
        env.fake
          .callsOf("deleteRuntimeObject")
          .some((call) =>
            JSON.stringify(call).includes(observedProvisionalObjectId!),
          ),
      ).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // T26 — IT-SID-11(b): Outbound steer gating, queue priority & ordinal order,
  // Structured Ask delivery, and sender grant recheck on dequeue
  // -------------------------------------------------------------------------
  describe("T26 — IT-SID-11(b): Outbound steer gating, queue ordering, Structured Ask priority & dequeue grant recheck", () => {
    it("IT-EDGE-RPW-08 queues a busy message on an older outbound host even when the adapter advertises steeringSupported=true (zero steer commands)", async () => {
      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "Running",
        steeringSupported: true,
        workspaceFileRefV1: true,
      });

      await db.insert(schema.executionCommands).values({
        id: randomUUID(),
        runId: env.runId,
        executionHostId: env.hostId,
        executionAssignmentId: env.assignmentId,
        assignmentEpoch: 1,
        kind: "session.prompt",
        state: "accepted",
        transportState: "acknowledged",
        maxAttempts: 1,
        targetSessionId: env.hostSessionId,
        ownerKind: "scratch_message",
        logicalOperationKey: `scratch_message:initial:${env.runId}`,
        requestSchema: "maister.command.request.v1",
        requestSha256: "a".repeat(64),
        ownerRef: {
          version: 1,
          variant: "initial",
          runId: env.runId,
          runSessionId: env.sessionId,
          incarnationId: env.incarnationId,
          assignmentId: env.assignmentId,
          assignmentEpoch: 1,
          turnId: env.runId,
          scratchRunId: env.runId,
          promptOrdinal: 0,
        },
        payload: { prompt: "in-flight turn" },
      });

      const upload = Buffer.from("busy-queued-file", "utf8");
      const res = await sendScratchUserMessage({
        runId: env.runId,
        body: {
          content: "Busy follow-up on outbound",
          attachments: [{ kind: "file_path", value: "src/queued.ts" }],
        },
        uploadedFiles: [
          {
            fileName: "queued.txt",
            mimeType: "text/plain",
            byteSize: upload.byteLength,
            bytes: upload,
          },
        ],
        executionHosts: env.hosts,
      });

      expect(res.delivery).toBe("queued");

      const steerCommands = await db
        .select()
        .from(schema.executionCommands)
        .where(
          and(
            eq(schema.executionCommands.runId, env.runId),
            eq(schema.executionCommands.kind, "session.steer"),
          ),
        );

      expect(steerCommands).toHaveLength(0);
      expect(env.fake.callsOf("steer")).toHaveLength(0);
    });

    it("dequeues scratch-ask: ahead of older user messages, preserves explicit ordinal order over inverted created_at, and delivers workspace_file_ref with worktreePath: null", async () => {
      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "WaitingForUser",
        workspaceFileRefV1: true,
      });

      const client = await env.hosts.forRun(env.runId);
      const u1Bytes = Buffer.from("ordinal-2-file", "utf8");
      const u2Bytes = Buffer.from("ordinal-3-file", "utf8");
      const u1Sha = createHash("sha256").update(u1Bytes).digest("hex");
      const u2Sha = createHash("sha256").update(u2Bytes).digest("hex");
      const u1Id = randomUUID();
      const u2Id = randomUUID();

      await client.reserveRuntimeObject({
        objectId: u1Id,
        kind: "attachment",
        logicalName: "u1.txt",
        mimeType: "text/plain",
        sizeBytes: u1Bytes.byteLength,
        sha256: u1Sha,
        generation: 1,
        retentionClass: "run",
      });
      await client.uploadRuntimeObject({
        objectId: u1Id,
        generation: 1,
        sha256: u1Sha,
        sizeBytes: u1Bytes.byteLength,
        bytes: u1Bytes,
      });
      await client.reserveRuntimeObject({
        objectId: u2Id,
        kind: "attachment",
        logicalName: "u2.txt",
        mimeType: "text/plain",
        sizeBytes: u2Bytes.byteLength,
        sha256: u2Sha,
        generation: 1,
        retentionClass: "run",
      });
      await client.uploadRuntimeObject({
        objectId: u2Id,
        generation: 1,
        sha256: u2Sha,
        sizeBytes: u2Bytes.byteLength,
        bytes: u2Bytes,
      });

      // Queued user message (sequence 1) with INTENTIONALLY inverted created_at timestamps!
      const userMsgId = randomUUID();

      await db.insert(schema.runMessages).values({
        id: userMsgId,
        runId: env.runId,
        sequence: 1,
        role: "user",
        content: "Ordered queued user turn",
        delivery: "queued",
        senderUserId: userId,
      });
      const older = new Date("2026-01-01T00:00:01Z");
      const middle = new Date("2026-01-01T00:00:02Z");
      const newer = new Date("2026-01-01T00:00:03Z");

      await db.insert(schema.scratchAttachments).values([
        {
          id: randomUUID(),
          runId: env.runId,
          messageId: userMsgId,
          ordinal: 3,
          runtimeObjectId: u2Id,
          kind: "uploaded_file",
          label: "u2.txt",
          value: u2Id,
          fileName: "u2.txt",
          mimeType: "text/plain",
          byteSize: u2Bytes.byteLength,
          sha256: u2Sha,
          storagePath: null,
          createdAt: older, // older created_at, higher ordinal!
        },
        {
          id: randomUUID(),
          runId: env.runId,
          messageId: userMsgId,
          ordinal: 2,
          runtimeObjectId: u1Id,
          kind: "uploaded_file",
          label: "u1.txt",
          value: u1Id,
          fileName: "u1.txt",
          mimeType: "text/plain",
          byteSize: u1Bytes.byteLength,
          sha256: u1Sha,
          storagePath: null,
          createdAt: newer, // newer created_at, lower ordinal!
        },
        {
          id: randomUUID(),
          runId: env.runId,
          messageId: userMsgId,
          ordinal: 0,
          kind: "file_path",
          label: "src/ordered.ts",
          value: "src/ordered.ts",
          createdAt: middle,
        },
      ]);

      // Queued Structured Ask message (sequence 2, HIGHER sequence than userMsgId!)
      const hitlId = randomUUID();
      const askMsgId = randomUUID();
      const askObjId = randomUUID();
      const askBytes = Buffer.from("structured-ask-answer-seal", "utf8");
      const askSha = createHash("sha256").update(askBytes).digest("hex");

      await client.reserveRuntimeObject({
        objectId: askObjId,
        kind: "attachment",
        logicalName: STRUCTURED_ASK_UPLOAD_OBJECT_NAME,
        mimeType: "text/plain",
        sizeBytes: askBytes.byteLength,
        sha256: askSha,
        generation: 1,
        retentionClass: "run",
      });
      await client.uploadRuntimeObject({
        objectId: askObjId,
        generation: 1,
        sha256: askSha,
        sizeBytes: askBytes.byteLength,
        bytes: askBytes,
      });

      const pubId = randomUUID();

      await db.insert(schema.hitlRequests).values({
        id: hitlId,
        runId: env.runId,
        stepId: "scratch",
        kind: "form",
        prompt: "Provide evidence",
        response: '{"file":"seal.txt"}',
        respondedAt: new Date(),
        answerAttribution: {
          version: 1,
          answeredVia: "session",
          ownerUserId: userId,
        },
      });
      await db.insert(schema.mediaQuestionSubjects).values({
        id: hitlId,
        runId: env.runId,
        hitlRequestId: hitlId,
      });
      await db.insert(schema.mediaPublications).values({
        id: pubId,
        runId: env.runId,
        producerScope: `hitl:${hitlId}`,
        intentKey: `seal:${hitlId}`,
        requestDigest: askSha,
        reservedObjectId: askObjId,
        objectId: askObjId,
        generation: 1,
        sourceKind: "responder_upload",
        state: "available",
        verifiedMediaType: "text/plain",
        sha256: askSha,
        sizeBytes: BigInt(askBytes.byteLength),
        sourceWitness: {
          name: "seal.txt",
          requestId: hitlId,
          fieldId: "evidence",
          responderId: userId,
        },
      });
      await db.insert(schema.hitlMediaUses).values({
        requestId: hitlId,
        publicationId: pubId,
        fieldId: "evidence",
        role: "answer",
        ordinal: 0,
        sourceKind: "publication",
        sourceId: pubId,
      });
      await db.insert(schema.runMessages).values({
        id: askMsgId,
        runId: env.runId,
        sequence: 2,
        role: "user",
        content: "Structured Ask reply",
        delivery: "queued",
        viaOperationId: `scratch-ask:${hitlId}`,
        senderUserId: userId,
      });

      // Dispatch #1 MUST pick scratch-ask: (sequence 2) ahead of userMsg (sequence 1),
      // and its completion automatically wakes the next queued turn (userMsg)!
      const d1 = await dispatchQueuedScratchMessages(db, env.runId, env.hosts);

      expect(d1.dispatched).toBe(true);
      expect(env.capturedPrompts[0]?.prompt).toContain("Structured Ask reply");
      expect(env.capturedPrompts[0]?.contentBlocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "runtime_object",
            objectId: askObjId,
          }),
        ]),
      );

      // Wait for the chained automatic dequeue of userMsg (sequence 1) to complete
      await vi.waitFor(
        async () => {
          expect(env.capturedPrompts).toHaveLength(2);
          const [row] = await db
            .select({ dialogStatus: schema.scratchRuns.dialogStatus })
            .from(schema.scratchRuns)
            .where(eq(schema.scratchRuns.runId, env.runId));

          expect(row?.dialogStatus).toBe("WaitingForUser");
        },
        { timeout: 5_000 },
      );

      expect(env.capturedPrompts[1]?.contentBlocks).toEqual([
        expect.objectContaining({ type: "text" }),
        expect.objectContaining({
          type: "workspace_file_ref",
          relativePath: "src/ordered.ts",
          ordinal: 0,
        }),
        expect.objectContaining({
          type: "runtime_object",
          objectId: u1Id,
        }),
        expect.objectContaining({
          type: "runtime_object",
          objectId: u2Id,
        }),
      ]);
    });

    it("blocks dequeue with zero ACP calls when original sender's project grant is revoked while queued", async () => {
      const memberId = randomUUID();

      await db.insert(schema.users).values({
        id: memberId,
        email: `queued-member-${memberId.slice(0, 8)}@example.test`,
        name: "Queued Member",
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      });
      await db.insert(schema.projectMembers).values({
        projectId,
        userId: memberId,
        role: "member",
      });

      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "WaitingForUser",
        ownerUserId: memberId,
      });

      const queuedMsgId = randomUUID();

      await db.insert(schema.runMessages).values({
        id: queuedMsgId,
        runId: env.runId,
        sequence: 1,
        role: "user",
        content: "Queued before revocation",
        delivery: "queued",
        senderUserId: memberId,
      });

      // Revoke member's project grant before dequeue!
      await db
        .delete(schema.projectMembers)
        .where(
          and(
            eq(schema.projectMembers.projectId, projectId),
            eq(schema.projectMembers.userId, memberId),
          ),
        );

      await expect(
        dispatchQueuedScratchMessages(db, env.runId, env.hosts),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

      expect(env.capturedPrompts).toHaveLength(0);
      const [msgRow] = await db
        .select({ delivery: schema.runMessages.delivery })
        .from(schema.runMessages)
        .where(eq(schema.runMessages.id, queuedMsgId));

      expect(msgRow?.delivery).toBe("queued");

      const [scratchRow] = await db
        .select({ errorMetadata: schema.scratchRuns.errorMetadata })
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, env.runId));

      expect(scratchRow?.errorMetadata).toMatchObject({
        blockedMessageId: queuedMsgId,
      });

      const redriveRes = await dispatchQueuedScratchMessages(
        db,
        env.runId,
        env.hosts,
        { source: "redrive" },
      );

      expect(redriveRes).toEqual({ dispatched: false, skipped: "not_waiting" });
      expect(env.capturedPrompts).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // T27 — IT-SID-11(c): Idle resume (C3), Recover epoch rebinding, host profile
  // rehydration (materializedPath: null), temporary GC holds, and fail-closed
  // guards for completed/uncertain turns & changed workspace evidence
  // -------------------------------------------------------------------------
  describe("T27 — IT-SID-11(c): Idle resume & Recover epoch rebinding with capability rehydration", () => {
    it.each(["failed", "succeeded", "accepted"] as const)("resumes only interrupted delivery after a permission checkpoint (prompt state %s) (C3)", async (state) => {
      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "NeedsInput",
        workspaceFileRefV1: true,
      });

      // Upload a file on epoch 1
      const clientEpoch1 = await env.hosts.forRun(env.runId);
      const fileBytes = Buffer.from("epoch-1-interrupted-turn-secret", "utf8");
      const fileSha = createHash("sha256").update(fileBytes).digest("hex");
      const epoch1ObjId = randomUUID();

      await clientEpoch1.reserveRuntimeObject({
        objectId: epoch1ObjId,
        kind: "attachment",
        logicalName: "epoch1.txt",
        mimeType: "text/plain",
        sizeBytes: fileBytes.byteLength,
        sha256: fileSha,
        generation: 1,
        retentionClass: "run",
      });
      await clientEpoch1.uploadRuntimeObject({
        objectId: epoch1ObjId,
        generation: 1,
        sha256: fileSha,
        sizeBytes: fileBytes.byteLength,
        bytes: fileBytes,
      });

      // Build valid pinned preCreateIntent + scratchCapabilityProfiles row with materializedPath: null
      const profileDigest = createHash("sha256")
        .update("pinned-host-profile-v1")
        .digest("hex");
      const bundleContentDigest = encodeWorkspaceInputCapture([]).contentDigest;
      const capabilityContent = {
        profile: JSON.stringify({
          version: 1,
          pinned: "host-owned-rehydrated-profile",
        }),
        instructions:
          "# Pinned Host Capability Instructions\nUse pinned tools.\n",
      };
      const setupDigest = computeScratchSetupDigest({
        profileDigest,
        bundleContentDigest,
        capabilityContent,
        mcpServers: [],
        supportedMcps: [],
      });
      const interruptedMsgId = randomUUID();
      const preCreateIntent = buildScratchPreCreateIntent({
        runId: env.runId,
        projectId,
        createdByUserId: userId,
        hasInitialPrompt: true,
        messageId: interruptedMsgId,
        rawPrompt: "Continue interrupted turn",
        prompt: decoratePromptForPlanMode({
          prompt: "Continue interrupted turn", workMode: "auto", reasoningEffort: "high", planMode: "off",
        }),
        policy: {
          workMode: "auto",
          reasoningEffort: "high",
          planMode: "off",
        },
        runnerId: runnerRow.id,
        runnerSnapshot,
        baseCommit,
        profileDigest,
        setup: {
          bundleFiles: [],
          bundleContentDigest,
          setupDigest,
          capabilityContent,
          mcpServers: [],
          supportedMcps: [],
        },
      });

      // Park the run in NeedsInputIdle (epoch 1 checkpointed & released) with matching workspaceInputDigest
      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx as never);
        await tx
          .update(schema.workspaces)
          .set({ workspaceInputDigest: preCreateIntent.workspaceInputDigest })
          .where(eq(schema.workspaces.id, env.workspaceId));
        await tx
          .update(schema.scratchRuns)
          .set({
            dialogStatus: "NeedsInput",
            initialPrompt: preCreateIntent.rawPrompt,
            preCreateIntent,
          })
          .where(eq(schema.scratchRuns.runId, env.runId));
        await tx.insert(schema.scratchCapabilityProfiles).values({
          id: randomUUID(),
          runId: env.runId,
          profileDigest,
          materializedPath: null,
        });
        await tx
          .update(schema.runs)
          .set({
            status: "NeedsInputIdle",
            checkpointAt: new Date(),
          })
          .where(eq(schema.runs.id, env.runId));
        await tx
          .update(schema.executionAssignments)
          .set({
            state: "released",
            releasedReason: "checkpointed",
            endedAt: new Date(),
          })
          .where(eq(schema.executionAssignments.id, env.assignmentId));
        await tx
          .update(schema.runSessionIncarnations)
          .set({ state: "checkpointed" })
          .where(eq(schema.runSessionIncarnations.id, env.incarnationId));
        await tx.insert(schema.runMessages).values({
          id: interruptedMsgId,
          runId: env.runId,
          sequence: 1,
          role: "user",
          content: "Continue interrupted turn",
          delivery: "prompted",
          senderUserId: userId,
        });
        await tx.insert(schema.scratchAttachments).values([
          {
            id: randomUUID(),
            runId: env.runId,
            messageId: interruptedMsgId,
            ordinal: 0,
            kind: "file_path",
            label: "src/resumed.ts",
            value: "src/resumed.ts",
          },
          {
            id: randomUUID(),
            runId: env.runId,
            messageId: interruptedMsgId,
            ordinal: 1,
            runtimeObjectId: epoch1ObjId,
            kind: "uploaded_file",
            label: "epoch1.txt",
            value: epoch1ObjId,
            fileName: "epoch1.txt",
            mimeType: "text/plain",
            byteSize: fileBytes.byteLength,
            sha256: fileSha,
            storagePath: null,
          },
        ]);
        // A checkpoint may precede the terminal prompt event.
        await tx.insert(schema.executionCommands).values({
          id: randomUUID(),
          runId: env.runId,
          executionHostId: env.hostId,
          executionAssignmentId: env.assignmentId,
          assignmentEpoch: 1,
          kind: "session.prompt",
          state,
          applicationState: state === "accepted" ? "pending" : "superseded",
          acceptedAt: new Date(),
          completedAt: state === "accepted" ? null : new Date(),
          transportState: "acknowledged",
          maxAttempts: 1,
          targetSessionId: env.hostSessionId,
          ownerKind: "scratch_message",
          logicalOperationKey: `scratch_message:message:${interruptedMsgId}`,
          requestSchema: "maister.command.request.v1",
          requestSha256: "b".repeat(64),
          ownerRef: {
            version: 1,
            variant: "message",
            runId: env.runId,
            runSessionId: env.sessionId,
            incarnationId: env.incarnationId,
            assignmentId: env.assignmentId,
            assignmentEpoch: 1,
            turnId: interruptedMsgId,
            scratchRunId: env.runId,
            messageId: interruptedMsgId,
            promptOrdinal: 1,
          },
          payload: { prompt: "Continue interrupted turn" },
        });
        await tx.insert(schema.hitlRequests).values({
          id: randomUUID(), runId: env.runId, stepId: "scratch", kind: "permission",
          prompt: "Allow this action?", response: { optionId: "allow" },
          schema: { supervisorSessionId: env.hostSessionId },
        });
      });

      const [hostRow] = await db
        .select()
        .from(schema.executionHosts)
        .where(eq(schema.executionHosts.id, env.hostId));

      // Claim idle resume (mints epoch 2 + reserves host slot atomically)
      const claimed = await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx as never);

        return claimScratchIdleResume(tx, env.runId, { host: hostRow! });
      });

      expect(claimed.outcome).toBe("claimed");
      if (claimed.outcome !== "claimed") throw new Error("unreachable");

      // Verify host capacity slot reservation was written for the resumed epoch
      const [slotRow] = await db
        .select()
        .from(schema.executionHostSlotReservations)
        .where(
          eq(
            schema.executionHostSlotReservations.assignmentId,
            claimed.assignmentId,
          ),
        );

      expect(slotRow).toBeDefined();

      if (state !== "failed") {
        await expect(assertScratchTurnProvenUnsent(db, env.runId, interruptedMsgId))
          .rejects.toMatchObject({ details: { reason: "unsafe_to_retry" } });
        await expect(assertScratchTurnProvenUnsent(db, env.runId, interruptedMsgId, {
          permissionResumeAssignmentId: env.assignmentId,
        })).rejects.toMatchObject({ details: { reason: "unsafe_to_retry" } });
      }

      const resume = () => driveScratchIdleResume({
        db,
        hosts: env.hosts,
        runId: env.runId,
        assignmentId: claimed.assignmentId,
        observed: claimed.observed,
      });
      if (state === "succeeded") {
        await expect(resume()).rejects.toMatchObject({
          code: "CONFLICT",
          details: { reason: "unsafe_to_retry" },
        });
        expect(env.fake.callsOf("createSession")).toHaveLength(0);
        expect(env.capturedPrompts).toHaveLength(0);
        return;
      }

      await resume();

      await vi.waitFor(
        () => {
          expect(env.capturedPrompts).toHaveLength(1);
        },
        { timeout: 5_000 },
      );

      // 1. Session create carried rehydrated capabilityProfileObjectId & capabilityInstructionsObjectId
      const creates = env.fake.callsOf("createSession");

      expect(creates).toHaveLength(1);
      const createPayload = (
        creates[0] as {
          envelope?: {
            payload?: {
              capabilityProfileObjectId?: string;
              capabilityInstructionsObjectId?: string;
            };
          };
        }
      )?.envelope?.payload;

      expect(createPayload?.capabilityProfileObjectId).toBeTruthy();
      expect(createPayload?.capabilityInstructionsObjectId).toBeTruthy();

      // 2. Attachment was rebound onto epoch 2 while preserving original ordinal, sha256 & byteSize
      const [reboundAtt] = await db
        .select()
        .from(schema.scratchAttachments)
        .where(
          and(
            eq(schema.scratchAttachments.messageId, interruptedMsgId),
            eq(schema.scratchAttachments.kind, "uploaded_file"),
          ),
        );

      expect(reboundAtt?.runtimeObjectId).toBeTruthy();
      expect(reboundAtt?.runtimeObjectId).not.toBe(epoch1ObjId);
      expect(reboundAtt?.sha256).toBe(fileSha);
      expect(reboundAtt?.byteSize).toBe(fileBytes.byteLength);
      expect(reboundAtt?.ordinal).toBe(1);

      const [reboundObj] = await db
        .select()
        .from(schema.executionRuntimeObjects)
        .where(
          eq(schema.executionRuntimeObjects.id, reboundAtt!.runtimeObjectId!),
        );

      expect(reboundObj?.executionAssignmentId).toBe(claimed.assignmentId);
      expect(reboundObj?.assignmentEpoch).toBe(2);
      expect(reboundObj?.sha256).toBe(fileSha);

      // 3. Resumed prompt delivered workspace_file_ref + epoch-2 runtime_object in exact order
      expect(env.capturedPrompts[0]?.contentBlocks).toEqual([
        expect.objectContaining({ type: "text" }),
        expect.objectContaining({
          type: "workspace_file_ref",
          relativePath: "src/resumed.ts",
          ordinal: 0,
        }),
        expect.objectContaining({
          type: "runtime_object",
          objectId: reboundAtt!.runtimeObjectId,
        }),
      ]);
    });

    it("protects rebound objects with temporary GC holds, rebinds queued attachments on new epoch, and refuses completed, uncertain, or workspace-changed turns", async () => {
      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "WaitingForUser",
        workspaceFileRefV1: true,
        omitPreCreateIntent: true,
      });

      const clientEpoch1 = await env.hosts.forRun(env.runId);
      const bytes = Buffer.from("queued-before-crash-rebind-body", "utf8");
      const sha = createHash("sha256").update(bytes).digest("hex");
      const epoch1ObjId = randomUUID();

      await clientEpoch1.reserveRuntimeObject({
        objectId: epoch1ObjId,
        kind: "attachment",
        logicalName: "queued-e1.txt",
        mimeType: "text/plain",
        sizeBytes: bytes.byteLength,
        sha256: sha,
        generation: 1,
        retentionClass: "run",
      });
      await clientEpoch1.uploadRuntimeObject({
        objectId: epoch1ObjId,
        generation: 1,
        sha256: sha,
        sizeBytes: bytes.byteLength,
        bytes,
      });

      const queuedMsgId = randomUUID();
      const succeededMsgId = randomUUID();
      const uncertainMsgId = randomUUID();

      await db.insert(schema.runMessages).values([
        {
          id: queuedMsgId,
          runId: env.runId,
          sequence: 1,
          role: "user",
          content: "Queued on epoch 1",
          delivery: "queued",
          senderUserId: userId,
        },
        {
          id: succeededMsgId,
          runId: env.runId,
          sequence: 2,
          role: "user",
          content: "Already succeeded on epoch 1",
          delivery: "prompted",
          senderUserId: userId,
        },
        {
          id: uncertainMsgId,
          runId: env.runId,
          sequence: 3,
          role: "user",
          content: "Uncertain transport on epoch 1",
          delivery: "prompted",
          senderUserId: userId,
        },
      ]);
      await db.insert(schema.scratchAttachments).values([
        {
          id: randomUUID(),
          runId: env.runId,
          messageId: queuedMsgId,
          ordinal: 0,
          runtimeObjectId: epoch1ObjId,
          kind: "uploaded_file",
          label: "queued-e1.txt",
          value: epoch1ObjId,
          fileName: "queued-e1.txt",
          mimeType: "text/plain",
          byteSize: bytes.byteLength,
          sha256: sha,
          storagePath: null,
        },
        {
          id: randomUUID(),
          runId: env.runId,
          messageId: succeededMsgId,
          ordinal: 0,
          runtimeObjectId: epoch1ObjId,
          kind: "uploaded_file",
          label: "queued-e1.txt",
          value: epoch1ObjId,
          fileName: "queued-e1.txt",
          mimeType: "text/plain",
          byteSize: bytes.byteLength,
          sha256: sha,
          storagePath: null,
        },
        {
          id: randomUUID(),
          runId: env.runId,
          messageId: uncertainMsgId,
          ordinal: 0,
          runtimeObjectId: epoch1ObjId,
          kind: "uploaded_file",
          label: "queued-e1.txt",
          value: epoch1ObjId,
          fileName: "queued-e1.txt",
          mimeType: "text/plain",
          byteSize: bytes.byteLength,
          sha256: sha,
          storagePath: null,
        },
      ]);

      // Seed succeeded & uncertain commands on epoch 1
      await db.insert(schema.executionCommands).values([
        {
          id: randomUUID(),
          runId: env.runId,
          executionHostId: env.hostId,
          executionAssignmentId: env.assignmentId,
          assignmentEpoch: 1,
          kind: "session.prompt",
          state: "succeeded",
          completedAt: new Date(),
          transportState: "acknowledged",
          maxAttempts: 1,
          targetSessionId: env.hostSessionId,
          ownerKind: "scratch_message",
          logicalOperationKey: `scratch_message:message:${succeededMsgId}`,
          requestSchema: "maister.command.request.v1",
          requestSha256: "c".repeat(64),
          ownerRef: {
            version: 1,
            variant: "message",
            runId: env.runId,
            runSessionId: env.sessionId,
            incarnationId: env.incarnationId,
            assignmentId: env.assignmentId,
            assignmentEpoch: 1,
            turnId: succeededMsgId,
            scratchRunId: env.runId,
            messageId: succeededMsgId,
            promptOrdinal: 1,
          },
          payload: { prompt: "done" },
        },
        {
          id: randomUUID(),
          runId: env.runId,
          executionHostId: env.hostId,
          executionAssignmentId: env.assignmentId,
          assignmentEpoch: 1,
          kind: "session.prompt",
          state: "delivering",
          transportState: "unknown",
          maxAttempts: 1,
          targetSessionId: env.hostSessionId,
          ownerKind: "scratch_message",
          logicalOperationKey: `scratch_message:message:${uncertainMsgId}`,
          requestSchema: "maister.command.request.v1",
          requestSha256: "d".repeat(64),
          ownerRef: {
            version: 1,
            variant: "message",
            runId: env.runId,
            runSessionId: env.sessionId,
            incarnationId: env.incarnationId,
            assignmentId: env.assignmentId,
            assignmentEpoch: 1,
            turnId: uncertainMsgId,
            scratchRunId: env.runId,
            messageId: uncertainMsgId,
            promptOrdinal: 2,
          },
          payload: { prompt: "lost ack" },
        },
      ]);

      // Transition Run to epoch 2 (simulating Recover)
      const [hostRow] = await db
        .select()
        .from(schema.executionHosts)
        .where(eq(schema.executionHosts.id, env.hostId));
      const epoch2Assignment = await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx as never);

        return mintPlacement(tx, {
          runId: env.runId,
          reason: "scratch_recover",
          host: hostRow!,
        });
      });
      const clientEpoch2 = await env.hosts.forAssignment({
        id: epoch2Assignment.id,
      });

      const uploadsBefore = env.fake.callsOf("uploadRuntimeObject").length;

      // 1. Completed turn MUST refuse rebind (unsafe_to_retry) with zero uploads
      await expect(
        rebindScratchTurnUploadsForEpoch({
          db,
          runId: env.runId,
          messageId: succeededMsgId,
          client: clientEpoch2,
          executionHosts: env.hosts,
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "unsafe_to_retry" },
      });

      // 2. Uncertain turn MUST refuse rebind (unsafe_to_retry) with zero uploads
      await expect(
        rebindScratchTurnUploadsForEpoch({
          db,
          runId: env.runId,
          messageId: uncertainMsgId,
          client: clientEpoch2,
          executionHosts: env.hosts,
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "unsafe_to_retry" },
      });

      // 3. Changed workspace evidence MUST refuse rebind (workspace_input_changed) with zero uploads
      await expect(
        rebindScratchTurnUploadsForEpoch({
          db,
          runId: env.runId,
          messageId: queuedMsgId,
          client: clientEpoch2,
          expectedWorkspaceInputDigest: "f".repeat(64),
          executionHosts: env.hosts,
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "workspace_input_changed" },
      });

      expect(env.fake.callsOf("uploadRuntimeObject")).toHaveLength(
        uploadsBefore,
      );

      await expect(rebindScratchTurnUploadsForEpoch({
        db, runId: env.runId, messageId: queuedMsgId, client: clientEpoch2, executionHosts: env.hosts,
      })).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "unsafe_to_retry" },
      });
      expect(env.fake.callsOf("uploadRuntimeObject")).toHaveLength(uploadsBefore);

      // 4. Eligible queued turn rebinds cleanly onto epoch 2 with temporary GC hold verified mid-rebind
      let holdDuringRebind: string | null = null;
      const rebound = await rebindScratchTurnUploadsForEpoch({
        db,
        runId: env.runId,
        messageId: queuedMsgId,
        client: clientEpoch2,
        expectedWorkspaceInputDigest: env.workspaceInputDigest,
        executionHosts: env.hosts,
        onBeforeRebindCommit: async (targetObjectId) => {
          const [obj] = await db
            .select()
            .from(schema.executionRuntimeObjects)
            .where(eq(schema.executionRuntimeObjects.id, targetObjectId));

          if (obj) {
            holdDuringRebind = await evaluateRuntimeObjectHold(db, obj);
          }
        },
      });

      expect(holdDuringRebind).toBe("referenced_attachment");
      expect(rebound.reboundObjectIds).toHaveLength(1);
      expect(rebound.reboundObjectIds[0]).not.toBe(epoch1ObjId);

      // Idempotent second call reuses epoch-2 object with zero additional uploads
      const uploadsAfterRebind = env.fake.callsOf("uploadRuntimeObject").length;
      const secondCall = await rebindScratchTurnUploadsForEpoch({
        db,
        runId: env.runId,
        messageId: queuedMsgId,
        client: clientEpoch2,
        expectedWorkspaceInputDigest: env.workspaceInputDigest,
        executionHosts: env.hosts,
      });

      expect(secondCall.reboundObjectIds).toHaveLength(0);
      expect(env.fake.callsOf("uploadRuntimeObject")).toHaveLength(
        uploadsAfterRebind,
      );
    });
  });

  // -------------------------------------------------------------------------
  // T28 — IT-SID-11(d) & IT-EDGE-SID-09: Generalized Pending/Running cancellation,
  // quiescence-gated debit release, publication race, markScratchCrashed on
  // Pending, discard on Pending & idempotent reconnect, retained history holds
  // -------------------------------------------------------------------------
  describe("T28 — IT-SID-11(d) & IT-EDGE-SID-09: Generalized cancellation, quiescence-gated stop, crash & discard", () => {
    async function seedPendingHostOwnedScratch(
      opts: {
        preCreateStage?:
          | "pending_workspace"
          | "pending_inputs"
          | "ready_for_create"
          | "claimed_for_create";
        prepareCommandState?: "queued" | "delivering";
        withStagedUpload?: boolean;
        workspaceInputCapture?: ReturnType<typeof encodeWorkspaceInputCapture>;
      } = {},
    ) {
      const seeded = await seedReadyProjectSupervisor(db, {
        projectId,
        adminId: userId,
        runnerId: runnerRow.id,
        slots: 2,
      });
      const hostId = seeded.hostId;
      const delivery = await readActiveDeliveryLease(db, hostId);
      const hostFake = createFakeExecutionHost({
        hostKey: seeded.hostKey,
        bootId: seeded.bootId,
      });

      await attachFakeCanonicalEventSink(db, hostFake, hostId, {
        delivery: delivery!,
      });
      hostTransports.set(hostId, hostFake.transport);
      const hosts = createExecutionHosts({ db, transport: hostFake.transport });

      const runId = randomUUID();
      const assignmentId = randomUUID();
      const workspaceId = randomUUID();
      const prepareCmdId = randomUUID();
      const now = new Date();
      let captureId: string | null = null;

      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx as never);
        await tx.insert(schema.runs).values({
          id: runId,
          projectId,
          runKind: "scratch",
          flowVersion: "scratch",
          status: "Pending",
          createdByUserId: userId,
          currentStepId: "scratch",
          startedAt: now,
        });
        await tx.insert(schema.executionAssignments).values({
          id: assignmentId,
          runId,
          executionHostId: hostId,
          epoch: 1,
          state: "active",
          placementReason: "launch",
          executionWorkspaceId: null,
          createdAt: now,
        });
        await tx
          .update(schema.runs)
          .set({ executionAssignmentId: assignmentId })
          .where(eq(schema.runs.id, runId));
        await tx.insert(schema.executionHostSlotReservations).values({
          assignmentId,
          reservedAt: now,
        });
        await tx.insert(schema.workspaces).values({
          id: workspaceId,
          runId,
          projectId,
          ownershipKind: "host_owned",
          executionHostId: hostId,
          executionWorkspaceId: null,
          preparationAssignmentId: assignmentId,
          workspaceGeneration: 1,
          workspaceMaterializationGeneration: null,
          workspaceInputDigest: "a".repeat(64),
          worktreePath: null,
          parentRepoPath: null,
          branch: `maister/scratch/p5-pending-${runId.slice(0, 8)}`,
          baseBranch: "main",
          baseCommit,
        });
        await tx.insert(schema.scratchRuns).values({
          runId,
          projectId,
          name: "Pending Scratch",
          visibility: "project",
          createdByUserId: userId,
          dialogStatus: "Starting",
          preCreateStage: opts.preCreateStage ?? "pending_inputs",
          initialPrompt: "Pending launch prompt",
          baseBranch: "main",
          baseCommit,
          workMode: "auto",
          reasoningEffort: "high",
          planMode: "off",
          createdAt: now,
          updatedAt: now,
        });

        await tx.insert(schema.workspaceInputCaptures).values({
          workspaceId,
          originUserId: userId,
          contentDigest: opts.workspaceInputCapture?.contentDigest ?? "a".repeat(64),
          files: opts.workspaceInputCapture?.files ?? [],
        });
        if (opts.prepareCommandState) {
          await tx.insert(schema.executionCommands).values({
            id: prepareCmdId,
            runId,
            executionHostId: hostId,
            executionAssignmentId: assignmentId,
            assignmentEpoch: 1,
            kind: "workspace.prepare",
            targetSessionId: workspaceId,
            state: opts.prepareCommandState,
            attempts: opts.prepareCommandState === "delivering" ? 1 : 0,
            maxAttempts: 3,
            transportState:
              opts.prepareCommandState === "delivering"
                ? "dispatching"
                : "not_sent",
            payload: { generation: 1, inputDigest: "a".repeat(64) },
          });
        }

        if (opts.withStagedUpload) {
          const uploadBytes = Buffer.from("pending-staged-secret", "utf8");
          const uploadSha = createHash("sha256")
            .update(uploadBytes)
            .digest("hex");
          const persisted = await persistScratchTurnInputCaptureInTx(tx, {
            runId,
            messageId: null,
            turnScopeKey: "launch",
            actorUserId: userId,
            executionAssignmentId: assignmentId,
            assignmentEpoch: 1,
            workspaceId,
            requestId: null,
            requestDigest: null,
            items: [
              {
                ordinal: 0,
                kind: "uploaded_file",
                fileName: "pending.txt",
                originalFileName: "pending.txt",
                mimeType: "text/plain",
                byteSize: uploadBytes.byteLength,
                sha256: uploadSha,
                sourceProvenance: null,
                bytes: uploadBytes,
              },
            ],
            now,
          });

          captureId = persisted.captureId;
        }
      });

      return {
        runId,
        hostId,
        assignmentId,
        workspaceId,
        prepareCmdId,
        captureId,
        fake: hostFake,
        hosts,
      };
    }

    it("settles Pending pre-executionWorkspaceId stop to Abandoned (never Review), cancels queued prepare, retires staging bytes, releases slot once, and supports markScratchCrashed on Pending", async () => {
      const pending = await seedPendingHostOwnedScratch({
        preCreateStage: "pending_inputs",
        prepareCommandState: "queued",
        withStagedUpload: true,
      });

      const stopRes = await stopScratchWorkbench(pending.runId, {
        db,
        executionHosts: pending.hosts,
        requestedBy: userId,
      });

      expect(stopRes.stopped).toBe(true);
      expect(stopRes.runStatus).toBe("Abandoned");
      expect(stopRes.dialogStatus).toBe("Abandoned");

      const [scratchAfter] = await db
        .select()
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, pending.runId));

      expect(scratchAfter?.preCreateStage).toBe("blocked");

      const [prepCmd] = await db
        .select()
        .from(schema.executionCommands)
        .where(eq(schema.executionCommands.id, pending.prepareCmdId));

      expect(prepCmd?.state).toBe("failed");

      const [capAfter] = await db
        .select()
        .from(schema.scratchTurnInputCaptures)
        .where(eq(schema.scratchTurnInputCaptures.id, pending.captureId!));

      expect(capAfter?.state).toBe("abandoned");

      const remainingBytes = await db
        .select()
        .from(schema.scratchTurnInputBytes)
        .innerJoin(
          schema.scratchTurnInputItems,
          eq(
            schema.scratchTurnInputItems.id,
            schema.scratchTurnInputBytes.itemId,
          ),
        )
        .where(eq(schema.scratchTurnInputItems.captureId, pending.captureId!));

      expect(remainingBytes).toHaveLength(0);

      const hostOccupancy = async (hostId: string): Promise<number> => {
        const res = await db.execute<{ occupied: number }>(
          sql`SELECT ${reservedHostOccupancy(hostId)}::int AS occupied`,
        );

        return Number(res.rows[0]?.occupied ?? 0);
      };

      expect(await hostOccupancy(pending.hostId)).toBe(0);
      const [assignAfter] = await db
        .select()
        .from(schema.executionAssignments)
        .where(eq(schema.executionAssignments.id, pending.assignmentId));

      expect(assignAfter?.state).toBe("released");
      expect(assignAfter?.releasedReason).toBe("stopped");

      const replayStop = await stopScratchWorkbench(pending.runId, {
        db,
        executionHosts: pending.hosts,
        requestedBy: userId,
      });

      expect(replayStop.stopped).toBe(false);
      expect(replayStop.runStatus).toBe("Abandoned");
      expect(await hostOccupancy(pending.hostId)).toBe(0);

      const pendingCrash = await seedPendingHostOwnedScratch({
        preCreateStage: "pending_workspace",
        withStagedUpload: true,
      });

      expect(await hostOccupancy(pendingCrash.hostId)).toBe(1);
      const crashed = await markScratchCrashed({
        db,
        runId: pendingCrash.runId,
        err: new Error("host preparation died"),
        executionHosts: pendingCrash.hosts,
      });

      expect(crashed.applied).toBe(true);
      const [crashedRun] = await db
        .select()
        .from(schema.runs)
        .where(eq(schema.runs.id, pendingCrash.runId));
      const [crashedCap] = await db
        .select()
        .from(schema.scratchTurnInputCaptures)
        .where(eq(schema.scratchTurnInputCaptures.id, pendingCrash.captureId!));

      expect(crashedRun?.status).toBe("Crashed");
      expect(await hostOccupancy(pendingCrash.hostId)).toBe(0);
      expect(crashedCap?.state).toBe("abandoned");
    });

    it.each(["delivering", undefined] as const)("holds the slot for the input publisher with preparation %s", async (prepareCommandState) => {
      const pending = await seedPendingHostOwnedScratch({
        preCreateStage: "pending_inputs",
        prepareCommandState,
        withStagedUpload: true,
      });

      let stopPendingErr: unknown;
      const pubResult = await publishScratchTurnInputCaptureById(
        db,
        pending.captureId!,
        {
          executionHosts: pending.hosts,
          onAfterUploadBeforeLink: async () => {
            try {
              await stopScratchWorkbench(pending.runId, {
                db,
                executionHosts: pending.hosts,
                requestedBy: userId,
                settleTimeoutMs: 200,
              });
            } catch (err) {
              stopPendingErr = err;
            }
          },
        },
      );

      expect(stopPendingErr).toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "addressed_stop_pending" },
      });
      const occBeforeQuiescence = await db.execute<{ occupied: number }>(
        sql`SELECT ${reservedHostOccupancy(pending.hostId)}::int AS occupied`,
      );

      expect(Number(occBeforeQuiescence.rows[0]?.occupied)).toBe(1);

      expect(pubResult).toEqual({
        outcome: "skipped",
        reason: "commit_fenced",
      });
      const linkedAtts = await db
        .select()
        .from(schema.scratchAttachments)
        .where(eq(schema.scratchAttachments.runId, pending.runId));

      expect(linkedAtts).toHaveLength(0);
      // An obsolete publisher cannot delete an object before Stop owns settlement.
      expect(pending.fake.callsOf("deleteRuntimeObject")).toHaveLength(0);

      if (prepareCommandState) await db
        .update(schema.executionCommands)
        .set({
          state: "failed",
          transportState: "acknowledged",
          completedAt: new Date(),
        })
        .where(eq(schema.executionCommands.id, pending.prepareCmdId));

      const finalStop = await stopScratchWorkbench(pending.runId, {
        db,
        executionHosts: pending.hosts,
        requestedBy: userId,
      });

      expect(finalStop.stopped).toBe(true);
      expect(finalStop.runStatus).toBe("Abandoned");
      expect(pending.fake.callsOf("deleteRuntimeObject")).toHaveLength(1);
      const occAfterQuiescence = await db.execute<{ occupied: number }>(
        sql`SELECT ${reservedHostOccupancy(pending.hostId)}::int AS occupied`,
      );

      expect(Number(occAfterQuiescence.rows[0]?.occupied)).toBe(0);
    });

    it("discards Pending pre-executionWorkspaceId host-owned Scratch idempotently across reconnect (503 addressed_stop_pending -> quiescence -> 200 Abandoned), handles POST /interrupt on Pending Scratch, and preserves retained history objects when stopping Running Scratch", async () => {
      const pending = await seedPendingHostOwnedScratch({
        preCreateStage: "pending_workspace",
        prepareCommandState: "delivering",
        withStagedUpload: true,
      });

      // Interrupt on a Pending pre-session Scratch returns cancelled: false without mutating or releasing capacity
      const interruptRes = await postScratchInterrupt(
        new Request("http://localhost/api/scratch-runs/interrupt", {
          method: "POST",
          headers: { origin: "http://localhost" },
        }) as never,
        { params: Promise.resolve({ runId: pending.runId }) },
      );

      expect(interruptRes.status).toBe(200);
      await expect(interruptRes.json()).resolves.toMatchObject({
        runId: pending.runId,
        cancelled: false,
      });

      // 1. First discard while workspace.prepare is still delivering -> 503 addressed_stop_pending, capacity held
      const resPending = await postScratchDiscard(
        new Request("http://localhost/api/scratch-runs/discard", {
          method: "POST",
          headers: { origin: "http://localhost" },
        }),
        { params: Promise.resolve({ runId: pending.runId }) },
      );

      expect(resPending.status).toBe(503);
      await expect(resPending.json()).resolves.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "addressed_stop_pending" },
      });
      const occWhileDelivering = await db.execute<{ occupied: number }>(
        sql`SELECT ${reservedHostOccupancy(pending.hostId)}::int AS occupied`,
      );

      expect(Number(occWhileDelivering.rows[0]?.occupied)).toBe(1);

      // 2. In-flight command settles -> reconnect retry POST /discard completes cleanup atomically
      await db
        .update(schema.executionCommands)
        .set({
          state: "failed",
          transportState: "acknowledged",
          completedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(schema.executionCommands.runId, pending.runId));

      const res1 = await postScratchDiscard(
        new Request("http://localhost/api/scratch-runs/discard", {
          method: "POST",
          headers: { origin: "http://localhost" },
        }),
        { params: Promise.resolve({ runId: pending.runId }) },
      );

      expect(res1.status).toBe(200);
      const body1 = (await res1.json()) as {
        runStatus: string;
        dialogStatus: string;
        workspaceRemoved: boolean;
      };

      expect(body1.runStatus).toBe("Abandoned");
      expect(body1.dialogStatus).toBe("Abandoned");
      expect(body1.workspaceRemoved).toBe(false);
      expect(
        await db
          .select({ itemId: schema.scratchTurnInputBytes.itemId })
          .from(schema.scratchTurnInputBytes)
          .where(eq(schema.scratchTurnInputBytes.runId, pending.runId)),
      ).toHaveLength(0);
      const [capAfterDiscard] = await db
        .select({ state: schema.scratchTurnInputCaptures.state })
        .from(schema.scratchTurnInputCaptures)
        .where(eq(schema.scratchTurnInputCaptures.runId, pending.runId));

      expect(capAfterDiscard?.state).toBe("abandoned");
      const [assignAfterDiscard] = await db
        .select({ state: schema.executionAssignments.state })
        .from(schema.executionAssignments)
        .where(eq(schema.executionAssignments.id, pending.assignmentId));

      expect(assignAfterDiscard?.state).toBe("released");
      const occAfterDiscard = await db.execute<{ occupied: number }>(
        sql`SELECT ${reservedHostOccupancy(pending.hostId)}::int AS occupied`,
      );

      expect(Number(occAfterDiscard.rows[0]?.occupied)).toBe(0);

      // 3. Reconnect replay after settlement is idempotent (200 Abandoned)
      const res2 = await postScratchDiscard(
        new Request("http://localhost/api/scratch-runs/discard", {
          method: "POST",
          headers: { origin: "http://localhost" },
        }),
        { params: Promise.resolve({ runId: pending.runId }) },
      );

      expect(res2.status).toBe(200);
      const body2 = (await res2.json()) as { runStatus: string };

      expect(body2.runStatus).toBe("Abandoned");

      const running = await seedHostOwnedActiveScratchRun({
        dialogStatus: "WaitingForUser",
        workspaceFileRefV1: true,
      });
      const client = await running.hosts.forRun(running.runId);

      const retainedBytes = Buffer.from("retained-history-evidence", "utf8");
      const retainedSha = createHash("sha256")
        .update(retainedBytes)
        .digest("hex");
      const retainedObjId = randomUUID();

      await client.reserveRuntimeObject({
        objectId: retainedObjId,
        kind: "attachment",
        logicalName: "retained.txt",
        mimeType: "text/plain",
        sizeBytes: retainedBytes.byteLength,
        sha256: retainedSha,
        generation: 1,
        retentionClass: "run",
      });
      await client.uploadRuntimeObject({
        objectId: retainedObjId,
        generation: 1,
        sha256: retainedSha,
        sizeBytes: retainedBytes.byteLength,
        bytes: retainedBytes,
      });
      const msgId = randomUUID();

      await db.insert(schema.runMessages).values({
        id: msgId,
        runId: running.runId,
        sequence: 1,
        role: "user",
        content: "Accepted turn with retained attachment",
        delivery: "prompted",
        senderUserId: userId,
      });
      await db.insert(schema.scratchAttachments).values({
        id: randomUUID(),
        runId: running.runId,
        messageId: msgId,
        ordinal: 0,
        runtimeObjectId: retainedObjId,
        kind: "uploaded_file",
        label: "retained.txt",
        value: retainedObjId,
        fileName: "retained.txt",
        mimeType: "text/plain",
        byteSize: retainedBytes.byteLength,
        sha256: retainedSha,
        storagePath: null,
      });

      const provBytes = Buffer.from("abandoned-provisional-upload", "utf8");
      const provSha = createHash("sha256").update(provBytes).digest("hex");
      const provObjId = randomUUID();

      await client.reserveRuntimeObject({
        objectId: provObjId,
        kind: "attachment",
        logicalName: "provisional.txt",
        mimeType: "text/plain",
        sizeBytes: provBytes.byteLength,
        sha256: provSha,
        generation: 1,
        retentionClass: "run",
      });
      await client.uploadRuntimeObject({
        objectId: provObjId,
        generation: 1,
        sha256: provSha,
        sizeBytes: provBytes.byteLength,
        bytes: provBytes,
      });
      const provCapId = randomUUID();

      await db.insert(schema.scratchTurnInputCaptures).values({
        id: provCapId,
        runId: running.runId,
        messageId: null,
        turnScopeKey: "message:abandoned-by-stop",
        requestId: null,
        requestDigest: null,
        actorUserId: userId,
        executionAssignmentId: running.assignmentId,
        assignmentEpoch: 1,
        workspaceId: running.workspaceId,
        manifestDigest: provSha,
        state: "publishing",
        leaseToken: randomUUID(),
        leaseExpiresAt: new Date(Date.now() + 60_000),
        deadlineAt: new Date(Date.now() + 60_000),
      });
      await db.insert(schema.scratchTurnInputItems).values({
        id: randomUUID(),
        captureId: provCapId,
        runId: running.runId,
        ordinal: 0,
        kind: "uploaded_file",
        label: "provisional.txt",
        value: provObjId,
        fileName: "provisional.txt",
        mimeType: "text/plain",
        byteSize: provBytes.byteLength,
        sha256: provSha,
        runtimeObjectId: provObjId,
        runtimeObjectGeneration: 1,
        publicationState: "uploaded",
      });

      await expect(
        stopScratchWorkbench(running.runId, {
          db,
          executionHosts: running.hosts,
          requestedBy: userId,
          settleTimeoutMs: 100,
        }),
      ).rejects.toMatchObject({ details: { reason: "addressed_stop_pending" } });
      await db
        .update(schema.scratchTurnInputCaptures)
        .set({ leaseExpiresAt: new Date(Date.now() - 1_000) })
        .where(eq(schema.scratchTurnInputCaptures.id, provCapId));
      const stopped = await stopScratchWorkbench(running.runId, {
        db,
        executionHosts: running.hosts,
        requestedBy: userId,
      });

      expect(stopped.stopped).toBe(true);
      expect(stopped.runStatus).toBe("Review");
      expect(stopped.dialogStatus).toBe("Review");

      const deletedCalls = running.fake.callsOf("deleteRuntimeObject");

      expect(
        deletedCalls.some((call) => JSON.stringify(call).includes(provObjId)),
      ).toBe(true);
      expect(
        deletedCalls.some((call) =>
          JSON.stringify(call).includes(retainedObjId),
        ),
      ).toBe(false);
    });

    it("C13a: fenced driver and aborted signal in dispatchQueuedScratchMessages do not mutate scratch_runs", async () => {
      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "WaitingForUser",
      });
      const queuedMsgId = randomUUID();

      await db.insert(schema.runMessages).values({
        id: queuedMsgId,
        runId: env.runId,
        sequence: 1,
        role: "user",
        content: "Queued follow-up",
        delivery: "queued",
        senderUserId: userId,
      });
      const [before] = await db
        .select({
          dialogStatus: schema.scratchRuns.dialogStatus,
          errorCode: schema.scratchRuns.errorCode,
          errorMessage: schema.scratchRuns.errorMessage,
          errorMetadata: schema.scratchRuns.errorMetadata,
        })
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, env.runId));

      const fencedHosts: ExecutionHosts = {
        ...env.hosts,
        async executionFor() {
          throw new MaisterError("CONFLICT", "Assignment fenced", {
            details: { reason: "assignment_fenced" },
          });
        },
        async forRun() {
          throw new MaisterError("CONFLICT", "Assignment fenced", {
            details: { reason: "assignment_fenced" },
          });
        },
      };

      await expect(
        dispatchQueuedScratchMessages(db, env.runId, fencedHosts),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "assignment_fenced" },
      });

      const [afterFence] = await db
        .select({
          dialogStatus: schema.scratchRuns.dialogStatus,
          errorCode: schema.scratchRuns.errorCode,
          errorMessage: schema.scratchRuns.errorMessage,
          errorMetadata: schema.scratchRuns.errorMetadata,
        })
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, env.runId));

      expect(afterFence).toEqual(before);

      const abort = new AbortController();
      const abortedHosts: ExecutionHosts = {
        ...env.hosts,
        async executionFor() {
          abort.abort(new Error("caller gone"));
          throw new Error("aborted");
        },
        async forRun() {
          abort.abort(new Error("caller gone"));
          throw new Error("aborted");
        },
      };

      await expect(
        dispatchQueuedScratchMessages(db, env.runId, abortedHosts, {
          signal: abort.signal,
        }),
      ).resolves.toEqual({ dispatched: false });

      const [afterAbort] = await db
        .select({
          dialogStatus: schema.scratchRuns.dialogStatus,
          errorCode: schema.scratchRuns.errorCode,
          errorMessage: schema.scratchRuns.errorMessage,
          errorMetadata: schema.scratchRuns.errorMetadata,
        })
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, env.runId));

      expect(afterAbort).toEqual(before);
    });

    it("C13b: enforces legacy_path pre-create Stop quiescence, Pending create_issued vs claimed_for_create gating, and Stop races with C1, create_issued, and projector", async () => {
      // 1. legacy_path pre-create Stop waits for quiescence, then settles to Abandoned (never Review)
      const [localHostRow] = await db
        .select()
        .from(schema.executionHosts)
        .where(eq(schema.executionHosts.kind, "local_direct"))
        .limit(1);
      const legacyRunId = randomUUID();
      const legacyAssignId = randomUUID();
      const legacyWsId = randomUUID();
      const legacyUploadCmdId = randomUUID();
      const now = new Date();
      const legacyFake = createFakeExecutionHost({
        hostKey: localHostRow!.hostKey,
      });
      const legacyHosts = createExecutionHosts({
        db,
        transport: legacyFake.transport,
      });

      await db.transaction(async (tx) => {
        await tx.insert(schema.runs).values({
          id: legacyRunId,
          projectId,
          runKind: "scratch",
          flowVersion: "scratch",
          status: "Pending",
          createdByUserId: userId,
          currentStepId: "scratch",
          startedAt: now,
        });
        await tx.insert(schema.executionAssignments).values({
          id: legacyAssignId,
          runId: legacyRunId,
          executionHostId: localHostRow!.id,
          epoch: 1,
          state: "active",
          placementReason: "launch",
          createdAt: now,
        });
        await tx
          .update(schema.runs)
          .set({ executionAssignmentId: legacyAssignId })
          .where(eq(schema.runs.id, legacyRunId));
        await tx.insert(schema.workspaces).values({
          id: legacyWsId,
          runId: legacyRunId,
          projectId,
          ownershipKind: "legacy_path",
          worktreePath: join(tmpRoot, `wt-legacy-${legacyRunId.slice(0, 8)}`),
          parentRepoPath: repoPath,
          branch: `maister/scratch/legacy-${legacyRunId.slice(0, 8)}`,
          baseBranch: "main",
          baseCommit,
        });
        await tx.insert(schema.scratchRuns).values({
          runId: legacyRunId,
          projectId,
          name: "Legacy Pre-Create",
          visibility: "project",
          createdByUserId: userId,
          dialogStatus: "Starting",
          preCreateStage: "pending_inputs",
          initialPrompt: "legacy upload prompt",
          baseBranch: "main",
          baseCommit,
          workMode: "auto",
          reasoningEffort: "high",
          planMode: "off",
        });
        await tx.insert(schema.executionCommands).values({
          id: legacyUploadCmdId,
          runId: legacyRunId,
          executionHostId: localHostRow!.id,
          executionAssignmentId: legacyAssignId,
          assignmentEpoch: 1,
          kind: "runtime_object.upload",
          state: "delivering",
          attempts: 1,
          maxAttempts: 3,
          transportState: "dispatching",
          payload: { objectId: randomUUID() },
        });
      });

      await expect(
        stopScratchWorkbench(legacyRunId, {
          db,
          executionHosts: legacyHosts,
          requestedBy: userId,
          settleTimeoutMs: 50,
        }),
      ).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "addressed_stop_pending" },
      });

      const [legacyFenced] = await db
        .select({ preCreateStage: schema.scratchRuns.preCreateStage })
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, legacyRunId));

      expect(legacyFenced?.preCreateStage).toBe("blocked");

      await db
        .update(schema.executionCommands)
        .set({
          state: "failed",
          transportState: "acknowledged",
          completedAt: new Date(),
        })
        .where(eq(schema.executionCommands.id, legacyUploadCmdId));

      const legacyStopped = await stopScratchWorkbench(legacyRunId, {
        db,
        executionHosts: legacyHosts,
        requestedBy: userId,
      });

      expect(legacyStopped.stopped).toBe(true);
      expect(legacyStopped.runStatus).toBe("Abandoned");
      expect(legacyStopped.dialogStatus).toBe("Abandoned");

      // 2. Pending Stop refused during unresolved create_issued handoff, allowed during claimed_for_create without session.create
      const inHandoff = await seedPendingHostOwnedScratch({
        preCreateStage: "ready_for_create",
      });

      const inHandoffHandle = asExecutionWorkspaceId(
        `ws_${randomUUID().replaceAll("-", "")}`,
      );

      await db.transaction(async (tx) => {
        await tx
          .update(schema.workspaces)
          .set({
            executionWorkspaceId: inHandoffHandle,
            workspaceMaterializationGeneration: 1,
          })
          .where(eq(schema.workspaces.id, inHandoff.workspaceId));
        await tx
          .update(schema.executionAssignments)
          .set({ executionWorkspaceId: inHandoffHandle })
          .where(eq(schema.executionAssignments.id, inHandoff.assignmentId));
        await tx
          .update(schema.scratchRuns)
          .set({ preCreateStage: "create_issued", dialogStatus: "Starting" })
          .where(eq(schema.scratchRuns.runId, inHandoff.runId));
        await tx.insert(schema.executionCommands).values({
          id: randomUUID(),
          runId: inHandoff.runId,
          executionHostId: inHandoff.hostId,
          executionAssignmentId: inHandoff.assignmentId,
          assignmentEpoch: 1,
          kind: "session.create",
          state: "delivering",
          attempts: 1,
          maxAttempts: 3,
          transportState: "dispatching",
          payload: { stepId: "scratch" },
        });
      });

      await expect(
        stopScratchWorkbench(inHandoff.runId, {
          db,
          executionHosts: inHandoff.hosts,
          requestedBy: userId,
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "addressed_stop_pending" },
      });

      const claimedOnly = await seedPendingHostOwnedScratch({
        preCreateStage: "ready_for_create",
      });

      await db
        .update(schema.scratchRuns)
        .set({
          preCreateStage: "claimed_for_create",
          preCreateLeaseToken: randomUUID(),
          preCreateLeaseExpiresAt: new Date(Date.now() + 60_000),
          preCreateAttempts: 1,
        })
        .where(eq(schema.scratchRuns.runId, claimedOnly.runId));

      const claimedStopped = await stopScratchWorkbench(claimedOnly.runId, {
        db,
        executionHosts: claimedOnly.hosts,
        requestedBy: userId,
      });

      expect(claimedStopped.runStatus).toBe("Abandoned");
      expect(claimedStopped.dialogStatus).toBe("Abandoned");

      // 3. Stop-vs-C1 scheduler promotion race (EPQ-safe runs + execution_assignments lock)
      await db
        .update(schema.runs)
        .set({ status: "Done", endedAt: new Date() })
        .where(sql`${schema.runs.status} IN ('Pending', 'Running')`);
      const c1Target = await seedPendingHostOwnedScratch({
        preCreateStage: "ready_for_create",
      });
      const c1Handle = asExecutionWorkspaceId(
        `ws_${randomUUID().replaceAll("-", "")}`,
      );

      await db.transaction(async (tx) => {
        await tx
          .update(schema.workspaces)
          .set({
            executionWorkspaceId: c1Handle,
            workspaceMaterializationGeneration: 1,
          })
          .where(eq(schema.workspaces.id, c1Target.workspaceId));
        await tx
          .update(schema.executionAssignments)
          .set({ executionWorkspaceId: c1Handle })
          .where(eq(schema.executionAssignments.id, c1Target.assignmentId));
        await tx
          .update(schema.scratchRuns)
          .set({ preCreateDeadlineAt: new Date(Date.now() + 600_000) })
          .where(eq(schema.scratchRuns.runId, c1Target.runId));
      });

      const lockHeld = Promise.withResolvers<number>();
      const releaseLock = Promise.withResolvers<void>();
      const stopWriter = db.transaction(async (tx) => {
        const pidRes = await tx.execute<{ pid: number }>(
          sql`SELECT pg_backend_pid()::int AS pid`,
        );

        await tx.execute(
          sql`SELECT id FROM ${schema.executionAssignments} WHERE id = ${c1Target.assignmentId} FOR UPDATE`,
        );
        lockHeld.resolve(Number(pidRes.rows[0]?.pid));
        await releaseLock.promise;
        await tx
          .update(schema.executionAssignments)
          .set({
            addressedStopRequestedAt: new Date(),
            addressedStopRequestedBy: userId,
          })
          .where(eq(schema.executionAssignments.id, c1Target.assignmentId));
      });

      const stopWriterPid = await lockHeld.promise;
      const createSpy = vi.fn(async () => undefined);
      const promoPromise = promoteNextPending({
        db,
        pool: "flow",
        runFlow: vi.fn(async () => undefined),
        createScratchRun: createSpy,
      });

      try {
        await vi.waitFor(
          async () => {
            const blocked = await db.execute<{ count: number }>(
              sql`SELECT count(*)::int AS count FROM pg_stat_activity WHERE ${stopWriterPid} = ANY(pg_blocking_pids(pid))`,
            );

            expect(Number(blocked.rows[0]?.count ?? 0)).toBeGreaterThanOrEqual(1);
          },
          { timeout: 5_000 },
        );
      } finally {
        releaseLock.resolve();
        await stopWriter.catch(() => undefined);
      }
      const promoResult = await promoPromise;

      expect(promoResult.promotedRunId).not.toBe(c1Target.runId);
      expect(createSpy).not.toHaveBeenCalled();
      const [c1After] = await db
        .select({
          status: schema.runs.status,
          preCreateStage: schema.scratchRuns.preCreateStage,
        })
        .from(schema.runs)
        .innerJoin(
          schema.scratchRuns,
          eq(schema.scratchRuns.runId, schema.runs.id),
        )
        .where(eq(schema.runs.id, c1Target.runId));

      expect(c1After?.status).toBe("Pending");
      expect(c1After?.preCreateStage).toBe("ready_for_create");

      // 4. Stop-vs-create_issued race via onBeforePreparePayload barrier
      const raceEnv = await seedHostOwnedActiveScratchRun({
        dialogStatus: "WaitingForUser",
        workspaceFileRefV1: true,
      });
      const raceLease = randomUUID();

      await db.transaction(async (tx) => {
        await tx
          .delete(schema.runSessionIncarnations)
          .where(eq(schema.runSessionIncarnations.runId, raceEnv.runId));
        await tx
          .update(schema.runSessions)
          .set({ hostSessionId: null, acpSessionId: null })
          .where(eq(schema.runSessions.runId, raceEnv.runId));
        await tx
          .update(schema.scratchRuns)
          .set({
            initialPrompt: "",
            dialogStatus: "Starting",
            preCreateStage: "claimed_for_create",
            preCreateLeaseToken: raceLease,
            preCreateLeaseExpiresAt: new Date(Date.now() + 120_000),
            preCreateDeadlineAt: new Date(Date.now() + 600_000),
            preCreateAttempts: 1,
          })
          .where(eq(schema.scratchRuns.runId, raceEnv.runId));
        await tx
          .insert(schema.scratchCapabilityProfiles)
          .values({
            id: randomUUID(),
            runId: raceEnv.runId,
            profileDigest: "a".repeat(64),
            materializedPath: null,
            selectedMcpIds: [],
            selectedSkillIds: [],
            selectedRuleIds: [],
            restrictions: {},
            adapterLaunch: {},
            downgradeNotes: {},
          })
          .onConflictDoNothing();
      });

      const enteredPrepare = Promise.withResolvers<void>();
      const releasePrepare = Promise.withResolvers<void>();
      const dispatchPromise = dispatchOwnedScratchCreate(raceEnv.runId, {
        db,
        leaseToken: raceLease,
        executionHosts: raceEnv.hosts,
        onBeforePreparePayload: async () => {
          enteredPrepare.resolve();
          await releasePrepare.promise;
        },
      }).catch((err: unknown) => err);

      const entered = await Promise.race([
        enteredPrepare.promise.then(() => "entered" as const),
        dispatchPromise.then((res) => ({ early: res })),
      ]);

      expect(entered).toBe("entered");
      const raceStopped = await stopScratchWorkbench(raceEnv.runId, {
        db,
        executionHosts: raceEnv.hosts,
        requestedBy: userId,
      });

      expect(raceStopped.runStatus).toBe("Abandoned");
      releasePrepare.resolve();
      await dispatchPromise;
      expect(raceEnv.fake.callsOf("createSession")).toHaveLength(0);
      const raceCreates = await db
        .select({ id: schema.executionCommands.id })
        .from(schema.executionCommands)
        .where(
          and(
            eq(schema.executionCommands.runId, raceEnv.runId),
            eq(schema.executionCommands.kind, "session.create"),
          ),
        );

      expect(raceCreates).toHaveLength(0);
      const [raceRunAfter] = await db
        .select({ status: schema.runs.status })
        .from(schema.runs)
        .where(eq(schema.runs.id, raceEnv.runId));

      expect(raceRunAfter?.status).toBe("Abandoned");

      // 5. Stop-vs-workspace-prepare-projector race (receipt recorded, run stays Pending & stage does not advance)
      const emptyCapture = encodeWorkspaceInputCapture([]);
      const projTarget = await seedPendingHostOwnedScratch({
        preCreateStage: "pending_workspace",
        prepareCommandState: "delivering",
        workspaceInputCapture: emptyCapture,
      });
      const matHandle = asExecutionWorkspaceId(
        `ws_${randomUUID().replaceAll("-", "")}`,
      );
      const matCmdId = randomUUID();

      await db.transaction(async (tx) => {
        await tx
          .update(schema.executionCommands)
          .set({ state: "succeeded", completedAt: new Date() })
          .where(eq(schema.executionCommands.id, projTarget.prepareCmdId));
        await tx
          .update(schema.workspaces)
          .set({ executionWorkspaceId: matHandle })
          .where(eq(schema.workspaces.id, projTarget.workspaceId));
        await tx
          .update(schema.executionAssignments)
          .set({ executionWorkspaceId: matHandle })
          .where(eq(schema.executionAssignments.id, projTarget.assignmentId));
        await tx.insert(schema.executionCommands).values({
          id: matCmdId,
          runId: projTarget.runId,
          executionHostId: projTarget.hostId,
          executionAssignmentId: projTarget.assignmentId,
          assignmentEpoch: 1,
          kind: "workspace.materialize",
          targetSessionId: matHandle,
          state: "accepted",
          attempts: 1,
          maxAttempts: 3,
          transportState: "acknowledged",
          payload: {
            generation: 1,
            manifestDigest: emptyCapture.contentDigest,
            objects: [{ objectId: randomUUID(), sha256: "3".repeat(64) }],
          },
        });
      });

      await claimAddressedRunStop(db, projTarget.runId, userId);
      const evId = randomUUID();
      const [projHost] = await db
        .select({ hostKey: schema.executionHosts.hostKey })
        .from(schema.executionHosts)
        .where(eq(schema.executionHosts.id, projTarget.hostId));

      await db.transaction(async (tx) => {
        await applyWorkspaceEvidence(tx as never, {
          id: evId,
          runId: projTarget.runId,
          executionHostId: projTarget.hostId,
          executionAssignmentId: projTarget.assignmentId,
          assignmentEpoch: 1,
          source: "host",
          ingestDisposition: "accepted",
          eventType: WORKSPACE_TERMINAL_EVENT,
          occurredAt: new Date(),
          payload: {
            workspaceReceipt: {
              operationId: "stageCMaterialize",
              commandId: matCmdId,
              requestSha256: "4".repeat(64),
              phase: "completed",
              streamId: randomUUID(),
              eventId: evId,
              outcomeSha256: "1".repeat(64),
              owner: {
                kind: "assignment",
                hostKey: projHost!.hostKey,
                runId: projTarget.runId,
                assignmentId: projTarget.assignmentId,
                assignmentEpoch: 1,
              },
              target: { kind: "workspace", handle: matHandle, generation: 1 },
              result: {
                generation: 1,
                inputGeneration: 1,
                manifestDigest: emptyCapture.contentDigest,
              },
            },
          },
        } as never);
      });

      const [matCmdAfter] = await db
        .select({ state: schema.executionCommands.state })
        .from(schema.executionCommands)
        .where(eq(schema.executionCommands.id, matCmdId));

      expect(matCmdAfter?.state).toBe("succeeded");
      const [projStateAfter] = await db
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
        .where(eq(schema.runs.id, projTarget.runId));

      expect(projStateAfter).toEqual({
        status: "Pending",
        preCreateStage: "blocked",
        dialogStatus: "Starting",
      });
    });

    it("C5: generation-1 replacement session.create does not re-run afterIssueCommand", async () => {
      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "Running",
        workspaceFileRefV1: true,
      });

      await db.transaction(async (tx) => {
        await tx
          .delete(schema.runSessionIncarnations)
          .where(eq(schema.runSessionIncarnations.runId, env.runId));
        await tx
          .update(schema.runSessions)
          .set({ hostSessionId: null, acpSessionId: null })
          .where(eq(schema.runSessions.runId, env.runId));
      });
      env.fake.sessions.clear();

      let createAttempts = 0;
      const transport = {
        ...env.fake.transport,
        createSession: async (
          envelope: Parameters<FakeExecutionHost["transport"]["createSession"]>[0],
          options?: Parameters<FakeExecutionHost["transport"]["createSession"]>[1],
        ) => {
          createAttempts += 1;
          if (createAttempts === 1) {
            throw new MaisterError("PRECONDITION", "turn lost during create", {
              details: { reason: "turn_lost" },
            });
          }

          return env.fake.transport.createSession(envelope, options);
        },
        getCommandReceipt: async (commandId: string) => ({
          commandId,
          runId: env.runId,
          kind: "session.create" as const,
          assignmentEpoch: 1,
          phase: "rejected" as const,
          inflight: false,
          httpStatus: 409,
          receivedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          eventId: null,
          body: {
            code: "PRECONDITION",
            details: {
              reason: "turn_lost",
              sessionCreateQuiescence: { version: 1, process: "not_started" },
            },
          },
        }),
      };
      const prevC5Transport = hostTransports.get(env.hostId);

      hostTransports.set(env.hostId, transport);
      const hosts = createExecutionHosts({ db, transport });
      const client = await hosts.forAssignment({ id: env.assignmentId });
      let afterIssueCalls = 0;
      let prepareCalls = 0;
      let created: Awaited<ReturnType<typeof createOwnedSession>>;

      try {
        created = await createOwnedSession({
          db,
          client,
          transport,
          owner: {
            variant: "scratch",
            scratchRunId: env.runId,
            turnId: env.assignmentId,
            promptOrdinal: 0,
          },
          preparePayload: async () => {
            prepareCalls += 1;

            return {
              stepId: "scratch",
              sessionName: "default",
              executor: runnerExecutorInput(runnerSnapshot),
              runner: runnerSupervisorInput({ snapshot: runnerSnapshot }),
            };
          },
          options: {
            prepareContinuation: async () => ({
              version: 1,
              kind: "initial",
              sourceMessageId: null,
              payload: null,
            }),
            afterIssueCommand: async () => {
              afterIssueCalls += 1;
            },
          },
          logger: pino({ level: "warn" }),
        });
      } finally {
        if (prevC5Transport) {
          hostTransports.set(env.hostId, prevC5Transport);
        } else {
          hostTransports.delete(env.hostId);
        }
      }

      expect(created.sessionId).toBeTruthy();
      expect(createAttempts).toBe(2);
      expect(prepareCalls).toBe(1);
      expect(afterIssueCalls).toBe(1);
      const cmds = await db
        .select({
          state: schema.executionCommands.state,
          createIntent: schema.executionCommands.createIntent,
        })
        .from(schema.executionCommands)
        .where(
          and(
            eq(schema.executionCommands.runId, env.runId),
            eq(schema.executionCommands.kind, "session.create"),
          ),
        );

      expect(cmds).toHaveLength(2);
      expect(
        cmds
          .map((c) => (c.createIntent as { generation?: number } | null)?.generation)
          .sort(),
      ).toEqual([0, 1]);
    });

    it("refuses mid-window actor revocation between window 0 and window 1 and rejects uploadRuntimeObject when assertCommit fails", async () => {
      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "WaitingForUser",
        multiWindowUploadV2: true,
        workspaceFileRefV1: true,
      });
      const memberId = randomUUID();

      await db.insert(schema.users).values({
        id: memberId,
        email: `p5-midwin-${memberId.slice(0, 8)}@example.test`,
        name: "Mid-Window Member",
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      });
      await db.insert(schema.projectMembers).values({
        projectId,
        userId: memberId,
        role: "member",
      });

      const windowBytes = 8 * 1024 * 1024;
      const payload = Buffer.alloc(windowBytes + 16, 0x4b);
      const sha256 = createHash("sha256").update(payload).digest("hex");
      const now = new Date();
      const { captureId } = await db.transaction((tx) =>
        persistScratchTurnInputCaptureInTx(tx, {
          runId: env.runId,
          messageId: null,
          turnScopeKey: `message:midwin-${randomUUID()}`,
          actorUserId: memberId,
          executionAssignmentId: env.assignmentId,
          assignmentEpoch: 1,
          workspaceId: env.workspaceId,
          requestId: null,
          requestDigest: null,
          items: [
            {
              ordinal: 0,
              kind: "uploaded_file",
              fileName: "two-windows.bin",
              originalFileName: "two-windows.bin",
              mimeType: "application/octet-stream",
              byteSize: payload.byteLength,
              sha256,
              sourceProvenance: null,
              bytes: payload,
            },
          ],
          now,
        }),
      );

      let window0Read = false;
      const multiWindowTransport = {
        ...env.fake.transport,
        uploadRuntimeObject: async (
          input: Parameters<
            FakeExecutionHost["transport"]["uploadRuntimeObject"]
          >[0],
        ) => {
          expect(input.readWindow).toBeDefined();
          const first = await input.readWindow!(0, windowBytes);

          expect(first.byteLength).toBe(windowBytes);
          window0Read = true;
          await db
            .delete(schema.projectMembers)
            .where(
              and(
                eq(schema.projectMembers.projectId, projectId),
                eq(schema.projectMembers.userId, memberId),
              ),
            );
          await input.readWindow!(windowBytes, 16);

          return env.fake.transport.uploadRuntimeObject(input);
        },
      };
      if (!captureId) {
        throw new Error("Expected captureId to be persisted");
      }
      const uploadsBeforeMidWindow = env.fake.callsOf(
        "uploadRuntimeObject",
      ).length;
      const prevMwTransport = hostTransports.get(env.hostId);

      hostTransports.set(env.hostId, multiWindowTransport);
      try {
        await expect(
          publishScratchTurnInputCaptureById(db, captureId, {
            executionHosts: env.hosts,
          }),
        ).rejects.toMatchObject({
          code: "EXECUTOR_UNAVAILABLE",
          details: { reason: "delivery_deferred" },
        });
      } finally {
        if (prevMwTransport) {
          hostTransports.set(env.hostId, prevMwTransport);
        } else {
          hostTransports.delete(env.hostId);
        }
      }
      expect(window0Read).toBe(true);
      expect(env.fake.callsOf("uploadRuntimeObject")).toHaveLength(
        uploadsBeforeMidWindow,
      );
      expect(
        await db
          .select({ id: schema.scratchAttachments.id })
          .from(schema.scratchAttachments)
          .where(eq(schema.scratchAttachments.runId, env.runId)),
      ).toHaveLength(0);
      const [capAfterRevoke] = await db
        .select({
          state: schema.scratchTurnInputCaptures.state,
          leaseExpiresAt: schema.scratchTurnInputCaptures.leaseExpiresAt,
        })
        .from(schema.scratchTurnInputCaptures)
        .where(eq(schema.scratchTurnInputCaptures.id, captureId));

      expect(capAfterRevoke?.state).not.toBe("published");

      // Direct client.uploadRuntimeObject assertCommit fence prevents inserting upload command
      const client = await env.hosts.forAssignment({ id: env.assignmentId });
      const fencedObjId = randomUUID();
      const small = Buffer.from("fenced-upload");
      const smallSha = createHash("sha256").update(small).digest("hex");

      await client.reserveRuntimeObject({
        objectId: fencedObjId,
        kind: "attachment",
        logicalName: "fenced.txt",
        mimeType: "text/plain",
        sizeBytes: small.byteLength,
        sha256: smallSha,
        generation: 1,
        retentionClass: "run",
      });
      const uploadsBefore = env.fake.callsOf("uploadRuntimeObject").length;

      await expect(
        client.uploadRuntimeObject(
          {
            objectId: fencedObjId,
            generation: 1,
            sha256: smallSha,
            sizeBytes: small.byteLength,
            bytes: small,
          },
          {
            assertCommit: async () => {
              throw new MaisterError("CONFLICT", "Lease lost", {
                details: { reason: "assignment_fenced" },
              });
            },
          },
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "assignment_fenced" },
      });
      expect(env.fake.callsOf("uploadRuntimeObject")).toHaveLength(
        uploadsBefore,
      );
      const uploadCmds = await db
        .select({ id: schema.executionCommands.id })
        .from(schema.executionCommands)
        .where(
          and(
            eq(schema.executionCommands.runId, env.runId),
            eq(schema.executionCommands.kind, "runtime_object.upload"),
            sql`${schema.executionCommands.payload}->>'objectId' = ${fencedObjId}`,
          ),
        );

      expect(uploadCmds).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // Independent Phase 5 Review Corrective Regressions (B1–B8)
  // -------------------------------------------------------------------------
  describe("Phase 5 Review Corrective Regressions (B1–B8)", () => {
    it("B1: refuses epoch rebind for real admitScratchPrompt initial turns (succeeded & lost-ACK) and uncertain session.steer turns", async () => {
      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "Running",
        workspaceFileRefV1: true,
      });

      const clientEpoch1 = await env.hosts.forRun(env.runId);
      const bytesA = Buffer.from("initial-succeeded-bytes", "utf8");
      const shaA = createHash("sha256").update(bytesA).digest("hex");
      const objA = randomUUID();

      await clientEpoch1.reserveRuntimeObject({
        objectId: objA,
        kind: "attachment",
        logicalName: "a.txt",
        mimeType: "text/plain",
        sizeBytes: bytesA.byteLength,
        sha256: shaA,
        generation: 1,
        retentionClass: "run",
      });
      await clientEpoch1.uploadRuntimeObject({
        objectId: objA,
        generation: 1,
        sha256: shaA,
        sizeBytes: bytesA.byteLength,
        bytes: bytesA,
      });

      const initialMsgId = randomUUID();
      const steerMsgId = randomUUID();
      const steerCmdId = randomUUID();

      await db.transaction(async (tx) => {
        // Uncertain session.steer command referenced by steerMsgId (must exist before run_messages FK)
        await tx.insert(schema.executionCommands).values({
          id: steerCmdId,
          runId: env.runId,
          executionHostId: env.hostId,
          executionAssignmentId: env.assignmentId,
          assignmentEpoch: 1,
          kind: "session.steer",
          state: "delivering",
          transportState: "unknown",
          maxAttempts: 1,
          targetSessionId: env.hostSessionId,
          payload: { prompt: "Steered turn with lost ACK" },
        });

        await tx.insert(schema.runMessages).values([
          {
            id: initialMsgId,
            runId: env.runId,
            sequence: 1,
            role: "user",
            content: "Initial launch prompt",
            delivery: "prompted",
            senderUserId: userId,
          },
          {
            id: steerMsgId,
            runId: env.runId,
            sequence: 2,
            role: "user",
            content: "Steered turn with lost ACK",
            delivery: "steered",
            steerCommandId: steerCmdId,
            senderUserId: userId,
          },
        ]);
        await tx.insert(schema.scratchAttachments).values({
          id: randomUUID(),
          runId: env.runId,
          messageId: initialMsgId,
          ordinal: 0,
          runtimeObjectId: objA,
          kind: "uploaded_file",
          label: "a.txt",
          value: objA,
          fileName: "a.txt",
          mimeType: "text/plain",
          byteSize: bytesA.byteLength,
          sha256: shaA,
          storagePath: null,
        });

        // Real session.create with continuation.sourceMessageId = initialMsgId
        const createCmdId = randomUUID();
        const createReqJson = JSON.stringify({
          command: { id: createCmdId, kind: "session.create" },
          fence: {
            runId: env.runId,
            assignmentId: env.assignmentId,
            assignmentEpoch: 1,
          },
          payload: {},
        });
        const createReqSha = createHash("sha256")
          .update(createReqJson, "utf8")
          .digest("hex");

        await tx.insert(schema.executionCommands).values({
          id: createCmdId,
          runId: env.runId,
          executionHostId: env.hostId,
          executionAssignmentId: env.assignmentId,
          assignmentEpoch: 1,
          kind: "session.create",
          state: "succeeded",
          completedAt: new Date(),
          transportState: "acknowledged",
          maxAttempts: 1,
          createIntent: {
            version: 1,
            owner: {
              variant: "scratch",
              scratchRunId: env.runId,
              turnId: env.assignmentId,
              promptOrdinal: 0,
            },
            operationKey: `scratch-create:${env.assignmentId}:0`,
            generation: 0,
            supersedesCommandId: null,
            sessionFallback: false,
            requestCanonicalJson: createReqJson,
            requestSha256: createReqSha,
            continuation: {
              version: 1,
              kind: "initial",
              sourceMessageId: initialMsgId,
              payload: null,
            },
          },
          payload: {},
        });

        // Real admitScratchPrompt shape (`variant: "initial"`, `ownerRef.turnId = assignmentId`, NO messageId!)
        const admitted = await admitScratchPrompt(
          tx as never,
          clientEpoch1,
          env.hostSessionId,
          { variant: "initial" },
        );

        await tx.insert(schema.executionCommands).values({
          id: randomUUID(),
          runId: env.runId,
          executionHostId: env.hostId,
          executionAssignmentId: env.assignmentId,
          assignmentEpoch: 1,
          kind: "session.prompt",
          state: "delivering",
          transportState: "unknown",
          maxAttempts: 1,
          targetSessionId: env.hostSessionId,
          ownerKind: admitted.owner.kind,
          logicalOperationKey: admitted.logicalOperationKey,
          ownerRef: admitted.owner.ref,
          requestSchema: "maister.command.request.v1",
          requestSha256: "f".repeat(64),
          payload: { prompt: "Initial launch prompt" },
        });
      });

      // Mint epoch 2
      const [hostRow] = await db
        .select()
        .from(schema.executionHosts)
        .where(eq(schema.executionHosts.id, env.hostId));
      const epoch2Assignment = await db.transaction(async (tx) => {
        await tx
          .update(schema.executionAssignments)
          .set({
            state: "released",
            releasedReason: "crashed",
            endedAt: new Date(),
          })
          .where(eq(schema.executionAssignments.id, env.assignmentId));

        return mintPlacement(tx as never, {
          runId: env.runId,
          reason: "scratch_recover",
          host: hostRow!,
        });
      });
      const clientEpoch2 = await env.hosts.forAssignment({
        id: epoch2Assignment.id,
      });

      const uploadsBefore = env.fake.callsOf("uploadRuntimeObject").length;

      // 1) Initial turn with lost ACK (`delivering` / `unknown`) MUST refuse
      await expect(
        rebindScratchTurnUploadsForEpoch({
          db,
          runId: env.runId,
          messageId: initialMsgId,
          client: clientEpoch2,
          executionHosts: env.hosts,
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "unsafe_to_retry" },
      });
      expect(env.fake.callsOf("uploadRuntimeObject").length).toBe(
        uploadsBefore,
      );

      // 2) Flip initial prompt to `succeeded` -> STILL MUST refuse
      await db
        .update(schema.executionCommands)
        .set({
          state: "succeeded",
          transportState: "acknowledged",
          completedAt: new Date(),
        })
        .where(
          and(
            eq(schema.executionCommands.runId, env.runId),
            eq(schema.executionCommands.kind, "session.prompt"),
          ),
        );

      await expect(
        rebindScratchTurnUploadsForEpoch({
          db,
          runId: env.runId,
          messageId: initialMsgId,
          client: clientEpoch2,
          executionHosts: env.hosts,
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "unsafe_to_retry" },
      });
      expect(env.fake.callsOf("uploadRuntimeObject").length).toBe(
        uploadsBefore,
      );

      // 3) Uncertain `session.steer` MUST refuse via `assertScratchTurnProvenUnsent`
      await expect(
        assertScratchTurnProvenUnsent(db, env.runId, steerMsgId),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "unsafe_to_retry" },
      });
    });

    it("B9: sweeps an abandoned partial upload after the original host confirms inactivity, while retaining an unrelated reservation", async () => {
      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "Running",
        workspaceFileRefV1: true,
      });
      const bytes = Buffer.from("abandoned partial upload");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const unrelated = randomUUID();
      const client = await env.hosts.forRun(env.runId);
      await client.reserveRuntimeObject({
        objectId: unrelated,
        kind: "attachment",
        generation: 1,
        retentionClass: "run",
        logicalName: "unrelated.txt",
        mimeType: "text/plain",
        sizeBytes: bytes.length,
        sha256,
      });
      const transport: typeof env.fake.transport = {
        ...env.fake.transport,
        async uploadRuntimeObject(input) {
          await input.readWindow!(0, bytes.length);
          // The coordinator expires the lease while the physical upload is still in flight.
          await db.transaction(async (tx) => {
            await tx
              .update(schema.scratchTurnInputCaptures)
              .set({ leaseExpiresAt: new Date(Date.now() - 1000) })
              .where(eq(schema.scratchTurnInputCaptures.runId, env.runId));
            await abandonActiveScratchCapturesInTx(
              tx,
              env.runId,
              "delivery_expired",
            );
          });
          throw new MaisterError("EXECUTOR_UNAVAILABLE", "Interrupted upload", {
            details: { reason: "runtime_object_upload_interrupted" },
          });
        },
      };
      const prevB9Transport = hostTransports.get(env.hostId);

      hostTransports.set(env.hostId, transport);
      try {
      const hosts = createExecutionHosts({ db, transport });
      await expect(
        sendScratchUserMessage({
          runId: env.runId,
          body: { content: "Dropped turn", attachments: [] },
          uploadedFiles: [
            {
              fileName: "dropped.txt",
              mimeType: "text/plain",
              byteSize: bytes.length,
              bytes,
            },
          ],
          executionHosts: hosts,
        }),
      ).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "delivery_deferred" },
      });
      const [item] = await db
        .select()
        .from(schema.scratchTurnInputItems)
        .where(eq(schema.scratchTurnInputItems.runId, env.runId));
      expect(item.runtimeObjectId).toBeTruthy();
      const beforeRecoverySweep = await sweepExpiredRuntimeObjects({
        db,
        hosts,
      });
      expect(beforeRecoverySweep.protected).toBeGreaterThanOrEqual(1);
      const [objBeforeRecovery] = await db
        .select({ state: schema.executionRuntimeObjects.state })
        .from(schema.executionRuntimeObjects)
        .where(eq(schema.executionRuntimeObjects.id, item.runtimeObjectId!));

      expect(objBeforeRecovery?.state).not.toBe("deleted");
      const recovery = await recoverExecutionCommands({
        db,
        transport,
        now: () => new Date(Date.now() + 130_000),
      });
      expect(recovery.folded).toBeGreaterThanOrEqual(1);
      const afterRecoverySweep = await sweepExpiredRuntimeObjects({
        db,
        hosts,
      });
      expect(afterRecoverySweep.deleted).toBeGreaterThanOrEqual(1);
      const [objAfterRecovery] = await db
        .select({ state: schema.executionRuntimeObjects.state })
        .from(schema.executionRuntimeObjects)
        .where(eq(schema.executionRuntimeObjects.id, item.runtimeObjectId!));

      expect(objAfterRecovery?.state).toBe("deleted");
      expect(env.fake.callsOf("deleteRuntimeObject")).toHaveLength(1);
      expect(JSON.stringify(env.fake.callsOf("deleteRuntimeObject"))).toContain(
        item.runtimeObjectId,
      );
      await expect(
        client.deleteRuntimeObject({ objectId: unrelated, generation: 1 }),
      ).rejects.toMatchObject({
        details: { reason: "runtime_object_missing" },
      });
      } finally {
        if (prevB9Transport) hostTransports.set(env.hostId, prevB9Transport);
        else hostTransports.delete(env.hostId);
      }
    });

    it.each(["completed", "interrupted", "missing", "fenced source"] as const)(
      "B2 & B3: Stop holds capacity until upload quiescence and recovers once with %s",
      async (outcome) => {
        const seeded = await seedReadyProjectSupervisor(db, {
          projectId,
          adminId: userId,
          runnerId: runnerRow.id,
          slots: 2,
        });
        const hostId = seeded.hostId;
        const delivery = await readActiveDeliveryLease(db, hostId);
        const hostFake = createFakeExecutionHost({
          hostKey: seeded.hostKey,
          bootId: seeded.bootId,
        });

        // Simulate a completed upload with a delayed canonical availability event.
        if (outcome !== "completed")
          await attachFakeCanonicalEventSink(db, hostFake, hostId, {
            delivery: delivery!,
          });

        let uploadStartedResolve!: () => void;
        const uploadStarted = new Promise<void>((r) => {
          uploadStartedResolve = r;
        });
        let releaseUploadResolve!: () => void;
        const releaseUpload = new Promise<void>((r) => {
          releaseUploadResolve = r;
        });

        const baseTransport = hostFake.transport;
        let uploadCommandId: string | undefined;
        let attempts = 0;
        let deleteCalls = 0;
        let inflight: boolean | undefined;
        const gatedTransport: typeof baseTransport = {
          ...baseTransport,
          async deleteRuntimeObject(...args) {
            deleteCalls++;
            return baseTransport.deleteRuntimeObject(...args);
          },
          async uploadRuntimeObject(input) {
            uploadCommandId = input.envelope.command.id;
            attempts++;
            const bytes =
              outcome === "completed"
                ? await input.readWindow!(0, input.envelope.payload.sizeBytes)
                : undefined;
            uploadStartedResolve();
            await releaseUpload;

            if (outcome === "missing" || outcome === "interrupted")
              throw new MaisterError(
                "EXECUTOR_UNAVAILABLE",
                "Upload interrupted",
                {
                  details: { reason: "runtime_object_upload_interrupted" },
                },
              );
            return baseTransport.uploadRuntimeObject({ ...input, bytes });
          },
          async getCommandReceipt(id) {
            if (id !== uploadCommandId || outcome !== "interrupted")
              return baseTransport.getCommandReceipt(id);
            return readTransportCommandReceipt({
              commandId: id,
              runId,
              kind: "runtime_object.upload",
              assignmentEpoch: 1,
              phase: "accepted",
              httpStatus: 202,
              body: {},
              receivedAt: now.toISOString(),
              completedAt: null,
              eventId: null,
              ...(inflight === undefined ? {} : { inflight }),
            });
          },
        };

        hostTransports.set(hostId, gatedTransport);
        const hosts = createExecutionHosts({ db, transport: gatedTransport });

        const runId = randomUUID();
        const assignmentId = randomUUID();
        const workspaceId = randomUUID();
        const now = new Date();
        let captureId = "";

        await db.transaction(async (tx) => {
          await declareStageDHostRegistryWriter(tx as never);
          await tx.insert(schema.runs).values({
            id: runId,
            projectId,
            runKind: "scratch",
            flowVersion: "scratch",
            status: "Pending",
            createdByUserId: userId,
            currentStepId: "scratch",
            startedAt: now,
          });
          await tx.insert(schema.executionAssignments).values({
            id: assignmentId,
            runId,
            executionHostId: hostId,
            epoch: 1,
            state: "active",
            placementReason: "launch",
            executionWorkspaceId: null,
            createdAt: now,
          });
          await tx
            .update(schema.runs)
            .set({ executionAssignmentId: assignmentId })
            .where(eq(schema.runs.id, runId));
          await tx.insert(schema.executionHostSlotReservations).values({
            assignmentId,
            reservedAt: now,
          });
          await tx.insert(schema.workspaces).values({
            id: workspaceId,
            projectId,
            runId,
            ownershipKind: "host_owned",
            executionHostId: hostId,
            executionWorkspaceId: null,
            preparationAssignmentId: assignmentId,
            workspaceGeneration: 1,
            workspaceMaterializationGeneration: null,
            workspaceInputDigest: "a".repeat(64),
            parentRepoPath: null,
            worktreePath: null,
            branch: `maister/scratch/${runId}`,
            baseBranch: "main",
            baseCommit,
          });
          await tx.insert(schema.scratchRuns).values({
            runId,
            projectId,
            createdByUserId: userId,
            visibility: "project",
            dialogStatus: "Starting",
            preCreateStage: "pending_inputs",
            initialPrompt: "Race stop against upload",
            baseBranch: "main",
            baseCommit,
            workMode: "auto",
            reasoningEffort: "high",
            planMode: "off",
            createdAt: now,
            updatedAt: now,
          });
          await tx.insert(schema.workspaceInputCaptures).values({
            workspaceId,
            originUserId: userId,
            contentDigest: "a".repeat(64),
            files: [],
          });
          // Workspace prepare already succeeded; now in `pending_inputs`
          await tx.insert(schema.executionCommands).values({
            id: randomUUID(),
            runId,
            executionHostId: hostId,
            executionAssignmentId: assignmentId,
            assignmentEpoch: 1,
            kind: "workspace.prepare",
            targetSessionId: workspaceId,
            state: "succeeded",
            attempts: 1,
            completedAt: now,
            transportState: "acknowledged",
            maxAttempts: 3,
            payload: { generation: 1, inputDigest: "a".repeat(64) },
          });

          const bytes = Buffer.from("in-flight-upload-race-payload", "utf8");
          const persisted = await persistScratchTurnInputCaptureInTx(
            tx as never,
            {
              runId,
              messageId: null,
              turnScopeKey: "launch",
              actorUserId: userId,
              executionAssignmentId: assignmentId,
              assignmentEpoch: 1,
              workspaceId,
              items: [
                {
                  ordinal: 0,
                  kind: "uploaded_file",
                  fileName: "race.txt",
                  originalFileName: "race.txt",
                  mimeType: "text/plain",
                  byteSize: bytes.byteLength,
                  sha256: createHash("sha256").update(bytes).digest("hex"),
                  bytes,
                  sourceProvenance: null,
                },
              ],
            },
          );

          captureId = persisted.captureId!;
        });

        const occ = async () => {
          const [r] = await db
            .select({
              count: sql<number>`${reservedHostOccupancy(hostId)}::int`,
            })
            .from(schema.executionHosts)
            .where(eq(schema.executionHosts.id, hostId));

          return r?.count ?? 0;
        };

        expect(await occ()).toBe(1);

        // Start publication and pause inside in-flight `runtime_object.upload`
        const pubPromise = publishScratchTurnInputCaptureById(db, captureId, {
          executionHosts: hosts,
        });

        await Promise.race([
          uploadStarted,
          pubPromise.then(() => {
            throw new Error("Publication finished before upload");
          }),
        ]);

        // Stop MUST defer with `addressed_stop_pending` while upload is delivering
        await expect(
          stopScratchWorkbench(runId, {
            db,
            executionHosts: hosts,
            requestedBy: userId,
            settleTimeoutMs: 350,
          }),
        ).rejects.toMatchObject({
          code: "EXECUTOR_UNAVAILABLE",
          details: { reason: "addressed_stop_pending" },
        });

        // Capacity slot & assignment MUST STILL be held while upload is in-flight
        expect(await occ()).toBe(1);
        const [midRun] = await db
          .select()
          .from(schema.runs)
          .where(eq(schema.runs.id, runId));
        const [midAssign] = await db
          .select()
          .from(schema.executionAssignments)
          .where(eq(schema.executionAssignments.id, assignmentId));

        expect(midRun?.status).toBe("Pending");
        expect(midAssign?.state).toBe("active");
        expect(midAssign?.addressedStopRequestedAt).not.toBeNull();

        // B3: `recoverAddressedFlowStop` MUST NOT crash or wedge on retained Scratch stop
        await expect(
          recoverAddressedFlowStop(db as never),
        ).resolves.toBeUndefined();

        // Release upload barrier so upload finishes & becomes quiescent
        releaseUploadResolve();
        await pubPromise.catch(() => undefined);
        expect(attempts).toBe(1);
        if (outcome === "completed") {
          const [pending] = await db
            .select()
            .from(schema.executionRuntimeObjects)
            .where(eq(schema.executionRuntimeObjects.runId, runId));
          expect(pending).toMatchObject({
            state: "pending",
            sealedAt: expect.any(Date),
          });
        } else {
          const upload = async () => {
            const [row] = await db
              .select()
              .from(schema.executionCommands)
              .where(eq(schema.executionCommands.id, uploadCommandId!));
            return row;
          };
          expect((await upload()).state).toBe("queued");
          const recover = () =>
            recoverExecutionCommands({
              db,
              transport: gatedTransport,
              now: () => new Date(Date.now() + 130_000),
            });
          if (outcome === "interrupted") {
            await recover();
            expect((await upload()).state).toBe("queued");
            inflight = true;
            await recover();
            await recoverAddressedScratchStop(db);
            expect((await upload()).state).toBe("queued");
            expect(await occ()).toBe(1);
          }
          inflight = false;
          await recover();
          expect(await upload()).toMatchObject({
            state: "failed",
            lastError: { reason: "addressed_stop_after_object_interruption" },
          });
        }

        // B3: `recoverAddressedScratchStop` completes the deferred Scratch Stop cleanly
        await expect(
          recoverAddressedScratchStop(db as never),
        ).resolves.toBeUndefined();
        await recoverAddressedScratchStop(db);

        const [finalRun] = await db
          .select()
          .from(schema.runs)
          .where(eq(schema.runs.id, runId));
        const [finalAssign] = await db
          .select()
          .from(schema.executionAssignments)
          .where(eq(schema.executionAssignments.id, assignmentId));
        const remainingBytes = await db
          .select()
          .from(schema.scratchTurnInputBytes)
          .where(eq(schema.scratchTurnInputBytes.runId, runId));

        expect(finalRun?.status).toBe("Abandoned");
        expect(finalAssign?.state).toBe("released");
        expect(remainingBytes).toHaveLength(0);
        const commands = await db
          .select({
            kind: schema.executionCommands.kind,
            state: schema.executionCommands.state,
            transportState: schema.executionCommands.transportState,
          })
          .from(schema.executionCommands)
          .where(eq(schema.executionCommands.runId, runId));
        expect(
          commands.filter(
            (cmd) =>
              ["queued", "delivering", "accepted", "fenced"].includes(
                cmd.state,
              ) ||
              ["reconciliation_required", "unknown"].includes(
                cmd.transportState,
              ),
          ),
        ).toEqual([]);
        expect(await occ()).toBe(0);
        const [object] = await db
          .select()
          .from(schema.executionRuntimeObjects)
          .where(eq(schema.executionRuntimeObjects.runId, runId));
        expect(object).toMatchObject({
          state: "deleted",
          sealedAt: outcome === "completed" ? expect.any(Date) : null,
          sizeBytes: outcome === "completed" ? object.declaredSizeBytes : null,
          sha256: outcome === "completed" ? object.declaredSha256 : null,
          declaredSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        expect(deleteCalls).toBe(1);
      },
    );

    it("B4: isolates follow-up requestId replay by (runId, actorUserId, requestId) across two members of a project Scratch Run", async () => {
      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "WaitingForUser",
        workspaceFileRefV1: true,
      });
      const userB = randomUUID();

      await db.insert(schema.users).values({
        id: userB,
        email: `p5-member-b-${userB.slice(0, 8)}@example.test`,
        name: "Phase 5 Member B",
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      });
      await db.insert(schema.projectMembers).values({
        projectId,
        userId: userB,
        role: "member",
      });

      const sharedRequestId = randomUUID();

      authState.userId = userId;
      const resA = await sendScratchUserMessage({
        runId: env.runId,
        body: {
          content: "Member A prompt",
          requestId: sharedRequestId,
          attachments: [],
        },
        uploadedFiles: [],
        executionHosts: env.hosts,
      });

      // Reset dialog to WaitingForUser for Member B's independent send
      await db
        .update(schema.scratchRuns)
        .set({ dialogStatus: "WaitingForUser" })
        .where(eq(schema.scratchRuns.runId, env.runId));

      // Member B uses the exact same `requestId` with DIFFERENT content -> MUST succeed as a distinct turn
      authState.userId = userB;
      const resB = await sendScratchUserMessage({
        runId: env.runId,
        body: {
          content: "Member B distinct prompt",
          requestId: sharedRequestId,
          attachments: [],
        },
        uploadedFiles: [],
        executionHosts: env.hosts,
      });

      expect(resA.messageId).not.toBe(resB.messageId);
      expect(resB.sequence).toBeGreaterThan(resA.sequence);
    });

    it("B6: revoked queued sender performs zero host epoch rebind uploads and leaves scratch_attachments untouched", async () => {
      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "WaitingForUser",
        workspaceFileRefV1: true,
      });
      const memberId = randomUUID();

      await db.insert(schema.users).values({
        id: memberId,
        email: `p5-revoked-${memberId.slice(0, 8)}@example.test`,
        name: "Revoked Member",
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      });
      await db.insert(schema.projectMembers).values({
        projectId,
        userId: memberId,
        role: "member",
      });

      const clientEpoch1 = await env.hosts.forRun(env.runId);
      const bytes = Buffer.from("revoked-member-queued-secret", "utf8");
      const sha = createHash("sha256").update(bytes).digest("hex");
      const objId = randomUUID();

      await clientEpoch1.reserveRuntimeObject({
        objectId: objId,
        kind: "attachment",
        logicalName: "revoked.txt",
        mimeType: "text/plain",
        sizeBytes: bytes.byteLength,
        sha256: sha,
        generation: 1,
        retentionClass: "run",
      });
      await clientEpoch1.uploadRuntimeObject({
        objectId: objId,
        generation: 1,
        sha256: sha,
        sizeBytes: bytes.byteLength,
        bytes,
      });

      const queuedMsgId = randomUUID();

      await db.insert(schema.runMessages).values({
        id: queuedMsgId,
        runId: env.runId,
        sequence: 1,
        role: "user",
        content: "Queued before revocation",
        delivery: "queued",
        senderUserId: memberId,
      });
      await db.insert(schema.scratchAttachments).values({
        id: randomUUID(),
        runId: env.runId,
        messageId: queuedMsgId,
        ordinal: 0,
        runtimeObjectId: objId,
        kind: "uploaded_file",
        label: "revoked.txt",
        value: objId,
        fileName: "revoked.txt",
        mimeType: "text/plain",
        byteSize: bytes.byteLength,
        sha256: sha,
        storagePath: null,
      });

      // Advance Run to epoch 2 and revoke memberId's membership
      const [hostRow] = await db
        .select()
        .from(schema.executionHosts)
        .where(eq(schema.executionHosts.id, env.hostId));

      await db.transaction(async (tx) => {
        await tx
          .delete(schema.projectMembers)
          .where(
            and(
              eq(schema.projectMembers.projectId, projectId),
              eq(schema.projectMembers.userId, memberId),
            ),
          );
        await tx
          .update(schema.executionAssignments)
          .set({
            state: "released",
            releasedReason: "checkpointed",
            endedAt: new Date(),
          })
          .where(eq(schema.executionAssignments.id, env.assignmentId));
        await mintPlacement(tx as never, {
          runId: env.runId,
          reason: "resume",
          host: hostRow!,
        });
      });

      const reservesBefore = env.fake.callsOf("reserveRuntimeObject").length;
      const uploadsBefore = env.fake.callsOf("uploadRuntimeObject").length;

      await expect(
        dispatchQueuedScratchMessages(db, env.runId, env.hosts),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

      expect(env.fake.callsOf("reserveRuntimeObject").length).toBe(
        reservesBefore,
      );
      expect(env.fake.callsOf("uploadRuntimeObject").length).toBe(
        uploadsBefore,
      );

      const [attAfter] = await db
        .select()
        .from(schema.scratchAttachments)
        .where(eq(schema.scratchAttachments.messageId, queuedMsgId));

      expect(attAfter?.runtimeObjectId).toBe(objId);
    });

    it("B7: rebinds a valid 0-byte uploaded attachment cleanly onto a new assignment epoch", async () => {
      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "WaitingForUser",
        workspaceFileRefV1: true,
      });
      const clientEpoch1 = await env.hosts.forRun(env.runId);
      const emptyBytes = Buffer.alloc(0);
      const emptySha = createHash("sha256").update(emptyBytes).digest("hex");
      const epoch1ObjId = randomUUID();

      await clientEpoch1.reserveRuntimeObject({
        objectId: epoch1ObjId,
        kind: "attachment",
        logicalName: "empty.txt",
        mimeType: "text/plain",
        sizeBytes: 0,
        sha256: emptySha,
        generation: 1,
        retentionClass: "run",
      });
      await clientEpoch1.uploadRuntimeObject({
        objectId: epoch1ObjId,
        generation: 1,
        sha256: emptySha,
        sizeBytes: 0,
        bytes: emptyBytes,
      });

      const msgId = randomUUID();

      await db.insert(schema.runMessages).values({
        id: msgId,
        runId: env.runId,
        sequence: 1,
        role: "user",
        content: "Empty file turn",
        delivery: "queued",
        senderUserId: userId,
      });
      await db.insert(schema.scratchAttachments).values({
        id: randomUUID(),
        runId: env.runId,
        messageId: msgId,
        ordinal: 0,
        runtimeObjectId: epoch1ObjId,
        kind: "uploaded_file",
        label: "empty.txt",
        value: epoch1ObjId,
        fileName: "empty.txt",
        mimeType: "text/plain",
        byteSize: 0,
        sha256: emptySha,
        storagePath: null,
      });

      const [hostRow] = await db
        .select()
        .from(schema.executionHosts)
        .where(eq(schema.executionHosts.id, env.hostId));
      const epoch2 = await db.transaction(async (tx) => {
        await tx
          .update(schema.executionAssignments)
          .set({
            state: "released",
            releasedReason: "checkpointed",
            endedAt: new Date(),
          })
          .where(eq(schema.executionAssignments.id, env.assignmentId));

        return mintPlacement(tx as never, {
          runId: env.runId,
          reason: "resume",
          host: hostRow!,
        });
      });
      const clientEpoch2 = await env.hosts.forAssignment({ id: epoch2.id });

      const rebound = await rebindScratchTurnUploadsForEpoch({
        db,
        runId: env.runId,
        messageId: msgId,
        client: clientEpoch2,
        expectedWorkspaceInputDigest: env.workspaceInputDigest,
        executionHosts: env.hosts,
      });

      expect(rebound.reboundObjectIds).toHaveLength(1);
      expect(rebound.reboundObjectIds[0]).not.toBe(epoch1ObjId);
      expect(rebound.attachments[0]).toMatchObject({
        byteSize: 0,
        sha256: emptySha,
        value: rebound.reboundObjectIds[0],
      });
    });

    it("B8: respawnScratchSession fails closed when host_owned preCreateIntent is missing/malformed or workspaceInputDigest is null", async () => {
      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "NeedsInput",
        workspaceFileRefV1: true,
      });

      const rowsMissing = await loadScratchRecoveryRows(db, env.runId);
      const createCallsBefore = env.fake.callsOf("createSession").length;

      // 1) Malformed preCreateIntent on host_owned (`materializedPath: null`) MUST fail closed
      await expect(
        respawnScratchSession({
          db,
          hosts: env.hosts,
          runId: env.runId,
          assignmentId: env.assignmentId,
          acpSessionId: env.acpSessionId,
          rows: {
            ...rowsMissing,
            scratch: {
              ...rowsMissing.scratch,
              preCreateIntent: { version: 1, broken: true },
            },
          },
          continuation: {
            version: 1,
            kind: "recovery",
            sourceMessageId: null,
            payload: null,
            recoveryState: {
              status: "Crashed",
              currentStepId: "scratch",
              resumeRequestedAt: null,
            },
          },
          observed: {
            status: "Crashed",
            currentStepId: "scratch",
            resumeRequestedAt: null,
          },
          releaseReason: "test_rollback",
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "unsafe_to_retry" },
      });
      expect(env.fake.callsOf("createSession").length).toBe(createCallsBefore);

      // 2) Valid preCreateIntent but null workspaceInputDigest on host_owned -> MUST fail closed
      const env2 = await seedHostOwnedActiveScratchRun({
        dialogStatus: "NeedsInput",
        workspaceFileRefV1: true,
      });
      const validCapability = {
        profile: JSON.stringify({ version: 1 }),
        instructions: "# Pinned",
      };
      const profileDigest = "a".repeat(64);
      const bundleContentDigest = encodeWorkspaceInputCapture([]).contentDigest;
      const validIntent = buildScratchPreCreateIntent({
        runId: env2.runId,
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
        baseCommit,
        profileDigest,
        setup: {
          bundleFiles: [],
          bundleContentDigest,
          setupDigest: computeScratchSetupDigest({
            profileDigest,
            bundleContentDigest,
            capabilityContent: validCapability,
            mcpServers: [],
            supportedMcps: [],
          }),
          capabilityContent: validCapability,
          mcpServers: [],
          supportedMcps: [],
        },
      });

      await db
        .update(schema.scratchRuns)
        .set({ preCreateIntent: validIntent as never })
        .where(eq(schema.scratchRuns.runId, env2.runId));

      const rowsValid = await loadScratchRecoveryRows(db, env2.runId);
      const createCallsBefore2 = env2.fake.callsOf("createSession").length;

      await expect(
        respawnScratchSession({
          db,
          hosts: env2.hosts,
          runId: env2.runId,
          assignmentId: env2.assignmentId,
          acpSessionId: env2.acpSessionId,
          rows: { ...rowsValid, workspaceInputDigest: null },
          continuation: {
            version: 1,
            kind: "recovery",
            sourceMessageId: null,
            payload: null,
            recoveryState: {
              status: "Crashed",
              currentStepId: "scratch",
              resumeRequestedAt: null,
            },
          },
          observed: {
            status: "Crashed",
            currentStepId: "scratch",
            resumeRequestedAt: null,
          },
          releaseReason: "test_rollback",
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "workspace_input_changed" },
      });
      expect(env2.fake.callsOf("createSession").length).toBe(
        createCallsBefore2,
      );
    });

    async function seedQueuedFileAnswer() {
      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "WaitingForUser",
        workspaceFileRefV1: true,
      });

      const clientEpoch1 = await env.hosts.forRun(env.runId);
      const answerBytes = Buffer.from(
        "structured-ask-answer-file-bytes",
        "utf8",
      );
      const answerSha = createHash("sha256").update(answerBytes).digest("hex");
      const epoch1ObjId = randomUUID();

      await clientEpoch1.reserveRuntimeObject({
        objectId: epoch1ObjId,
        kind: "attachment",
        logicalName: STRUCTURED_ASK_UPLOAD_OBJECT_NAME,
        mimeType: "text/plain",
        sizeBytes: answerBytes.byteLength,
        sha256: answerSha,
        generation: 1,
        retentionClass: "run",
      });
      await clientEpoch1.uploadRuntimeObject({
        objectId: epoch1ObjId,
        generation: 1,
        sha256: answerSha,
        sizeBytes: answerBytes.byteLength,
        bytes: answerBytes,
      });

      const hitlRequestId = randomUUID();
      const publicationId = randomUUID();
      const queuedMsgId = randomUUID();
      const now = new Date();

      await db.transaction(async (tx) => {
        await tx.insert(schema.hitlRequests).values({
          id: hitlRequestId,
          runId: env.runId,
          stepId: "scratch",
          kind: "form",
          prompt: "Upload the verification fixture",
          schema: {
            version: 2,
            fields: [
              { id: "report", label: "Report", kind: "file", required: true },
            ],
          },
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
          requestDigest: answerSha,
          objectId: epoch1ObjId,
          reservedObjectId: epoch1ObjId,
          generation: 1,
          sourceKind: "responder_upload",
          sourceWitness: {
            name: "answer-report.txt",
            requestId: hitlRequestId,
            fieldId: "report",
            responderId: userId,
          },
          verifiedMediaType: "text/plain",
          sizeBytes: BigInt(answerBytes.byteLength),
          sha256: answerSha,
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
          id: queuedMsgId,
          runId: env.runId,
          sequence: 1,
          role: "user",
          content: "Structured Ask answer submitted",
          delivery: "queued",
          viaOperationId: `scratch-ask:${hitlRequestId}`,
          senderUserId: userId,
        });
      });

      return {
        env,
        hitlRequestId,
        publicationId,
        answerSha,
        epoch1ObjId,
        queuedMsgId,
        answerBytes,
      };
    }

    async function claimCheckpointedFileAnswer() {
      const answer = await seedQueuedFileAnswer();
      const { env, queuedMsgId } = answer;
      const now = new Date();
      const [host] = await db
        .select()
        .from(schema.executionHosts)
        .where(eq(schema.executionHosts.id, env.hostId));
      const claimed = await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx as never);
        await tx
          .update(schema.runMessages)
          .set({ delivery: "prompted" })
          .where(eq(schema.runMessages.id, queuedMsgId));
        await tx.insert(schema.executionCommands).values({
          id: randomUUID(),
          runId: env.runId,
          executionHostId: env.hostId,
          executionAssignmentId: env.assignmentId,
          assignmentEpoch: 1,
          kind: "session.prompt",
          state: "accepted",
          acceptedAt: now,
          applicationState: "pending",
          transportState: "acknowledged",
          maxAttempts: 1,
          targetSessionId: env.hostSessionId,
          ownerKind: "scratch_message",
          logicalOperationKey: `scratch_message:message:${queuedMsgId}`,
          requestSchema: "maister.command.request.v1",
          requestSha256: "c".repeat(64),
          ownerRef: {
            version: 1,
            variant: "message",
            runId: env.runId,
            runSessionId: env.sessionId,
            incarnationId: env.incarnationId,
            assignmentId: env.assignmentId,
            assignmentEpoch: 1,
            turnId: queuedMsgId,
            scratchRunId: env.runId,
            messageId: queuedMsgId,
            promptOrdinal: 1,
          },
          payload: { prompt: "Structured Ask answer submitted" },
        });
        await tx.insert(schema.hitlRequests).values({
          id: randomUUID(),
          runId: env.runId,
          stepId: "scratch",
          kind: "permission",
          prompt: "Allow read?",
          schema: { supervisorSessionId: env.hostSessionId },
          response: { optionId: "allow_once" },
          respondedAt: null,
          createdAt: now,
        });
        await tx.insert(schema.scratchCapabilityProfiles).values({
          id: randomUUID(),
          runId: env.runId,
          profileDigest: "a".repeat(64),
          materializedPath: null,
        });
        await tx
          .update(schema.scratchRuns)
          .set({ dialogStatus: "NeedsInput" })
          .where(eq(schema.scratchRuns.runId, env.runId));
        await tx
          .update(schema.runs)
          .set({ status: "NeedsInputIdle", checkpointAt: now })
          .where(eq(schema.runs.id, env.runId));
        await tx
          .update(schema.executionAssignments)
          .set({
            state: "released",
            releasedReason: "checkpointed",
            endedAt: now,
          })
          .where(eq(schema.executionAssignments.id, env.assignmentId));
        await tx
          .update(schema.runSessionIncarnations)
          .set({ state: "checkpointed", endedAt: now })
          .where(eq(schema.runSessionIncarnations.id, env.incarnationId));
        await tx
          .update(schema.runs)
          .set({ status: "Done", endedAt: now })
          .where(eq(schema.runs.status, "Running"));
        return claimScratchIdleResume(tx, env.runId, { host: host! });
      });

      if (claimed.outcome !== "claimed") throw new Error("expected idle claim");
      return {
        ...answer,
        resume: {
          db,
          hosts: env.hosts,
          runId: env.runId,
          assignmentId: claimed.assignmentId,
          observed: claimed.observed,
        },
      };
    }

    it("B12: refuses a checkpointed answer with changed attribution before any transfer or create", async () => {
      const { env, resume, hitlRequestId } =
        await claimCheckpointedFileAnswer();
      await db
        .update(schema.hitlRequests)
        .set({ answerAttribution: null })
        .where(eq(schema.hitlRequests.id, hitlRequestId));
      const priorUploads = env.fake.callsOf("uploadRuntimeObject").length;

      await expect(driveScratchIdleResume(resume)).rejects.toMatchObject({
        details: { reason: "answer_media_delivery_unavailable" },
      });
      expect(env.fake.callsOf("uploadRuntimeObject")).toHaveLength(
        priorUploads,
      );
      expect(env.fake.callsOf("createSession")).toHaveLength(0);
      const [run] = await db
        .select()
        .from(schema.runs)
        .where(eq(schema.runs.id, env.runId));
      expect(run?.status).toBe("NeedsInputIdle");
    });

    it("B12: resumes a permission-checkpointed Structured Ask answer with the accepted file on the replacement epoch", async () => {
      const { env, hitlRequestId, publicationId, answerSha, resume } =
        await claimCheckpointedFileAnswer();
      await driveScratchIdleResume(resume);
      const objectId = scratchAskRebindObjectId({
        runId: env.runId,
        assignmentId: resume.assignmentId,
        assignmentEpoch: 2,
        hitlRequestId,
        publicationId,
        sha256: answerSha,
      });
      await vi.waitFor(() => expect(env.capturedPrompts).toHaveLength(1), {
        timeout: 5000,
      });
      expect(env.capturedPrompts[0]?.contentBlocks).toEqual([
        expect.objectContaining({ type: "text" }),
        expect.objectContaining({ type: "runtime_object", objectId }),
      ]);
      const [capture] = await db
        .select()
        .from(schema.scratchTurnInputCaptures)
        .where(eq(schema.scratchTurnInputCaptures.runId, env.runId));
      expect(capture).toMatchObject({ state: "published", leaseToken: null });
    });

    it("N-B1: cross-epoch queued Structured Ask file answer rebinds, passes freezeScratchPromptIntent/admitFrozenScratchPrompt, and retains its GC hold", async () => {
      const {
        env,
        hitlRequestId,
        publicationId,
        answerSha,
        epoch1ObjId,
        answerBytes,
      } = await seedQueuedFileAnswer();
      const now = new Date();
      // Advance run to assignment epoch 2 with a live epoch-2 session
      const assignment2Id = randomUUID();
      const hostSession2Id = `hs-ask-e2-${randomUUID().slice(0, 8)}`;
      const acpSession2Id = `acp-ask-e2-${randomUUID().slice(0, 8)}`;

      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx as never);
        await tx
          .update(schema.executionAssignments)
          .set({ state: "superseded", endedAt: now })
          .where(eq(schema.executionAssignments.id, env.assignmentId));
        await tx.insert(schema.executionAssignments).values({
          id: assignment2Id,
          runId: env.runId,
          executionHostId: env.hostId,
          epoch: 2,
          state: "active",
          placementReason: "scratch_recover",
          executionWorkspaceId: env.execWorkspaceId,
          createdAt: now,
        });
        await tx
          .update(schema.runs)
          .set({ executionAssignmentId: assignment2Id })
          .where(eq(schema.runs.id, env.runId));
        await tx
          .update(schema.runSessionIncarnations)
          .set({ state: "exited", endedAt: now })
          .where(eq(schema.runSessionIncarnations.id, env.incarnationId));
        await tx
          .update(schema.runSessions)
          .set({
            executionAssignmentId: assignment2Id,
            hostSessionId: hostSession2Id,
            acpSessionId: acpSession2Id,
            updatedAt: now,
          })
          .where(eq(schema.runSessions.id, env.sessionId));
        await tx.insert(schema.runSessionIncarnations).values({
          id: randomUUID(),
          runSessionId: env.sessionId,
          runId: env.runId,
          executionHostId: env.hostId,
          executionAssignmentId: assignment2Id,
          assignmentEpoch: 2,
          hostSessionId: hostSession2Id,
          acpSessionId: acpSession2Id,
          state: "active",
          origin: "native",
          steeringSupported: false,
          createdAt: now,
        });
      });

      env.fake.sessions.set(hostSession2Id, {
        sessionId: hostSession2Id,
        runId: env.runId,
        stepId: "scratch",
        acpSessionId: acpSession2Id,
        executionWorkspaceId: env.execWorkspaceId,
        assignmentId: assignment2Id,
        assignmentEpoch: 2,
        createdByCommandId: randomUUID(),
        status: "live",
        steeringSupported: false,
      });

      const dispatched = await dispatchQueuedScratchMessages(
        db,
        env.runId,
        env.hosts,
      );

      expect(dispatched).toEqual({ dispatched: true });

      const expectedReboundId = scratchAskRebindObjectId({
        runId: env.runId,
        assignmentId: assignment2Id,
        assignmentEpoch: 2,
        hitlRequestId,
        publicationId,
        sha256: answerSha,
      });

      expect(expectedReboundId).not.toBe(epoch1ObjId);

      // Prompt sent to epoch-2 supervisor MUST reference the epoch-2 rebound object
      expect(env.capturedPrompts).toHaveLength(1);
      expect(env.capturedPrompts[0]?.contentBlocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "runtime_object",
            objectId: expectedReboundId,
            mimeType: "text/plain",
          }),
        ]),
      );

      // Recovery path without in-memory reboundObjectIds map MUST durably resolve the same object
      const resolvedForRecovery = await db.transaction((tx) =>
        readScratchQuestionMediaForPrompt(tx, {
          runId: env.runId,
          assignmentId: assignment2Id,
          assignmentEpoch: 2,
          operationId: `scratch-ask:${hitlRequestId}`,
        }),
      );

      expect(resolvedForRecovery).toHaveLength(1);
      expect(resolvedForRecovery[0]).toMatchObject({
        kind: "uploaded_file",
        value: expectedReboundId,
        sha256: answerSha,
        byteSize: answerBytes.byteLength,
      });

      // GC hold MUST remain "referenced_attachment" even after capture is published and session closed
      await db
        .update(schema.runSessionIncarnations)
        .set({ state: "exited", endedAt: new Date() })
        .where(eq(schema.runSessionIncarnations.runId, env.runId));

      const [reboundObj] = await db
        .select()
        .from(schema.executionRuntimeObjects)
        .where(eq(schema.executionRuntimeObjects.id, expectedReboundId));

      expect(reboundObj).toBeDefined();
      expect(await evaluateRuntimeObjectHold(db, reboundObj!)).toBe(
        "referenced_attachment",
      );
    });

    it("N-B2: driveScratchIdleResume refuses changed workspace_input_digest BEFORE epoch rebind uploads or scratch_attachments mutation, and assertWorkspaceEvidenceUnchanged fails closed without preCreateIntent", async () => {
      const env = await seedHostOwnedActiveScratchRun({
        dialogStatus: "NeedsInput",
        workspaceFileRefV1: true,
      });

      const clientEpoch1 = await env.hosts.forRun(env.runId);
      const fileBytes = Buffer.from("idle-resume-evidence-check", "utf8");
      const fileSha = createHash("sha256").update(fileBytes).digest("hex");
      const epoch1ObjId = randomUUID();

      await clientEpoch1.reserveRuntimeObject({
        objectId: epoch1ObjId,
        kind: "attachment",
        logicalName: "spec.txt",
        mimeType: "text/plain",
        sizeBytes: fileBytes.byteLength,
        sha256: fileSha,
        generation: 1,
        retentionClass: "run",
      });
      await clientEpoch1.uploadRuntimeObject({
        objectId: epoch1ObjId,
        generation: 1,
        sha256: fileSha,
        sizeBytes: fileBytes.byteLength,
        bytes: fileBytes,
      });

      const interruptedMsgId = randomUUID();
      const hitlId = randomUUID();
      const now = new Date();

      await db.transaction(async (tx) => {
        await tx
          .update(schema.runs)
          .set({ status: "NeedsInputIdle" })
          .where(eq(schema.runs.id, env.runId));
        await tx
          .update(schema.runSessionIncarnations)
          .set({ state: "checkpointed", endedAt: now })
          .where(eq(schema.runSessionIncarnations.id, env.incarnationId));
        await tx.insert(schema.runMessages).values({
          id: interruptedMsgId,
          runId: env.runId,
          sequence: 1,
          role: "user",
          content: "Inspect the attached spec",
          delivery: "prompted",
          senderUserId: userId,
        });
        await tx.insert(schema.scratchAttachments).values({
          id: randomUUID(),
          runId: env.runId,
          messageId: interruptedMsgId,
          ordinal: 0,
          runtimeObjectId: epoch1ObjId,
          kind: "uploaded_file",
          label: "spec.txt",
          value: epoch1ObjId,
          fileName: "spec.txt",
          mimeType: "text/plain",
          byteSize: fileBytes.byteLength,
          sha256: fileSha,
          storagePath: null,
        });
        await tx.insert(schema.hitlRequests).values({
          id: hitlId,
          runId: env.runId,
          stepId: "scratch",
          kind: "permission",
          prompt: "Allow read?",
          schema: {},
          response: { optionId: "allow_once" },
          respondedAt: now,
          createdAt: now,
        });
        // Mutate workspaces.workspace_input_digest away from immutable pre_create_intent.workspaceInputDigest
        await tx
          .update(schema.workspaces)
          .set({ workspaceInputDigest: "f".repeat(64) })
          .where(eq(schema.workspaces.id, env.workspaceId));
      });

      const [hostRow] = await db
        .select()
        .from(schema.executionHosts)
        .where(eq(schema.executionHosts.id, env.hostId));

      const claimed = await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx as never);

        return claimScratchIdleResume(tx, env.runId, { host: hostRow! });
      });

      expect(claimed.outcome).toBe("claimed");
      if (claimed.outcome !== "claimed")
        throw new Error("expected claim to succeed");

      const uploadsBefore = env.fake.callsOf("uploadRuntimeObject").length;
      const createsBefore = env.fake.callsOf("createSession").length;

      await expect(
        driveScratchIdleResume({
          db,
          hosts: env.hosts,
          runId: env.runId,
          assignmentId: claimed.assignmentId,
          observed: claimed.observed,
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "workspace_input_changed" },
      });

      // ZERO host uploads, ZERO session creates, AND scratch_attachments untouched + NeedsInputIdle rolled back!
      expect(env.fake.callsOf("uploadRuntimeObject")).toHaveLength(
        uploadsBefore,
      );
      expect(env.fake.callsOf("createSession")).toHaveLength(createsBefore);

      const [runAfterNb2] = await db
        .select({ status: schema.runs.status })
        .from(schema.runs)
        .where(eq(schema.runs.id, env.runId));
      const [claimAfterNb2] = await db
        .select({ state: schema.executionAssignments.state })
        .from(schema.executionAssignments)
        .where(eq(schema.executionAssignments.id, claimed.assignmentId));

      expect(runAfterNb2?.status).toBe("NeedsInputIdle");
      expect(claimAfterNb2?.state).toBe("released");

      const [attAfter] = await db
        .select({
          value: schema.scratchAttachments.value,
          runtimeObjectId: schema.scratchAttachments.runtimeObjectId,
        })
        .from(schema.scratchAttachments)
        .where(eq(schema.scratchAttachments.messageId, interruptedMsgId));

      expect(attAfter?.value).toBe(epoch1ObjId);
      expect(attAfter?.runtimeObjectId).toBe(epoch1ObjId);
    });
  });
});
