import { afterEach, describe, expect, it } from "vitest";

import {
  bootHost,
  cleanupRuntimeRoot,
  type BootedHost,
} from "./_fixtures/boot-host";

let host: BootedHost | undefined;

afterEach(async () => {
  await host?.stop();
  if (host) await cleanupRuntimeRoot(host.runtimeRoot);
  host = undefined;
});

describe("Stage B capability discovery", () => {
  it("keeps health v1 stable and advertises the durable event transport independently", async () => {
    host = await bootHost();
    const health = await fetch(`${host.url}/health`);
    const capabilities = await fetch(`${host.url}/capabilities`);

    expect(
      ((await health.json()) as { host: { protocolVersion: number } }).host
        .protocolVersion,
    ).toBe(1);
    expect(await capabilities.json()).toEqual({
      dataPlaneVersion: "execution-host-data-plane.v1",
      eventStream: true,
      asyncPrompt: true,
      runtimeObjects: true,
      limits: {
        maxEventBytes: 1_048_576,
        maxObjectBytes: 26_214_400,
        maxReplayBatch: 500,
      },
    });
  });

  it("IT-EDGE-SID-01 malformed MAISTER_STRUCTURED_ASK_FILE_RUNNERS degrades fail-closed without HTTP 500", async () => {
    const prior = process.env.MAISTER_STRUCTURED_ASK_FILE_RUNNERS;

    process.env.MAISTER_STRUCTURED_ASK_FILE_RUNNERS = "invalid-runner-format";
    try {
      host = await bootHost();
      const res = await fetch(`${host.url}/capabilities`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;

      expect(body.structuredAskMediaVersion).toBeUndefined();
      expect(body.structuredAskFileRunners).toBeUndefined();
    } finally {
      if (prior === undefined)
        delete process.env.MAISTER_STRUCTURED_ASK_FILE_RUNNERS;
      else process.env.MAISTER_STRUCTURED_ASK_FILE_RUNNERS = prior;
    }
  });

  it("IT-SID-01 GET /capabilities correlates hostKey and bootId with /health and reflects set/clear/re-set env", async () => {
    const prior = process.env.MAISTER_STRUCTURED_ASK_FILE_RUNNERS;

    try {
      process.env.MAISTER_STRUCTURED_ASK_FILE_RUNNERS =
        "claude:claude-sonnet-4-6, codex:gpt-5";
      host = await bootHost();
      const health = (await (await fetch(`${host.url}/health`)).json()) as {
        host: { hostKey: string; bootId: string };
      };
      const profile = { headers: { "x-maister-capability-profile": "2" } };
      const first = (await (
        await fetch(`${host.url}/capabilities`, profile)
      ).json()) as Record<string, unknown>;

      expect(first.multiWindowUploadV2).toBe(true);
      expect(first.workspaceFileRefV1).toBe(true);
      expect(first.hostKey).toBe(health.host.hostKey);
      expect(first.bootId).toBe(health.host.bootId);
      expect(first.structuredAskMediaVersion).toBe(2);
      expect(first.structuredAskFileRunners).toEqual([
        "claude:claude-sonnet-4-6",
        "codex:gpt-5",
      ]);

      delete process.env.MAISTER_STRUCTURED_ASK_FILE_RUNNERS;
      const cleared = (await (
        await fetch(`${host.url}/capabilities`)
      ).json()) as Record<string, unknown>;

      expect(cleared.structuredAskMediaVersion).toBeUndefined();
      expect(cleared.structuredAskFileRunners).toBeUndefined();

      process.env.MAISTER_STRUCTURED_ASK_FILE_RUNNERS = "agy:gemini-4-neon";
      const reset = (await (
        await fetch(`${host.url}/capabilities`)
      ).json()) as Record<string, unknown>;

      expect(reset.structuredAskMediaVersion).toBe(2);
      expect(reset.structuredAskFileRunners).toEqual(["agy:gemini-4-neon"]);
    } finally {
      if (prior === undefined)
        delete process.env.MAISTER_STRUCTURED_ASK_FILE_RUNNERS;
      else process.env.MAISTER_STRUCTURED_ASK_FILE_RUNNERS = prior;
    }
  });
});
