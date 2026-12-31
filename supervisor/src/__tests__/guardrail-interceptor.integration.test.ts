// ADR-108 (M40): end-to-end guardrail interceptor against a scripted mock ACP
// adapter. The mock drives the REAL requestPermission / sessionUpdate closures in
// createAcpConnection; we assert on the session.hook_trip events the supervisor
// buffers. Sessions run with autoApprovePermissions=true (an unattended run), so
// non-tripping permission requests auto-approve via B1 — yet guardrails still
// deny/halt, proving the interceptor runs BEFORE B1 (not bypassed by auto-approve).

import type { SessionEvent, McpServerInput } from "../types";
import type { Logger } from "pino";

import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";

import { pendingPermissions } from "../pending-permissions";
import { StartSessionRequestSchema } from "../types";

import { exerciseConversationAcp } from "./_fixtures/conversation-acp";
import {
  adoptDirectory,
  bootHost,
  cleanupRuntimeRoot,
  completePrompt,
  createBody,
  envelope,
  fenceFor,
  postJson,
  waitFor,
  type BootedHost,
} from "./_fixtures/boot-host";

const RUN_ID = "run-guard";

let booted: BootedHost | null = null;

async function boot(
  fixtureArgs: string[],
  logger?: Logger,
): Promise<BootedHost> {
  booted = await bootHost({
    fixture: "mock-acp-guardrail.mjs",
    fixtureArgs,
    logger,
  });

  return booted;
}

type SessionOpts = {
  hooksConfig?: unknown;
  readOnlySession?: boolean;
  enforcementProfile?: unknown;
  autoApprovePermissions?: boolean;
  resumeSessionId?: string;
  mcpServers?: McpServerInput[];
  // The directory adopted as the session workspace (cwd + path-guard root).
  cwd: string;
};

async function createSession(
  host: BootedHost,
  opts: SessionOpts,
): Promise<string> {
  const handle = await adoptDirectory(
    host,
    { runId: RUN_ID },
    { dir: opts.cwd },
  );
  const res = await postJson(
    `${host.url}/sessions`,
    envelope(
      "session.create",
      fenceFor(host, RUN_ID),
      createBody(handle, {
        autoApprovePermissions: opts.autoApprovePermissions ?? true,
        ...(opts.resumeSessionId
          ? { resumeSessionId: opts.resumeSessionId }
          : {}),
        ...(opts.readOnlySession ? { readOnlySession: true } : {}),
        ...(opts.mcpServers ? { mcpServers: opts.mcpServers } : {}),
        ...(opts.hooksConfig ? { hooksConfig: opts.hooksConfig } : {}),
        ...(opts.enforcementProfile
          ? { enforcementProfile: opts.enforcementProfile }
          : {}),
      }),
    ),
  );

  if (res.status !== 201) {
    throw new Error(
      `POST /sessions failed: ${res.status} ${JSON.stringify(res.body)}`,
    );
  }

  return (res.body as { sessionId: string }).sessionId;
}

async function sendPrompt(host: BootedHost, sessionId: string): Promise<void> {
  const res = await completePrompt(
    host,
    sessionId,
    envelope("session.prompt", fenceFor(host, RUN_ID), {
      stepId: "step-1",
      prompt: "go",
    }),
  );

  if (res.status !== 200) {
    throw new Error(`prompt failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
}

function hookTrips(events: SessionEvent[]) {
  return events.filter(
    (e): e is Extract<SessionEvent, { type: "session.hook_trip" }> =>
      e.type === "session.hook_trip",
  );
}

afterEach(async () => {
  if (!booted) return;
  await booted.stop();
  await cleanupRuntimeRoot(booted.runtimeRoot);
  booted = null;
});

describe("guardrail interceptor (universal supervisor seam)", () => {
  it("repetition: halts at EXACTLY max identical tool calls (overriding auto-approve)", async () => {
    const host = await boot(["--scenario", "repetition", "--count", "5"]);
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      hooksConfig: { repetition: { max: 5 } },
    });

    await sendPrompt(host, sessionId);

    const trips = hookTrips(registry.snapshotEvents(sessionId));

    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({
      rule: "repetition",
      lifecycle: "pre_tool_call",
      disposition: "halt",
    });
    // The tripping call carried a toolCall; no permission deferred leaked.
    expect(trips[0].toolCall).toBeTruthy();
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it("path_guard: denies an out-of-lane write but allows the in-lane one (deny-and-continue)", async () => {
    const host = await boot(["--scenario", "path_guard"]);
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      hooksConfig: { pathGuard: { allowedPaths: ["src/**"] } },
    });

    await sendPrompt(host, sessionId);

    const trips = hookTrips(registry.snapshotEvents(sessionId));

    // Exactly one trip: the out-of-lane write. The in-lane write passed (no trip),
    // proving the run continues after a deny.
    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({
      rule: "path_guard",
      lifecycle: "pre_tool_call",
      disposition: "deny",
    });
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it.each([
    "pending_investigation",
    "useful_investigation",
    "investigation_then_edit",
  ])(
    "no_progress: %s does not exhaust 15 before the first edit",
    async (scenario) => {
      const host = await boot(["--scenario", scenario, "--count", "20"]);
      const sessionId = await createSession(host, {
        cwd: host.runtimeRoot,
        hooksConfig: { noProgress: { maxTurns: 15 } },
      });

      await sendPrompt(host, sessionId);
      expect(hookTrips(host.registry.snapshotEvents(sessionId))).toHaveLength(
        0,
      );
    },
  );

  it("no_progress: useful read-only agent work does not require mutations", async () => {
    const host = await boot([
      "--scenario",
      "useful_investigation",
      "--count",
      "20",
    ]);
    const sessionId = await createSession(host, {
      cwd: host.runtimeRoot,
      readOnlySession: true,
      hooksConfig: { noProgress: { maxTurns: 3 } },
    });

    await sendPrompt(host, sessionId);
    expect(hookTrips(host.registry.snapshotEvents(sessionId))).toHaveLength(0);
  });

  it("no_progress: cancelling an idle session cannot disable the next prompt watchdog", async () => {
    const host = await boot(["--scenario", "no_progress", "--count", "4"]);
    const sessionId = await createSession(host, {
      cwd: host.runtimeRoot,
      hooksConfig: { noProgress: { maxTurns: 4 } },
    });
    const cancelled = await postJson(
      `${host.url}/sessions/${sessionId}/cancel`,
      envelope("session.cancel", fenceFor(host, RUN_ID)),
    );

    expect(cancelled.status).toBe(200);
    await sendPrompt(host, sessionId);
    expect(hookTrips(host.registry.snapshotEvents(sessionId))).toHaveLength(1);
  });

  it("no_progress: intentional checkpoint drain cannot replace its stop cause", async () => {
    const host = await boot(["--scenario", "checkpoint_drain"]);
    const sessionId = await createSession(host, {
      cwd: host.runtimeRoot,
      hooksConfig: { noProgress: { maxTurns: 1 } },
    });
    const prompt = completePrompt(
      host,
      sessionId,
      envelope("session.prompt", fenceFor(host, RUN_ID), {
        stepId: "step-1",
        prompt: "go",
      }),
    );

    await waitFor(
      () =>
        host.registry
          .get(sessionId)
          ?.record.noProgressState?.pending.has("checkpoint-in-flight") ===
        true,
    );
    const checkpoint = await postJson(
      `${host.url}/sessions/${sessionId}/checkpoint`,
      envelope("session.checkpoint", fenceFor(host, RUN_ID)),
    );

    expect(checkpoint.status).toBe(200);
    expect((await prompt).body).toMatchObject({
      code: "CHECKPOINT",
      details: { stopReason: "checkpoint" },
    });
    expect(hookTrips(host.registry.snapshotEvents(sessionId))).toHaveLength(0);
    expect(host.registry.snapshotEvents(sessionId)).toContainEqual(
      expect.objectContaining({
        type: "session.update",
        update: expect.objectContaining({
          toolCallId: "checkpoint-in-flight",
          status: "failed",
        }),
      }),
    );
  });

  it("no_progress: operator cancellation clears pending tools before the next prompt", async () => {
    const host = await boot(["--scenario", "cancel_then_loop", "--count", "4"]);
    const sessionId = await createSession(host, {
      cwd: host.runtimeRoot,
      hooksConfig: { noProgress: { maxTurns: 4 } },
    });
    const first = completePrompt(
      host,
      sessionId,
      envelope("session.prompt", fenceFor(host, RUN_ID), {
        stepId: "step-1",
        prompt: "go",
      }),
    );

    await waitFor(
      () =>
        host.registry
          .get(sessionId)
          ?.record.noProgressState?.pending.has("cancelled-in-flight") === true,
    );
    const cancelled = await postJson(
      `${host.url}/sessions/${sessionId}/cancel`,
      envelope("session.cancel", fenceFor(host, RUN_ID)),
    );

    expect(cancelled.status).toBe(200);
    expect((await first).status).toBe(200);
    expect(
      host.registry.get(sessionId)?.record.noProgressState?.pending.size,
    ).toBe(0);
    await sendPrompt(host, sessionId);
    const trips = hookTrips(host.registry.snapshotEvents(sessionId));

    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({
      rule: "no_progress",
      diagnostics: { countedOperations: 4, threshold: 4, progressResets: 0 },
    });
  });

  it("no_progress: halts after maxTurns idle tool-call turns", async () => {
    const host = await boot(["--scenario", "no_progress", "--count", "4"]);
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      hooksConfig: { noProgress: { maxTurns: 4 } },
    });

    await sendPrompt(host, sessionId);

    const trips = hookTrips(registry.snapshotEvents(sessionId));

    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({
      rule: "no_progress",
      lifecycle: "post_turn",
      disposition: "halt",
      toolCall: null,
      diagnostics: {
        threshold: 4,
        countedOperations: 4,
        turnsSinceProgress: 4,
        progressResets: 0,
        pendingOperations: 0,
        stopReason: "no_progress",
      },
    });
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it("no hooksConfig: the interceptor is a no-op (byte-identical to a pre-hook run)", async () => {
    const host = await boot(["--scenario", "repetition", "--count", "5"]);
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      // No hooksConfig — every call just auto-approves via B1.
    });

    await sendPrompt(host, sessionId);

    expect(hookTrips(registry.snapshotEvents(sessionId))).toHaveLength(0);
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it("repetition: trips exactly once, then short-circuits every later call (hookHalted)", async () => {
    const host = await boot(["--scenario", "repetition", "--count", "7"]);
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      hooksConfig: { repetition: { max: 5 } },
    });

    await sendPrompt(host, sessionId);

    const trips = hookTrips(registry.snapshotEvents(sessionId));

    // 7 identical calls, max 5: the 5th halts; calls 6 & 7 are cancelled inline
    // by hookHalted WITHOUT a second trip — one escalation per halt.
    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({ rule: "repetition", disposition: "halt" });
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it("halt cancels an OPEN permission deferred (no leaked deferred)", async () => {
    const host = await boot(["--scenario", "deferred_cancel", "--count", "3"]);
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      // autoApprove OFF → the write opens a real HITL deferred (no inline allow).
      autoApprovePermissions: false,
      hooksConfig: { noProgress: { maxTurns: 3 } },
    });

    // Resolves ONLY because the no_progress halt cancels the open deferred (the
    // mock awaits it); a leak would hang the prompt past the test timeout.
    await sendPrompt(host, sessionId);

    const trips = hookTrips(registry.snapshotEvents(sessionId));

    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({
      rule: "no_progress",
      disposition: "halt",
    });
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it("no_progress: a write turn resets the counter (no trip below maxTurns idle)", async () => {
    const host = await boot([
      "--scenario",
      "no_progress_reset",
      "--count",
      "4",
    ]);
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      hooksConfig: { noProgress: { maxTurns: 4 } },
    });

    await sendPrompt(host, sessionId);

    // 3 idle, one write (reset), 3 idle — never 4 consecutive idle → no halt.
    expect(hookTrips(registry.snapshotEvents(sessionId))).toHaveLength(0);
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it("path_guard: kind-only writes are each denied, WARNed once per session", async () => {
    const warns: Array<Record<string, unknown>> = [];
    const captureLogger = pino(
      { level: "warn" },
      {
        write: (s: string) =>
          warns.push(JSON.parse(s) as Record<string, unknown>),
      },
    );
    const host = await boot(
      ["--scenario", "path_guard_kindonly", "--count", "2"],
      captureLogger,
    );
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      hooksConfig: { pathGuard: { allowedPaths: ["src/**"] } },
    });

    await sendPrompt(host, sessionId);

    const trips = hookTrips(registry.snapshotEvents(sessionId));

    // Both kind-only writes are denied (deny-and-continue) ...
    expect(trips).toHaveLength(2);
    expect(trips.every((t) => t.rule === "path_guard")).toBe(true);
    // ... but the fallback WARN fires once per session, not once per call.
    const fallbackWarns = warns.filter((w) =>
      String(w.msg ?? "").includes("kind-only fallback"),
    );

    expect(fallbackWarns).toHaveLength(1);
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it("path_guard + repetition + no_progress armed: repeated identical denied writes halt EXACTLY once", async () => {
    const host = await boot([
      "--scenario",
      "path_guard_repeat",
      "--count",
      "6",
    ]);
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      hooksConfig: {
        pathGuard: { allowedPaths: ["src/**"] },
        repetition: { max: 3 },
        noProgress: { maxTurns: 15 },
      },
    });

    await sendPrompt(host, sessionId);

    const trips = hookTrips(registry.snapshotEvents(sessionId));
    const halts = trips.filter((t) => t.disposition === "halt");
    const denies = trips.filter((t) => t.rule === "path_guard");

    // Repeated out-of-lane writes (deny-and-continue) now feed the repetition
    // breaker, which halts at EXACTLY max — once, not zero (the pre-fix infinite
    // loop) and not twice. The 2 denials before it continue; calls after the
    // halt are cancelled inline (hookHalted) with no further trips.
    expect(halts).toHaveLength(1);
    expect(halts[0]).toMatchObject({ rule: "repetition", disposition: "halt" });
    expect(denies).toHaveLength(2);
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it("path_guard + no_progress only: repeated denied writes halt via the deny-branch no_progress tick", async () => {
    const host = await boot([
      "--scenario",
      "path_guard_repeat",
      "--count",
      "6",
    ]);
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      // No repetition armed → only the deny-branch no_progress tick can halt a
      // stream of denied writes (proves the tick fires independently).
      hooksConfig: {
        pathGuard: { allowedPaths: ["src/**"] },
        noProgress: { maxTurns: 4 },
      },
    });

    await sendPrompt(host, sessionId);

    const trips = hookTrips(registry.snapshotEvents(sessionId));
    const halts = trips.filter((t) => t.disposition === "halt");

    expect(halts).toHaveLength(1);
    expect(halts[0]).toMatchObject({
      rule: "no_progress",
      disposition: "halt",
      toolCall: null,
    });
    // 3 denials (maxTurns - 1) precede the no_progress halt.
    expect(trips.filter((t) => t.rule === "path_guard")).toHaveLength(3);
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });
});

describe("capability_guard interceptor (ADR-130)", () => {
  it("IT-EDGE-PAC-02 pins default permissions and refuses a tool before HITL with no raw tool event", async () => {
    const { events, aborts, pending } = await exerciseConversationAcp(
      "conversation_request",
    );

    expect(pending).toBe(0);
    expect(aborts).toHaveLength(1);
    expect(
      events.some((event) => event.type === "session.permission_request"),
    ).toBe(false);
    expect(hookTrips(events)).toMatchObject([
      { rule: "capability_guard", disposition: "halt", toolCall: null },
    ]);
    expect(JSON.stringify(events)).not.toContain("sensitive-tool-data");
    expect(JSON.stringify(events)).toContain("answer-fragment");
    expect(JSON.stringify(events)).not.toContain("sensitive-private-data");
  });

  it.each(["read", "search", "fetch", "execute", "other", "edit"])(
    "IT-EDGE-PAC-02 halts a conversation adapter executing an unarbitrated %s",
    async (kind) => {
      const { events, aborts, pending } = await exerciseConversationAcp(
        "conversation_" + kind,
      );

      expect(aborts).toHaveLength(1);
      expect(hookTrips(events)).toMatchObject([
        { rule: "capability_guard", disposition: "halt", toolCall: null },
      ]);
      expect(pending).toBe(0);
      expect(JSON.stringify(events)).not.toContain("sensitive-tool-data");
    },
  );
  it("IT-EDGE-PAC-02 refuses unprotected create and rejects extra session authority", async () => {
    const host = await boot(["--scenario", "none"]);
    const handle = await adoptDirectory(
      host,
      { runId: RUN_ID },
      { dir: host.runtimeRoot },
    );
    const runner = {
      version: 1,
      adapter: "claude",
      capabilityAgent: "claude",
      model: "claude-sonnet-4-6",
      runnerId: "claude",
      provider: { kind: "anthropic" },
      permissionPolicy: "default",
    };
    const enforcementProfile = {
      tools: { allow: [] },
      mcps: { allowServers: [] },
      enforcedClasses: ["tools", "mcps"],
      forbidNativeSubagents: true,
      escalationThreshold: 1,
    };
    const payload = createBody(handle, {
      purpose: "project_agent_conversation",
      runner,
      enforcementProfile,
      agentKind: "code_delivery",
      reapOnEndTurn: true,
    });

    expect(StartSessionRequestSchema.parse(payload)).toEqual(payload);
    for (const override of [
      { purpose: "other" },
      {
        runner: { ...runner, permissionPolicy: "dangerously_skip_permissions" },
      },
      { runner: { ...runner, env: { KEY: "untrusted" } } },
      { runner: { ...runner, model: "other" } },
      { runner: { ...runner, adapter: "codex" } },
      {
        enforcementProfile: {
          ...enforcementProfile,
          forbidNativeSubagents: false,
        },
      },
      {
        enforcementProfile: {
          ...enforcementProfile,
          tools: { allow: ["Read"] },
        },
      },
      {
        enforcementProfile: {
          ...enforcementProfile,
          mcps: { allowServers: ["maister"] },
        },
      },
      { enforcementProfile: undefined },
      { adapterLaunch: { preArgs: ["--dangerously-skip-permissions"] } },
      { autoApprovePermissions: true },
      { resumeSessionId: "prior" },
      { readOnlySession: true },
      { agentKind: "operational" },
      { hooksConfig: {} },
      { nodeAttemptId: "attempt" },
    ]) {
      expect(
        StartSessionRequestSchema.safeParse({ ...payload, ...override })
          .success,
      ).toBe(false);
    }
    const response = await postJson(
      `${host.url}/sessions`,
      envelope("session.create", fenceFor(host, RUN_ID), payload),
    );

    expect(response.status).toBe(409);
  });
  const toolsProfile = {
    tools: { allow: ["Read"] },
    enforcedClasses: ["tools"],
    escalationThreshold: 3,
  };

  it.each([undefined, "restored-native-session"])(
    "forces native permission shortcuts through the strict guard on session %s",
    async (resumeSessionId) => {
      const host = await boot(["--scenario", "native_permission_shortcut"]);
      const sessionId = await createSession(host, {
        cwd: host.runtimeRoot,
        autoApprovePermissions: true,
        enforcementProfile: toolsProfile,
        resumeSessionId,
      });

      await sendPrompt(host, sessionId);

      expect(hookTrips(host.registry.snapshotEvents(sessionId))).toMatchObject([
        {
          rule: "capability_guard",
          disposition: "deny",
          lifecycle: "pre_tool_call",
        },
      ]);
      expect(pendingPermissions.size(sessionId)).toBe(0);
    },
  );

  it.each([
    {
      origin: true,
      strict: false,
      decisions: ["allow", "allow", "reject", "reject"],
    },
    {
      origin: false,
      strict: false,
      decisions: ["allow", "reject", "reject", "reject"],
    },
    {
      origin: true,
      strict: true,
      decisions: ["allow", "cancelled", "reject", "reject"],
    },
  ])(
    "read-only native knowledge keeps source identity and strict scope: %j",
    async ({ origin, strict, decisions }) => {
      const host = await boot(["--scenario", "read_only_native_knowledge"]);
      const sessionId = await createSession(host, {
        cwd: host.runtimeRoot,
        readOnlySession: true,
        autoApprovePermissions: false,
        mcpServers: [
          {
            name: "maister",
            transport: "stdio",
            command: process.execPath,
            args: [],
            env: {
              MAISTER_PROJECT_TOKEN: "synthetic-test-token",
              MAISTER_API_BASE_URL: "http://localhost:3000",
            },
            ...(origin ? { platformOrigin: "maister_facade" as const } : {}),
          },
        ],
        ...(strict
          ? {
              enforcementProfile: {
                ...toolsProfile,
                tools: { allow: ["ToolSearch"] },
              },
            }
          : {}),
      });

      await sendPrompt(host, sessionId);

      expect(host.registry.snapshotEvents(sessionId)).toContainEqual(
        expect.objectContaining({
          type: "session.update",
          update: expect.objectContaining({
            rawOutput: { nativeDecisions: decisions },
          }),
        }),
      );
      expect(hookTrips(host.registry.snapshotEvents(sessionId))).toHaveLength(
        strict ? 1 : 0,
      );
      expect(pendingPermissions.size(sessionId)).toBe(0);
    },
  );

  it("in-profile: auto-allows inline (zero HITL) even with autoApprove OFF", async () => {
    const host = await boot(["--scenario", "capability_allow"]);
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      // autoApprove OFF → the ONLY way this in-profile call resolves without a
      // hanging HITL deferred is capability_guard's inline auto-allow.
      autoApprovePermissions: false,
      enforcementProfile: toolsProfile,
    });

    await sendPrompt(host, sessionId);

    expect(hookTrips(registry.snapshotEvents(sessionId))).toHaveLength(0);
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it("retains the actual tool identity for partial permission requests without borrowing foreign-session or completed-call metadata", async () => {
    const host = await boot(["--scenario", "capability_permission_delta"]);
    const sessionId = await createSession(host, {
      cwd: host.runtimeRoot,
      autoApprovePermissions: false,
      enforcementProfile: { ...toolsProfile, escalationThreshold: 10 },
    });
    const events: SessionEvent[] = [];
    const unsubscribe = host.registry.subscribe(sessionId, (event) => {
      if (event.type === "session.hook_trip") events.push(event);
    });

    try {
      await sendPrompt(host, sessionId);
    } finally {
      unsubscribe();
    }

    const trips = hookTrips(events);

    expect(trips.map((trip) => trip.disposition)).toEqual([
      "deny",
      "deny",
      "deny",
    ]);
    expect(
      trips.map((trip) => (trip.toolCall as { toolCallId: string }).toolCallId),
    ).toEqual(["tc-delta-foreign", "tc-delta-terminal", "tc-delta-evicted"]);
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it("out-of-profile: denies at the seam (wins over B1 auto-approve), run continues", async () => {
    const host = await boot(["--scenario", "capability_deny"]);
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      // autoApprove ON → if capability_guard did NOT run before B1, this would
      // auto-approve with no trip. The deny trip proves the before-B1 ordering.
      autoApprovePermissions: true,
      enforcementProfile: toolsProfile,
    });

    await sendPrompt(host, sessionId);

    const trips = hookTrips(registry.snapshotEvents(sessionId));

    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({
      rule: "capability_guard",
      lifecycle: "pre_tool_call",
      disposition: "deny",
    });
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it("out-of-profile MCP server: denied by the mcps allow-list", async () => {
    const host = await boot(["--scenario", "capability_deny_mcp"]);
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      enforcementProfile: {
        mcps: { allowServers: ["github"] },
        enforcedClasses: ["mcps"],
        escalationThreshold: 3,
      },
    });

    await sendPrompt(host, sessionId);

    const trips = hookTrips(registry.snapshotEvents(sessionId));

    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({
      rule: "capability_guard",
      disposition: "deny",
    });
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it("breaker: the Nth consecutive out-of-profile deny halts (once)", async () => {
    const host = await boot([
      "--scenario",
      "capability_deny_repeat",
      "--count",
      "5",
    ]);
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      enforcementProfile: toolsProfile, // escalationThreshold 3
    });

    await sendPrompt(host, sessionId);

    const trips = hookTrips(registry.snapshotEvents(sessionId));
    const halts = trips.filter((t) => t.disposition === "halt");
    const denies = trips.filter((t) => t.disposition === "deny");

    // 5 denials, threshold 3: denies 1 & 2 continue, the 3rd halts; calls 4 & 5
    // are cancelled inline by hookHalted with no further trips.
    expect(halts).toHaveLength(1);
    expect(halts[0]).toMatchObject({ rule: "capability_guard" });
    expect(denies).toHaveLength(2);
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it("D5 sentinel: a WRITE that executes without reaching the seam halts", async () => {
    const host = await boot(["--scenario", "capability_sentinel"]);
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      enforcementProfile: toolsProfile,
    });

    await sendPrompt(host, sessionId);

    const trips = hookTrips(registry.snapshotEvents(sessionId));

    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({
      rule: "capability_guard",
      disposition: "halt",
    });
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it("D5 sentinel: an ARBITRATED write (streamed pending → requestPermission → execution) does NOT halt", async () => {
    // Regression for the pending-notification false-halt: the claude adapter
    // streams the pending tool_call BEFORE requestPermission, so keying the
    // sentinel off the pending event halted every legitimate write on its first.
    const host = await boot(["--scenario", "capability_arbitrated_write"]);
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      // "Edit" is in-profile, so capability_guard auto-allows the write AND the
      // sentinel must not fire → zero trips.
      enforcementProfile: {
        tools: { allow: ["Edit"] },
        enforcedClasses: ["tools"],
        escalationThreshold: 3,
      },
    });

    await sendPrompt(host, sessionId);

    expect(hookTrips(registry.snapshotEvents(sessionId))).toHaveLength(0);
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it("anti-evasion: an ungoverned pass_through between denies does NOT reset the breaker (REQ-8)", async () => {
    const host = await boot(["--scenario", "capability_passthrough_no_reset"]);
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      // mcps-strict: a non-MCP call (WebFetch) is ungoverned → pass_through, which
      // must NOT reset capabilityDenyCount. autoApprove ON so the pass_through
      // resolves via B1 without a hanging deferred.
      autoApprovePermissions: true,
      enforcementProfile: {
        mcps: { allowServers: ["github"] },
        enforcedClasses: ["mcps"],
        escalationThreshold: 3,
      },
    });

    await sendPrompt(host, sessionId);

    const trips = hookTrips(registry.snapshotEvents(sessionId));
    const halts = trips.filter((t) => t.disposition === "halt");
    const denies = trips.filter((t) => t.disposition === "deny");

    // deny, deny, [pass_through — no reset], deny → the 3rd deny reaches threshold 3
    // and halts. If the pass_through wrongly reset the counter, the 3rd would be
    // count 1 (no halt) → 3 denies / 0 halts. Exactly one halt proves anti-evasion.
    expect(halts).toHaveLength(1);
    expect(halts[0]).toMatchObject({ rule: "capability_guard" });
    expect(denies).toHaveLength(2);
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it("no enforcementProfile: capability_guard is inert (auto-approves via B1)", async () => {
    const host = await boot(["--scenario", "capability_deny"]);
    const { registry, runtimeRoot } = host;
    const sessionId = await createSession(host, {
      cwd: runtimeRoot,
      autoApprovePermissions: true,
      // No enforcementProfile → capability_guard never runs.
    });

    await sendPrompt(host, sessionId);

    expect(hookTrips(registry.snapshotEvents(sessionId))).toHaveLength(0);
    expect(pendingPermissions.size(sessionId)).toBe(0);
  });

  it("F01: allowedToolApproval='execution_policy' requires human approval for admitted tools on supervised initial launch and resume", async () => {
    const host = await boot(["--scenario", "capability_arbitrated_write"]);
    const { registry, runtimeRoot } = host;
    const supervisedProfile = {
      tools: { allow: ["Edit"] },
      enforcedClasses: ["tools"],
      allowedToolApproval: "execution_policy",
      escalationThreshold: 3,
    };

    const runSupervisedTurn = async (resumeSessionId?: string) => {
      const sessionId = await createSession(host, {
        cwd: runtimeRoot,
        autoApprovePermissions: false,
        enforcementProfile: supervisedProfile,
        ...(resumeSessionId ? { resumeSessionId } : {}),
      });
      const promptPromise = sendPrompt(host, sessionId);

      // Must pause at a real HITL permission request rather than auto-approving!
      await waitFor(() => pendingPermissions.size(sessionId) === 1);
      const permEvents = registry
        .snapshotEvents(sessionId)
        .filter(
          (
            e,
          ): e is Extract<SessionEvent, { type: "session.permission_request" }> =>
            e.type === "session.permission_request",
        );

      expect(permEvents.length).toBeGreaterThanOrEqual(1);
      const latestPerm = permEvents.at(-1)!;
      const allowOpt = latestPerm.options.find((opt) =>
        opt.kind?.startsWith("allow"),
      );

      expect(allowOpt).toBeDefined();

      const resolveRes = await postJson(
        `${host.url}/sessions/${sessionId}/input`,
        envelope("session.input", fenceFor(host, RUN_ID), {
          kind: "permission",
          action: "select",
          requestId: latestPerm.requestId,
          optionId: allowOpt!.optionId,
        }),
      );

      expect(resolveRes.status).toBe(200);
      await promptPromise;
      expect(hookTrips(registry.snapshotEvents(sessionId))).toHaveLength(0);
      expect(pendingPermissions.size(sessionId)).toBe(0);

      return sessionId;
    };

    const initialSessionId = await runSupervisedTurn();
    await runSupervisedTurn(initialSessionId);
  });
});
