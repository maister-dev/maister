import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { and, eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { Pool } from "pg";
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

import {
  GET as getGateChat,
  POST as postGateChat,
} from "@/app/api/runs/[runId]/hitl/[hitlRequestId]/chat/route";
import * as fullSchema from "@/lib/db/schema";
import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import { MaisterError } from "@/lib/errors";
import {
  releaseAssignmentForRun,
  type SupervisorEvent,
} from "@/lib/execution-host";
import { type Db as ExecutionDb } from "@/lib/execution-host/db";
import { SessionInventoryPending } from "@/lib/execution-host/session-inventory";
import {
  GATE_CHAT_READONLY_PREAMBLE,
  listGateChatMessages,
  recoverExpiredGateChatTurns,
  sendGateChatTurn,
} from "@/lib/services/gate-chat";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = fullSchema as unknown as Record<string, any>;
const execFileAsync = promisify(execFile);

let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: NodePgDatabase;
let activeUserId = "";
let allowAnswerHitl = true;
let pngBytes: Buffer;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/lib/authz", async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;

  return {
    ...real,
    requireActiveSession: vi.fn(async () => ({
      id: activeUserId,
      email: "reviewer@example.com",
      name: "Reviewer",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    })),
    requireProjectAction: vi.fn(async () => {
      if (!allowAnswerHitl) {
        throw new MaisterError("UNAUTHORIZED", "answerHitl forbidden");
      }
      return {
        id: activeUserId,
        email: "reviewer@example.com",
        name: "Reviewer",
        role: "member",
      };
    }),
  };
});

const createdPaths: string[] = [];

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    maxBuffer: 16 * 1024 * 1024,
  });

  return stdout;
}

type SentPrompt = {
  sessionId: string;
  stepId: string;
  prompt: string;
  contentBlocks?: Array<Record<string, unknown>>;
  readOnlyTurn?: boolean;
  assignmentEpoch: number;
};

async function scriptHost(opts: {
  runId: string;
  mutateDuringTurn?: () => Promise<void>;
  replyText?: string;
  checkpointed?: boolean;
  fake?: FakeExecutionHost;
}) {
  const fake = opts.fake ?? createFakeExecutionHost();
  const sendPromptCalls: SentPrompt[] = [];

  const { hostId } = await fakeExecutionHosts(db, {
    fake,
    runId: opts.runId,
  });

  if (opts.checkpointed) {
    await releaseAssignmentForRun(
      db as unknown as ExecutionDb,
      opts.runId,
      "checkpointed",
    );
  }

  fake.setPromptBehavior(async (ctx) => {
    const payload = ctx.envelope.payload as {
      stepId: string;
      prompt: string;
      contentBlocks?: Array<Record<string, unknown>>;
      readOnlyTurn?: boolean;
    };

    sendPromptCalls.push({
      sessionId: ctx.sessionId,
      stepId: payload.stepId,
      prompt: payload.prompt,
      contentBlocks: payload.contentBlocks,
      readOnlyTurn: payload.readOnlyTurn,
      assignmentEpoch: ctx.envelope.fence.assignmentEpoch,
    });
    fake.pushEvent(ctx.sessionId, {
      type: "session.update",
      sessionId: ctx.sessionId,
      monotonicId: 10,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: opts.replyText ?? "Inspected image." },
      },
    } as SupervisorEvent);
    await opts.mutateDuringTurn?.();

    return { stopReason: "end_turn", meta: null };
  });

  return {
    fake,
    sendPromptCalls,
    async setLiveRunId(runId: string) {
      fake.sessions.clear();
      fake.sessions.set("sup-live", {
        sessionId: "sup-live",
        runId,
        stepId: "implement",
        acpSessionId: "acp-1",
        executionWorkspaceId: "ws-live",
        assignmentEpoch: 1,
        createdByCommandId: "seed",
        status: "live",
      });

      const [assignment] = await db
        .select()
        .from(schema.executionAssignments)
        .where(
          and(
            eq(schema.executionAssignments.runId, runId),
            eq(schema.executionAssignments.state, "active"),
          ),
        );

      if (!assignment) return;
      await db
        .update(schema.runSessions)
        .set({
          hostSessionId: "sup-live",
          executionAssignmentId: assignment.id,
        })
        .where(eq(schema.runSessions.runId, runId));

      const [session] = await db
        .select()
        .from(schema.runSessions)
        .where(eq(schema.runSessions.runId, runId));

      await db
        .insert(schema.runSessionIncarnations)
        .values({
          id: randomUUID(),
          runSessionId: session.id,
          runId,
          executionAssignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          executionHostId: hostId,
          hostSessionId: "sup-live",
          hostBootId: fake.identity.bootId,
          acpSessionId: "acp-1",
          state: "active",
          origin: "native",
          activatedAt: new Date(),
        })
        .onConflictDoNothing();
    },
  };
}

async function seedChatPause(opts: { runStatus?: string } = {}) {
  const projectId = randomUUID();
  const executorId = randomUUID();
  const flowId = randomUUID();
  const taskId = randomUUID();
  const runId = randomUUID();
  const hitlId = randomUUID();
  const otherHitlId = randomUUID();

  const repo = await mkdtemp(join(tmpdir(), "maister-gc-att-parent-"));
  const wtRoot = await mkdtemp(join(tmpdir(), "maister-gc-att-wt-"));

  createdPaths.push(repo, wtRoot);

  const worktree = join(wtRoot, runId);
  const branch = `maister/${runId.slice(0, 8)}`;

  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "config", "user.email", "t@t.local");
  await git(repo, "config", "user.name", "T");
  await git(repo, "config", "commit.gpgsign", "false");
  await writeFile(join(repo, "base.txt"), "base\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", "base");
  await git(repo, "worktree", "add", "-q", "-b", branch, worktree, "HEAD");

  await db.insert(schema.projects).values({
    taskKey: `G${randomUUID().slice(0, 8)}`.toUpperCase(),
    id: projectId,
    slug: `gc-proj-${projectId.slice(0, 8)}`,
    name: "Gate Chat Attachments",
    repoPath: repo,
    maisterYamlPath: "/tmp/m.yaml",
  });
  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(executorId, "claude"));
  await db.insert(schema.flows).values({
    id: flowId,
    projectId,
    flowRefId: "gc-att",
    source: "github.com/x/y",
    version: "v1.0.0",
    installedPath: "/tmp/flows/gc-att",
    manifest: {
      schemaVersion: 1,
      name: "GC",
      nodes: [
        {
          id: "run",
          type: "cli",
          action: { command: "true" },
          transitions: { success: "done" },
        },
      ],
    },
    schemaVersion: 1,
  });
  await db.insert(schema.tasks).values({
    number: Number.parseInt(randomUUID().slice(0, 6), 16),
    id: taskId,
    projectId,
    title: "Gate Chat Task",
    prompt: "p",
    flowId,
  });
  await db.insert(schema.runs).values({
    id: runId,
    taskId,
    projectId,
    flowId,
    flowVersion: "v1.0.0",
    status: opts.runStatus ?? "NeedsInput",
    currentStepId: "review",
  });
  await db.insert(schema.runSessions).values({
    id: randomUUID(),
    runId,
    sessionName: "default",
    runnerId: executorId,
    capabilityAgent: "claude",
    runnerSnapshot: testRunnerSnapshot(executorId),
    acpSessionId: "acp-1",
  });
  await db.insert(schema.workspaces).values({
    id: randomUUID(),
    runId,
    projectId,
    branch,
    worktreePath: worktree,
    parentRepoPath: repo,
    baseBranch: "main",
  });
  await db.insert(schema.hitlRequests).values([
    {
      id: hitlId,
      runId,
      stepId: "review",
      kind: "human",
      schema: { review: true },
      prompt: "Review?",
    },
    {
      id: otherHitlId,
      runId,
      stepId: "review-2",
      kind: "human",
      schema: { review: true },
      prompt: "Second review?",
    },
  ]);

  return { runId, hitlId, otherHitlId, projectId, worktree };
}

function makeMultipartRequest(
  url: string,
  payload: Record<string, unknown>,
  files: File[],
  headers: Record<string, string> = {},
): NextRequest {
  const form = new FormData();

  form.set("payload", JSON.stringify(payload));
  for (const file of files) {
    form.append("files", file);
  }

  return new NextRequest(url, {
    method: "POST",
    body: form,
    headers: {
      origin: "http://localhost:3000",
      host: "localhost:3000",
      "sec-fetch-site": "same-origin",
      ...headers,
    },
  });
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "maister_test_gate_chat_attachments",
  });
  pool = testDatabase.pool;
  db = testDatabase.db;
  activeUserId = randomUUID();
  await db.insert(schema.users).values({
    id: activeUserId,
    email: "reviewer@example.com",
    name: "Reviewer",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  });
  pngBytes = await sharp({
    create: {
      width: 6,
      height: 5,
      channels: 4,
      background: { r: 20, g: 140, b: 220, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
  await fakeExecutionHosts(db);
}, 180_000);

beforeEach(() => {
  allowAnswerHitl = true;
});

afterAll(async () => {
  await testDatabase?.stop();
  for (const p of createdPaths.splice(0)) {
    await rm(p, { recursive: true, force: true });
  }
});

describe("IT-CLIP-12 — Gate Chat image attachments (live, idle-resume, crash recovery) & IT-EDGE-CLIP-04 preview/CSRF", () => {
  it("IT-CLIP-12: live NeedsInput image-only turn persists dialogue_attachments, materializes runtime_object contentBlocks with readOnlyTurn and L3 neutrality, and exposes preview summaries", async () => {
    const { runId, hitlId, worktree } = await seedChatPause({
      runStatus: "NeedsInput",
    });
    const api = await scriptHost({
      runId,
      replyText: "I see the blue screenshot.",
      mutateDuringTurn: async () => {
        await writeFile(join(worktree, "accidental.txt"), "dirty\n");
      },
    });

    await api.setLiveRunId(runId);

    const file = new File([new Uint8Array(pngBytes)], "image.png", {
      type: "image/png",
    });
    const req = makeMultipartRequest(
      `http://localhost:3000/api/runs/${runId}/hitl/${hitlId}/chat`,
      { message: "" },
      [file],
    );
    const res = await postGateChat(req, {
      params: Promise.resolve({ runId, hitlRequestId: hitlId }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      userMessage: {
        id: string;
        body: string;
        attachments: Array<{
          id: string;
          fileName: string;
          mediaType: string;
          width: number;
          height: number;
          previewUrl: string;
        }>;
      };
      agentMessage: { body: string; mutationReverted: boolean };
      resumed: boolean;
    };

    expect(body.resumed).toBe(false);
    expect(body.userMessage.body).toBe("");
    expect(body.userMessage.attachments).toHaveLength(1);
    expect(body.userMessage.attachments[0]).toMatchObject({
      fileName: "image.png",
      mediaType: "image/png",
      width: 6,
      height: 5,
      previewUrl: `/api/runs/${runId}/hitl/${hitlId}/chat/attachments/${body.userMessage.attachments[0]!.id}`,
    });
    // L3 neutrality preserved: dirty file reverted.
    expect(body.agentMessage.mutationReverted).toBe(true);
    expect(body.agentMessage.body).toBe("I see the blue screenshot.");

    expect(api.sendPromptCalls).toHaveLength(1);
    const sent = api.sendPromptCalls[0]!;

    expect(sent.readOnlyTurn).toBe(true);
    expect(sent.prompt).toBe(GATE_CHAT_READONLY_PREAMBLE);
    expect(sent.contentBlocks).toEqual([
      { type: "text", text: GATE_CHAT_READONLY_PREAMBLE },
      expect.objectContaining({
        type: "runtime_object",
        mimeType: "image/png",
      }),
    ]);

    const stored = await pool.query<{
      owner_kind: string;
      gate_chat_message_id: string;
      verified_media_type: string;
    }>(
      `SELECT owner_kind, gate_chat_message_id, verified_media_type
         FROM dialogue_attachments
        WHERE gate_chat_message_id = $1`,
      [body.userMessage.id],
    );

    expect(stored.rows).toEqual([
      {
        owner_kind: "gate_chat_message",
        gate_chat_message_id: body.userMessage.id,
        verified_media_type: "image/png",
      },
    ]);

    const getRes = await getGateChat(
      new NextRequest(
        `http://localhost:3000/api/runs/${runId}/hitl/${hitlId}/chat`,
      ),
      { params: Promise.resolve({ runId, hitlRequestId: hitlId }) },
    );

    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      messages: Array<{ id: string; attachments?: Array<{ id: string }> }>;
    };

    expect(getBody.messages[0]?.attachments).toHaveLength(1);
    expect(getBody.messages[0]?.attachments?.[0]?.id).toBe(
      body.userMessage.attachments[0]!.id,
    );
  });

  it("IT-CLIP-12: NeedsInputIdle resume turn materializes attachments onto the newly bound assignment", async () => {
    const { runId, hitlId } = await seedChatPause({
      runStatus: "NeedsInputIdle",
    });
    const api = await scriptHost({
      runId,
      checkpointed: true,
      replyText: "Resumed with image.",
    });

    const file = new File([new Uint8Array(pngBytes)], "idle-shot.png", {
      type: "image/png",
    });
    const res = await postGateChat(
      makeMultipartRequest(
        `http://localhost:3000/api/runs/${runId}/hitl/${hitlId}/chat`,
        { message: "Check after idle" },
        [file],
      ),
      { params: Promise.resolve({ runId, hitlRequestId: hitlId }) },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      resumed: boolean;
      userMessage: { attachments: Array<{ id: string }> };
    };

    expect(body.resumed).toBe(true);
    expect(body.userMessage.attachments).toHaveLength(1);
    expect(api.sendPromptCalls).toHaveLength(1);
    expect(api.sendPromptCalls[0]!.assignmentEpoch).toBe(2);
    expect(api.sendPromptCalls[0]!.readOnlyTurn).toBe(true);
    expect(api.sendPromptCalls[0]!.contentBlocks).toEqual([
      {
        type: "text",
        text: `${GATE_CHAT_READONLY_PREAMBLE}Check after idle`,
      },
      expect.objectContaining({
        type: "runtime_object",
        mimeType: "image/png",
      }),
    ]);
  });

  it("IT-CLIP-12: recoverPendingGateChatCreates re-materializes the same gate_chat_message attachments into contentBlocks", async () => {
    const { runId, hitlId } = await seedChatPause({
      runStatus: "NeedsInputIdle",
    });
    const api = await scriptHost({
      runId,
      checkpointed: true,
      replyText: "Recovered with image.",
    });
    const originalCreate = api.fake.transport.createSession;

    api.fake.transport.createSession = async () => {
      throw new SessionInventoryPending(
        runId,
        new MaisterError("EXECUTOR_UNAVAILABLE", "host inventory unproven", {
          details: { reason: "session_inventory_unproven" },
        }),
      );
    };

    const { validateDialogueImages } = await import(
      "@/lib/attachments/dialogue-attachments"
    );
    const { images } = await validateDialogueImages([
      new File([new Uint8Array(pngBytes)], "recovery.png", {
        type: "image/png",
      }),
    ]);

    await expect(
      sendGateChatTurn({
        runId,
        hitlRequestId: hitlId,
        message: "Explain after crash",
        actorUserId: activeUserId,
        attachments: images,
      }),
    ).rejects.toBeInstanceOf(MaisterError);

    expect(api.sendPromptCalls).toHaveLength(0);

    api.fake.transport.createSession = originalCreate;
    await pool.query(
      "UPDATE execution_commands SET next_attempt_at = now() - interval '1 second' WHERE run_id = $1 AND kind = 'session.create'",
      [runId],
    );

    const recovered = await recoverExpiredGateChatTurns({ db, sessions: [] });

    expect(recovered).toBe(1);
    expect(api.sendPromptCalls).toHaveLength(1);
    expect(api.sendPromptCalls[0]!.readOnlyTurn).toBe(true);
    expect(api.sendPromptCalls[0]!.contentBlocks).toEqual([
      {
        type: "text",
        text: `${GATE_CHAT_READONLY_PREAMBLE}Explain after crash`,
      },
      expect.objectContaining({
        type: "runtime_object",
        mimeType: "image/png",
      }),
    ]);

    const messages = await listGateChatMessages({
      runId,
      hitlRequestId: hitlId,
      db,
    });

    expect(messages).toHaveLength(2);
    expect(messages[0]?.attachments).toHaveLength(1);
    expect(messages[1]?.body).toBe("Recovered with image.");
  });

  it("IT-EDGE-CLIP-04: preview route serves 200 sandboxed PNG to authorized answerHitl user, 404 to unauthorized or mismatched hitlRequestId, and POST enforces 403 CSRF and 422 invalid_media", async () => {
    const { GET: getAttachment } = await import(
      "@/app/api/runs/[runId]/hitl/[hitlRequestId]/chat/attachments/[attachmentId]/route"
    );
    const { runId, hitlId, otherHitlId } = await seedChatPause({
      runStatus: "NeedsInput",
    });
    const api = await scriptHost({ runId });

    await api.setLiveRunId(runId);

    // Cross-site multipart POST must fail closed with 403.
    const csrfRes = await postGateChat(
      makeMultipartRequest(
        `http://localhost:3000/api/runs/${runId}/hitl/${hitlId}/chat`,
        { message: "" },
        [
          new File([new Uint8Array(pngBytes)], "csrf.png", {
            type: "image/png",
          }),
        ],
        {
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
        },
      ),
      { params: Promise.resolve({ runId, hitlRequestId: hitlId }) },
    );

    expect(csrfRes.status).toBe(403);

    // Corrupt image bytes must return 422 invalid_media.
    const corruptRes = await postGateChat(
      makeMultipartRequest(
        `http://localhost:3000/api/runs/${runId}/hitl/${hitlId}/chat`,
        { message: "" },
        [
          new File([new TextEncoder().encode("not a png")], "bad.png", {
            type: "image/png",
          }),
        ],
      ),
      { params: Promise.resolve({ runId, hitlRequestId: hitlId }) },
    );

    expect(corruptRes.status).toBe(422);
    const corruptBody = (await corruptRes.json()) as {
      details?: { reason?: string };
    };

    expect(corruptBody.details?.reason).toBe("invalid_media");

    // Upload valid image.
    const postRes = await postGateChat(
      makeMultipartRequest(
        `http://localhost:3000/api/runs/${runId}/hitl/${hitlId}/chat`,
        { message: "Check" },
        [
          new File([new Uint8Array(pngBytes)], "ok.png", {
            type: "image/png",
          }),
        ],
      ),
      { params: Promise.resolve({ runId, hitlRequestId: hitlId }) },
    );

    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as {
      userMessage: { attachments: Array<{ id: string }> };
    };
    const attachmentId = postBody.userMessage.attachments[0]!.id;

    // Authorized answerHitl preview -> 200 image/png with strict headers.
    const previewRes = await getAttachment(
      new NextRequest(
        `http://localhost:3000/api/runs/${runId}/hitl/${hitlId}/chat/attachments/${attachmentId}`,
      ),
      {
        params: Promise.resolve({
          runId,
          hitlRequestId: hitlId,
          attachmentId,
        }),
      },
    );

    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get("content-type")).toBe("image/png");
    expect(previewRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(previewRes.headers.get("content-security-policy")).toContain(
      "sandbox",
    );
    expect(previewRes.headers.get("cache-control")).toContain("no-store");

    // Mismatched hitlRequestId -> 404.
    const mismatchRes = await getAttachment(
      new NextRequest(
        `http://localhost:3000/api/runs/${runId}/hitl/${otherHitlId}/chat/attachments/${attachmentId}`,
      ),
      {
        params: Promise.resolve({
          runId,
          hitlRequestId: otherHitlId,
          attachmentId,
        }),
      },
    );

    expect(mismatchRes.status).toBe(404);

    // Unauthorized user (answerHitl refused) -> 404 (no existence oracle).
    allowAnswerHitl = false;
    const unauthRes = await getAttachment(
      new NextRequest(
        `http://localhost:3000/api/runs/${runId}/hitl/${hitlId}/chat/attachments/${attachmentId}`,
      ),
      {
        params: Promise.resolve({
          runId,
          hitlRequestId: hitlId,
          attachmentId,
        }),
      },
    );

    expect(unauthRes.status).toBe(404);
  });
});
