import type { NextRequest } from "next/server";
import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host";

import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { join } from "node:path";

import { and, asc, eq, sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY } from "../../../../runtime/object-transfer-windows";
import { CAPABILITY_EVIDENCE_VERSION } from "../../../../runtime/structured-ask-capability";

import { POST as postScratchRuns } from "@/app/api/scratch-runs/route";
import { closeDb } from "@/lib/db/client";
import * as publication from "@/lib/scratch-runs/input-publication";
import * as schema from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { MaisterError } from "@/lib/errors";
import { createExecutionHosts } from "@/lib/execution-host";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { executionProfileDigest } from "@/lib/execution-host/project-run-readiness";
import { evaluateRuntimeObjectHold } from "@/lib/execution-host/runtime-object-holds";
import { asExecutionWorkspaceId } from "@/lib/execution-host/types";
import {
  formatScratchLaunchErrorFrame,
  readLaunchStream,
  sanitizeScratchLaunchError,
} from "@/lib/runs/launch-progress";
import { runReconcileSweep } from "@/lib/reconcile";
import {
  applicationLifecycle,
  registerApplicationLifecycle,
} from "@/lib/server-lifecycle";
import {
  abandonScratchTurnInputCapture,
  advancePendingScratchInputPublications,
  publishScratchTurnInputCaptureById,
} from "@/lib/scratch-runs/input-publication";
import { dispatchOwnedScratchCreate } from "@/lib/scratch-runs/owned-create-dispatch";
import { recoverLocalPendingScratchRuns } from "@/lib/scratch-runs/pending-recovery";
import {
  SCRATCH_LAUNCH_REQUEST_LOCK_SEED,
  launchScratchRun,
  launchScratchRunStaged,
} from "@/lib/scratch-runs/service";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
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

const APPLICATION_LIFECYCLE_SYMBOL = Symbol.for(
  "maister.application-lifecycle.v1",
);

function restoreApplicationLifecycle(
  prior: ReturnType<typeof applicationLifecycle>,
): void {
  if (prior) {
    registerApplicationLifecycle(prior);
  } else {
    delete (globalThis as Record<symbol, unknown>)[APPLICATION_LIFECYCLE_SYMBOL];
  }
}

const authState = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/auth", () => ({
  auth: async () =>
    authState.userId ? { user: { id: authState.userId } } : null,
}));

describe("Phase 4 — Durable Scratch Launch Resources (T22–T24)", () => {
  let testDb: StartedPostgresTestDb;
  let db: Db;
  let tmpRoot: string;
  let repoPath: string;
  let worktreesDir: string;
  let runtimeDir: string;
  let userId: string;
  let projectId: string;
  let runnerRow: ReturnType<typeof testPlatformRunnerRow>;
  let fake: FakeExecutionHost;
  let hosts: ExecutionHosts;
  let baseCommit: string;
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
      databaseName: "scratch_phase4_resources",
    });
    process.env.DB_URL = testDb.databaseUrl;
    db = testDb.db as unknown as Db;

    // Match Git's worktree inventory on systems with an aliased temp root.
    tmpRoot = await mkdtemp(
      path.join(await realpath(tmpdir()), "maister-scratch-p4-"),
    );
    repoPath = join(tmpRoot, "repo");
    worktreesDir = join(tmpRoot, "worktrees");
    runtimeDir = join(tmpRoot, "runtime");
    process.env.MAISTER_WORKTREES_ROOT = worktreesDir;
    process.env.MAISTER_RUNTIME_ROOT = runtimeDir;
    process.env.MAISTER_MAX_CONCURRENT_RUNS = "8";

    await initRepo(repoPath);
    await writeFile(join(repoPath, "README.md"), "# Phase 4 Repo\n", "utf8");
    await git(repoPath, "add", "README.md");
    await git(repoPath, "commit", "-m", "initial");
    baseCommit = (await git(repoPath, "rev-parse", "HEAD")).trim();

    userId = randomUUID();
    projectId = randomUUID();
    authState.userId = userId;
    runnerRow = testPlatformRunnerRow("p4-codex", "codex");

    await db.insert(schema.users).values({
      id: userId,
      email: "phase4-scratch@example.test",
      name: "Phase 4 Owner",
      role: "admin",
      accountStatus: "active",
      mustChangePassword: false,
    });
    await db.insert(schema.projects).values({
      id: projectId,
      slug: `p4-proj-${projectId.slice(0, 8)}`,
      name: "Phase 4 Project",
      repoPath,
      taskKey: "P4",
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
    await db
      .insert(schema.platformRuntimeSettings)
      .values({ id: "singleton", defaultRunnerId: runnerRow.id })
      .onConflictDoUpdate({
        target: schema.platformRuntimeSettings.id,
        set: { defaultRunnerId: runnerRow.id },
      });

    fake = createFakeExecutionHost();
    ({ hosts } = await fakeExecutionHosts(db, { fake }));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await db
      .update(schema.projects)
      .set({
        defaultExecutionHostId: null,
        executionHostAutoPlacement: false,
      })
      .where(eq(schema.projects.id, projectId));
    const projRuns = await db
      .select({ id: schema.runs.id })
      .from(schema.runs)
      .where(eq(schema.runs.projectId, projectId));

    for (const r of projRuns) {
      await db.transaction(async (tx) => {
        await tx
          .update(schema.runs)
          .set({ status: "Done", endedAt: new Date() })
          .where(eq(schema.runs.id, r.id));
        await releaseAssignmentForRun(tx, r.id, "test_cleanup");
      });
    }
  });

  afterAll(async () => {
    await closeDb().catch(() => undefined);
    await testDb?.stop();
    if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("IT-SID-09(a) & IT-EDGE-SID-06: commits local launch requestId/launchKey atomically with turn captures, deduplicates concurrent retries, rejects changed content/order with sanitized 409, and cascades cleanly on delete", async () => {
    const requestId = randomUUID();
    const uploadBytes = new TextEncoder().encode(
      "phase4-secret-payload-content",
    );
    const uploadSha = createHash("sha256").update(uploadBytes).digest("hex");

    const buildBody = (overrides: Record<string, unknown> = {}) => ({
      projectId,
      baseBranch: "main",
      runnerId: runnerRow.id,
      reasoningEffort: "high" as const,
      prompt: "Analyze uploaded notes",
      visibility: "private" as const,
      attachments: [
        { kind: "text_note" as const, label: "Context", value: "first-note" },
        { kind: "issue_url" as const, value: "https://issues.example.test/42" },
      ],
      ...overrides,
    });
    const uploadedFiles = [
      {
        fileName: "report.txt",
        mimeType: "text/plain",
        byteSize: uploadBytes.byteLength,
        bytes: uploadBytes,
      },
    ];

    // 1. Concurrent identical launches under the same requestId serialize and commit ONE Run.
    const [first, second] = await Promise.all([
      launchScratchRun(
        {
          body: buildBody({ requestId }),
          uploadedFiles,
          userId,
        },
        { executionHosts: hosts },
      ),
      launchScratchRun(
        {
          body: buildBody({ requestId }),
          uploadedFiles,
          userId,
        },
        { executionHosts: hosts },
      ),
    ]);

    expect(first.runId).toBe(second.runId);

    const [scratchRow] = await db
      .select()
      .from(schema.scratchRuns)
      .where(eq(schema.scratchRuns.runId, first.runId));

    expect(scratchRow?.launchRequestId).toBe(requestId);
    expect(scratchRow?.launchRequestDigest).toMatch(/^[0-9a-f]{64}$/);
    // Strictly isolated from launch_key so ordinary retries NEVER mint product_scratch capability
    expect(scratchRow?.launchKey).toBeNull();
    expect(scratchRow?.launchDigest).toBeNull();

    // Durable turn input capture + ordered items (metadata first, then uploads) persisted
    const [capture] = await db
      .select()
      .from(schema.scratchTurnInputCaptures)
      .where(
        and(
          eq(schema.scratchTurnInputCaptures.runId, first.runId),
          eq(schema.scratchTurnInputCaptures.turnScopeKey, "launch"),
        ),
      );

    expect(capture).toBeDefined();
    expect(capture?.manifestDigest).toMatch(/^[0-9a-f]{64}$/);

    const items = await db
      .select()
      .from(schema.scratchTurnInputItems)
      .where(eq(schema.scratchTurnInputItems.captureId, capture!.id))
      .orderBy(asc(schema.scratchTurnInputItems.ordinal));

    expect(items.map((i) => [i.ordinal, i.kind])).toEqual([
      [0, "text_note"],
      [1, "issue_url"],
      [2, "uploaded_file"],
    ]);
    expect(items[2]?.sha256).toBe(uploadSha);

    // Exercise the multipart parser and its SSE reply against the committed Run.
    vi.stubEnv("AUTH_URL", "http://localhost:3000");
    const form = new FormData();

    form.set("payload", JSON.stringify(buildBody({ requestId })));
    form.append(
      "files",
      new File([uploadBytes], "report.txt", { type: "text/plain" }),
    );
    const response = await postScratchRuns(
      new Request("http://localhost:3000/api/scratch-runs", {
        method: "POST",
        headers: { origin: "http://localhost:3000" },
        body: form,
      }) as NextRequest,
    );

    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const stages: string[] = [];
    const replay = await readLaunchStream<{ runId: string }>(
      response,
      (stage) => stages.push(stage),
    );

    expect(replay.result?.runId).toBe(first.runId);
    expect(stages).toEqual([]);
    const [uploaded] = await db
      .select()
      .from(schema.scratchAttachments)
      .where(
        and(
          eq(schema.scratchAttachments.runId, first.runId),
          eq(schema.scratchAttachments.kind, "uploaded_file"),
        ),
      );

    expect(uploaded).toMatchObject({
      fileName: "report.txt",
      mimeType: "text/plain",
      byteSize: uploadBytes.byteLength,
      storagePath: null,
      value: expect.stringMatching(/^[0-9a-f-]{36}$/),
      runtimeObjectId: items[2]?.runtimeObjectId,
    });

    // 2. Changed content or changed metadata order under the same requestId -> 409 request_id_conflict
    await expect(
      launchScratchRun(
        {
          body: buildBody({
            requestId,
            attachments: [
              {
                kind: "issue_url" as const,
                value: "https://issues.example.test/42",
              },
              {
                kind: "text_note" as const,
                label: "Context",
                value: "first-note",
              },
            ],
          }),
          uploadedFiles,
          userId,
        },
        { executionHosts: hosts },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "request_id_conflict" },
    });

    // 3. Same via HTTP route BEFORE SSE -> JSON 409 with sanitized reason
    const conflictReq = new Request("http://localhost:3000/api/scratch-runs", {
      method: "POST",
      headers: {
        origin: "http://localhost:3000",
        "content-type": "application/json",
      },
      body: JSON.stringify(
        buildBody({
          requestId,
          prompt: "Changed prompt under same requestId",
        }),
      ),
    }) as NextRequest;
    const conflictRes = await postScratchRuns(conflictReq);

    expect(conflictRes.status).toBe(409);
    const conflictJson = (await conflictRes.json()) as {
      code?: string;
      details?: { reason?: string };
    };

    expect(conflictJson).toMatchObject({
      code: "CONFLICT",
      details: { reason: "request_id_conflict" },
    });
    const conflictSerialized = JSON.stringify(conflictJson);

    expect(conflictSerialized).not.toContain(
      "Changed prompt under same requestId",
    );
    expect(conflictSerialized).not.toContain("report.txt");
    expect(conflictSerialized).not.toContain("phase4-secret-payload-content");

    // 4. launchKey + requestId combined -> 400 CONFIG
    const bothReq = new Request("http://localhost:3000/api/scratch-runs", {
      method: "POST",
      headers: {
        origin: "http://localhost:3000",
        "content-type": "application/json",
      },
      body: JSON.stringify(
        buildBody({
          launchKey: randomUUID(),
          requestId: randomUUID(),
        }),
      ),
    }) as NextRequest;
    const bothRes = await postScratchRuns(bothReq);

    expect(bothRes.status).toBe(400);
    await expect(bothRes.json()).resolves.toMatchObject({
      code: "CONFIG",
      details: { reason: "validation_error" },
    });

    // 5. launchKey changed content -> 409 launch_key_conflict
    const launchKey = randomUUID();
    const keyed = await launchScratchRun(
      { body: buildBody({ launchKey }), userId },
      { executionHosts: hosts },
    );

    await expect(
      launchScratchRun(
        {
          body: buildBody({ launchKey, prompt: "Altered keyed prompt" }),
          userId,
        },
        { executionHosts: hosts },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "launch_key_conflict" },
    });

    // 6. Owner deletion cascades cleanly across captures/items/bytes with zero FK failures
    const cascadeRunId = randomUUID();

    await db.transaction(async (tx) => {
      await tx.insert(schema.runs).values({
        id: cascadeRunId,
        runKind: "scratch",
        projectId,
        flowVersion: "scratch",
        flowRevision: "manual",
        status: "Pending",
        createdByUserId: userId,
      });
      await tx.insert(schema.scratchRuns).values({
        runId: cascadeRunId,
        projectId,
        initialPrompt: "cascade test",
        baseBranch: "main",
        baseCommit,
        dialogStatus: "Starting",
        createdByUserId: userId,
      });
      const capId = randomUUID();
      const itemId = randomUUID();

      await tx.insert(schema.scratchTurnInputCaptures).values({
        id: capId,
        runId: cascadeRunId,
        turnScopeKey: "launch",
        actorUserId: userId,
        manifestDigest: "b".repeat(64),
        state: "staged",
        deadlineAt: new Date(Date.now() + 60_000),
      });
      await tx.insert(schema.scratchTurnInputItems).values({
        id: itemId,
        captureId: capId,
        runId: cascadeRunId,
        ordinal: 0,
        kind: "uploaded_file",
        value: "f.txt",
        fileName: "f.txt",
        mimeType: "text/plain",
        byteSize: 3,
        sha256: uploadSha,
        publicationState: "pending",
      });
      await tx.insert(schema.scratchTurnInputBytes).values({
        itemId,
        runId: cascadeRunId,
        bytes: Buffer.from("abc"),
        sha256: uploadSha,
      });
    });
    await db.delete(schema.runs).where(eq(schema.runs.id, cascadeRunId));
    expect(
      await db
        .select()
        .from(schema.scratchTurnInputCaptures)
        .where(eq(schema.scratchTurnInputCaptures.runId, cascadeRunId)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(schema.scratchTurnInputBytes)
        .where(eq(schema.scratchTurnInputBytes.runId, cascadeRunId)),
    ).toEqual([]);

    // 7. Post-SSE conflict discovered under commit lock emits sanitized SSE conflict frame
    const raceRequestId = randomUUID();
    const genA = launchScratchRunStaged(
      {
        body: buildBody({ requestId: raceRequestId, prompt: "winner prompt" }),
        userId,
      },
      { executionHosts: hosts },
    );
    const genB = launchScratchRunStaged(
      {
        body: buildBody({
          requestId: raceRequestId,
          prompt: "conflicting prompt",
        }),
        userId,
      },
      { executionHosts: hosts },
    );
    // Advance both past pre-stream precondition check before either commits
    const stepA = await genA.next();
    const stepB = await genB.next();

    expect(stepA.done).toBe(false);
    expect(stepB.done).toBe(false);
    // Drain A to commit first
    let nextA = await genA.next();

    while (!nextA.done) nextA = await genA.next();
    expect(nextA.value.runId).toBeTruthy();
    // Now B hits the commit lock and must fail with request_id_conflict
    let errB: unknown;

    try {
      let nextB = await genB.next();

      while (!nextB.done) nextB = await genB.next();
    } catch (e) {
      errB = e;
    }
    expect(errB).toMatchObject({
      code: "CONFLICT",
      details: { reason: "request_id_conflict" },
    });
    const sanitizedFrame = formatScratchLaunchErrorFrame(
      sanitizeScratchLaunchError(
        errB as Parameters<typeof sanitizeScratchLaunchError>[0],
      ),
    );
    expect(sanitizedFrame).not.toContain("conflicting prompt");
    const errorStreamRes = new Response(sanitizedFrame, {
      headers: { "content-type": "text/event-stream" },
    });
    const { error: streamedErr } = await readLaunchStream(
      errorStreamRes,
      () => {},
    );
    expect(streamedErr).toMatchObject({
      code: "CONFLICT",
      reason: "request_id_conflict",
    });
    expect(JSON.stringify(streamedErr)).not.toContain("conflicting prompt");
    expect(keyed.runId).toBeTruthy();
  });

  it("IT-SID-09(b): addressed launch commits Pending staged capture/bytes atomically in pending_workspace and filters placement by upload size capability without leaking bytes to losing candidates", async () => {
    const remoteProjectId = randomUUID();

    await db.insert(schema.projects).values({
      id: remoteProjectId,
      slug: `p4-remote-${remoteProjectId.slice(0, 8)}`,
      name: "Phase 4 Remote Project",
      repoPath: `/nonexistent/p4/${remoteProjectId}`,
      repoUrl: "https://git.example.test/team/p4-remote.git",
      taskKey: "P4R",
    });
    await db.insert(schema.projectMembers).values({
      projectId: remoteProjectId,
      userId,
      role: "owner",
    });

    const hostSingleWindow = await seedReadyProjectSupervisor(db, {
      projectId: remoteProjectId,
      adminId: userId,
      runnerId: runnerRow.id,
      slots: 2,
    });
    const hostMultiWindow = await seedReadyProjectSupervisor(db, {
      projectId: remoteProjectId,
      adminId: userId,
      runnerId: runnerRow.id,
      slots: 2,
    });

    // Configure hostMultiWindow with negotiated multiWindowUploadV2 + matching evidence,
    // and hostSingleWindow with matching fresh evidence (without multiWindowUploadV2)
    // so > 8 MiB upload refuses with multi_window_upload_unsupported and Auto skips it.
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx as never);
      const lease1 = await readActiveDeliveryLease(tx, hostSingleWindow.hostId);
      const [enrollment1] = await tx
        .select()
        .from(schema.executionHostEnrollments)
        .where(
          eq(schema.executionHostEnrollments.hostId, hostSingleWindow.hostId),
        );

      await tx
        .update(schema.executionHosts)
        .set({
          capabilities: {
            runtimeObjects: true,
            dataPlane: { runtimeObjects: true },
            multiWindowUploadV2: false,
            capabilityEvidence: {
              evidenceVersion: CAPABILITY_EVIDENCE_VERSION,
              sourceMode: "outbound",
              bootId: hostSingleWindow.bootId,
              storeId: enrollment1?.storeId ?? null,
              observationId: hostSingleWindow.observationId,
              deliveryGeneration: lease1!.generation.toString(),
              credentialGeneration: lease1!.credentialGeneration.toString(),
              sessionId: lease1!.sessionId,
              mode: lease1!.mode,
              effectiveProfileDigest: executionProfileDigest(lease1!),
              observedAt: new Date().toISOString(),
            },
          },
        })
        .where(eq(schema.executionHosts.id, hostSingleWindow.hostId));
      const lease2 = await readActiveDeliveryLease(tx, hostMultiWindow.hostId);
      const [enrollment2] = await tx
        .select()
        .from(schema.executionHostEnrollments)
        .where(
          eq(schema.executionHostEnrollments.hostId, hostMultiWindow.hostId),
        );
      const nextOps = [
        ...new Set([
          ...(lease2?.effectiveOperations ?? []),
          MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
        ]),
      ];

      await tx
        .update(schema.executionHostDelivery)
        .set({ effectiveOperations: nextOps })
        .where(eq(schema.executionHostDelivery.hostId, hostMultiWindow.hostId));
      const updatedLease2 = await readActiveDeliveryLease(
        tx,
        hostMultiWindow.hostId,
      );
      const nextProfileDigest = executionProfileDigest(updatedLease2!);

      await tx
        .update(schema.executionHostProjectReadiness)
        .set({ effectiveProfileDigest: nextProfileDigest })
        .where(
          and(
            eq(
              schema.executionHostProjectReadiness.hostId,
              hostMultiWindow.hostId,
            ),
            eq(schema.executionHostProjectReadiness.projectId, remoteProjectId),
          ),
        );
      await tx
        .update(schema.executionHosts)
        .set({
          capabilities: {
            multiWindowUploadV2: true,
            capabilityEvidence: {
              evidenceVersion: CAPABILITY_EVIDENCE_VERSION,
              sourceMode: "outbound",
              bootId: hostMultiWindow.bootId,
              storeId: enrollment2?.storeId ?? null,
              observationId: hostMultiWindow.observationId,
              deliveryGeneration: updatedLease2!.generation.toString(),
              credentialGeneration:
                updatedLease2!.credentialGeneration.toString(),
              sessionId: updatedLease2!.sessionId,
              mode: updatedLease2!.mode,
              effectiveProfileDigest: nextProfileDigest,
              observedAt: new Date().toISOString(),
            },
          },
        })
        .where(eq(schema.executionHosts.id, hostMultiWindow.hostId));
    });

    const observedHosts: string[] = [];
    let placementReserveCalls = 0;
    let placementUploadCalls = 0;
    const outboundFakeTransport = {
      ...hosts.transport,
      reserveRuntimeObject: async (...args: Parameters<typeof hosts.transport.reserveRuntimeObject>) => {
        placementReserveCalls += 1;

        return hosts.transport.reserveRuntimeObject(...args);
      },
      uploadRuntimeObject: async (...args: Parameters<typeof hosts.transport.uploadRuntimeObject>) => {
        placementUploadCalls += 1;

        return hosts.transport.uploadRuntimeObject(...args);
      },
      observeWorkspaceRevision: async (hostKey: string) => {
        observedHosts.push(hostKey);

        return baseCommit;
      },
    };
    const transportOverrides = createExecutionHosts({
      db,
      transport: outboundFakeTransport,
    });
    const priorLifecycle = applicationLifecycle();

    registerApplicationLifecycle({
      outboundExecutionHostTransport: () => outboundFakeTransport,
      quiesce: () => {},
      drain: async () => {},
    } as never);

    try {
      const bigBytes = new Uint8Array(8 * 1024 * 1024 + 17);

      bigBytes.fill(0x41);
      const bigSha = createHash("sha256").update(bigBytes).digest("hex");
      const reqId = randomUUID();

      // Pinned to single-window host for > 8 MiB upload -> refused before acceptance!
      await expect(
        launchScratchRun(
          {
            body: {
              projectId: remoteProjectId,
              baseBranch: "main",
              runnerId: runnerRow.id,
              reasoningEffort: "high",
              prompt: "Inspect large file",
              placement: {
                kind: "pinned",
                executionHostId: hostSingleWindow.hostId,
              },
              attachments: [],
            },
            uploadedFiles: [
              {
                fileName: "large.bin",
                mimeType: "application/octet-stream",
                byteSize: bigBytes.byteLength,
                bytes: bigBytes,
              },
            ],
            userId,
          },
          { executionHosts: transportOverrides },
        ),
      ).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "multi_window_upload_unsupported" },
      });

      // Auto placement picks hostMultiWindow and commits durable staged capture + bytes atomically!
      const launched = await launchScratchRun(
        {
          body: {
            projectId: remoteProjectId,
            baseBranch: "main",
            runnerId: runnerRow.id,
            reasoningEffort: "high",
            prompt: "Inspect large file on multi-window host",
            requestId: reqId,
            placement: { kind: "anyEligible" },
            attachments: [{ kind: "text_note", value: "keep-order" }],
          },
          uploadedFiles: [
            {
              fileName: "large.bin",
              mimeType: "application/octet-stream",
              byteSize: bigBytes.byteLength,
              bytes: bigBytes,
            },
          ],
          userId,
        },
        { executionHosts: transportOverrides },
      );

      expect(launched.status.runStatus).toBe("Pending");
      expect(launched.status.dialogStatus).toBe("Starting");
      expect(placementReserveCalls).toBe(0);
      expect(placementUploadCalls).toBe(0);
      expect(observedHosts).not.toContain(hostSingleWindow.hostKey);

      // Selected assignment belongs to hostMultiWindow; losing host never saw any upload bytes
      const [assignment] = await db
        .select()
        .from(schema.executionAssignments)
        .where(eq(schema.executionAssignments.runId, launched.runId));

      expect(assignment?.executionHostId).toBe(hostMultiWindow.hostId);

      // Staged capture, items, and bytes are durably persisted inside launch commit
      const [capture] = await db
        .select()
        .from(schema.scratchTurnInputCaptures)
        .where(
          and(
            eq(schema.scratchTurnInputCaptures.runId, launched.runId),
            eq(schema.scratchTurnInputCaptures.turnScopeKey, "launch"),
          ),
        );

      expect(capture?.state).toBe("staged");

      const items = await db
        .select()
        .from(schema.scratchTurnInputItems)
        .where(eq(schema.scratchTurnInputItems.captureId, capture!.id))
        .orderBy(asc(schema.scratchTurnInputItems.ordinal));

      expect(items.map((i) => [i.ordinal, i.kind, i.publicationState])).toEqual(
        [
          [0, "text_note", "verified"],
          [1, "uploaded_file", "pending"],
        ],
      );

      const [stagedBytes] = await db
        .select()
        .from(schema.scratchTurnInputBytes)
        .where(eq(schema.scratchTurnInputBytes.itemId, items[1]!.id));

      expect(stagedBytes?.sha256).toBe(bigSha);
      expect(stagedBytes?.bytes.byteLength).toBe(bigBytes.byteLength);

      // Identical replay on addressed launch returns the same Pending Run
      const replayed = await launchScratchRun(
        {
          body: {
            projectId: remoteProjectId,
            baseBranch: "main",
            runnerId: runnerRow.id,
            reasoningEffort: "high",
            prompt: "Inspect large file on multi-window host",
            requestId: reqId,
            placement: { kind: "anyEligible" },
            attachments: [{ kind: "text_note", value: "keep-order" }],
          },
          uploadedFiles: [
            {
              fileName: "large.bin",
              mimeType: "application/octet-stream",
              byteSize: bigBytes.byteLength,
              bytes: bigBytes,
            },
          ],
          userId,
        },
        { executionHosts: transportOverrides },
      );

      expect(replayed.runId).toBe(launched.runId);

      // preCreateIntent binds turnInputManifestDigest separately from setupDigest and enters pending_workspace
      const [sr] = await db
        .select({
          preCreateStage: schema.scratchRuns.preCreateStage,
          preCreateIntent: schema.scratchRuns.preCreateIntent,
        })
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, launched.runId));
      const intentObj = sr?.preCreateIntent as Record<string, unknown> | null;

      expect(sr?.preCreateStage).toBe("pending_workspace");
      expect(intentObj?.turnInputManifestDigest).toBe(capture!.manifestDigest);
      expect(intentObj?.setupDigest).not.toBe(capture!.manifestDigest);
    } finally {
      restoreApplicationLifecycle(priorLifecycle);
      const remRuns = await db
        .select({ id: schema.runs.id })
        .from(schema.runs)
        .where(eq(schema.runs.projectId, remoteProjectId));

      for (const r of remRuns) {
        await db.transaction(async (tx) => {
          await tx
            .update(schema.runs)
            .set({ status: "Done", endedAt: new Date() })
            .where(eq(schema.runs.id, r.id));
          await releaseAssignmentForRun(tx, r.id, "test_cleanup");
        });
      }
    }
  });

  it("IT-SID-09(c): closes upload publication crash windows on outbound transport without getRuntimeObject and protects provisional objects from retention GC", async () => {
    const remoteProjectId = randomUUID();

    await db.insert(schema.projects).values({
      id: remoteProjectId,
      slug: `p4-pub-${remoteProjectId.slice(0, 8)}`,
      name: "Phase 4 Publication Project",
      repoPath: `/nonexistent/p4-pub/${remoteProjectId}`,
      repoUrl: "https://git.example.test/team/p4-pub.git",
      taskKey: "P4P",
    });
    await db.insert(schema.projectMembers).values({
      projectId: remoteProjectId,
      userId,
      role: "owner",
    });
    const outboundHost = await seedReadyProjectSupervisor(db, {
      projectId: remoteProjectId,
      adminId: userId,
      runnerId: runnerRow.id,
      slots: 2,
    });

    let getRuntimeObjectCalls = 0;
    const [outboundHostRow] = await db
      .select({ hostKey: schema.executionHosts.hostKey })
      .from(schema.executionHosts)
      .where(eq(schema.executionHosts.id, outboundHost.hostId))
      .limit(1);
    const outboundFake = createFakeExecutionHost({
      hostKey: outboundHostRow!.hostKey,
    });
    let revokedWindowRefused = false;
    const outboundNoGetTransport = {
      ...outboundFake.transport,
      uploadRuntimeObject: async (
        input: Parameters<typeof outboundFake.transport.uploadRuntimeObject>[0],
      ) => {
        if (input.readWindow && !revokedWindowRefused) {
          await db
            .update(schema.users)
            .set({ accountStatus: "disabled" })
            .where(eq(schema.users.id, userId));
          try {
            await expect(input.readWindow(0, 1)).rejects.toMatchObject({
              code: "UNAUTHORIZED",
            });
            revokedWindowRefused = true;
          } finally {
            await db
              .update(schema.users)
              .set({ accountStatus: "active" })
              .where(eq(schema.users.id, userId));
          }
        }

        return outboundFake.transport.uploadRuntimeObject(input);
      },
      observeWorkspaceRevision: async () => baseCommit,
      getRuntimeObject: async () => {
        getRuntimeObjectCalls += 1;
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "The enrolled execution host transport cannot deliver getRuntimeObject",
          { details: { reason: "execution_host_operation_unavailable" } },
        );
      },
    };
    const outboundHosts = createExecutionHosts({
      db,
      transport: outboundNoGetTransport,
    });
    const priorLifecycle = applicationLifecycle();

    registerApplicationLifecycle({
      outboundExecutionHostTransport: () => outboundNoGetTransport,
      quiesce: () => {},
      drain: async () => {},
    } as never);

    try {
      const file1Bytes = new TextEncoder().encode("first-upload-content-xyz");
      const file2Bytes = new TextEncoder().encode("second-upload-content-999");

      const launched = await launchScratchRun(
        {
          body: {
            projectId: remoteProjectId,
            baseBranch: "main",
            runnerId: runnerRow.id,
            reasoningEffort: "high",
            prompt: "Process both uploaded files",
            placement: { kind: "pinned", executionHostId: outboundHost.hostId },
            attachments: [{ kind: "text_note", value: "header-note" }],
          },
          uploadedFiles: [
            {
              fileName: "alpha.txt",
              mimeType: "text/plain",
              byteSize: file1Bytes.byteLength,
              bytes: file1Bytes,
            },
            {
              fileName: "beta.bin",
              mimeType: "application/octet-stream",
              byteSize: file2Bytes.byteLength,
              bytes: file2Bytes,
            },
          ],
          userId,
        },
        { executionHosts: outboundHosts },
      );

      // Simulate workspace prepare + materialize completion moving pre_create_stage -> pending_inputs
      await db
        .update(schema.scratchRuns)
        .set({ preCreateStage: "pending_inputs", updatedAt: new Date() })
        .where(eq(schema.scratchRuns.runId, launched.runId));

      const [capture] = await db
        .select()
        .from(schema.scratchTurnInputCaptures)
        .where(
          and(
            eq(schema.scratchTurnInputCaptures.runId, launched.runId),
            eq(schema.scratchTurnInputCaptures.turnScopeKey, "launch"),
          ),
        );

      expect(capture?.state).toBe("staged");

      // Revoke the actor between claim and reserve.
      try {
        await expect(
          publishScratchTurnInputCaptureById(db, capture!.id, {
            executionHosts: outboundHosts,
            onBeforeReserve: async () => {
              await db
                .update(schema.users)
                .set({ accountStatus: "disabled" })
                .where(eq(schema.users.id, userId));
            },
          }),
        ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
        expect(outboundFake.callsOf("reserveRuntimeObject")).toHaveLength(0);
      } finally {
        await db
          .update(schema.users)
          .set({ accountStatus: "active" })
          .where(eq(schema.users.id, userId));
      }

      // Bytes must still exist intact; zero scratch_attachments uploaded rows
      expect(
        await db
          .select()
          .from(schema.scratchTurnInputBytes)
          .where(eq(schema.scratchTurnInputBytes.runId, launched.runId)),
      ).toHaveLength(2);

      // Expire lease after simulated worker crash before reserve so next attempt can claim
      await db
        .update(schema.scratchTurnInputCaptures)
        .set({
          leaseExpiresAt: new Date(Date.now() - 1000),
          nextAttemptAt: new Date(Date.now() - 1000),
        })
        .where(eq(schema.scratchTurnInputCaptures.id, capture!.id));

      // An expired publisher cannot commit or delete objects that recovery will reuse.
      await expect(
        publishScratchTurnInputCaptureById(db, capture!.id, {
          executionHosts: outboundHosts,
          onAfterUploadBeforeLink: async () => {
            await db
              .update(schema.scratchTurnInputCaptures)
              .set({ leaseExpiresAt: new Date(Date.now() - 1_000) })
              .where(eq(schema.scratchTurnInputCaptures.id, capture!.id));
          },
        }),
      ).resolves.toMatchObject({ outcome: "skipped", reason: "commit_fenced" });
      expect(outboundFake.callsOf("deleteRuntimeObject")).toHaveLength(0);

      expect(revokedWindowRefused).toBe(true);

      // Provisional runtime_object_id is recorded on scratch_turn_input_items AND held by evaluateRuntimeObjectHold!
      const itemsAfterCrash2 = await db
        .select()
        .from(schema.scratchTurnInputItems)
        .where(eq(schema.scratchTurnInputItems.captureId, capture!.id))
        .orderBy(asc(schema.scratchTurnInputItems.ordinal));
      const uploadedItems = itemsAfterCrash2.filter(
        (i) => i.kind === "uploaded_file",
      );

      expect(uploadedItems).toHaveLength(2);
      expect(uploadedItems[0]?.runtimeObjectId).toBeTruthy();
      expect(uploadedItems[1]?.runtimeObjectId).toBeTruthy();

      const [provisionalObj] = await db
        .select()
        .from(schema.executionRuntimeObjects)
        .where(
          eq(
            schema.executionRuntimeObjects.id,
            uploadedItems[0]!.runtimeObjectId!,
          ),
        );

      expect(provisionalObj).toBeDefined();
      const holdReason = await db.transaction((tx) =>
        evaluateRuntimeObjectHold(tx, provisionalObj!),
      );

      expect(holdReason).toBe("referenced_attachment");

      // Bytes STILL exist because link+publish never committed
      expect(
        await db
          .select()
          .from(schema.scratchTurnInputBytes)
          .where(eq(schema.scratchTurnInputBytes.runId, launched.runId)),
      ).toHaveLength(2);

      // Expire lease so recovery worker reclaims and finishes cleanly
      await db
        .update(schema.scratchTurnInputCaptures)
        .set({
          leaseExpiresAt: new Date(Date.now() - 1000),
          nextAttemptAt: new Date(Date.now() - 1000),
        })
        .where(eq(schema.scratchTurnInputCaptures.id, capture!.id));

      const uploadCountBeforeRecovery = outboundFake.callsOf(
        "uploadRuntimeObject",
      ).length;

      // Hold the first worker after its claim. Its late transient failure must
      // not roll back a successful takeover or schedule another upload.
      let successorPublished = false;
      const staleWorkerProgress = await advancePendingScratchInputPublications(
        db,
        {
          executionHosts: {
            ...outboundHosts,
            async forAssignment() {
              await db
                .update(schema.scratchTurnInputCaptures)
                .set({ leaseExpiresAt: new Date(Date.now() - 1000) })
                .where(eq(schema.scratchTurnInputCaptures.id, capture!.id));
              successorPublished = await advancePendingScratchInputPublications(
                db,
                {
                  executionHosts: outboundHosts,
                },
              );
              throw new MaisterError(
                "EXECUTOR_UNAVAILABLE",
                "Delayed host response",
              );
            },
          },
        },
      );

      expect(successorPublished).toBe(true);
      expect(staleWorkerProgress).toBe(false);

      // Zero calls to unsupported outbound getRuntimeObject AND zero duplicate uploads!
      expect(getRuntimeObjectCalls).toBe(0);
      expect(outboundFake.callsOf("uploadRuntimeObject").length).toBe(
        uploadCountBeforeRecovery,
      );

      // Ordered scratch_attachments created once (ordinal 0 metadata, 1 alpha.txt, 2 beta.bin)
      const attachments = await db
        .select()
        .from(schema.scratchAttachments)
        .where(eq(schema.scratchAttachments.runId, launched.runId))
        .orderBy(asc(schema.scratchAttachments.ordinal));

      expect(
        attachments.map((a) => [a.ordinal, a.kind, a.fileName, a.storagePath]),
      ).toEqual([
        [0, "text_note", null, null],
        [1, "uploaded_file", "alpha.txt", null],
        [2, "uploaded_file", "beta.bin", null],
      ]);
      expect(attachments[1]?.runtimeObjectId).toBe(
        uploadedItems[0]!.runtimeObjectId,
      );
      expect(attachments[2]?.runtimeObjectId).toBe(
        uploadedItems[1]!.runtimeObjectId,
      );

      // Transient bytea staging deleted atomically, capture published, pre_create_stage = ready_for_create
      expect(
        await db
          .select()
          .from(schema.scratchTurnInputBytes)
          .where(eq(schema.scratchTurnInputBytes.runId, launched.runId)),
      ).toEqual([]);
      const [finalCapture] = await db
        .select()
        .from(schema.scratchTurnInputCaptures)
        .where(eq(schema.scratchTurnInputCaptures.id, capture!.id));

      expect(finalCapture?.state).toBe("published");
      const [finalScratch] = await db
        .select({ preCreateStage: schema.scratchRuns.preCreateStage })
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, launched.runId));

      expect(finalScratch?.preCreateStage).toBe("ready_for_create");

      // Also verify abandonment releases provisional GC holds and deletes staging bytes
      const abortedLaunch = await launchScratchRun(
        {
          body: {
            projectId: remoteProjectId,
            baseBranch: "main",
            runnerId: runnerRow.id,
            reasoningEffort: "high",
            prompt: "Launch to abandon mid-publication",
            placement: { kind: "pinned", executionHostId: outboundHost.hostId },
            attachments: [],
          },
          uploadedFiles: [
            {
              fileName: "discarded.txt",
              mimeType: "text/plain",
              byteSize: file1Bytes.byteLength,
              bytes: file1Bytes,
            },
          ],
          userId,
        },
        { executionHosts: outboundHosts },
      );

      await db
        .update(schema.scratchRuns)
        .set({ preCreateStage: "pending_inputs", updatedAt: new Date() })
        .where(eq(schema.scratchRuns.runId, abortedLaunch.runId));
      const [abortedCapture] = await db
        .select()
        .from(schema.scratchTurnInputCaptures)
        .where(
          and(
            eq(schema.scratchTurnInputCaptures.runId, abortedLaunch.runId),
            eq(schema.scratchTurnInputCaptures.turnScopeKey, "launch"),
          ),
        );

      await expect(
        publishScratchTurnInputCaptureById(db, abortedCapture!.id, {
          executionHosts: outboundHosts,
          onAfterUploadBeforeLink: async () => {
            throw new Error("crash before link on aborted launch");
          },
        }),
      ).rejects.toThrow("crash before link on aborted launch");

      const [abortedItem] = await db
        .select()
        .from(schema.scratchTurnInputItems)
        .where(eq(schema.scratchTurnInputItems.captureId, abortedCapture!.id));
      const [abortedObj] = await db
        .select()
        .from(schema.executionRuntimeObjects)
        .where(
          eq(schema.executionRuntimeObjects.id, abortedItem!.runtimeObjectId!),
        );

      expect(
        await db.transaction((tx) =>
          evaluateRuntimeObjectHold(tx, abortedObj!),
        ),
      ).toBe("referenced_attachment");

      // A sweep that read an expired deadline must not abandon an active publisher's bytes.
      const sweepTime = new Date(Date.now() + 60_000);
      await db
        .update(schema.scratchTurnInputCaptures)
        .set({
          deadlineAt: new Date(sweepTime.getTime() - 10_000),
          leaseExpiresAt: new Date(sweepTime.getTime() + 60_000),
        })
        .where(eq(schema.scratchTurnInputCaptures.id, abortedCapture!.id));
      const skippedByActiveLease = await abandonScratchTurnInputCapture(
        db,
        abortedCapture!.id,
        "blocked",
        "transfer_interrupted",
        {
          executionHosts: outboundHosts,
          onlyIfExpired: true,
          expiredBefore: sweepTime,
        },
      );
      expect(skippedByActiveLease).toBe(false);
      expect(
        await db
          .select()
          .from(schema.scratchTurnInputBytes)
          .where(eq(schema.scratchTurnInputBytes.runId, abortedLaunch.runId)),
      ).toHaveLength(1);
      await db
        .update(schema.scratchTurnInputCaptures)
        .set({ leaseExpiresAt: new Date(Date.now() - 1000) })
        .where(eq(schema.scratchTurnInputCaptures.id, abortedCapture!.id));
      const deletesBeforeAbandon = outboundFake.callsOf(
        "deleteRuntimeObject",
      ).length;
      const abandoned = await abandonScratchTurnInputCapture(
        db,
        abortedCapture!.id,
        "abandoned",
        "cancelled",
        { executionHosts: outboundHosts },
      );

      expect(abandoned).toBe(true);
      expect(
        await db
          .select()
          .from(schema.scratchTurnInputBytes)
          .where(eq(schema.scratchTurnInputBytes.runId, abortedLaunch.runId)),
      ).toEqual([]);
      // Re-fetch runtime object row and verify provisional hold is released + host delete invoked
      const [abortedObjAfter] = await db
        .select()
        .from(schema.executionRuntimeObjects)
        .where(
          eq(schema.executionRuntimeObjects.id, abortedItem!.runtimeObjectId!),
        );

      expect(
        await db.transaction((tx) =>
          evaluateRuntimeObjectHold(tx, abortedObjAfter!),
        ),
      ).toBeNull();
      const deleteCallsAfter = outboundFake
        .callsOf("deleteRuntimeObject")
        .slice(deletesBeforeAbandon);

      expect(
        deleteCallsAfter.some(
          (c) => c.args?.[0] === abortedItem!.runtimeObjectId,
        ),
      ).toBe(true);
    } finally {
      restoreApplicationLifecycle(priorLifecycle);
      const remRuns = await db
        .select({ id: schema.runs.id })
        .from(schema.runs)
        .where(eq(schema.runs.projectId, remoteProjectId));

      for (const r of remRuns) {
        await db.transaction(async (tx) => {
          await tx
            .update(schema.runs)
            .set({ status: "Done", endedAt: new Date() })
            .where(eq(schema.runs.id, r.id));
          await releaseAssignmentForRun(tx, r.id, "test_cleanup");
        });
      }
    }
  });

  it("hands delayed publication lost-response failure to the local recovery owner and delivers the uploaded turn", async () => {
    const original = publication.publishScratchTurnInputCaptureById;
    const takeover = vi
      .spyOn(publication, "publishScratchTurnInputCaptureById")
      .mockImplementationOnce(async (...args) => {
        const successor = await original(...args);
        expect(successor.outcome).toBe("published");
        throw new Error("late upload failure");
      });
    try {
      const launch = await launchScratchRun(
        {
          body: {
            projectId,
            baseBranch: "main",
            runnerId: runnerRow.id,
            reasoningEffort: "high",
            prompt: "Inspect this attachment",
            attachments: [],
          },
          userId,
          uploadedFiles: [
            {
              fileName: "turn.txt",
              mimeType: "text/plain",
              byteSize: 4,
              bytes: Buffer.from("turn"),
            },
          ],
        },
        { executionHosts: hosts },
      );

      expect(takeover).toHaveBeenCalledTimes(1);
      expect(launch.status).toMatchObject({
        runStatus: "Running",
        dialogStatus: "Starting",
      });
      expect(
        await db
          .select()
          .from(schema.executionCommands)
          .where(
            and(
              eq(schema.executionCommands.runId, launch.runId),
              eq(schema.executionCommands.kind, "session.create"),
            ),
          ),
      ).toHaveLength(0);

      const promptsBeforeRecovery = fake.callsOf("sendPrompt").length;
      const recoveredCount = await recoverLocalPendingScratchRuns(db, {
        executionHosts: hosts,
      });

      expect(recoveredCount).toBe(1);

      const [owner] = await db
        .select()
        .from(schema.executionAssignments)
        .where(eq(schema.executionAssignments.runId, launch.runId));

      expect(owner.state).toBe("active");
      expect(
        await db
          .select()
          .from(schema.executionCommands)
          .where(
            and(
              eq(schema.executionCommands.runId, launch.runId),
              eq(schema.executionCommands.kind, "session.create"),
            ),
          ),
      ).toHaveLength(1);

      await vi.waitFor(async () => {
        const [sr] = await db
          .select({ dialogStatus: schema.scratchRuns.dialogStatus })
          .from(schema.scratchRuns)
          .where(eq(schema.scratchRuns.runId, launch.runId));

        expect(sr?.dialogStatus).toBe("WaitingForUser");
      });

      const recoveredPrompt = fake
        .callsOf("sendPrompt")
        .slice(promptsBeforeRecovery)
        .find((c) => c.envelope?.fence.runId === launch.runId);
      const blocks = (
        recoveredPrompt?.envelope?.payload as {
          contentBlocks?: Array<{ type: string; name?: string }>;
        }
      )?.contentBlocks;

      expect(blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "runtime_object", name: "turn.txt" }),
        ]),
      );
    } finally {
      takeover.mockRestore();
    }
  });

  function localUploadLaunch(requestId: string, signal?: AbortSignal) {
    const bytes = new TextEncoder().encode("local-crash-recovery-bytes");

    return launchScratchRunStaged(
      {
        body: {
          projectId,
          requestId,
          baseBranch: "main",
          runnerId: runnerRow.id,
          reasoningEffort: "high",
          prompt: "Inspect recovered local upload",
          attachments: [{ kind: "text_note", value: "Original context" }],
        },
        uploadedFiles: [
          {
            fileName: "recovered.txt",
            mimeType: "text/plain",
            byteSize: bytes.byteLength,
            bytes,
          },
        ],
        userId,
      },
      { executionHosts: hosts, signal },
    );
  }

  async function pauseCommittedLocalLaunch() {
    const generator = localUploadLaunch(randomUUID());

    let step = await generator.next();

    while (!step.done) {
      if (step.value.stage === "spawning" && step.value.runId)
        return { runId: step.value.runId, generator };
      step = await generator.next();
    }
    throw new Error("Local launch did not commit before session creation");
  }

  async function expireLocalLaunch(runId: string) {
    const past = new Date(Date.now() - 1000);

    await db
      .update(schema.scratchRuns)
      .set({
        preCreateLeaseExpiresAt: past,
        preCreateNextAttemptAt: past,
      })
      .where(eq(schema.scratchRuns.runId, runId));
  }

  it("IT-SID-09(d): leaves a live foreground launch alone, then recovers the real committed intent without waiting for turn completion", async () => {
    const { runId, generator } = await pauseCommittedLocalLaunch();
    const creates = fake.callsOf("createSession").length;
    const prompts = fake.callsOf("sendPrompt").length;

    // The ordinary missing-session grace expires before the foreground lease.
    const pastGrace = new Date(Date.now() + 95_000);

    const sweep = await runReconcileSweep({
      db,
      executionHosts: hosts,
      now: () => pastGrace,
    });

    expect(sweep.crashed).toBe(0);
    expect(
      await advancePendingScratchInputPublications(db, {
        executionHosts: hosts,
      }),
    ).toBe(false);
    expect(
      await recoverLocalPendingScratchRuns(db, { executionHosts: hosts }),
    ).toBe(0);
    expect(fake.callsOf("createSession")).toHaveLength(creates);

    await expireLocalLaunch(runId);
    const upload = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const detach = fake.onCall("uploadRuntimeObject", async () => {
      upload.resolve();
      await release.promise;
    });
    const published = advancePendingScratchInputPublications(db, {
      executionHosts: hosts,
    });

    try {
      await Promise.race([
        upload.promise,
        published.then(() => {
          throw new Error("Worker did not claim the upload");
        }),
      ]);
      // The interrupted foreground resumes after the worker acquires the
      // publication lease. It must yield without publishing or settling.
      await expect(generator.next()).resolves.toMatchObject({
        done: true,
        value: {
          runId,
          status: { dialogStatus: "Starting", runStatus: "Running" },
        },
      });
      expect(fake.callsOf("createSession")).toHaveLength(creates);
    } finally {
      detach();
      release.resolve();
    }
    await expect(published).resolves.toBe(true);

    const gate = Promise.withResolvers<void>();
    const remove = fake.onCall("sendPrompt", () => gate.promise);

    try {
      const recovered = recoverLocalPendingScratchRuns(db, {
        executionHosts: hosts,
      });
      let settled = false;

      void recovered.then(() => {
        settled = true;
      });
      await vi.waitFor(
        () => expect(fake.callsOf("sendPrompt")).toHaveLength(prompts + 1),
        { timeout: 5000 },
      );
      await vi.waitFor(() => expect(settled).toBe(true));
      expect(await recovered).toBe(1);
      expect(fake.callsOf("createSession")).toHaveLength(creates + 1);
      const [attachment] = await db
        .select()
        .from(schema.scratchAttachments)
        .where(
          and(
            eq(schema.scratchAttachments.runId, runId),
            eq(schema.scratchAttachments.kind, "uploaded_file"),
          ),
        );

      expect(attachment?.ordinal).toBe(1);
      expect(attachment?.runtimeObjectId).toBeTruthy();
      expect(
        fake.callsOf("sendPrompt").at(-1)?.envelope?.payload,
      ).toMatchObject({
        prompt: expect.stringContaining("Inspect recovered local upload"),
        contentBlocks: expect.arrayContaining([
          expect.objectContaining({
            type: "runtime_object",
            objectId: attachment?.runtimeObjectId,
          }),
        ]),
      });
    } finally {
      remove();
      gate.resolve();
    }
    await vi.waitFor(
      async () => {
        const [row] = await db
          .select()
          .from(schema.scratchRuns)
          .where(eq(schema.scratchRuns.runId, runId));

        expect(row?.dialogStatus).toBe("WaitingForUser");
      },
      { timeout: 5000 },
    );
  });

  it.each(["blocked", "abandoned", "missing", "unlinked", "changed"] as const)(
    "IT-SID-09(d): refuses a %s launch capture without creating a session or sending a partial prompt",
    async (failure) => {
      const { runId } = await pauseCommittedLocalLaunch();
      const creates = fake.callsOf("createSession").length;
      const prompts = fake.callsOf("sendPrompt").length;
      const [capture] = await db
        .select()
        .from(schema.scratchTurnInputCaptures)
        .where(eq(schema.scratchTurnInputCaptures.runId, runId));

      await expireLocalLaunch(runId);
      if (failure === "missing") {
        await db
          .delete(schema.scratchTurnInputCaptures)
          .where(eq(schema.scratchTurnInputCaptures.runId, runId));
      } else if (failure === "blocked" || failure === "abandoned") {
        await abandonScratchTurnInputCapture(
          db,
          capture!.id,
          failure,
          "transfer_interrupted",
          { executionHosts: hosts },
        );
      } else {
        await advancePendingScratchInputPublications(db, {
          executionHosts: hosts,
        });
        if (failure === "unlinked") {
          await db
            .delete(schema.scratchAttachments)
            .where(
              and(
                eq(schema.scratchAttachments.runId, runId),
                eq(schema.scratchAttachments.kind, "uploaded_file"),
              ),
            );
        } else {
          await db
            .update(schema.scratchTurnInputItems)
            .set({ value: "different context" })
            .where(
              and(
                eq(schema.scratchTurnInputItems.runId, runId),
                eq(schema.scratchTurnInputItems.kind, "text_note"),
              ),
            );
        }
      }
      await recoverLocalPendingScratchRuns(db, { executionHosts: hosts });
      expect(fake.callsOf("createSession")).toHaveLength(creates);
      expect(fake.callsOf("sendPrompt")).toHaveLength(prompts);
      const [row] = await db
        .select()
        .from(schema.runs)
        .where(eq(schema.runs.id, runId));

      expect(row?.status).toBe("Failed");
      const [scratchRow] = await db
        .select({ dialogStatus: schema.scratchRuns.dialogStatus })
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, runId));

      expect(scratchRow?.dialogStatus).toBe("Crashed");
      const [assignment] = await db
        .select()
        .from(schema.executionAssignments)
        .where(eq(schema.executionAssignments.runId, runId));

      expect(assignment?.state).toBe("released");
    },
  );

  it("IT-SID-09(pre-commit-abort): rolls back cancellation while waiting for the launch receipt lock and cleans up worktree, branch, and DB state", async () => {
    const worktreesBefore = (await git(repoPath, "worktree", "list", "--porcelain")).trim();
    const branchesBefore = (await git(repoPath, "branch", "--list")).trim();
    const requestId = randomUUID();
    const controller = new AbortController();
    const generator = localUploadLaunch(requestId, controller.signal);
    let step = await generator.next();

    while (!step.done && step.value.stage !== "materializing")
      step = await generator.next();
    expect(step.done).toBe(false);
    let pending!: ReturnType<typeof generator.next>;

    await db.transaction(async (tx) => {
      const key = JSON.stringify([projectId, userId, requestId]);

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, ${SCRATCH_LAUNCH_REQUEST_LOCK_SEED}))`,
      );
      pending = generator.next();
      await vi.waitFor(
        async () => {
          const result = await tx.execute(
            sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
          );

          expect(result.rows).toHaveLength(1);
        },
        { timeout: 5000 },
      );
      controller.abort();
    });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(
      await db
        .select()
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.launchRequestId, requestId)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(schema.scratchTurnInputCaptures)
        .where(eq(schema.scratchTurnInputCaptures.requestId, requestId)),
    ).toEqual([]);
    expect((await git(repoPath, "worktree", "list", "--porcelain")).trim()).toBe(
      worktreesBefore,
    );
    expect((await git(repoPath, "branch", "--list")).trim()).toBe(
      branchesBefore,
    );
  });

  it("IT-SID-10(b-local): validates idle local files against their original workspace and repository roots without sending a turn", async () => {
    const prompts = fake.callsOf("sendPrompt").length;
    const launch = await launchScratchRun(
      {
        body: {
          projectId,
          baseBranch: "main",
          runnerId: runnerRow.id,
          reasoningEffort: "high",
          prompt: "",
          attachments: [
            { kind: "file_path", value: "README.md" },
            { kind: "file_path", value: path.join(repoPath, "README.md") },
          ],
        },
        userId,
      },
      { executionHosts: hosts },
    );

    expect(launch.status.dialogStatus).toBe("WaitingForUser");
    expect(fake.callsOf("sendPrompt")).toHaveLength(prompts);
    expect(
      fake.callsOf("createSession").at(-1)?.envelope?.payload,
    ).toMatchObject({
      validateWorkspaceFiles: [
        "README.md",
        { root: "repo", relativePath: "README.md" },
      ],
    });
  });

  it("IT-SID-10(b-remote): carries remote-only workspace_file_ref with worktreePath: null, enforces workspaceFileRefV1 capability, rejects invalid paths cleanly, and validates path-only idle metadata without prompting", async () => {
    const remoteProjectId = randomUUID();

    await db.insert(schema.projects).values({
      id: remoteProjectId,
      slug: `p4-wfr-${remoteProjectId.slice(0, 8)}`,
      name: "Phase 4 Remote FileRef Project",
      repoPath: `/nonexistent/p4-wfr/${remoteProjectId}`,
      repoUrl: "https://git.example.test/team/p4-wfr.git",
      taskKey: "WFR",
    });
    await db.insert(schema.projectMembers).values({
      projectId: remoteProjectId,
      userId,
      role: "owner",
    });

    const hostLegacy = await seedReadyProjectSupervisor(db, {
      projectId: remoteProjectId,
      adminId: userId,
      runnerId: runnerRow.id,
      slots: 2,
    });
    const hostModern = await seedReadyProjectSupervisor(db, {
      projectId: remoteProjectId,
      adminId: userId,
      runnerId: runnerRow.id,
      slots: 2,
    });

    // Enable workspaceFileRefV1 on hostModern only; stamp fresh evidence on hostLegacy without workspaceFileRefV1
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx as never);
      const legacyLease = await readActiveDeliveryLease(tx, hostLegacy.hostId);
      const [legacyEnrollment] = await tx
        .select()
        .from(schema.executionHostEnrollments)
        .where(eq(schema.executionHostEnrollments.hostId, hostLegacy.hostId));

      await tx
        .update(schema.executionHosts)
        .set({
          capabilities: {
            runtimeObjects: true,
            dataPlane: { runtimeObjects: true },
            workspaceFileRefV1: false,
            capabilityEvidence: {
              evidenceVersion: CAPABILITY_EVIDENCE_VERSION,
              sourceMode: "outbound",
              bootId: hostLegacy.bootId,
              storeId: legacyEnrollment?.storeId ?? null,
              observationId: hostLegacy.observationId,
              deliveryGeneration: legacyLease!.generation.toString(),
              credentialGeneration:
                legacyLease!.credentialGeneration.toString(),
              sessionId: legacyLease!.sessionId,
              mode: legacyLease!.mode,
              effectiveProfileDigest: executionProfileDigest(legacyLease!),
              observedAt: new Date().toISOString(),
            },
          },
        })
        .where(eq(schema.executionHosts.id, hostLegacy.hostId));
      const lease = await readActiveDeliveryLease(tx, hostModern.hostId);
      const [enrollment] = await tx
        .select()
        .from(schema.executionHostEnrollments)
        .where(eq(schema.executionHostEnrollments.hostId, hostModern.hostId));
      const profileDigest = executionProfileDigest(lease!);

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
            workspaceFileRefV1: true,
            capabilityEvidence: {
              evidenceVersion: CAPABILITY_EVIDENCE_VERSION,
              sourceMode: "outbound",
              bootId: hostModern.bootId,
              storeId: enrollment?.storeId ?? null,
              observationId: hostModern.observationId,
              deliveryGeneration: lease!.generation.toString(),
              credentialGeneration: lease!.credentialGeneration.toString(),
              sessionId: lease!.sessionId,
              mode: lease!.mode,
              effectiveProfileDigest: profileDigest,
              observedAt: new Date().toISOString(),
            },
          },
        })
        .where(eq(schema.executionHosts.id, hostModern.hostId));
    });

    const [modernHostRow] = await db
      .select({ hostKey: schema.executionHosts.hostKey })
      .from(schema.executionHosts)
      .where(eq(schema.executionHosts.id, hostModern.hostId));
    const modernLease = await readActiveDeliveryLease(db, hostModern.hostId);
    const modernFake = createFakeExecutionHost({
      hostKey: modernHostRow!.hostKey,
      bootId: hostModern.bootId,
    });
    await attachFakeCanonicalEventSink(db, modernFake, hostModern.hostId, {
      delivery: modernLease!,
    });
    const capturedBlocks: unknown[][] = [];

    modernFake.setPromptBehavior(async (ctx) => {
      if (ctx.envelope.payload.contentBlocks) {
        capturedBlocks.push(ctx.envelope.payload.contentBlocks);
      }

      return { stopReason: "end_turn", meta: null };
    });
    const modernTransport = {
      ...modernFake.transport,
      observeWorkspaceRevision: async () => baseCommit,
    };
    const modernHosts = createExecutionHosts({
      db,
      transport: modernTransport,
    });
    const priorLifecycle = applicationLifecycle();

    registerApplicationLifecycle({
      outboundExecutionHostTransport: () => modernTransport,
      quiesce: () => {},
      drain: async () => {},
    } as never);

    try {
      // 1. Host lacking workspaceFileRefV1 refuses file_path before acceptance
      await expect(
        launchScratchRun(
          {
            body: {
              projectId: remoteProjectId,
              baseBranch: "main",
              runnerId: runnerRow.id,
              reasoningEffort: "high",
              prompt: "Read remote file",
              placement: { kind: "pinned", executionHostId: hostLegacy.hostId },
              attachments: [
                {
                  kind: "file_path",
                  value: "remote-only/spec.md",
                  label: "spec.md",
                },
              ],
            },
            userId,
          },
          { executionHosts: modernHosts },
        ),
      ).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "workspace_file_ref_unsupported" },
      });

      // 2. Invalid file_path rejected cleanly with sanitized invalid_file_reference (zero raw path leak)
      for (const bad of [
        "/etc/passwd",
        "../secret/leak.txt",
        ".git/config",
        "file:///etc/shadow",
      ]) {
        let caught: unknown;

        try {
          await launchScratchRun(
            {
              body: {
                projectId: remoteProjectId,
                baseBranch: "main",
                runnerId: runnerRow.id,
                reasoningEffort: "high",
                prompt: "Bad path",
                placement: {
                  kind: "pinned",
                  executionHostId: hostModern.hostId,
                },
                attachments: [{ kind: "file_path", value: bad }],
              },
              userId,
            },
            { executionHosts: modernHosts },
          );
        } catch (err) {
          caught = err;
        }
        expect(caught).toMatchObject({
          code: "PRECONDITION",
          details: { reason: "invalid_file_reference" },
        });
        expect((caught as Error).message).not.toContain(bad);
      }

      // 3. Valid remote-only file_path + upload on hostModern commits with worktreePath: null
      const uploadBytes = new TextEncoder().encode("remote-companion-upload");
      const launched = await launchScratchRun(
        {
          body: {
            projectId: remoteProjectId,
            baseBranch: "main",
            runnerId: runnerRow.id,
            reasoningEffort: "high",
            prompt: "Review remote-only spec and uploaded notes",
            placement: { kind: "pinned", executionHostId: hostModern.hostId },
            attachments: [
              {
                kind: "file_path",
                value: "remote-only/spec.md",
                label: "spec.md",
              },
            ],
          },
          uploadedFiles: [
            {
              fileName: "notes.txt",
              mimeType: "text/plain",
              byteSize: uploadBytes.byteLength,
              bytes: uploadBytes,
            },
          ],
          userId,
        },
        { executionHosts: modernHosts },
      );

      const [wsRow] = await db
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.runId, launched.runId));

      expect(wsRow?.ownershipKind).toBe("host_owned");
      expect(wsRow?.worktreePath).toBeNull();

      // Simulate workspace ready + publish staged inputs -> verify workspace_file_ref & runtime_object blocks emitted in order
      const execWsId = asExecutionWorkspaceId(`ws_${randomUUID().replace(/-/g, "")}`);
      modernFake.workspaces.set(execWsId, {
        executionWorkspaceId: execWsId,
        runId: launched.runId,
        projectSlug: `p4-wfr-${remoteProjectId.slice(0, 8)}`,
        kind: "git_worktree",
        adoptedAt: new Date().toISOString(),
        releasedAt: null,
        path: `/remote-host-only/ws/${launched.runId}`,
      });

      await db.transaction(async (tx) => {
        await tx
          .update(schema.workspaces)
          .set({
            executionWorkspaceId: execWsId,
            workspaceMaterializationGeneration: 1,
          })
          .where(eq(schema.workspaces.id, wsRow!.id));
        await tx
          .update(schema.executionAssignments)
          .set({
            executionWorkspaceId: execWsId,
            workspaceAdoptedAt: new Date(),
          })
          .where(eq(schema.executionAssignments.runId, launched.runId));
        await tx
          .update(schema.scratchRuns)
          .set({ preCreateStage: "pending_inputs", updatedAt: new Date() })
          .where(eq(schema.scratchRuns.runId, launched.runId));
      });

      const [cap] = await db
        .select()
        .from(schema.scratchTurnInputCaptures)
        .where(
          and(
            eq(schema.scratchTurnInputCaptures.runId, launched.runId),
            eq(schema.scratchTurnInputCaptures.turnScopeKey, "launch"),
          ),
        );
      const pub = await publishScratchTurnInputCaptureById(db, cap!.id, {
        executionHosts: modernHosts,
      });

      expect(pub.outcome).toBe("published");

      const leaseToken = randomUUID();

      await db.transaction(async (tx) => {
        await tx
          .update(schema.runs)
          .set({ status: "Running", resumeStartedAt: new Date() })
          .where(eq(schema.runs.id, launched.runId));
        await tx
          .update(schema.scratchRuns)
          .set({
            preCreateStage: "claimed_for_create",
            preCreateLeaseToken: leaseToken,
            preCreateLeaseExpiresAt: new Date(Date.now() + 60_000),
          })
          .where(eq(schema.scratchRuns.runId, launched.runId));
      });

      const dispatched = await dispatchOwnedScratchCreate(launched.runId, {
        db,
        leaseToken,
        executionHosts: modernHosts,
      });

      expect(dispatched.outcome).toBe("dispatched");
      expect(capturedBlocks).toHaveLength(1);
      expect(capturedBlocks[0]).toEqual([
        expect.objectContaining({ type: "text" }),
        {
          type: "workspace_file_ref",
          relativePath: "remote-only/spec.md",
          ordinal: 0,
          name: "spec.md",
        },
        expect.objectContaining({
          type: "runtime_object",
          name: "notes.txt",
          mimeType: "text/plain",
        }),
      ]);

      // 4. Path-only idle metadata launch (prompt: "", file_path only, 0 uploads)
      // validates on owner and enters WaitingForUser WITHOUT prompting ACP!
      const idleLaunch = await launchScratchRun(
        {
          body: {
            projectId: remoteProjectId,
            baseBranch: "main",
            runnerId: runnerRow.id,
            reasoningEffort: "high",
            prompt: "",
            placement: { kind: "pinned", executionHostId: hostModern.hostId },
            attachments: [
              {
                kind: "file_path",
                value: "remote-only/spec.md",
                label: "spec.md",
              },
            ],
          },
          userId,
        },
        { executionHosts: modernHosts },
      );

      const idleWsId = asExecutionWorkspaceId(`ws_${randomUUID().replace(/-/g, "")}`);
      modernFake.workspaces.set(idleWsId, {
        executionWorkspaceId: idleWsId,
        runId: idleLaunch.runId,
        projectSlug: `p4-wfr-${remoteProjectId.slice(0, 8)}`,
        kind: "git_worktree",
        adoptedAt: new Date().toISOString(),
        releasedAt: null,
        path: `/remote-host-only/ws/${idleLaunch.runId}`,
      });
      const idleLease = randomUUID();

      await db.transaction(async (tx) => {
        await tx
          .update(schema.workspaces)
          .set({
            executionWorkspaceId: idleWsId,
            workspaceMaterializationGeneration: 1,
          })
          .where(eq(schema.workspaces.runId, idleLaunch.runId));
        await tx
          .update(schema.executionAssignments)
          .set({
            executionWorkspaceId: idleWsId,
            workspaceAdoptedAt: new Date(),
          })
          .where(eq(schema.executionAssignments.runId, idleLaunch.runId));
        await tx
          .update(schema.runs)
          .set({ status: "Running", resumeStartedAt: new Date() })
          .where(eq(schema.runs.id, idleLaunch.runId));
        await tx
          .update(schema.scratchRuns)
          .set({
            preCreateStage: "claimed_for_create",
            preCreateLeaseToken: idleLease,
            preCreateLeaseExpiresAt: new Date(Date.now() + 60_000),
          })
          .where(eq(schema.scratchRuns.runId, idleLaunch.runId));
      });

      const promptsBeforeIdle = modernFake.callsOf("sendPrompt").length;
      const idleDispatched = await dispatchOwnedScratchCreate(
        idleLaunch.runId,
        {
          db,
          leaseToken: idleLease,
          executionHosts: modernHosts,
        },
      );

      expect(idleDispatched).toMatchObject({
        outcome: "dispatched",
        prompted: false,
      });
      expect(
        modernFake.callsOf("createSession").at(-1)?.envelope?.payload,
      ).toMatchObject({
        executionWorkspaceId: idleWsId,
        validateWorkspaceFiles: ["remote-only/spec.md"],
      });
      expect(modernFake.callsOf("sendPrompt").length).toBe(promptsBeforeIdle);
      const [idleScratch] = await db
        .select({ dialogStatus: schema.scratchRuns.dialogStatus })
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, idleLaunch.runId));

      expect(idleScratch?.dialogStatus).toBe("WaitingForUser");
    } finally {
      restoreApplicationLifecycle(priorLifecycle);
      const remRuns = await db
        .select({ id: schema.runs.id })
        .from(schema.runs)
        .where(eq(schema.runs.projectId, remoteProjectId));

      for (const r of remRuns) {
        await db.transaction(async (tx) => {
          await tx
            .update(schema.runs)
            .set({ status: "Done", endedAt: new Date() })
            .where(eq(schema.runs.id, r.id));
          await releaseAssignmentForRun(tx, r.id, "test_cleanup");
        });
      }
    }
  });
});
