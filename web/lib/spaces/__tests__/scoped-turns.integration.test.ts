import type { SessionUser } from "@/lib/authz";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host/client";
import type { SpaceDb } from "../access";

import { createHash, randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { eq, sql } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import { objectDigest } from "../../../../runtime/object-integrity";

import { insertActivePrincipal } from "@/test-support/active-principal";
import { createDirectKnowledgeRecord } from "@/lib/brain/knowledge-direct";
import { captureKnowledgeSource } from "@/lib/brain/knowledge-source-capture";
import {
  executionAssignments,
  projectTokens,
  runs,
  spaceDiscussionEvents,
  spaceDiscussionMessages,
  spaceDiscussions,
  spaceDiscussionTurnSources,
  spaceDiscussionTurns,
  tokenAuditLog,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { bindMediaPublicationSeal, reserveMediaPublication } from "@/lib/execution-host/media-publication-evidence";
import { publishRuntimeObject } from "@/lib/execution-host/runtime-objects";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import { seedProjectRow, seedRun, seedWorkspace } from "@/test-support/execution-host-seed";
import { git, initRepoWithWorktree } from "@/test-support/git-fixture";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { addProjectMember, seedLibrarianPlatform } from "@/test-support/librarian-seed";
import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let mockedSessionUser: SessionUser | null = null;
let fake: FakeExecutionHost;
let hosts: ExecutionHosts;

vi.mock("@/lib/db/client", () => ({
  getDb: () => database.db,
}));

vi.mock("@/lib/authz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/authz")>();

  return {
    ...actual,
    requireActiveSession: vi.fn(async () => {
      if (!mockedSessionUser) {
        const { MaisterError } = await import("@/lib/errors");

        throw new MaisterError("UNAUTHENTICATED", "Not signed in");
      }

      return mockedSessionUser;
    }),
  };
});

let createSpace: typeof import("../store").createSpace;
let setSpaceMember: typeof import("../store").setSpaceMember;
let withdrawSpaceProject: typeof import("../store").withdrawSpaceProject;
let issueSpaceLibrarianTurnToken: typeof import("../turn-authority").issueSpaceLibrarianTurnToken;
let revokeSpaceLibrarianTurnToken: typeof import("../turn-authority").revokeSpaceLibrarianTurnToken;
let dispatchSpaceDiscussionTurn: typeof import("../scoped-turns").dispatchSpaceDiscussionTurn;
let actOnSpaceDiscussionTurn: typeof import("../scoped-turns").actOnSpaceDiscussionTurn;
let failSpaceDiscussionTurnForHostLoss: typeof import("../scoped-turns").failSpaceDiscussionTurnForHostLoss;
let reconcileSpaceDiscussionTurns: typeof import("../scoped-turns").reconcileSpaceDiscussionTurns;
let settleSpaceDiscussionTurnInTx: typeof import("../scoped-turns").settleSpaceDiscussionTurnInTx;
let spaceLibrarianAllowedToolNames: typeof import("../toolset").spaceLibrarianAllowedToolNames;
let issueToken: typeof import("@/lib/tokens/issue").issueToken;
let verifyToken: typeof import("@/lib/tokens/verify").verifyToken;
let handleExt: typeof import("@/lib/tokens/ext-handler").handleExt;
let knowledgeSearchRoute: typeof import("@/app/api/v1/ext/knowledge/route").GET;
let knowledgeGetRoute: typeof import("@/app/api/v1/ext/knowledge/[recordId]/route").GET;
let knowledgeFoldersRoute: typeof import("@/app/api/v1/ext/knowledge/folders/route").GET;
let knowledgeConnectionsRoute: typeof import("@/app/api/v1/ext/knowledge/[recordId]/connections/route").GET;
let knowledgeResultRoute: typeof import("@/app/api/v1/ext/knowledge/results/[runId]/[revision]/route").GET;
let knowledgeWitnessRoute: typeof import("@/app/api/v1/ext/knowledge/witnesses/[witnessId]/route").GET;
let listDiscussionMessages: typeof import("../conversations").listSpaceDiscussionMessages;
let projectTranscriptEvent: typeof import("@/lib/execution-host/events/transcript-projector").projectTranscriptEvent;
let authorizeRuntimeObjectActor: typeof import("@/lib/execution-host/runtime-object-access").authorizeRuntimeObjectActor;
let authorizeRuntimeObjectContentActor: typeof import("@/lib/execution-host/runtime-object-access").authorizeRuntimeObjectContentActor;
let getRunStreamRoute: typeof import("@/app/api/runs/[runId]/stream/route").GET;
let getRunTranscriptRoute: typeof import("@/app/api/runs/[runId]/transcript/route").GET;
let getRunArtifactsRoute: typeof import("@/app/api/runs/[runId]/artifacts/route").GET;

async function insertUser(
  role: "admin" | "member" | "viewer" = "member",
  name?: string,
): Promise<SessionUser> {
  return insertActivePrincipal(database.db, { role, name });
}

async function removeProjectMember(
  projectId: string,
  userId: string,
): Promise<void> {
  await database.pool.query(
    `DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`,
    [projectId, userId],
  );
}

async function insertTask(
  projectId: string,
  number: number,
  title: string,
): Promise<string> {
  const id = randomUUID();

  await database.pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, status)
     VALUES ($1, $2, $3, $4, $5, 'Backlog')`,
    [id, projectId, number, title, `Prompt for ${title}`],
  );

  return id;
}

async function seedSpaceDiscussionWithTurn(input: {
  spaceId: string;
  actorId: string;
  title?: string;
  userBody: string;
  selectedProjectIds: string[];
  scopeGeneration?: number;
  priorMessages?: Array<{
    seq: bigint;
    role: "user" | "assistant";
    authorUserId: string | null;
    body: string;
    restrictedOnBind?: boolean;
    visibilityRefs?: Array<{
      sourceKind:
        | "board"
        | "brain"
        | "repo_file"
        | "artifact"
        | "discussion"
        | "reference";
      projectId: string | null;
      sourceId: string;
      sourceRevision: string | null;
    }>;
  }>;
}): Promise<{
  discussionId: string;
  triggerMessageId: string;
  turnId: string;
}> {
  const discussionId = randomUUID();
  const scopeGeneration = input.scopeGeneration ?? 1;

  await database.db.insert(spaceDiscussions).values({
    id: discussionId,
    scopeKind: "space",
    spaceId: input.spaceId,
    projectId: null,
    ownerUserId: null,
    title: input.title ?? "Scoped discussion",
    status: "open",
    scopeGeneration,
    contextEpoch: 1,
    lastEventSeq: 0n,
    revision: 1,
    createdByUserId: input.actorId,
  });

  let maxSeq = 0n;

  for (const prior of input.priorMessages ?? []) {
    await database.db.insert(spaceDiscussionMessages).values({
      id: randomUUID(),
      discussionId,
      seq: prior.seq,
      role: prior.role,
      authorUserId: prior.authorUserId,
      scopeGeneration,
      contextEpoch: 1,
      body: prior.body,
      visibilityRefs: prior.visibilityRefs ?? [],
      restrictedOnBind: prior.restrictedOnBind ?? false,
    });
    if (prior.seq > maxSeq) maxSeq = prior.seq;
  }

  const triggerMessageId = randomUUID();
  const triggerSeq = maxSeq + 1n;

  await database.db.insert(spaceDiscussionMessages).values({
    id: triggerMessageId,
    discussionId,
    seq: triggerSeq,
    role: "user",
    authorUserId: input.actorId,
    scopeGeneration,
    contextEpoch: 1,
    body: input.userBody,
    visibilityRefs: [],
    restrictedOnBind: false,
  });

  const turnId = randomUUID();

  await database.db.insert(spaceDiscussionTurns).values({
    id: turnId,
    discussionId,
    triggerMessageId,
    attemptSeq: 1,
    requestedByUserId: input.actorId,
    status: "queued",
    scopeGeneration,
    contextEpoch: 1,
    selectedProjectIds: input.selectedProjectIds,
  });

  return { discussionId, triggerMessageId, turnId };
}

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "space-scoped-turns-secret");
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "space_scoped_turns_it",
    poolMax: 10,
  });

  await seedLibrarianPlatform(database.db as never);

  ({ createSpace, setSpaceMember, withdrawSpaceProject } =
    await import("../store"));
  ({ issueSpaceLibrarianTurnToken, revokeSpaceLibrarianTurnToken } =
    await import("../turn-authority"));
  ({
    dispatchSpaceDiscussionTurn,
    actOnSpaceDiscussionTurn,
    failSpaceDiscussionTurnForHostLoss,
    reconcileSpaceDiscussionTurns,
    settleSpaceDiscussionTurnInTx,
  } = await import("../scoped-turns"));
  ({ spaceLibrarianAllowedToolNames } = await import("../toolset"));
  ({ issueToken } = await import("@/lib/tokens/issue"));
  ({ verifyToken } = await import("@/lib/tokens/verify"));
  ({ handleExt } = await import("@/lib/tokens/ext-handler"));
  ({ GET: knowledgeSearchRoute } =
    await import("@/app/api/v1/ext/knowledge/route"));
  ({ GET: knowledgeGetRoute } =
    await import("@/app/api/v1/ext/knowledge/[recordId]/route"));
  ({ GET: knowledgeFoldersRoute } =
    await import("@/app/api/v1/ext/knowledge/folders/route"));
  ({ GET: knowledgeConnectionsRoute } =
    await import("@/app/api/v1/ext/knowledge/[recordId]/connections/route"));
  ({ GET: knowledgeResultRoute } =
    await import("@/app/api/v1/ext/knowledge/results/[runId]/[revision]/route"));
  ({ GET: knowledgeWitnessRoute } =
    await import("@/app/api/v1/ext/knowledge/witnesses/[witnessId]/route"));
  ({ listSpaceDiscussionMessages: listDiscussionMessages } =
    await import("../conversations"));
  ({ projectTranscriptEvent } =
    await import("@/lib/execution-host/events/transcript-projector"));
  ({ authorizeRuntimeObjectActor, authorizeRuntimeObjectContentActor } =
    await import("@/lib/execution-host/runtime-object-access"));
  ({ GET: getRunStreamRoute } =
    await import("@/app/api/runs/[runId]/stream/route"));
  ({ GET: getRunTranscriptRoute } =
    await import("@/app/api/runs/[runId]/transcript/route"));
  ({ GET: getRunArtifactsRoute } =
    await import("@/app/api/runs/[runId]/artifacts/route"));
}, 240_000);

beforeEach(async () => {
  resetResolverForTests();
  mockedSessionUser = null;
  fake = createFakeExecutionHost();
  hosts = (
    await fakeExecutionHosts(database.db as unknown as ExecutionDb, { fake })
  ).hosts;
  fake.setStreamEvents([
    {
      type: "session.update",
      sessionId: "fake",
      monotonicId: 1,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Grounded answer from A+B." },
      },
    },
  ]);
});

afterEach(() => {
  mockedSessionUser = null;
});

afterAll(async () => {
  await database?.stop();
  vi.unstubAllEnvs();
});

describe("Scoped space_librarian turns, token isolation, and /api/runs guards (T09 / SDS-04..07)", () => {
  it("IT-SDS-04 IT-SDS-05 IT-SDS-07 IT-MQ-11 gives the native A+B Space reply its exact media and enforces Run isolation", async () => {
    const flag = "MAISTER_R3_SPACE_FILE_QUESTIONS";
    const prior = process.env[flag];
    process.env[flag] = "1";
    onTestFinished(() => {
      if (prior === undefined) delete process.env[flag];
      else process.env[flag] = prior;
    });
    await database.db.execute(sql`UPDATE execution_hosts SET capabilities = capabilities || jsonb_build_object(
      'structuredAskMediaVersion', 2,
      'structuredAskFileRunners', jsonb_build_array('claude:claude-sonnet-4-6'),
      'capabilityEvidence', jsonb_build_object(
        'evidenceVersion', 1,
        'sourceMode', 'direct',
        'bootId', COALESCE(last_boot_id, 'fake-boot'),
        'observedAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
    ) WHERE retired_at IS NULL`);
    const owner = await insertUser("member", "Alice");
    const otherUser = await insertUser("member", "Bob");
    const globalAdmin = await insertUser("admin", "Root Admin");
    const root = await mkdtempReal("space-question-source-");
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const repository = await initRepoWithWorktree(root);
    const pinnedContent = "Instructions for the reviewed rollout\n";
    await writeFile(join(repository.worktreePath, "README.md"), pinnedContent);
    await git(repository.worktreePath, "add", "README.md");
    await git(repository.worktreePath, "commit", "-m", "Add tracked rollout instructions");
    const projA = await seedProjectRow(database.db as never, {
      slug: "alpha-svc", repoPath: repository.repoPath,
    });
    const sourceRunId = await seedRun(database.db, { projectId: projA.id, runKind: "flow", status: "Review" });
    await seedWorkspace(database.db, {
      runId: sourceRunId, projectId: projA.id, worktreePath: repository.worktreePath,
      parentRepoPath: repository.repoPath, branch: repository.branch,
      baseCommit: await git(repository.worktreePath, "rev-parse", "HEAD"),
    });
    const storage = database.db as unknown as ExecutionDb;
    const publisher = await hosts.forRun(sourceRunId, { reason: "launch" });
    const evidence = Buffer.from("Sealed proposal from the reviewed workspace");
    const evidenceHash = createHash("sha256").update(evidence).digest("hex");
    const publication = await reserveMediaPublication(storage, {
      runId: sourceRunId, producerScope: "space-source-fixture", intentKey: "reviewed-proposal",
      requestDigest: evidenceHash,
      source: { kind: "named_output", attemptId: randomUUID(), outputName: "proposal",
        displayName: "proposal.txt", path: "proposal.txt" },
    });
    await publishRuntimeObject({
      client: publisher, objectId: publication.reservedObjectId, kind: "generated_artifact",
      logicalName: "proposal.txt", mimeType: "text/plain", retentionClass: "run", bytes: evidence,
    });
    await storage.transaction((tx) => bindMediaPublicationSeal(tx, publication, {
      generation: 1, sha256: evidenceHash, sizeBytes: BigInt(evidence.length), verifiedMediaType: "text/plain",
    }));
    const question = {
      question: "Proceed with the joint rollout?",
      sourceRunId,
      schema: {
        kind: "structured_ask",
        version: 2,
        sections: [
          {
            title: "Rollout",
            questions: [
              {
                id: "confirm",
                type: "boolean",
                label: "Proceed?",
                required: true,
                contextRefs: [{ kind: "workspace_file", path: "README.md" }],
                attachments: [{ kind: "run_attachment", attachmentId: publication.id }],
              },
              { id: "record", type: "file", label: "Review record", required: true },
            ],
          },
        ],
      },
    };

    fake.setStreamEvents([
      {
        type: "session.update",
        sessionId: "fake",
        monotonicId: 1,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: [
              "Grounded answer from A+B.",
              "```space-ask",
              JSON.stringify(question),
              "```",
            ].join("\n"),
          },
        },
      },
    ]);

    const projB = await seedProjectRow(database.db as never, {
      slug: "beta-svc",
    });
    const projC = await seedProjectRow(database.db as never, {
      slug: "secret-gamma",
    });

    await addProjectMember(database.db, {
      projectId: projA.id,
      userId: owner.id,
      role: "owner",
    });
    await addProjectMember(database.db, {
      projectId: projB.id,
      userId: owner.id,
      role: "owner",
    });
    await addProjectMember(database.db, {
      projectId: projC.id,
      userId: owner.id,
      role: "owner",
    });

    await insertTask(projA.id, 1, "Alpha API schema");
    await insertTask(projB.id, 2, "Beta consumer retry");
    await insertTask(projC.id, 3, "TOP_SECRET_GAMMA_TASK");

    const space = await createSpace(
      database.db as unknown as SpaceDb,
      owner,
      "idem-space-ab-0001",
      {
        slug: "scoped-ab-space",
        name: "Scoped AB Space",
        projectIds: [projA.id, projB.id, projC.id],
      },
    );

    await setSpaceMember(
      database.db,
      owner,
      space.id,
      otherUser.id,
      space.revision,
      { role: "reader" },
    );
    await addProjectMember(database.db, {
      projectId: projA.id,
      userId: otherUser.id,
      role: "viewer",
    });
    await addProjectMember(database.db, {
      projectId: projB.id,
      userId: otherUser.id,
      role: "viewer",
    });

    const { discussionId, turnId } = await seedSpaceDiscussionWithTurn({
      spaceId: space.id,
      actorId: owner.id,
      userBody: "Summarize Alpha and Beta integration",
      selectedProjectIds: [projA.id, projB.id],
      priorMessages: [
        {
          seq: 1n,
          role: "user",
          authorUserId: otherUser.id,
          body: "PRIVATE_PREBIND_NOTE_SHOULD_NOT_LEAK",
          restrictedOnBind: true,
        },
        {
          seq: 2n,
          role: "assistant",
          authorUserId: null,
          body: "GAMMA_DERIVED_MESSAGE_SHOULD_NOT_LEAK",
          visibilityRefs: [
            {
              sourceKind: "board",
              projectId: projC.id,
              sourceId: projC.id,
              sourceRevision: null,
            },
          ],
        },
        {
          seq: 3n,
          role: "user",
          authorUserId: owner.id,
          body: "Visible Alpha context note",
          visibilityRefs: [
            {
              sourceKind: "board",
              projectId: projA.id,
              sourceId: projA.id,
              sourceRevision: null,
            },
          ],
        },
      ],
    });

    const settled = await dispatchSpaceDiscussionTurn(
      database.db as unknown as SpaceDb,
      turnId,
      { hosts },
    );

    expect(settled).not.toBeNull();
    expect(settled?.status).toBe("completed");
    expect(settled?.responseMessageId).toBeTruthy();
    expect(settled?.runId).toBeTruthy();

    // 1. Inspect created ACP session payload: strict space-librarian MCP toolset & L1 profile.
    const createCall = fake.callsOf("createSession")[0];

    expect(createCall).toBeDefined();
    const createPayload = createCall!.envelope!.payload as {
      mcpServers?: Array<{ env?: Record<string, string> }>;
      enforcementProfile?: { tools?: { allow?: string[] } };
    };

    expect(createPayload.mcpServers?.[0]?.env?.MAISTER_MCP_TOOLSET).toBe(
      "space-librarian",
    );
    expect(createPayload.enforcementProfile?.tools?.allow).toEqual(
      spaceLibrarianAllowedToolNames(),
    );

    // 2. Inspect prompt: includes A & B and visible message, strictly excludes C & hidden messages.
    const promptCall = fake.callsOf("sendPrompt")[0];

    expect(promptCall).toBeDefined();
    const promptText = (promptCall!.envelope!.payload as { prompt: string })
      .prompt;

    expect(promptText).toContain("Alpha API schema");
    expect(promptText).toContain("Beta consumer retry");
    expect(promptText).toContain("Visible Alpha context note");
    expect(promptText).not.toContain("TOP_SECRET_GAMMA_TASK");
    expect(promptText).not.toContain("secret-gamma");
    expect(promptText).not.toContain("PRIVATE_PREBIND_NOTE_SHOULD_NOT_LEAK");
    expect(promptText).not.toContain("GAMMA_DERIVED_MESSAGE_SHOULD_NOT_LEAK");

    // 3. Verify Run shape, persisted sources, assistant message, events, and token revocation.
    const [runRow] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, settled!.runId!));

    expect(runRow.runKind).toBe("space_librarian");
    expect(runRow.projectId).toBeNull();
    expect(runRow.persistent).toBe(false);
    expect(runRow.agentWorkspace).toBe("none");
    expect(runRow.flowVersion).toBe("space_librarian");
    expect(runRow.status).toBe("Done");

    const sources = await database.db
      .select()
      .from(spaceDiscussionTurnSources)
      .where(eq(spaceDiscussionTurnSources.turnId, turnId));

    expect(sources.some((s) => s.projectId === projA.id)).toBe(true);
    expect(sources.some((s) => s.projectId === projB.id)).toBe(true);
    expect(sources.some((s) => s.projectId === projC.id)).toBe(false);

    const [assistantMsg] = await database.db
      .select()
      .from(spaceDiscussionMessages)
      .where(eq(spaceDiscussionMessages.id, settled!.responseMessageId!));

    expect(assistantMsg.role).toBe("assistant");
    expect(assistantMsg.body).toBe("Grounded answer from A+B.");
    expect(assistantMsg.visibilityRefs.length).toBeGreaterThan(0);

    const projectedReply = await listDiscussionMessages(
      database.db,
      owner,
      discussionId,
      { limit: 20 },
    );

    expect(projectedReply.items.at(-1)).toMatchObject({
      body: assistantMsg.body,
      restricted: false,
      structuredAsk: { question: question.question, schema: question.schema, canAnswer: true, answer: null },
    });
    const { GET: questionContext } =
      await import("@/app/api/space-discussions/[discussionId]/messages/[messageId]/question/context/route");
    mockedSessionUser = owner;
    const readContext = (path: string) => questionContext(
      new Request("http://localhost/context?" + new URLSearchParams({ path, representation: "file" })),
      { params: Promise.resolve({ discussionId, messageId: assistantMsg.id }) },
    );
    const context = await readContext("README.md");
    expect(context.status).toBe(200);
    expect(await context.text()).toBe(pinnedContent);
    expect((await readContext("undeclared.md")).status).toBe(404);
    await writeFile(join(repository.worktreePath, "README.md"), "A later workspace revision\n");
    const stale = await readContext("README.md");
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "CONFLICT", details: { reason: "stale_witness" } });
    mockedSessionUser = otherUser;
    expect((await readContext("README.md")).status).toBe(404);
    mockedSessionUser = owner;
    const { GET: questionAttachment } =
      await import("@/app/api/space-discussions/[discussionId]/messages/[messageId]/question/attachments/[attachmentId]/[[...tail]]/route");
    const opened = await questionAttachment(new Request("http://localhost/original"), {
      params: Promise.resolve({ discussionId, messageId: assistantMsg.id,
        attachmentId: publication.id, tail: ["representations", "original"] }),
    });
    expect(opened.status, await opened.clone().text()).toBe(200);
    expect(Buffer.from(await opened.arrayBuffer())).toEqual(evidence);

    await database.db.insert(spaceDiscussionMessages).values({
      discussionId,
      seq: assistantMsg.seq + 1n,
      role: "assistant",
      body: "Internal material beyond the citation cap",
      scopeGeneration: assistantMsg.scopeGeneration,
      contextEpoch: assistantMsg.contextEpoch,
      visibilityRefs: [
        ...Array.from({ length: 41 }, (_, index) => ({
          sourceKind: "board" as const,
          projectId: projA.id,
          sourceId: `visible-${index}`,
          sourceRevision: null,
        })),
        {
          sourceKind: "board",
          projectId: projC.id,
          sourceId: projC.id,
          sourceRevision: null,
        },
      ],
    });
    const otherProjection = await listDiscussionMessages(
      database.db,
      otherUser,
      discussionId,
      { limit: 20 },
    );

    expect(otherProjection.items.at(-1)).toMatchObject({
      body: "",
      restricted: true,
    });
    expect(otherProjection.items.at(-1)?.citations).toHaveLength(40);

    const events = await database.db
      .select()
      .from(spaceDiscussionEvents)
      .where(eq(spaceDiscussionEvents.discussionId, discussionId));

    expect(events.map((e) => e.changeKind)).toEqual(
      expect.arrayContaining(["message_created", "turn_settled"]),
    );

    // Ephemeral turn token MUST be revoked after settlement.
    const tokRows = await database.pool.query(
      `SELECT revoked_at, token_kind FROM project_tokens WHERE space_discussion_turn_id = $1`,
      [turnId],
    );

    expect(tokRows.rows).toHaveLength(1);
    expect(tokRows.rows[0].token_kind).toBe("space_librarian");
    expect(tokRows.rows[0].revoked_at).not.toBeNull();

    // 4. Transcript projector skips space_librarian runs (zero run_messages rows).
    const projected = await projectTranscriptEvent(
      database.db as unknown as ExecutionDb,
      {
        id: randomUUID(),
        executionHostId: "host-1",
        executionAssignmentId: "assign-1",
        assignmentEpoch: 1,
        runId: runRow.id,
        hostSessionId: "sess-1",
        runSequence: 1n,
        hostSequence: 1n,
        eventType: "session.update",
        payload: {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "should not project" },
          },
        },
        occurredAt: new Date(),
        ingestedAt: new Date(),
      } as never,
    );

    expect(projected).toBe(false);

    // 5. Generic /api/runs/[runId]/* endpoints MUST refuse space_librarian even for global admin & creator (SDS-05)!
    for (const caller of [globalAdmin, owner]) {
      mockedSessionUser = caller;
      const runId = runRow.id;

      const streamRes = await getRunStreamRoute(
        new NextRequest(`http://localhost:3000/api/runs/${runId}/stream`),
        { params: Promise.resolve({ runId }) },
      );

      expect(streamRes.status).toBe(404);

      const transcriptRes = await getRunTranscriptRoute(
        new NextRequest(`http://localhost:3000/api/runs/${runId}/transcript`),
        { params: Promise.resolve({ runId }) },
      );

      expect(transcriptRes.status).toBe(404);

      const pagedTranscriptRes = await getRunTranscriptRoute(
        new NextRequest(
          `http://localhost:3000/api/runs/${runId}/transcript?limit=10`,
        ),
        { params: Promise.resolve({ runId }) },
      );

      expect(pagedTranscriptRes.status).toBe(404);

      const artifactsRes = await getRunArtifactsRoute(
        new Request(`http://localhost:3000/api/runs/${runId}/artifacts`),
        { params: Promise.resolve({ runId }) },
      );

      expect(artifactsRes.status).toBe(404);

      const fakeRuntimeObj = {
        object: { runId },
        projectId: null,
        companyId: null,
        localPackageId: null,
        createdByUserId: owner.id,
        executionHost: {} as never,
      } as never;

      await expect(
        authorizeRuntimeObjectActor(fakeRuntimeObj, caller.id),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "runtime_object_not_found" },
      });

      await expect(
        authorizeRuntimeObjectContentActor(fakeRuntimeObj, caller.id),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "runtime_object_not_found" },
      });
    }

    const { answerSpaceDiscussionQuestion, spaceQuestionUploadOwner } = await import("../conversations");
    const { readStructuredAskUpload, reserveStructuredAskUpload, uploadStructuredAskMedia } =
      await import("@/lib/services/structured-ask-uploads");
    const nativeDb = database.db as unknown as ExecutionDb;
    await expect(spaceQuestionUploadOwner(database.db, otherUser, discussionId, assistantMsg.id, "record"))
      .rejects.toMatchObject({ details: { reason: "not_found" } });
    const draftOwner = await spaceQuestionUploadOwner(database.db, owner, discussionId, assistantMsg.id, "record");
    const sample = Buffer.from(JSON.stringify({ record: randomUUID() }));
    const sha256 = createHash("sha256").update(sample).digest("hex");
    const draft = await reserveStructuredAskUpload(nativeDb, draftOwner, {
      intentKey: "space-record", expectedDraftVersion: 0, name: "record.json",
      byteSize: sample.length, sha256, declaredMediaType: "application/json",
    });
    await uploadStructuredAskMedia(nativeDb, draftOwner, draft.receipt.uploadId, new Request("http://localhost/record", {
      method: "PUT", body: new Uint8Array(sample),
      headers: { "content-type": "application/octet-stream", "content-digest": objectDigest(sha256) },
    }), hosts);
    const sealed = await readStructuredAskUpload(nativeDb, draftOwner);
    if (!("attachmentId" in sealed) || !sealed.attachmentId) throw new Error("The Space file was not sealed");
    const submission = {
      expectedScopeGeneration: assistantMsg.scopeGeneration,
      expectedContextEpoch: assistantMsg.contextEpoch,
      response: { answers: { confirm: false, record: { attachmentId: sealed.attachmentId } } },
      additionalNote: "Wait for the second team.",
    };
    const submit = (actor: SessionUser, answer = submission) =>
      answerSpaceDiscussionQuestion(
        database.db as unknown as SpaceDb,
        actor,
        discussionId,
        assistantMsg.id,
        answer,
      );

    await expect(submit(otherUser)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(submit(owner, { ...submission, expectedContextEpoch: submission.expectedContextEpoch + 1 }))
      .rejects.toMatchObject({ details: { reason: "stale_scope" } });
    const [answer1, answer2] = await Promise.all([
      submit(owner),
      submit(owner),
    ]);

    expect(answer1.turn?.turnId).toBe(answer2.turn?.turnId);
    const [ownedAnswer] = await database.db
      .select()
      .from(spaceDiscussionMessages)
      .where(eq(spaceDiscussionMessages.askResponseToId, assistantMsg.id));

    expect(ownedAnswer).toMatchObject({
      id: answer1.message.id,
      authorUserId: owner.id,
    });
    const [continuation] = await database.db
      .select()
      .from(spaceDiscussionTurns)
      .where(eq(spaceDiscussionTurns.id, answer1.turn!.turnId));

    expect(continuation).toMatchObject({
      triggerMessageId: ownedAnswer.id,
      status: "queued",
    });
    const reread = await listDiscussionMessages(
      database.db,
      owner,
      discussionId,
      { limit: 20 },
    );

    expect(
      reread.items.find((item) => item.id === assistantMsg.id)?.structuredAsk,
    ).toMatchObject({
      canAnswer: false,
      answer: {
        userId: owner.id,
        response: submission.response,
        additionalNote: submission.additionalNote,
      },
    });
    await expect(
      submit(owner, { ...submission, additionalNote: "Inconsistent retry" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await actOnSpaceDiscussionTurn(database.db, owner, discussionId, continuation.id, "cancel-space-media", {
      action: "cancel", expectedAttemptId: continuation.id, expectedStatus: "queued",
    });
    const retry = await actOnSpaceDiscussionTurn(database.db, owner, discussionId, continuation.id, "retry-space-media", {
      action: "retry", expectedAttemptId: continuation.id, expectedStatus: "cancelled",
    }, { dispatch: () => {} });
    expect(retry).toMatchObject({ attemptSeq: 2, retriedFromTurnId: continuation.id });
    const completed = await dispatchSpaceDiscussionTurn(database.db, retry.turnId, { hosts });
    expect(completed).toMatchObject({ status: "completed", turnId: retry.turnId });
    expect(completed!.runId).not.toBe(draftOwner.runId);
    const payload = fake.callsOf("startPrompt").at(-1)?.envelope?.payload as {
      contentBlocks: Array<{ type: string; objectId: string }>;
    };
    const [file] = payload.contentBlocks.filter((block) => block.type === "runtime_object");
    const { readRuntimeObjectContent } = await import("@/lib/execution-host/runtime-objects");
    const copied = await readRuntimeObjectContent({
      db: nativeDb, runId: completed!.runId!, objectId: file.objectId,
    });
    expect(Buffer.from(copied.content.bytes)).toEqual(sample);
  });

  it("IT-SDS-06 enforces token isolation, A+B subset boundary on handleExt/handleKnowledgeExt, and PG launch-origin trigger", async () => {
    const owner = await insertUser("member", "Token Owner");
    const projA = await seedProjectRow(database.db as never, {
      slug: "tok-proj-a",
    });
    const projB = await seedProjectRow(database.db as never, {
      slug: "tok-proj-b",
    });
    const projC = await seedProjectRow(database.db as never, {
      slug: "tok-proj-c",
    });

    await addProjectMember(database.db, {
      projectId: projA.id,
      userId: owner.id,
      role: "owner",
    });
    await addProjectMember(database.db, {
      projectId: projB.id,
      userId: owner.id,
      role: "owner",
    });
    await addProjectMember(database.db, {
      projectId: projC.id,
      userId: owner.id,
      role: "owner",
    });

    const space = await createSpace(
      database.db as unknown as SpaceDb,
      owner,
      "idem-space-tok-0001",
      {
        slug: "token-isolation-space",
        name: "Token Isolation Space",
        projectIds: [projA.id, projB.id, projC.id],
      },
    );

    const { discussionId, turnId } = await seedSpaceDiscussionWithTurn({
      spaceId: space.id,
      actorId: owner.id,
      userBody: "Check token isolation",
      selectedProjectIds: [projA.id, projB.id],
    });

    // Human issuance path refuses space_librarian.
    await expect(
      issueToken(
        {
          projectId: null,
          name: "bad-kind",
          tokenKind: "space_librarian",
          ownerUserId: owner.id,
        },
        database.db,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });

    // Minter refuses wildcard or mutating scopes.
    await expect(
      issueSpaceLibrarianTurnToken(database.db, {
        turnId,
        discussionId,
        ownerUserId: owner.id,
        expiresAt: new Date(Date.now() + 60_000),
        scopes: ["*"],
      }),
    ).rejects.toMatchObject({ code: "CONFIG" });

    await expect(
      issueSpaceLibrarianTurnToken(database.db, {
        turnId,
        discussionId,
        ownerUserId: owner.id,
        expiresAt: new Date(Date.now() + 60_000),
        scopes: ["tasks:create"],
      }),
    ).rejects.toMatchObject({ code: "CONFIG" });

    // Mint valid token while turn is running.
    await database.db
      .update(spaceDiscussionTurns)
      .set({ status: "running", startedAt: new Date() })
      .where(eq(spaceDiscussionTurns.id, turnId));

    const issued = await issueSpaceLibrarianTurnToken(database.db, {
      turnId,
      discussionId,
      ownerUserId: owner.id,
      expiresAt: new Date(Date.now() + 600_000),
    });

    const verified = await verifyToken(issued.secret, database.db);

    expect(verified.tokenKind).toBe("space_librarian");
    expect(verified.actorLabel).toBe(`space_librarian:${owner.id}`);
    expect(verified.spaceDiscussionTurnId).toBe(turnId);
    expect(verified.spaceDiscussionSelectedProjectIds).toEqual([
      projA.id,
      projB.id,
    ]);

    // Default-DENY on handleExt without admitSpaceLibrarian.
    const deniedRes = await handleExt(
      new Request(
        "http://localhost:3000/api/v1/ext/projects/tok-proj-a/tasks",
        {
          method: "GET",
          headers: { authorization: `Bearer ${issued.secret}` },
        },
      ),
      {
        slug: "tok-proj-a",
        scopeLabel: "tasks:read",
        endpoint: "GET /api/v1/ext/projects/[slug]/tasks",
        method: "GET",
        admitLibrarian: true, // NOT admitSpaceLibrarian!
        db: database.db,
      },
      async () => NextResponse.json({ ok: true }),
    );

    expect(deniedRes.status).toBe(403);

    // Default-DENY on mutating method even if admitSpaceLibrarian: true.
    const postDeniedRes = await handleExt(
      new Request(
        "http://localhost:3000/api/v1/ext/projects/tok-proj-a/tasks",
        {
          method: "POST",
          headers: { authorization: `Bearer ${issued.secret}` },
        },
      ),
      {
        slug: "tok-proj-a",
        scopeLabel: "tasks:read",
        endpoint: "POST /api/v1/ext/projects/[slug]/tasks",
        method: "POST",
        admitSpaceLibrarian: true,
        db: database.db,
      },
      async () => NextResponse.json({ ok: true }),
    );

    expect(postDeniedRes.status).toBe(403);

    // Opted-in GET allows A & B, refuses C with existence-safe 404!
    for (const slug of ["tok-proj-a", "tok-proj-b"]) {
      const okRes = await handleExt(
        new Request(`http://localhost:3000/api/v1/ext/projects/${slug}/tasks`, {
          method: "GET",
          headers: { authorization: `Bearer ${issued.secret}` },
        }),
        {
          slug,
          scopeLabel: "tasks:read",
          endpoint: "GET /api/v1/ext/projects/[slug]/tasks",
          method: "GET",
          admitSpaceLibrarian: true,
          db: database.db,
        },
        async () => NextResponse.json({ ok: true, slug }),
      );

      expect(okRes.status).toBe(200);
    }

    const projCRes = await handleExt(
      new Request(
        "http://localhost:3000/api/v1/ext/projects/tok-proj-c/tasks",
        {
          method: "GET",
          headers: { authorization: `Bearer ${issued.secret}` },
        },
      ),
      {
        slug: "tok-proj-c",
        scopeLabel: "tasks:read",
        endpoint: "GET /api/v1/ext/projects/[slug]/tasks",
        method: "GET",
        admitSpaceLibrarian: true,
        db: database.db,
      },
      async () => NextResponse.json({ ok: true }),
    );

    expect(projCRes.status).toBe(404);

    // Audit log recorded space_discussion_turn_id.
    const auditRows = await database.db
      .select()
      .from(tokenAuditLog)
      .where(eq(tokenAuditLog.space_discussion_turn_id, turnId));

    expect(auditRows.length).toBeGreaterThanOrEqual(4);

    // Exercise the shipped routes and verify the source is committed before disclosure.
    await database.pool.query(
      "UPDATE projects SET brain_enabled=true WHERE id=ANY($1::text[])",
      [[projA.id, projC.id]],
    );
    const selectedRecord = randomUUID();
    const outsideRecord = randomUUID();
    const outsideDependent = randomUUID();

    await database.pool.query(
      `INSERT INTO brain_items(id,project_id,kind,title,content,confidence,content_hash)
        VALUES($1,$2,'procedure','Selected Space knowledge','Exact accepted material',0.99,$1),
              ($3,$4,'procedure','Outside project knowledge','Outside material',0.99,$3)`,
      [selectedRecord, projA.id, outsideRecord, projC.id],
    );
    await database.pool.query(
      `INSERT INTO brain_items(id,project_id,kind,title,content,confidence,content_hash,source_restrictions)
       VALUES($1,$2,'procedure','Cross-project Space knowledge','Exact restricted material',0.99,$1,$3)`,
      [
        outsideDependent,
        projA.id,
        JSON.stringify([{ kind: "record", recordId: outsideRecord }]),
      ],
    );
    const headers = { authorization: `Bearer ${issued.secret}` };
    const knowledgeUrl = "http://localhost:3000/api/v1/ext/knowledge";
    const ignored = await knowledgeSearchRoute(
      new NextRequest(`${knowledgeUrl}?ownerKind=project&ownerId=${projC.id}`, {
        headers,
      }),
    );

    expect(ignored.status).toBe(404);
    const page = await knowledgeSearchRoute(
      new NextRequest(`${knowledgeUrl}?limit=1`, { headers }),
    );

    expect(page.status).toBe(200);
    expect(await page.json()).toMatchObject({
      items: [{ id: selectedRecord }],
    });
    const ranked = await knowledgeSearchRoute(
      new NextRequest(`${knowledgeUrl}?q=exact`, { headers }),
    );

    expect(ranked.status, await ranked.clone().text()).toBe(200);
    expect(
      (await ranked.json()).items.map(({ id }: { id: string }) => id),
    ).toEqual([selectedRecord]);

    const detail = await knowledgeGetRoute(
      new NextRequest(`${knowledgeUrl}/${selectedRecord}`, { headers }),
      { params: Promise.resolve({ recordId: selectedRecord }) },
    );

    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({
      id: selectedRecord,
      revision: 1,
    });
    expect(
      await database.db
        .select()
        .from(spaceDiscussionTurnSources)
        .where(eq(spaceDiscussionTurnSources.turnId, turnId)),
    ).toEqual([
      expect.objectContaining({
        sourceId: selectedRecord,
        sourceRevision: "1",
        projectId: projA.id,
        restrictionClass: "knowledge_read",
        knowledgeRestrictions: expect.any(Array),
      }),
    ]);

    const companyId = (
      await database.pool.query<{ id: string }>("SELECT id FROM companies")
    ).rows[0]!.id;
    const companyScope = { kind: "company" as const, companyId };
    const dependentRecord = randomUUID();
    const historicalRun = await seedRun(database.db, {
      projectId: projA.id,
      runKind: "flow",
      status: "Done",
      workspaceMode: "own",
    });

    await database.pool.query(
      `INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by)
       SELECT $1,'user',$2,action,$2 FROM unnest(ARRAY['knowledge:read','knowledge:propose','knowledge:review']) action`,
      [companyId, owner.id],
    );
    const {
      record: { id: companyRecord },
    } = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: owner.id },
      {
        owner: companyScope,
        kind: "procedure",
        title: "Company practice",
        path: "Company practice",
        content: "Company-only material",
        idempotencyKey: "company-practice-navigation",
      },
    );

    await database.pool.query(
      `INSERT INTO brain_items(id,project_id,kind,title,content,confidence,content_hash,source_restrictions)
       VALUES($1,$2,'procedure','Project practice','Scoped dependent material',0.99,$1,$3)`,
      [
        dependentRecord,
        projA.id,
        JSON.stringify([{ kind: "record", recordId: companyRecord }]),
      ],
    );
    await database.pool.query(
      "UPDATE runs SET knowledge_access=$2::jsonb WHERE id=$1",
      [
        historicalRun,
        JSON.stringify({
          schemaVersion: 1,
          state: "complete",
          generation: 1,
          restrictions: [companyScope],
        }),
      ],
    );
    await database.pool.query(
      `INSERT INTO run_results(id,run_id,revision,validity,schema_ref,schema_version,schema_sha256,value,value_bytes,producer_kind,producer_ref,engine_version)
       VALUES($1,$2,1,'valid','result',1,$3,'{"approved":true}'::jsonb,17,'flow_node','work','3.15.0')`,
      [randomUUID(), historicalRun, "a".repeat(64)],
    );
    await database.pool.query(
      `INSERT INTO brain_workspace_link_occurrences(record_id,revision,occurrence,kind,target_kind,target_id,target_revision)
       VALUES($1,1,1024,'source','run_result',$2,1)`,
      [selectedRecord, historicalRun],
    );
    const connections = () =>
      knowledgeConnectionsRoute(
        new NextRequest(
          `${knowledgeUrl}/${selectedRecord}/connections?direction=out`,
          { headers },
        ),
        { params: Promise.resolve({ recordId: selectedRecord }) },
      );
    const exactResult = () =>
      knowledgeResultRoute(
        new NextRequest(
          `${knowledgeUrl}/results/${historicalRun}/1?recordId=${selectedRecord}&recordRevision=1`,
          { headers },
        ),
        { params: Promise.resolve({ runId: historicalRun, revision: "1" }) },
      );
    const dependentDetail = () =>
      knowledgeGetRoute(
        new NextRequest(`${knowledgeUrl}/${dependentRecord}`, { headers }),
        { params: Promise.resolve({ recordId: dependentRecord }) },
      );

    await database.pool.query(
      "UPDATE spaces SET ambient_company_knowledge_enabled=false WHERE id=$1",
      [space.id],
    );
    const concealedConnection = await connections();

    expect(
      concealedConnection.status,
      await concealedConnection.clone().text(),
    ).toBe(200);
    expect(await concealedConnection.json()).not.toHaveProperty("sources");
    expect((await exactResult()).status).toBe(404);
    expect((await dependentDetail()).status).toBe(404);

    await database.pool.query(
      "UPDATE spaces SET ambient_company_knowledge_enabled=true WHERE id=$1",
      [space.id],
    );
    const enabledConnection = await connections();

    expect(
      enabledConnection.status,
      await enabledConnection.clone().text(),
    ).toBe(200);
    expect(await enabledConnection.json()).toMatchObject({
      sources: [{ kind: "run_result", id: historicalRun, revision: 1 }],
    });
    expect(
      await database.db
        .select()
        .from(spaceDiscussionTurnSources)
        .where(eq(spaceDiscussionTurnSources.turnId, turnId)),
    ).toContainEqual(
      expect.objectContaining({
        sourceId: selectedRecord,
        knowledgeRestrictions: expect.arrayContaining([companyScope]),
      }),
    );

    const resultRead = await exactResult();

    expect(resultRead.status, await resultRead.clone().text()).toBe(200);
    expect(await resultRead.json()).toMatchObject({
      runId: historicalRun,
      revision: 1,
      value: { approved: true },
    });
    expect((await dependentDetail()).status).toBe(200);

    const spaceRunId = randomUUID();

    await database.db.insert(runs).values({
      id: spaceRunId,
      runKind: "space_librarian",
      flowVersion: "space_librarian",
      flowRevision: "manual",
      status: "Running",
      persistent: false,
      agentWorkspace: "none",
      createdByUserId: owner.id,
    });
    await database.db
      .update(spaceDiscussionTurns)
      .set({ runId: spaceRunId })
      .where(eq(spaceDiscussionTurns.id, turnId));
    const ownerScope = { kind: "project" as const, projectId: projA.id };
    const { witness } = await captureKnowledgeSource(
      database.db,
      { kind: "user", userId: owner.id },
      {
        owner: ownerScope,
        title: "Repository context for the accepted material",
        content: "Retained source excerpt for this exact page revision.",
        idempotencyKey: randomUUID(),
      },
    );

    await database.pool.query(
      `INSERT INTO brain_revision_evidence(record_id,revision,witness_id,relation,witness_snapshot)
       SELECT id,1,$3,'supports',$4::jsonb FROM brain_items WHERE id IN ($1,$2)`,
      [
        selectedRecord,
        outsideRecord,
        witness.id,
        JSON.stringify({
          id: witness.id,
          sourceId: witness.sourceId,
          sourceVersion: witness.sourceVersion,
          sha256: witness.sha256,
          selector: witness.selector,
          restrictions: [ownerScope],
        }),
      ],
    );
    const referring = await knowledgeGetRoute(
      new NextRequest(`${knowledgeUrl}/${selectedRecord}`, { headers }),
      { params: Promise.resolve({ recordId: selectedRecord }) },
    );

    expect(referring.status, await referring.clone().text()).toBe(200);
    expect(await referring.json()).toMatchObject({
      id: selectedRecord,
      revision: 1,
      evidence: [{ relation: "supports", witness: { id: witness.id } }],
    });
    const inspectWitness = (query = "") =>
      knowledgeWitnessRoute(
        new NextRequest(`${knowledgeUrl}/witnesses/${witness.id}${query}`, {
          headers,
        }),
        { params: Promise.resolve({ witnessId: witness.id }) },
      );

    expect((await inspectWitness()).status).toBe(422);
    expect((await inspectWitness(`?recordId=${selectedRecord}`)).status).toBe(
      422,
    );
    expect((await inspectWitness(`?recordRevision=1`)).status).toBe(422);
    expect(
      (await inspectWitness(`?recordId=${outsideRecord}&recordRevision=1`))
        .status,
    ).toBe(404);
    expect(
      (await inspectWitness(`?recordId=${dependentRecord}&recordRevision=1`))
        .status,
    ).toBe(404);
    expect(
      (await inspectWitness(`?recordId=${selectedRecord}&recordRevision=2`))
        .status,
    ).toBe(404);
    const witnessRead = await inspectWitness(
      `?recordId=${selectedRecord}&recordRevision=1`,
    );

    expect(witnessRead.status, await witnessRead.clone().text()).toBe(200);
    expect(await witnessRead.json()).toMatchObject(witness);
    const navigation = await database.pool.query(
      `SELECT operation,selection,"references" FROM knowledge_navigation_receipts WHERE run_id=$1`,
      [spaceRunId],
    );

    expect(navigation.rows).toEqual([
      {
        operation: "witness",
        selection: {
          witnessId: witness.id,
          recordId: selectedRecord,
          recordRevision: 1,
        },
        references: [
          { kind: "knowledge", id: selectedRecord, revision: 1 },
          { kind: "witness", id: witness.id },
        ],
      },
    ]);
    expect(
      await database.db
        .select()
        .from(spaceDiscussionTurnSources)
        .where(eq(spaceDiscussionTurnSources.turnId, turnId)),
    ).toContainEqual(
      expect.objectContaining({
        sourceId: selectedRecord,
        sourceRevision: "1",
        restrictionClass: "knowledge_read",
        knowledgeRestrictions: expect.arrayContaining([ownerScope]),
      }),
    );

    const companyOnly = await seedSpaceDiscussionWithTurn({
      spaceId: space.id,
      actorId: owner.id,
      userBody: "Find installation policy",
      selectedProjectIds: [],
    });

    await database.db
      .update(spaceDiscussionTurns)
      .set({ status: "running", startedAt: new Date() })
      .where(eq(spaceDiscussionTurns.id, companyOnly.turnId));
    const companyOnlyToken = await issueSpaceLibrarianTurnToken(database.db, {
      ...companyOnly,
      ownerUserId: owner.id,
      expiresAt: new Date(Date.now() + 600_000),
    });
    const companyHeaders = {
      authorization: `Bearer ${companyOnlyToken.secret}`,
    };
    const folders = await knowledgeFoldersRoute(
      new NextRequest(`${knowledgeUrl}/folders`, { headers: companyHeaders }),
    );
    const search = await knowledgeSearchRoute(
      new NextRequest(`${knowledgeUrl}?q=company-only`, {
        headers: companyHeaders,
      }),
    );

    expect(folders.status, await folders.clone().text()).toBe(200);
    expect(await folders.json()).toMatchObject({
      items: [{ id: companyRecord }],
    });
    expect(search.status, await search.clone().text()).toBe(200);
    expect(await search.json()).toMatchObject({
      items: [{ id: companyRecord }],
    });

    // PostgreSQL trigger `guard_task_launch_token_origin` refuses space_librarian tokens!
    const taskId = await insertTask(projA.id, 99, "Launch trigger test");

    await expect(
      database.pool.query(
        `INSERT INTO task_launch_intents (
           id, project_id, task_id, state, source_kind, actor_user_id, actor_token_id,
           idempotency_key, request_digest, effective_snapshot
         ) VALUES ($1, $2, $3, 'pending', 'manual_api', $4, $5, $6, $7, '{}'::jsonb)`,
        [
          randomUUID(),
          projA.id,
          taskId,
          owner.id,
          issued.tokenId,
          `idem-${randomUUID()}`,
          "a".repeat(64),
        ],
      ),
    ).rejects.toThrow(/token_kind|space_librarian|launch/i);

    // Revoking owner's project A grant mid-turn immediately blocks reading A via handleExt.
    await removeProjectMember(projA.id, owner.id);
    const revokedARes = await handleExt(
      new Request(
        "http://localhost:3000/api/v1/ext/projects/tok-proj-a/tasks",
        {
          method: "GET",
          headers: { authorization: `Bearer ${issued.secret}` },
        },
      ),
      {
        slug: "tok-proj-a",
        scopeLabel: "tasks:read",
        endpoint: "GET /api/v1/ext/projects/[slug]/tasks",
        method: "GET",
        admitSpaceLibrarian: true,
        db: database.db,
      },
      async () => NextResponse.json({ ok: true }),
    );

    expect(revokedARes.status).toBe(404);

    // Withdrawing selected project B from Space fails verifyToken!
    await withdrawSpaceProject(
      database.db as unknown as SpaceDb,
      owner,
      space.id,
      projB.id,
      space.revision,
    );
    await expect(verifyToken(issued.secret, database.db)).rejects.toMatchObject(
      { kind: "revoked" },
    );

    await revokeSpaceLibrarianTurnToken(database.db, turnId);
  });

  it("conceals a Space reply based only on a folder label after its backing page grant is revoked", async () => {
    const actor = await insertUser();
    const project = await seedProjectRow(database.db);

    await addProjectMember(database.db, {
      projectId: project.id,
      userId: actor.id,
      role: "owner",
    });
    await database.pool.query(
      "UPDATE projects SET brain_enabled=true WHERE id=$1",
      [project.id],
    );
    const { record } = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: actor.id },
      {
        owner: { kind: "project", projectId: project.id },
        kind: "lesson",
        title: "Restricted source page",
        content: "Folder naming decision",
        path: "Upcoming release/Notes",
        idempotencyKey: randomUUID(),
      },
    );

    await database.pool.query(
      `INSERT INTO brain_record_grants(record_id,principal_type,principal_id,action,created_by)
       VALUES($1,'user',$2,'knowledge:read',$3)`,
      [record.id, actor.id, JSON.stringify({ kind: "user", id: actor.id })],
    );
    const space = await createSpace(database.db, actor, randomUUID(), {
      slug: "folder-disclosure",
      name: "Folder disclosure",
      projectIds: [project.id],
    });
    const { discussionId, turnId } = await seedSpaceDiscussionWithTurn({
      spaceId: space.id,
      actorId: actor.id,
      userBody: "Which folder is available?",
      selectedProjectIds: [project.id],
    });

    await database.db
      .update(spaceDiscussionTurns)
      .set({ status: "running", startedAt: new Date() })
      .where(eq(spaceDiscussionTurns.id, turnId));
    const token = await issueSpaceLibrarianTurnToken(database.db, {
      turnId,
      discussionId,
      ownerUserId: actor.id,
      expiresAt: new Date(Date.now() + 600_000),
    });
    const response = await knowledgeFoldersRoute(
      new NextRequest("http://localhost/api/v1/ext/knowledge/folders", {
        headers: { authorization: `Bearer ${token.secret}` },
      }),
    );

    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({
      folders: [{ path: "Upcoming release", label: "Upcoming release" }],
      items: [],
      nextCursor: null,
    });
    const reply = "The folder is Upcoming release.";
    const settled = await database.db.transaction((tx) =>
      settleSpaceDiscussionTurnInTx(tx as unknown as SpaceDb, {
        turnId,
        outcome: { status: "completed", reply },
      }),
    );
    const readReply = async () =>
      (
        await listDiscussionMessages(database.db, actor, discussionId, {
          limit: 2,
        })
      ).items.find(({ id }) => id === settled?.responseMessageId);

    expect(await readReply()).toMatchObject({ body: reply, restricted: false });
    await database.pool.query(
      "UPDATE brain_record_grants SET revoked_at=now() WHERE record_id=$1 AND principal_id=$2",
      [record.id, actor.id],
    );
    expect(await readReply()).toMatchObject({ body: "", restricted: true });
  });

  it("IT-EDGE-SDS-03 fences mid-turn scope_generation drift (stale_scope) and mid-turn source grant revocation (source_access_revoked)", async () => {
    const owner = await insertUser("member", "Fence Owner");
    const coOwner = await insertUser("member", "Co-Owner");
    const projA = await seedProjectRow(database.db as never, {
      slug: "fence-proj-a",
    });

    await addProjectMember(database.db, {
      projectId: projA.id,
      userId: owner.id,
      role: "owner",
    });
    await addProjectMember(database.db, {
      projectId: projA.id,
      userId: coOwner.id,
      role: "owner",
    });

    const space = await createSpace(
      database.db as unknown as SpaceDb,
      owner,
      "idem-space-fence-0001",
      {
        slug: "fence-space",
        name: "Fence Space",
        projectIds: [projA.id],
      },
    );

    await setSpaceMember(
      database.db as unknown as SpaceDb,
      owner,
      space.id,
      coOwner.id,
      space.revision,
      { role: "owner" },
    );

    // Case 1: scope_generation bumps mid-turn -> settles as stale_scope with NO assistant message!
    const { discussionId: disc1, turnId: turn1 } =
      await seedSpaceDiscussionWithTurn({
        spaceId: space.id,
        actorId: owner.id,
        userBody: "Will go stale",
        selectedProjectIds: [projA.id],
      });

    await database.db
      .update(spaceDiscussionTurns)
      .set({ status: "running", startedAt: new Date() })
      .where(eq(spaceDiscussionTurns.id, turn1));

    const metadata = await database.pool.query<{ revision: number }>(
      "SELECT revision FROM spaces WHERE id=$1",
      [space.id],
    );

    await setSpaceMember(
      database.db,
      owner,
      space.id,
      (await insertUser("member")).id,
      metadata.rows[0].revision,
      { role: "reader" },
    );

    const staleSettled = await database.db.transaction((tx) =>
      settleSpaceDiscussionTurnInTx(tx as unknown as SpaceDb, {
        turnId: turn1,
        outcome: { status: "completed", reply: "SHOULD NOT BE WRITTEN" },
      }),
    );

    expect(staleSettled?.status).toBe("stale_scope");
    expect(staleSettled?.responseMessageId).toBeNull();

    const staleMsgs = await database.db
      .select()
      .from(spaceDiscussionMessages)
      .where(eq(spaceDiscussionMessages.discussionId, disc1));

    expect(staleMsgs.filter((m) => m.role === "assistant")).toHaveLength(0);

    const staleEvents = await database.db
      .select()
      .from(spaceDiscussionEvents)
      .where(eq(spaceDiscussionEvents.discussionId, disc1));

    expect(staleEvents.some((e) => e.eventType === "discussion.reset")).toBe(
      true,
    );

    // Case 2: actor loses a project grant mid-turn -> settles as failed (source_access_revoked) with NO assistant message!
    const { turnId: turn2 } = await seedSpaceDiscussionWithTurn({
      spaceId: space.id,
      actorId: owner.id,
      userBody: "Will lose access",
      selectedProjectIds: [projA.id],
    });

    await database.db
      .update(spaceDiscussionTurns)
      .set({ status: "running", startedAt: new Date() })
      .where(eq(spaceDiscussionTurns.id, turn2));

    await removeProjectMember(projA.id, owner.id);

    const revokedSettled = await database.db.transaction((tx) =>
      settleSpaceDiscussionTurnInTx(tx as unknown as SpaceDb, {
        turnId: turn2,
        outcome: { status: "completed", reply: "SHOULD NOT BE WRITTEN" },
      }),
    );

    expect(revokedSettled?.status).toBe("failed");
    expect(revokedSettled?.responseMessageId).toBeNull();

    const [turn2Row] = await database.db
      .select()
      .from(spaceDiscussionTurns)
      .where(eq(spaceDiscussionTurns.id, turn2));

    expect(turn2Row.errorReason).toBe("source_access_revoked");
  });

  it("supports cancel, retry (with idempotency + CAS), host-loss recovery, and deadline reconciliation", async () => {
    const owner = await insertUser("member", "Action Owner");
    const projA = await seedProjectRow(database.db as never, {
      slug: "act-proj-a",
    });

    await addProjectMember(database.db, {
      projectId: projA.id,
      userId: owner.id,
      role: "owner",
    });

    const space = await createSpace(
      database.db as unknown as SpaceDb,
      owner,
      "idem-space-act-0001",
      {
        slug: "action-space",
        name: "Action Space",
        projectIds: [projA.id],
      },
    );

    const { discussionId, turnId } = await seedSpaceDiscussionWithTurn({
      spaceId: space.id,
      actorId: owner.id,
      userBody: "Cancel then retry me",
      selectedProjectIds: [projA.id],
    });

    // Cancel queued turn.
    const cancelled = await actOnSpaceDiscussionTurn(
      database.db as unknown as SpaceDb,
      owner,
      discussionId,
      turnId,
      "idem-cancel-0001",
      { action: "cancel", expectedAttemptId: turnId, expectedStatus: "queued" },
    );

    expect(cancelled.status).toBe("cancelled");

    // Idempotent replay with same key & payload returns same DTO.
    const replayed = await actOnSpaceDiscussionTurn(
      database.db as unknown as SpaceDb,
      owner,
      discussionId,
      turnId,
      "idem-cancel-0001",
      { action: "cancel", expectedAttemptId: turnId, expectedStatus: "queued" },
    );

    expect(replayed.turnId).toBe(turnId);
    expect(replayed.status).toBe("cancelled");

    // Retry creates attemptSeq 2 and invokes dispatch hook.
    const dispatchedIds: string[] = [];
    const retried = await actOnSpaceDiscussionTurn(
      database.db as unknown as SpaceDb,
      owner,
      discussionId,
      turnId,
      "idem-retry-0001",
      {
        action: "retry",
        expectedAttemptId: turnId,
        expectedStatus: "cancelled",
      },
      {
        dispatch: (id) => {
          dispatchedIds.push(id);
        },
      },
    );

    expect(retried.attemptSeq).toBe(2);
    expect(retried.retriedFromTurnId).toBe(turnId);
    expect(retried.status).toBe("queued");
    expect(dispatchedIds).toEqual([retried.turnId]);

    // Reconcile overdue running turn -> timed_out.
    await database.db
      .update(spaceDiscussionTurns)
      .set({
        status: "running",
        startedAt: new Date(Date.now() - 20 * 60_000),
        deadlineAt: new Date(Date.now() - 10 * 60_000),
      })
      .where(eq(spaceDiscussionTurns.id, retried.turnId));

    const sweep = await reconcileSpaceDiscussionTurns(
      database.db as unknown as SpaceDb,
    );

    expect(sweep.timedOut).toBeGreaterThanOrEqual(1);

    const [timedOutRow] = await database.db
      .select()
      .from(spaceDiscussionTurns)
      .where(eq(spaceDiscussionTurns.id, retried.turnId));

    expect(timedOutRow.status).toBe("timed_out");

    // Host-loss recovery fails a running space_librarian run cleanly.
    const { turnId: hostLossTurnId } = await seedSpaceDiscussionWithTurn({
      spaceId: space.id,
      actorId: owner.id,
      userBody: "Host dies mid-turn",
      selectedProjectIds: [projA.id],
    });
    const hostLossRunId = randomUUID();

    await database.db.insert(runs).values({
      id: hostLossRunId,
      runKind: "space_librarian",
      projectId: null,
      taskId: null,
      flowId: null,
      flowRevisionId: null,
      flowVersion: "space_librarian",
      flowRevision: "manual",
      status: "Running",
      persistent: false,
      createdByUserId: owner.id,
      agentWorkspace: "none",
      startedAt: new Date(),
    });
    await database.db
      .update(spaceDiscussionTurns)
      .set({
        status: "running",
        runId: hostLossRunId,
        startedAt: new Date(),
      })
      .where(eq(spaceDiscussionTurns.id, hostLossTurnId));

    const hostLossOutcome = await failSpaceDiscussionTurnForHostLoss(
      database.db as unknown as SpaceDb,
      hostLossRunId,
    );

    expect(hostLossOutcome).toBe("failed");

    const [failedTurn] = await database.db
      .select()
      .from(spaceDiscussionTurns)
      .where(eq(spaceDiscussionTurns.id, hostLossTurnId));

    expect(failedTurn.status).toBe("failed");
    expect(failedTurn.errorReason).toBe("host_lost");

    const [failedRun] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, hostLossRunId));

    expect(failedRun.status).toBe("Failed");

    // Sanity check: confirm SQL count for this turn's events.
    const evCount = await database.db.execute(
      sql`SELECT count(*)::int AS c FROM space_discussion_events WHERE entity_id = ${hostLossTurnId}`,
    );

    expect(Number(evCount.rows[0].c)).toBeGreaterThanOrEqual(1);
  });

  it("retains a running cancellation through host failure and releases the assignment only after recovery", async () => {
    const owner = await insertUser("member", "Stop Owner");
    const space = await createSpace(
      database.db,
      owner,
      "idem-space-stop-0001",
      {
        slug: "durable-stop-space",
        name: "Durable stop",
        projectIds: [],
      },
    );
    const { discussionId, turnId } = await seedSpaceDiscussionWithTurn({
      spaceId: space.id,
      actorId: owner.id,
      userBody: "Give me an overview",
      selectedProjectIds: [],
    });
    const hostRefusal = () =>
      new MaisterError("PRECONDITION", "Host cannot stop the session yet");

    fake.failOnce("deleteSession", hostRefusal());
    await dispatchSpaceDiscussionTurn(database.db, turnId, { hosts });

    fake.failOnce("deleteSession", hostRefusal());
    const receipt = await actOnSpaceDiscussionTurn(
      database.db,
      owner,
      discussionId,
      turnId,
      "idem-durable-stop-001",
      {
        action: "cancel",
        expectedAttemptId: turnId,
        expectedStatus: "running",
      },
      { hosts },
    );
    const [pending] = await database.db
      .select()
      .from(spaceDiscussionTurns)
      .where(eq(spaceDiscussionTurns.id, turnId));
    const [assignment] = await database.db
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.runId, pending.runId!));
    const [token] = await database.db
      .select({ revokedAt: projectTokens.revoked_at })
      .from(projectTokens)
      .where(eq(projectTokens.space_discussion_turn_id, turnId));

    expect(receipt.status).toBe("running");
    expect(pending).toMatchObject({
      status: "running",
      stopOutcome: { status: "cancelled" },
      responseMessageId: null,
    });
    expect(assignment.state).toBe("active");
    expect(token.revokedAt).toBeInstanceOf(Date);
    expect(
      [...fake.sessions.values()].some((session) => session.status === "live"),
    ).toBe(true);

    await reconcileSpaceDiscussionTurns(database.db, new Date(), hosts);

    const [settled] = await database.db
      .select()
      .from(spaceDiscussionTurns)
      .where(eq(spaceDiscussionTurns.id, turnId));
    const [released] = await database.db
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.id, assignment.id));

    expect(settled).toMatchObject({
      status: "cancelled",
      stopOutcome: null,
      responseMessageId: null,
    });
    expect(released.state).toBe("released");
    expect(
      [...fake.sessions.values()].some((session) => session.status === "live"),
    ).toBe(false);
  });
});
