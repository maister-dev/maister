import type { LivePreviewContainer, LivePreviewProfile } from "../../../runtime/live-preview-profile";

import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Fastify from "fastify";
import pino from "pino";
import { expect, it, onTestFinished, vi } from "vitest";

import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import { openHostState } from "../host-state";
import { registerLivePreviewApi } from "../live-preview-api";
import { WorkspaceRegistry } from "../workspace-registry";

const driver = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(),
}));

vi.mock("../live-preview-container", async (original) => ({
  ...(await original<typeof import("../live-preview-container")>()),
  startLivePreviewContainer: driver.start,
  stopLivePreviewContainer: driver.stop,
  readLivePreviewContainerLogs: async () => "fixture",
}));

function barrier(): { promise: Promise<void>; resolve: () => void } {
  let signal!: () => void;
  const promise = new Promise<void>((resolve) => { signal = resolve; });
  return { promise, resolve: signal };
}

it("withholds the retirement receipt while the previous start can still produce a workload", async () => {
  const root = await mkdtemp(join(tmpdir(), "maister-preview-stop-"));
  const worktree = join(root, "worktree");
  const stateDir = join(root, "state");
  await Promise.all([mkdir(worktree), mkdir(stateDir)]);
  const state = openHostState({ stateDir });
  const app = Fastify();
  const lock = barrier();
  const entered = barrier();
  onTestFinished(async () => {
    lock.resolve();
    await app.close();
    state.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  const key = "fixture-for-preview-supervisor-control-key-00000";
  vi.stubEnv("MAISTER_LIVE_PREVIEW_CONTROL_KEY", key);
  vi.stubEnv("MAISTER_LIVE_PREVIEW_DOCKER_NETWORK", "none");
  registerLivePreviewApi(app, state, new WorkspaceRegistry({
    state, roots: [root], runtimeRoot: root, logger: pino({ level: "silent" }),
  }));
  const runId = randomUUID();
  const assignmentId = randomUUID();
  const workspaceId = "ws_" + randomUUID().replaceAll("-", "");
  state.insertWorkspace({
    id: workspaceId, runId, projectSlug: "fixture", kind: "directory", path: worktree, realPath: worktree,
    repoPath: null, runDir: worktree, contextMounts: null, adoptedAt: new Date().toISOString(), releasedAt: null,
  });
  state.setFence(runId, assignmentId, 1);
  state.recordWorkspaceInput(workspaceId, 1, "a".repeat(64), "directory");
  state.recordWorkspaceMaterialization(workspaceId, 1, "b".repeat(64));
  const profile: LivePreviewProfile = {
    image: "fixture@sha256:" + "c".repeat(64), executable: "/node", args: [], environment: {},
    port: 4321, readinessPath: "/health", cpuMillis: 500, memoryMiB: 128, processes: 32,
    idleMs: 60_000, durationMs: 120_000,
  };
  const leaseId = randomUUID();
  const containerId = "d".repeat(64);
  const calls: string[] = [];
  let running = false;
  driver.start.mockImplementation(async (): Promise<LivePreviewContainer> => {
    entered.resolve();
    await lock.promise;
    running = true;
    calls.push("started");
    return { leaseId, containerId, state: "ready" };
  });
  driver.stop.mockImplementation(async (id: string): Promise<LivePreviewContainer> => {
    calls.push(running ? "removed" : "absent");
    running = false;
    return { leaseId: id, containerId, state: "stopped" };
  });
  const headers = { authorization: `Bearer ${key}`, [EXECUTION_HOST_KEY_HEADER]: state.hostKey };
  const url = `/runtime-live-previews/${leaseId}`;
  const start = () => app.inject({
    method: "POST", url, headers, payload: { runId, assignmentId, workspaceId, profile, epoch: 1, expiresAt: Date.now() + 120_000 },
  });
  const starting = start();
  await Promise.race([entered.promise, Promise.resolve(starting).then((response) => {
    throw new Error(`Startup resolved before creation with HTTP ${response.statusCode}`);
  })]);
  const stopped = app.inject({ method: "DELETE", url, headers });
  try {
    await expect.poll(() => readdir(join(stateDir, "live-preview-stops")).catch(() => [])).toContain(leaseId);
    expect([...calls]).toEqual([]);
  } finally {
    lock.resolve();
  }
  expect((await stopped).json()).toMatchObject({ state: "stopped" });
  expect((await starting).statusCode).toBeGreaterThanOrEqual(400);
  expect(calls).toContain("removed");
  expect(running).toBe(false);
  expect((await start()).statusCode).toBeGreaterThanOrEqual(400);
  expect(driver.start).toHaveBeenCalledTimes(1);
});
