import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  bootHost,
  cleanupRuntimeRoot,
  type BootedHost,
} from "./_fixtures/boot-host";

let host: BootedHost | undefined;

const runners = "MAISTER_STRUCTURED_ASK_FILE_RUNNERS";
const profileHeader = "x-maister-capability-profile";

async function profile(host: BootedHost) {
  const response = await fetch(`${host.url}/capabilities`, {
    headers: { [profileHeader]: "2" },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("vary")?.toLowerCase().split(/,\s*/u)).toContain(profileHeader);
  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toMatchObject({
    hostKey: host.hostState.hostKey,
    bootId: host.hostState.bootId,
    storeId: host.hostState.storeId,
    multiWindowUploadV2: true,
    workspaceFileRefV1: true,
  });
  return body;
}

beforeEach(() => {
  vi.stubEnv(runners, undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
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
    vi.stubEnv(runners, "invalid-runner-format");
    const logger = pino({ level: "silent" });
    const warning = vi.spyOn(logger, "warn");
    host = await bootHost({ logger });
    const body = await profile(host);
    expect(body.structuredAskMediaVersion).toBeUndefined();
    expect(body.structuredAskFileRunners).toBeUndefined();
    expect(warning).toHaveBeenCalledWith(
      { reason: "structured_ask_runner_format_invalid" },
      "structured-ask-file-runners-env-invalid-fail-closed",
    );
  });

  it("IT-SID-01 GET /capabilities correlates hostKey and bootId with /health and reflects set/clear/re-set env", async () => {
    vi.stubEnv(runners, "claude:claude-sonnet-4-6, codex:gpt-5");
    host = await bootHost();
    const health = (await (await fetch(`${host.url}/health`)).json()) as {
      host: { hostKey: string; bootId: string };
    };
    const first = await profile(host);
    expect(first.hostKey).toBe(health.host.hostKey);
    expect(first.bootId).toBe(health.host.bootId);
    expect(first.structuredAskMediaVersion).toBe(2);
    expect(first.structuredAskFileRunners).toEqual([
      "claude:claude-sonnet-4-6",
      "codex:gpt-5",
    ]);

    vi.stubEnv(runners, undefined);
    const cleared = await profile(host);
    expect(cleared.structuredAskMediaVersion).toBeUndefined();
    expect(cleared.structuredAskFileRunners).toBeUndefined();

    vi.stubEnv(runners, "agy:gemini-4-neon");
    const reset = await profile(host);
    expect(reset.structuredAskMediaVersion).toBe(2);
    expect(reset.structuredAskFileRunners).toEqual(["agy:gemini-4-neon"]);
  });
});
