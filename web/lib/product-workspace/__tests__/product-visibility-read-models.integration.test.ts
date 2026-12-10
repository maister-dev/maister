import type { SessionUser } from "@/lib/authz";
import type { Db } from "@/lib/execution-host/db";

import { createHash, randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { MaisterError } from "@/lib/errors";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { issueToken } from "@/lib/tokens/issue";
import {
  seedProjectRow,
  seedRun,
  seedScratchRun,
} from "@/test-support/execution-host-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;

const session = vi.hoisted<{ user: SessionUser | null }>(() => ({
  user: null,
}));
const previewHtml = "<p>Preview target</p>";
const previewBytes = new TextEncoder().encode(previewHtml);
const previewDigest = createHash("sha256").update(previewBytes).digest("hex");

const runtimeObjectMock = vi.hoisted(() => ({
  readRuntimeObjectContent: vi.fn(async () => ({
    object: {
      sizeBytes: BigInt(previewBytes.byteLength),
    },
    content: {
      bytes: previewBytes,
    },
  })),
}));

const sendScratchMessageHook = vi.hoisted<{
  fn:
    | null
    | ((args: { runId: string; recordAccepted?: unknown }) => Promise<unknown>);
}>(() => ({ fn: null }));

class NotFoundSentinelError extends Error {
  constructor() {
    super("NEXT_NOT_FOUND");
  }
}

vi.mock("@/auth", () => ({
  auth: async () => (session.user ? { user: { id: session.user.id } } : null),
}));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => {
    if (!session.user) throw new MaisterError("UNAUTHENTICATED", "Sign in");

    return session.user;
  },
}));
vi.mock("@/lib/db/client", () => ({
  getDb: () => database.db,
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new NotFoundSentinelError();
  },
}));
vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));
vi.mock("@/lib/execution-host/runtime-objects", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/execution-host/runtime-objects")
  >()),
  readRuntimeObjectContent: runtimeObjectMock.readRuntimeObjectContent,
}));
vi.mock("@/lib/scratch-runs/service", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/scratch-runs/service")>();

  return {
    ...actual,
    sendScratchUserMessage: async (
      args: Parameters<typeof actual.sendScratchUserMessage>[0],
    ) => {
      if (sendScratchMessageHook.fn) {
        return sendScratchMessageHook.fn(args) as ReturnType<
          typeof actual.sendScratchUserMessage
        >;
      }

      return actual.sendScratchUserMessage(args);
    },
  };
});

let getProjectConversations: typeof import("../conversations").getProjectConversations;
let loadProjectConversationSummaries: typeof import("../conversations").loadProjectConversationSummaries;
let getArchivedProjectConversations: typeof import("../conversations").getArchivedProjectConversations;
let getProductWorkOverview: typeof import("../work-overview").getProductWorkOverview;
let attachProductTaskMaterial: typeof import("../task-material").attachProductTaskMaterial;
let productDiscussionSelection: typeof import("../task-material").productDiscussionSelection;
let readProductTaskMaterials: typeof import("../task-material").readProductTaskMaterials;
let listProductArtifactLinks: typeof import("../artifact-read").listProductArtifactLinks;
let readPinnedProductArtifact: typeof import("../artifact-read").readPinnedProductArtifact;
let readProductArtifactTarget: typeof import("../artifact-target").readProductArtifactTarget;
let sendProductFeedback: typeof import("../artifact-feedback").sendProductFeedback;
let assertProductScratchSourceAccess: typeof import("../scratch-source").assertProductScratchSourceAccess;
let readProductScratchInitialSource: typeof import("../scratch-source").readProductScratchInitialSource;
let setPersonalRunArchive: typeof import("../preferences").setPersonalRunArchive;
let updateScratchRunVisibility: typeof import("@/lib/scratch-runs/visibility-service").updateScratchRunVisibility;
let createSpace: typeof import("@/lib/spaces/store").createSpace;
let setSpaceMember: typeof import("@/lib/spaces/store").setSpaceMember;
let getSpace: typeof import("@/lib/spaces/store").getSpace;
let getSpaceWorkDetails: typeof import("@/lib/spaces/overview").getSpaceWorkDetails;
let SharedProductRun: typeof import("@/app/(app)/product/shared/[runId]/page").default;

async function createUser(
  role: "admin" | "member" | "viewer",
  name: string | null,
  emailPrefix = "user",
): Promise<SessionUser> {
  const id = randomUUID();
  const email = `${emailPrefix}-${id.slice(0, 8)}@example.test`;

  await database.pool.query(
    `INSERT INTO users (id, email, name, role, account_status, must_change_password)
     VALUES ($1, $2, $3, $4, 'active', false)`,
    [id, email, name, role],
  );

  return {
    id,
    role,
    accountStatus: "active",
    mustChangePassword: false,
    email,
    name: name ?? undefined,
  };
}

async function addProjectMember(
  projectId: string,
  userId: string,
  role: "owner" | "admin" | "member" | "viewer",
): Promise<void> {
  await database.pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, $4)`,
    [randomUUID(), projectId, userId, role],
  );
}

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "product-visibility-read-models-test");
  database = await startMainPostgresTestDb({
    databaseName: "product_visibility_rm",
    poolMax: 8,
  });

  ({
    getProjectConversations,
    loadProjectConversationSummaries,
    getArchivedProjectConversations,
  } = await import("../conversations"));
  ({ getProductWorkOverview } = await import("../work-overview"));
  ({
    attachProductTaskMaterial,
    productDiscussionSelection,
    readProductTaskMaterials,
  } = await import("../task-material"));
  ({ listProductArtifactLinks, readPinnedProductArtifact } =
    await import("../artifact-read"));
  ({ readProductArtifactTarget } = await import("../artifact-target"));
  ({ sendProductFeedback } = await import("../artifact-feedback"));
  ({ assertProductScratchSourceAccess, readProductScratchInitialSource } =
    await import("../scratch-source"));
  ({ setPersonalRunArchive } = await import("../preferences"));
  ({ updateScratchRunVisibility } =
    await import("@/lib/scratch-runs/visibility-service"));
  ({ createSpace, setSpaceMember, getSpace } =
    await import("@/lib/spaces/store"));
  ({ getSpaceWorkDetails } = await import("@/lib/spaces/overview"));
  ({ default: SharedProductRun } =
    await import("@/app/(app)/product/shared/[runId]/page"));
}, 180_000);

afterAll(async () => {
  await database?.stop();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  sendScratchMessageHook.fn = null;
  runtimeObjectMock.readRuntimeObjectContent.mockClear();
});

it("Case 1 (VIS-07, EDGE-VIS-12): filters private and orphan scratches from conversations, work overview, and Spaces overview without global-admin bypass", async () => {
  const author = await createUser("member", "Alice Author", "alice");
  const teammate = await createUser("member", "Bob Teammate", "bob");
  const globalAdmin = await createUser("admin", "Global Admin", "admin");
  const project = await seedProjectRow(database.db);

  await addProjectMember(project.id, author.id, "member");
  await addProjectMember(project.id, teammate.id, "member");

  const space = await createSpace(database.db, globalAdmin, randomUUID(), {
    slug: `space-${project.slug}`,
    name: "Visibility Space",
    projectIds: [project.id],
  });

  await setSpaceMember(
    database.db,
    globalAdmin,
    space.id,
    author.id,
    space.revision,
    { role: "contributor" },
  );
  const spaceAfterAuthor = await getSpace(database.db, globalAdmin, space.id);

  await setSpaceMember(
    database.db,
    globalAdmin,
    space.id,
    teammate.id,
    spaceAfterAuthor.revision,
    { role: "contributor" },
  );

  const { runId: privWorking } = await seedScratchRun(database.db, {
    projectId: project.id,
    createdByUserId: author.id,
    visibility: "private",
    status: "Running",
    dialogStatus: "Running",
    name: "Private working scratch",
  });
  const { runId: privPending } = await seedScratchRun(database.db, {
    projectId: project.id,
    createdByUserId: author.id,
    visibility: "private",
    status: "Pending",
    dialogStatus: "WaitingForUser",
    name: "Private pending scratch",
  });
  const { runId: projWorking } = await seedScratchRun(database.db, {
    projectId: project.id,
    createdByUserId: author.id,
    visibility: "project",
    status: "Running",
    dialogStatus: "Running",
    name: "Shared project scratch",
  });
  const orphanScratch = await seedRun(database.db, {
    projectId: project.id,
    runKind: "scratch",
    status: "Running",
    createdByUserId: author.id,
  });
  const flowTaskId = randomUUID();

  await database.pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, status)
     VALUES ($1, $2, 1, 'Flow task', 'Flow prompt', 'InFlight')`,
    [flowTaskId, project.id],
  );
  const flowRun = await seedRun(database.db, {
    projectId: project.id,
    runKind: "flow",
    status: "Running",
    createdByUserId: author.id,
  });

  await database.pool.query(`UPDATE runs SET task_id = $2 WHERE id = $1`, [
    flowRun,
    flowTaskId,
  ]);

  // Author sees own private + shared project + flow, never orphanScratch.
  session.user = author;
  const authorConvs = await getProjectConversations(project.id, false);
  const authorConvById = new Map(
    authorConvs.items.map((item) => [item.id, item]),
  );

  expect(authorConvById.has(orphanScratch)).toBe(false);
  expect(authorConvById.get(privWorking)).toMatchObject({
    visibility: "private",
    isOwn: true,
    authorName: "Alice Author",
    authorInitials: "AA",
  });
  expect(authorConvById.get(privPending)).toMatchObject({
    visibility: "private",
    isOwn: true,
    authorName: "Alice Author",
    authorInitials: "AA",
  });
  expect(authorConvById.get(projWorking)).toMatchObject({
    visibility: "project",
    isOwn: true,
    authorName: "Alice Author",
    authorInitials: "AA",
  });
  expect(authorConvById.get(flowRun)).toMatchObject({
    visibility: null,
    isOwn: true,
    authorName: "Alice Author",
    authorInitials: "AA",
  });

  const authorSummaries = await loadProjectConversationSummaries(
    database.db,
    author.id,
    [project.id],
    10,
  );

  expect(new Set(authorSummaries.get(project.id)?.map((c) => c.id))).toEqual(
    new Set([privWorking, privPending, projWorking, flowRun]),
  );

  const authorWork = await getProductWorkOverview(project.id);

  expect(new Set(authorWork.working.map((w) => w.id))).toEqual(
    new Set([privWorking, projWorking, flowRun]),
  );
  expect(authorWork.pending.map((p) => p.id)).toEqual([privPending]);
  expect(authorWork.inProgress.map((p) => p.id)).toEqual([flowRun]);
  expect(authorWork.working.find((w) => w.id === privWorking)).toMatchObject({
    visibility: "private",
    isOwn: true,
    authorName: "Alice Author",
    authorInitials: "AA",
  });

  const authorSpace = await getSpaceWorkDetails(database.db, author, space.id);

  expect(authorSpace.totalWorking).toBe(3);
  expect(authorSpace.totalPending).toBe(1);
  expect(authorSpace.totalInProgress).toBe(1);

  // Teammate sees only projWorking and flowRun; private & orphan scratches hidden.
  session.user = teammate;
  const teammateConvs = await getProjectConversations(project.id, false);
  const teammateConvById = new Map(
    teammateConvs.items.map((item) => [item.id, item]),
  );

  expect(new Set(teammateConvById.keys())).toEqual(
    new Set([projWorking, flowRun]),
  );
  expect(teammateConvById.get(projWorking)).toMatchObject({
    visibility: "project",
    isOwn: false,
    authorName: "Alice Author",
    authorInitials: "AA",
  });
  expect(teammateConvById.get(flowRun)).toMatchObject({
    visibility: null,
    isOwn: false,
    authorName: "Alice Author",
    authorInitials: "AA",
  });

  const teammateSummaries = await loadProjectConversationSummaries(
    database.db,
    teammate.id,
    [project.id],
    10,
  );

  expect(new Set(teammateSummaries.get(project.id)?.map((c) => c.id))).toEqual(
    new Set([projWorking, flowRun]),
  );

  const teammateWork = await getProductWorkOverview(project.id);

  expect(new Set(teammateWork.working.map((w) => w.id))).toEqual(
    new Set([projWorking, flowRun]),
  );
  expect(teammateWork.pending).toEqual([]);
  expect(teammateWork.inProgress.map((p) => p.id)).toEqual([flowRun]);

  const teammateSpace = await getSpaceWorkDetails(
    database.db,
    teammate,
    space.id,
  );

  expect(teammateSpace.totalWorking).toBe(2);
  expect(teammateSpace.totalPending).toBe(0);
  expect(teammateSpace.totalInProgress).toBe(1);
  expect(
    new Set(teammateSpace.projects[0]?.conversations.map((c) => c.id)),
  ).toEqual(new Set([projWorking, flowRun]));

  // Global admin (even as Space owner without project_members row) never bypasses private isolation.
  session.user = globalAdmin;
  const adminConvs = await getProjectConversations(project.id, false);

  expect(new Set(adminConvs.items.map((c) => c.id))).toEqual(
    new Set([projWorking, flowRun]),
  );
  const adminWork = await getProductWorkOverview(project.id);

  expect(new Set(adminWork.working.map((w) => w.id))).toEqual(
    new Set([projWorking, flowRun]),
  );
  expect(adminWork.pending).toEqual([]);

  const adminSpace = await getSpaceWorkDetails(
    database.db,
    globalAdmin,
    space.id,
  );

  expect(adminSpace.totalWorking).toBe(2);
  expect(adminSpace.totalPending).toBe(0);
  expect(adminSpace.totalInProgress).toBe(1);
  expect(
    new Set(adminSpace.projects[0]?.conversations.map((c) => c.id)),
  ).toEqual(new Set([projWorking, flowRun]));
});

it("Case 2 (VIS-18, EDGE-VIS-11): hides archived scratches when made private and restores them when re-shared without deleting product_run_archives", async () => {
  const author = await createUser("member", null, "no-name");
  const teammate = await createUser("member", "Bob Archive", "bob-arch");
  const project = await seedProjectRow(database.db);

  await addProjectMember(project.id, author.id, "member");
  await addProjectMember(project.id, teammate.id, "member");

  const { runId: projScratch } = await seedScratchRun(database.db, {
    projectId: project.id,
    createdByUserId: author.id,
    visibility: "project",
    status: "Done",
    dialogStatus: "Done",
    name: "Archivable scratch",
  });

  session.user = teammate;
  await setPersonalRunArchive(projScratch, true);

  // Author's active rail still includes projScratch.
  session.user = author;
  expect(
    (await getProjectConversations(project.id, false)).items.map((i) => i.id),
  ).toContain(projScratch);

  // Teammate sees it in archived queries (with fallback email authorName/authorInitials), not active.
  session.user = teammate;
  expect(
    (await getProjectConversations(project.id, false)).items.map((i) => i.id),
  ).not.toContain(projScratch);
  const teammateArchivedPage = await getProjectConversations(project.id, true);

  expect(teammateArchivedPage.items).toHaveLength(1);
  expect(teammateArchivedPage.items[0]).toMatchObject({
    id: projScratch,
    visibility: "project",
    isOwn: false,
    authorName: author.email,
  });
  expect(teammateArchivedPage.items[0]?.authorInitials).toBeTruthy();

  const teammateGlobalArchives = await getArchivedProjectConversations();
  const group = teammateGlobalArchives.find((g) => g.projectId === project.id);

  expect(group?.items).toHaveLength(1);
  expect(group?.items[0]).toMatchObject({
    id: projScratch,
    visibility: "project",
    isOwn: false,
  });

  // Author hides projScratch -> teammate archive queries return empty, DB row preserved.
  await updateScratchRunVisibility({
    db: database.db as Db,
    runId: projScratch,
    viewerUserId: author.id,
    visibility: "private",
  });

  session.user = teammate;
  expect((await getProjectConversations(project.id, false)).items).toEqual([]);
  expect((await getProjectConversations(project.id, true)).items).toEqual([]);
  expect(
    (await getArchivedProjectConversations()).find(
      (g) => g.projectId === project.id,
    ),
  ).toBeUndefined();

  const { rows: archiveRows } = await database.pool.query(
    `SELECT user_id, run_id FROM product_run_archives WHERE user_id = $1 AND run_id = $2`,
    [teammate.id, projScratch],
  );

  expect(archiveRows).toHaveLength(1);

  // Author re-shares -> teammate sees it again in both archived queries.
  await updateScratchRunVisibility({
    db: database.db as Db,
    runId: projScratch,
    viewerUserId: author.id,
    visibility: "project",
  });

  session.user = teammate;
  expect(
    (await getProjectConversations(project.id, true)).items.map((i) => i.id),
  ).toEqual([projScratch]);
  expect(
    (await getArchivedProjectConversations())
      .find((g) => g.projectId === project.id)
      ?.items.map((i) => i.id),
  ).toEqual([projScratch]);
});

it("Case 3 (VIS-15, EDGE-VIS-10): attachProductTaskMaterial enforces pre-receipt 404, lock contention -> run_write_busy, atomic private->project promotion, and NULL-guarded linked_task_id", async () => {
  const author = await createUser("member", "Alice Attach", "alice-att");
  const teammate = await createUser("member", "Bob Attach", "bob-att");
  const globalAdmin = await createUser("admin", "Admin Attach", "adm-att");
  const project = await seedProjectRow(database.db);

  await addProjectMember(project.id, author.id, "member");
  await addProjectMember(project.id, teammate.id, "member");

  const { runId: privScratch } = await seedScratchRun(database.db, {
    projectId: project.id,
    createdByUserId: author.id,
    visibility: "private",
    linkedTaskId: null,
    status: "Done",
    dialogStatus: "Done",
    name: "Private attachable scratch",
  });

  const revisionId = randomUUID();
  const messageId = randomUUID();

  await database.pool.query(
    `INSERT INTO artifact_instances (id, run_id, kind, producer, locator)
     VALUES ($1, $2, 'preview', 'runner', $3)`,
    [
      revisionId,
      privScratch,
      JSON.stringify({ kind: "execution-object", objectId: randomUUID() }),
    ],
  );
  await database.pool.query(
    `INSERT INTO product_artifact_revisions (
       id, run_id, result_id, revision, intent_key, request_digest,
       content_digest, assignment_id, assignment_epoch, turn_id, title, object_id, artifact_id
     ) VALUES ($1, $2, $1, 1, $1, $3, $3, 'fixture-owner', 1, 'fixture-turn', 'Artifact 1', $4, $1)`,
    [revisionId, privScratch, previewDigest, randomUUID()],
  );
  await database.pool.query(
    `INSERT INTO run_messages (id, run_id, sequence, role, content)
     VALUES ($1, $2, 1, 'assistant', 'Pinned answer')`,
    [messageId, privScratch],
  );

  // Pre-seed a conflicting receipt for teammate & globalAdmin to prove authorizeProjectScratchRun runs BEFORE receipt lookup.
  const dummyTaskId = randomUUID();

  await database.pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt)
     VALUES ($1, $2, 99, 'Dummy task', 'Prompt')`,
    [dummyTaskId, project.id],
  );
  const preSeededIntent = "preseeded-intent-key";

  await database.pool.query(
    `INSERT INTO product_task_material_receipts (id, actor_id, project_id, intent_key, request_digest, task_id, material_ids)
     VALUES ($1, $2, $3, $4, $5, $6, jsonb_build_array(gen_random_uuid()::text)),
            ($7, $8, $3, $4, $5, $6, jsonb_build_array(gen_random_uuid()::text))`,
    [
      randomUUID(),
      teammate.id,
      project.id,
      preSeededIntent,
      "f".repeat(64),
      dummyTaskId,
      randomUUID(),
      globalAdmin.id,
    ],
  );

  for (const nonAuthor of [teammate, globalAdmin]) {
    session.user = nonAuthor;
    await expect(
      attachProductTaskMaterial(project.slug, {
        intentKey: preSeededIntent,
        runId: privScratch,
        revisionId,
        destination: { kind: "create", title: "Should fail 404" },
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "run_unavailable" },
    });
  }

  // Verify no extra tasks or materials were created.
  expect(
    (
      await database.pool.query(`SELECT id FROM tasks WHERE project_id = $1`, [
        project.id,
      ])
    ).rows,
  ).toHaveLength(1);

  // Contention on runs FOR NO KEY UPDATE:
  // - non-authors (teammate & globalAdmin) fail immediately with 404 run_unavailable (no 55P03 retry or 409 oracle)
  // - author hits 55P03 -> 409 run_write_busy
  const runHolder = await database.pool.connect();

  try {
    await runHolder.query("BEGIN");
    await runHolder.query(
      `SELECT id FROM runs WHERE id = $1 FOR NO KEY UPDATE`,
      [privScratch],
    );
    for (const nonAuthor of [teammate, globalAdmin]) {
      session.user = nonAuthor;
      for (const destination of [
        { kind: "create" as const, title: "Locked private create" },
        { kind: "attach" as const, taskId: dummyTaskId },
      ]) {
        const startedAt = performance.now();

        await expect(
          attachProductTaskMaterial(project.slug, {
            intentKey: randomUUID(),
            runId: privScratch,
            revisionId,
            destination,
          }),
        ).rejects.toMatchObject({
          code: "PRECONDITION",
          details: { reason: "run_unavailable" },
        });
        expect(performance.now() - startedAt).toBeLessThan(450);
      }
    }

    session.user = author;
    await expect(
      attachProductTaskMaterial(project.slug, {
        intentKey: randomUUID(),
        runId: privScratch,
        revisionId,
        destination: { kind: "create", title: "Busy run" },
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "run_write_busy" },
    });
  } finally {
    await runHolder.query("ROLLBACK");
    runHolder.release();
  }

  // Contention on scratch_runs FOR UPDATE:
  // - non-authors (teammate & globalAdmin) fail immediately with 404 run_unavailable (no 55P03 retry or 409 oracle)
  // - author hits 55P03 -> 409 run_write_busy
  const scratchHolder = await database.pool.connect();

  try {
    await scratchHolder.query("BEGIN");
    await scratchHolder.query(
      `SELECT run_id FROM scratch_runs WHERE run_id = $1 FOR UPDATE`,
      [privScratch],
    );
    for (const nonAuthor of [teammate, globalAdmin]) {
      session.user = nonAuthor;
      for (const destination of [
        { kind: "create" as const, title: "Locked private scratch create" },
        { kind: "attach" as const, taskId: dummyTaskId },
      ]) {
        const startedAt = performance.now();

        await expect(
          attachProductTaskMaterial(project.slug, {
            intentKey: randomUUID(),
            runId: privScratch,
            revisionId,
            destination,
          }),
        ).rejects.toMatchObject({
          code: "PRECONDITION",
          details: { reason: "run_unavailable" },
        });
        expect(performance.now() - startedAt).toBeLessThan(450);
      }
    }

    session.user = author;
    await expect(
      attachProductTaskMaterial(project.slug, {
        intentKey: randomUUID(),
        runId: privScratch,
        revisionId,
        destination: { kind: "create", title: "Busy scratch" },
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "run_write_busy" },
    });
  } finally {
    await scratchHolder.query("ROLLBACK");
    scratchHolder.release();
  }

  const intent = {
    intentKey: randomUUID(),
    runId: privScratch,
    revisionId,
    destination: { kind: "create" as const, title: "Task One" },
  };

  await expect(
    attachProductTaskMaterial(project.slug, intent),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "scratch_share_confirmation_required" },
  });
  expect(
    (
      await database.pool.query(
        "SELECT id FROM product_task_material_receipts WHERE intent_key = $1",
        [intent.intentKey],
      )
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await database.pool.query(
        "SELECT id FROM tasks WHERE project_id = $1 AND title = $2",
        [project.id, intent.destination.title],
      )
    ).rowCount,
  ).toBe(0);

  const firstAttach = await attachProductTaskMaterial(project.slug, {
    ...intent,
    confirmShare: true,
  });

  await expect(
    attachProductTaskMaterial(project.slug, intent),
  ).resolves.toMatchObject({
    receiptId: firstAttach.receiptId,
    replayed: true,
  });

  const { rows: afterFirst } = await database.pool.query<{
    visibility: string;
    visibility_changed_by: string | null;
    visibility_changed_at: Date | null;
    linked_task_id: string | null;
  }>(
    `SELECT visibility, visibility_changed_by, visibility_changed_at, linked_task_id
     FROM scratch_runs WHERE run_id = $1`,
    [privScratch],
  );

  expect(afterFirst[0]).toMatchObject({
    visibility: "project",
    visibility_changed_by: author.id,
    linked_task_id: firstAttach.taskId,
  });
  expect(afterFirst[0]?.visibility_changed_at).toBeInstanceOf(Date);

  // Second attach to an existing task T2 preserves linked_task_id = T1 (NULL-guard).
  await attachProductTaskMaterial(project.slug, {
    intentKey: randomUUID(),
    runId: privScratch,
    revisionId,
    destination: { kind: "attach", taskId: dummyTaskId },
  });

  const { rows: afterSecond } = await database.pool.query<{
    linked_task_id: string | null;
  }>(`SELECT linked_task_id FROM scratch_runs WHERE run_id = $1`, [
    privScratch,
  ]);

  expect(afterSecond[0]?.linked_task_id).toBe(firstAttach.taskId);

  // Re-hiding to private now fails because scratch is linked to a task/material.
  await expect(
    updateScratchRunVisibility({
      db: database.db as Db,
      runId: privScratch,
      viewerUserId: author.id,
      visibility: "private",
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "scratch_linked_to_task" },
  });
});

it("Case 4: guards artifact-read, artifact-target, artifact-feedback, productDiscussionSelection, scratch-source, readProductTaskMaterials, and SharedProductRun", async () => {
  const author = await createUser("member", "Alice Guard", "alice-grd");
  const teammate = await createUser("member", "Bob Guard", "bob-grd");
  const globalAdmin = await createUser("admin", "Admin Guard", "adm-grd");
  const project = await seedProjectRow(database.db);

  await addProjectMember(project.id, author.id, "member");
  await addProjectMember(project.id, teammate.id, "member");

  const { runId: privScratch } = await seedScratchRun(database.db, {
    projectId: project.id,
    createdByUserId: author.id,
    visibility: "private",
    status: "Done",
    dialogStatus: "Done",
    name: "Private artifact scratch",
  });
  const privRevId = randomUUID();
  const privMsgId = randomUUID();

  await database.pool.query(
    `INSERT INTO artifact_instances (id, run_id, kind, producer, locator)
     VALUES ($1, $2, 'preview', 'runner', $3)`,
    [
      privRevId,
      privScratch,
      JSON.stringify({ kind: "execution-object", objectId: randomUUID() }),
    ],
  );
  await database.pool.query(
    `INSERT INTO product_artifact_revisions (
       id, run_id, result_id, revision, intent_key, request_digest,
       content_digest, assignment_id, assignment_epoch, turn_id, title, object_id, artifact_id
     ) VALUES ($1, $2, $1, 1, $1, $3, $3, 'fixture-owner', 1, 'fixture-turn', 'Priv Preview', $4, $1)`,
    [privRevId, privScratch, previewDigest, randomUUID()],
  );
  await database.pool.query(
    `INSERT INTO run_messages (id, run_id, sequence, role, content)
     VALUES ($1, $2, 1, 'assistant', 'Private discussion')`,
    [privMsgId, privScratch],
  );

  const { runId: otherSharedScratch } = await seedScratchRun(database.db, {
    projectId: project.id,
    createdByUserId: author.id,
    visibility: "project",
    status: "Done",
    dialogStatus: "Done",
    name: "Other shared scratch",
  });
  const otherSharedRevId = randomUUID();

  await database.pool.query(
    `INSERT INTO artifact_instances (id, run_id, kind, producer, locator)
     VALUES ($1, $2, 'preview', 'runner', $3)`,
    [
      otherSharedRevId,
      otherSharedScratch,
      JSON.stringify({ kind: "execution-object", objectId: randomUUID() }),
    ],
  );
  await database.pool.query(
    `INSERT INTO product_artifact_revisions (
       id, run_id, result_id, revision, intent_key, request_digest,
       content_digest, assignment_id, assignment_epoch, turn_id, title, object_id, artifact_id
     ) VALUES ($1, $2, $1, 1, $1, $3, $3, 'fixture-owner', 1, 'fixture-turn', 'Other Preview', $4, $1)`,
    [otherSharedRevId, otherSharedScratch, previewDigest, randomUUID()],
  );

  // Non-authors (teammate & globalAdmin) fail closed with 404 run_unavailable / notFound.
  for (const nonAuthor of [teammate, globalAdmin]) {
    session.user = nonAuthor;
    await expect(listProductArtifactLinks(privScratch)).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "run_unavailable" },
    });
    await expect(
      readPinnedProductArtifact(privScratch, privRevId),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "run_unavailable" },
    });
    await expect(
      readProductArtifactTarget({
        actorId: nonAuthor.id,
        projectId: project.id,
        revisionId: privRevId,
        targetId: "1",
        runId: privScratch,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "run_unavailable" },
    });
    await expect(
      readProductArtifactTarget({
        actorId: nonAuthor.id,
        projectId: project.id,
        revisionId: randomUUID(),
        targetId: "1",
        runId: privScratch,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "run_unavailable" },
    });
    await expect(
      readProductArtifactTarget({
        actorId: nonAuthor.id,
        projectId: project.id,
        revisionId: otherSharedRevId,
        targetId: "1",
        runId: privScratch,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "run_unavailable" },
    });
    await expect(
      sendProductFeedback(privScratch, {
        intentKey: randomUUID(),
        revisionId: privRevId,
        targetId: "1",
        comment: "Unauthorized feedback",
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "run_unavailable" },
    });
    await expect(productDiscussionSelection(privScratch)).rejects.toMatchObject(
      {
        code: "PRECONDITION",
        details: { reason: "run_unavailable" },
      },
    );
    await expect(
      SharedProductRun({
        params: Promise.resolve({ runId: privScratch }),
        searchParams: Promise.resolve({}),
      }),
    ).rejects.toThrow(NotFoundSentinelError);
  }

  // readRuntimeObjectContent must NOT have been called for unauthorized readers.
  expect(runtimeObjectMock.readRuntimeObjectContent).not.toHaveBeenCalled();

  // Author can read and render SharedProductRun.
  session.user = author;
  expect(await listProductArtifactLinks(privScratch)).toHaveLength(1);
  expect(await readPinnedProductArtifact(privScratch, privRevId)).toMatchObject(
    { revisionId: privRevId },
  );
  expect(
    await readProductArtifactTarget({
      actorId: author.id,
      projectId: project.id,
      revisionId: privRevId,
      targetId: "1",
      runId: privScratch,
    }),
  ).toMatchObject({ target: { id: "1", label: "Preview target" } });
  expect(await productDiscussionSelection(privScratch)).toMatchObject({
    messageIds: [privMsgId],
  });
  const sharedPageElement = await SharedProductRun({
    params: Promise.resolve({ runId: privScratch }),
    searchParams: Promise.resolve({}),
  });

  expect(sharedPageElement).toBeTruthy();

  // sendProductFeedback: test recordAccepted & catch replay guard when visibility flips mid-flight.
  const { runId: sharedFeedbackRun } = await seedScratchRun(database.db, {
    projectId: project.id,
    createdByUserId: author.id,
    visibility: "project",
    status: "Done",
    dialogStatus: "Done",
    name: "Shared feedback scratch",
  });
  const sharedRevId = randomUUID();

  await database.pool.query(
    `INSERT INTO artifact_instances (id, run_id, kind, producer, locator)
     VALUES ($1, $2, 'preview', 'runner', $3)`,
    [
      sharedRevId,
      sharedFeedbackRun,
      JSON.stringify({ kind: "execution-object", objectId: randomUUID() }),
    ],
  );
  await database.pool.query(
    `INSERT INTO product_artifact_revisions (
       id, run_id, result_id, revision, intent_key, request_digest,
       content_digest, assignment_id, assignment_epoch, turn_id, title, object_id, artifact_id
     ) VALUES ($1, $2, $1, 1, $1, $3, $3, 'fixture-owner', 1, 'fixture-turn', 'Shared Preview', $4, $1)`,
    [sharedRevId, sharedFeedbackRun, previewDigest, randomUUID()],
  );

  // Simulate visibility flipping to private right before recordAccepted runs.
  session.user = teammate;
  sendScratchMessageHook.fn = async (args) => {
    await database.pool.query(
      `UPDATE scratch_runs SET visibility = 'private' WHERE run_id = $1`,
      [args.runId],
    );
    const recordAccepted = args.recordAccepted as (
      tx: Db,
      messageId: string,
      delivery: "prompted" | "steered" | "queued",
    ) => Promise<void>;

    return database.db.transaction((tx) =>
      recordAccepted(tx as unknown as Db, randomUUID(), "prompted"),
    );
  };

  await expect(
    sendProductFeedback(sharedFeedbackRun, {
      intentKey: randomUUID(),
      revisionId: sharedRevId,
      targetId: "1",
      comment: "Mid-flight hide",
    }),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "run_unavailable" },
  });

  // Restore project visibility, seed a feedback receipt for teammate, then simulate visibility flip before catch replay.
  await database.pool.query(
    `UPDATE scratch_runs SET visibility = 'project' WHERE run_id = $1`,
    [sharedFeedbackRun],
  );
  const replayIntent = randomUUID();
  const replayComment = "Replay comment";
  const replayMsgId = randomUUID();

  await database.pool.query(
    `INSERT INTO run_messages (id, run_id, sequence, role, content)
     VALUES ($1, $2, 1, 'user', 'Feedback')`,
    [replayMsgId, sharedFeedbackRun],
  );
  sendScratchMessageHook.fn = async (args) => {
    await database.pool.query(
      `UPDATE scratch_runs SET visibility = 'private' WHERE run_id = $1`,
      [args.runId],
    );
    throw new MaisterError("CRASH", "Simulated transport error");
  };

  // Pre-seed the receipt with a different intent? No, same intentKey would short-circuit BEFORE try{},
  // so to enter try{} and hit catch{}, there is no receipt before try{}, and inside sendScratchUserMessage
  // visibility flips to private and a receipt row exists (or simulated failure enters catch{}).
  // Even without a receipt, catch{} must throw run_unavailable instead of the inner CRASH error!
  await expect(
    sendProductFeedback(sharedFeedbackRun, {
      intentKey: replayIntent,
      revisionId: sharedRevId,
      targetId: "1",
      comment: replayComment,
    }),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "run_unavailable" },
  });

  // scratch-source.ts: follow-up scratch referencing projSource -> passes when project, fails 404 when private.
  const { runId: projSource } = await seedScratchRun(database.db, {
    projectId: project.id,
    createdByUserId: author.id,
    visibility: "project",
    status: "Done",
    dialogStatus: "Done",
    name: "Source scratch",
  });
  const sourceRevId = randomUUID();

  await database.pool.query(
    `INSERT INTO artifact_instances (id, run_id, kind, producer, locator)
     VALUES ($1, $2, 'preview', 'runner', $3)`,
    [
      sourceRevId,
      projSource,
      JSON.stringify({ kind: "execution-object", objectId: randomUUID() }),
    ],
  );
  await database.pool.query(
    `INSERT INTO product_artifact_revisions (
       id, run_id, result_id, revision, intent_key, request_digest,
       content_digest, assignment_id, assignment_epoch, turn_id, title, object_id, artifact_id
     ) VALUES ($1, $2, $1, 1, $1, $3, $3, 'fixture-owner', 1, 'fixture-turn', 'Source Preview', $4, $1)`,
    [sourceRevId, projSource, previewDigest, randomUUID()],
  );

  const { runId: followupScratch } = await seedScratchRun(database.db, {
    projectId: project.id,
    createdByUserId: teammate.id,
    visibility: "project",
    status: "Running",
    dialogStatus: "Running",
    name: "Follow-up scratch",
  });

  await database.pool.query(
    `UPDATE scratch_runs SET product_source = $2::jsonb WHERE run_id = $1`,
    [
      followupScratch,
      JSON.stringify({
        runId: projSource,
        revisionId: sourceRevId,
        digest: previewDigest,
        targetId: "1",
        targetLabel: "Preview target",
      }),
    ],
  );
  const initMsgId = randomUUID();

  await database.pool.query(
    `INSERT INTO run_messages (id, run_id, sequence, role, content)
     VALUES ($1, $2, 1, 'user', 'Iterate on preview')`,
    [initMsgId, followupScratch],
  );

  await expect(
    assertProductScratchSourceAccess(database.db as Db, followupScratch),
  ).resolves.toBeUndefined();
  const followupReader = { kind: "user" as const, userId: teammate.id };
  const { runId: fork } = await seedScratchRun(database.db, {
    projectId: project.id, createdByUserId: teammate.id, visibility: "project",
    status: "Running", dialogStatus: "Running",
  });
  await database.pool.query(
    `INSERT INTO scratch_turn_checkpoints(run_id,source_message_id,ordinal,checkpoint_commit)
     VALUES($1,$2,1,$3)`, [followupScratch, initMsgId, "c".repeat(40)],
  );
  await database.pool.query(
    `UPDATE scratch_runs child SET branch_source_run_id=source.run_id,branch_source_message_id=$2,
      product_source=source.product_source FROM scratch_runs source WHERE source.run_id=$1 AND child.run_id=$3`,
    [followupScratch, initMsgId, fork],
  );
  await expect(assertRunKnowledgeDisclosure(database.db, followupReader, fork)).resolves.toBeUndefined();
  const { tokenId } = await issueToken(
    {
      projectId: project.id,
      name: "Source author Run reader",
      tokenKind: "user",
      ownerUserId: author.id,
      scopes: ["runs:read"],
    },
    database.db,
  );

  await expect(
    assertRunKnowledgeDisclosure(database.db, followupReader, followupScratch),
  ).resolves.toBeUndefined();
  expect(
    await readProductScratchInitialSource(
      database.db as Db,
      followupScratch,
      initMsgId,
    ),
  ).toMatchObject({
    messageId: initMsgId,
    preview: { target: { id: "1", label: "Preview target" } },
  });

  // Author switches projSource to private -> follow-up source access & initial source fail closed.
  await updateScratchRunVisibility({
    db: database.db as Db,
    runId: projSource,
    viewerUserId: author.id,
    visibility: "private",
  });

  await expect(
    assertRunKnowledgeDisclosure(database.db, followupReader, followupScratch),
  ).rejects.toMatchObject({
    details: { reason: "knowledge_reference_unavailable" },
  });
  await expect(
    assertRunKnowledgeDisclosure(
      database.db,
      { kind: "token", tokenId },
      followupScratch,
    ),
  ).resolves.toBeUndefined();
  await expect(assertRunKnowledgeDisclosure(database.db, followupReader, fork)).rejects.toMatchObject({
    details: { reason: "knowledge_reference_unavailable" },
  });
  await expect(assertRunKnowledgeDisclosure(database.db, { kind: "token", tokenId }, fork)).resolves.toBeUndefined();

  await expect(
    assertProductScratchSourceAccess(database.db as Db, followupScratch),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "run_unavailable" },
  });
  await expect(
    readProductScratchInitialSource(
      database.db as Db,
      followupScratch,
      initMsgId,
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "run_unavailable" },
  });

  // readProductTaskMaterials treats orphan or non-author-private scratches as unavailable.
  const orphanRunId = await seedRun(database.db, {
    projectId: project.id,
    runKind: "scratch",
    status: "Done",
    createdByUserId: author.id,
  });
  const matTaskId = randomUUID();
  const orphanMatId = randomUUID();
  const privMatId = randomUUID();
  const projMatId = randomUUID();

  await database.pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt)
     VALUES ($1, $2, 101, 'Materials Task', 'Prompt')`,
    [matTaskId, project.id],
  );
  await database.pool.query(
    `INSERT INTO product_task_materials (id, task_id, run_id, kind, fingerprint, discussion)
     VALUES ($1, $2, $3, 'discussion', $4, '[{"id":"m1","role":"assistant","content":"Orphan"}]'::jsonb),
            ($5, $2, $6, 'discussion', $7, '[{"id":"m2","role":"assistant","content":"Private"}]'::jsonb),
            ($8, $2, $9, 'discussion', $10, '[{"id":"m3","role":"assistant","content":"Shared"}]'::jsonb)`,
    [
      orphanMatId,
      matTaskId,
      orphanRunId,
      `fp-${orphanMatId}`,
      privMatId,
      privScratch,
      `fp-${privMatId}`,
      projMatId,
      sharedFeedbackRun,
      `fp-${projMatId}`,
    ],
  );
  await database.pool.query(
    `UPDATE scratch_runs SET visibility = 'project' WHERE run_id = $1`,
    [sharedFeedbackRun],
  );

  const teammateMaterials = await readProductTaskMaterials(
    matTaskId,
    project.id,
    teammate.id,
  );
  const byMatId = new Map(teammateMaterials.map((m) => [m.id, m]));

  expect(byMatId.get(orphanMatId)).toEqual({
    id: orphanMatId,
    state: "unavailable",
  });
  expect(byMatId.get(privMatId)).toEqual({
    id: privMatId,
    state: "unavailable",
  });
  expect(byMatId.get(projMatId)).toMatchObject({
    id: projMatId,
    state: "available",
  });
});
