import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";

import {
  dispatchTool,
  isToolInToolset,
  toolNamesForToolset,
  toolSpecForToolset,
} from "@/tools";

// ADR-186 (T1.6): the librarian's discovery/read tools, the operation key a
// librarian sends as `Idempotency-Key`, and the `librarian` toolset listing.

const BASE_URL = "http://localhost:3000";
const ctx = {
  transport: "http" as const,
  inboundAuthorization: "Bearer mai_x",
};

let fetchSpy: MockInstance<typeof fetch>;

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch") as unknown as MockInstance<
    typeof fetch
  >;
  fetchSpy.mockImplementation(
    async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

function call(): { url: string; init: RequestInit } {
  const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];

  return { url, init };
}

describe("CT-LAU-06 librarian discovery tools route to the visibility-scoped ext reads", () => {
  it.each([
    ["project_list", {}, "GET", "/api/v1/ext/projects"],
    [
      "project_get",
      { slug: "alpha" },
      "GET",
      "/api/v1/ext/projects/alpha/directory",
    ],
    [
      "task_search",
      { q: "invoice pay", cursor: "c1" },
      "GET",
      "/api/v1/ext/tasks/search?q=invoice+pay&cursor=c1",
    ],
    ["work_list", {}, "GET", "/api/v1/ext/work"],
    [
      "decisions_list",
      {},
      "GET",
      "/api/v1/ext/decisions?operationalGrouping=agent",
    ],
    [
      "clarification_list",
      { slug: "alpha", taskId: "task-1" },
      "GET",
      "/api/v1/ext/projects/alpha/tasks/task-1/clarifications",
    ],
    [
      "project_members_list",
      { slug: "alpha" },
      "GET",
      "/api/v1/ext/projects/alpha/members",
    ],
    [
      "activity_feed",
      { projectId: "p1", kind: "created", limit: 20 },
      "GET",
      "/api/v1/ext/activity/feed?projectId=p1&kind=created&limit=20",
    ],
  ])("%s → %s %s", async (name, args, method, path) => {
    await dispatchTool({ name, args, ctx, baseUrl: BASE_URL });

    const { url, init } = call();

    expect(init.method).toBe(method);
    expect(url).toBe(`${BASE_URL}${path}`);
  });

  it("forwards operationKey as the Idempotency-Key header and never in the body", async () => {
    await dispatchTool({
      name: "task_create",
      args: {
        slug: "alpha",
        title: "T",
        prompt: "P",
        operationKey: "turn-1:create:1",
      },
      ctx,
      baseUrl: BASE_URL,
    });

    const { init } = call();
    const headers = init.headers as Record<string, string>;

    expect(headers["Idempotency-Key"]).toBe("turn-1:create:1");
    expect(JSON.parse(init.body as string)).toEqual({
      title: "T",
      prompt: "P",
    });
  });

  it("sends no Idempotency-Key when no operationKey is given", async () => {
    await dispatchTool({
      name: "task_create",
      args: { slug: "alpha", title: "T", prompt: "P" },
      ctx,
      baseUrl: BASE_URL,
    });

    const headers = call().init.headers as Record<string, string>;

    expect(headers).not.toHaveProperty("Idempotency-Key");
  });

  it("refuses an email before dispatch and points to the project member ID", async () => {
    const result = await dispatchTool({
      name: "clarification_request",
      args: {
        slug: "alpha",
        taskId: "task-1",
        recipientUserId: "member@example.invalid",
        question: "Which region?",
        reason: "The target is ambiguous",
        answerFormat: "text",
        blocking: true,
        operationKey: "turn-1:clarification:1",
      },
      toolset: "librarian",
      ctx,
      baseUrl: BASE_URL,
    });

    expect(result).toMatchObject({
      isError: true,
      status: 422,
      code: "CONFIG",
      message: expect.stringContaining("project_members_list"),
    });
    expect(JSON.stringify(result)).not.toContain("member@example.invalid");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(
      toolSpecForToolset("clarification_request", "librarian").inputSchema
        .properties?.recipientUserId,
    ).toMatchObject({
      format: "uuid",
      description: expect.stringContaining("project_members_list"),
    });
  });

  it("routes clarification requests and cancellations with operation keys", async () => {
    await dispatchTool({
      name: "clarification_request",
      args: {
        slug: "alpha",
        taskId: "task-1",
        recipientUserId: "55555555-1234-4444-8222-123456789abc",
        question: "Which region?",
        reason: "The target is ambiguous",
        answerFormat: "text",
        blocking: true,
        operationKey: "turn-1:clarification:1",
      },
      ctx,
      baseUrl: BASE_URL,
    });
    expect(call()).toMatchObject({
      url: `${BASE_URL}/api/v1/ext/projects/alpha/tasks/task-1/clarifications`,
      init: { method: "POST" },
    });
    expect(
      (call().init.headers as Record<string, string>)["Idempotency-Key"],
    ).toBe("turn-1:clarification:1");
    expect(JSON.parse(call().init.body as string)).toEqual({
      recipientUserId: "55555555-1234-4444-8222-123456789abc",
      question: "Which region?",
      reason: "The target is ambiguous",
      answerFormat: "text",
      blocking: true,
    });

    fetchSpy.mockClear();
    await dispatchTool({
      name: "clarification_cancel",
      args: {
        slug: "alpha",
        taskId: "task-1",
        clarificationId: "clarification-1",
        operationKey: "turn-1:cancel:1",
      },
      ctx,
      baseUrl: BASE_URL,
    });
    expect(call()).toMatchObject({
      url: `${BASE_URL}/api/v1/ext/projects/alpha/tasks/task-1/clarifications/clarification-1`,
      init: { method: "DELETE" },
    });
    expect(
      (call().init.headers as Record<string, string>)["Idempotency-Key"],
    ).toBe("turn-1:cancel:1");
  });

  it("routes memory writes, history search, and memory suggestions", async () => {
    await dispatchTool({
      name: "librarian_memory_remember",
      args: {
        kind: "preference",
        content: "Prefer short updates",
        scope: "global",
        operationKey: "turn-1:memory:1",
      },
      ctx,
      baseUrl: BASE_URL,
    });
    expect(call().url).toBe(`${BASE_URL}/api/v1/ext/librarian/memory`);
    expect(call().init.method).toBe("POST");
    expect(
      (call().init.headers as Record<string, string>)["Idempotency-Key"],
    ).toBe("turn-1:memory:1");
    expect(JSON.parse(call().init.body as string)).toEqual({
      kind: "preference",
      content: "Prefer short updates",
      scope: "global",
    });

    fetchSpy.mockClear();
    await dispatchTool({
      name: "librarian_history_search",
      args: { q: "invoice status" },
      ctx,
      baseUrl: BASE_URL,
    });
    expect(call()).toMatchObject({
      url: `${BASE_URL}/api/v1/ext/librarian/history/search?q=invoice%20status`,
      init: { method: "GET" },
    });

    fetchSpy.mockClear();
    await dispatchTool({
      name: "librarian_card_propose",
      args: {
        action: "memory_suggest",
        memory: {
          kind: "preference",
          content: "Prefer short updates",
          scope: "global",
        },
        operationKey: "turn-1:card:1",
      },
      ctx,
      baseUrl: BASE_URL,
    });
    expect(call().url).toBe(`${BASE_URL}/api/v1/ext/librarian/cards`);
    expect(JSON.parse(call().init.body as string)).toEqual({
      action: "memory_suggest",
      memory: {
        kind: "preference",
        content: "Prefer short updates",
        scope: "global",
      },
    });
  });
});

describe("CT-LAU-06 the librarian toolset lists only librarian-permitted tools", () => {
  it("requires a native statement and operation key without advertising external sources", async () => {
    const create = toolSpecForToolset("task_create", "librarian").inputSchema;
    const update = toolSpecForToolset("task_update", "librarian").inputSchema;

    expect(create.required).toEqual([
      "slug",
      "title",
      "statement",
      "operationKey",
    ]);
    expect(create.properties).not.toHaveProperty("source");
    expect(create.properties?.statement).toMatchObject({
      additionalProperties: false,
    });
    expect(update.required).toEqual(["slug", "taskId", "operationKey"]);
    expect(
      toolSpecForToolset("task_create", undefined).inputSchema.properties,
    ).toHaveProperty("source");
    const statement = {
      context: "Review",
      goal: "Record documents",
      acceptance: ["Invoice attached"],
      constraints: [],
      outOfScope: [],
      links: [],
      openQuestions: [],
    };
    const request = {
      name: "task_create",
      toolset: "librarian",
      ctx,
      baseUrl: BASE_URL,
    };
    const args = {
      slug: "billing",
      title: "Record",
      statement,
      operationKey: "l12-create",
    };

    for (const [patch, field] of [
      [{ operationKey: " " }, "operationKey"],
      [{ statement: undefined }, "statement"],
      [
        { statement: { ...statement, acceptance: "private content" } },
        "statement",
      ],
      [{ source: { kind: "tracker" } }, "source"],
    ] as const) {
      const result = await dispatchTool({
        ...request,
        args: { ...args, ...patch },
      });

      expect(result).toMatchObject({
        isError: true,
        status: 422,
        code: "CONFIG",
        message: expect.stringContaining(field),
      });
      expect(JSON.stringify(result)).not.toContain("private content");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    await dispatchTool({ ...request, args });
    expect(call().init.headers).toMatchObject({
      "Idempotency-Key": args.operationKey,
    });
    expect(JSON.parse(call().init.body as string)).toEqual({
      title: args.title,
      statement,
    });
  });

  it("IT-LTA-01 keeps the opaque file receipt native, including an attach-only update",async()=>{
    for(const name of ["task_create","task_update"]) {
      expect(toolSpecForToolset(name,"librarian").inputSchema.properties).toHaveProperty("selection");
      for(const profile of [undefined,"personal-assistant","project-integration"])
        expect(toolSpecForToolset(name,profile).inputSchema.properties).not.toHaveProperty("selection");
    }
    const selection={selectionId:"selection",turnId:"turn",expectedRevision:0,expectedStatementRevision:null,expectedManifestDigest:"a".repeat(64)};
    const request={name:"task_update",args:{slug:"billing",taskId:"42",operationKey:"task-key",selection},ctx,baseUrl:BASE_URL};
    await dispatchTool({...request,toolset:"librarian"});
    expect(JSON.parse(call().init.body as string)).toEqual({selection});
    fetchSpy.mockClear();
    expect(await dispatchTool({...request,toolset:"personal-assistant"})).toMatchObject({isError:true,status:422});
    expect(await dispatchTool({...request,name:"task_statement_accept",toolset:"librarian"})).toMatchObject({isError:true,status:422});
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("offers discovery and work-cycle tools but no human-only or coordinator tool", () => {
    const names = toolNamesForToolset("librarian");

    for (const offered of [
      "ask_human",
      "task_search",
      "task_create",
      "run_launch",
      "clarification_request",
      "clarification_cancel",
      "clarification_list",
      "project_members_list",
      "librarian_memory_remember",
      "librarian_history_search",
    ]) {
      expect(names).toContain(offered);
    }
    for (const withheld of [
      "hitl_respond",
      "run_promote",
      "run_discard",
      "run_delegate",
      "run_collect",
      "run_cancel",
      "run_rework",
      "task_complete",
      "triage_set",
      "agent_memory_write",
    ]) {
      expect(names).not.toContain(withheld);
      expect(isToolInToolset(withheld, "librarian")).toBe(false);
    }
  });

  it("keeps every registered tool when no toolset is named", () => {
    expect(toolNamesForToolset(undefined)).toContain("hitl_respond");
    expect(toolNamesForToolset(undefined)).not.toContain("run_attachment_publish");
    expect(toolNamesForToolset("product-artifact")).not.toContain("run_attachment_publish");
    expect(toolNamesForToolset("product-artifact", [], undefined, "1")).toContain("run_attachment_publish");
    expect(toolNamesForToolset("product-flow", [], undefined, "1")).toContain("run_attachment_publish");
    expect(isToolInToolset("hitl_respond", undefined)).toBe(true);
  });
});

describe("IT-ASK-01 owner-scoped questions", () => {
  it("exposes the node question beside the vault tools only with the bound origin", async () => {
    expect(isToolInToolset("ask_human", "vault")).toBe(false);
    expect(isToolInToolset("ask_human", "vault", [], "flow-node")).toBe(true);
    const args = {
      requestKey: "choice",
      question: "Which?",
      schema: { schemaVersion: 1, fields: [] },
    };

    await dispatchTool({
      name: "ask_human",
      args,
      toolset: "vault",
      askHumanOrigin: "flow-node",
      ctx,
      baseUrl: BASE_URL,
    });
    expect(call().url).toBe(BASE_URL + "/api/v1/ext/flow-node/human-asks");
    expect(JSON.parse(String(call().init.body))).toEqual(args);
  });

  it("advertises v2 for qualified Flow and Librarian owners and preserves their v1 defaults", async () => {
    const origin = "flow-node";
    const v1 = toolSpecForToolset("ask_human", origin);
    const qualified = toolSpecForToolset("ask_human", origin, undefined, "2");

    expect(qualified.description).toContain("Version 2");
    expect(qualified.inputSchema).not.toEqual(v1.inputSchema);
    const librarianV1 = toolSpecForToolset("ask_human", "librarian");
    const librarianV2 = toolSpecForToolset("ask_human", "librarian", undefined, "2");
    expect(librarianV1.description).toContain("Structured Ask v1");
    expect(librarianV2.description).toContain("Version 2");
    expect(librarianV2.inputSchema).not.toEqual(librarianV1.inputSchema);
    const body = {
      requestKey: "layout",
      question: "Approve?",
      schema: { kind: "structured_ask", version: 2, sections: [{
        title: "Layout", questions: [{ id: "approve", type: "boolean", required: true, label: "Approve?" }],
      }] },
    };
    await dispatchTool({ name: "ask_human", args: body, toolset: origin, askHumanVersion: "2", ctx, baseUrl: BASE_URL });
    expect(call().url).toBe(BASE_URL + "/api/v1/ext/flow-node/human-asks");
    expect(JSON.parse(String(call().init.body))).toEqual(body);
  });

  it.each(["librarian", "flow-node"] as const)(
    "routes %s to its credential-owned question",
    async (toolset) => {
      const body = {
        requestKey: "pick-journey",
        question: "Which journey?",
        schema: {
          schemaVersion: 1,
          fields: [{ name: "journey", type: "string" }],
        },
      };
      const spec = toolSpecForToolset("ask_human", toolset);

      expect(spec.inputSchema.required).toEqual(
        expect.arrayContaining(["question", "schema", "requestKey"]),
      );
      expect(spec.inputSchema.properties).not.toHaveProperty("taskId");
      await dispatchTool({
        name: "ask_human",
        args: body,
        toolset,
        ctx,
        baseUrl: BASE_URL,
      });
      expect(call().url).toBe(
        BASE_URL + "/api/v1/ext/" + toolset + "/human-asks",
      );
      expect(JSON.parse(String(call().init.body))).toEqual(body);
    },
  );
});
