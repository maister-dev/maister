import type { TokenScope } from "@/lib/tokens/scopes";

import { spawn } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import path from "node:path";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { z } from "zod";

import { TOOL_OP } from "../../../../../../mcp/src/operation-manifest";
import {
  connectCompiledMcp,
  connectHttpMcp,
} from "../../../../../../mcp/test-support/compiled-client";
import { objectDigest } from "../../../../../../runtime/object-integrity";

import * as schema from "@/lib/db/schema";
import {
  claimSpaceReleaseStep,
  dispatchSpaceReleaseStep,
} from "@/lib/spaces/release-steps";
import {
  seedProposal,
  evidenceFixture,
} from "@/test-support/external-proposal";
import { createSpace } from "@/lib/spaces/store";
import { releaseObservationFixture } from "@/test-support/release-observation";
import { issueOrchestratorRunToken } from "@/lib/agents/tokens";
import { poll } from "@/test-support/durable-workers-ledger";
import { readAcrossWriters } from "@/test-support/fault-barriers";
import { seedRun, seedProject } from "@/test-support/execution-host-seed";
import { createTask } from "@/lib/services/tasks";
import { createExecutionHosts } from "@/lib/execution-host";
import { scratchQuestionFacade } from "@/lib/scratch-runs/question-facade";
import { requestClarification } from "@/lib/tasks/clarification-requests";
import { verifyToken } from "@/lib/tokens/verify";
import { runWebhookDeliveryJob } from "@/lib/scheduler/handlers/webhook-delivery";
import { startWebhookReceiver } from "@/test-support/webhook-receiver";
import { seedPushCallback } from "@/test-support/external-callback";
import {
  addProjectMember,
  seedActiveUser,
} from "@/test-support/librarian-seed";
import { issueToken } from "@/lib/tokens/issue";
import {
  seedAgentDefinition,
  WORKER_ADMIN,
} from "@/test-support/durable-workers-seed";
import {
  startProductionFaultSuite,
  type ProductionFaultFixture,
  type ProductionFaultSuite,
} from "@/test-support/production-fault-fixture";
import { captureOwnedAdapterProcess } from "@/test-support/capture-supervisor-process-groups";
import {
  invocationFromEnvironment,
  signalInvocationProcess,
} from "@/test-support/process-invocation";
import { freePort } from "@/test-support/real-supervisor";
import {
  buildProductionWeb,
  productionWebBuild,
} from "@/test-support/real-web";
import { mkdtempReal } from "@/test-support/worktree-test-root";

type Profile = "personal-assistant" | "project-integration";
type Client = Awaited<ReturnType<typeof connectHttpMcp>>;
let suite: ProductionFaultSuite;
let stack: ProductionFaultFixture;
let ownerUserId: string;

// The setup-only clarification service resolves its project authority through getDb.
// The standalone Web process always uses its own isolated production connection.
vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => stack.database.db,
}));

beforeAll(async () => {
  if (process.env.MAISTER_ISOLATION_WEB_BUILD_LOG) {
    // The mandatory owner already built Web. Reject a missing, foreign or
    // superseded stamp before starting packaged clients.
    await productionWebBuild();
  } else {
    const logs =
      process.env.MAISTER_TEST_EVIDENCE_DIR ??
      (await mkdtempReal("packaged-mcp-"));

    await buildProductionWeb(path.join(logs, "packaged-next-build.log"));
  }
  suite = await startProductionFaultSuite();
}, 600_000);

afterAll(async () => {
  await suite?.stop();
}, 90_000);

async function credential(
  kind: "P" | "U" | "S",
  scopes: TokenScope[],
  projectId = stack.projectId,
) {
  return issueToken(
    {
      projectId: kind === "P" ? null : projectId,
      name: randomUUID(),
      scopes,
      ...(kind === "S" ? {} : { tokenKind: "user", ownerUserId }),
    },
    stack.database.db,
  );
}

async function invoke(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
) {
  const reply = await client.callTool({ name, arguments: args });
  const text = z
    .array(z.object({ text: z.string() }))
    .parse(reply.content)[0].text;

  return {
    text,
    error: reply.isError === true,
    status: reply._meta?.httpStatus,
    operationId: reply._meta?.operationId,
  };
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  const result = await invoke(client, name, args);

  expect(
    result.error,
    name + " " + result.status + " " + (result.error ? result.text : ""),
  ).toBe(false);
  expect(result.status, name).toBeGreaterThanOrEqual(200);
  expect(result.status, name).toBeLessThan(300);

  return JSON.parse(result.text);
}

// Only the controlled adapter publishes questions. The external client learns
// their identifiers and field schema exclusively through the public profile.
async function fixturePrompts(runId: string, count: number) {
  const prompts = async () => {
    const { rows } = await stack.database.pool.query<{
      acp_session_id: string;
    }>("SELECT acp_session_id FROM run_sessions WHERE run_id=$1", [runId]);

    if (!rows[0]?.acp_session_id) return [];
    const lines = (await readFile(stack.adapterLog, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean);

    return lines
      .map(
        (line) =>
          JSON.parse(line) as {
            sessionId: string;
            pid: number;
            method: string;
          },
      )
      .filter(
        (line) =>
          line.method === "session/prompt" &&
          line.sessionId === rows[0].acp_session_id,
      );
  };

  return vi.waitFor(
    async () => {
      const entries = await prompts();

      expect(entries).toHaveLength(count);

      return entries;
    },
    { timeout: 30000 },
  );
}

async function releaseFixturePrompt(
  runId: string,
  prompt: Readonly<{ sessionId: string; pid: number }>,
): Promise<void> {
  const invocation = invocationFromEnvironment();

  if (!invocation) throw new Error("Controlled prompt has no owning lane");
  const response = await fetch(
    `${stack.supervisor.url}/sessions?runId=${encodeURIComponent(runId)}`,
    { signal: AbortSignal.timeout(2_000) },
  );

  if (!response.ok)
    throw new Error(
      `Session lookup failed for ${runId}: HTTP ${response.status}`,
    );
  const sessions = z
    .array(
      z.object({
        sessionId: z.string(),
        acpSessionId: z.string().optional(),
        adapterPid: z.number().optional(),
        status: z.string(),
      }),
    )
    .parse(await response.json())
    .filter(
      (s) =>
        s.status === "live" &&
        s.adapterPid === prompt.pid &&
        s.acpSessionId === prompt.sessionId,
    );

  expect(sessions).toHaveLength(1);
  const { adapter } = await captureOwnedAdapterProcess({
    invocation,
    supervisor: stack.supervisor,
    sessionId: sessions[0].sessionId,
    expected: { runId, acpSessionId: prompt.sessionId },
  });

  expect(adapter.pid).toBe(prompt.pid);
  await signalInvocationProcess(invocation, adapter, "SIGUSR1");
}

async function publishScratchQuestion(
  runId: string,
  prompt: Awaited<ReturnType<typeof fixturePrompts>>[number],
) {
  const { client } = await createExecutionHosts({
    db: stack.database.db,
  }).executionFor(runId);
  const facade = await scratchQuestionFacade(stack.database.db, client, {
    adapter: "claude",
    model: "claude-sonnet-4-6",
  });
  const secret = facade?.env?.MAISTER_PROJECT_TOKEN;

  if (!secret) throw new Error("Scratch question authority missing");
  expect((await verifyToken(secret, stack.database.db)).boundRunId).toBe(runId);
  const result = await fetch(stack.web.url + "/api/v1/ext/scratch/human-asks", {
    method: "POST",
    headers: {
      authorization: "Bearer " + secret,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      requestKey: randomUUID(),
      question: "Proceed?",
      schema: {
        kind: "structured_ask",
        version: 2,
        sections: [
          {
            title: "Launch",
            questions: [
              {
                id: "approve",
                type: "boolean",
                label: "Proceed?",
                required: true,
              },
              { id: "notes", type: "file", label: "Notes", required: false },
            ],
          },
        ],
      },
    }),
  });

  expect(result.status, await result.text()).toBe(202);
  await releaseFixturePrompt(runId, prompt);
}

async function startHttp(profile: Profile) {
  const port = await freePort();
  const server = spawn(
    process.execPath,
    [path.resolve("../mcp/dist/main.js")],
    {
      env: {
        NODE_ENV: "production",
        MCP_PORT: String(port),
        MAISTER_MCP_TOOLSET: profile,
        MAISTER_API_BASE_URL: stack.web.url,
      },
      stdio: "ignore",
    },
  );
  const close = async () => {
    if (server.exitCode !== null || server.signalCode !== null) return;
    const exited = once(server, "exit");

    server.kill();
    await exited;
  };
  const url = new URL("http://127.0.0.1:" + port + "/mcp");

  try {
    await vi.waitFor(
      async () => {
        expect(server.exitCode).toBeNull();
        expect((await fetch(new URL("/health", url))).status).toBe(200);
      },
      { timeout: 10000 },
    );

    return { url, close };
  } catch (error) {
    await close();
    throw error;
  }
}

describe.each(["stdio", "http"] as const)("packaged %s", (transport) => {
  const observer = { id: randomUUID() };
  const scopeKey = "external:dev:qualification-target";
  const candidate = "2".repeat(40);
  const digest = "3".repeat(64);
  let installedRef = "1".repeat(40);
  const observerServer = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        deploymentScopeKey: scopeKey,
        installedRef,
        materialDigest: digest,
        observedAt: new Date().toISOString(),
      }),
    );
  });
  const servers = new Map<Profile, Awaited<ReturnType<typeof startHttp>>>();

  beforeAll(async () => {
    observerServer.listen(0, "127.0.0.1");
    await once(observerServer, "listening");
    const addr = observerServer.address();

    if (!addr || typeof addr === "string")
      throw new Error("Expected a loopback observer");
    vi.stubEnv(
      "MAISTER_SPACE_RELEASE_OBSERVERS",
      JSON.stringify({
        [scopeKey]: {
          principalId: observer.id,
          endpoint: "http://127.0.0.1:" + addr.port,
        },
      }),
    );
    vi.stubEnv("MAISTER_WEBHOOK_ALLOW_HOSTS", "127.0.0.1");
    vi.stubEnv("PACKAGED_WEBHOOK_SECRET", randomUUID());
    stack = await suite.startFixture({
      fixtureArgs: ["--controlled-prompt", "--lines", "0"],
      fixtureEnv: {
        MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "claude:claude-sonnet-4-6",
      },
    });
    const user = await stack.database.pool.query<{ id: string }>(
      "SELECT id FROM users WHERE email=$1",
      [WORKER_ADMIN.email],
    );

    ownerUserId = user.rows[0].id;
    await addProjectMember(stack.database.db, {
      projectId: stack.projectId,
      userId: ownerUserId,
      role: "admin",
    });
    if (transport === "http") {
      for (const profile of [
        "personal-assistant",
        "project-integration",
      ] as const)
        servers.set(profile, await startHttp(profile));
    }
  }, 180000);
  afterAll(async () => {
    try {
      await Promise.all([...servers.values()].map((server) => server.close()));
    } finally {
      vi.unstubAllEnvs();
      observerServer.closeAllConnections();
      observerServer.close();
      await stack?.close();
    }
  }, 90000);

  async function connect(
    token: string,
    toolset: Profile = "personal-assistant",
  ) {
    if (transport === "stdio") {
      const handle = await connectCompiledMcp({
        baseUrl: stack.web.url,
        token,
        toolset,
      });

      onTestFinished(handle.close);

      return handle.client;
    }
    const client = await connectHttpMcp(servers.get(toolset)!.url, token);

    onTestFinished(() => client.close());

    return client;
  }
  async function personal(...scopes: TokenScope[]) {
    return connect((await credential("P", scopes)).secret);
  }
  async function project() {
    const client = await personal("projects:read");

    const listed = z
      .object({
        projects: z
          .array(z.object({ slug: z.string(), id: z.string() }))
          .nonempty(),
      })
      .parse(await call(client, "project_list"));
    const owned = listed.projects.filter(({ id }) => id === stack.projectId);

    expect(owned).toHaveLength(1);

    return owned[0];
  }

  it("IT-EXSG-03 requires fresh consent to change and delete the discovered destination", async () => {
    const writer = await personal("notifications:subscriptions");
    const input = {
      action: "create",
      purpose: "attention",
      eventTypes: ["attention.digest"],
      webhook: {
        url: "https://example.org/private",
        signingSecretRef: "env:PRIVATE_REF",
      },
    };
    const review = async (body: Record<string, unknown>) =>
      z
        .object({ consentDigest: z.string() })
        .parse(await call(writer, "notification_subscription_preview", body));
    const create = { ...input, ...(await review(input)) };
    const other = await personal("notifications:subscriptions");

    expect(
      await invoke(other, "notification_subscription_create", create),
    ).toMatchObject({ error: true, status: 409 });
    const previous = await call(
      writer,
      "notification_subscription_create",
      create,
    );
    const change = {
      ...input,
      action: "replace",
      previous,
      webhook: { ...input.webhook, url: input.webhook.url + "/two" },
    };

    await call(writer, "notification_subscription_update", {
      ...change,
      ...(await review(change)),
    });
    const list = await call(writer, "notification_subscription_list");

    expect(JSON.stringify(list)).not.toMatch(/private|PRIVATE_REF/u);
    const [current] = z
      .object({ items: z.array(z.unknown()).length(1) })
      .parse(list).items;

    expect(current).toMatchObject({ destinationRevision: 2 });
    const remove = {
      previous: current,
      ...(await review({ action: "delete", previous: current })),
    };

    expect(
      await invoke(writer, "notification_subscription_delete", remove),
    ).toMatchObject({ status: 204, error: false });
    expect(await call(writer, "notification_subscription_list")).toMatchObject({
      items: [],
    });
  }, 30000);

  it("IT-EXTH-04 answers the addressed task from discovery and recovers the native receipt", async () => {
    const { db } = stack.database;
    const requesterUserId = await seedActiveUser(db);
    const projectId = stack.projectId;

    await addProjectMember(db, {
      userId: requesterUserId,
      projectId,
      role: "member",
    });
    const { taskId } = await createTask(
      { title: "Choose region", prompt: "Choose" },
      { projectId },
      db,
    );

    await requestClarification(
      {
        taskId,
        requesterUserId,
        request: {
          recipientUserId: ownerUserId,
          question: "Where?",
          reason: "Ambiguous",
          answerFormat: "text",
          blocking: true,
        },
      },
      db,
    );
    const reader = await personal("decisions:read");
    const decisions = () => call(reader, "decisions_list");
    const [item] = z
      .object({
        items: z
          .array(
            z.object({
              projectSlug: z.string(),
              taskId: z.string(),
              clarificationId: z.string(),
            }),
          )
          .length(1),
      })
      .parse(await decisions()).items;
    const answer = {
      slug: item.projectSlug,
      taskId: item.taskId,
      clarificationId: item.clarificationId,
      answer: "EU",
      operationKey: randomUUID(),
    };

    expect(await invoke(reader, "clarification_answer", answer)).toMatchObject({
      error: true,
      status: 403,
    });
    const writer = await personal("hitl:respond:human");

    await call(writer, "clarification_answer", answer);
    expect(await call(writer, "clarification_answer", answer)).toMatchObject({
      status: "answered",
      replayed: true,
    });
    expect(await decisions()).toMatchObject({ items: [] });
  }, 30000);

  it("IT-EXTH-08 discovers a real Scratch v2 question, cancels an upload and observes the successor prompt", async () => {
    const { slug } = await project();
    const reader = await personal("scratch:read");
    const [runnerId] = z
      .object({ runnerIds: z.array(z.string()).nonempty() })
      .parse(await call(reader, "scratch_options", { slug })).runnerIds;
    const start = {
      slug,
      runnerId,
      message: "Clarify the release",
      operationKey: randomUUID(),
    };

    expect(await invoke(reader, "scratch_start", start)).toMatchObject({
      error: true,
      status: 403,
    });
    const starterCred = await credential("P", ["scratch:start"]);
    const starter = await connect(starterCred.secret);
    const scratchBytes = Buffer.from(
      "packaged-scratch-file-" + randomUUID(),
      "utf8",
    );
    const scratchSha = createHash("sha256").update(scratchBytes).digest("hex");
    const reserveArgs = {
      slug,
      name: "context.txt",
      size: scratchBytes.byteLength,
      sha256: scratchSha,
      mediaType: "text/plain",
      operationKey: randomUUID(),
    };

    expect(
      await invoke(reader, "scratch_input_reserve", reserveArgs),
    ).toMatchObject({ error: true, status: 403 });
    const reservedDraft = z
      .object({
        uploadId: z.string(),
        status: z.literal("reserved"),
        putPath: z.string(),
      })
      .parse(await call(starter, "scratch_input_reserve", reserveArgs));
    const putResp = await fetch(new URL(reservedDraft.putPath, stack.web.url), {
      method: "PUT",
      headers: {
        authorization: "Bearer " + starterCred.secret,
        "content-type": "application/octet-stream",
      },
      body: scratchBytes,
    });

    expect(putResp.status, await putResp.clone().text()).toBe(200);
    const sealedDraft = z
      .object({
        uploadId: z.literal(reservedDraft.uploadId),
        status: z.literal("sealed"),
        inputId: z.string(),
      })
      .parse(
        await call(starter, "scratch_input_status", {
          slug,
          uploadId: reservedDraft.uploadId,
        }),
      );
    const { nativeId: runId } = z.object({ nativeId: z.string() }).parse(
      await call(starter, "scratch_start", {
        ...start,
        inputIds: [sealedDraft.inputId],
      }),
    );

    const [prompt] = await fixturePrompts(runId, 1);

    await publishScratchQuestion(runId, prompt);
    const inbox = await personal("hitl:inbox:read", "hitl:read");
    const pending = async () =>
      z
        .object({
          items: z.array(
            z.object({ hitlRequestId: z.string(), runId: z.string() }),
          ),
        })
        .parse(await call(inbox, "hitl_inbox")).items;

    await expect
      .poll(async () => (await pending()).length, { timeout: 30000 })
      .toBe(1);
    const [item] = await pending();

    expect(item.runId).toBe(runId);
    // Inbox visibility follows settlement of the first prompt. The adapter log
    // alone precedes projection writes that can exhaust the snapshot budget.
    const read = () => call(reader, "scratch_get", { slug, runId });
    const current = await readAcrossWriters(
      stack.database.db,
      "IT-EXTH-08",
      [sql`UPDATE projects SET name=name WHERE id=${stack.projectId}`],
      read,
    );

    const expected = { runId, visibility: "private", status: "NeedsInput" };

    expect(current).toMatchObject(expected);
    expect(await read()).toMatchObject(expected);

    const detail = await call(inbox, "hitl_list", { runId: item.runId });
    const [question] = z
      .object({
        hitl: z.array(
          z.object({
            structuredAsk: z.object({
              version: z.literal(2),
              sections: z.array(
                z.object({
                  questions: z.array(
                    z.object({ type: z.string(), id: z.string() }),
                  ),
                }),
              ),
            }),
          }),
        ),
      })
      .parse(detail).hitl;
    const fields = question.structuredAsk.sections[0].questions;
    const field = {
      ...item,
      fieldId: fields.find((q) => q.type === "file")!.id,
    };
    const token = await credential("P", [
      "hitl:attachments:upload",
      "hitl:respond:human",
      "hitl:read",
    ]);
    const writer = await connect(token.secret);
    const data = Buffer.from('{"release":true}');
    const reserve = {
      ...field,
      intentKey: randomUUID(),
      name: "note.json",
      byteSize: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
      declaredMediaType: "application/json",
      expectedDraftVersion: 0,
    };
    const upload = z
      .object({ uploadId: z.string(), draftVersion: z.number() })
      .parse(await call(writer, "hitl_media_upload_reserve", reserve));
    const cancel = {
      ...field,
      uploadId: upload.uploadId,
      expectedDraftVersion: upload.draftVersion,
    };

    expect(
      await invoke(inbox, "hitl_media_upload_cancel", cancel),
    ).toMatchObject({ error: true, status: 403 });
    expect(
      await invoke(writer, "hitl_media_upload_cancel", cancel),
    ).toMatchObject({ error: false, status: 204 });
    const empty = z
      .object({ state: z.literal("empty"), draftVersion: z.number() })
      .parse(await call(writer, "hitl_media_upload_status", field));
    const draft = z
      .object({
        contentPath: z.string(),
        uploadId: z.string(),
        draftVersion: z.number(),
      })
      .parse(
        await call(writer, "hitl_media_upload_reserve", {
          ...reserve,
          intentKey: randomUUID(),
          expectedDraftVersion: empty.draftVersion,
        }),
      );
    const content = new URL(draft.contentPath, stack.web.url);

    expect(content.origin).toBe(stack.web.url);
    const uploadResult = await fetch(content, {
      method: "PUT",
      redirect: "error",
      headers: {
        authorization: "Bearer " + token.secret,
        "content-type": "application/octet-stream",
        "content-digest": objectDigest(reserve.sha256),
      },
      body: new Uint8Array(data),
    });

    expect(uploadResult.status, await uploadResult.text()).toBe(200);
    // PUT can finish before the host's canonical object event is projected.
    const receipt = z.object({
      uploadId: z.literal(draft.uploadId),
      draftVersion: z.literal(draft.draftVersion),
    });
    const status = z.discriminatedUnion("state", [
      receipt.extend({
        state: z.literal("uploading"),
        attachmentId: z.never().optional(),
      }),
      receipt.extend({
        state: z.literal("sealed"),
        attachmentId: z.string().min(1),
      }),
    ]);
    const sealed = await poll(
      async () => {
        const current = status.parse(
          await call(writer, "hitl_media_upload_status", {
            ...field,
            uploadId: draft.uploadId,
          }),
        );

        return current.state === "uploading" ? null : current;
      },
      30_000,
      `IT-EXTH-08 upload ${draft.uploadId} to seal at version ${draft.draftVersion}`,
    );
    const answer = {
      ...item,
      response: {
        answers: {
          [fields.find((q) => q.type === "boolean")!.id]: true,
          [field.fieldId]: { attachmentId: sealed.attachmentId },
        },
      },
    };

    expect(await invoke(inbox, "hitl_respond", answer)).toMatchObject({
      error: true,
      status: 403,
    });
    await call(writer, "hitl_respond", answer);
    expect(await pending()).toEqual([]);
    expect(await call(writer, "hitl_answer_get", item)).toMatchObject({
      state: "accepted",
      sameCredential: true,
    });
    const prompts = await fixturePrompts(runId, 2);

    expect(prompts).toHaveLength(2);
    await releaseFixturePrompt(runId, prompts[1]);
    await expect
      .poll(async () => call(writer, "hitl_answer_get", item), {
        timeout: 30000,
        interval: 500,
      })
      .toMatchObject({
        delivery: "delivered",
        sameCredential: true,
        fileDelivery: "delivered",
        continuation: "continued",
      });
    const accepted = z
      .object({ acceptedId: z.string(), attempts: z.number() })
      .parse(await call(writer, "hitl_answer_get", item));
    const retry = { ...item, acceptedId: accepted.acceptedId };

    expect(await invoke(inbox, "hitl_delivery_retry", retry)).toMatchObject({
      error: true,
      status: 403,
    });
    expect(await call(writer, "hitl_delivery_retry", retry)).toMatchObject({
      ...accepted,
      delivery: "delivered",
      retryAllowed: false,
    });
  }, 120000);

  it("IT-EXSG-01 discovers a project webhook and reconciles separate user and service admissions", async () => {
    const { id: projectId, slug } = await project();
    const installedPath = path.join(stack.root, "agent-package");
    const seeded = await seedAgentDefinition(stack.database.db, {
      projectId,
      installedPath,
      terminalDelayMs: 0,
    });
    const source = path.join(installedPath, "maister-agents", "researcher.md");

    await writeFile(
      source,
      (await readFile(source, "utf8")).replace(
        "  - manual",
        "  - manual\n  - cron\n  - webhook",
      ),
    );
    await stack.database.pool.query(
      'UPDATE agents SET triggers=\'["manual","cron","webhook"]\' WHERE id=$1',
      [seeded.agentId],
    );
    await stack.database.pool.query(
      "INSERT INTO agent_memory_cutover(generation) VALUES(1) ON CONFLICT DO NOTHING",
    );
    const reader = await connect(
      (await credential("S", ["agents:read"])).secret,
      "project-integration",
    );
    const catalog = z.object({
      items: z.array(z.object({ agentId: z.string() })).nonempty(),
      nextCursor: z.string().optional(),
    });
    const seen = new Set<string>();
    const { agentId } = seeded;
    let cursor: string | undefined;

    for (;;) {
      const page = catalog.parse(
        await call(reader, "agent_list", {
          slug,
          ...(cursor ? { cursor } : {}),
        }),
      );

      if (page.items.some((agent) => agent.agentId === agentId)) break;
      if (!page.nextCursor || seen.has(page.nextCursor))
        throw new Error("Seeded agent missing from the authorized catalog");
      cursor = page.nextCursor;
      seen.add(cursor);
    }
    const variant = "legacy_project_webhook";
    const input = { agentId, variant, projectId };

    expect(await invoke(reader, "agent_event_sources", input)).toMatchObject({
      error: true,
      status: 403,
    });
    const accepted = new Map<"U" | "S", string>();

    for (const kind of ["U", "S"] as const) {
      const client = await connect(
        (await credential(kind, ["agents:trigger"])).secret,
        "project-integration",
      );

      expect(await call(client, "agent_event_sources", input)).toMatchObject({
        sources: [{ inputSchema: { type: "object" } }],
      });
      const event = {
        agentId,
        variant,
        eventId: 317,
        payload: { action: "check" },
      };
      const first = z
        .object({ runId: z.string() })
        .parse(await call(client, "agent_event_submit", event));

      accepted.set(kind, first.runId);
      const duplicate = await invoke(client, "agent_event_submit", event);

      expect(duplicate).toMatchObject({ error: true, status: 409 });
      expect(JSON.parse(duplicate.text)).toMatchObject({
        outcome: "duplicate",
        runId: first.runId,
      });
    }
    expect(new Set(accepted.values()).size).toBe(2);
    const userRun = z.string().parse(accepted.get("U"));
    const serviceRun = z.string().parse(accepted.get("S"));
    const [userPrompt] = await fixturePrompts(userRun, 1);

    await fixturePrompts(serviceRun, 1);
    const target = { slug, agentId };
    const details = async () =>
      z
        .object({
          linkId: z.string(),
          linkRevision: z.number(),
          schedulesRevision: z.number(),
          installRevision: z.string(),
          effectiveRevision: z.string(),
        })
        .parse(await call(reader, "agent_get", target));
    const {
      linkId,
      linkRevision: expectedRevision,
      installRevision,
      schedulesRevision,
    } = await details();
    const config = await personal("agents:configure");
    const patch = {
      ...target,
      linkId,
      expectedRevision,
      installRevision,
      schedulesRevision,
      enabled: true,
    };
    const digestSchema = z.object({ digest: z.string() });
    const bindingImpact = digestSchema.extend({ impacts: z.array(z.string()) });
    const impact = bindingImpact.parse(
      await call(config, "agent_binding_preview", {
        ...patch,
        action: "update",
      }),
    );
    const update = {
      ...patch,
      impactDigest: impact.digest,
      operationKey: randomUUID(),
    };

    expect(await invoke(reader, "agent_update", update)).toMatchObject({
      error: true,
      status: 403,
    });
    expect(impact.impacts).toContain("work=2");
    await call(config, "agent_update", update);

    // The first update ran with both exact ACP turns held. For the second
    // preview change only the work set, keeping link and schedule guards fixed.
    const current = await details();
    const nextPatch = { ...patch, expectedRevision: current.linkRevision };
    const previewBinding = async () =>
      bindingImpact.parse(
        await call(config, "agent_binding_preview", {
          ...nextPatch,
          action: "update",
        }),
      );
    const before = await previewBinding();

    expect(before.impacts).toContain("work=2");
    await releaseFixturePrompt(userRun, userPrompt);
    await expect
      .poll(
        async () => {
          const { rows } = await stack.database.pool.query<{
            id: string;
            status: string;
          }>(
            "SELECT id, status FROM runs WHERE project_id=$1 AND source_agent_id=$2 AND id=ANY($3::text[])",
            [projectId, agentId, [userRun, serviceRun]],
          );

          return Object.fromEntries(rows.map((row) => [row.id, row.status]));
        },
        { timeout: 30_000 },
      )
      .toEqual({
        [userRun]: expect.stringMatching(/^(Done|Review)$/),
        [serviceRun]: "Running",
      });
    const stale = await invoke(config, "agent_update", {
      ...nextPatch,
      impactDigest: before.digest,
      operationKey: randomUUID(),
    });

    expect(stale).toMatchObject({ error: true, status: 409 });
    expect(JSON.parse(stale.text)).toMatchObject({
      details: { reason: "agent_binding_changed" },
    });
    expect(await details()).toEqual(current);
    const after = await previewBinding();

    expect(after.impacts).toContain("work=1");
    expect(after.digest).not.toBe(before.digest);
    const scheduler = await personal("schedules:manage");
    const scheduleReader = await personal("schedules:read");
    const { binding } = z
      .object({
        binding: z.object({
          linkId: z.string(),
          linkRevision: z.number(),
          expectedSchedulesRevision: z.number(),
          installRevision: z.string(),
        }),
      })
      .parse(await call(scheduleReader, "agent_schedule_list", target));
    const rules = [
      { kind: "cron", enabled: false, cron: "0 9 * * *", timezone: "UTC" },
    ];
    const preview = digestSchema.parse(
      await call(scheduler, "agent_schedule_preview", {
        ...target,
        ...binding,
        rules,
      }),
    );
    const save = {
      ...target,
      rules,
      guard: { ...binding, impactDigest: preview.digest },
      operationKey: randomUUID(),
    };

    expect(
      await invoke(scheduleReader, "agent_schedule_create", save),
    ).toMatchObject({ error: true, status: 403 });
    const registration = z
      .object({ nativeId: z.string() })
      .parse(await call(scheduler, "agent_schedule_create", save));

    await call(scheduleReader, "agent_schedule_get", {
      ...target,
      scheduleId: registration.nativeId,
    });
    const { effectiveRevision } = await details();
    const selection = { ...target, effectiveRevision };
    const launcher = await personal("agents:launch");

    await call(launcher, "agent_preflight", selection);
    const request = { ...selection, operationKey: randomUUID() };

    expect(await invoke(reader, "agent_launch", request)).toMatchObject({
      error: true,
      status: 403,
    });
    const receipt = z
      .object({ nativeId: z.string() })
      .parse(await call(launcher, "agent_launch", request));

    expect(await call(launcher, "agent_launch", request)).toMatchObject(
      receipt,
    );
    await createTask(
      { title: "Protected", prompt: "manual" },
      { projectId },
      stack.database.db,
    );
    const available = z
      .object({
        tasks: z.array(
          z.object({ id: z.string(), title: z.string(), revision: z.number() }),
        ),
      })
      .parse(await call(await personal("tasks:read"), "task_list", { slug }));
    const protectedTask = available.tasks.find((t) => t.title === "Protected")!;
    const guarded = {
      ...selection,
      operationKey: randomUUID(),
      taskId: protectedTask.id,
      schemaVersion: 1,
      intent: "automatic",
      expectedTaskRevision: protectedTask.revision,
    };

    expect(await invoke(launcher, "agent_launch", guarded)).toMatchObject({
      error: true,
      status: 403,
    });
    const refusal = await invoke(
      await personal("agents:launch", "runs:launch"),
      "agent_launch",
      guarded,
    );

    expect(refusal).toMatchObject({ error: true, status: 409 });
    expect(JSON.parse(refusal.text)).toMatchObject({
      details: { nextAction: "open_web", handoff: "/projects/" + slug },
    });
  }, 60000);

  it("IT-EXSG-02 separates callback discovery, S-only signal receipts and keyed gate reports", async () => {
    const { slug } = await project();
    const token = await credential("S", ["waits:signal"]);
    const client = await connect(token.secret, "project-integration");
    // Exercise a historical bound user with the exact grant to isolate class enforcement.
    const user = await connect(
      (await credential("U", ["waits:signal"])).secret,
      "project-integration",
    );
    const { pool } = stack.database;
    const launched = await stack.launchFlow();

    await fixturePrompts(launched, 1);
    const { ref, head, attempt, reserve } = await seedPushCallback(
      pool,
      stack.projectId,
      launched,
      token.tokenId,
    );

    await reserve(1);
    await pool.query(
      "INSERT INTO gate_results(id,run_id,node_attempt_id,gate_id,kind,mode,status) VALUES($1,$2,$3,'ci','external_check','blocking','pending')",
      [randomUUID(), launched, attempt],
    );
    const query = { slug, ref, headSha: head, signal: "build" };
    const address = z
      .object({ waitId: z.string(), runId: z.string() })
      .parse(await call(client, "wait_callback_get", query));
    const input = {
      ...address,
      headSha: head,
      name: "build",
      outcome: "success",
      operationKey: randomUUID(),
    };

    expect(await invoke(user, "wait_signal", input)).toMatchObject({
      error: true,
      status: 403,
    });
    const first = await call(client, "wait_signal", input);

    expect(first).toMatchObject({
      disposition: "accepted",
      application: "pending",
    });
    expect(await call(client, "wait_signal", input)).toMatchObject({
      disposition: "duplicate",
    });
    expect(await call(client, "wait_status_get", address)).toMatchObject({
      application: "pending",
    });
    const report = {
      runId: address.runId,
      gateId: "ci",
      status: "passed",
      commitSha: head,
      operationKey: randomUUID(),
    };

    expect(await invoke(client, "gate_report", report)).toMatchObject({
      error: true,
      status: 403,
    });
    const reporter = await connect(
      (await credential("S", ["gates:report"])).secret,
      "project-integration",
    );
    const accepted = await call(reporter, "gate_report", report);

    expect(accepted).toMatchObject({
      artifactId: expect.any(String),
      status: "passed",
    });
    expect(await call(reporter, "gate_report", report)).toEqual(accepted);
  }, 90000);

  it("IT-EXSG-04 correlates a signed pointer with exactly one subscription revision and an authorized read", async () => {
    const { id: projectId } = await project();
    const receiver = await startWebhookReceiver();

    onTestFinished(() => receiver.close());
    const token = await personal(
      "notifications:subscriptions",
      "notifications:events",
      "tasks:read",
    );
    const input = {
      action: "create",
      purpose: "reference",
      eventTypes: ["task.changed"],
      projectIds: [projectId],
      webhook: {
        url: receiver.url,
        signingSecretRef: "env:PACKAGED_WEBHOOK_SECRET",
      },
    };
    const consent = z
      .object({ consentDigest: z.string() })
      .parse(await call(token, "notification_subscription_preview", input));
    const subscription = z
      .object({ subscriptionId: z.string(), destinationRevision: z.number() })
      .parse(
        await call(token, "notification_subscription_create", {
          ...input,
          ...consent,
        }),
      );
    const { taskId } = await createTask(
      { title: "Callback", prompt: "private-input" },
      { projectId },
      stack.database.db,
    );

    await runWebhookDeliveryJob({ db: stack.database.db });
    await expect.poll(() => receiver.requests.length).toBe(1);
    const [{ headers, rawBody }] = receiver.requests;

    expect(rawBody).not.toContain("private-input");
    const [time, mac] = headers["x-maister-signature"].split(",");
    const deliveryId = headers["x-maister-delivery-id"];

    expect(mac).toBe(
      "v1=" +
        createHmac("sha256", process.env.PACKAGED_WEBHOOK_SECRET!)
          .update(time.slice(2) + "." + deliveryId + "." + rawBody)
          .digest("hex"),
    );
    const { id, reference } = z
      .object({ id: z.string(), reference: z.string() })
      .parse(JSON.parse(rawBody));

    expect(id).toBe(headers["x-maister-event-id"]);
    const receipt = await call(token, "notification_delivery_get", {
      subscriptionId: subscription.subscriptionId,
      deliveryId,
    });

    expect(receipt).toMatchObject({
      eventId: id,
      destinationRevision: subscription.destinationRevision,
      state: "sent",
    });
    expect(
      await call(token, "event_reference_resolve", { reference }),
    ).toMatchObject({ resourceId: taskId, kind: "task.changed" });
    expect(
      await invoke(
        await personal("notifications:events", "tasks:read"),
        "event_reference_resolve",
        { reference },
      ),
    ).toMatchObject({ error: true, status: 404 });
    const previous = await call(token, "notification_subscription_list");
    const [current] = z
      .object({ items: z.array(z.unknown()).length(1) })
      .parse(previous).items;
    const remove = z.object({ consentDigest: z.string() }).parse(
      await call(token, "notification_subscription_preview", {
        action: "delete",
        previous: current,
      }),
    );

    expect(
      await invoke(token, "notification_subscription_delete", {
        ...remove,
        previous: current,
      }),
    ).toMatchObject({ status: 204 });
  }, 30000);

  it("IT-EXSG-05 resumes a personal activity snapshot across transports and rejects a different integration", async () => {
    const { id: projectId } = await project();
    const { taskId } = await createTask(
      { title: "Cursor", prompt: "Track this" },
      { projectId },
      stack.database.db,
    );
    const emit = () =>
      stack.database.pool.query(
        "INSERT INTO task_activity(id,task_id,project_id,actor_type,event_kind,payload) VALUES(gen_random_uuid()::text,$1,$2,'system','run_launched','{}')",
        [taskId, projectId],
      );

    await emit();
    await emit();
    const client = await personal("activity:read");
    const query = { pagination: "snapshot", projectId, limit: 1 };
    const page = z.object({
      rows: z.array(z.object({ id: z.string() })),
      nextCursor: z.string().nullish(),
      resumeCursor: z.string(),
    });
    const first = page.parse(await call(client, "activity_feed", query));

    expect(first.nextCursor).toBeTruthy();
    const next = { ...query, cursor: first.nextCursor };

    expect(
      await invoke(await personal("activity:read"), "activity_feed", next),
    ).toMatchObject({ error: true, status: 409 });
    const second = page.parse(await call(client, "activity_feed", next));

    expect(second.rows[0].id).not.toBe(first.rows[0].id);
    expect(second.resumeCursor).toEqual(first.resumeCursor);
    await emit();
    expect(
      await call(client, "activity_feed", {
        ...query,
        resumeCursor: first.resumeCursor,
        waitMs: 1000,
      }),
    ).toMatchObject({ changed: true });
  }, 30000);

  it("IT-EXAS-06 schedules a discovered task through a bound user and refuses a stale deletion", async () => {
    const { id: projectId, slug } = await project();

    await createTask(
      { title: "Daily", prompt: "Monitor" },
      { projectId },
      stack.database.db,
    );
    const reader = await connect(
      (await credential("U", ["tasks:read", "schedules:read"])).secret,
      "project-integration",
    );
    const candidates = z
      .object({
        tasks: z.array(
          z.object({ id: z.string(), title: z.string(), revision: z.number() }),
        ),
      })
      .parse(await call(reader, "task_list", { slug }));
    const task = candidates.tasks.find((t) => t.title === "Daily")!;
    const schedule = {
      taskId: task.id,
      name: "Morning",
      cron: "0 9 * * *",
      timezone: "UTC",
      overlapPolicy: "skip",
      enabled: true,
      targetRevision: String(task.revision),
    };
    const create = { slug, ...schedule, operationKey: randomUUID() };

    expect(await invoke(reader, "task_schedule_create", create)).toMatchObject({
      error: true,
      status: 403,
    });
    const writer = await connect(
      (await credential("U", ["schedules:manage"])).secret,
      "project-integration",
    );

    const once = {
      taskId: task.id,
      at: "2090-11-05T01:30:00-05:00",
      timezone: "America/New_York",
      targetRevision: String(task.revision),
    };

    expect(
      await call(writer, "scheduled_launch_preview", { slug, ...once }),
    ).toMatchObject({ nextFireAt: "2090-11-05T06:30:00.000Z" });
    const book = { slug, ...once, operationKey: randomUUID() };

    expect(await invoke(reader, "scheduled_launch_create", book)).toMatchObject(
      { error: true, status: 403 },
    );
    const booked = z
      .object({ nativeId: z.string() })
      .parse(await call(writer, "scheduled_launch_create", book));
    const slot = { slug, scheduleId: booked.nativeId };

    const currentTag = async () =>
      z
        .object({ etag: z.string() })
        .parse(await call(reader, "scheduled_launch_get", slot)).etag;

    await call(writer, "scheduled_launch_reschedule", {
      ...slot,
      schedule: { ...once, at: "2091-11-05T00:30:00Z" },
      ifMatch: await currentTag(),
      operationKey: randomUUID(),
    });
    await call(writer, "scheduled_launch_cancel", {
      ...slot,
      ifMatch: await currentTag(),
      operationKey: randomUUID(),
    });
    await call(writer, "task_schedule_preview", { slug, ...schedule });
    const created = z
      .object({ nativeId: z.string() })
      .parse(await call(writer, "task_schedule_create", create));

    expect(await call(writer, "task_schedule_create", create)).toMatchObject(
      created,
    );
    const target = { slug, scheduleId: created.nativeId };

    expect(await call(reader, "task_schedule_get", target)).toMatchObject({
      revision: 1,
    });
    await call(writer, "task_schedule_update", {
      ...target,
      schedule: { ...schedule, enabled: false },
      expectedRevision: 1,
      operationKey: randomUUID(),
    });
    expect(
      await invoke(writer, "task_schedule_delete", {
        ...target,
        expectedRevision: 1,
        operationKey: randomUUID(),
      }),
    ).toMatchObject({ error: true, status: 409 });
    await call(writer, "task_schedule_delete", {
      ...target,
      expectedRevision: 2,
      operationKey: randomUUID(),
    });
    expect(await call(reader, "task_schedule_list", { slug })).toMatchObject({
      items: [],
    });
  }, 60000);

  it("IT-EXPW-11 discovers a proposal, publishes only the reviewed revision and returns the evidence for revision", async () => {
    const db = drizzle(stack.database.pool, { schema });
    const owner = {
      id: ownerUserId,
      role: "admin" as const,
      accountStatus: "active" as const,
      mustChangePassword: false,
    };
    const visible = stack.projectId;
    const hidden = await seedProject(stack.database.db, {
      slug: "support-" + randomUUID().slice(0, 8),
    });

    await addProjectMember(stack.database.db, {
      projectId: hidden,
      userId: owner.id,
      role: "admin",
    });
    const space = await createSpace(db, owner, randomUUID(), {
      slug: "pair-" + randomUUID().slice(0, 8),
      name: "Pair",
      projectIds: [visible, hidden],
    });

    await seedProposal(db, { owner, visible, hidden, spaceId: space.id });
    const reader = await personal("spaces:discuss", "initiatives:read");
    const list = z
      .object({
        items: z.array(
          z.object({
            title: z.string(),
            discussionId: z.string(),
            spaceId: z.string().optional(),
          }),
        ),
      })
      .parse(await call(reader, "space_discussion_list"));
    const { discussionId, spaceId } = list.items.find(
      (row) => row.title === "Release coordination",
    )!;
    const detail = z
      .object({
        proposals: z.array(z.object({ proposalId: z.string() })).nonempty(),
      })
      .parse(await call(reader, "space_discussion_get", { discussionId }));
    const draft = { discussionId, ...detail.proposals[0] };
    const proposal = async () =>
      z
        .object({
          head: z.string(),
          scopeGeneration: z.number(),
          contextEpoch: z.number(),
          payload: z
            .object({
              items: z.array(z.object({ projectId: z.string() }).passthrough()),
            })
            .passthrough(),
        })
        .parse(await call(reader, "initiative_proposal_get", draft));
    const head = await proposal();
    const guard = {
      ...draft,
      contextEpoch: head.contextEpoch,
      expectedScopeGeneration: head.scopeGeneration,
    };
    const edit = {
      ...guard,
      expectedHead: head.head,
      payload: { ...head.payload, title: "Reviewed deployment" },
    };
    const editor = await personal("initiatives:propose");

    await call(editor, "initiative_proposal_diff", edit);
    const revision = { ...edit, operationKey: randomUUID() };

    expect(
      await invoke(reader, "initiative_proposal_edit", revision),
    ).toMatchObject({ error: true, status: 403 });
    await call(editor, "initiative_proposal_edit", revision);
    const updated = await proposal();

    expect(updated.head).toBe("2");
    const publish = {
      ...guard,
      expectedHead: updated.head,
      taskPublications: updated.payload.items,
    };
    const confirmer = await personal("initiatives:confirm");
    const preview = z
      .object({ previewId: z.string() })
      .parse(await call(confirmer, "initiative_confirm_preview", publish));
    const commit = { ...publish, ...preview, operationKey: randomUUID() };

    expect(await invoke(reader, "initiative_confirm", commit)).toMatchObject({
      error: true,
      status: 403,
    });
    const receipt = z
      .object({
        initiativeId: z.string(),
        confirmationId: z.string(),
        tasks: z
          .array(z.object({ taskId: z.string(), projectId: z.string() }))
          .length(2),
      })
      .parse(await call(confirmer, "initiative_confirm", commit));

    expect(await call(confirmer, "initiative_confirm", commit)).toMatchObject(
      receipt,
    );
    const point = { spaceId, initiativeId: receipt.initiativeId };
    const sample = await evidenceFixture(
      stack.database.db,
      owner,
      visible,
      receipt.tasks.find((t) => t.projectId === visible)!.taskId,
    );

    await sample(1, null, "Candidate material");
    const inputs = async () =>
      z
        .object({
          scopeGeneration: z.number(),
          agreementRevision: z.number(),
          criteria: z.array(z.object({ criterionId: z.string() })).nonempty(),
          reviewGeneration: z.number(),
          reviewBasisId: z.string().nullish(),
          candidates: z.array(z.object({ id: z.string() })),
        })
        .parse(await call(reader, "initiative_review_inputs", point));
    const before = await inputs();
    const evidence = {
      ...point,
      expectedAgreementRevision: before.agreementRevision,
      expectedReviewGeneration: before.reviewGeneration,
      expectedScopeGeneration: before.scopeGeneration,
      criterionIds: [before.criteria[0].criterionId],
      artifactRevisionId: before.candidates[0].id,
      operationKey: randomUUID(),
    };

    expect(await invoke(reader, "initiative_evidence", evidence)).toMatchObject(
      { error: true, status: 403 },
    );
    await call(
      await personal("initiatives:evidence"),
      "initiative_evidence",
      evidence,
    );
    await stack.database.pool.query(
      "UPDATE tasks SET status='Done' WHERE id=ANY($1)",
      [receipt.tasks.map((t) => t.taskId)],
    );
    const current = await inputs();
    const decision = {
      ...point,
      expectedScopeGeneration: current.scopeGeneration,
      reviewBasisId: current.reviewBasisId,
      decision: "return",
      comment: "Update the report",
      affectedIds: evidence.criterionIds,
      operationKey: randomUUID(),
    };

    expect(await invoke(reader, "initiative_review", decision)).toMatchObject({
      error: true,
      status: 403,
    });
    const reviewer = await personal("initiatives:review");
    const returned = await call(reviewer, "initiative_review", decision);

    expect(await call(reviewer, "initiative_review", decision)).toEqual(
      returned,
    );
  }, 90000);

  it("IT-EXPW-06 reviews each membership, enrollment, reference and Space lifecycle change against the latest generation", async () => {
    const email = "guest@example.test";

    await stack.database.pool.query(
      "INSERT INTO users(id,email,role,account_status) VALUES($1,$2,'member','active')",
      [randomUUID(), email],
    );
    const { id: projectId, slug } = await project();

    await createTask(
      { title: "Space reference", prompt: "Review" },
      { projectId },
      stack.database.db,
    );
    const reader = await personal("spaces:read");
    const manager = await personal("spaces:read", "spaces:manage");
    const members = await personal("spaces:read", "spaces:members");
    const projects = await personal("spaces:read", "spaces:projects");
    const relations = await personal("spaces:read", "spaces:relations");
    const other = await personal("projects:read");
    const spaceId = z.object({ nativeId: z.string() }).parse(
      await call(manager, "space_create", {
        name: "Lifecycle",
        slug: "work-" + randomUUID(),
        operationKey: randomUUID(),
      }),
    ).nativeId;
    const point = { spaceId };
    const view = async () =>
      z
        .object({
          revision: z.number(),
          scopeGeneration: z.number(),
          state: z.string(),
        })
        .parse(await call(reader, "space_get", point));

    async function apply(
      actor: typeof reader,
      action: string,
      fields: Record<string, unknown> = {},
      impact = fields,
    ) {
      const { revision, scopeGeneration: expectedScopeGeneration } =
        await view();
      const inspect = {
        spaceId,
        expectedScopeGeneration,
        revision,
        action,
        ...impact,
      };
      const { digest } = z
        .object({ digest: z.string() })
        .parse(await call(actor, "space_impact", inspect));
      const input = {
        spaceId,
        expectedScopeGeneration,
        ifMatch: '"' + revision + '"',
        impactDigest: digest,
        operationKey: randomUUID(),
        ...fields,
      };
      const tool = "space_" + action;

      expect(await invoke(reader, tool, input), tool).toMatchObject({
        error: true,
        status: 403,
      });

      return call(actor, tool, input);
    }
    for (const tool of [
      "space_member_list",
      "space_project_list",
      "space_reference_list",
      "space_overview",
    ])
      expect(await invoke(other, tool, point)).toMatchObject({
        error: true,
        status: 403,
      });
    await call(reader, "space_overview", point);
    const rows = async (tool: string) =>
      z
        .object({
          items: z.array(
            z.object({ id: z.string(), role: z.string().optional() }),
          ),
        })
        .parse(await call(reader, tool, point)).items;

    await apply(members, "member_invite", { email, role: "reader" });
    const memberId = (await rows("space_member_list")).find(
      (m) => m.role === "reader",
    )!.id;

    await apply(
      members,
      "member_role",
      { memberId, role: "contributor" },
      { targetId: memberId, role: "contributor" },
    );
    await apply(members, "member_remove", { memberId }, { targetId: memberId });
    expect(await rows("space_member_list")).toHaveLength(1);
    await apply(projects, "project_enroll", { projectId });
    expect(await rows("space_project_list")).toMatchObject([{ id: projectId }]);
    const targetId = z
      .object({
        tasks: z.array(z.object({ id: z.string(), title: z.string() })),
      })
      .parse(await call(await personal("tasks:read"), "task_list", { slug }))
      .tasks.find((t) => t.title === "Space reference")!.id;

    await apply(relations, "reference_link", {
      projectId,
      targetId,
      refKind: "task",
    });
    const referenceId = (await rows("space_reference_list"))[0].id;

    await apply(
      relations,
      "reference_unlink",
      { referenceId },
      { targetId: referenceId },
    );
    expect(await rows("space_reference_list")).toEqual([]);
    await apply(projects, "project_withdraw", { projectId });
    await apply(manager, "retire");
    expect((await view()).state).toBe("retired");
    await apply(manager, "restore");
    expect((await view()).state).toBe("active");
  }, 90000);

  it("IT-EDGE-EXTM-04 checks each advertised operation and rejects the wrong class, scope and revoked token", async () => {
    const token = await credential("P", ["agents:read"]);
    const reader = await connect(token.secret);
    const integration = await connect(token.secret, "project-integration");

    for (const [profile, client] of [
      ["personal-assistant", reader],
      ["project-integration", integration],
    ] as const) {
      const expected = Object.keys(TOOL_OP).filter((name) =>
        TOOL_OP[name].profiles.includes(profile),
      );
      const actual = (await client.listTools()).tools.map((tool) => tool.name);

      expect(actual.sort()).toEqual(expected.sort());
    }
    const { slug } = await project();

    await call(reader, "agent_list", { slug });
    expect(
      await invoke(await personal("projects:read"), "agent_list", { slug }),
    ).toMatchObject({
      error: true,
      status: 403,
    });
    expect(await invoke(integration, "project_list")).toMatchObject({
      error: true,
      status: undefined,
    });
    expect(await invoke(integration, "agent_list", { slug })).toMatchObject({
      error: true,
      status: 403,
    });
    const service = await credential("S", ["agents:read"]);
    const runId = await seedRun(stack.database.db, {
      projectId: stack.projectId,
      runKind: "flow",
      status: "Running",
    });
    const machine = await issueOrchestratorRunToken({
      projectId: stack.projectId,
      runId,
      db: stack.database.db,
    });
    const runtime = await connect(machine.secret, "project-integration");

    expect(await invoke(runtime, "task_list", { slug })).toMatchObject({
      error: true,
      status: 403,
    });

    expect(
      await invoke(await connect(service.secret), "agent_list", { slug }),
    ).toMatchObject({ error: true, status: 403 });
    await call(
      await connect(service.secret, "project-integration"),
      "agent_list",
      { slug },
    );
    await stack.database.pool.query(
      "UPDATE project_tokens SET revoked_at=now() WHERE id=$1",
      [token.tokenId],
    );
    expect(await invoke(reader, "agent_list", { slug })).toMatchObject({
      error: true,
      status: 401,
    });
  }, 60000);

  it("IT-EDGE-ISO-21 preserves a REST effect across MCP replay and rejects wrong-profile or revoked actors", async () => {
    const { slug, id: projectId } = await project();
    const taskId = randomUUID();
    const operationKey = randomUUID();
    const body = "Retain a single comment across REST and MCP.";
    const service = await credential("S", ["comments:create"], projectId);

    await stack.database.db.insert(tasks).values({
      id: taskId,
      projectId,
      number: 9871,
      title: "Actor isolation comment",
      prompt: "Check the operation receipt",
    });
    const rest = (text: string) => fetch(
      `${stack.web.url}/api/v1/ext/projects/${slug}/tasks/${taskId}/comments`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${service.secret}`,
          "Content-Type": "application/json",
          "Idempotency-Key": operationKey,
        },
        body: JSON.stringify({ body: text }),
      },
    );

    const created = await rest(body);
    const accepted = z.object({ comment: z.object({ id: z.string() }).passthrough() }).passthrough().parse(await created.json());

    expect(created.status).toBe(201);
    const operationId = created.headers.get("x-maister-operation-id");
    expect(operationId).toBeTruthy();

    const args = { slug, taskId, body, operationKey };
    const integration = await connect(service.secret, "project-integration");
    const replay = await invoke(integration, "comment_create", args);

    expect(replay).toMatchObject({ error: false, status: 201, operationId });
    expect(JSON.parse(replay.text)).toEqual(accepted);
    expect(await invoke(integration, "comment_create", { ...args, body: "Changed input" }))
      .toMatchObject({ error: true, status: 409 });

    const wrongProfile = await connect(service.secret, "personal-assistant");
    const refused = await invoke(wrongProfile, "comment_create", args);

    expect(refused).toMatchObject({ error: true, status: 403 });
    expect(refused.operationId).toBeUndefined();
    expect(refused.text).not.toContain(accepted.comment.id);

    await stack.database.pool.query(
      "UPDATE project_tokens SET revoked_at=now() WHERE id=$1",
      [service.tokenId],
    );
    const revoked = await invoke(integration, "comment_create", args);

    expect(revoked).toMatchObject({ error: true, status: 401 });
    expect(revoked.operationId).toBeUndefined();
    expect((await rest(body)).status).toBe(401);

    const comments = await stack.database.pool.query<{ id: string; body: string }>(
      "SELECT id, body FROM task_comments WHERE task_id=$1",
      [taskId],
    );

    expect(comments.rows).toEqual([{ id: accepted.comment.id, body }]);
  }, 60000);

  it("IT-EDGE-ISO-21 refuses a preflighted agent selection after the binding changes", async () => {
    const { slug, id: projectId } = await project();
    const { agentId } = await seedAgentDefinition(stack.database.db, {
      projectId,
      installedPath: path.join(stack.root, "stale-agent-" + randomUUID()),
      terminalDelayMs: 0,
    });
    const actor = await credential("P", ["agents:read", "agents:launch"]);
    const client = await connect(actor.secret);
    const target = { slug, agentId };
    const readRevision = async () => z
      .object({ effectiveRevision: z.string() })
      .parse(await call(client, "agent_get", target)).effectiveRevision;
    const effectiveRevision = await readRevision();
    const selection = { ...target, effectiveRevision };

    await call(client, "agent_preflight", selection);
    const changed = await stack.database.pool.query(
      "UPDATE agent_project_links SET link_revision=link_revision+1 WHERE project_id=$1 AND agent_id=$2",
      [projectId, agentId],
    );

    expect(changed.rowCount).toBe(1);
    expect(await readRevision()).not.toBe(effectiveRevision);

    const operationKey = randomUUID();
    const attempt = await invoke(client, "agent_launch", { ...selection, operationKey });

    expect(attempt).toMatchObject({ error: true, status: 409 });
    expect(attempt.operationId).toBeUndefined();

    const address = `/api/v1/ext/projects/${encodeURIComponent(slug)}/agents/${encodeURIComponent(agentId)}/launches`;
    const replay = await fetch(stack.web.url + address, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${actor.secret}`,
        "Content-Type": "application/json",
        "Idempotency-Key": operationKey,
      },
      body: JSON.stringify({ effectiveRevision }),
    });

    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "agent_binding_changed" },
    });
    expect(replay.headers.get("x-maister-operation-id")).toBeNull();
    const [receipts, runs] = await Promise.all([
      stack.database.pool.query(
        "SELECT id FROM external_operations WHERE integration_scope_key=$1 AND operation_kind='externalAgentLaunch'",
        ["token:" + actor.tokenId],
      ),
      stack.database.pool.query("SELECT id FROM runs WHERE agent_id=$1", [agentId]),
    ]);

    expect(receipts.rowCount).toBe(0);
    expect(runs.rowCount).toBe(0);
  }, 60000);

  it("IT-EDGE-EXTM-04 restores a lost Space receipt by key, verifies the conditional binding and reads with a fresh PAT", async () => {
    const writer = await personal("spaces:manage");
    const key = randomUUID();
    const input = {
      name: "External",
      slug: "work-" + randomUUID(),
      operationKey: key,
    };

    await call(writer, "space_create", input);
    const selector = {
      kind: "externalSpaceCreate",
      version: 1,
      destination: "/api/v1/ext/spaces",
      key,
    };
    const lookup = await call(writer, "operation_get", selector);
    const receipt = z
      .object({ operationId: z.string(), nativeId: z.string() })
      .parse(lookup);

    expect(
      await call(writer, "operation_get", { operationId: receipt.operationId }),
    ).toEqual(lookup);
    expect(await call(writer, "space_create", input)).toMatchObject(receipt);
    const reader = await personal("spaces:read");

    expect(
      await invoke(reader, "operation_get", {
        operationId: receipt.operationId,
      }),
    ).toMatchObject({ error: true, status: 404 });
    const spaceId = receipt.nativeId;

    await call(reader, "space_get", { spaceId });
    expect(await invoke(reader, "initiative_list", { spaceId })).toMatchObject({
      error: true,
      status: 403,
    });
    await call(await personal("initiatives:read"), "initiative_list", {
      spaceId,
    });
    const discussion = await personal("spaces:discuss");
    const created = await call(discussion, "space_discussion_create", {
      title: "Planning",
      operationKey: randomUUID(),
    });
    const discussionId = z
      .object({ nativeId: z.string() })
      .parse(created).nativeId;

    expect(
      await call(discussion, "space_discussion_get", { discussionId }),
    ).toMatchObject({ discussionId, contextEpoch: 1 });
    await call(discussion, "space_discussion_history", { discussionId });
    await call(discussion, "space_discussion_context", { discussionId });
    expect(
      await invoke(reader, "space_discussion_context", { discussionId }),
    ).toMatchObject({ error: true, status: 403 });
    expect(
      await invoke(reader, "space_discussion_get", { discussionId }),
    ).toMatchObject({ error: true, status: 403 });
  }, 60000);

  it("IT-EDGE-EXSG-02 admits the designated observer only after independent target readback", async () => {
    const db = drizzle(stack.database.pool, { schema });
    const operator = { id: ownerUserId, role: "admin" as const };
    const projectId = stack.projectId;
    const packageProjectId = await seedProject(stack.database.db, {
      slug: "qualified-package",
    });

    await db.insert(schema.users).values({
      ...observer,
      role: "member",
      accountStatus: "active",
      email: "observer@example.test",
    });
    for (const id of [projectId, packageProjectId])
      await addProjectMember(stack.database.db, {
        projectId: id,
        userId: observer.id,
        role: "member",
      });
    const pkg = {
      projectId: packageProjectId,
      commitSha: "a".repeat(40),
      packageName: "rah",
      packageTag: "rah/v1.0.0",
      peeledSha: "a".repeat(40),
      materialDigest: "b".repeat(64),
    };
    const { readyRelease } = releaseObservationFixture(db, {
      observer,
      operator,
      projectId,
      packageProjectId,
      scopeKey,
      candidate,
      digest,
      baselineTuple: { pins: [{ projectId, commitSha: installedRef }, pkg] },
      candidateTuple: { pins: [{ projectId, commitSha: candidate }, pkg] },
    });
    const { releaseId, spaceId, stepId } = await readyRelease("observed");
    const { leaseEpoch, revision } = await claimSpaceReleaseStep(
      db,
      operator,
      releaseId,
      stepId,
      { revision: 1, key: randomUUID(), ttlSeconds: 60 },
    );

    await dispatchSpaceReleaseStep(db, operator, releaseId, stepId, {
      leaseEpoch: leaseEpoch!,
      revision,
      key: randomUUID(),
    });
    installedRef = candidate;
    // The independent observer receives this address and epoch from the deployment operator.
    const callback = {
      spaceId,
      stepId,
      leaseEpoch,
      sourceKind: "external_observer",
      verdict: "verified",
      observedRef: candidate,
      observedDigest: digest,
      summary: "Verified installed candidate",
      operationKey: randomUUID(),
    };
    const initiatives = await personal("initiatives:read");
    const [entry] = z
      .object({
        items: z.array(z.object({ initiativeId: z.string() })).nonempty(),
      })
      .parse(await call(initiatives, "initiative_list", { spaceId })).items;

    expect(
      await call(initiatives, "initiative_get", { spaceId, ...entry }),
    ).toMatchObject({ agreementRevision: 1 });
    const wrong = await personal("spaces:release:observe");

    expect(
      await invoke(wrong, "space_release_observe", callback),
    ).toMatchObject({ error: true, status: 403 });
    const token = await issueToken(
      {
        projectId,
        tokenKind: "user",
        ownerUserId: observer.id,
        name: "observer",
        scopes: ["spaces:release:observe"],
      },
      db,
    );
    const client = await connect(token.secret, "project-integration");
    const accepted = await call(client, "space_release_observe", callback);

    expect(accepted).toMatchObject({ verdict: "verified", replayed: false });
    expect(await call(client, "space_release_observe", callback)).toEqual({
      ...z.record(z.string(), z.unknown()).parse(accepted),
      replayed: true,
    });
  }, 60000);
});
