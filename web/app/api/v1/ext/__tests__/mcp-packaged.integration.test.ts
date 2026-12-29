import type { TokenScope } from "@/lib/tokens/scopes";

import { spawn } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { Db } from "@/lib/execution-host/db";
import { eq, sql } from "drizzle-orm";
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
import { dispatchTool } from "../../../../../../mcp/src/tools";
import { allowedTools } from "../../../../../../mcp/src/toolsets";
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
import { insertExistingTask } from "@/test-support/existing-task";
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
  seedAdmin,
  seedAgentDefinition,
  WORKER_ADMIN,
} from "@/test-support/durable-workers-seed";
import { startMainAndBrainPostgresTestDbTemplate } from "@/test-support/pg-container";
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
import { git, initRepo } from "@/test-support/git-fixture";
import { testPlatformRunnerRow, testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import { rebindScratchTurnUploadsForEpoch } from "@/lib/scratch-runs/epoch-rebind";
import { mkdtempReal } from "@/test-support/worktree-test-root";

type Profile = "personal-assistant" | "project-integration";
type Client = Awaited<ReturnType<typeof connectHttpMcp>>;
let suite: ProductionFaultSuite;
let nativeDbTemplate:
  | Awaited<ReturnType<typeof startMainAndBrainPostgresTestDbTemplate>>
  | undefined;
let stack: ProductionFaultFixture;
let ownerUserId: string;
let activeTestDb: ProductionFaultFixture["database"]["db"] | undefined;

// The setup-only clarification service resolves its project authority through getDb.
// The standalone Web process always uses its own isolated production connection.
vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => activeTestDb ?? stack.database.db,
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
  await Promise.all([suite?.stop(), nativeDbTemplate?.stop()]);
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
        MCP_HOST: "127.0.0.1",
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
    const { id: projectId, slug } = await project();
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
    const { id: projectId, slug } = await project();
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
    const { id: projectId, slug } = await project();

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

    await insertExistingTask(stack.database.db, {
      attemptNumber: 1,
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

describe.each(["stdio", "http"] as const)(
  "IT-EDGE-ISO-21 isolation boundaries (%s)",
  (transport) => {
    const servers = new Map<Profile, Awaited<ReturnType<typeof startHttp>>>();

    beforeAll(async () => {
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
        await Promise.all(
          [...servers.values()].map((server) => server.close()),
        );
      } finally {
        vi.unstubAllEnvs();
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

    async function project() {
      const client = await connect(
        (await credential("P", ["projects:read"])).secret,
      );

      return z
        .object({
          projects: z
            .array(z.object({ slug: z.string(), id: z.string() }))
            .nonempty(),
        })
        .parse(await call(client, "project_list")).projects[0];
    }

    it("IT-EDGE-ISO-21 enforces mcp/src/tools.ts profile, origin, scope, and Ask/attachment/event replay audience boundaries", async () => {
    const { db } = stack.database;
    const { id: projectId, slug } = await project();

    // Direct mcp/src/toolsets + mcp/src/tools profile & origin & snapshot enforcement.
    const paTools = allowedTools("personal-assistant", []);
    const piTools = allowedTools("project-integration", []);

    expect(paTools).toContain("hitl_review_preview");
    expect(paTools).toContain("hitl_respond");
    expect(paTools).toContain("activity_feed");
    expect(paTools).toContain("scratch_start");
    expect(paTools).toContain("clarification_list");
    expect(paTools).not.toContain("ask_human");
    expect(paTools).not.toContain("memory");
    expect(paTools).not.toContain("knowledge_propose");
    expect(paTools).not.toContain("run_delegate");

    expect(piTools).toContain("space_release_observe");
    expect(piTools).toContain("comment_create");
    expect(piTools).toContain("agent_list");
    expect(piTools).not.toContain("scratch_start");
    expect(piTools).not.toContain("hitl_review_preview");
    expect(piTools).not.toContain("clarification_answer");

    expect(
      await dispatchTool({
        name: "scratch_start",
        args: { slug, message: "No token", operationKey: randomUUID() },
        ctx: { transport: "http" },
        baseUrl: stack.web.url,
        toolset: "personal-assistant",
      }),
    ).toMatchObject({ isError: true, status: 401 });

    expect(
      await dispatchTool({
        name: "ask_human",
        args: {
          question: "Denied origin",
          schema: { kind: "structured_ask", version: 2, sections: [] },
        },
        ctx: { transport: "http", inboundAuthorization: "Bearer unused" },
        baseUrl: stack.web.url,
        toolset: "personal-assistant",
      }),
    ).toMatchObject({ isError: true, status: 422 });

    expect(
      await dispatchTool({
        name: "ask_human",
        args: {
          question: "Untrusted origin",
          schema: { kind: "structured_ask", version: 2, sections: [] },
        },
        ctx: { transport: "http", inboundAuthorization: "Bearer unused" },
        baseUrl: stack.web.url,
        toolset: "flow-node",
        askHumanOrigin: "untrusted",
      }),
    ).toMatchObject({ isError: true, status: 403 });

    expect(
      await dispatchTool({
        name: "activity_feed",
        args: { cursor: "opaque-cursor" },
        ctx: { transport: "http", inboundAuthorization: "Bearer unused" },
        baseUrl: stack.web.url,
        toolset: "personal-assistant",
      }),
    ).toMatchObject({ isError: true, status: 422 });

    // Seed a Scratch Run with sealed attachment and Ask, then verify audience boundaries.
    const starterCred = await credential("P", ["scratch:start"]);
    const starter = await connect(starterCred.secret);
    const readerCred = await credential("P", [
      "scratch:read",
      "hitl:read",
      "hitl:inbox:read",
      "activity:read",
    ]);
    const reader = await connect(readerCred.secret);

    const payload = Buffer.from("audience-boundary-" + randomUUID(), "utf8");
    const reserved = z
      .object({
        uploadId: z.string(),
        putPath: z.string(),
      })
      .parse(
        await call(starter, "scratch_input_reserve", {
          slug,
          name: "scope.txt",
          size: payload.byteLength,
          sha256: createHash("sha256").update(payload).digest("hex"),
          mediaType: "text/plain",
          operationKey: randomUUID(),
        }),
      );

    expect(
      (
        await fetch(new URL(reserved.putPath, stack.web.url), {
          method: "PUT",
          headers: {
            authorization: "Bearer " + starterCred.secret,
            "content-type": "application/octet-stream",
          },
          body: payload,
        })
      ).status,
    ).toBe(200);
    const sealed = z
      .object({ inputId: z.string() })
      .parse(
        await call(starter, "scratch_input_status", {
          slug,
          uploadId: reserved.uploadId,
        }),
      );
    const [scratchRunnerId] = z
      .object({ runnerIds: z.array(z.string()).nonempty() })
      .parse(await call(reader, "scratch_options", { slug })).runnerIds;
    const { nativeId: runId } = z.object({ nativeId: z.string() }).parse(
      await call(starter, "scratch_start", {
        slug,
        runnerId: scratchRunnerId,
        message: "Audience-checked scratch",
        operationKey: randomUUID(),
        inputIds: [sealed.inputId],
      }),
    );

    const [prompt] = await fixturePrompts(runId, 1);

    await publishScratchQuestion(runId, prompt);

    const ownerScratch = await call(reader, "scratch_get", { slug, runId });
    const ownerMessages = await call(reader, "scratch_messages", {
      slug,
      runId,
    });
    let ownerHitl: unknown;

    await expect
      .poll(
        async () => {
          ownerHitl = await call(reader, "hitl_list", { runId });

          return z
            .object({ hitl: z.array(z.unknown()) })
            .parse(ownerHitl).hitl.length;
        },
        { timeout: 30000, interval: 150 },
      )
      .toBe(1);
    const activityTaskId = randomUUID();

    await insertExistingTask(db, {
      attemptNumber: 1,
      id: activityTaskId,
      projectId,
      number: 50100,
      title: "Audience-checked activity",
      prompt: "Track audience boundary",
    });
    await stack.database.pool.query(
      "INSERT INTO task_activity(id,task_id,project_id,actor_type,event_kind,payload) VALUES(gen_random_uuid()::text,$1,$2,'system','run_launched','{}')",
      [activityTaskId, projectId],
    );
    const ownerFeed = await call(reader, "activity_feed", {
      pagination: "snapshot",
    });

    expect(JSON.stringify(ownerScratch)).toContain(runId);
    expect(JSON.stringify(ownerMessages)).toContain("Audience-checked scratch");
    expect(JSON.stringify(ownerHitl)).toContain("Proceed?");
    expect(JSON.stringify(ownerFeed)).toContain(projectId);

    // Non-member principal receives 404 concealment across Scratch/HITL/REST and sees no owner Ask/Run in event feed.
    const outsiderId = await seedActiveUser(db);
    const outsiderCred = await issueToken(
      {
        projectId: null,
        tokenKind: "user",
        ownerUserId: outsiderId,
        name: "outsider-" + randomUUID(),
        scopes: ["scratch:read", "hitl:read", "hitl:inbox:read", "activity:read"],
      },
      db,
    );
    const outsider = await connect(outsiderCred.secret);

    expect(await invoke(outsider, "scratch_get", { slug, runId })).toMatchObject({
      error: true,
      status: 404,
    });
    expect(
      await invoke(outsider, "scratch_messages", { slug, runId }),
    ).toMatchObject({ error: true, status: 404 });
    expect(
      await invoke(outsider, "scratch_input_status", {
        slug,
        uploadId: reserved.uploadId,
      }),
    ).toMatchObject({ error: true, status: 404 });
    expect(await invoke(outsider, "hitl_list", { runId })).toMatchObject({
      error: true,
      status: 404,
    });
    const outsiderInbox = await call(outsider, "hitl_inbox");
    const outsiderFeed = await call(outsider, "activity_feed", {
      pagination: "snapshot",
    });

    expect(JSON.stringify(outsiderInbox)).not.toContain(runId);
    expect(outsiderFeed).toMatchObject({ rows: [] });
    expect(JSON.stringify(outsiderFeed)).not.toContain(projectId);

    const outsiderRest = await fetch(
      new URL(
        `/api/v1/ext/projects/${encodeURIComponent(slug)}/scratch-runs/${encodeURIComponent(runId)}`,
        stack.web.url,
      ),
      { headers: { authorization: "Bearer " + outsiderCred.secret } },
    );

    expect(outsiderRest.status).toBe(404);
  }, 120000);

  it("IT-EDGE-ISO-21 enforces protected native receipt, authority rotation, and stale epoch concealment across REST and MCP", async () => {
    const { db, pool } = stack.database;
    const { id: projectId, slug } = await project();
    const tokenA = await credential("P", ["scratch:start", "scratch:read"]);
    const clientA = await connect(tokenA.secret);
    const [scratchRunnerId] = z
      .object({ runnerIds: z.array(z.string()).nonempty() })
      .parse(await call(clientA, "scratch_options", { slug })).runnerIds;
    const attachBytes = Buffer.from("t34-epoch-" + randomUUID(), "utf8");
    const attachSha = createHash("sha256").update(attachBytes).digest("hex");
    const reservedAttach = z
      .object({ uploadId: z.string(), putPath: z.string() })
      .parse(
        await call(clientA, "scratch_input_reserve", {
          slug,
          name: "epoch-input.txt",
          size: attachBytes.byteLength,
          sha256: attachSha,
          mediaType: "text/plain",
          operationKey: randomUUID(),
        }),
      );

    expect(
      (
        await fetch(new URL(reservedAttach.putPath, stack.web.url), {
          method: "PUT",
          headers: {
            authorization: "Bearer " + tokenA.secret,
            "content-type": "application/octet-stream",
          },
          body: attachBytes,
        })
      ).status,
    ).toBe(200);
    const sealedAttach = z
      .object({ inputId: z.string() })
      .parse(
        await call(clientA, "scratch_input_status", {
          slug,
          uploadId: reservedAttach.uploadId,
        }),
      );
    const operationKey = randomUUID();
    const startPayload = {
      slug,
      runnerId: scratchRunnerId,
      message: "Protected receipt audit",
      operationKey,
      inputIds: [sealedAttach.inputId],
    };
    const started = z
      .object({ nativeId: z.string(), operationId: z.string() })
      .parse(await call(clientA, "scratch_start", startPayload));

    await fixturePrompts(started.nativeId, 1);

    // Same-credential replay across MCP and REST returns the same Run with zero duplicate charges.
    expect(await call(clientA, "scratch_start", startPayload)).toMatchObject({
      nativeId: started.nativeId,
      operationId: started.operationId,
    });
    const restReplay = await fetch(
      new URL(
        `/api/v1/ext/projects/${encodeURIComponent(slug)}/scratch-runs`,
        stack.web.url,
      ),
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + tokenA.secret,
          "content-type": "application/json",
          "idempotency-key": operationKey,
        },
        body: JSON.stringify({
          runnerId: scratchRunnerId,
          message: startPayload.message,
          inputIds: startPayload.inputIds,
        }),
      },
    );

    expect([200, 202]).toContain(restReplay.status);
    expect(await restReplay.json()).toMatchObject({
      nativeId: started.nativeId,
      operationId: started.operationId,
    });

    // Changed content with same operationKey is rejected with 409 across MCP and REST.
    expect(
      await invoke(clientA, "scratch_start", {
        ...startPayload,
        message: "Tampered body",
      }),
    ).toMatchObject({ error: true, status: 409 });
    const restConflict = await fetch(
      new URL(
        `/api/v1/ext/projects/${encodeURIComponent(slug)}/scratch-runs`,
        stack.web.url,
      ),
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + tokenA.secret,
          "content-type": "application/json",
          "idempotency-key": operationKey,
        },
        body: JSON.stringify({
          runnerId: scratchRunnerId,
          message: "Tampered body",
          inputIds: startPayload.inputIds,
        }),
      },
    );

    expect(restConflict.status).toBe(409);

    // Authority rotation: revoke tokenA, verify 401 on revoked tokenA, 404 concealment on outsider,
    // and valid replay/lookup with rotated successor tokenB for the same principal.
    const tokenB = await credential("P", ["scratch:start", "scratch:read"]);
    const outsiderId = await seedActiveUser(db);
    const outsiderToken = await issueToken(
      {
        projectId: null,
        tokenKind: "user",
        ownerUserId: outsiderId,
        name: "rot-outsider-" + randomUUID(),
        scopes: ["scratch:start", "scratch:read"],
      },
      db,
    );
    const outsiderClient = await connect(outsiderToken.secret);

    await pool.query(
      "UPDATE project_tokens SET revoked_at = clock_timestamp() WHERE id = $1",
      [tokenA.tokenId],
    );

    const lookupBody = JSON.stringify({
      kind: "externalScratchStart",
      version: 1,
      destination: `/api/v1/ext/projects/${encodeURIComponent(slug)}/scratch-runs`,
      key: operationKey,
    });
    const lookupUrl = new URL("/api/v1/ext/operations/lookup", stack.web.url);
    const opUrl = new URL(
      `/api/v1/ext/operations/${encodeURIComponent(started.operationId)}`,
      stack.web.url,
    );

    expect(
      (
        await fetch(lookupUrl, {
          method: "POST",
          headers: {
            authorization: "Bearer " + tokenA.secret,
            "content-type": "application/json",
          },
          body: lookupBody,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(opUrl, {
          headers: { authorization: "Bearer " + tokenA.secret },
        })
      ).status,
    ).toBe(401);
    expect(
      await invoke(clientA, "scratch_get", { slug, runId: started.nativeId }),
    ).toMatchObject({ error: true, status: 401 });

    // Non-owner receives 404 concealment on lookup, receipt, and MCP read.
    expect(
      (
        await fetch(lookupUrl, {
          method: "POST",
          headers: {
            authorization: "Bearer " + outsiderToken.secret,
            "content-type": "application/json",
          },
          body: lookupBody,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(opUrl, {
          headers: { authorization: "Bearer " + outsiderToken.secret },
        })
      ).status,
    ).toBe(404);
    expect(
      await invoke(outsiderClient, "scratch_get", {
        slug,
        runId: started.nativeId,
      }),
    ).toMatchObject({ error: true, status: 404 });

    // Authority rotation: successor tokenB binds a distinct credential identity ("token:" + tokenId),
    // so lookup/get of tokenA's operationId is concealed (404), while tokenB retains owner access to the Run
    // and zero duplicate charges are recorded on tokenA's operation.
    const rotatedLookup = await fetch(lookupUrl, {
      method: "POST",
      headers: {
        authorization: "Bearer " + tokenB.secret,
        "content-type": "application/json",
      },
      body: lookupBody,
    });

    expect(rotatedLookup.status).toBe(404);
    expect(
      (
        await fetch(opUrl, {
          headers: { authorization: "Bearer " + tokenB.secret },
        })
      ).status,
    ).toBe(404);
    const clientB = await connect(tokenB.secret);

    expect(
      JSON.stringify(
        await call(clientB, "scratch_get", { slug, runId: started.nativeId }),
      ),
    ).toContain(started.nativeId);
    expect(
      await db
        .select({ id: schema.externalOperations.id })
        .from(schema.externalOperations)
        .where(eq(schema.externalOperations.id, started.operationId)),
    ).toHaveLength(1);

    // Wait for initial turn delivery to settle before fencing epoch 1 -> epoch 2.
    await expect
      .poll(
        async () => {
          const [sr] = await db
            .select({ dialogStatus: schema.scratchRuns.dialogStatus })
            .from(schema.scratchRuns)
            .where(eq(schema.scratchRuns.runId, started.nativeId));

          return sr?.dialogStatus;
        },
        { timeout: 15000, interval: 100 },
      )
      .not.toBe("Starting");

    const { appendScratchMessage } = await import(
      "@/lib/scratch-runs/messages"
    );
    const { createExecutionHosts: createClientHosts } = await import(
      "@/lib/execution-host/client"
    );
    const [origAttachment] = await db
      .select()
      .from(schema.scratchAttachments)
      .where(eq(schema.scratchAttachments.runId, started.nativeId))
      .limit(1);

    expect(origAttachment?.runtimeObjectId).toBeTruthy();
    const epoch1ObjId = origAttachment.runtimeObjectId!;
    const clientHostsApi = createClientHosts({ db: db as unknown as Db });
    const { client: oldClient } = await clientHostsApi.executionFor(
      started.nativeId,
    );
    const epoch1 = oldClient.assignment;
    const epoch2Id = randomUUID();
    const rebindMessageId = randomUUID();
    const now = new Date();

    await db.transaction(async (tx) => {
      const { declareStageDHostRegistryWriter } = await import(
        "@/lib/db/stage-d-writer-capability"
      );

      // Lock runs BEFORE execution_assignments (same order as event consumer) to avoid deadlocks.
      await tx
        .select({ id: schema.runs.id })
        .from(schema.runs)
        .where(eq(schema.runs.id, started.nativeId))
        .for("update");
      await declareStageDHostRegistryWriter(tx as unknown as Db);
      await tx
        .update(schema.executionAssignments)
        .set({ state: "superseded", endedAt: now, updatedAt: now })
        .where(eq(schema.executionAssignments.id, epoch1.id));
      await tx.insert(schema.executionAssignments).values({
        id: epoch2Id,
        runId: started.nativeId,
        executionHostId: epoch1.executionHostId,
        epoch: epoch1.epoch + 1,
        state: "active",
        placementReason: "scratch_recover",
        executionWorkspaceId: epoch1.executionWorkspaceId,
        workspaceAdoptedAt: epoch1.workspaceAdoptedAt,
        createdAt: now,
        updatedAt: now,
      });
      await tx
        .update(schema.executionAssignments)
        .set({ supersededById: epoch2Id })
        .where(eq(schema.executionAssignments.id, epoch1.id));
      await tx
        .update(schema.runs)
        .set({ executionAssignmentId: epoch2Id })
        .where(eq(schema.runs.id, started.nativeId));
      await appendScratchMessage(tx as unknown as Db, {
        id: rebindMessageId,
        runId: started.nativeId,
        role: "user",
        senderUserId: ownerUserId,
        content: "Queued turn for epoch fence",
        delivery: "queued",
      });
      await tx.insert(schema.scratchAttachments).values({
        id: randomUUID(),
        runId: started.nativeId,
        messageId: rebindMessageId,
        kind: origAttachment.kind,
        label: origAttachment.label,
        value: epoch1ObjId,
        ordinal: 0,
        runtimeObjectId: epoch1ObjId,
        fileName: origAttachment.fileName,
        mimeType: origAttachment.mimeType,
        byteSize: attachBytes.byteLength,
        sha256: attachSha,
      });
    });

    const prevSupUrl = process.env.MAISTER_SUPERVISOR_URL;
    const prevHostKey = process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY;
    const { setDefaultTransportForTests: setDefaultTransportRebind } =
      await import("@/lib/execution-host/default-transport");
    const { resetRegistrarStateForTests: resetRegRebind } = await import(
      "@/lib/execution-host/registrar"
    );
    const { resetResolverForTests: resetResRebind } = await import(
      "@/lib/execution-host/resolver"
    );

    vi.stubEnv("MAISTER_SUPERVISOR_URL", stack.proxy.url);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", oldClient.host.hostKey);
    setDefaultTransportRebind(null);
    resetRegRebind();
    resetResRebind();
    try {
      const newClient = await clientHostsApi.forAssignment({ id: epoch2Id });
      const rebound = await rebindScratchTurnUploadsForEpoch({
        db: db as unknown as Db,
        runId: started.nativeId,
        messageId: rebindMessageId,
        client: newClient,
        executionHosts: clientHostsApi,
      });

      expect(rebound.reboundObjectIds).toHaveLength(1);
      expect(rebound.reboundObjectIds[0]).not.toBe(epoch1ObjId);

      await expect(
        rebindScratchTurnUploadsForEpoch({
          db: db as unknown as Db,
          runId: started.nativeId,
          messageId: rebindMessageId,
          client: oldClient,
          executionHosts: clientHostsApi,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      setDefaultTransportRebind(null);
      resetRegRebind();
      resetResRebind();
      if (prevSupUrl === undefined) delete process.env.MAISTER_SUPERVISOR_URL;
      else process.env.MAISTER_SUPERVISOR_URL = prevSupUrl;
      if (prevHostKey === undefined)
        delete process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY;
      else process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY = prevHostKey;
    }
    expect(projectId).toBe(stack.projectId);

    // Exercise a genuine Darwin Seatbelt native receipt on bootNativeHost when running on Darwin.
    if (process.platform === "darwin") {
      const nativeRoot = await realpath(await mkdtemp("/tmp/ms-t34."));
      const runnerId = randomUUID();
      const isoProjectId = randomUUID();
      const isoSlug = "t34-iso-" + randomUUID();
      const repoDir = path.join(nativeRoot, "repo");

      await initRepo(repoDir);

      const nativeHostModule = fileURLToPath(
        new URL(
          "../../../../../test-support/darwin-isolation/host.mts",
          import.meta.url,
        ),
      );
      const { bootNativeHost } = (await import(
        /* @vite-ignore */ nativeHostModule
      )) as {
        bootNativeHost: (
          root: string,
          runnerId: string,
        ) => Promise<{
          url: string;
          capability: {
            hostKey: string;
            bootId: string;
            storeId: string;
            profiles: Array<{ workloadClass: string; workspace: string }>;
          };
          launches: () => number;
          stop: () => Promise<void>;
        }>;
      };
      const retirementModule = fileURLToPath(
        new URL(
          "../../../../../test-support/darwin-isolation/retirement.mts",
          import.meta.url,
        ),
      );
      const { verifyNativeRetirement } = (await import(
        /* @vite-ignore */ retirementModule
      )) as {
        verifyNativeRetirement: (
          dbArg: typeof db,
          supervisor: {
            url: string;
            capability: unknown;
            stop: () => Promise<void>;
          },
          runId: string,
        ) => Promise<void>;
      };

      const { acceptVersionedInteractiveTaskLaunch, taskLaunchV2Preview } =
        await import("@/lib/tasks/launch-v2");
      const { reconcilePendingTaskLaunchSources } = await import(
        "@/lib/tasks/launch-v2-source"
      );
      const { prepareTaskLaunchIntent, dispatchBoundTaskLaunchIntent } =
        await import("@/lib/tasks/launch-dispatch");
      const { recoverExecutionCommands } = await import(
        "@/lib/execution-host/recovery"
      );
      const { prepareTaskQualification } = await import(
        "@/lib/tasks/qualification"
      );
      const { qualificationFixture } = await import(
        "@/test-support/task-qualification"
      );
      const { interactiveTaskLaunchPrincipal } = await import(
        "@/lib/tasks/admission-types"
      );
      const authzModule = await import("@/lib/authz");
      const { ensurePrimaryExecutionDataPlane } = await import(
        "@/lib/execution-host/event-plane"
      );
      const { stopRuntimeEventConsumers } = await import(
        "@/lib/execution-host/events/consumer"
      );
      const { canonicalProjectors } = await import(
        "@/lib/execution-host/events/projection-runtime"
      );
      const { startProjectionWorker } = await import(
        "@/lib/execution-host/events/projection-worker"
      );
      const { setDefaultTransportForTests } = await import(
        "@/lib/execution-host/default-transport"
      );
      const { resetRegistrarStateForTests } = await import(
        "@/lib/execution-host/registrar"
      );
      const { resetResolverForTests } = await import(
        "@/lib/execution-host/resolver"
      );
      const { declareExecutionHostRegistryWriter } = await import(
        "@/lib/db/stage-d-writer-capability"
      );
      const { projectRunnerRevision } = await import(
        "@/lib/acp-runners/readiness"
      );

      nativeDbTemplate ??= await startMainAndBrainPostgresTestDbTemplate({
        databaseName: "t34_mcp_native",
      });
      const nativeDatabase = await nativeDbTemplate.createDatabase();
      const { declareWriterCapability } = await import(
        "@/lib/db/writer-capability"
      );

      nativeDatabase.pool.options.onConnect = async (client) => {
        await declareWriterCapability(client);
      };
      const nativeDb = nativeDatabase.db as unknown as typeof db;
      const nativeOwnerId = await seedAdmin(nativeDatabase.db);

      await nativeDb.insert(schema.projects).values({
        id: isoProjectId,
        taskKey: `I${isoProjectId.slice(0, 7)}`.toUpperCase(),
        slug: isoSlug,
        name: "T34 Darwin Native",
        repoPath: repoDir,
        maisterYamlPath: path.join(repoDir, "maister.yaml"),
      });
      await addProjectMember(nativeDatabase.db, {
        userId: nativeOwnerId,
        projectId: isoProjectId,
        role: "admin",
      });
      await nativeDb
        .insert(schema.platformAcpRunners)
        .values(testPlatformRunnerRow(runnerId, "codex"));
      await nativeDb
        .update(schema.projects)
        .set({ defaultRunnerId: runnerId })
        .where(eq(schema.projects.id, isoProjectId));
      const offlinePkgInstallId = randomUUID();
      const offlinePkgDir = path.join(nativeRoot, "offline-package");
      const offlineAgentSource = path.join(
        offlinePkgDir,
        "maister-agents",
        "coder.md",
      );
      const offlineAgentId = "t34-offline:coder";

      await mkdir(path.dirname(offlineAgentSource), { recursive: true });
      await writeFile(
        offlineAgentSource,
        "---\nname: Coder\ndescription: Qualification editor\nkind: code_delivery\nmode: session\nworkspace: worktree\nplatform_mcp: false\ntriggers: [manual]\nrisk_tier: read_only\n---\nEdit the assigned workspace.\n",
      );
      await nativeDb.insert(schema.packageInstalls).values({
        id: offlinePkgInstallId,
        sourceUrl: "local",
        name: "t34-offline",
        versionLabel: "v1",
        resolvedRevision: "fixture-revision",
        manifest: {},
        manifestDigest: "fixture-" + offlinePkgInstallId,
        installedPath: offlinePkgDir,
        packageStatus: "Installed",
        trustStatus: "trusted",
      });
      await nativeDb.insert(schema.projectPackageAttachments).values({
        id: randomUUID(),
        projectId: isoProjectId,
        packageInstallId: offlinePkgInstallId,
        packageName: "t34-offline",
      });
      await nativeDb.insert(schema.agents).values({
        id: offlineAgentId,
        packageName: "t34-offline",
        versionLabel: "v1",
        origin: "authored",
        name: "Coder",
        description: "Qualification editor",
        workspace: "worktree",
        mode: "session",
        triggers: ["manual"],
        riskTier: "read_only",
        sourcePath: offlineAgentSource,
        enabled: true,
      });
      await nativeDb.insert(schema.agentProjectLinks).values({
        id: randomUUID(),
        agentId: offlineAgentId,
        projectId: isoProjectId,
      });

      const envKeys = [
        "DB_URL",
        "MAISTER_WORKSPACE_REPOSITORIES",
        "MAISTER_WORKTREES_ROOT",
        "MAISTER_RUNTIME_ROOT",
        "MAISTER_SELECTED_EXECUTION_HOST_KEY",
        "MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS",
        "MAISTER_MAX_CONCURRENT_AGENTS",
        "MAISTER_MAX_CONCURRENT_RUNS",
        "MAISTER_SUPERVISOR_URL",
      ] as const;
      const savedEnv = new Map(
        envKeys.map((k) => [k, process.env[k]] as const),
      );

      await mkdir(path.join(nativeRoot, "wt"), { recursive: true });
      await mkdir(path.join(nativeRoot, "runtime"), { recursive: true });
      vi.stubEnv("DB_URL", nativeDatabase.databaseUrl);
      vi.stubEnv(
        "MAISTER_WORKSPACE_REPOSITORIES",
        JSON.stringify({ [isoProjectId]: repoDir }),
      );
      vi.stubEnv("MAISTER_WORKTREES_ROOT", path.join(nativeRoot, "wt"));
      vi.stubEnv("MAISTER_RUNTIME_ROOT", path.join(nativeRoot, "runtime"));

      const host = await bootNativeHost(nativeRoot, runnerId);
      const projection = startProjectionWorker({
        db: nativeDb as unknown as Db,
        projectors: canonicalProjectors,
      });

      try {
        activeTestDb = nativeDatabase.db;
        setDefaultTransportForTests(null);
        resetRegistrarStateForTests();
        resetResolverForTests();
        vi.stubEnv(
          "MAISTER_SELECTED_EXECUTION_HOST_KEY",
          host.capability.hostKey,
        );
        vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "50");
        vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", "50");
        vi.stubEnv("MAISTER_MAX_CONCURRENT_RUNS", "50");
        vi.stubEnv("MAISTER_SUPERVISOR_URL", host.url);

        const registered = await ensurePrimaryExecutionDataPlane({
          db: nativeDb as unknown as Db,
          refreshDirectRunners: false,
        });

        expect(registered.status).toBe("registered");
        if (registered.status !== "registered")
          throw new Error("Expected Darwin native host registration");

        const [runnerRow] = await nativeDb
          .select()
          .from(schema.platformAcpRunners)
          .where(eq(schema.platformAcpRunners.id, runnerId));

        await nativeDb.transaction(async (tx) => {
          await declareExecutionHostRegistryWriter(tx as unknown as Db);
          await tx
            .update(schema.executionHosts)
            .set({
              capabilities: {
                ...registered.host.capabilities,
                directProjectRunners: {
                  checkedAt: new Date().toISOString(),
                  revisions: {
                    [runnerRow.id]: projectRunnerRevision(runnerRow),
                  },
                },
              },
            })
            .where(eq(schema.executionHosts.id, registered.host.id));
        });
        await nativeDb
          .update(schema.projects)
          .set({ defaultExecutionHostId: registered.host.id })
          .where(eq(schema.projects.id, isoProjectId));

        await nativeDb.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
          await tx
            .insert(schema.platformRuntimeSettings)
            .values({ id: "singleton", isolationAdmissionState: "prepare" })
            .onConflictDoNothing();
          await tx
            .update(schema.platformRuntimeSettings)
            .set({ isolationAdmissionState: "active" })
            .where(eq(schema.platformRuntimeSettings.id, "singleton"));
          await tx
            .update(schema.projects)
            .set({
              isolationRevision: 1n,
              isolationPolicy: { required: true, network: "none" },
            })
            .where(eq(schema.projects.id, isoProjectId));
        });

        vi.spyOn(authzModule, "requireActiveSession").mockResolvedValueOnce({
          id: nativeOwnerId,
          accountStatus: "active",
          role: "admin",
          mustChangePassword: false,
        });
        const interactivePrincipal = await interactiveTaskLaunchPrincipal();
        const protectedTaskId = randomUUID();

        await insertExistingTask(nativeDb, {
          attemptNumber: 1,
          id: protectedTaskId,
          projectId: isoProjectId,
          number: 1,
          title: "T34 Darwin protected task",
          prompt: "Verify Darwin seatbelt isolation receipt.",
          qualificationMode: "required",
        });
        const preparedQual = await prepareTaskQualification(nativeDb, {
          projectId: isoProjectId,
          taskId: protectedTaskId,
          author: {
            kind: "user",
            identity: nativeOwnerId,
            userId: nativeOwnerId,
          },
          request: {
            requestKey: randomUUID(),
            expectedInputRevision: 1,
            expectedQualificationRevision: null,
            qualification: qualificationFixture(),
            enqueue: false,
          },
        });

        await nativeDb.transaction(preparedQual.apply);
        await nativeDb
          .update(schema.tasks)
          .set({ launchIntent: "triage_then_launch", launchMode: "auto" })
          .where(eq(schema.tasks.id, protectedTaskId));

        const protectedPreview = await taskLaunchV2Preview(
          nativeDb,
          protectedTaskId,
          {
            agentId: offlineAgentId,
            runnerId,
            workspace: "worktree",
            placement: {
              kind: "pinned",
              executionHostId: registered.host.id,
            },
          },
        );

        expect(protectedPreview.isolation.slots[0]).toMatchObject({
          eligible: true,
        });
        const protectedReceipt = await acceptVersionedInteractiveTaskLaunch(
          nativeDb,
          interactivePrincipal,
          {
            taskId: protectedTaskId,
            agentId: offlineAgentId,
            runnerId,
            workspace: "worktree",
            placement: protectedPreview.placement,
            expectedTaskRevision: protectedPreview.taskRevision,
            expectedSettingsToken: protectedPreview.settingsToken,
          },
          randomUUID(),
        );

        await reconcilePendingTaskLaunchSources(nativeDb);
        await prepareTaskLaunchIntent(nativeDb, protectedReceipt.requestId);
        await dispatchBoundTaskLaunchIntent(
          nativeDb,
          protectedReceipt.requestId,
        );
        const [protectedIntent] = await nativeDb
          .select({
            runId: schema.taskLaunchIntents.runId,
            state: schema.taskLaunchIntents.state,
            reason: schema.taskLaunchIntents.reason,
          })
          .from(schema.taskLaunchIntents)
          .where(eq(schema.taskLaunchIntents.id, protectedReceipt.requestId));

        expect(
          protectedIntent.runId,
          JSON.stringify(protectedIntent),
        ).toBeTruthy();
        const protectedRunId = protectedIntent.runId!;

        await vi.waitUntil(
          async () => {
            const [row] = await nativeDb
              .select({ status: schema.runs.status })
              .from(schema.runs)
              .where(eq(schema.runs.id, protectedRunId));

            if (row?.status === "Pending") {
              await recoverExecutionCommands({
                db: nativeDb as unknown as Db,
                graceMs: 0,
              });
              await dispatchBoundTaskLaunchIntent(
                nativeDb,
                protectedReceipt.requestId,
              );

              return false;
            }

            if (row?.status === "Failed") {
              throw new Error(
                `Protected Darwin native run ${protectedRunId} entered Failed status`,
              );
            }

            return row?.status === "Review" || row?.status === "Done";
          },
          { timeout: 25000, interval: 150 },
        );

        const bindingRows = await nativeDb
          .select({
            state: schema.executionIsolationBindings.state,
            driver: schema.executionIsolationBindings.driver,
            appliedDigest: schema.executionIsolationBindings.appliedDigest,
          })
          .from(schema.executionIsolationBindings)
          .where(eq(schema.executionIsolationBindings.runId, protectedRunId));

        expect(
          bindingRows.find((r) => r.driver === "darwin_seatbelt"),
        ).toMatchObject({
          driver: "darwin_seatbelt",
          appliedDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        expect(host.launches()).toBeGreaterThanOrEqual(1);
        await verifyNativeRetirement(nativeDb, host, protectedRunId);
      } finally {
        activeTestDb = undefined;
        await stopRuntimeEventConsumers().catch(() => {});
        await projection.stop().catch(() => {});
        await host.stop().catch(() => {});
        setDefaultTransportForTests(null);
        resetRegistrarStateForTests();
        resetResolverForTests();
        await nativeDatabase.stop().catch(() => {});
        for (const [k, v] of savedEnv) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        await rm(nativeRoot, { recursive: true, force: true }).catch(() => {});
      }
    }
  }, 120000);

  it("IT-EDGE-ISO-21 enforces protected HITL review-feedback-preview and respond replay with stale fingerprint 409 across REST and MCP", async () => {
    const { db } = stack.database;
    const hitlDir = path.join(stack.root, "t34-hitl-review-" + randomUUID());
    const repoDir = path.join(hitlDir, "repo");
    const worktreeDir = path.join(hitlDir, "wt");
    const branch = "hitl-" + randomUUID();
    const hitlProjectId = randomUUID();
    const runnerId = randomUUID();
    const flowRevisionId = randomUUID();
    const flowId = randomUUID();
    const taskId = randomUUID();
    const runId = randomUUID();
    const hitlRequestId = randomUUID();

    await mkdir(hitlDir, { recursive: true });
    onTestFinished(async () => {
      await rm(hitlDir, { recursive: true, force: true }).catch(() => {});
    });
    await initRepo(repoDir);
    await writeFile(path.join(repoDir, "README.md"), "base\n");
    await git(repoDir, "add", "-A");
    await git(repoDir, "commit", "-q", "-m", "seed");
    const baseCommit = (await git(repoDir, "rev-parse", "HEAD")).trim();

    await git(repoDir, "worktree", "add", "-q", "-b", branch, worktreeDir, "HEAD");

    const workspacePolicies = [
      "keep",
      "rewind-to-node-checkpoint",
      "fresh-attempt",
    ];
    const manifest = {
      schemaVersion: 1,
      name: "T34Review",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "implement",
          type: "ai_coding",
          action: { prompt: "comments={{ review_comments }}" },
          transitions: { success: "review" },
        },
        {
          id: "review",
          type: "human",
          finish: {
            human: {
              decisions: ["approve", "rework"],
              commentsVar: "review_comments",
            },
          },
          rework: {
            allowedTargets: ["implement"],
            workspacePolicies,
            maxLoops: 3,
            commentsVar: "review_comments",
          },
          transitions: { approve: "done", rework: "implement" },
        },
      ],
    };
    const gateSchema = {
      review: true,
      allowedDecisions: ["approve", "rework"],
      transitions: { approve: "done", rework: "implement" },
      reworkTargets: ["implement"],
      workspacePolicies,
      commentsVar: "review_comments",
      maxLoops: 3,
      gateAttempt: 1,
    };

    await db.insert(schema.projects).values({
      id: hitlProjectId,
      taskKey: `R${hitlProjectId.slice(0, 7)}`.toUpperCase(),
      slug: "t34-review-" + randomUUID(),
      name: "T34 HITL Review",
      repoPath: repoDir,
      maisterYamlPath: path.join(repoDir, "maister.yaml"),
    });
    await addProjectMember(db, {
      userId: ownerUserId,
      projectId: hitlProjectId,
      role: "member",
    });
    await db
      .insert(schema.platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "claude"));
    await db.insert(schema.flowRevisions).values({
      id: flowRevisionId,
      flowRefId: "t34-rev",
      source: "github.com/x/y",
      versionLabel: "1.0.0",
      resolvedRevision: flowRevisionId,
      manifestDigest: "b".repeat(64),
      manifest,
      schemaVersion: 1,
      installedPath: repoDir,
      engineMin: "3.18.0",
    });
    await db.insert(schema.flows).values({
      id: flowId,
      projectId: hitlProjectId,
      flowRefId: "t34-rev",
      source: "github.com/x/y",
      version: "1.0.0",
      installedPath: repoDir,
      manifest,
      schemaVersion: 1,
    });
    await insertExistingTask(db, {
      attemptNumber: 1,
      id: taskId,
      number: Number.parseInt(randomUUID().slice(0, 6), 16),
      projectId: hitlProjectId,
      title: "Review change",
      prompt: "Implement & review",
      flowId,
    });
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL maister.task_launch_writer = 'v3'`);
      await tx.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
      await tx.insert(schema.runs).values({
        id: runId,
        taskId,
        projectId: hitlProjectId,
        flowId,
        flowRevisionId,
        flowVersion: "1.0.0",
        status: "NeedsInput",
        runKind: "flow",
        currentStepId: "review",
        createdByUserId: ownerUserId,
      });
    });
    await db.insert(schema.runSessions).values({
      id: randomUUID(),
      runId,
      sessionName: "default",
      runnerId,
      capabilityAgent: "claude",
      runnerSnapshot: testRunnerSnapshot(runnerId),
    });
    await db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId,
      projectId: hitlProjectId,
      branch,
      worktreePath: worktreeDir,
      parentRepoPath: repoDir,
      baseBranch: "main",
      baseCommit,
    });
    await db.insert(schema.nodeAttempts).values({
      id: randomUUID(),
      runId,
      nodeId: "implement",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Succeeded",
      acpSessionId: "sess-prior",
      stdout: "impl-done",
      checkpointRef: baseCommit,
    });
    await db.insert(schema.hitlRequests).values({
      id: hitlRequestId,
      runId,
      stepId: "review",
      kind: "human",
      prompt: "Review changes",
      schema: gateSchema,
    });

    const reviewerCred = await credential("P", [
      "hitl:read",
      "hitl:respond:human",
    ]);
    const readOnlyCred = await credential("P", ["hitl:read"]);
    const serviceCred = await credential("S", [
      "hitl:read",
      "hitl:respond:human",
    ]);
    const projectServiceCred = await issueToken(
      {
        projectId: hitlProjectId,
        name: "hitl-srv-" + randomUUID(),
        scopes: ["hitl:read", "hitl:respond:human"],
      },
      db,
    );
    const projectUserCred = await issueToken(
      {
        projectId: hitlProjectId,
        tokenKind: "user",
        ownerUserId,
        name: "hitl-u-" + randomUUID(),
        scopes: ["hitl:read", "hitl:respond:human"],
      },
      db,
    );
    const outsiderId = await seedActiveUser(db);
    const outsiderCred = await issueToken(
      {
        projectId: null,
        tokenKind: "user",
        ownerUserId: outsiderId,
        name: "hitl-outsider-" + randomUUID(),
        scopes: ["hitl:read", "hitl:respond:human"],
      },
      db,
    );

    const reviewer = await connect(reviewerCred.secret);
    const readOnly = await connect(readOnlyCred.secret);
    const outsider = await connect(outsiderCred.secret);
    const reworkDraft = {
      decision: "rework",
      reworkTarget: "implement",
      workspacePolicy: "rewind-to-node-checkpoint",
      sessionPolicy: "new_session",
      comments: "Fix edge boundary",
    };

    // Non-human / unprivileged / non-member boundaries across MCP & REST.
    expect(
      await invoke(readOnly, "hitl_review_preview", {
        runId,
        hitlRequestId,
        response: reworkDraft,
      }),
    ).toMatchObject({ error: true, status: 403 });
    expect(
      await invoke(outsider, "hitl_review_preview", {
        runId,
        hitlRequestId,
        response: reworkDraft,
      }),
    ).toMatchObject({ error: true, status: 404 });

    const previewUrl = new URL(
      `/api/v1/ext/runs/${encodeURIComponent(runId)}/hitl/${encodeURIComponent(hitlRequestId)}/review-feedback-preview`,
      stack.web.url,
    );
    const respondUrl = new URL(
      `/api/v1/ext/runs/${encodeURIComponent(runId)}/hitl/${encodeURIComponent(hitlRequestId)}/respond`,
      stack.web.url,
    );

    expect(
      (
        await fetch(previewUrl, {
          method: "POST",
          headers: {
            authorization: "Bearer " + serviceCred.secret,
            "content-type": "application/json",
          },
          body: JSON.stringify({ response: reworkDraft }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(previewUrl, {
          method: "POST",
          headers: {
            authorization: "Bearer " + projectServiceCred.secret,
            "content-type": "application/json",
          },
          body: JSON.stringify({ response: reworkDraft }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(previewUrl, {
          method: "POST",
          headers: {
            authorization: "Bearer " + projectUserCred.secret,
            "content-type": "application/json",
          },
          body: JSON.stringify({ response: reworkDraft }),
        })
      ).status,
    ).toBe(403);

    const preview = z
      .object({
        reviewSourceFingerprint: z.string(),
        reviewFeedbackFingerprint: z.string(),
        confirmationFingerprint: z.string(),
      })
      .parse(
        await call(reviewer, "hitl_review_preview", {
          runId,
          hitlRequestId,
          response: reworkDraft,
        }),
      );

    // Stale confirmationFingerprint refuses with 409 across both MCP and REST.
    const stalePayload = {
      runId,
      hitlRequestId,
      response: {
        ...reworkDraft,
        confirmationFingerprint: "0".repeat(64),
      },
      reviewSourceFingerprint: preview.reviewSourceFingerprint,
      reviewFeedbackFingerprint: preview.reviewFeedbackFingerprint,
    };

    expect(await invoke(reviewer, "hitl_respond", stalePayload)).toMatchObject({
      error: true,
      status: 409,
    });
    expect(
      (
        await fetch(respondUrl, {
          method: "POST",
          headers: {
            authorization: "Bearer " + reviewerCred.secret,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            response: stalePayload.response,
            reviewSourceFingerprint: preview.reviewSourceFingerprint,
            reviewFeedbackFingerprint: preview.reviewFeedbackFingerprint,
          }),
        })
      ).status,
    ).toBe(409);

    // Valid confirmationFingerprint submits cleanly and replays idempotently with same selection.
    const validPayload = {
      runId,
      hitlRequestId,
      response: {
        ...reworkDraft,
        confirmationFingerprint: preview.confirmationFingerprint,
      },
      reviewSourceFingerprint: preview.reviewSourceFingerprint,
      reviewFeedbackFingerprint: preview.reviewFeedbackFingerprint,
    };
    const submitted = z
      .object({ ok: z.literal(true) })
      .parse(await call(reviewer, "hitl_respond", validPayload));

    expect(submitted.ok).toBe(true);
    expect(await call(reviewer, "hitl_respond", validPayload)).toMatchObject({
      ok: true,
    });
    expect(
      (
        await fetch(respondUrl, {
          method: "POST",
          headers: {
            authorization: "Bearer " + reviewerCred.secret,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            response: validPayload.response,
            reviewSourceFingerprint: preview.reviewSourceFingerprint,
            reviewFeedbackFingerprint: preview.reviewFeedbackFingerprint,
          }),
        })
      ).status,
    ).toBe(200);

    // Conflicting selection after submission refuses with 409.
    expect(
      await invoke(reviewer, "hitl_respond", {
        runId,
        hitlRequestId,
        response: { decision: "approve", comments: "Changed mind" },
      }),
    ).toMatchObject({ error: true, status: 409 });
  }, 60000);
});
