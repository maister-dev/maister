import type { LoggerOptions } from "pino";
import type { ExecutionHostTransport } from "@/lib/execution-host";
import type { Db } from "@/lib/execution-host/db";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { and, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import sharp from "sharp";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { CAPABILITY_EVIDENCE_VERSION } from "../../../../runtime/structured-ask-capability";

import { closeDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { MaisterError } from "@/lib/errors";
import { advancePendingScratchInputPublications } from "@/lib/scratch-runs/input-publication";
import {
  authorizeRuntimeObjectActor,
  authorizeRuntimeObjectContentActor,
} from "@/lib/execution-host/runtime-object-access";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { executionProfileDigest } from "@/lib/execution-host/project-run-readiness";
import { getRuntimeObjectForRun } from "@/lib/execution-host/runtime-objects";
import {
  applicationLifecycle,
  registerApplicationLifecycle,
} from "@/lib/server-lifecycle";
import { scratchUploadLogicalName } from "@/lib/scratch-runs/attachments";
import { readScratchTranscript } from "@/lib/scratch-runs/message-page";
import { stopScratchWorkbench } from "@/lib/scratch-runs/service";
import { startTaskLaunchWorker } from "@/lib/tasks/launch-worker";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
} from "@/test-support/fake-execution-host";
import { git, initRepo } from "@/test-support/git-fixture";
import { startMainPostgresTestDb } from "@/test-support/pg-container";
import { seedReadyProjectSupervisor } from "@/test-support/retained-outbound-host";

const state = vi.hoisted(() => ({
  userId: "",
  logLines: [] as string[],
}));

vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: state.userId } }),
}));
vi.mock("@/lib/db/client", () => ({
  getDb: () => db,
  closeDb: async () => {},
}));
vi.mock("pino", async (load) => {
  const original = await load<typeof import("pino")>();
  const pino = original.default;
  const capture = (options: LoggerOptions = {}) =>
    pino(
      { ...options, level: "debug" },
      { write: (line: string) => state.logLines.push(line) },
    );

  return { ...original, default: Object.assign(capture, pino) };
});

let testDb: StartedPostgresTestDb;
let db: Db;
let tmpRoot: string;
let repoPath: string;
let baseCommit: string;
let projectId: string;
let authorId: string;
let teammateId: string;
let adminId: string;
let runnerRow: ReturnType<typeof testPlatformRunnerRow>;
let fakeHost: ReturnType<typeof createFakeExecutionHost>;
let localHostId: string;
let hosts: Awaited<ReturnType<typeof fakeExecutionHosts>>["hosts"];
const outboundTransports = new Map<string, ExecutionHostTransport>();
let priorLifecycle: ReturnType<typeof applicationLifecycle>;
let tinyPng: Buffer;

let scratchRouteErrorResponse: typeof import("@/app/api/scratch-runs/scratch-route-error").scratchRouteErrorResponse;
let postScratchRuns: typeof import("@/app/api/scratch-runs/route").POST;
let getScratchDetail: typeof import("@/app/api/scratch-runs/[runId]/route").GET;
let postScratchMessages: typeof import("@/app/api/scratch-runs/[runId]/messages/route").POST;
let getScratchPreview: typeof import("@/app/api/scratch-runs/[runId]/attachments/[attachmentId]/preview/route").GET;
let getRuntimeObjectContent: typeof import("@/app/api/runs/[runId]/runtime-objects/[objectId]/content/route").GET;
let getRunStream: typeof import("@/app/api/runs/[runId]/stream/route").GET;
let formatScratchLaunchErrorFrame: typeof import("@/lib/runs/launch-progress").formatScratchLaunchErrorFrame;
let sanitizeScratchLaunchError: typeof import("@/lib/runs/launch-progress").sanitizeScratchLaunchError;

const CANARY_FILENAME = "canary-secret-report-94821.txt";
const CANARY_PATH = "secrets/canary-folder-7731/keys.env";
const CANARY_PROMPT = "CANARY_PROMPT_SNIPPET_X91827";
const CANARY_BODY = "CANARY_FILE_BODY_P44812";
const CANARY_SHA256 = createHash("sha256").update(CANARY_BODY).digest("hex");
const CANARY_URI = "https://canary-host-8821.internal.test/v1/secret";
const ALL_CANARIES = [
  CANARY_FILENAME,
  CANARY_PATH,
  CANARY_PROMPT,
  CANARY_BODY,
  CANARY_SHA256,
  CANARY_URI,
];

function assertNoCanary(surface: string, text: string): void {
  for (const canary of ALL_CANARIES) {
    expect(text, `Canary ${canary} leaked on ${surface}`).not.toContain(canary);
  }
}

describe("T30 — IT-EDGE-SID-10: Privacy canaries, provisional object concealment & authorization boundaries", () => {
  beforeAll(async () => {
    tinyPng = await sharp({
      create: {
        width: 8,
        height: 8,
        channels: 4,
        background: { r: 12, g: 140, b: 220, alpha: 1 },
      },
    })
      .png()
      .toBuffer();

    testDb = await startMainPostgresTestDb({
      databaseName: "scratch_phase6_security",
    });
    db = testDb.db as unknown as Db;

    tmpRoot = await mkdtemp(path.join(tmpdir(), "scratch-p6-sec-"));
    repoPath = await initRepo(path.join(tmpRoot, "repo"));
    baseCommit = await git(repoPath, "rev-parse", "HEAD");

    authorId = randomUUID();
    teammateId = randomUUID();
    adminId = randomUUID();
    projectId = randomUUID();
    runnerRow = testPlatformRunnerRow("p6-codex", "codex");

    await db.insert(schema.users).values([
      {
        id: authorId,
        email: `author-${authorId}@test.local`,
        name: "Scratch Author",
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      },
      {
        id: teammateId,
        email: `teammate-${teammateId}@test.local`,
        name: "Project Teammate",
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      },
      {
        id: adminId,
        email: `admin-${adminId}@test.local`,
        name: "Global Admin",
        role: "admin",
        accountStatus: "active",
        mustChangePassword: false,
      },
    ]);
    await db.insert(schema.projects).values({
      id: projectId,
      slug: `p6-sec-${projectId.slice(0, 8)}`,
      name: "Phase 6 Security Project",
      repoPath,
      repoUrl: "https://git.example.test/p6/sec.git",
      mainBranch: "main",
      taskKey: "P6S",
    });
    await db.insert(schema.projectMembers).values([
      { projectId, userId: authorId, role: "owner" },
      { projectId, userId: teammateId, role: "member" },
    ]);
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

    fakeHost = createFakeExecutionHost();
    const seededHosts = await fakeExecutionHosts(db, { fake: fakeHost });

    hosts = seededHosts.hosts;
    localHostId = seededHosts.host.id;
    priorLifecycle = applicationLifecycle();
    registerApplicationLifecycle({
      quiesce: () => {},
      drain: async () => {},
      outboundExecutionHostTransport: (targetHostId) => {
        const transport = outboundTransports.get(targetHostId);

        if (!transport) {
          throw new Error(
            `Unexpected outbound host transport: ${targetHostId}`,
          );
        }

        return transport;
      },
      openExecutionHostObject: async (_hostId, objectId, options) =>
        fakeHost.transport.openRuntimeObjectContent(objectId, options),
    });

    ({ scratchRouteErrorResponse } =
      await import("@/app/api/scratch-runs/scratch-route-error"));
    ({ POST: postScratchRuns } = await import("@/app/api/scratch-runs/route"));
    ({ GET: getScratchDetail } =
      await import("@/app/api/scratch-runs/[runId]/route"));
    ({ POST: postScratchMessages } =
      await import("@/app/api/scratch-runs/[runId]/messages/route"));
    ({ GET: getScratchPreview } =
      await import("@/app/api/scratch-runs/[runId]/attachments/[attachmentId]/preview/route"));
    ({ GET: getRuntimeObjectContent } =
      await import("@/app/api/runs/[runId]/runtime-objects/[objectId]/content/route"));
    ({ GET: getRunStream } =
      await import("@/app/api/runs/[runId]/stream/route"));
    ({ formatScratchLaunchErrorFrame, sanitizeScratchLaunchError } =
      await import("@/lib/runs/launch-progress"));
  }, 180_000);

  beforeEach(() => {
    state.userId = authorId;
    state.logLines.length = 0;
  });

  afterAll(async () => {
    if (priorLifecycle) registerApplicationLifecycle(priorLifecycle);
    await closeDb();
    await testDb.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  async function seedScratchWithObjects(
    visibility: "private" | "project",
    payload = tinyPng,
  ) {
    const [hostRow] = await db.select().from(schema.executionHosts).limit(1);
    const runId = randomUUID();
    const assignmentId = randomUUID();
    const workspaceId = randomUUID();
    const messageId = randomUUID();
    const committedAttId = randomUUID();
    const pathAttId = randomUUID();
    const now = new Date();

    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx as never);
      await tx.insert(schema.runs).values({
        id: runId,
        projectId,
        runKind: "scratch",
        status: "Running",
        flowVersion: "scratch",
        createdByUserId: authorId,
      });
      await tx.insert(schema.executionAssignments).values({
        id: assignmentId,
        runId,
        executionHostId: hostRow!.id,
        epoch: 1,
        state: "active",
        placementReason: "launch",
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
        executionHostId: hostRow!.id,
        executionWorkspaceId: `ws_${workspaceId.replaceAll("-", "")}`,
        preparationAssignmentId: assignmentId,
        workspaceGeneration: 1,
        workspaceInputDigest: "a".repeat(64),
        worktreePath: null,
        parentRepoPath: null,
        branch: `maister/scratch/sec-${runId.slice(0, 8)}`,
        baseBranch: "main",
        baseCommit: "1".repeat(40),
      });
      await tx.insert(schema.scratchRuns).values({
        runId,
        projectId,
        name: "Security Test Scratch",
        visibility,
        createdByUserId: authorId,
        dialogStatus: "WaitingForUser",
        initialPrompt: CANARY_PROMPT,
        baseBranch: "main",
        baseCommit: "1".repeat(40),
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
        createdAt: now,
        updatedAt: now,
      });
      await tx.insert(schema.runMessages).values({
        id: messageId,
        runId,
        sequence: 1,
        role: "user",
        content: CANARY_PROMPT,
        delivery: "prompted",
        senderUserId: authorId,
      });
    });

    const client = await hosts.forRun(runId);
    const committedObjId = randomUUID();
    const pngSha = createHash("sha256").update(payload).digest("hex");

    await client.reserveRuntimeObject({
      objectId: committedObjId,
      kind: "attachment",
      logicalName: CANARY_FILENAME,
      mimeType: "image/png",
      sizeBytes: payload.byteLength,
      sha256: pngSha,
      generation: 1,
      retentionClass: "run",
    });
    await client.uploadRuntimeObject({
      objectId: committedObjId,
      generation: 1,
      sha256: pngSha,
      sizeBytes: payload.byteLength,
      bytes: payload,
    });

    const provisionalObjId = randomUUID();

    await client.reserveRuntimeObject(
      {
        objectId: provisionalObjId,
        kind: "attachment",
        logicalName: scratchUploadLogicalName({
          scope: messageId,
          fileName: CANARY_FILENAME,
        }),
        mimeType: "text/plain",
        sizeBytes: Buffer.byteLength(CANARY_BODY),
        sha256: CANARY_SHA256,
        generation: 1,
        retentionClass: "run",
      },
      { allowScratchUploadPrefix: true },
    );
    await client.uploadRuntimeObject({
      objectId: provisionalObjId,
      generation: 1,
      sha256: CANARY_SHA256,
      sizeBytes: Buffer.byteLength(CANARY_BODY),
      bytes: Buffer.from(CANARY_BODY, "utf8"),
    });

    const captureId = randomUUID();
    const earlier = new Date(now.getTime() - 10_000);
    const later = new Date(now.getTime() + 10_000);

    await db.transaction(async (tx) => {
      // Insert ordinal 1 with EARLIER createdAt and ordinal 0 with LATER createdAt
      // to verify deterministic ordinal ordering in readScratchTranscript.
      await tx.insert(schema.scratchAttachments).values([
        {
          id: pathAttId,
          runId,
          messageId,
          ordinal: 1,
          kind: "file_path",
          label: "secret-ref",
          value: CANARY_PATH,
          createdAt: earlier,
        },
        {
          id: committedAttId,
          runId,
          messageId,
          ordinal: 0,
          runtimeObjectId: committedObjId,
          kind: "uploaded_file",
          label: CANARY_FILENAME,
          value: committedObjId,
          fileName: CANARY_FILENAME,
          mimeType: "image/png",
          byteSize: payload.byteLength,
          sha256: pngSha,
          storagePath: null,
          createdAt: later,
        },
      ]);

      // Provisional (unpublished) capture referencing provisionalObjId
      await tx.insert(schema.scratchTurnInputCaptures).values({
        id: captureId,
        runId,
        messageId: null,
        turnScopeKey: `message:provisional-${captureId}`,
        actorUserId: authorId,
        executionAssignmentId: assignmentId,
        assignmentEpoch: 1,
        manifestDigest: "c".repeat(64),
        state: "publishing",
        leaseToken: randomUUID(),
        leaseExpiresAt: later,
        deadlineAt: later,
        createdAt: now,
        updatedAt: now,
      });
      await tx.insert(schema.scratchTurnInputItems).values({
        id: randomUUID(),
        captureId,
        runId,
        ordinal: 0,
        kind: "uploaded_file",
        label: CANARY_FILENAME,
        value: provisionalObjId,
        fileName: CANARY_FILENAME,
        mimeType: "text/plain",
        byteSize: Buffer.byteLength(CANARY_BODY),
        sha256: CANARY_SHA256,
        runtimeObjectId: provisionalObjId,
        runtimeObjectGeneration: 1,
        publicationState: "uploaded",
        createdAt: now,
        updatedAt: now,
      });
    });

    return {
      runId,
      messageId,
      committedAttId,
      pathAttId,
      committedObjId,
      provisionalObjId,
      captureId,
      pngSha,
    };
  }

  it("IT-EDGE-SID-10: protects provisional Scratch runtime objects from teammate reads and returns attachments in exact ordinal order", async () => {
    const seeded = await seedScratchWithObjects("project");

    // 1. Transcript reads MUST sort attachments strictly by ordinal ASC (0 before 1 despite inverted created_at)
    const full = await readScratchTranscript(db, seeded.runId, null);

    expect(full.attachments.map((a) => a.ordinal)).toEqual([0, 1]);
    const paged = await readScratchTranscript(db, seeded.runId, {
      limit: 50,
      before: null,
      after: null,
    });

    expect(paged.attachments.map((a) => a.ordinal)).toEqual([0, 1]);

    // 2. Teammate can access committed attachment object
    state.userId = teammateId;
    const loadedCommitted = await getRuntimeObjectForRun({
      db,
      runId: seeded.runId,
      objectId: seeded.committedObjId,
    });

    expect(loadedCommitted).not.toBeNull();
    await expect(
      authorizeRuntimeObjectActor(loadedCommitted!, teammateId),
    ).resolves.toBeUndefined();
    await expect(
      authorizeRuntimeObjectContentActor(loadedCommitted!, teammateId),
    ).resolves.toBeUndefined();

    // 3. Teammate MUST NOT access provisional (uncommitted) Scratch turn input object (concealed as 404)
    const loadedProvisional = await getRuntimeObjectForRun({
      db,
      runId: seeded.runId,
      objectId: seeded.provisionalObjId,
    });

    expect(loadedProvisional).not.toBeNull();
    await expect(
      authorizeRuntimeObjectActor(loadedProvisional!, teammateId),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "runtime_object_not_found" },
    });
    await expect(
      authorizeRuntimeObjectContentActor(loadedProvisional!, teammateId),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "runtime_object_not_found" },
    });
    // Author and global admin MUST also be blocked from reading provisional objects,
    // including across blocked and abandoned capture states, with HTTP 404 parity.
    for (const actor of [authorId, adminId]) {
      await expect(
        authorizeRuntimeObjectActor(loadedProvisional!, actor),
      ).rejects.toMatchObject({ code: "PRECONDITION" });
      await expect(
        authorizeRuntimeObjectContentActor(loadedProvisional!, actor),
      ).rejects.toMatchObject({ code: "PRECONDITION" });
    }
    const fetchContentShape = async (
      actor: string,
      targetRunId: string,
      objectId: string,
    ) => {
      state.userId = actor;
      const res = await getRuntimeObjectContent(
        new Request(
          `http://localhost/api/runs/${targetRunId}/runtime-objects/${objectId}/content`,
        ),
        { params: Promise.resolve({ runId: targetRunId, objectId }) },
      );

      return {
        status: res.status,
        body: await res.text(),
        headers: [...res.headers.entries()].sort(([a], [b]) =>
          a.localeCompare(b),
        ),
      };
    };
    const priv = await seedScratchWithObjects("private");
    const unauthorizedShape = await fetchContentShape(
      adminId,
      priv.runId,
      priv.committedObjId,
    );
    const missingShape = await fetchContentShape(
      authorId,
      seeded.runId,
      randomUUID(),
    );

    expect(unauthorizedShape.status).toBe(404);
    expect(missingShape).toEqual(unauthorizedShape);
    for (const actor of [teammateId, authorId, adminId]) {
      expect(
        await fetchContentShape(actor, seeded.runId, seeded.provisionalObjId),
      ).toEqual(unauthorizedShape);
    }
    expect(
      await fetchContentShape(authorId, priv.runId, priv.provisionalObjId),
    ).toEqual(unauthorizedShape);
    expect(
      await fetchContentShape(adminId, priv.runId, priv.provisionalObjId),
    ).toEqual(unauthorizedShape);

    // A later file failed or the capture was abandoned before host deletion completed.
    for (const captureState of ["blocked", "abandoned"] as const) {
      await db
        .update(schema.scratchTurnInputCaptures)
        .set({
          state: captureState,
          leaseToken: null,
          leaseExpiresAt: null,
        })
        .where(eq(schema.scratchTurnInputCaptures.id, seeded.captureId));
      await expect(
        authorizeRuntimeObjectContentActor(loadedProvisional!, teammateId),
      ).rejects.toMatchObject({
        details: { reason: "runtime_object_not_found" },
      });
      await expect(
        authorizeRuntimeObjectContentActor(loadedProvisional!, authorId),
      ).rejects.toMatchObject({
        details: { reason: "runtime_object_not_found" },
      });
      expect(
        await fetchContentShape(
          authorId,
          seeded.runId,
          seeded.provisionalObjId,
        ),
      ).toEqual(unauthorizedShape);
      expect(
        await fetchContentShape(adminId, seeded.runId, seeded.provisionalObjId),
      ).toEqual(unauthorizedShape);
    }
  });

  it("retires an interrupted follow-up after its deadline without other pending launches", async () => {
    const seeded = await seedScratchWithObjects("project");
    const [item] = await db
      .select()
      .from(schema.scratchTurnInputItems)
      .where(eq(schema.scratchTurnInputItems.captureId, seeded.captureId));

    await db.insert(schema.scratchTurnInputBytes).values({
      itemId: item!.id,
      runId: seeded.runId,
      bytes: Buffer.from(CANARY_BODY),
      sha256: CANARY_SHA256,
    });
    await db
      .update(schema.scratchTurnInputCaptures)
      .set({
        deadlineAt: new Date(Date.now() - 1000),
        leaseToken: randomUUID(),
        leaseExpiresAt: new Date(Date.now() - 1000),
      })
      .where(eq(schema.scratchTurnInputCaptures.id, seeded.captureId));
    const worker = startTaskLaunchWorker({ db });

    try {
      await expect
        .poll(
          async () => {
            const [row] = await db
              .select()
              .from(schema.scratchTurnInputCaptures)
              .where(eq(schema.scratchTurnInputCaptures.id, seeded.captureId));

            return row?.state;
          },
          { timeout: 5000 },
        )
        .toBe("abandoned");
      expect(
        await db
          .select({ id: schema.scratchTurnInputBytes.itemId })
          .from(schema.scratchTurnInputBytes)
          .where(eq(schema.scratchTurnInputBytes.itemId, item!.id)),
      ).toEqual([]);
      const [retained] = await db
        .select()
        .from(schema.executionRuntimeObjects)
        .where(eq(schema.executionRuntimeObjects.id, seeded.committedObjId));

      expect(retained?.state).toBe("available");

      await expect
        .poll(
          async () => {
            const [provisional] = await db
              .select({ state: schema.executionRuntimeObjects.state })
              .from(schema.executionRuntimeObjects)
              .where(
                eq(schema.executionRuntimeObjects.id, seeded.provisionalObjId),
              );

            return provisional?.state;
          },
          { timeout: 5000 },
        )
        .toBe("deleted");
      const [retiredItem] = await db
        .select()
        .from(schema.scratchTurnInputItems)
        .where(eq(schema.scratchTurnInputItems.id, item!.id));

      expect(retiredItem?.publicationState).toBe("failed");
    } finally {
      await worker.stop();
    }
  });

  it("stops an original download before the next chunk when a shared Run is hidden", async () => {
    const seeded = await seedScratchWithObjects(
      "project",
      Buffer.alloc(9 * 1024 * 1024, 0x37),
    );

    state.userId = teammateId;
    const response = await getScratchPreview(
      new Request(
        `http://localhost/api/scratch-runs/${seeded.runId}/attachments/${seeded.committedAttId}/preview?view=original`,
      ),
      {
        params: Promise.resolve({
          runId: seeded.runId,
          attachmentId: seeded.committedAttId,
        }),
      },
    );

    expect(response.status).toBe(200);
    const reader = response.body!.getReader();

    try {
      expect((await reader.read()).value?.[0]).toBe(0x37);
      await db
        .update(schema.scratchRuns)
        .set({ visibility: "private" })
        .where(eq(schema.scratchRuns.runId, seeded.runId));
      await expect(reader.read()).rejects.toMatchObject({
        code: "UNAUTHORIZED",
        details: { reason: "source_access_revoked" },
      });
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  });

  it("IT-EDGE-SID-10: enforces private admin concealment, revoked-grant 404s, arbitrary-path refusal, and preview/original security headers", async () => {
    const priv = await seedScratchWithObjects("private");

    // 1. Author succeeds on detail, preview (sandbox CSP + nosniff + no-store), and original download (Content-Disposition: attachment)
    state.userId = authorId;
    const authorDetail = await getScratchDetail(
      new Request(`http://localhost/api/scratch-runs/${priv.runId}`),
      { params: Promise.resolve({ runId: priv.runId }) },
    );

    expect(authorDetail.status).toBe(200);

    const authorPreview = await getScratchPreview(
      new Request(
        `http://localhost/api/scratch-runs/${priv.runId}/attachments/${priv.committedAttId}/preview`,
      ),
      {
        params: Promise.resolve({
          runId: priv.runId,
          attachmentId: priv.committedAttId,
        }),
      },
    );

    expect(authorPreview.status).toBe(200);
    expect(authorPreview.headers.get("content-security-policy")).toContain(
      "sandbox",
    );
    expect(authorPreview.headers.get("x-content-type-options")).toBe("nosniff");
    expect(authorPreview.headers.get("cache-control")).toBe(
      "private, no-store",
    );

    const authorOriginal = await getScratchPreview(
      new Request(
        `http://localhost/api/scratch-runs/${priv.runId}/attachments/${priv.committedAttId}/preview?view=original`,
      ),
      {
        params: Promise.resolve({
          runId: priv.runId,
          attachmentId: priv.committedAttId,
        }),
      },
    );

    expect(authorOriginal.status).toBe(200);
    expect(authorOriginal.headers.get("content-disposition")).toContain(
      "attachment;",
    );
    expect(authorOriginal.headers.get("x-content-type-options")).toBe(
      "nosniff",
    );
    expect(authorOriginal.headers.get("cache-control")).toBe(
      "private, no-store",
    );
    expect(Buffer.from(await authorOriginal.arrayBuffer())).toEqual(tinyPng);

    // 2. Arbitrary file_path attachment fetch MUST be refused with 404
    const pathFetch = await getScratchPreview(
      new Request(
        `http://localhost/api/scratch-runs/${priv.runId}/attachments/${priv.pathAttId}/preview?view=original`,
      ),
      {
        params: Promise.resolve({
          runId: priv.runId,
          attachmentId: priv.pathAttId,
        }),
      },
    );

    expect(pathFetch.status).toBe(404);

    // 3. Global admin MUST receive 404 concealment on private Scratch detail, messages, preview, original, and runtime object access
    state.userId = adminId;
    const adminDetail = await getScratchDetail(
      new Request(`http://localhost/api/scratch-runs/${priv.runId}`),
      { params: Promise.resolve({ runId: priv.runId }) },
    );

    expect(adminDetail.status).toBe(404);

    const adminPreview = await getScratchPreview(
      new Request(
        `http://localhost/api/scratch-runs/${priv.runId}/attachments/${priv.committedAttId}/preview`,
      ),
      {
        params: Promise.resolve({
          runId: priv.runId,
          attachmentId: priv.committedAttId,
        }),
      },
    );

    expect(adminPreview.status).toBe(404);

    const adminOriginal = await getScratchPreview(
      new Request(
        `http://localhost/api/scratch-runs/${priv.runId}/attachments/${priv.committedAttId}/preview?view=original`,
      ),
      {
        params: Promise.resolve({
          runId: priv.runId,
          attachmentId: priv.committedAttId,
        }),
      },
    );

    expect(adminOriginal.status).toBe(404);

    const adminMsg = await postScratchMessages(
      new NextRequest(
        `http://localhost/api/scratch-runs/${priv.runId}/messages`,
        {
          method: "POST",
          headers: {
            origin: "http://localhost",
            "content-type": "application/json",
          },
          body: JSON.stringify({ content: "admin probe" }),
        },
      ),
      { params: Promise.resolve({ runId: priv.runId }) },
    );

    expect(adminMsg.status).toBe(404);

    const adminStream = await getRunStream(
      new NextRequest(`http://localhost/api/runs/${priv.runId}/stream`),
      { params: Promise.resolve({ runId: priv.runId }) },
    );

    expect(adminStream.status).toBe(404);

    // 4. Revoked project membership immediately conceals private Scratch from former author
    await db
      .delete(schema.projectMembers)
      .where(
        and(
          eq(schema.projectMembers.projectId, projectId),
          eq(schema.projectMembers.userId, authorId),
        ),
      );
    try {
      state.userId = authorId;
      const revokedDetail = await getScratchDetail(
        new Request(`http://localhost/api/scratch-runs/${priv.runId}`),
        { params: Promise.resolve({ runId: priv.runId }) },
      );

      expect(revokedDetail.status).toBe(404);
      const revokedPreview = await getScratchPreview(
        new Request(
          `http://localhost/api/scratch-runs/${priv.runId}/attachments/${priv.committedAttId}/preview?view=original`,
        ),
        {
          params: Promise.resolve({
            runId: priv.runId,
            attachmentId: priv.committedAttId,
          }),
        },
      );

      expect(revokedPreview.status).toBe(404);
    } finally {
      await db.insert(schema.projectMembers).values({
        projectId,
        userId: authorId,
        role: "owner",
      });
    }
  });

  it("IT-EDGE-SID-10: leaks ZERO privacy canaries across DEBUG–ERROR logs and HTTP error responses", async () => {
    state.userId = authorId;
    state.logLines.length = 0;

    // 1. Trigger schema/validation/limit errors carrying all synthetic canaries
    const badForm = new FormData();

    badForm.set(
      "payload",
      JSON.stringify({
        projectId,
        baseBranch: "main",
        runnerId: runnerRow.id,
        prompt: CANARY_PROMPT,
        launchKey: randomUUID(),
        requestId: randomUUID(),
        attachments: [
          {
            kind: "file_path",
            label: CANARY_FILENAME,
            value: `../${CANARY_PATH}`,
          },
          {
            kind: "issue_url",
            label: "host",
            value: CANARY_URI,
          },
        ],
      }),
    );
    badForm.append(
      "files",
      new File([CANARY_BODY], CANARY_FILENAME, { type: "text/plain" }),
    );

    const launchRes = await postScratchRuns(
      new NextRequest("http://localhost/api/scratch-runs", {
        method: "POST",
        headers: { origin: "http://localhost" },
        body: badForm,
      }),
    );

    expect(launchRes.status).toBe(400);
    const launchText = await launchRes.text();

    assertNoCanary("POST /api/scratch-runs 400 body", launchText);

    // 1a-ii. Traversal CANARY_PATH past Zod schema validation (single requestId)
    const traversalForm = new FormData();

    traversalForm.set(
      "payload",
      JSON.stringify({
        projectId,
        baseBranch: "main",
        runnerId: runnerRow.id,
        prompt: CANARY_PROMPT,
        requestId: randomUUID(),
        attachments: [{ kind: "file_path", value: `../${CANARY_PATH}` }],
      }),
    );
    const traversalRes = await postScratchRuns(
      new NextRequest("http://localhost/api/scratch-runs", {
        method: "POST",
        headers: { origin: "http://localhost" },
        body: traversalForm,
      }),
    );

    expect(traversalRes.status).toBe(409);
    assertNoCanary(
      "POST /api/scratch-runs traversal 409 body",
      await traversalRes.text(),
    );

    // 1b. Real failing launch past schema validation (single requestId, real CANARY_PROMPT & CANARY_PATH)
    const failingForm = new FormData();

    failingForm.set(
      "payload",
      JSON.stringify({
        projectId,
        baseBranch: "main",
        runnerId: runnerRow.id,
        prompt: CANARY_PROMPT,
        requestId: randomUUID(),
        placement: { kind: "pinned", executionHostId: randomUUID() },
        attachments: [
          {
            kind: "file_path",
            label: CANARY_FILENAME,
            value: CANARY_PATH,
          },
          {
            kind: "issue_url",
            label: CANARY_FILENAME,
            value: CANARY_URI,
          },
        ],
      }),
    );
    failingForm.append(
      "files",
      new File([CANARY_BODY], CANARY_FILENAME, { type: "text/plain" }),
    );
    const realFailRes = await postScratchRuns(
      new NextRequest("http://localhost/api/scratch-runs", {
        method: "POST",
        headers: { origin: "http://localhost" },
        body: failingForm,
      }),
    );

    expect(realFailRes.status).toBe(409);
    assertNoCanary(
      "POST /api/scratch-runs real failing 409 body",
      await realFailRes.text(),
    );

    // 1c. Real succeeding addressed launch producing SSE stream + GET /api/runs/[runId]/stream
    const outbound = await seedReadyProjectSupervisor(db, {
      projectId,
      adminId,
      runnerId: runnerRow.id,
      slots: 2,
    });
    const outboundFake = createFakeExecutionHost({
      hostKey: outbound.hostKey,
      bootId: outbound.bootId,
    });

    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx as never);
      const lease = await readActiveDeliveryLease(tx, outbound.hostId);
      const [enrollment] = await tx
        .select()
        .from(schema.executionHostEnrollments)
        .where(eq(schema.executionHostEnrollments.hostId, outbound.hostId));

      await tx
        .update(schema.executionHosts)
        .set({
          capabilities: {
            runtimeObjects: true,
            dataPlane: { runtimeObjects: true },
            workspaceFileRefV1: true,
            capabilityEvidence: {
              evidenceVersion: CAPABILITY_EVIDENCE_VERSION,
              sourceMode: "outbound",
              bootId: outbound.bootId,
              storeId: enrollment?.storeId ?? null,
              observationId: outbound.observationId,
              deliveryGeneration: lease!.generation.toString(),
              credentialGeneration: lease!.credentialGeneration.toString(),
              sessionId: lease!.sessionId,
              mode: lease!.mode,
              effectiveProfileDigest: executionProfileDigest(lease!),
              observedAt: new Date().toISOString(),
            },
          },
        })
        .where(eq(schema.executionHosts.id, outbound.hostId));
    });
    let failReserveCanary = false;

    outboundTransports.set(outbound.hostId, {
      ...outboundFake.transport,
      observeWorkspaceRevision: async () => baseCommit,
      reserveRuntimeObject: async (...args) => {
        if (failReserveCanary) {
          throw new Error(
            `outbound reserve failure ${CANARY_FILENAME} ${CANARY_PATH} ${CANARY_URI}`,
          );
        }

        return outboundFake.transport.reserveRuntimeObject(...args);
      },
    });
    let launchedRunId: string | null = null;

    try {
      const okForm = new FormData();

      okForm.set(
        "payload",
        JSON.stringify({
          projectId,
          baseBranch: "main",
          runnerId: runnerRow.id,
          name: "Safe Scratch Title",
          prompt: CANARY_PROMPT,
          requestId: randomUUID(),
          placement: { kind: "pinned", executionHostId: outbound.hostId },
          attachments: [
            {
              kind: "text_note",
              label: CANARY_FILENAME,
              value: CANARY_BODY,
            },
            {
              kind: "file_path",
              label: CANARY_FILENAME,
              value: CANARY_PATH,
            },
            {
              kind: "issue_url",
              label: CANARY_FILENAME,
              value: CANARY_URI,
            },
          ],
        }),
      );
      okForm.append(
        "files",
        new File([CANARY_BODY], CANARY_FILENAME, { type: "text/plain" }),
      );
      const okRes = await postScratchRuns(
        new NextRequest("http://localhost/api/scratch-runs", {
          method: "POST",
          headers: { origin: "http://localhost" },
          body: okForm,
        }),
      );

      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("content-type")).toContain("text/event-stream");
      const launchSse = await okRes.text();

      expect(launchSse).toContain('"type":"scratch.launch_result"');
      assertNoCanary("POST /api/scratch-runs real SSE stream", launchSse);
      const runIdMatch = launchSse.match(/"runId":"([0-9a-f-]{36})"/);

      expect(runIdMatch?.[1]).toBeTruthy();
      launchedRunId = runIdMatch![1];

      // Exercise follow-up message route with all canaries (refused while starting)
      const followUpForm = new FormData();

      followUpForm.set(
        "payload",
        JSON.stringify({
          content: CANARY_PROMPT,
          attachments: [
            { kind: "file_path", label: CANARY_FILENAME, value: CANARY_PATH },
            { kind: "issue_url", label: CANARY_FILENAME, value: CANARY_URI },
          ],
        }),
      );
      followUpForm.append(
        "files",
        new File([CANARY_BODY], CANARY_FILENAME, { type: "text/plain" }),
      );
      const followUpRes = await postScratchMessages(
        new NextRequest(
          `http://localhost/api/scratch-runs/${launchedRunId}/messages`,
          {
            method: "POST",
            headers: { origin: "http://localhost" },
            body: followUpForm,
          },
        ),
        { params: Promise.resolve({ runId: launchedRunId }) },
      );

      expect(followUpRes.status).toBeGreaterThanOrEqual(400);
      assertNoCanary(
        "POST /api/scratch-runs/[runId]/messages error body",
        await followUpRes.text(),
      );

      // Exercise upload publication failure path to ensure publication logs never leak canaries
      failReserveCanary = true;
      await advancePendingScratchInputPublications(db, {
        now: new Date(Date.now() + 120_000),
      }).catch(() => undefined);
      failReserveCanary = false;

      const streamAbort = new AbortController();
      const liveStreamRes = await getRunStream(
        new NextRequest(
          `http://localhost/api/runs/${launchedRunId}/stream?replay=0`,
          { signal: streamAbort.signal },
        ),
        { params: Promise.resolve({ runId: launchedRunId }) },
      );

      expect(liveStreamRes.status).toBe(200);
      expect(liveStreamRes.headers.get("content-type")).toContain(
        "text/event-stream",
      );
      const reader = liveStreamRes.body!.getReader();
      let streamSample = "";

      try {
        const firstChunk = await reader.read();

        if (firstChunk.value) {
          streamSample += new TextDecoder().decode(firstChunk.value);
        }
      } finally {
        streamAbort.abort();
        await reader.cancel().catch(() => undefined);
      }
      expect(streamSample).toContain("session.stream_ready");
      assertNoCanary("GET /api/runs/[runId]/stream live SSE", streamSample);

      await stopScratchWorkbench(launchedRunId, { db, requestedBy: authorId });
      const stoppedRunId = launchedRunId;

      launchedRunId = null;
      const replayStreamRes = await getRunStream(
        new NextRequest(`http://localhost/api/runs/${stoppedRunId}/stream`),
        { params: Promise.resolve({ runId: stoppedRunId }) },
      );

      expect(replayStreamRes.status).toBe(200);
      assertNoCanary(
        "GET /api/runs/[runId]/stream replay SSE",
        await replayStreamRes.text(),
      );
    } finally {
      try {
        if (launchedRunId) {
          await stopScratchWorkbench(launchedRunId, {
            db,
            requestedBy: authorId,
          });
        }
      } finally {
        outboundTransports.delete(outbound.hostId);
        await db.transaction(async (tx) => {
          await declareStageDHostRegistryWriter(tx as never);
          await tx
            .update(schema.executionHostProjectGrants)
            .set({ revokedAt: new Date() })
            .where(
              eq(schema.executionHostProjectGrants.hostId, outbound.hostId),
            );
          await tx
            .update(schema.executionHosts)
            .set({ retiredAt: new Date(), updatedAt: new Date() })
            .where(eq(schema.executionHosts.id, outbound.hostId));
        });
      }
    }

    // 2. Unhandled internal error and MaisterError containing all canaries MUST NOT leak into logs or HTTP body
    const pinoMod = await import("pino");
    const testLog = pinoMod.default({ name: "canary-test", level: "debug" });
    const crashRes = scratchRouteErrorResponse(
      new Error(
        `fs failure reading ${CANARY_FILENAME} at ${CANARY_PATH} prompt=${CANARY_PROMPT} sha=${CANARY_SHA256} uri=${CANARY_URI}`,
      ),
      { log: testLog, route: "POST /api/scratch-runs" },
    );

    expect(crashRes.status).toBe(500);
    assertNoCanary("scratchRouteErrorResponse 500 body", await crashRes.text());

    const typedRes = scratchRouteErrorResponse(
      new MaisterError("PRECONDITION", "Cannot read attachment", {
        details: {
          reason: "invalid_file_reference",
          path: CANARY_PATH,
          fileName: CANARY_FILENAME,
          sha256: CANARY_SHA256,
          uri: CANARY_URI,
          prompt: CANARY_PROMPT,
        },
      }),
      { log: testLog, route: "POST /api/scratch-runs" },
    );

    expect(typedRes.status).toBe(409);
    assertNoCanary(
      "scratchRouteErrorResponse MaisterError 409 body",
      await typedRes.text(),
    );

    // 2b. SSE launch error frame carrying canaries in details MUST strip them
    const sseFrame = formatScratchLaunchErrorFrame(
      sanitizeScratchLaunchError({
        code: "PRECONDITION",
        details: {
          reason: "invalid_file_reference",
          path: CANARY_PATH,
          fileName: CANARY_FILENAME,
          sha256: CANARY_SHA256,
          uri: CANARY_URI,
          prompt: CANARY_PROMPT,
        },
      }),
    );

    assertNoCanary("SSE launch error frame", sseFrame);

    // 3. Assert ZERO canaries across ALL captured pino logs (DEBUG through ERROR)
    expect(state.logLines.length).toBeGreaterThan(0);
    const allLogs = state.logLines.join("\n");

    assertNoCanary("pino DEBUG-ERROR logs", allLogs);
  });

  it("IT-EDGE-SID-10: returns uniform 409 PRECONDITION host_ineligible for unknown, foreign, revoked, retired, and out-of-scope local pinned hosts", async () => {
    state.userId = authorId;
    const otherProjectId = randomUUID();

    await db.insert(schema.projects).values({
      id: otherProjectId,
      slug: `p6-other-${otherProjectId.slice(0, 8)}`,
      name: "Foreign Project",
      repoPath: path.join(tmpRoot, "other-repo"),
      repoUrl: "https://git.example.test/p6/other.git",
      mainBranch: "main",
      taskKey: "P6O",
    });
    const foreign = await seedReadyProjectSupervisor(db, {
      projectId: otherProjectId,
      adminId,
      runnerId: runnerRow.id,
      slots: 1,
    });
    const grantRevoked = await seedReadyProjectSupervisor(db, {
      projectId,
      adminId,
      runnerId: runnerRow.id,
      slots: 1,
    });
    const credentialRevoked = await seedReadyProjectSupervisor(db, {
      projectId,
      adminId,
      runnerId: runnerRow.id,
      slots: 1,
    });
    const retired = await seedReadyProjectSupervisor(db, {
      projectId,
      adminId,
      runnerId: runnerRow.id,
      slots: 1,
    });

    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx as never);
      // Soft-revoke project grant while keeping grant row and enrollment credential active
      await tx
        .update(schema.executionHostProjectGrants)
        .set({ revokedAt: new Date() })
        .where(
          eq(schema.executionHostProjectGrants.hostId, grantRevoked.hostId),
        );
      // Revoke enrollment credential while keeping project grant row active
      await tx
        .update(schema.executionHostEnrollments)
        .set({ credentialRevokedAt: new Date() })
        .where(
          eq(schema.executionHostEnrollments.hostId, credentialRevoked.hostId),
        );
      await tx
        .update(schema.executionHosts)
        .set({ retiredAt: new Date() })
        .where(eq(schema.executionHosts.id, retired.hostId));
    });

    const probedTransportHosts: string[] = [];
    const trackedHostIds = [
      foreign.hostId,
      grantRevoked.hostId,
      credentialRevoked.hostId,
      retired.hostId,
    ];

    for (const trackedId of trackedHostIds) {
      outboundTransports.set(
        trackedId,
        new Proxy({} as ExecutionHostTransport, {
          get(_target, prop) {
            return () => {
              probedTransportHosts.push(`${trackedId}:${String(prop)}`);
              throw new Error(
                `Unexpected outbound transport call ${String(prop)} on ineligible host ${trackedId}`,
              );
            };
          },
        }),
      );
    }

    const beforeLocalCalls = fakeHost.calls.length;

    try {
      const candidates = [
        ["unknown", randomUUID()],
        ["foreign", foreign.hostId],
        ["grant_revoked", grantRevoked.hostId],
        ["credential_revoked", credentialRevoked.hostId],
        ["retired", retired.hostId],
        ["out_of_scope_local", localHostId],
      ] as const;
      const responses: Array<{
        label: string;
        status: number;
        body: string;
        json: Record<string, unknown>;
      }> = [];

      for (const [label, executionHostId] of candidates) {
        const res = await postScratchRuns(
          new NextRequest("http://localhost/api/scratch-runs", {
            method: "POST",
            headers: {
              origin: "http://localhost",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              projectId,
              baseBranch: "main",
              runnerId: runnerRow.id,
              prompt: "Pin check",
              requestId: randomUUID(),
              placement: { kind: "pinned", executionHostId },
            }),
          }),
        );
        const body = await res.text();

        responses.push({
          label,
          status: res.status,
          body,
          json: JSON.parse(body) as Record<string, unknown>,
        });
      }

      const baseline = responses[0]!;

      for (const entry of responses) {
        expect(entry.status, entry.label).toBe(409);
        expect(entry.json, entry.label).toMatchObject({
          code: "PRECONDITION",
          details: { reason: "host_ineligible" },
        });
        expect(entry.body, entry.label).toBe(baseline.body);
      }
      expect(probedTransportHosts).toEqual([]);
      expect(fakeHost.calls.length).toBe(beforeLocalCalls);
    } finally {
      for (const trackedId of trackedHostIds) {
        outboundTransports.delete(trackedId);
      }
      await db
        .delete(schema.projects)
        .where(eq(schema.projects.id, otherProjectId));
    }
  });
});
