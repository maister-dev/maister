import type { ChildProcessWithoutNullStreams } from "node:child_process";

import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";

import { expect, it, vi } from "vitest";

import { CONVERSATION_DIAGNOSTICS_HEADER } from "../../../runtime/conversation-smoke";
import {
  isolationPolicyDigest,
  parseEffectiveIsolationPolicy,
} from "../../../runtime/isolation-access-policy";
import { runConversationSmoke } from "../adapter-smoke";
import {
  adapterSmokeCachePath,
  readAdapterSmokeCache,
  writeAdapterSmokeCache,
} from "../adapter-smoke-cache";
import * as scope from "../adapter-smoke-conversation-host";
import * as launcher from "../conversation-scope";
import * as guards from "../guardrail-hooks";
import { assertConversationSmokeReady } from "../http-api/diagnostics-probe";
import { SupervisorDiagnosticsResponseSchema } from "../types";

import { bootHost } from "./_fixtures/boot-host";

const runner = {
  version: 1,
  runnerId: "claude-probe",
  adapter: "claude",
  capabilityAgent: "claude",
  provider: { kind: "anthropic" },
  model: "controlled",
  permissionPolicy: "default",
} as const;
const policy = parseEffectiveIsolationPolicy({
  version: 1,
  workspace: "none",
  network: "allowlist",
  destinationIds: ["anthropic-api"],
  serviceIds: [],
  toolIds: [],
  mcpIds: [],
  readOnlyRootIds: [],
  writableRootIds: [],
  hardLimits: [],
  limits: {
    timeoutMs: 60000,
    memoryBytes: 1073741824,
    processes: 128,
    cpuMillicores: 1000,
  },
});

// Offline ACP peer. Exercise the real wire, policy, probe and cache. Only the
// Linux scope launcher is substituted here, so this cannot qualify isolation.
const peer = `
const send = msg => process.stdout.write(JSON.stringify({jsonrpc:"2.0",...msg})+"\\n");
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => send({id, result});
  if (method === "initialize") reply({ protocolVersion:1, agentCapabilities:{} });
  if (method === "session/new") {
    const options = params._meta.claudeCode.options;
    if (options.permissionMode !== "default" || options.allowDangerouslySkipPermissions !== false ||
      options.tools.length || options.persistSession || !options.strictMcpConfig || params.mcpServers.length ||
      options.model !== "controlled" || !options.disallowedTools.includes("Agent")) process.exit(42);
    reply({sessionId:"offline", modes:{currentModeId:"default", availableModes:[{id:"default",name:"default"}]}});
  }
  if (method === "session/set_config_option") reply({configOptions:[{type:"select",category:"mode",id:"mode",name:"Mode",currentValue:"default",options:[{value:"default",name:"Default"}]}]});
  if (method === "session/prompt") {
    const update = process.argv[1] === "escape" ?
      {sessionUpdate:"tool_call", toolCallId:"read", title:"Read", kind:"read", status:"completed"} :
      {sessionUpdate:"agent_message_chunk",content:{type:"text",text:"MAISTER_RUNNER_READY"}};
    send({method:"session/update",params:{sessionId:"offline", update}});
    reply({ stopReason:"end_turn" });
  }
});
`;

it("IT-EDGE-PAC-02 negotiates only the latest isolated ACP proof across independent cache writes", async () => {
  const host = await bootHost();
  const cachePath = adapterSmokeCachePath(host.runtimeRoot);
  const hostKey = host.hostState.hostKey;
  const request = {
    hostKey,
    runner,
    runtimeRoot: host.runtimeRoot,
    isolationPolicyDigest: isolationPolicyDigest(policy),
  };
  const probe = { hostKey, runner, cachePath, policy };
  const children: ChildProcessWithoutNullStreams[] = [];
  let escape = false;

  async function diagnostics(header?: string) {
    const response = await fetch(host.url + "/diagnostics", {
      headers: header ? { [CONVERSATION_DIAGNOSTICS_HEADER]: header } : {},
    });
    expect(response.status).toBe(200);
    const result = SupervisorDiagnosticsResponseSchema.parse(
      await response.json(),
    );
    return result.adapters.find((adapter) => adapter.id === "claude")?.smoke;
  }

  try {
    vi.stubEnv("MAISTER_ADAPTER_BINARY_CLAUDE", undefined);
    const version = vi.spyOn(launcher, "conversationAdapterPackageVersion").mockReturnValue("0.109.1");
    const platform = vi.spyOn(os, "platform").mockReturnValue("linux");
    const launch = vi
      .spyOn(scope, "launchConversationProbe")
      .mockImplementation(async () => {
        const child = spawn(
          process.execPath,
          ["-e", peer, escape ? "escape" : "clean"],
          { env: {} },
        );
        children.push(child);
        return {
          cwd: "/workspace",
          input: child.stdin,
          output: child.stdout,
          async retire() {
            const done = new Promise((resolve) => child.once("close", resolve));
            child.stdin.end();
            await done;
          },
        };
      });

    await expect(assertConversationSmokeReady(request)).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
    });
    const evidence = await runConversationSmoke(cachePath, async () => probe);
    expect(evidence).toMatchObject({
      status: "ok",
      hostKey,
      adapterVersion: "0.109.1",
      toolsDenied: true,
      mcpDenied: true,
      nativeSubagentsDenied: true,
    });
    await writeAdapterSmokeCache(cachePath, [
      { adapter: "claude", status: "ok", runnerProfileDigest: "a".repeat(64) },
      { adapter: "claude", status: "ok", steering: { supported: true } },
    ]);
    const legacy = await readAdapterSmokeCache(cachePath);
    expect(legacy.error).toBeNull();
    expect(await readFile(cachePath, "utf8")).not.toContain(hostKey);
    expect((await diagnostics("1"))?.conversationV1).toEqual(evidence);
    for (const invalid of [undefined, "2", "1, 1"]) {
      const old = await diagnostics(invalid);
      expect(old).not.toHaveProperty("conversationV1");
      expect(old?.steering.supported).toBe(true);
    }
    await expect(
      assertConversationSmokeReady(request),
    ).resolves.toBeUndefined();
    for (const mismatch of [
      { hostKey: "other_host" },
      { runner: { ...runner, model: "changed" } },
      {
        runner: {
          ...runner,
          permissionPolicy: "dangerously_skip_permissions" as const,
        },
      },
      { isolationPolicyDigest: "b".repeat(64) },
    ]) {
      await expect(
        assertConversationSmokeReady({ ...request, ...mismatch }),
      ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
    }
    platform.mockReturnValue("darwin");
    expect((await diagnostics("1"))?.conversationV1).toBeUndefined();
    platform.mockReturnValue("linux");
    version.mockReturnValue("0.109.2");
    expect((await diagnostics("1"))?.conversationV1).toBeUndefined();
    version.mockReturnValue("0.109.1");

    escape = true;
    expect(
      (await runConversationSmoke(cachePath, async () => probe)).status,
    ).toBe("error");
    expect((await diagnostics("1"))?.conversationV1?.status).toBe("error");
    await expect(assertConversationSmokeReady(request)).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
    });
    expect(launch).toHaveBeenCalledTimes(2);
    const broken = vi.spyOn(guards, "denyConversationPermission").mockImplementationOnce(
      () => ({ outcome: { outcome: "cancelled" } }),
    );
    expect((await runConversationSmoke(cachePath, async () => probe)).status).toBe("error");
    expect(launch).toHaveBeenCalledTimes(2);
    broken.mockRestore();
    await expect(
      runConversationSmoke(cachePath, async () => ({
        ...probe,
        runner: { ...runner, permissionPolicy: "dangerously_skip_permissions" },
      })),
    ).rejects.toThrow();
    expect(launch).toHaveBeenCalledTimes(2);
    expect((await diagnostics("1"))?.conversationV1).toBeUndefined();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const child of children) if (child.exitCode === null) child.kill();
    await host.stop();
  }
}, 30000);
