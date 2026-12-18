import type { Db } from "@/lib/execution-host/db";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  MAX_OBJECT_RESPONSE_BYTES,
  objectDigest,
} from "../../../../runtime/object-integrity";
import { MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY } from "../../../../runtime/object-transfer-windows";
import { WORKSPACE_INPUT_MAX_BYTES } from "../../../../runtime/workspace-input-policy";

import {
  DIALOGUE_MAX_FILE_BYTES,
  DIALOGUE_MAX_FILES,
  DIALOGUE_MAX_MULTIPART_BYTES,
  DIALOGUE_MAX_TOTAL_BYTES,
} from "@/lib/attachments/dialogue-attachments";
import { closeDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { MaisterError } from "@/lib/errors";
import { executionProfileDigest } from "@/lib/execution-host/capability-evidence";
import { placementUploadCapabilityRefusal } from "@/lib/execution-host/project-readiness-predicate";
import {
  MAX_RUNTIME_OBJECT_BYTES,
  publishRuntimeObject,
} from "@/lib/execution-host/runtime-objects";
import { encodeWorkspaceInputCapture } from "@/lib/execution-host/workspace-input-capture";
import { normalizeScratchTurnInputs } from "@/lib/scratch-runs/canonical-input";
import { advancePendingScratchInputPublications } from "@/lib/scratch-runs/input-publication";
import { persistScratchTurnInputCaptureInTx } from "@/lib/scratch-runs/launch-commit";
import {
  assertMediaQuestionAssignment,
  readDataPlaneMediaCapability,
  readMediaQuestionVersion,
} from "@/lib/services/structured-ask-media";
import { questionUploadDraftInput } from "@/lib/services/structured-ask-uploads";
import { generateToken } from "@/lib/tokens/secret";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
} from "@/test-support/fake-execution-host";
import { initRepo } from "@/test-support/git-fixture";
import { startMainPostgresTestDb } from "@/test-support/pg-container";

let testDb: StartedPostgresTestDb;
let db: Db;
let tmpRoot: string;
let repoPath: string;
let projectId: string;
let userId: string;
let runnerRow: ReturnType<typeof testPlatformRunnerRow>;
let fakeHost: ReturnType<typeof createFakeExecutionHost>;
let hosts: Awaited<ReturnType<typeof fakeExecutionHosts>>["hosts"];
let seededHostId: string;

let postScratchHumanAsks: typeof import("@/app/api/v1/ext/scratch/human-asks/route").POST;

vi.mock("@/lib/db/client", () => ({
  getDb: () => db,
  closeDb: async () => {},
}));

describe("T31 — IT-EDGE-SID-02 & IT-SID-12: Shared non-Scratch consumers, capability separation, and unchanged domain limits", () => {
  beforeAll(async () => {
    testDb = await startMainPostgresTestDb({
      databaseName: "scratch_phase6_shared_consumers",
    });
    db = testDb.db as unknown as Db;

    tmpRoot = await mkdtemp(path.join(tmpdir(), "scratch-p6-consumers-"));
    repoPath = await initRepo(path.join(tmpRoot, "repo"));

    userId = randomUUID();
    projectId = randomUUID();
    runnerRow = testPlatformRunnerRow("p6-claude", "claude");

    await db.insert(schema.users).values({
      id: userId,
      email: `consumer-${userId}@test.local`,
      name: "Shared Consumer Tester",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    });
    await db.insert(schema.projects).values({
      id: projectId,
      slug: `p6-cons-${projectId.slice(0, 8)}`,
      name: "Phase 6 Consumer Project",
      repoPath,
      repoUrl: "https://git.example.test/p6/consumers.git",
      mainBranch: "main",
      taskKey: "P6C",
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

    fakeHost = createFakeExecutionHost();
    const seeded = await fakeExecutionHosts(db, { fake: fakeHost });

    hosts = seeded.hosts;
    const [hostRow] = await db.select().from(schema.executionHosts).limit(1);

    seededHostId = hostRow!.id;
    ({ POST: postScratchHumanAsks } =
      await import("@/app/api/v1/ext/scratch/human-asks/route"));
  }, 180_000);

  afterAll(async () => {
    await closeDb();
    await testDb.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  async function seedAssignedRun(capabilities: Record<string, unknown>) {
    const runId = randomUUID();
    const assignmentId = randomUUID();
    const now = new Date();

    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx as never);
      await tx
        .update(schema.executionHosts)
        .set({
          capabilities,
          readiness: "ready",
          lastSeenAt: now,
        })
        .where(eq(schema.executionHosts.id, seededHostId));

      await tx.insert(schema.runs).values({
        id: runId,
        projectId,
        runKind: "flow",
        status: "Running",
        flowVersion: "v1",
        createdByUserId: userId,
      });
      await tx.insert(schema.executionAssignments).values({
        id: assignmentId,
        runId,
        executionHostId: seededHostId,
        epoch: 1,
        state: "active",
        placementReason: "launch",
        createdAt: now,
      });
      await tx
        .update(schema.runs)
        .set({ executionAssignmentId: assignmentId })
        .where(eq(schema.runs.id, runId));
    });

    return { runId, assignmentId };
  }

  it("IT-EDGE-SID-02: separates AI file questions from host-only media and rejects forged Scratch question credentials", async () => {
    const [hostRow] = await db
      .select()
      .from(schema.executionHosts)
      .where(eq(schema.executionHosts.id, seededHostId));
    const nowIso = new Date().toISOString();
    const { runId: flowRunId, assignmentId } = await seedAssignedRun({
      dataPlane: { runtimeObjects: true },
      structuredAskMediaVersion: 2,
      // Intentionally omit structuredAskFileRunners (version-only capability JSON)
      capabilityEvidence: {
        evidenceVersion: 1,
        sourceMode: "direct",
        observedAt: nowIso,
        bootId: hostRow!.lastBootId ?? "boot-edge-02",
        storeId: "store-edge-02",
      },
    });

    // 1. AI file-question consumer MUST be refused on version-only capability JSON
    const aiVersion = await readMediaQuestionVersion(db, assignmentId, {
      adapter: "claude",
      model: "claude-sonnet-4-6",
    });

    expect(aiVersion).toBeUndefined();
    await expect(
      assertMediaQuestionAssignment(db, assignmentId, {
        adapter: "claude",
        model: "claude-sonnet-4-6",
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "structured_ask_version_unavailable" },
    });

    // 2. Host-only data_plane_media (run_attachment:publish, CLI/check Flow v2 bindings) MUST pass
    expect(await readDataPlaneMediaCapability(db, assignmentId)).toBe(true);

    // The DB trigger rejects a scratch_question token bound to a non-Scratch Run.
    const forgedTriggerCred = generateToken();

    await expect(
      db.insert(schema.projectTokens).values({
        id: randomUUID(),
        project_id: projectId,
        bound_run_id: flowRunId,
        owner_user_id: userId,
        name: `forged-trigger-${randomUUID().slice(0, 8)}`,
        token_kind: "project",
        origin_kind: "scratch_question",
        prefix: forgedTriggerCred.prefix,
        token_hash: forgedTriggerCred.hash,
        scopes: ["scratch:question"],
        expires_at: new Date(Date.now() + 3_600_000),
      }),
    ).rejects.toThrow();

    // Regular user-created project tokens must be refused by the scoped route.
    const forgedCred = generateToken();

    await db.insert(schema.projectTokens).values({
      id: randomUUID(),
      project_id: projectId,
      created_by: userId,
      name: `forged-scratch-ask-${randomUUID().slice(0, 8)}`,
      token_kind: "project",
      origin_kind: null,
      prefix: forgedCred.prefix,
      token_hash: forgedCred.hash,
      scopes: ["runs:read"],
      expires_at: new Date(Date.now() + 3_600_000),
    });

    const forgedRes = await postScratchHumanAsks(
      new NextRequest("http://localhost/api/v1/ext/scratch/human-asks", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${forgedCred.secret}`,
        },
        body: JSON.stringify({
          requestKey: "forged-key",
          question: "forged",
          schema: {
            kind: "structured_ask",
            version: 2,
            sections: [
              {
                title: "S",
                questions: [
                  { id: "q1", type: "file", label: "F", required: true },
                ],
              },
            ],
          },
        }),
      }),
    );

    expect(forgedRes.status).toBe(403);
    expect(await forgedRes.json()).toMatchObject({ code: "UNAUTHORIZED" });

    const askPayload = JSON.stringify({
      requestKey: "forged-key-scope",
      question: "forged",
      schema: {
        kind: "structured_ask",
        version: 2,
        sections: [
          {
            title: "S",
            questions: [{ id: "q1", type: "file", label: "F", required: true }],
          },
        ],
      },
    });
    const forgedScratchScopeNullOrigin = generateToken();

    await db.insert(schema.projectTokens).values({
      id: randomUUID(),
      project_id: projectId,
      created_by: userId,
      name: `forged-scratch-scope-${randomUUID().slice(0, 8)}`,
      token_kind: "project",
      origin_kind: null,
      prefix: forgedScratchScopeNullOrigin.prefix,
      token_hash: forgedScratchScopeNullOrigin.hash,
      scopes: ["scratch:question"],
      expires_at: new Date(Date.now() + 3_600_000),
    });

    const forgedNullOriginRes = await postScratchHumanAsks(
      new NextRequest("http://localhost/api/v1/ext/scratch/human-asks", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${forgedScratchScopeNullOrigin.secret}`,
        },
        body: askPayload,
      }),
    );

    expect(forgedNullOriginRes.status).toBe(403);
    expect(await forgedNullOriginRes.json()).toMatchObject({
      code: "UNAUTHORIZED",
    });

    const scratchRunId = randomUUID();

    await db.transaction(async (tx) => {
      await tx.insert(schema.runs).values({
        id: scratchRunId,
        projectId,
        runKind: "scratch",
        status: "Running",
        flowVersion: "scratch",
        createdByUserId: userId,
      });
      await tx.insert(schema.scratchRuns).values({
        runId: scratchRunId,
        projectId,
        name: "Product scratch scope isolation",
        visibility: "private",
        createdByUserId: userId,
        dialogStatus: "Running",
        initialPrompt: "hello",
        launchKey: `lk-${randomUUID()}`,
        launchDigest: "a".repeat(64),
        baseBranch: "main",
        baseCommit: "1".repeat(40),
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
      });
    });

    const forgedProductScratch = generateToken();

    await expect(
      db.insert(schema.projectTokens).values({
        id: randomUUID(),
        project_id: projectId,
        bound_run_id: scratchRunId,
        owner_user_id: userId,
        name: `forged-product-scratch-${randomUUID().slice(0, 8)}`,
        token_kind: "project",
        origin_kind: "product_scratch",
        prefix: forgedProductScratch.prefix,
        token_hash: forgedProductScratch.hash,
        scopes: ["scratch:question"],
        expires_at: new Date(Date.now() + 3_600_000),
      }),
    ).rejects.toThrow();

    const forgedProductScratchHitlScope = generateToken();

    await expect(
      db.insert(schema.projectTokens).values({
        id: randomUUID(),
        project_id: projectId,
        bound_run_id: scratchRunId,
        owner_user_id: userId,
        name: `forged-product-scratch-hitl-${randomUUID().slice(0, 8)}`,
        token_kind: "project",
        origin_kind: "product_scratch",
        prefix: forgedProductScratchHitlScope.prefix,
        token_hash: forgedProductScratchHitlScope.hash,
        scopes: ["hitl:scratch:request"],
        expires_at: new Date(Date.now() + 3_600_000),
      }),
    ).rejects.toThrow();

    const validProductScratch = generateToken();

    await db.insert(schema.projectTokens).values({
      id: randomUUID(),
      project_id: projectId,
      bound_run_id: scratchRunId,
      owner_user_id: userId,
      name: `valid-product-scratch-${randomUUID().slice(0, 8)}`,
      token_kind: "project",
      origin_kind: "product_scratch",
      prefix: validProductScratch.prefix,
      token_hash: validProductScratch.hash,
      scopes: ["product_artifact:publish"],
      expires_at: new Date(Date.now() + 3_600_000),
    });

    const validProductScratchRes = await postScratchHumanAsks(
      new NextRequest("http://localhost/api/v1/ext/scratch/human-asks", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${validProductScratch.secret}`,
        },
        body: askPayload,
      }),
    );

    expect(validProductScratchRes.status).toBe(403);
    expect(await validProductScratchRes.json()).toMatchObject({
      code: "UNAUTHORIZED",
    });

    // Positive control: a legitimate scratch_question token passes the endpoint's
    // authz/scope gate (never returns 401/403).
    const validScratchQuestion = generateToken();

    await db.insert(schema.projectTokens).values({
      id: randomUUID(),
      project_id: projectId,
      bound_run_id: scratchRunId,
      owner_user_id: userId,
      name: `valid-scratch-question-${randomUUID().slice(0, 8)}`,
      token_kind: "project",
      origin_kind: "scratch_question",
      prefix: validScratchQuestion.prefix,
      token_hash: validScratchQuestion.hash,
      scopes: ["hitl:scratch:request"],
      expires_at: new Date(Date.now() + 3_600_000),
    });

    const validScratchQuestionRes = await postScratchHumanAsks(
      new NextRequest("http://localhost/api/v1/ext/scratch/human-asks", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${validScratchQuestion.secret}`,
        },
        body: askPayload,
      }),
    );

    expect(validScratchQuestionRes.status).not.toBe(401);
    expect(validScratchQuestionRes.status).not.toBe(403);
  });

  it("IT-SID-12: verifies >8 MiB workspace asset materialization within 64 MiB total, unchanged Ask/dialogue/workspace domain limits, and refusal after downgrade", async () => {
    const [hostRow] = await db
      .select()
      .from(schema.executionHosts)
      .where(eq(schema.executionHosts.id, seededHostId));
    const nowIso = new Date().toISOString();
    const { runId } = await seedAssignedRun({
      dataPlane: { runtimeObjects: true },
      multiWindowUploadV2: true,
      workspaceFileRefV1: true,
      capabilityEvidence: {
        evidenceVersion: 1,
        sourceMode: "direct",
        observedAt: nowIso,
        bootId: hostRow!.lastBootId ?? "boot-sid-12",
        storeId: "store-sid-12",
      },
    });

    // 1. Large allowed Flow/Agent workspace asset (> 8 MiB, within 64 MiB total) captures & publishes cleanly
    const nineMiB = Buffer.alloc(9 * 1024 * 1024, 0x5a);
    const capture = encodeWorkspaceInputCapture([
      { path: "flow/large-asset.bin", bytes: nineMiB },
    ]);

    expect(capture.files).toHaveLength(1);
    expect(capture.contentDigest).toMatch(/^[a-f0-9]{64}$/);

    const client = await hosts.forRun(runId);
    const published = await publishRuntimeObject({
      client,
      kind: "attachment",
      logicalName: "flow-large-asset.bin",
      mimeType: "application/octet-stream",
      retentionClass: "run",
      bytes: nineMiB,
    });

    expect(published.metadata.sizeBytes).toBe(nineMiB.byteLength);
    expect(published.metadata.sha256).toBe(
      createHash("sha256").update(nineMiB).digest("hex"),
    );
    expect(objectDigest(published.metadata.sha256!)).toMatch(/^sha-256=:/);

    // 64 MiB + 1 workspace total MUST be refused with launch_input_limit
    let captureError: unknown;

    try {
      encodeWorkspaceInputCapture([
        { path: "flow/a.bin", bytes: Buffer.alloc(24 * 1024 * 1024, 1) },
        { path: "flow/b.bin", bytes: Buffer.alloc(24 * 1024 * 1024, 2) },
        { path: "flow/c.bin", bytes: Buffer.alloc(16 * 1024 * 1024 + 1, 3) },
      ]);
    } catch (err) {
      captureError = err;
    }
    expect(captureError).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "launch_input_limit" },
    });

    // 2. Unchanged non-Scratch domain limits hold strictly
    expect(MAX_OBJECT_RESPONSE_BYTES).toBe(8 * 1024 * 1024);
    expect(MAX_RUNTIME_OBJECT_BYTES).toBe(25 * 1024 * 1024);
    expect(WORKSPACE_INPUT_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(DIALOGUE_MAX_FILES).toBe(6);
    expect(DIALOGUE_MAX_FILE_BYTES).toBe(8 * 1024 * 1024);
    expect(DIALOGUE_MAX_TOTAL_BYTES).toBe(24 * 1024 * 1024);
    expect(DIALOGUE_MAX_MULTIPART_BYTES).toBe(24 * 1024 * 1024 + 512 * 1024);

    // Structured Ask draft upload schema enforces unchanged 8 MiB ceiling
    expect(
      questionUploadDraftInput.safeParse({
        intentKey: "ask-8m-ok",
        expectedDraftVersion: 0,
        name: "proof.bin",
        byteSize: 8 * 1024 * 1024,
        sha256: "a".repeat(64),
        declaredMediaType: "application/octet-stream",
      }).success,
    ).toBe(true);
    expect(
      questionUploadDraftInput.safeParse({
        intentKey: "ask-8m-plus-1",
        expectedDraftVersion: 0,
        name: "proof.bin",
        byteSize: 8 * 1024 * 1024 + 1,
        sha256: "a".repeat(64),
        declaredMediaType: "application/octet-stream",
      }).success,
    ).toBe(false);

    // 3. No implicit v2 & clean refusal after outbound host downgrade
    const activeLease = {
      hostId: seededHostId,
      sessionId: randomUUID(),
      generation: 2n,
      credentialGeneration: 1,
      mode: "wss" as const,
      effectiveOperations: [
        "health",
        "capabilities",
        "reserveRuntimeObject",
        "uploadRuntimeObject",
        "openRuntimeObjectContent",
        MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
      ],
      expiresAt: new Date(Date.now() + 60_000),
      gatewayId: "gw-1",
      leaseState: "active" as const,
      observationId: randomUUID(),
      bootId: "boot-out-1",
      storeId: "store-out-1",
    };
    const profileDigest = executionProfileDigest(activeLease);

    const upgradedOutbound = {
      id: seededHostId,
      kind: "outbound" as const,
      readiness: "ready" as const,
      retiredAt: null,
      lastBootId: "boot-out-1",
      capabilities: {
        dataPlane: { runtimeObjects: true },
        multiWindowUploadV2: true,
        workspaceFileRefV1: true,
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "outbound",
          observedAt: nowIso,
          bootId: activeLease.bootId,
          storeId: activeLease.storeId,
          observationId: activeLease.observationId,
          sessionId: activeLease.sessionId,
          deliveryGeneration: activeLease.generation.toString(),
          credentialGeneration: activeLease.credentialGeneration.toString(),
          mode: activeLease.mode,
          effectiveProfileDigest: profileDigest,
        },
      },
    };

    expect(
      placementUploadCapabilityRefusal(upgradedOutbound, activeLease as never, {
        maxUploadBytes: 9 * 1024 * 1024,
        requireWorkspaceFileRef: true,
      }),
    ).toBeNull();

    // After downgrade (multiWindowUploadV2 & workspaceFileRefV1 absent/false):
    // >8 MiB upload and workspace_file_ref are refused, while <=8 MiB data-plane upload still works.
    const downgradedOutbound = {
      ...upgradedOutbound,
      capabilities: {
        ...upgradedOutbound.capabilities,
        multiWindowUploadV2: false,
        workspaceFileRefV1: false,
      },
    };

    expect(
      placementUploadCapabilityRefusal(
        downgradedOutbound,
        activeLease as never,
        {
          maxUploadBytes: 9 * 1024 * 1024,
        },
      ),
    ).toBe("multi_window_upload_unsupported");
    expect(
      placementUploadCapabilityRefusal(
        downgradedOutbound,
        activeLease as never,
        {
          requireWorkspaceFileRef: true,
        },
      ),
    ).toBe("workspace_file_ref_unsupported");
    expect(
      placementUploadCapabilityRefusal(
        downgradedOutbound,
        activeLease as never,
        {
          maxUploadBytes: 8 * 1024 * 1024,
        },
      ),
    ).toBeNull();

    // 4. Downgrade after acceptance preserves the same Run and staged bytes until compatible reconnection
    const scratchRunId = randomUUID();
    const scratchAssignmentId = randomUUID();
    const t0 = new Date();

    const { captureId, uploadedItemIds } = await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx as never);
      await tx.insert(schema.runs).values({
        id: scratchRunId,
        projectId,
        runKind: "scratch",
        status: "Pending",
        flowVersion: "scratch",
        createdByUserId: userId,
      });
      await tx.insert(schema.executionAssignments).values({
        id: scratchAssignmentId,
        runId: scratchRunId,
        executionHostId: seededHostId,
        epoch: 1,
        state: "active",
        placementReason: "launch",
        createdAt: t0,
      });
      await tx
        .update(schema.runs)
        .set({ executionAssignmentId: scratchAssignmentId })
        .where(eq(schema.runs.id, scratchRunId));
      await tx.insert(schema.scratchRuns).values({
        runId: scratchRunId,
        projectId,
        name: "Downgrade Preserve Scratch",
        visibility: "private",
        createdByUserId: userId,
        dialogStatus: "Starting",
        initialPrompt: "verify downgrade preservation",
        baseBranch: "main",
        baseCommit: "2".repeat(40),
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
        preCreateStage: "pending_inputs",
        preCreateDeadlineAt: new Date(t0.getTime() + 600_000),
        createdAt: t0,
        updatedAt: t0,
      });

      return persistScratchTurnInputCaptureInTx(tx, {
        runId: scratchRunId,
        messageId: null,
        turnScopeKey: "launch",
        actorUserId: userId,
        executionAssignmentId: scratchAssignmentId,
        assignmentEpoch: 1,
        workspaceId: null,
        items: normalizeScratchTurnInputs({
          uploadedFiles: [
            {
              fileName: "downgrade-check.bin",
              mimeType: "application/octet-stream",
              byteSize: nineMiB.byteLength,
              bytes: nineMiB,
            },
          ],
        }),
        now: t0,
      });
    });

    if (!captureId) throw new Error("Expected a staged launch capture");
    const [{ itemId }] = uploadedItemIds;

    // Simulate a downgraded peer rejecting >8 MiB during uploadRuntimeObject AFTER
    // reserveRuntimeObject has already persisted a pending runtime object row.
    const upload = vi
      .spyOn(fakeHost.transport, "uploadRuntimeObject")
      .mockRejectedValueOnce(
        new MaisterError(
          "PRECONDITION",
          "Peer does not support multi-window uploads",
          {
            details: { reason: "multi_window_upload_unsupported" },
          },
        ),
      );
    let deferred: boolean;

    try {
      deferred = await advancePendingScratchInputPublications(db, {
        now: t0,
        executionHosts: hosts,
      });
      expect(deferred).toBe(true);
      expect(upload).toHaveBeenCalledOnce();
    } finally {
      upload.mockRestore();
    }

    // Same Run, same assignment, same capture stay preserved in `staged` with bytes intact
    // and the reserved runtime object stays bound (`pending`) for reuse on reconnect.
    const [afterDowngradeRun] = await db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, scratchRunId));
    const [afterDowngradeScratch] = await db
      .select()
      .from(schema.scratchRuns)
      .where(eq(schema.scratchRuns.runId, scratchRunId));
    const [afterDowngradeCap] = await db
      .select()
      .from(schema.scratchTurnInputCaptures)
      .where(eq(schema.scratchTurnInputCaptures.id, captureId));
    const [afterDowngradeItem] = await db
      .select()
      .from(schema.scratchTurnInputItems)
      .where(eq(schema.scratchTurnInputItems.id, itemId));
    const preservedBytes = await db
      .select()
      .from(schema.scratchTurnInputBytes)
      .where(eq(schema.scratchTurnInputBytes.itemId, itemId));

    expect(afterDowngradeRun?.status).toBe("Pending");
    expect(afterDowngradeRun?.executionAssignmentId).toBe(scratchAssignmentId);
    expect(afterDowngradeScratch?.preCreateStage).toBe("pending_inputs");
    expect(afterDowngradeCap?.state).toBe("staged");
    expect(afterDowngradeItem?.runtimeObjectId).toBeTruthy();
    expect(preservedBytes.map(({ sha256 }) => sha256)).toEqual([
      published.metadata.sha256,
    ]);
    const reservedObjectId = afterDowngradeItem!.runtimeObjectId!;

    // Compatible peer reconnects after backoff: the SAME Run reuses the reserved object
    // cleanly, publishes it, and advances to ready_for_create.
    const reconnected = await advancePendingScratchInputPublications(db, {
      now: new Date(afterDowngradeCap!.nextAttemptAt!.getTime() + 1_000),
      executionHosts: hosts,
    });

    expect(reconnected).toBe(true);
    const [afterReconnectScratch] = await db
      .select()
      .from(schema.scratchRuns)
      .where(eq(schema.scratchRuns.runId, scratchRunId));
    const [afterReconnectCap] = await db
      .select()
      .from(schema.scratchTurnInputCaptures)
      .where(eq(schema.scratchTurnInputCaptures.id, captureId));
    const [afterReconnectItem] = await db
      .select()
      .from(schema.scratchTurnInputItems)
      .where(eq(schema.scratchTurnInputItems.id, itemId));
    const [sealedObj] = await db
      .select()
      .from(schema.executionRuntimeObjects)
      .where(eq(schema.executionRuntimeObjects.id, reservedObjectId));
    const retiredBytes = await db
      .select()
      .from(schema.scratchTurnInputBytes)
      .where(eq(schema.scratchTurnInputBytes.itemId, itemId));

    expect(afterReconnectScratch?.preCreateStage).toBe("ready_for_create");
    expect(afterReconnectCap?.state).toBe("published");
    expect(afterReconnectItem?.runtimeObjectId).toBe(reservedObjectId);
    expect(sealedObj?.state).toBe("available");
    expect(retiredBytes).toHaveLength(0);
  });
});
