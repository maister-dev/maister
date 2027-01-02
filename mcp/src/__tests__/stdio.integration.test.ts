import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createServer, type Server } from "node:http";

import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  buildCompiledMcp,
  connectCompiledMcp,
} from "../../test-support/compiled-client";
import { readyQualification } from "../../test-support/qualification";

import { isToolInToolset, TOOL_SPECS, toolNamesForToolset, toolSpecForToolset } from "@/tools";

type CapturedRequest = {
  method?: string;
  url?: string;
  authorization?: string;
  operationKey?: string;
  profile?: string;
  body: Record<string, unknown>;
};

const r1Api = "/api/v1/ext";
const r1Run = `${r1Api}/runs/run-r1`;
const r1Question = `${r1Run}/hitl/ask-r1`;
const r1Source = "a".repeat(64);
const r1Ask = {
  kind: "structured_ask",
  version: 1,
  sections: [{
    id: "review",
    questions: [{
      id: "task",
      type: "lookup",
      label: "Which task owns the change?",
      required: true,
      mode: "single",
      source: { kind: "server", catalog: "tasks" },
    }],
  }],
};
const r1Choices = { items: [{ id: "task-r1", label: "Review deployment" }], nextCursor: null };
const r1Answer = { answerState: "delivered", answeredVia: "personal_token" };
const r1Review = {
  reviewSourceFingerprint: `sha256:${r1Source}`,
  reviewFeedbackFingerprint: `sha256:${"b".repeat(64)}`,
};

describe("MCP stdio wire contract", () => {
  let api: Server;
  let baseUrl: string;
  let client: Client;
  const requests: CapturedRequest[] = [];

  it.each(["production", "development"])("CT-EXTM-02 keeps default %s logs off stdout", async (mode) => {
    const child = spawn(process.execPath, [
      fileURLToPath(new URL("../../dist/main.js", import.meta.url)), "--stdio",
    ], { env: { NODE_ENV: mode, MAISTER_PROJECT_TOKEN: "fixture", MAISTER_MCP_TOOLSET: "flow-node" } });
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout });
    const frames: string[] = [];

    let diagnostic = "";
    child.stderr.on("data", (chunk) => { diagnostic += chunk; });
    try {
      lines.on("line", (line) => frames.push(line));
      child.stdin.write(JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: {
          protocolVersion: "2025-03-26", capabilities: {},
          clientInfo: { name: "external-client", version: "1" },
        },
      }) + "\n");
      await expect.poll(() => frames.some((line) => line.includes("protocolVersion"))).toBe(true);
      for (const payload of [
        { method: "notifications/initialized" },
        { id: 2, method: "tools/list" },
        { id: 3, method: "tools/call", params: { name: "task_list", arguments: { slug: "secret" } } },
      ]) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");
      await expect.poll(() => frames.some((line) => line.includes("not found"))).toBe(true);
      await expect.poll(() => diagnostic).toContain("mcp-stdio-ready");
      expect(frames).toHaveLength(3);
      expect(frames.join("")).toContain("ask_human");
      for (const line of frames) expect(JSON.parse(line), line).toMatchObject({ jsonrpc: "2.0" });
    } finally {
      lines.close();
      child.kill();
      await closed;
    }
  });

  it("CT-EDGE-EXTM-02 refuses an unknown toolset before serving", async () => {
    const child = spawn(process.execPath, [
      fileURLToPath(new URL("../../dist/main.js", import.meta.url)), "--stdio",
    ], { env: { NODE_ENV: "production", MAISTER_MCP_TOOLSET: "project-rnu" } });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdin.end();
    const [code] = await once(child, "close");
    expect(code).not.toBe(0);
    expect(stderr).toContain("MAISTER_MCP_TOOLSET");
    expect(stderr).not.toContain("mcp-stdio-ready");
  });
  it("CT-EDGE-EXTM-02 freezes legacy and runtime catalogs across registrations", () => {
    const legacy = toolNamesForToolset(undefined);
    expect(toolNamesForToolset("")).toEqual(legacy);
    expect(legacy).toHaveLength(124);
    for (const profile of ["personal-assistant", "project-integration"]) {
      expect(toolNamesForToolset(profile)).toContain("task_list");
      expect(isToolInToolset("agent_memory_write", profile)).toBe(false);
      expect(isToolInToolset("ask_human", profile)).toBe(false);
    }
    const name = "new_undeclared_fixture";
    Object.defineProperty(TOOL_SPECS, name, { value: TOOL_SPECS.task_list, enumerable: true, configurable: true });
    try {
      for (const profile of [undefined, "", "project-run", "product-flow"]) {
        expect(isToolInToolset(name, profile)).toBe(false);
      }
    } finally {
      Reflect.deleteProperty(TOOL_SPECS, name);
    }
    expect(toolNamesForToolset("product-flow")).not.toContain("run_attachment_publish");
    expect(isToolInToolset("run_attachment_publish", "product-flow", [], undefined, "1")).toBe(true);
    expect(isToolInToolset("run_attachment_publish", "project-run", [], undefined, "1")).toBe(false);
    expect(isToolInToolset("task_list", "installation")).toBe(false);
    expect(isToolInToolset("ask_human", "vault")).toBe(false);
    expect(isToolInToolset("ask_human", "vault", [], "flow-node")).toBe(true);
  });
  it.each(["personal-assistant","project-integration"])("IT-EXTI-04 reconciles a lost response by ID or full tuple in %s",async toolset=>{
    const peer=await connectClient({token:"original",toolset});
    const name="operation_get";
    try {
      const tuple={kind:"extCreateTask",version:1,destination:"project",key:"client-001"};
      for(const args of [{operationId:"receipt"},tuple]){
        const result=await peer.callTool({name,arguments:args});
        expect(result.isError).not.toBe(true);
        expect(result.content).toEqual([{type:"text",text:expect.stringContaining('"nativeId":"task"')}]);
        expect(requests.at(-1)).toMatchObject({
          authorization:"Bearer original",profile:toolset,
          ...("operationId" in args ? {method:"GET",url:"/api/v1/ext/operations/receipt",body:{}}:
            {method:"POST",url:"/api/v1/ext/operations/lookup",body:tuple})
        });
      }
      const count=requests.length;
      for(const args of [{key:tuple.key},{...tuple,operationId:"receipt"},{...tuple,token:"other"}])
        expect((await peer.callTool({name,arguments:args})).isError).toBe(true);
      expect(requests).toHaveLength(count);
    }finally{await closeClient(peer);}
  });

  it("IT-EXTI-05 exposes preview and keeps the key and operation ID in transport metadata",async()=>{
    const peer=await connectClient({token:"intake",toolset:"project-integration"});
    try{
      const input={slug:"demo",title:"Task",prompt:"Implement"};
      expect((await peer.callTool({name:"task_creation_preview",arguments:input})).isError).not.toBe(true);
      expect(requests.at(-1)?.url).toBe("/api/v1/ext/projects/demo/tasks/creation-preview");
      const result=await peer.callTool({name:"triage_set",arguments:{slug:"demo",taskId:"example",flag:true,operationKey:"flag-001"}});
      expect(result._meta).toMatchObject({httpStatus:200,operationId:"f547a810-5927-4281-a5ea-2fb175083ff7"});
      expect(requests.at(-1)).toMatchObject({body:{flag:true},operationKey:"flag-001"});
      const count=requests.length;
      expect((await peer.callTool({name:"task_create",arguments:{...input,operationKey:""}})).isError).toBe(true);
      expect(requests).toHaveLength(count);
    }finally{await closeClient(peer);}
  });

  it("IT-EXTI-06 sends the original key outside the comment, relation and operator bodies", async () => {
    const peer = await connectClient({ token: "owner", toolset: "personal-assistant" });
    try {
      const task = { slug: "demo", taskId: "task" };
      const edge = { kind: "requires", toTaskKey: "SIB-4" };
      for (const [name, method, address, body] of [
        ["comment_create", "POST", task, { body: "@reviewer" }],
        ["relation_add", "POST", task, edge],
        ["relation_remove", "DELETE", task, edge],
        ["run_operator_message", "POST", { runId: "flow" }, { message: "continue" }],
      ] as const) {
        const operationKey = "client-" + name;
        await peer.callTool({ name, arguments: { ...address, ...body, operationKey } });
        expect(requests.at(-1)).toMatchObject({ method, operationKey });
        expect(requests.at(-1)?.body).toEqual(body);
      }
    } finally { await closeClient(peer); }
  });

  it("CT-EXTH-02 cancels a versioned draft only in the personal profile", async () => {
    const name = "hitl_media_upload_cancel";
    const args = { runId: "run", hitlRequestId: "ask", fieldId: "file", uploadId: "draft" };
    for (const profile of [undefined, "project-integration", "project-run", "product-flow"])
      expect(toolNamesForToolset(profile)).not.toContain(name);
    const peer = await connectClient({ token: "personal-media", toolset: "personal-assistant" });
    try {
      expect((await peer.listTools()).tools.map((tool) => tool.name)).toContain(name);
      const before = requests.length;
      expect((await peer.callTool({ name, arguments: args })).isError).toBe(true);
      expect(requests).toHaveLength(before);
      const result = await peer.callTool({ name, arguments: { ...args, expectedDraftVersion: 7 } });
      expect(result.isError).not.toBe(true);
      expect(result._meta).toMatchObject({ httpStatus: 204 });
      expect(requests.at(-1)).toMatchObject({
        method: "DELETE", profile: "personal-assistant", body: {},
        url: "/api/v1/ext/runs/run/hitl/ask/fields/file/uploads/draft?expectedDraftVersion=7",
      });
    } finally {
      await closeClient(peer);
    }
  });

  it("CT-EXTH-04 answers an addressed clarification using a header-only replay key", async () => {
    const peer = await connectClient({ token: "addressed", toolset: "personal-assistant" });
    try {
      const args = {
        slug: "demo", taskId: "task", clarificationId: "question",
        answer: false, additionalNote: "reviewed", operationKey: "answer-01",
      };
      const result = await peer.callTool({ name: "clarification_answer", arguments: args });
      expect(result.isError).not.toBe(true);
      expect(result.content).toEqual([{ type: "text", text: expect.stringContaining('"status":"answered"') }]);
      expect(requests.at(-1)).toMatchObject({
        url: "/api/v1/ext/projects/demo/tasks/task/clarifications/question/answer",
        method: "POST", authorization: "Bearer addressed", operationKey: "answer-01", profile: "personal-assistant",
      });
      expect(requests.at(-1)?.body).toEqual({ answer: false, additionalNote: "reviewed" });
      const count = requests.length;
      for (const patch of [{ operationKey: "" }, { answer: 0 }, { ownerUserId: "forged" }]) {
        expect((await peer.callTool({ name: "clarification_answer", arguments: { ...args, ...patch } })).isError).toBe(true);
      }
      expect(requests).toHaveLength(count);
    } finally {
      await closeClient(peer);
    }
  });

  it("CT-EXTH-03 requests a closed receipt with the personal credential", async () => {
    const peer = await connectClient({ token: "personal-read", toolset: "personal-assistant" });
    try {
      const result = await peer.callTool({ name: "hitl_answer_get", arguments: { runId: "run", hitlRequestId: "ask" } });
      expect(result.isError).not.toBe(true);
      expect(result.content).toEqual([{ type: "text", text: expect.stringContaining('"state":"unknown"') }]);
      expect(requests.at(-1)).toMatchObject({ method: "GET", profile: "personal-assistant",
        url: "/api/v1/ext/runs/run/hitl/ask/answer", authorization: "Bearer personal-read" });
    } finally {
      await closeClient(peer);
    }
  });

  it("CT-EDGE-EXSG-01 preserves authorized webhook conflicts on packaged stdio",async()=>{
    const peer=await connectClient({token:"trigger",toolset:"project-integration"});
    try {
      const reply=await peer.callTool({name:"agent_event_submit",arguments:{agentId:"pkg:agent",variant:"legacy_project_webhook",eventId:17,payload:{value:1}}});
      expect(reply._meta).toMatchObject({httpStatus:409});
      expect(reply.isError).toBe(true);
      expect(JSON.stringify(reply.content)).toContain("run-17");
      expect(JSON.stringify(reply.content)).not.toContain("sensitive");
      expect(requests.at(-1)).toMatchObject({method:"POST",profile:"project-integration",authorization:"Bearer trigger",body:{value:1}});
    } finally {
      await closeClient(peer);
    }
  });

  it("CT-EXTM-03 carries public errors and successful refusals across stdio", async () => {
    const collected = await client.callTool({ name: "run_collect", arguments: { all: true } });
    expect(collected.isError).not.toBe(true);
    expect(collected.content).toEqual([{ type: "text", text: "[]" }]);
    const refusal = await client.callTool({ name: "run_diff", arguments: { runId: "stale" } });
    expect(refusal.isError).toBe(true);
    expect(refusal._meta).toMatchObject({ httpStatus: 409 });
    expect(refusal.content).toEqual([{ type: "text", text: expect.stringContaining("stale_revision") }]);
    expect(JSON.stringify(refusal)).not.toContain("private");
    const result = await client.callTool({
      name: "run_operator_message", arguments: { runId: "flow", message: "continue" },
    });
    expect(result.isError).not.toBe(true);
    expect(result._meta).toMatchObject({ httpStatus: 202 });
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify({ runId: "flow", outcome: "refused_requires_rework" }) }]);
  });

  it.each(["personal-assistant", "project-integration"])("CT-EXTM-04 restricts %s clients", async (toolset) => {
    const peer = await connectClient({ token: "profile-test", toolset });
    try {
      const { tools } = await peer.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(toolNamesForToolset(toolset));
      const count = requests.length;
      for (const name of ["task_statement_accept", "task_publish_excerpt", "clarification_request", "clarification_cancel"]) {
        expect(tools.map((tool) => tool.name)).not.toContain(name);
        expect((await peer.callTool({ name, arguments: {} })).isError).toBe(true);
      }
      const hidden = await peer.callTool({ name: "agent_memory_write", arguments: {} });
      expect(hidden.isError).toBe(true);
      expect(requests).toHaveLength(count);
      const result = await peer.callTool({ name: "task_list", arguments: { slug: "demo" } });
      expect(result.isError).not.toBe(true);
      expect(requests.at(-1)?.profile).toBe(toolset);
      expect(tools.find((tool) => tool.name === "task_list")?.inputSchema.properties).toMatchObject({
        pagination: { enum: ["snapshot"] },
        cursor: { type: "string" },
        limit: { type: "integer" },
        status: { type: "string" },
      });
      const page = await peer.callTool({
        name: "task_list",
        arguments: { slug: "demo", pagination: "snapshot", limit: 50 },
      });
      expect(page.isError).not.toBe(true);
      expect(requests.at(-1)?.url).toBe("/api/v1/ext/projects/demo/tasks?pagination=snapshot&limit=50");
    } finally {
      await closeClient(peer);
    }
  });

  it.each(["project-run", "product-flow", "librarian"])(
    "keeps public snapshots out of %s discovery and dispatch",
    async (toolset) => {
      const peer = await connectClient({ token: "internal-read", toolset });

      try {
        const { tools } = await peer.listTools();
        const tasks = tools.find((tool) => tool.name === "task_list");

        expect(tasks?.inputSchema.properties).toEqual({ slug: { type: "string" } });
        expect(tasks?.inputSchema.required).toEqual(["slug"]);
        expect(tasks?.inputSchema.additionalProperties).toBe(false);
        expect(tasks?.description).not.toMatch(/snapshot|cursor|limit|status/i);
        const count = requests.length;

        for (const unsupported of [
          { limit: 50 },
          { pagination: "snapshot", limit: 50 },
          { status: "Backlog" },
          { cursor: "page" },
        ]) {
          const refused = await peer.callTool({
            name: "task_list",
            arguments: { slug: "demo", ...unsupported },
          });

          expect(refused.isError).toBe(true);
          expect(JSON.stringify(refused.content)).toContain("slug");
        }
        const feed = tools.find((tool) => tool.name === "activity_feed");

        if (toolset === "librarian") {
          expect(Object.keys(feed?.inputSchema.properties ?? {})).toEqual(["projectId", "kind", "limit"]);
          expect(feed?.description).not.toMatch(/snapshot|cursor/i);
        } else {
          expect(feed).toBeUndefined();
        }
        const refused = await peer.callTool({
          name: "activity_feed",
          arguments: { pagination: "snapshot", resumeCursor: "live", waitMs: 100 },
        });

        expect(refused.isError).toBe(true);
        expect(requests).toHaveLength(count);
        const result = await peer.callTool({ name: "task_list", arguments: { slug: "demo" } });

        expect(result.isError).not.toBe(true);
        expect(requests.at(-1)).toMatchObject({
          authorization: "Bearer internal-read",
          url: "/api/v1/ext/projects/demo/tasks",
        });
        if (toolset === "librarian") {
          const activity = await peer.callTool({
            name: "activity_feed",
            arguments: { projectId: "p", kind: "created", limit: 20 },
          });

          expect(activity.isError).not.toBe(true);
          expect(requests.at(-1)?.url).toBe("/api/v1/ext/activity/feed?projectId=p&kind=created&limit=20");
        }
      } finally {
        await closeClient(peer);
      }
    },
  );

  const processClosers = new WeakMap<Client, () => Promise<void>>();

  async function closeClient(connected: Client): Promise<void> {
    const close = processClosers.get(connected);

    if (!close) throw new Error("Compiled MCP cleanup is missing");
    await close();
  }

  async function connectClient(
    identity: Readonly<{
      token: string;
      toolset?: string;
      askHumanOrigin?: string;
      askHumanVersion?: string;
      nativeAskOwner?: "task";
      installationScopes?: readonly string[];
    }>,
  ): Promise<Client> {
    const connected = await connectCompiledMcp({ baseUrl, ...identity });

    processClosers.set(connected.client, connected.close);

    return connected.client;
  }

  beforeAll(async () => {
    await buildCompiledMcp();
    api = createServer(async (req, res) => {
      const chunks: Buffer[] = [];

      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      requests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        ...(req.headers["x-maister-mcp-profile"]
          ? { profile: String(req.headers["x-maister-mcp-profile"]) } : {}),
        ...(req.headers["idempotency-key"]
          ? { operationKey: String(req.headers["idempotency-key"]) }
          : {}),
        body: chunks.length
          ? JSON.parse(Buffer.concat(chunks).toString("utf8"))
          : {},
      });
      if (req.headers["x-maister-memory-receipt"] === "v1") {
        res.writeHead(200, { "Content-Type": "application/json", "X-Maister-Memory-Receipt": "proof.signature" });
        res.end(JSON.stringify({ kind: "note", content: "review deployment" }));
        return;
      }
      if(req.url==="/api/agents/pkg%3Aagent/event"&&req.headers["x-maister-trigger-event-id"]==="17"){
        res.writeHead(409).end(JSON.stringify({code:"CONFLICT",outcome:"duplicate",runId:"run-17",payload:"sensitive"}));
        return;
      }
      if (req.url === "/api/v1/ext/projects/demo/tasks/creation-preview") {
        res.writeHead(200).end(JSON.stringify({mayTrigger:"unknown",visibleRules:[]}));
        return;
      }
      if (req.url === "/api/v1/ext/projects/demo/tasks/example/triage") {
        res.writeHead(200,{"X-Maister-Operation-Id":"f547a810-5927-4281-a5ea-2fb175083ff7"}).end(JSON.stringify({ok:true,triageStatus:"flagged"}));
        return;
      }
      if (req.url?.startsWith("/api/v1/ext/operations/")) {
        res.writeHead(200).end(JSON.stringify({operationId:"receipt",status:"stored",nativeKind:"task",nativeId:"task"}));
        return;
      }
      if (req.url === "/api/v1/ext/projects/demo/tasks/task/clarifications/question/answer") {
        res.writeHead(200).end(JSON.stringify({
          clarificationId: "question", status: "answered", answeredAt: new Date().toISOString(), replayed: false,
          attribution: { version: 1, answeredVia: "personal_token", ownerUserId: "u", tokenId: "p", tokenLabel: "mine" },
        }));
        return;
      }
      if (req.url === "/api/v1/ext/runs/run/hitl/ask/answer") {
        res.writeHead(200).end(JSON.stringify({ state: "unknown", retryAllowed: false, nextAction: "open_web" }));
        return;
      }
      if (req.method === "DELETE" && req.url?.includes("/uploads/draft?")) {
        res.writeHead(204).end();
        return;
      }
      if (req.url === "/api/v1/ext/runs/collect") {
        res.writeHead(200).end(JSON.stringify([]));
        return;
      }
      if (req.url === "/api/v1/ext/runs/stale/diff") {
        res.writeHead(409).end(JSON.stringify({
          details: { reason: "stale_revision", currentRevision: 4, ownerId: "private" },
          message: "Bearer private", stack: "private",
        }));
        return;
      }
      if (req.url === "/api/v1/ext/runs/flow/operator-message") {
        res.writeHead(202).end(JSON.stringify({ runId: "flow", outcome: "refused_requires_rework" }));
        return;
      }
      if (req.headers.authorization === "Bearer mai_assigned_wire") {
        if (req.url === "/api/v1/ext/runs/run-assigned/hitl/ask-assigned/respond") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(r1Answer));
          return;
        }
        if (req.url === "/api/v1/ext/projects/demo/agents/team%3Adev/binding/preview") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ impactDigest: "d".repeat(64), blockers: [], allowed: true }));
          return;
        }
        if (req.url === "/api/v1/ext/projects/demo/agents/team%3Adev/binding" && req.method === "PATCH") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            operationId: "op-agent-1",
            status: "stored",
            nativeKind: "agent_binding",
            nativeId: "link-1",
          }));
          return;
        }
      }
      if (req.headers.authorization === "Bearer mai_r1_wire") {
        const question = {
          runId: "run-r1",
          hitlRequestId: "ask-r1",
          structuredAsk: r1Ask,
          links: { lookupOptions: `${r1Question}/lookup/{questionId}`, changes: `${r1Run}/changes` },
        };
        const responses = new Map<string, object>([
          [`${r1Api}/hitl?limit=10&includeCompany=true`, { items: [question], nextCursor: null }],
          [`${r1Run}/hitl`, { hitl: [question], nextCursor: null }],
          [`${r1Question}/lookup/task?q=deploy`, r1Choices],
          [`${r1Run}/changes`, { sourceWitness: r1Source, items: [{ path: "notes.md" }] }],
          [`${r1Run}/changes?sourceWitness=${r1Source}&path=notes.md`, { preview: { text: "Deployment review" } }],
          [`${r1Question}/respond`, r1Answer],
          [`${r1Run}/hitl/review-r1/review-feedback-preview`, r1Review],
          [`${r1Run}/hitl/review-r1/respond`, r1Answer],
        ]);
        const response = responses.get(req.url ?? "");

        res.writeHead(response ? 200 : 404, { "Content-Type": "application/json" });
        res.end(JSON.stringify(response ?? { code: "NOT_FOUND" }));

        return;
      }
      if (req.url?.startsWith("/api/v1/ext/task-launch-intents")) {
        const refused = requests.at(-1)?.body.taskId === "unqualified-task";

        res.writeHead(refused ? 409 : 202, {
          "Content-Type": "application/json",
        });
        res.end(
          JSON.stringify(
            refused
              ? {
                  code: "PRECONDITION",
                  message: "Qualification is required",
                  details: {
                    reason: "qualification_missing",
                    nextAction: "send_to_triage",
                  },
                }
              : {
                  schemaVersion: 1, intentId: "intent-1", taskId: "task-1",
                  basis: "automatic", state: "queued", stateVersion: 1,
                  acceptedAt: "2026-12-16T00:00:00Z", taskRevision: 3, inputRevision: 1,
                  settingsDigest: "a".repeat(64), runId: null, reason: null,
                  snapshot: {
                    kind: "flow", workspace: "worktree", flowId: "f", flowRevisionId: "fr",
                    agentId: null, runnerIds: ["runner"], baseCommit: "a".repeat(40),
                    targetBranch: "main", promotionMode: "pull_request", autoPromote: false,
                  },
                },
          ),
        );

        return;
      }
      if (
        req.url === "/api/v1/ext/runs/delegate" ||
        req.url === "/api/v1/ext/runs/plan"
      ) {
        res.writeHead(202, { "Content-Type": "application/json" });
        const receipt = {
          accepted: true,
          intentId: "child-intent",
          runId: null,
          childRunId: null,
        };

        res.end(
          JSON.stringify(
            req.url.endsWith("/plan")
              ? { tasks: [{ key: "child", taskId: "child-task", ...receipt }] }
              : { childTaskId: "child-task", status: "Queued", ...receipt },
          ),
        );

        return;
      }
      if (req.url?.includes("/hitl/") && req.url.endsWith("/respond")) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            code: "CONFLICT",
            message: "already owned",
            details: { reason: "permission_resume_in_flight" },
          }),
        );

        return;
      }
      if (req.url?.endsWith("/human-asks")) {
        res.writeHead(422, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            code: "CONFIG",
            message: "Use MAIster form schema, not JSON Schema",
            details: {
              reason: "human_ask_body_invalid",
              format: "form_schema_v1",
              issues: [
                { path: ["schema", "schemaVersion"], code: "invalid_value" },
              ],
            },
          }),
        );

        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ triageStatus: "triaged" }));
    });
    api.listen(0, "127.0.0.1");
    await once(api, "listening");
    const address = api.address();

    if (address === null || typeof address === "string") {
      throw new Error("Expected an HTTP fixture TCP address");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
    client = await connectClient({ token: "mai_wire_test" });
  });

  afterAll(async () => {
    if (client) await closeClient(client);
    if (api?.listening) {
      await new Promise<void>((resolve, reject) => {
        api.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("R1-03 passes the personal discovery, lookup, source witness and response through compiled stdio", async () => {
    const personal = await connectClient({ token: "mai_r1_wire" });
    const runId = "run-r1";
    const hitlRequestId = "ask-r1";
    const first = requests.length;
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await personal.callTool({ name, arguments: args });

      expect(result.isError, name).not.toBe(true);
      const content = result.content as { type: string; text: string }[];
      expect(content).toHaveLength(1);

      return JSON.parse(content[0]!.text);
    };

    try {
      const inbox = await call("hitl_inbox", { limit: 10, includeCompany: true });
      const run = await call("hitl_list", { runId });

      expect(inbox.items).toEqual(run.hitl);
      expect(run.hitl[0].structuredAsk).toEqual(r1Ask);
      const choices = await call("hitl_lookup_options", { runId, hitlRequestId, questionId: "task", q: "deploy" });
      expect(choices).toEqual(r1Choices);
      const changes = await call("run_changes", { runId });
      expect(await call("run_changed_file", { runId, path: changes.items[0].path, sourceWitness: changes.sourceWitness }))
        .toEqual({ preview: { text: "Deployment review" } });

      const response = { answers: { task: choices.items[0].id } };
      const additionalNote = "Checked the originating file";
      expect(await call("hitl_respond", { runId, hitlRequestId, response, additionalNote })).toEqual(r1Answer);
      expect(requests.at(-1)).toMatchObject({ method: "POST", body: { response, additionalNote } });

      const rework = { optionId: "rework" };
      const preview = await call("hitl_review_preview", { runId, hitlRequestId: "review-r1", response: rework });
      expect(preview).toEqual(r1Review);
      expect(await call("hitl_respond", { runId, hitlRequestId: "review-r1", response: rework, ...preview })).toEqual(r1Answer);
      expect(requests.at(-1)).toMatchObject({ method: "POST", body: { response: rework, ...r1Review } });
      expect(requests.slice(first).every((request) => request.authorization === "Bearer mai_r1_wire")).toBe(true);
    } finally {
      await closeClient(personal);
    }
  });

  it("forwards delegated operation keys and preserves queued receipts while rejecting forged authority locally", async () => {
    const args = {
      target: { flowId: "delivery" },
      mode: "task",
      prompt: "Perform the scoped child request",
      operationKey: "delegate-decision",
    };
    const result = await client.callTool({
      name: "run_delegate",
      arguments: args,
    });

    expect(result).toMatchObject({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            childTaskId: "child-task",
            status: "Queued",
            accepted: true,
            intentId: "child-intent",
            runId: null,
            childRunId: null,
          }),
        },
      ],
    });
    expect(requests.at(-1)).toMatchObject({
      url: "/api/v1/ext/runs/delegate",
      operationKey: args.operationKey,
      body: { target: args.target, mode: args.mode, prompt: args.prompt },
    });
    const count = requests.length;

    for (const invalid of [
      { ...args, actorUserId: "human" },
      { ...args, manual: true },
      { ...args, operationKey: "x".repeat(257) },
      { target: args.target, mode: args.mode, prompt: args.prompt },
    ]) {
      const refused = await client.callTool({
        name: "run_delegate",
        arguments: invalid,
      });

      expect(refused).toMatchObject({
        isError: true,
        content: [
          {
            type: "text",
            text: expect.stringContaining(
              "delegation_launch_arguments_invalid",
            ),
          },
        ],
      });
    }
    expect(requests.length).toBe(count);
    const planned = await client.callTool({
      name: "run_plan",
      arguments: {
        operationKey: "plan-decision",
        tasks: [
          {
            key: "child",
            target: args.target,
            prompt: args.prompt,
            dependsOn: [],
          },
        ],
      },
    });

    expect(planned.isError).not.toBe(true);
    expect(requests.at(-1)).toMatchObject({
      url: "/api/v1/ext/runs/plan",
      operationKey: "plan-decision",
    });
  });

  it("publishes complete schemas for the default toolset", async () => {
    const { tools } = await client.listTools();

    expect(
      tools.map(({ name, description, inputSchema, annotations }) => ({
        name,
        description,
        inputSchema,
        ...(annotations ? { annotations } : {}),
      })),
    ).toEqual(
      toolNamesForToolset(undefined).map((name) => ({
        name,
        ...toolSpecForToolset(name, undefined),
      })),
    );
  });

  it.each(["task_launch_options", "task_launch_options_v2"])("preserves the delivery policy in %s", async (name) => {
    const deliveryPolicy = {
      strategy: "pull_request",
      push: "never",
      trigger: "manual",
      targetBranch: "release/v2",
    };
    const preview = await client.callTool({
      name,
      arguments: { taskId: "task-1", deliveryPolicy },
    });

    expect(preview.isError).not.toBe(true);
    const requestUrl = requests.at(-1)?.url;
    if (!requestUrl) throw new Error("Missing launch options request");
    const url = new URL(requestUrl, "http://local");
    expect(url.searchParams.get("deliveryPolicy")).toBe(JSON.stringify(deliveryPolicy));
  });

  it("routes automatic launch, status, replacement and cancellation with complete frozen settings", async () => {
    const choices = {
      taskId: "task-1",
      flowId: "flow/with space",
      runnerId: "runner-1",
      packageVersions: { "cut/with space": "keep" },
    };
    const preview = await client.callTool({
      name: "task_launch_options",
      arguments: choices,
    });

    expect(preview.isError).not.toBe(true);
    expect(requests.at(-1)).toMatchObject({
      method: "GET",
      url: `/api/v1/ext/task-launch-intents/options?${new URLSearchParams({ taskId: choices.taskId, flowId: choices.flowId, runnerId: choices.runnerId, packageVersions: JSON.stringify(choices.packageVersions) })}`,
      body: {},
    });
    const settings = {
      taskId: "task-1",
      expectedTaskRevision: 3,
      expectedSettingsToken: "settings-1",
      flowId: "aif-bugfix",
      runnerId: "codex-sol",
      baseBranch: "main",
      baseCommit: "a".repeat(40),
      targetBranch: "main",
      deliveryPolicy: {
        strategy: "pull_request",
        push: "on_success",
        trigger: "auto_on_ready",
        targetBranch: null,
      },
      executionPolicy: {
        preset: "assisted",
        overrides: {
          onBudgetBreach: "terminate_restorable",
          budget: {
            run: { maxTokens: 1000, warnAtPct: 80 },
            task: { maxTokens: null },
          },
        },
      },
      autoPromote: true,
      brainContext: false,
    };
    const key = "k".repeat(256);
    const accepted = await client.callTool({
      name: "task_launch",
      arguments: { ...settings, operationKey: key },
    });

    expect(accepted.isError).not.toBe(true);
    expect(requests.at(-1)).toEqual({
      method: "POST",
      url: "/api/v1/ext/task-launch-intents",
      authorization: "Bearer mai_wire_test",
      operationKey: key,
      body: settings,
    });
    const intentId = "intent/with space";

    for (const [name, method, suffix, body] of [
      ["task_launch_status", "GET", "", {}],
      [
        "task_launch_replace",
        "POST",
        "/replace",
        { ...settings, expectedStateVersion: 1 },
      ],
      ["task_launch_cancel", "POST", "/cancel", { expectedStateVersion: 2 }],
    ] as const) {
      const result = await client.callTool({
        name,
        arguments: {
          intentId,
          ...body,
          ...(method === "POST" ? { operationKey: `${key.slice(1)}x` } : {}),
        },
      });

      expect(result.isError).not.toBe(true);
      expect(requests.at(-1)).toEqual({
        method,
        url: `/api/v1/ext/task-launch-intents/${encodeURIComponent(intentId)}${suffix}`,
        authorization: "Bearer mai_wire_test",
        ...(method === "POST" ? { operationKey: `${key.slice(1)}x` } : {}),
        body,
      });
    }
  });

  it("returns actionable admission refusals and rejects forged or invalid arguments before REST", async () => {
    const request = {
      taskId: "unqualified-task",
      expectedTaskRevision: 0,
      expectedSettingsToken: "settings",
      operationKey: "request-1",
    };
    const result = await client.callTool({
      name: "task_launch",
      arguments: request,
    });

    expect(result).toMatchObject({
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            code: "PRECONDITION",
            message: "Qualification is required",
            details: {
              reason: "qualification_missing",
              nextAction: "send_to_triage",
            },
          }),
        },
      ],
    });
    const count = requests.length;

    for (const args of [
      { ...request, mode: "manual" },
      { ...request, actorUserId: "human" },
      { ...request, operationKey: "" },
      { ...request, operationKey: "x".repeat(257) },
      { ...request, expectedTaskRevision: Number.MAX_SAFE_INTEGER + 1 },
      { ...request, baseCommit: "main" },
      {
        ...request,
        executionPolicy: {
          preset: "assisted",
          overrides: { budget: { run: { maxTokens: 0 } } },
        },
      },
      { ...request, packageVersions: { "": "keep" } },
      { ...request, packageVersions: { ["x".repeat(257)]: "keep" } },
      {
        ...request,
        packageVersions: Object.fromEntries(
          Array.from({ length: 65 }, (_, index) => [`cut-${index}`, "keep"]),
        ),
      },
      { ...request, packageVersions: { cut: "unsafe" } },
      {
        ...request,
        executionPolicy: {
          preset: "assisted",
          overrides: { skipProtection: true },
        },
      },
    ]) {
      expect(
        (await client.callTool({ name: "task_launch", arguments: args }))
          .isError,
      ).toBe(true);
    }
    expect(
      (
        await client.callTool({
          name: "task_launch_status",
          arguments: { intentId: "" },
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await client.callTool({
          name: "task_launch_cancel",
          arguments: {
            intentId: "intent-1",
            expectedStateVersion: 0,
            operationKey: "key",
          },
        })
      ).isError,
    ).toBe(true);
    expect(requests).toHaveLength(count);
  });

  it("forwards agent options and exact automatic launch settings while refusing mixed targets", async () => {
    const selection = {
      taskId: "task-1",
      agentId: "core:implementer",
      workspace: "none",
      runnerId: "codex-sol",
    };
    const preview = await client.callTool({
      name: "task_launch_options",
      arguments: selection,
    });

    expect(preview.isError).not.toBe(true);
    expect(requests.at(-1)).toMatchObject({
      method: "GET",
      url: `/api/v1/ext/task-launch-intents/options?${new URLSearchParams(selection)}`,
    });
    const request = {
      ...selection,
      expectedTaskRevision: 3,
      expectedSettingsToken: "settings-agent",
      operationKey: "agent-operation",
    };
    const response = await client.callTool({
      name: "task_launch",
      arguments: request,
    });

    expect(response.isError).not.toBe(true);
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      url: "/api/v1/ext/task-launch-intents",
      operationKey: "agent-operation",
      body: {
        ...selection,
        expectedTaskRevision: 3,
        expectedSettingsToken: "settings-agent",
      },
    });
    const count = requests.length;

    for (const invalid of [
      { ...request, flowId: "aif-bugfix" },
      {
        taskId: "task-1",
        workspace: "none",
        expectedTaskRevision: 3,
        expectedSettingsToken: "settings",
        operationKey: "invalid",
      },
      { ...request, mode: "manual" },
    ])
      expect(
        (await client.callTool({ name: "task_launch", arguments: invalid }))
          .isError,
      ).toBe(true);
    expect(requests).toHaveLength(count);
  });

  it("inspects appointed assignment revisions through the built company facade and refuses forged selectors locally", async () => {
    const company = await connectClient({
      token: "mai_assignment_wire",
      toolset: "company",
    });

    try {
      const listed = await company.listTools();

      expect(
        listed.tools.find((tool) => tool.name === "assignment_get")?.annotations
          ?.readOnlyHint,
      ).toBe(true);
      const result = await company.callTool({
        name: "assignment_get",
        arguments: { assignmentId: "assignment / exact" },
      });

      expect(result.isError).not.toBe(true);
      expect(requests.at(-1)).toEqual({
        method: "GET",
        url: "/api/v1/ext/specialist-assignments/assignment%20%2F%20exact",
        authorization: "Bearer mai_assignment_wire",
        body: {},
      });
      const before = requests.length;

      for (const arguments_ of [
        { assignmentId: "assignment", actor: { kind: "user", id: "forged" } },
        { assignmentId: "" },
        { assignmentId: "assignment", revision: 1 },
      ]) {
        const refused = await company.callTool({
          name: "assignment_get",
          arguments: arguments_,
        });

        expect(refused.isError).toBe(true);
      }
      expect(requests).toHaveLength(before);
    } finally {
      await closeClient(company);
    }
  });

  it("forwards exact delegated work, collection, clarification and rework through the built company facade", async () => {
    const company = await connectClient({
      token: "mai_company_delegation_wire",
      toolset: "company",
    });
    const body = {
      target: { agentId: "rah:diagnostic" },
      mode: "run",
      prompt: "Inspect the retained observation",
      assignmentWork: {
        selector: {
          schemaVersion: 1,
          assignmentId: "assignment",
          expectedRevision: 3,
          inputRevision: 1,
          contextRevision: 0,
          logicalWorkId: "inspect",
          workRevision: 1,
        },
        expectedOutcome: "A typed diagnosis",
      },
    };
    const child = { childRunId: "56c46e8e-277f-4b49-8f99-ae3e133371ac" };
    const clarification = {
      ...child,
      requestKey: "clarify-observation",
      mode: "steer",
      prompt: "Check if the observation still applies.",
    };
    const rework = {
      ...child,
      prompt: "Recheck the conclusion.",
      assignmentWork: {
        schemaVersion: 1,
        expectedRevision: 2,
        workRevision: 1,
        inputRevision: 1,
        resultRevision: 1,
        requestKey: "recheck-conclusion",
      },
    };

    try {
      for (const [name, path, input] of [
        ["run_delegate", "/api/v1/ext/runs/delegate", body],
        ["run_collect", "/api/v1/ext/runs/collect", child],
        ["run_message", "/api/v1/ext/runs/message", clarification],
        ["run_rework", "/api/v1/ext/runs/rework", rework],
      ] as const) {
        expect(
          (await company.callTool({ name, arguments: input })).isError,
        ).not.toBe(true);
        expect(requests.at(-1)).toEqual({
          method: "POST",
          url: path,
          authorization: "Bearer mai_company_delegation_wire",
          body: input,
        });
      }
      const acceptance = {
        decision: "accept",
        expectedRevision: 2,
        workRevision: 1,
        inputRevision: 1,
        resultRevision: 1,
        reason: "The child supplied the requested result.",
        idempotencyKey: "accept-observation",
      };

      expect(
        (
          await company.callTool({
            name: "specialist_assignment_work_decide",
            arguments: {
              assignmentId: "assignment",
              workId: "work",
              ...acceptance,
            },
          })
        ).isError,
      ).not.toBe(true);
      expect(requests.at(-1)).toEqual({
        method: "POST",
        url: "/api/v1/ext/specialist-assignments/assignment/work/work/decisions",
        authorization: "Bearer mai_company_delegation_wire",
        body: acceptance,
      });
    } finally {
      await closeClient(company);
    }
  });

  it("serves native assignment questions through the built facade with exact HTTP forwarding and human answers outside the company toolset", async () => {
    const company = await connectClient({
      token: "mai_question_wire",
      toolset: "company",
    });
    const body = {
      expectedRevision: 4,
      inputRevision: 1,
      question: "Which configured component?",
      schema: {
        schemaVersion: 1,
        fields: [
          { name: "component", type: "string", required: true },
          {
            name: "observations",
            type: "array",
            items: {
              type: "object",
              fields: [{ name: "healthy", type: "boolean" }],
            },
          },
        ],
      },
      idempotencyKey: "question-wire-1",
    };

    try {
      const listed = await company.listTools();

      expect(
        listed.tools.find((tool) => tool.name === "assignment_question_ask")
          ?.annotations?.readOnlyHint,
      ).toBe(false);
      expect(
        listed.tools.some(
          (tool) => tool.name === "assignment_question_respond",
        ),
      ).toBe(false);
      const asked = await company.callTool({
        name: "assignment_question_ask",
        arguments: { assignmentId: "assignment / exact", ...body },
      });

      expect(asked.isError).not.toBe(true);
      expect(requests.at(-1)).toEqual({
        method: "POST",
        url: "/api/v1/ext/specialist-assignments/assignment%20%2F%20exact/questions",
        authorization: "Bearer mai_question_wire",
        body: { ...body, reTriggerMode: "agent" },
      });
      const before = requests.length;

      for (const arguments_ of [
        {
          assignmentId: "assignment",
          ...body,
          actor: { kind: "user", id: "forged" },
        },
        { assignmentId: "assignment", ...body, inputRevision: 0 },
        {
          assignmentId: "assignment",
          ...body,
          schema: { ...body.schema, schemaVersion: 2 },
        },
        { assignmentId: "assignment", ...body, reTriggerMode: "triage" },
      ])
        expect(
          (
            await company.callTool({
              name: "assignment_question_ask",
              arguments: arguments_,
            })
          ).isError,
        ).toBe(true);
      expect(
        (
          await company.callTool({
            name: "assignment_question_respond",
            arguments: {
              assignmentId: "assignment",
              questionId: "question",
              expectedRevision: 5,
              inputRevision: 1,
              response: { component: "web" },
              idempotencyKey: "answer-wire-1",
            },
          })
        ).isError,
      ).toBe(true);
      expect(requests).toHaveLength(before);
      const response = {
        expectedRevision: 5,
        inputRevision: 1,
        response: { component: "web" },
        idempotencyKey: "answer-wire-1",
      };

      expect(
        (
          await client.callTool({
            name: "assignment_question_respond",
            arguments: {
              assignmentId: "assignment / exact",
              questionId: "question / exact",
              ...response,
            },
          })
        ).isError,
      ).not.toBe(true);
      expect(requests.at(-1)).toEqual({
        method: "POST",
        url: "/api/v1/ext/specialist-assignments/assignment%20%2F%20exact/questions/question%20%2F%20exact/respond",
        authorization: "Bearer mai_wire_test",
        body: response,
      });
    } finally {
      await company.close();
    }
  });

  it("serves assignment context through the real company facade with exact selectors and local closed-schema refusal", async () => {
    const company = await connectClient({
      token: "mai_context_wire",
      toolset: "company",
    });

    try {
      const listed = await company.listTools();
      const context = listed.tools.find(
        (tool) => tool.name === "assignment_context_get",
      );

      expect(context?.annotations?.readOnlyHint).toBe(true);
      const result = await company.callTool({
        name: "assignment_context_get",
        arguments: { assignmentId: "assignment / exact", revision: 0 },
      });

      expect(result.isError).not.toBe(true);
      expect(requests.at(-1)).toEqual({
        method: "GET",
        url: "/api/v1/ext/specialist-assignments/assignment%20%2F%20exact/context?revision=0",
        authorization: "Bearer mai_context_wire",
        body: {},
      });
      const before = requests.length;

      for (const arguments_ of [
        { assignmentId: "assignment", revision: -1 },
        { assignmentId: "assignment", actor: { kind: "user", id: "forged" } },
        { assignmentId: "assignment", revision: "0" },
      ]) {
        const refused = await company.callTool({
          name: "assignment_context_get",
          arguments: arguments_,
        });

        expect(refused.isError).toBe(true);
      }
      expect(requests).toHaveLength(before);
    } finally {
      await closeClient(company);
    }
  });

  it("sends exact revisioned context edits through the built company facade without accepting authority fields", async () => {
    const company = await connectClient({
      token: "mai_context_write",
      toolset: "company",
    });

    try {
      const listed = await company.listTools();

      expect(
        listed.tools.find((tool) => tool.name === "assignment_context_update")
          ?.annotations?.readOnlyHint,
      ).toBe(false);
      const input = {
        assignmentId: "assignment/exact",
        expectedRevision: 0,
        expectedInputRevision: 1,
        idempotencyKey: "context-wire-write",
        updates: [
          {
            id: "open-question",
            kind: "question",
            text: "Which independent check is missing?",
            state: "open",
            references: [],
          },
        ],
      };
      const result = await company.callTool({
        name: "assignment_context_update",
        arguments: input,
      });

      expect(result.isError).not.toBe(true);
      const body = {
        expectedRevision: input.expectedRevision,
        expectedInputRevision: input.expectedInputRevision,
        idempotencyKey: input.idempotencyKey,
        updates: input.updates,
      };

      expect(requests.at(-1)).toEqual({
        method: "PATCH",
        url: "/api/v1/ext/specialist-assignments/assignment%2Fexact/context",
        authorization: "Bearer mai_context_write",
        body,
      });
      const before = requests.length;
      const refused = await company.callTool({
        name: "assignment_context_update",
        arguments: { ...input, ownerEpoch: 1 },
      });

      expect(refused.isError).toBe(true);
      expect(requests).toHaveLength(before);
    } finally {
      await company.close();
    }
  });

  it.each([true, false])(
    "forwards enqueue=%s and nullable metadata without changing their types",
    async (enqueue) => {
      const result = await client.callTool({
        name: "triage_set",
        arguments: {
          slug: "wire-project",
          taskId: "task-1",
          flowId: "aif-dev",
          runnerId: "claude-code",
          enqueue,
          priority: null,
          confidence: enqueue ? 0.92 : null,
        },
      });

      expect(result.isError).not.toBe(true);
      expect(requests.at(-1)).toEqual({
        method: "POST",
        url: "/api/v1/ext/projects/wire-project/tasks/task-1/triage",
        authorization: "Bearer mai_wire_test",
        body: {
          flowId: "aif-dev",
          runnerId: "claude-code",
          enqueue,
          priority: null,
          confidence: enqueue ? 0.92 : null,
        },
      });
    },
  );

  it("publishes and forwards a complete qualification without dropping a null revision", async () => {
    const { tools } = await client.listTools();
    const triage = tools.find((tool) => tool.name === "triage_set");
    const verdict = {
      requestKey: "b486bbac-b29a-4e1d-a384-a07a4202ad48",
      expectedInputRevision: 3,
      expectedQualificationRevision: null,
      qualification: readyQualification,
      flowId: "aif-dev",
      runnerId: "claude-code",
      baseBranch: "main",
      enqueue: false,
    };

    expect(triage?.inputSchema).toMatchObject({
      properties: {
        requestKey: { type: "string", format: "uuid" },
        expectedInputRevision: { type: "integer", minimum: 1 },
        expectedQualificationRevision: { type: ["integer", "null"] },
        qualification: {
          type: "object",
          required: [
            "schemaVersion",
            "requestType",
            "decision",
            "checks",
            "reasonCodes",
            "nextActions",
            "evidenceRefs",
          ],
        },
      },
    });
    const result = await client.callTool({
      name: "triage_set",
      arguments: { slug: "wire-project", taskId: "task-1", ...verdict },
    });

    expect(result.isError).not.toBe(true);
    expect(requests.at(-1)).toEqual({
      method: "POST",
      url: "/api/v1/ext/projects/wire-project/tasks/task-1/triage",
      authorization: "Bearer mai_wire_test",
      body: verdict,
    });
  });

  const statement = {
    context: "Review", goal: "Record documents", acceptance: ["Documents received"],
    constraints: [], outOfScope: [], links: [], openQuestions: [],
  };

  it.each(["personal-assistant", "project-integration"])("validates %s task writes against the compiled catalog before HTTP dispatch", async (toolset) => {
    const peer = await connectClient({ token: "owner", toolset });
    try {
      const { tools } = await peer.listTools();
      const validator = new AjvJsonSchemaValidator();
      const validateInput = (name: string) => {
        const tool = tools.find((entry) => entry.name === name);

        if (!tool) throw new Error(`${name} is missing from the compiled catalog`);
        return validator.getValidator(tool.inputSchema);
      };
      const task = { slug: "demo", title: "Task", prompt: "Implement" };
      const executionTarget = { kind: "agent", attachmentId: "f85ec952-b854-470d-9152-36a043a74251" };
      const before = requests.length;

      for (const name of ["task_create", "task_creation_preview"]) {
        const validate = validateInput(name);
        const missingPrompt = { slug: task.slug, title: task.title, statement };
        expect(validate({ ...task, flowId: "core:dev" }).valid).toBe(true);
        expect(validate({ ...task, executionTarget }).valid).toBe(true);
        expect(validate({ ...task, flowId: "core:dev", executionTarget }).valid).toBe(false);
        expect(validate(missingPrompt).valid).toBe(false);
        expect((await peer.callTool({ name, arguments: missingPrompt })).isError).toBe(true);
      }
      const validateUpdate = validateInput("task_update");
      const guarded = { slug: "demo", taskId: "task", expectedTargetRevision: 0 };
      expect(validateUpdate(guarded).valid).toBe(false);
      expect(validateUpdate({ ...guarded, title: "Edited" }).valid).toBe(true);
      expect(validateUpdate({ ...guarded, executionTarget }).valid).toBe(true);
      const clear = { ...guarded, title: "Edited", executionTarget: { kind: "unassigned" } };
      const mixed = { ...clear, flowId: "core:dev" };
      expect(validateUpdate(mixed).valid).toBe(false);
      expect((await peer.callTool({ name: "task_update", arguments: mixed })).isError).toBe(true);
      const conflicting = { slug: task.slug, taskId: "task", flowId: "core:dev", executionTarget: clear.executionTarget };
      expect(validateInput("triage_set")(conflicting).valid).toBe(false);
      expect((await peer.callTool({ name: "triage_set", arguments: conflicting })).isError).toBe(true);
      for (const [name, fields] of [["task_create", task], ["task_update", clear]] as const) {
        const validate = validateInput(name);
        for (const operationKey of ["short", "invalid key", "x".repeat(129)]) {
          const args = { ...fields, operationKey };

          expect(validate(args).valid).toBe(false);
          expect((await peer.callTool({ name, arguments: args })).isError).toBe(true);
        }
        expect(validate({ ...fields, operationKey: "stable:1" }).valid).toBe(true);
      }
      const attach = {
        slug: task.slug, agentId: "team:dev", installRevision: "install", enabled: true,
        impactDigest: "a".repeat(64), expectedAbsent: true, operationKey: "attach:1",
      };
      const validateAttach = validateInput("agent_attach");
      for (const toolAuthorityOverride of [
        { allowedTools: [] }, { allowedTools: ["Read"], strictEnforcement: false },
        { allowedMcpServers: [], strictEnforcement: false }, { strictEnforcement: true },
      ]) {
        const args = { ...attach, toolAuthorityOverride };

        expect(validateAttach(args).valid).toBe(false);
        expect((await peer.callTool({ name: "agent_attach", arguments: args })).isError).toBe(true);
      }
      expect(requests).toHaveLength(before);
      await peer.callTool({ name: "task_update", arguments: clear });
      expect(requests).toHaveLength(before + 1);
      expect(requests.at(-1)).toMatchObject({
        method: "PATCH", url: "/api/v1/ext/projects/demo/tasks/task",
        body: { title: clear.title, expectedTargetRevision: 0, executionTarget: clear.executionTarget },
      });
      const toolAuthorityOverride = { allowedMcpServers: [], strictEnforcement: true };
      const args = { ...attach, toolAuthorityOverride };

      expect(validateAttach(args).valid).toBe(true);
      await peer.callTool({ name: "agent_attach", arguments: args });
      expect(requests.at(-1)).toMatchObject({ method: "POST", body: { toolAuthorityOverride } });
    } finally {
      await closeClient(peer);
    }
  });

  it.each(["personal-assistant", "project-integration"])("enforces binding actions in compiled %s discovery and calls", async (toolset) => {
    const peer = await connectClient({ token: "owner", toolset });

    try {
      const { tools } = await peer.listTools();
      const validator = new AjvJsonSchemaValidator();
      const name = "agent_binding_preview";
      const preview = tools.find((tool) => tool.name === name);
      const update = tools.find((tool) => tool.name === "agent_update");

      if (!preview || !update) throw new Error("Missing agent binding tools");
      const validate = validator.getValidator(preview.inputSchema);
      const validateUpdate = validator.getValidator(update.inputSchema);
      const target = { slug: "demo", agentId: "team:dev" };
      const installRevision = "install";
      const pinned = { installRevision, linkId: "link", expectedRevision: 1, schedulesRevision: 0 };
      const attach = { installRevision, action: "attach", enabled: false };
      const change = { ...pinned, action: "update", runnerOverrideId: null };
      const detach = { ...pinned, action: "detach", clearAssignedTasks: true };
      const command = { ...target, ...pinned, operationKey: "update:1", impactDigest: "a".repeat(64) };
      const before = requests.length;

      for (const body of [
        { installRevision, action: "attach" },
        { ...attach, runnerOverrideId: null },
        { ...attach, linkId: "link" },
        { ...attach, clearAssignedTasks: false },
        { ...pinned, action: "update" },
        { ...change, clearAssignedTasks: true },
        { ...detach, enabled: false },
        { ...detach, configuration: [] },
        { ...detach, toolAuthorityOverride: null },
        ...["linkId", "expectedRevision", "schedulesRevision"].flatMap((field) =>
          [change, detach].map((input) => Object.fromEntries(Object.entries(input).filter(([key]) => key !== field))),
        ),
      ]) {
        const args = { ...target, ...body };

        expect.soft(validate(args).valid, JSON.stringify(body)).toBe(false);
        expect.soft((await peer.callTool({ name, arguments: args })).isError, JSON.stringify(body)).toBe(true);
      }
      expect.soft(validateUpdate(command).valid).toBe(false);
      expect.soft((await peer.callTool({ name: "agent_update", arguments: command })).isError).toBe(true);
      expect(requests).toHaveLength(before);
      expect(validateUpdate({ ...command, runnerOverrideId: null }).valid).toBe(true);
      for (const body of [attach, change, detach]) {
        const args = { ...target, ...body };

        expect(validate(args).valid, JSON.stringify(body)).toBe(true);
        expect((await peer.callTool({ name, arguments: args })).isError).not.toBe(true);
        expect(requests.at(-1)).toMatchObject({
          method: "POST", url: "/api/v1/ext/projects/demo/agents/team%3Adev/binding/preview", profile: toolset,
        });
        expect(requests.at(-1)?.body).toEqual(body);
      }
    } finally {
      await closeClient(peer);
    }
  });

  it("keeps statement-only creation and attach-only edits restricted to the native Librarian", async () => {
    const native = await connectClient({ token: "native", toolset: "librarian" });
    try {
      const { tools } = await native.listTools();
      const create = tools.find((tool) => tool.name === "task_create");
      const update = tools.find((tool) => tool.name === "task_update");

      if (!create) throw new Error("Native task_create is missing from the compiled catalog");
      if (!update) throw new Error("Native task_update is missing from the compiled catalog");
      const validator = new AjvJsonSchemaValidator();
      const creation = { slug: "demo", title: "Task", statement, operationKey: "create" };
      expect(validator.getValidator(create.inputSchema)(creation).valid).toBe(true);
      await native.callTool({ name: "task_create", arguments: creation });
      expect(requests.at(-1)).toMatchObject({ operationKey: "create", body: { statement, title: "Task" } });
      const validate = validator.getValidator(update.inputSchema);
      const task = { slug: "demo", taskId: "task", operationKey: "attach" };
      const selection = {
        turnId: "turn", selectionId: "selection", expectedRevision: 0,
        expectedStatementRevision: null, expectedManifestDigest: "a".repeat(64),
      };

      expect(validate({ ...task, selection }).valid).toBe(true);
      const invalid = { ...task, selection, executionTarget: { kind: "unassigned" } };
      expect(validate(invalid).valid).toBe(false);
      const before = requests.length;
      expect((await native.callTool({ name: "task_update", arguments: invalid })).isError).toBe(true);
      expect(requests).toHaveLength(before);
    } finally {
      await closeClient(native);
    }
  });

  it("advertises task_target_list and forwards structured agent routing and expectedTargetRevision over stdio", async () => {
    const { tools } = await client.listTools();
    const targetList = tools.find((tool) => tool.name === "task_target_list");
    const triage = tools.find((tool) => tool.name === "triage_set");

    expect(targetList?.inputSchema).toMatchObject({
      type: "object",
      required: ["slug"],
      properties: { slug: { type: "string", minLength: 1 } },
    });
    expect(triage?.inputSchema).toMatchObject({
      properties: {
        expectedTargetRevision: { type: "integer", minimum: 0 },
        routing: {
          oneOf: expect.arrayContaining([
            expect.objectContaining({
              required: ["targetKind", "attachmentId", "expectedLinkRevision"],
            }),
          ]),
        },
      },
    });

    const listRes = await client.callTool({
      name: "task_target_list",
      arguments: { slug: "wire-project" },
    });
    expect(listRes.isError).not.toBe(true);
    expect(requests.at(-1)).toEqual({
      method: "GET",
      url: "/api/v1/ext/projects/wire-project/task-targets",
      authorization: "Bearer mai_wire_test",
      body: {},
    });

    const structuredBody = {
      qualification: readyQualification,
      requestKey: "b486bbac-b29a-4e1d-a384-a07a4202ad49",
      expectedInputRevision: 2,
      expectedQualificationRevision: null,
      expectedTargetRevision: 0,
      routing: {
        targetKind: "agent",
        attachmentId: "11111111-1111-4111-8111-111111111111",
        expectedLinkRevision: 1,
        enqueue: false,
      },
    };
    if (!triage) throw new Error("triage_set is missing from the compiled catalog");
    const validate = new AjvJsonSchemaValidator().getValidator(triage.inputSchema);
    const target = { slug: "wire-project", taskId: "task-1" };

    for (const body of [structuredBody, { priority: null }, { flag: true }, { flowId: "bugfix", enqueue: true }]) {
      const validation = validate({ ...target, ...body });

      expect(validation.valid, validation.errorMessage).toBe(true);
    }
    for (const body of [
      { routing: structuredBody.routing },
      { expectedTargetRevision: 0, confidence: 0.2 },
      { ...structuredBody, flowId: "bugfix" },
      { ...structuredBody, flag: true },
      { ...structuredBody, qualification: { ...readyQualification, decision: "needs_review" } },
      { flag: true, enqueue: true },
    ]) {
      expect(validate({ ...target, ...body }).valid).toBe(false);
    }
    const triageRes = await client.callTool({
      name: "triage_set",
      arguments: { ...target, ...structuredBody },
    });
    expect(triageRes.isError).not.toBe(true);
    expect(requests.at(-1)).toEqual({
      method: "POST",
      url: "/api/v1/ext/projects/wire-project/tasks/task-1/triage",
      authorization: "Bearer mai_wire_test",
      body: structuredBody,
    });
  });

  it("rejects a call without credentials before reaching REST", async () => {
    const unauthenticated = await connectClient({ token: "" });
    const count = requests.length;

    try {
      const result = await unauthenticated.callTool({
        name: "task_list",
        arguments: { slug: "wire-project" },
      });

      expect(result.isError).toBe(true);
      expect(requests).toHaveLength(count);
    } finally {
      await closeClient(unauthenticated);
    }
  });

  it("preserves the complete HITL refusal body through callTool", async () => {
    const result = await client.callTool({
      name: "hitl_respond",
      arguments: {
        runId: "run-1",
        hitlRequestId: "hitl-1",
        optionId: "allow",
      },
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: "text",
        text: JSON.stringify({
          code: "CONFLICT",
          message: "already owned",
          details: { reason: "permission_resume_in_flight" },
        }),
      },
    ]);
  });

  it.each([undefined, "task"] as const)("publishes assigned continuation constraints for task asks with media owner %s", async (nativeAskOwner) => {
    const peer = await connectClient({ token: "mai_wire_test", nativeAskOwner });

    try {
      const { tools } = await peer.listTools();
      const ask = tools.find((tool) => tool.name === "ask_human");

      if (!ask) throw new Error("Missing task ask_human tool");
      const validate = new AjvJsonSchemaValidator().getValidator(ask.inputSchema);
      const base = {
        slug: "demo", taskId: "task-1", question: "Which target?",
        schema: { schemaVersion: 1, fields: [{ name: "target", type: "string", required: true }] },
      };
      const assigned = { ...base, continuationVersion: 1, requestKey: "turn-1" };

      expect(validate({ ...base, reTriggerMode: "triage" }).valid).toBe(true);
      expect(validate({ ...assigned, continuationDisposition: "record_only" }).valid).toBe(true);
      for (const invalid of [
        { ...base, continuationVersion: 1 }, { ...assigned, requestKey: "  " },
        { ...base, continuationDisposition: "resume" },
        { ...assigned, reTriggerMode: "triage" },
        { ...base, requestKey: "turn", reTriggerMode: "triage", continuationDisposition: "resume" },
        { ...base, requestKey: "turn", reTriggerMode: "triage", continuationInstruction: "Continue" },
        { ...assigned, continuationInstruction: " \t " },
      ]) expect(validate(invalid).valid).toBe(false);
    } finally {
      await closeClient(peer);
    }
  });

  it("routes Scratch questions exclusively through the scoped endpoint", async () => {
    const scratch = await connectClient({
      token: "mai_scratch_wire",
      toolset: "scratch-ask",
      askHumanVersion: "2",
    });
    const body = { requestKey: "review", question: "Which task?", schema: r1Ask };

    try {
      const { tools } = await scratch.listTools();

      expect(tools.map(({ name }) => name)).toEqual(["ask_human"]);
      expect(tools[0].inputSchema.required).toContain("requestKey");
      await scratch.callTool({ name: "ask_human", arguments: body });
      expect(requests.at(-1)).toMatchObject({
        method: "POST",
        url: "/api/v1/ext/scratch/human-asks",
        authorization: "Bearer mai_scratch_wire",
        body,
      });
    } finally {
      await closeClient(scratch);
    }
  });

  it.each([
    ["scratch-ask", "flow-node"],
    ["vault", "scratch"],
    ["flow-node", "scratch"],
    ["project-run", "scratch"],
  ])("refuses forged ask_human origin on %s/%s before REST", async (toolset, askHumanOrigin) => {
    const forged = await connectClient({
      token: "mai_invalid_origin_wire",
      toolset,
      askHumanOrigin,
      askHumanVersion: "2",
    });
    const count = requests.length;

    try {
      const { tools } = await forged.listTools();
      const result = await forged.callTool({
        name: "ask_human",
        arguments: { slug: "demo", taskId: "task-1", question: "Which task?", schema: r1Ask },
      });

      expect(requests).toHaveLength(count);
      expect(tools.map(({ name }) => name)).not.toContain("ask_human");
      expect(result).toMatchObject({
        isError: true,
        content: [{ type: "text", text: "Tool ask_human not found" }],
      });
    } finally {
      await closeClient(forged);
    }
  });

  it("preserves actionable Human-ask schema diagnostics through callTool", async () => {
    const result = await client.callTool({
      name: "ask_human",
      arguments: {
        slug: "demo",
        taskId: "task-1",
        question: "Which scope should delivery use?",
        schema: { schemaVersion: 1, fields: [] },
      },
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: "text",
        text: JSON.stringify({
          code: "CONFIG",
          message: "Use MAIster form schema, not JSON Schema",
          details: {
            reason: "human_ask_body_invalid",
            format: "form_schema_v1",
            issues: [
              { path: ["schema", "schemaVersion"], code: "invalid_value" },
            ],
          },
        }),
      },
    ]);
  });

  it("exposes project routing catalogs without directory access for project Run credentials", async () => {
    const projectRun = await connectClient({
      token: "mai_project_run_wire",
      toolset: "project-run",
    });

    try {
      const { tools } = await projectRun.listTools();
      const names = tools.map((tool) => tool.name);
      const directoryTools = [
        "project_get",
        "project_list",
        "project_members_list",
      ];

      const personalTools = [
        "run_diff", "run_changes", "run_changed_file", "run_artifacts",
        "run_artifact_text", "hitl_lookup_options", "hitl_review_preview",
        "run_media_list", "run_media_get", "hitl_media_upload_reserve", "hitl_media_upload_status",
        "activity_feed",
      ];
      const unavailableTools = [...directoryTools, ...personalTools];
      expect(names).toEqual(toolNamesForToolset(undefined).filter((name) =>
        !unavailableTools.includes(name)));

      const count = requests.length;

      for (const name of unavailableTools) {
        const refused = await projectRun.callTool({
          name,
          arguments: name === "project_list" ? {} : { slug: "work" },
        });

        expect(refused.isError).toBe(true);
      }
      expect(requests).toHaveLength(count);

      for (const [name, catalog] of [
        ["flow_list", "flows"],
        ["runner_list", "runners"],
      ]) {
        const result = await projectRun.callTool({
          name,
          arguments: { slug: "work" },
        });

        expect(result.isError).not.toBe(true);
        expect(requests.at(-1)).toMatchObject({
          method: "GET",
          url: `/api/v1/ext/projects/work/${catalog}`,
          authorization: "Bearer mai_project_run_wire",
        });
      }
    } finally {
      await closeClient(projectRun);
    }
  });

  it.each([
    { toolset: "scratch-knowledge", project: true, personal: false },
    { toolset: "scratch-personal-memory", project: false, personal: true },
    { toolset: "scratch-private-knowledge", project: true, personal: true },
    { toolset: "librarian", project: true, personal: true },
  ])("dispatches the allowed Knowledge and personal reads over $toolset", async ({ toolset, project, personal }) => {
    const token = `mai_workspace_${toolset}`;
    const connected = await connectClient({ token, toolset });
    const scenarios = [
      { name: "knowledge_folders", args: { path: "Review" }, pathname: "/api/v1/ext/knowledge/folders", query: { path: "Review" }, allowed: project },
      { name: "knowledge_connections", args: { recordId: "note-a", direction: "out", revision: 2 }, pathname: "/api/v1/ext/knowledge/note-a/connections", query: { direction: "out", revision: "2" }, allowed: project },
      { name: "knowledge_result_get", args: { runId: "run-a", revision: 3, recordId: "note-a", recordRevision: 2 }, pathname: "/api/v1/ext/knowledge/results/run-a/3", query: { recordId: "note-a", recordRevision: "2" }, allowed: project },
      { name: "personal_memory_search", args: { q: "Review" }, pathname: "/api/v1/ext/librarian/memory", query: { q: "Review" }, allowed: personal },
      { name: "personal_memory_get", args: { itemId: "page-a", revision: 3 }, pathname: "/api/v1/ext/librarian/memory/page-a", query: { revision: "3" }, allowed: personal },
    ];

    try {
      for (const { name, args, pathname, query, allowed } of scenarios) {
        const before = requests.length;
        const result = await connected.callTool({ name, arguments: args });

        if (!allowed) {
          expect(result.isError).toBe(true);
          expect(requests).toHaveLength(before);
          continue;
        }

        expect(result.isError).not.toBe(true);
        expect(requests).toHaveLength(before + 1);
        const latest = requests.at(-1);

        if (!latest?.url) throw new Error(`Missing endpoint for ${name}`);
        const url = new URL(latest.url, baseUrl);

        expect(latest).toMatchObject({ method: "GET", authorization: `Bearer ${token}` });
        expect(url.pathname).toBe(pathname);
        expect(Object.fromEntries(url.searchParams)).toMatchObject(query);
      }
    } finally {
      await closeClient(connected);
    }
  });

  it("lists and dispatches revision-bound evidence inspection for the Space Librarian", async () => {
    const space = await connectClient({
      token: "mai_space_witness",
      toolset: "space-librarian",
    });

    try {
      const listed = await space.listTools();

      expect(
        listed.tools.find(({ name }) => name === "knowledge_witness_get")
          ?.annotations?.readOnlyHint,
      ).toBe(true);
      const before = requests.length;
      const witnessId = "proof/one";
      const incomplete = await space.callTool({
        name: "knowledge_witness_get",
        arguments: { witnessId, recordId: "page-a" },
      });

      expect(incomplete.isError).toBe(true);
      expect(requests).toHaveLength(before);
      const result = await space.callTool({
        name: "knowledge_witness_get",
        arguments: { witnessId, recordId: "page-a", recordRevision: 3 },
      });

      expect(result.isError).not.toBe(true);
      expect(requests.at(-1)).toMatchObject({
        method: "GET",
        url: "/api/v1/ext/knowledge/witnesses/proof%2Fone?recordId=page-a&recordRevision=3",
        authorization: "Bearer mai_space_witness",
      });
    } finally {
      await closeClient(space);
    }
  });

  it("the bundled company facade lists the native knowledge and governed work tools and refuses unrelated operations before REST", async () => {
    const company = await connectClient({
      token: "mai_company_wire",
      toolset: "company",
    });

    try {
      const { tools } = await company.listTools();

      expect(tools.map((tool) => tool.name).sort()).toEqual(
        [
          "knowledge_search",
          "knowledge_get",
          "knowledge_folders",
          "knowledge_connections",
          "knowledge_result_get",
          "knowledge_evidence",
          "knowledge_conflicts",
          "knowledge_witness_get",
          "knowledge_proposal_get",
          "knowledge_capture_source",
          "knowledge_propose",
          "assignment_get",
          "assignment_context_get",
          "assignment_context_update",
          "assignment_question_ask",
          "stand_operation_create",
          "stand_operation_get",
          "stand_operation_logs",
          "stand_operation_observe",
          "stand_operation_dispatch",
          "stand_operation_verify",
          "run_delegate",
          "run_collect",
          "run_message",
          "run_rework",
          "specialist_assignment_work_decide",
        ].sort(),
      );
      const inspected = await company.callTool({
        name: "knowledge_get",
        arguments: { recordId: "record-1", revision: 1 },
      });

      expect(inspected.isError).not.toBe(true);
      expect(requests.at(-1)).toMatchObject({
        method: "GET",
        url: "/api/v1/ext/knowledge/record-1?revision=1",
        authorization: "Bearer mai_company_wire",
      });
      const tagPage = await company.callTool({ name: "knowledge_search", arguments: { tags: ["workflow", "task-status"] } });
      expect(tagPage.isError).not.toBe(true);
      const tags = new URL(requests.at(-1)!.url!, baseUrl).searchParams;
      expect(tags.getAll("tag")).toEqual(["workflow", "task-status"]);
      const connected = await company.callTool({ name: "knowledge_connections", arguments: { recordId: "record-1", revision: 1, direction: "out" } });
      expect(connected.isError).not.toBe(true);
      const selected = new URL(requests.at(-1)!.url!, baseUrl);
      expect(selected.pathname).toBe("/api/v1/ext/knowledge/record-1/connections");
      expect(selected.searchParams.get("direction")).toBe("out");
      const source = await company.callTool({ name: "knowledge_result_get", arguments: { runId: "run-a", revision: 3, recordId: "record-1", recordRevision: 1 } });
      expect(source.isError).not.toBe(true);
      expect(requests.at(-1)?.url).toBe("/api/v1/ext/knowledge/results/run-a/3?recordId=record-1&recordRevision=1");
      const intent = {
        expectedRevision: 2,
        inputRevision: 1,
        componentId: "api",
        action: "restart",
        idempotencyKey: "fixture-restart",
      };
      const retained = await company.callTool({
        name: "stand_operation_create",
        arguments: { assignmentId: "assignment-1", ...intent },
      });

      expect(retained.isError).not.toBe(true);
      expect(requests.at(-1)).toMatchObject({
        method: "POST",
        url: "/api/v1/ext/specialist-assignments/assignment-1/operations",
        authorization: "Bearer mai_company_wire",
        body: intent,
      });
      const count = requests.length;

      for (const name of [
        "knowledge_confirm",
        "knowledge_decide",
        "knowledge_proposals_list",
        "librarian_memory_remember",
        "agent_memory_write",
        "run_promote",
      ]) {
        const refused = await company.callTool({ name, arguments: {} });

        expect(refused.isError).toBe(true);
      }
      expect(requests).toHaveLength(count);
    } finally {
      await company.close();
    }
  });

  it("rejects an unknown tool before reaching REST", async () => {
    const count = requests.length;
    const result = await client.callTool({ name: "unknown_tool" });

    expect(result.isError).toBe(true);
    expect(requests).toHaveLength(count);
  });

  it("publishes and forwards installation paging using the opaque cursor", async () => {
    const installation = await connectClient({
      token: "mai_installation_wire",
      toolset: "installation",
      installationScopes: ["projects:read", "tasks:read", "activity:read"],
    });

    try {
      const { tools } = await installation.listTools();
      const pages = [
        { name: "project_list", selector: {}, path: "/api/v1/ext/projects" },
        {
          name: "task_list",
          selector: { slug: "work" },
          path: "/api/v1/ext/projects/work/tasks",
        },
        {
          name: "run_activity",
          selector: { runId: "run-1" },
          path: "/api/v1/ext/runs/run-1/activity",
        },
      ] as const;
      const cursor = "next+page/2=";

      for (const { name, selector, path } of pages) {
        const schema = tools.find((tool) => tool.name === name)?.inputSchema;

        expect(schema?.properties).toMatchObject({
          cursor: { type: "string" },
          limit: { maximum: 50 },
        });
        const result = await installation.callTool({
          name,
          arguments: { ...selector, cursor, limit: 2 },
        });

        expect(result.isError).not.toBe(true);
        const request = requests.at(-1);
        const url = new URL(request?.url ?? "", baseUrl);

        expect(request).toMatchObject({
          method: "GET",
          authorization: "Bearer mai_installation_wire",
        });
        expect(url.pathname).toBe(path);
        expect(Object.fromEntries(url.searchParams)).toEqual({
          cursor,
          limit: "2",
        });
      }
      const count = requests.length;
      const refused = await installation.callTool({
        name: "run_activity",
        arguments: { runId: "run-1", sinceId: "5" },
      });

      expect(refused.isError).toBe(true);
      expect(requests).toHaveLength(count);
      const ordinarySchema = (await client.listTools()).tools.find(
        (tool) => tool.name === "run_activity",
      )?.inputSchema;

      expect(ordinarySchema?.properties).toHaveProperty("sinceId");
      expect(ordinarySchema?.properties).not.toHaveProperty("cursor");
    } finally {
      await closeClient(installation);
    }
  });

  it("AV-15 exposes the vault tool and forwards only closed self-vault commands", async () => {
    const listed = await client.listTools();
    const vault = listed.tools.find(({ name }) => name === "memory");

    expect(vault?.inputSchema.oneOf).toHaveLength(8);
    const wanted = { command: "view", path: "/memories/index.md" };

    const reply = await client.callTool({ name: "memory", arguments: wanted });
    expect(reply._meta).toMatchObject({ httpStatus: 200, maisterMemoryReceipt: "proof.signature" });
    expect(reply.content).toEqual([{ type: "text", text: JSON.stringify({ kind: "note", content: "review deployment" }) }]);
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      url: "/api/v1/ext/agent/memory/commands",
      body: wanted,
    });
    const count = requests.length;
    const refused = await client.callTool({
      name: "memory",
      arguments: { ...wanted, agentId: "another:agent" },
    });

    expect(refused.isError).toBe(true);
    expect(requests).toHaveLength(count);
  });

  it("forwards hitl_respond chosenDisposition and P6/P7 agent binding fields over compiled stdio while rejecting new_attempt locally", async () => {
    const peer = await connectClient({
      token: "mai_assigned_wire",
      toolset: "personal-assistant",
    });

    try {
      const listed = await peer.listTools();
      const hitlRespondTool = listed.tools.find(
        (tool) => tool.name === "hitl_respond",
      );
      const validateHitlRespond = new AjvJsonSchemaValidator().getValidator(
        hitlRespondTool!.inputSchema,
      );

      expect(
        validateHitlRespond({
          runId: "run-assigned",
          hitlRequestId: "ask-assigned",
          chosenDisposition: "resume",
        }).valid,
      ).toBe(true);
      expect(
        validateHitlRespond({
          runId: "run-assigned",
          hitlRequestId: "ask-assigned",
          chosenDisposition: "record_only",
        }).valid,
      ).toBe(true);
      expect(
        validateHitlRespond({
          runId: "run-assigned",
          hitlRequestId: "ask-assigned",
          chosenDisposition: "new_attempt",
        }).valid,
      ).toBe(false);

      for (const chosenDisposition of ["resume", "record_only"] as const) {
        const reply = await peer.callTool({
          name: "hitl_respond",
          arguments: {
            runId: "run-assigned",
            hitlRequestId: "ask-assigned",
            response: { answers: { next: chosenDisposition } },
            chosenDisposition,
          },
        });

        expect(reply.isError).not.toBe(true);
        expect(requests.at(-1)).toMatchObject({
          method: "POST",
          url: "/api/v1/ext/runs/run-assigned/hitl/ask-assigned/respond",
          authorization: "Bearer mai_assigned_wire",
          body: {
            response: { answers: { next: chosenDisposition } },
            chosenDisposition,
          },
        });
      }

      const beforeInvalid = requests.length;
      const rejected = await peer.callTool({
        name: "hitl_respond",
        arguments: {
          runId: "run-assigned",
          hitlRequestId: "ask-assigned",
          response: { answers: { next: "restart" } },
          chosenDisposition: "new_attempt",
        },
      });

      expect(rejected.isError).toBe(true);
      expect(requests).toHaveLength(beforeInvalid);

      const p6p7Fields = {
        selectedSkillPins: [
          {
            packageName: "team",
            attachmentId: "att-1",
            packageInstallId: "inst-1",
            resolvedRevision: "rev-1",
            bundleId: "bundle-1",
            slug: "review-code",
            treeDigest: "a".repeat(64),
          },
        ],
        toolAuthorityOverride: {
          allowedTools: ["Read", "Grep"],
          strictEnforcement: true,
        },
        nativeSubagentPolicy: "forbidden",
        deliveryPolicyOverride: {
          strategy: "pull_request",
          trigger: "manual",
          targetBranch: "main",
        },
      };

      const preview = await peer.callTool({
        name: "agent_binding_preview",
        arguments: {
          slug: "demo",
          agentId: "team:dev",
          action: "update",
          installRevision: "inst-1",
          linkId: "link-1",
          expectedRevision: 2,
          schedulesRevision: 1,
          ...p6p7Fields,
        },
      });

      expect(preview.isError).not.toBe(true);
      expect(requests.at(-1)).toMatchObject({
        method: "POST",
        url: "/api/v1/ext/projects/demo/agents/team%3Adev/binding/preview",
        authorization: "Bearer mai_assigned_wire",
        body: expect.objectContaining(p6p7Fields),
      });

      const updated = await peer.callTool({
        name: "agent_update",
        arguments: {
          slug: "demo",
          agentId: "team:dev",
          installRevision: "inst-1",
          impactDigest: "d".repeat(64),
          operationKey: "agent-update-p6-p7-01",
          linkId: "link-1",
          expectedRevision: 2,
          schedulesRevision: 1,
          ...p6p7Fields,
        },
      });

      expect(updated.isError).not.toBe(true);
      expect(requests.at(-1)).toMatchObject({
        method: "PATCH",
        url: "/api/v1/ext/projects/demo/agents/team%3Adev/binding",
        authorization: "Bearer mai_assigned_wire",
        operationKey: "agent-update-p6-p7-01",
        body: expect.objectContaining(p6p7Fields),
      });
    } finally {
      await closeClient(peer);
    }
  });
});
