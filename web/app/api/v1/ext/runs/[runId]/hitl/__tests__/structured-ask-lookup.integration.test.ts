import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  artifactInstances,
  executionRuntimeObjects,
  flowRevisions,
  hitlMediaUses,
  mediaPublications,
  nodeAttempts,
  flows,
  hitlRequests,
  platformAcpRunners,
  productArtifactRevisions,
  projectMembers,
  projects,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { issueToken } from "@/lib/tokens/issue";
import { createHitlRequest } from "@/lib/runs/hitl-create";
import { bindFormAuthorMedia } from "@/lib/services/structured-ask-media";
import { versionedStructuredAskPublicationSchema } from "@/lib/structured-ask";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { captureKnowledgeSource } from "@/lib/brain/knowledge-source-capture";
import {
  createKnowledgeProposal,
  reviewKnowledgeProposal,
} from "@/lib/brain/knowledge-proposals";
import { git, initRepoWithWorktree } from "@/test-support/git-fixture";
import {
  seedLocalHost,
  seedProject,
  seedRun,
  seedScratchRun,
  seedWorkspace,
} from "@/test-support/execution-host-seed";
import { seedActiveUser } from "@/test-support/librarian-seed";
import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let db: Db;
let database: StartedPostgresTestDb;
let GET_LOOKUP: typeof import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/lookup/[questionId]/route").GET;
let GET_BROWSER_LOOKUP: typeof import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/lookup/[questionId]/route").GET;
let POST_RESPONSE: typeof import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/respond/route").POST;
let GET_HITL: typeof import("@/app/api/v1/ext/runs/[runId]/hitl/route").GET;
let GET_INBOX: typeof import("@/app/api/v1/ext/hitl/route").GET;

const browser = vi.hoisted(() => ({ userId: null as string | null }));

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/auth", () => ({
  auth: async () => (browser.userId ? { user: { id: browser.userId } } : null),
}));

beforeAll(async () => {
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "ext_hitl_lookup_test",
  });
  db = database.db as Db;
  ({ GET: GET_LOOKUP } =
    await import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/lookup/[questionId]/route"));
  ({ GET: GET_BROWSER_LOOKUP } =
    await import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/lookup/[questionId]/route"));
  ({ POST: POST_RESPONSE } =
    await import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/respond/route"));
  ({ GET: GET_HITL } =
    await import("@/app/api/v1/ext/runs/[runId]/hitl/route"));
  ({ GET: GET_INBOX } = await import("@/app/api/v1/ext/hitl/route"));
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

it("projects v2 lookup defaults and recommendations with current browser access", async () => {
  const projectId = await seedProject(database.db);
  const recommendedProjectId = await seedProject(database.db);
  const userId = await seedActiveUser(database.db);

  await db.insert(projectMembers).values([
    { projectId, userId, role: "member" },
    { projectId: recommendedProjectId, userId, role: "member" },
  ]);
  const runId = await seedRun(database.db, {
    projectId,
    runKind: "flow",
    status: "NeedsInput",
  });
  const { projectSessionRunStructuredAsk } =
    await import("@/lib/services/structured-ask-references");
  const readLookup = async () => {
    const projection = await projectSessionRunStructuredAsk(
      db,
      userId,
      { runId, projectId },
      {
        kind: "structured_ask",
        version: 2,
        sections: [
          {
            title: "Review",
            questions: [
              {
                id: "project",
                label: "Project",
                type: "lookup",
                mode: "single",
                required: true,
                defaultValue: projectId,
                recommended: recommendedProjectId,
                source: { kind: "server", catalog: "projects" },
              },
              {
                id: "attachment",
                label: "Reference image",
                type: "image",
                required: false,
              },
            ],
          },
        ],
      },
    );

    const field = projection?.schema.sections[0].questions[0];
    if (field?.type !== "lookup") throw new Error("Projected lookup field is missing");

    return field;
  };

  expect(await readLookup()).toMatchObject({
    defaultValue: projectId,
    recommended: recommendedProjectId,
  });
  await db
    .delete(projectMembers)
    .where(eq(projectMembers.projectId, recommendedProjectId));
  const afterRevocation = await readLookup();

  expect(afterRevocation).toMatchObject({ defaultValue: projectId });
  expect(afterRevocation.recommended).toBeUndefined();
});

it("R1-03 resolves a lookup on the exact Run question under live personal-token access", async () => {
  const projectId = await seedProject(database.db);
  const user = await seedActiveUser(database.db);

  await db
    .insert(projectMembers)
    .values({ projectId, userId: user, role: "member" });
  const runId = await seedRun(database.db, {
    projectId,
    runKind: "flow",
    status: "NeedsInput",
  });
  const hitlRequestId = randomUUID();
  const token = await issueToken(
    {
      projectId: null,
      ownerUserId: user,
      name: "Lookup reader",
      tokenKind: "user",
      scopes: ["hitl:read"],
    },
    db,
  );
  const questionId = "language";

  await db.insert(hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId: "ask",
    kind: "form",
    prompt: "Choose a language",
    schema: {
      structuredAsk: {
        kind: "structured_ask",
        version: 1,
        sections: [
          {
            title: "Localization",
            questions: [
              {
                id: questionId,
                type: "lookup",
                label: "Language",
                required: true,
                mode: "single",
                source: {
                  kind: "static",
                  options: [
                    { id: "en", label: "English" },
                    { id: "ru", label: "Russian" },
                  ],
                },
              },
            ],
          },
        ],
      },
    },
  });

  const read = (q: string, cursor?: string) => {
    const url = new URL(
      `http://localhost/api/v1/ext/runs/${runId}/hitl/${hitlRequestId}/lookup/${questionId}`,
    );

    url.searchParams.set("q", q);
    url.searchParams.set("limit", "1");
    if (cursor) url.searchParams.set("cursor", cursor);
    const req = new NextRequest(url, {
      headers: { authorization: `Bearer ${token.secret}` },
    });

    return GET_LOOKUP(req, {
      params: Promise.resolve({ runId, hitlRequestId, questionId }),
    });
  };
  const first = await read("");

  expect(first.status).toBe(200);
  expect(first.headers.get("cache-control")).toBe("private, no-store");
  const page = await first.json();

  expect(page.items).toEqual([{ id: "en", label: "English" }]);
  expect(page.nextCursor).toEqual(expect.any(String));
  expect(await (await read("", page.nextCursor)).json()).toEqual({
    items: [{ id: "ru", label: "Russian" }],
    nextCursor: null,
  });
  expect((await read("Russian", page.nextCursor)).status).toBe(400);
  await db.delete(projectMembers).where(eq(projectMembers.userId, user));
  const denied = await read("");

  expect([403, 404]).toContain(denied.status);
  expect(await denied.text()).not.toContain("English");
});

it("gives private Scratch lookup options only to their author through either reader", async () => {
  const projectId = await seedProject(database.db);
  const authorId = await seedActiveUser(database.db);
  const teammateId = await seedActiveUser(database.db);

  await db.insert(projectMembers).values([
    { projectId, userId: authorId, role: "member" },
    { projectId, userId: teammateId, role: "member" },
  ]);

  const { runId } = await seedScratchRun(database.db, {
    projectId,
    createdByUserId: authorId,
    visibility: "private",
    status: "NeedsInput",
    dialogStatus: "NeedsInput",
  });
  const hitlRequestId = randomUUID();
  const questionId = "selection";
  const item = { id: "draft", label: "Private draft option" };

  await db.insert(hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId: "ask",
    kind: "form",
    prompt: "Choose a draft",
    schema: {
      structuredAsk: {
        kind: "structured_ask",
        version: 1,
        sections: [
          {
            title: "Drafts",
            questions: [
              {
                id: questionId,
                type: "lookup",
                label: "Select a draft",
                required: true,
                mode: "single",
                source: { kind: "static", options: [item] },
              },
            ],
          },
        ],
      },
    },
  });

  async function readAs(userId: string): Promise<[Response, Response]> {
    const token = await issueToken(
      {
        projectId: null,
        ownerUserId: userId,
        name: "Scratch lookup reader",
        tokenKind: "user",
        scopes: ["hitl:read"],
      },
      db,
    );
    const path = `runs/${runId}/hitl/${hitlRequestId}/lookup/${questionId}`;
    const params = {
      params: Promise.resolve({ runId, hitlRequestId, questionId }),
    };

    browser.userId = userId;

    try {
      return await Promise.all([
        GET_BROWSER_LOOKUP(
          new NextRequest(`http://localhost/api/${path}`),
          params,
        ),
        GET_LOOKUP(
          new NextRequest(`http://localhost/api/v1/ext/${path}`, {
            headers: { authorization: `Bearer ${token.secret}` },
          }),
          params,
        ),
      ]);
    } finally {
      browser.userId = null;
    }
  }

  for (const response of await readAs(authorId)) {
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ items: [item], nextCursor: null });
  }
  const [browserDenied, tokenDenied] = await readAs(teammateId);

  for (const [response, message] of [
    [browserDenied, "Lookup question is unavailable"],
    [tokenDenied, "resource not found"],
  ] as const) {
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      code: "NOT_FOUND",
      message,
    });
  }
});

it("R1-03 refuses a real but cross-project task as a lookup answer without claiming the request", async () => {
  const projectId = await seedProject(database.db);
  const otherProjectId = await seedProject(database.db);
  const user = await seedActiveUser(database.db);

  await db
    .insert(projectMembers)
    .values({ projectId, userId: user, role: "member" });
  const runId = await seedRun(database.db, {
    projectId,
    runKind: "flow",
    status: "NeedsInput",
  });
  const hitlRequestId = randomUUID();
  const taskId = randomUUID();
  const visibleTaskId = randomUUID();
  await db
    .insert(tasks)
    .values({
      id: visibleTaskId,
      projectId,
      number: 1,
      title: "Release task",
      prompt: "Help with rollout",
    });
  const [visibleProject] = await db
    .select({ key: projects.taskKey })
    .from(projects)
    .where(eq(projects.id, projectId));
  const [hiddenProject] = await db
    .select({ key: projects.taskKey })
    .from(projects)
    .where(eq(projects.id, otherProjectId));
  const visibleReference = { kind: "task", key: visibleProject.key + "-1" };
  const hiddenReference = { kind: "task", key: hiddenProject.key + "-1" };

  await db.insert(tasks).values({
    id: taskId,
    projectId: otherProjectId,
    number: 1,
    title: "Other task",
    prompt: "Other work",
  });
  const token = await issueToken(
    {
      projectId: null,
      ownerUserId: user,
      name: "Lookup answerer",
      tokenKind: "user",
      scopes: ["hitl:read", "hitl:respond:human", "tasks:read"],
    },
    db,
  );

  await db.insert(hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId: "ask",
    kind: "form",
    prompt: "Choose the task",
    schema: {
      structuredAsk: {
        kind: "structured_ask",
        version: 1,
        contextRefs: [visibleReference, hiddenReference],
        sections: [
          {
            title: "Delivery",
            questions: [
              {
                id: "task",
                label: "Task",
                type: "lookup",
                mode: "single",
                required: true,
                recommended: visibleTaskId,
                source: { kind: "server", catalog: "tasks" },
              },
            ],
          },
        ],
      },
    },
  });
  const url = `http://localhost/api/v1/ext/runs/${runId}/hitl`;
  const auth = { authorization: "Bearer " + token.secret };
  const listed = await GET_HITL(new NextRequest(url, { headers: auth }), {
    params: Promise.resolve({ runId }),
  });
  expect(listed.status).toBe(200);
  expect(await listed.json()).toMatchObject({
    hitl: [
      {
        hitlRequestId,
        structuredAsk: {
          contextRefs: [visibleReference],
          sections: [
            { questions: [{ id: "task", recommended: visibleTaskId }] },
          ],
        },
      },
    ],
  });
  const found = await GET_LOOKUP(
    new NextRequest(url + "/" + hitlRequestId + "/lookup/task?q=Release", {
      headers: auth,
    }),
    {
      params: Promise.resolve({ runId, hitlRequestId, questionId: "task" }),
    },
  );
  expect(await found.json()).toEqual({
    items: [{ id: visibleTaskId, label: "Release task" }],
    nextCursor: null,
  });
  const request = new NextRequest(
    `http://localhost/api/v1/ext/runs/${runId}/hitl/${hitlRequestId}/respond`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token.secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ response: { answers: { task: taskId } } }),
    },
  );
  const response = await POST_RESPONSE(request, {
    params: Promise.resolve({ runId, hitlRequestId }),
  });

  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({
    code: "NEEDS_INPUT",
    details: { reason: "structured_ask_option_unavailable" },
  });
  const [row] = await db
    .select()
    .from(hitlRequests)
    .where(eq(hitlRequests.id, hitlRequestId));

  expect(row).toMatchObject({
    response: null,
    answerAttribution: null,
    respondedAt: null,
  });
});

it("R1-03 applies each catalog grant to live scoped results in one project", async () => {
  const root = await mkdtemp(join(tmpdir(), "r1-lookup-catalogs-"));
  try {
    const { repoPath, worktreePath, branch } = await initRepoWithWorktree(root);
    await writeFile(join(repoPath, "release.md"), "Release checklist");
    await writeFile(join(repoPath, ".env.example"), "PRIVATE_VALUE=example");
    await git(repoPath, "add", "release.md", ".env.example");
    await git(repoPath, "commit", "-m", "Seed a repository tree");
    const baseCommit = await git(repoPath, "rev-parse", "HEAD");
    const projectId = await seedProject(database.db, { repoPath });
    const userId = await seedActiveUser(database.db);
    await db
      .insert(projectMembers)
      .values({ projectId, userId, role: "owner" });
    await db
      .update(projects)
      .set({ brainEnabled: true })
      .where(eq(projects.id, projectId));
    const runId = await seedRun(database.db, {
      projectId,
      status: "NeedsInput",
      runKind: "flow",
    });
    const workspaceId = await seedWorkspace(database.db, {
      projectId,
      runId,
      worktreePath,
      parentRepoPath: repoPath,
      branch,
    });
    await db
      .update(workspaces)
      .set({ baseCommit })
      .where(eq(workspaces.id, workspaceId));
    const allocator = await seedRun(database.db, {
      projectId,
      runKind: "agent",
      agentWorkspace: "worktree",
      workspaceMode: "shared",
      rootRunId: runId,
    });
    const receiver = await seedRun(database.db, {
      projectId,
      runKind: "agent",
      agentWorkspace: "worktree",
      workspaceMode: "shared",
      rootRunId: runId,
      status: "NeedsInput",
    });

    await db
      .update(workspaces)
      .set({ runId: allocator })
      .where(eq(workspaces.id, workspaceId));
    const runnerId = randomUUID();
    await db
      .insert(platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "claude"));
    const taskId = randomUUID();
    await db
      .insert(tasks)
      .values({
        id: taskId,
        projectId,
        number: 1,
        title: "Review the release",
        prompt: "Prepare rollout",
      });
    const flowId = randomUUID();
    const revisionId = randomUUID();
    const manifest = {
      schemaVersion: 1,
      name: "release-review",
      compat: { engine_min: "1.1.0" },
      nodes: [
        {
          id: "review",
          type: "ai_coding",
          action: { prompt: "Review the release" },
        },
      ],
    };
    await db.insert(flowRevisions).values({
      id: revisionId,
      flowRefId: "release-review",
      source: repoPath,
      versionLabel: "v1",
      resolvedRevision: baseCommit,
      manifestDigest: "a".repeat(64),
      schemaVersion: 1,
      manifest,
      engineMin: "1.1.0",
      installedPath: repoPath,
      packageStatus: "Installed",
      setupStatus: "not_required",
    });
    await db.insert(flows).values({
      id: flowId,
      projectId,
      flowRefId: "release-review",
      source: repoPath,
      version: "v1",
      schemaVersion: 1,
      installedPath: repoPath,
      manifest,
      enabledRevisionId: revisionId,
      enablementState: "Enabled",
      trustStatus: "trusted_by_policy",
    });
    const principal = { kind: "user" as const, userId };
    const owner = { kind: "project" as const, projectId };
    const capture = await captureKnowledgeSource(db, principal, {
      owner,
      title: "Release evidence",
      content: "The test environment covers the release path.",
      idempotencyKey: "capture:" + runId,
    });
    const proposal = await createKnowledgeProposal(db, {
      kind: "knowledge_add",
      principal,
      owner,
      idempotencyKey: "propose:" + runId,
      draft: {
        title: "Release path",
        assertion: "The test environment covers the release path.",
        kind: "observation",
        basis: "observed",
        evidence: [
          {
            relation: "supports",
            reference: { kind: "witness", id: capture.witness.id },
          },
        ],
        limitations: [],
        missingEvidence: [],
      },
    });
    await reviewKnowledgeProposal(db, {
      proposalId: proposal.id,
      principal,
      decision: "accept",
      expectedRevision: proposal.revision,
      reason: "Keep the verified release evidence.",
      idempotencyKey: "review:" + runId,
    });
    const [published] = await database.pool
      .query<{ published_record_id: string }>(
        "SELECT published_record_id FROM brain_proposals WHERE id=$1",
        [proposal.id],
      )
      .then(({ rows }) => rows);
    const otherProjectId = await seedProject(database.db);
    const [otherProject] = await db.select({ key: projects.taskKey })
      .from(projects).where(eq(projects.id, otherProjectId));
    await db.insert(tasks).values({
      id: randomUUID(), projectId: otherProjectId, number: 1, title: "Private release", prompt: "Review",
    });
    const [project] = await db.select({ key: projects.taskKey })
      .from(projects).where(eq(projects.id, projectId));
    const taskRef = { kind: "task", key: `${project.key}-1` };
    const brainRef = { kind: "brain_record", recordId: published.published_record_id, revisionId: "1" };
    const { projectSessionRunStructuredAsk } = await import("@/lib/services/structured-ask-references");
    const visible = await projectSessionRunStructuredAsk(db, userId, { runId: receiver, projectId }, {
      kind: "structured_ask", version: 2, sections: [{ title: "Review", questions: [{
        id: "ready", type: "boolean", label: "Ready?", required: true,
        contextRefs: [taskRef, brainRef, { ...brainRef, revisionId: "2" },
          { kind: "task", key: `${otherProject.key}-1` }],
      }] }],
    });
    expect(visible?.schema.sections[0].questions[0]).toMatchObject({ contextRefs: [taskRef, brainRef] });
    const catalogIds = {
      projects: projectId,
      tasks: taskId,
      branches: "main",
      repo_files: "release.md",
      users: userId,
      runners: runnerId,
      flows: flowId,
      brain_records: published.published_record_id,
    };
    const hitlRequestId = randomUUID();
    await db.insert(hitlRequests).values({
      id: hitlRequestId,
      runId: receiver,
      stepId: "review",
      kind: "form",
      prompt: "Select release evidence",
      schema: {
        structuredAsk: {
          kind: "structured_ask",
          version: 1,
          sections: [
            {
              title: "Release",
              questions: Object.keys(catalogIds).map((catalog) => ({
                id: catalog,
                label: catalog,
                type: "lookup",
                mode: "single",
                required: false,
                source: { kind: "server", catalog },
              })),
            },
          ],
        },
      },
    });
    const weak = await issueToken(
      {
        projectId: null,
        ownerUserId: userId,
        name: "Question reader",
        tokenKind: "user",
        scopes: ["hitl:read"],
      },
      db,
    );
    const full = await issueToken(
      {
        projectId: null,
        ownerUserId: userId,
        name: "Release reader",
        tokenKind: "user",
        scopes: [
          "hitl:read",
          "projects:read",
          "tasks:read",
          "hitl:lookup:repo",
          "runners:read",
          "flows:read",
          "knowledge:read",
        ],
      },
      db,
    );
    const read = (secret: string, questionId: string, query = "") =>
      GET_LOOKUP(
        new NextRequest(
          `http://localhost/api/v1/ext/runs/${receiver}/hitl/${hitlRequestId}/lookup/${questionId}${query}`,
          { headers: { authorization: "Bearer " + secret } },
        ),
        {
          params: Promise.resolve({
            runId: receiver,
            hitlRequestId,
            questionId,
          }),
        },
      );

    const selected = new URLSearchParams([
      ["selectedId", String(catalogIds.tasks)],
      ["selectedId", randomUUID()],
    ]);
    expect(await (await read(full.secret, "tasks", "?" + selected)).json()).toEqual({
      items: [{ id: catalogIds.tasks, label: expect.any(String) }],
      nextCursor: null,
    });
    expect((await read(weak.secret, "tasks", "?" + selected)).status).toBe(403);

    expect((await read(full.secret, "tasks", "?" + selected + "&q=other")).status).toBe(400);

    for (const [catalog, id] of Object.entries(catalogIds)) {
      expect((await read(weak.secret, catalog)).status, catalog).toBe(403);
      const allowed = await read(full.secret, catalog);
      expect(allowed.status, catalog).toBe(200);
      const page = await allowed.json();
      expect(page.items, catalog).toContainEqual({
        id,
        label: expect.any(String),
      });
      if (catalog === "repo_files")
        expect(page.items).not.toContainEqual(
          expect.objectContaining({ id: ".env.example" }),
        );
    }

    await db
      .update(projectMembers)
      .set({ role: "viewer" })
      .where(eq(projectMembers.userId, userId));
    for (const catalog of ["branches", "repo_files"] as const) {
      const denied = await read(full.secret, catalog);
      expect(denied.status, catalog).toBe(403);
      expect(await denied.text()).not.toContain(
        catalogIds[catalog],
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("R1-03 never retargets a pinned worktree hunk after the same lines change", async () => {
  const root = await mkdtemp(join(tmpdir(), "r1-lookup-hunk-"));
  try {
    const { repoPath, worktreePath, branch } = await initRepoWithWorktree(root);
    await writeFile(join(worktreePath, "README.md"), "Unchanged style guide\n");
    await git(worktreePath, "add", "--", "README.md");
    await git(worktreePath, "commit", "-q", "-m", "Add style guide");
    const baseCommit = await git(worktreePath, "rev-parse", "HEAD");
    const path = "review.md";
    await writeFile(join(worktreePath, path), "Original question context\n");
    const projectId = await seedProject(database.db, { repoPath });
    const userId = await seedActiveUser(database.db);
    await db
      .insert(projectMembers)
      .values({ projectId, userId, role: "owner" });
    const runId = await seedRun(database.db, {
      projectId,
      status: "NeedsInput",
      runKind: "flow",
    });
    const workspaceId = await seedWorkspace(database.db, {
      projectId,
      runId,
      worktreePath,
      parentRepoPath: repoPath,
      branch,
    });
    await db
      .update(workspaces)
      .set({ baseCommit })
      .where(eq(workspaces.id, workspaceId));
    const hitlRequestId = randomUUID();
    const reference = { kind: "hunk", path, startLine: 1, endLine: 1 };
    await db.transaction((tx) =>
      createHitlRequest(tx, {
        id: hitlRequestId,
        runId,
        stepId: "review",
        kind: "form",
        prompt: "Look at this hunk",
        schema: {
          structuredAsk: {
            kind: "structured_ask",
            version: 1,
            contextRefs: [reference],
            sections: [
              {
                title: "Review",
                questions: [
                  {
                    id: "ready",
                    type: "boolean",
                    label: "Ready?",
                    required: true,
                  },
                ],
              },
            ],
          },
        },
      }),
    );
    const token = await issueToken(
      {
        projectId: null,
        ownerUserId: userId,
        name: "Review evidence",
        tokenKind: "user",
        scopes: ["hitl:read", "hitl:inbox:read", "runs:changes:read"],
      },
      db,
    );
    const headers = { authorization: "Bearer " + token.secret };
    const readRun = async () => {
      const result = await GET_HITL(
        new NextRequest(`http://localhost/api/v1/ext/runs/${runId}/hitl`, {
          headers,
        }),
        { params: Promise.resolve({ runId }) },
      );
      expect(result.status).toBe(200);
      const { hitl } = await result.json();

      return hitl.find((item: { hitlRequestId: string }) => item.hitlRequestId === hitlRequestId).structuredAsk;
    };
    const readInbox = async () => {
      const result = await GET_INBOX(
        new NextRequest("http://localhost/api/v1/ext/hitl", { headers }),
      );

      expect(result.status).toBe(200);
      const { items } = await result.json();

      return items.find(
        (item: { hitlRequestId: string }) =>
          item.hitlRequestId === hitlRequestId,
      ).structuredAsk;
    };

    const { projectSessionRunStructuredAsk, readPinnedStructuredAskContext } = await import("@/lib/services/structured-ask-references");
    const openContext = () => readPinnedStructuredAskContext(db, userId, runId, hitlRequestId, {
      path, startLine: "1", endLine: "1",
    });
    expect(await openContext()).toEqual({
      ref: reference, patch: expect.stringContaining("+Original question context"),
    });
    const literalId = randomUUID();
    const literalRef = { kind: "workspace_file", path: "README.md" };
    await db.transaction((tx) => createHitlRequest(tx, {
      id: literalId, runId, kind: "form", stepId: "layout", prompt: "Review the source",
      schema: {
        kind: "structured_ask", version: 2, sections: [{
          title: "Review", questions: [{
            id: "approve", type: "boolean", label: "Approve?", required: true,
            contextRefs: [literalRef],
          }],
        }],
      },
    }));
    const openLiteral = () => readPinnedStructuredAskContext(db, userId, runId, literalId, {
      path: literalRef.path, representation: "file",
    });
    const readme = await readFile(join(worktreePath, literalRef.path), "utf8");
    expect(await openLiteral()).toEqual({ ref: literalRef, patch: readme });
    const stored = (await db.select({ schema: hitlRequests.schema }).from(hitlRequests)
      .where(eq(hitlRequests.id, literalId)))[0].schema;
    const projectLiteral = () => projectSessionRunStructuredAsk(db, userId, { runId, projectId }, stored);
    expect((await projectLiteral())?.schema.sections[0].questions[0]).toMatchObject({ contextRefs: [literalRef] });
    const pinned = await readRun();
    expect(pinned).toMatchObject({ contextRefs: [reference] });
    expect(await readInbox()).toEqual(pinned);
    await writeFile(
      join(worktreePath, path),
      "Different content on the same line\n",
    );
    expect(await openContext()).toBeNull();
    expect.soft((await projectLiteral())?.schema.sections[0].questions[0]).toMatchObject({ contextRefs: [literalRef] });
    await expect.soft(openLiteral()).rejects.toMatchObject({
      code: "CONFLICT", details: { reason: "stale_witness" },
    });
    expect(await readRun()).not.toHaveProperty("contextRefs");
    expect(await readInbox()).not.toHaveProperty("contextRefs");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("opens one v2 Run question by pinning a live same-Run author seal", async () => {
  const projectId = await seedProject(database.db);
  const userId = await seedActiveUser(database.db);
  await db.insert(projectMembers).values({ projectId, userId, role: "member" });
  const runId = await seedRun(database.db, { projectId, runKind: "flow" });
  const otherRunId = await seedRun(database.db, { projectId, runKind: "flow" });
  const host = await seedLocalHost(database.db);
  const objectId = randomUUID();
  const attachmentId = randomUUID();
  const artifactId = randomUUID();
  const revisionId = randomUUID();
  const producerId = randomUUID();
  await db.insert(nodeAttempts).values({
    id: producerId, runId, nodeId: "render", nodeType: "ai_coding",
    attempt: 1, status: "Succeeded",
  });
  const digest = "d".repeat(64);
  const now = new Date();
  await db.insert(executionRuntimeObjects).values({
    id: objectId, runId, executionHostId: host.id, kind: "diagnostic",
    logicalName: "fixture.json", mimeType: "application/json",
    generation: 1, retentionClass: "run", state: "available",
    sizeBytes: 2n, sha256: digest, sealedAt: now,
  });
  await db.insert(mediaPublications).values({
    id: attachmentId, runId, producerScope: "flow:fixture",
    intentKey: "layout", requestDigest: digest, sourceKind: "named_output",
    sourceWitness: { attemptId: producerId, outputName: "layout" },
    reservedObjectId: objectId, objectId, generation: 1, sizeBytes: 2n, sha256: digest,
    verifiedMediaType: "application/json", state: "available",
  });
  await db.insert(artifactInstances).values({
    id: artifactId, runId, kind: "preview", producer: "runner", visibility: "shared",
    locator: { kind: "execution-object", objectId },
  });
  await db.insert(productArtifactRevisions).values({
    id: revisionId, runId, resultId: randomUUID(), revision: 1, intentKey: "layout",
    requestDigest: digest, contentDigest: digest, title: "Layout",
    assignmentId: randomUUID(), assignmentEpoch: 1, turnId: randomUUID(), objectId, artifactId,
  });
  const id = randomUUID();
  const values = {
    id, runId, kind: "form" as const, stepId: "review", prompt: "Approve?",
    schema: {
      kind: "structured_ask", version: 2, sections: [{
        title: "Layout",
        questions: [{
          id: "approve", type: "boolean", label: "Approve?", required: true,
          attachments: [
            { kind: "run_attachment", attachmentId: "layoutSlot" },
            { kind: "product_artifact_revision", revisionId },
          ],
        }],
      }],
    },
  };
  const form = versionedStructuredAskPublicationSchema.parse(values.schema);
  if (form.version !== 2) throw new Error("Expected a v2 fixture");
  const bind = (output: string) => bindFormAuthorMedia(db, runId, form, {
    layoutSlot: { node: "render", output },
  });
  await expect(bind("missing")).rejects.toMatchObject({
    details: { reason: "author_material_unavailable" },
  });
  const bound = { ...values, schema: await bind("layout") };
  await db.transaction((tx) => createHitlRequest(tx, bound));
  expect(await db.select().from(hitlMediaUses).where(eq(hitlMediaUses.requestId, id)))
    .toEqual(expect.arrayContaining([
      expect.objectContaining({ fieldId: "approve", ordinal: 0, role: "author", publicationId: attachmentId }),
      expect.objectContaining({ fieldId: "approve", ordinal: 1, role: "author", productRevisionId: revisionId }),
    ]));

  const { projectSessionRunStructuredAsk } = await import("@/lib/services/structured-ask-references");
  const projectQuestion = () => projectSessionRunStructuredAsk(db, userId, { runId, projectId }, bound.schema);
  expect((await projectQuestion())?.schema.sections[0].questions[0]).toMatchObject({
    attachments: [{ kind: "run_attachment", attachmentId }, { kind: "product_artifact_revision", revisionId }],
  });
  await db.update(projectMembers).set({ role: "viewer" }).where(eq(projectMembers.userId, userId));
  const boardOnly = (await projectQuestion())?.schema.sections[0].questions[0];
  expect(boardOnly).toMatchObject({ id: "approve", label: "Approve?" });
  expect(boardOnly).not.toHaveProperty("attachments");

  const deniedId = randomUUID();
  await expect(db.transaction((tx) => createHitlRequest(tx, { ...bound, id: deniedId, runId: otherRunId })))
    .rejects.toMatchObject({ details: { reason: "author_material_unavailable" } });
  expect(await db.select().from(hitlRequests).where(eq(hitlRequests.id, deniedId))).toEqual([]);
});
