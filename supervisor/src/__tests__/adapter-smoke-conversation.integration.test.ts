import type { ChildProcess } from "node:child_process";

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { Socket } from "node:net";
import os from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { CONVERSATION_DIAGNOSTICS_HEADER } from "../../../runtime/conversation-smoke";
import {
  isolationPolicyDigest,
} from "../../../runtime/isolation-access-policy";
import { runConversationSmoke } from "../adapter-smoke";
import {
  adapterSmokeCachePath,
  readAdapterSmokeCache,
  readConversationSmokeCacheSync,
  writeAdapterSmokeCache,
} from "../adapter-smoke-cache";
import * as launcher from "../conversation-scope";
import * as guards from "../guardrail-hooks";
import { assertConversationSmokeReady } from "../http-api/diagnostics-probe";
import { isolationOwnerProof } from "../protected-isolation-pipeline";
import * as releases from "../release-manifest";
import { SupervisorDiagnosticsResponseSchema } from "../types";

import { conversationPolicy as policy, conversationRunner as runner } from "./_fixtures/conversation-runner";
import { conversationIsolationCapability } from "./_fixtures/controlled-conversation-supervisor";
import {
  bootHost,
  cleanupRuntimeRoot,
  fixtureSupervisorRelease,
} from "./_fixtures/boot-host";

// Exercise the real wire, host stores, policy, probe and cache. The controlled
// peer and simulated Linux installation cannot qualify physical isolation.
const peer = `
const io = new (require("node:net").Socket)({ fd:3, readable:true, writable:true });
const send = msg => io.write(JSON.stringify({jsonrpc:"2.0",...msg})+"\\n");
require("node:readline").createInterface({input:io}).on("line", line => {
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
  const runtimeRoot = await mkdtemp(join(os.tmpdir(), "probe-installation-"));
  const installedRelease = await fixtureSupervisorRelease(runtimeRoot);
  const host = await bootHost({
    runtimeRoot,
    installedRelease,
    verifiedIsolation: () => null,
  });
  const cachePath = adapterSmokeCachePath(host.runtimeRoot);
  const hostKey = host.hostState.hostKey;
  const request = {
    hostKey,
    storeId: host.hostState.storeId,
    buildId: installedRelease.buildId,
    runner,
    runtimeRoot: host.runtimeRoot,
    isolationPolicyDigest: isolationPolicyDigest(policy),
  };
  const probe = { runner, policy };
  const children: ChildProcess[] = [];
  const workspaces: string[] = [];
  const onRetired = vi.fn<() => void>();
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
    vi.stubEnv("MAISTER_EXECUTION_HOST_STATE_DIR", host.stateDir);
    vi.stubEnv("MAISTER_EXECUTION_HOST_KEY", hostKey);
    const release = vi
      .spyOn(releases, "readInstalledSupervisorRelease")
      .mockReturnValue(installedRelease);

    vi.stubEnv("MAISTER_ADAPTER_BINARY_CLAUDE", undefined);
    const version = vi
      .spyOn(launcher, "conversationAdapterPackageVersion")
      .mockReturnValue("0.109.1");
    const runtime = vi
      .spyOn(launcher, "conversationRuntime")
      .mockReturnValue({
        parent: "/sys/fs/cgroup/maister/workloads",
        adapter: "/run/maister/node_modules/claude-agent-acp/dist/lib.js",
        modules: "/run/maister/node_modules",
        executable: "/run/maister/node_modules/claude-agent-sdk/claude",
        node: process.execPath,
      });
    const platform = vi.spyOn(os, "platform").mockReturnValue("linux");

    vi.spyOn(launcher, "conversationIsolationCapability").mockImplementation(
      (identity, build) => conversationIsolationCapability(identity, build),
    );
    const launch = vi
      .spyOn(launcher, "startConversationScope")
      .mockImplementation(async ({ owner, isCurrent }) => {
        const child = spawn(
          process.execPath,
          ["-e", peer, escape ? "escape" : "clean"],
          { env: {}, stdio: ["ignore", "ignore", "pipe", "pipe"] },
        );

        children.push(child);
        const io = child.stdio[3];
        const { lifecycle, reservation, workspace } = owner;

        if (
          !child.pid ||
          !lifecycle ||
          !(io instanceof Socket) ||
          !(child.stderr instanceof Socket)
        )
          throw new Error("Missing fixture process or durable lifecycle");
        workspaces.push(workspace.realPath);
        const scope = {
          reservation,
          workerPid: child.pid,
          registration: {
            ...isolationOwnerProof(reservation),
            witness: {
              driver: "linux_bwrap" as const,
              scopeKey: String(child.pid),
              namespaceId: randomUUID(),
            },
          },
        };

        await owner.registerScope(scope);
        await owner.assertCurrent();
        if (!isCurrent() || owner.target.storeId === host.hostState.storeId)
          throw new Error("Probe must use a private registered store");
        const exited = once(child, "exit");

        return {
          io,
          stderr: child.stderr,
          registration: scope,
          stop() {
            lifecycle.requestRetirement();
            io.end();
          },
          async waitForRetirement() {
            const [code] = await exited;

            if (code !== 0) throw new Error("ACP fixture failed");
            const terminal = { exitCode: 0, signal: null } as const;

            lifecycle.recordVerifiedRetirement({
              scope,
              terminal,
              authorizationSent: true,
            });

            return terminal;
          },
          async dispose() {
            io.destroy();
            onRetired();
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
    expect(workspaces).toHaveLength(1);
    await expect(stat(workspaces[0])).rejects.toMatchObject({ code: "ENOENT" });
    expect(host.hostState.hasUnretiredIsolationScopes()).toBe(false);
    expect(readConversationSmokeCacheSync(cachePath, request)).toEqual(
      evidence,
    );
    expect(
      readConversationSmokeCacheSync(cachePath, {
        ...request,
        buildId: "replacement",
      }),
    ).toBeNull();
    await writeAdapterSmokeCache(cachePath, [
      { adapter: "claude", status: "ok", runnerProfileDigest: "a".repeat(64) },
      { adapter: "claude", status: "ok", steering: { supported: true } },
    ]);
    const legacy = await readAdapterSmokeCache(cachePath);

    expect(legacy.error).toBeNull();
    expect(await readFile(cachePath, "utf8")).not.toContain(hostKey);
    expect((await diagnostics("1"))?.conversationV1).toEqual(evidence);
    // A host without verifiedIsolation configured must not attach conversationV1
    // diagnostics even when installedRelease and a valid smoke cache exist.
    const unverifiedHost = await bootHost({
      runtimeRoot,
      stateDir: host.stateDir,
      hostState: host.hostState,
      installedRelease,
    });

    try {
      const unverifiedRes = await fetch(unverifiedHost.url + "/diagnostics", {
        headers: { [CONVERSATION_DIAGNOSTICS_HEADER]: "1" },
      });

      expect(unverifiedRes.status).toBe(200);
      const unverifiedBody = SupervisorDiagnosticsResponseSchema.parse(
        await unverifiedRes.json(),
      );

      expect(
        unverifiedBody.adapters.find((adapter) => adapter.id === "claude")
          ?.smoke.conversationV1,
      ).toBeUndefined();
    } finally {
      await unverifiedHost.stop();
    }
    for (const invalid of [undefined, "2", "1, 1"]) {
      const old = await diagnostics(invalid);

      expect(old).not.toHaveProperty("conversationV1");
      expect(old?.steering.supported).toBe(true);
    }
    await expect(
      assertConversationSmokeReady(request),
    ).resolves.toBeUndefined();
    for (const mismatch of [
      { buildId: "updated-release" },
      { storeId: randomUUID() },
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
    runtime.mockImplementationOnce(() => {
      throw new Error("bwrap missing");
    });
    expect((await diagnostics("1"))?.conversationV1).toBeUndefined();
    runtime.mockImplementationOnce(() => {
      throw new Error("bwrap missing");
    });
    await expect(assertConversationSmokeReady(request)).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
    });

    escape = true;
    expect(
      (await runConversationSmoke(cachePath, async () => probe)).status,
    ).toBe("error");
    expect((await diagnostics("1"))?.conversationV1?.status).toBe("error");
    await expect(assertConversationSmokeReady(request)).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
    });
    expect(launch).toHaveBeenCalledTimes(2);
    const broken = vi
      .spyOn(guards, "denyConversationPermission")
      .mockImplementationOnce(() => ({ outcome: { outcome: "cancelled" } }));

    expect(
      (await runConversationSmoke(cachePath, async () => probe)).status,
    ).toBe("error");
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

    // Neither generation may reuse an in-flight proof across an upgrade.
    escape = false;
    onRetired.mockImplementationOnce(() => {
      release.mockReturnValue({ ...installedRelease, buildId: "new-build" });
    });
    await expect(
      runConversationSmoke(cachePath, async () => probe),
    ).rejects.toThrow("Conversation probe installation changed");
    expect(onRetired).toHaveBeenCalledTimes(3);
    expect(readConversationSmokeCacheSync(cachePath, request)).toBeNull();
    expect(
      readConversationSmokeCacheSync(cachePath, {
        ...request,
        buildId: "new-build",
      }),
    ).toBeNull();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const child of children) if (child.exitCode === null) child.kill();
    await host.stop();
    await cleanupRuntimeRoot(runtimeRoot);
  }
}, 30000);
