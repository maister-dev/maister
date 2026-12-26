import type { LivePreviewContainer, LivePreviewProfile } from "../../../runtime/live-preview-profile";
import type { retireDueLivePreviewContainers } from "../live-preview-container";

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
import * as socketRegistry from "../live-preview-sockets";
import * as workspaceAccess from "../prepare-owned-workspace";
import { errorBody, httpStatusForCode, isSupervisorError } from "../types";
import { WorkspaceRegistry } from "../workspace-registry";

const driver = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(),
  logs: vi.fn(),
  http: vi.fn(),
  sweep: vi.fn<typeof retireDueLivePreviewContainers>(),
}));

vi.mock("../live-preview-container", async (original) => ({
  ...(await original<typeof import("../live-preview-container")>()),
  startLivePreviewContainer: driver.start,
  stopLivePreviewContainer: driver.stop,
  readLivePreviewContainerLogs: driver.logs,
  livePreviewHttpResponse: driver.http,
  retireDueLivePreviewContainers: driver.sweep,
}));

function barrier(): { promise: Promise<void>; resolve: () => void } {
  let signal!: () => void;
  const promise = new Promise<void>((resolve) => { signal = resolve; });
  return { promise, resolve: signal };
}

async function previewLease() {
  const root = await mkdtemp(join(tmpdir(), "maister-preview-stop-"));
  const worktree = join(root, "worktree");
  const stateDir = join(root, "state");
  await Promise.all([mkdir(worktree), mkdir(stateDir)]);
  const state = openHostState({ stateDir });
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (!isSupervisorError(error)) throw error;
    return reply.status(httpStatusForCode(error.code)).send(errorBody(error));
  });
  onTestFinished(async () => {
    await app.close();
    state.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  const key = "fixture-for-preview-supervisor-control-key-00000";
  vi.stubEnv("MAISTER_LIVE_PREVIEW_CONTROL_KEY", key);
  vi.stubEnv("MAISTER_LIVE_PREVIEW_DOCKER_NETWORK", "none");
  const sockets = socketRegistry.createLivePreviewSockets();
  vi.spyOn(socketRegistry, "createLivePreviewSockets").mockReturnValue(sockets);
  registerLivePreviewApi(app, state, new WorkspaceRegistry({
    state, roots: [root], runtimeRoot: root, logger: pino({ level: "silent" }),
  }));
  const runId = randomUUID();
  const assignmentId = randomUUID();
  const workspaceId = "ws_" + randomUUID().replaceAll("-", "");
  state.insertWorkspace({
    id: workspaceId, runId, projectSlug: "fixture", kind: "git_worktree", path: worktree, realPath: worktree,
    repoPath: null, runDir: worktree, contextMounts: null, adoptedAt: new Date().toISOString(), releasedAt: null,
  });
  state.setFence(runId, assignmentId, 1);
  state.recordWorkspaceInput(workspaceId, 1, "a".repeat(64), "ownWorktree");
  state.recordWorkspaceMaterialization(workspaceId, 1, "b".repeat(64));
  const profile: LivePreviewProfile = {
    image: "fixture@sha256:" + "c".repeat(64), executable: "/node", args: [], environment: {},
    port: 4321, readinessPath: "/health", cpuMillis: 500, memoryMiB: 128, processes: 32,
    idleMs: 60_000, durationMs: 120_000,
  };
  const leaseId = randomUUID();
  const containerId = "d".repeat(64);
  const headers = { authorization: `Bearer ${key}`, [EXECUTION_HOST_KEY_HEADER]: state.hostKey };
  const url = `/runtime-live-previews/${leaseId}`;
  const start = () => app.inject({
    method: "POST", url, headers, payload: { runId, assignmentId, workspaceId, profile, epoch: 1, expiresAt: Date.now() + 120_000 },
  });
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const grant = vi.spyOn(workspaceAccess, "grantLinuxPreviewReadAccess")
    .mockResolvedValue({ granted: true, truncated: false });
  driver.start.mockReset().mockResolvedValue({ leaseId, containerId, state: "ready" });
  driver.stop.mockReset().mockResolvedValue({ leaseId, containerId, state: "stopped" });
  driver.logs.mockReset().mockResolvedValue("fixture");
  driver.http.mockReset().mockResolvedValue(new Response("prior preview"));
  driver.sweep.mockReset().mockResolvedValue(0);
  return { app, stateDir, leaseId, containerId, headers, url, start, grant, sockets };
}

it.each([
  { name: "truncated walk", result: { granted: true, truncated: true }, message: /depth or entry limit/u },
  {
    name: "permission failure",
    result: { granted: false, truncated: false, rejectedReason: "permission_io" },
    message: /permission confinement/u,
  },
] as const)("refuses a $name before any Docker calls and fences lease replay", async ({ result, message }) => {
  const { stateDir, leaseId, start, grant } = await previewLease();
  grant.mockResolvedValueOnce(result);
  const refusal = await start();

  expect(refusal.statusCode, refusal.body).toBe(409);
  expect(refusal.json()).toMatchObject({ code: "PRECONDITION", message: expect.stringMatching(message) });
  expect(await readdir(join(stateDir, "live-preview-stops"))).toContain(leaseId);
  expect((await start()).statusCode).toBe(409);
  expect(grant).toHaveBeenCalledTimes(1);
  expect({
    start: driver.start.mock.calls.length,
    logs: driver.logs.mock.calls.length,
    stop: driver.stop.mock.calls.length,
  }).toEqual({ start: 0, logs: 0, stop: 0 });
});

it("revokes prior preview access on a refused retry, including an opening socket, until DELETE retires it", async () => {
  const { app, leaseId, containerId, headers, url, start, grant, sockets } = await previewLease();
  expect((await start()).statusCode).toBe(200);
  const endpoint = { containerId, port: 4321, path: "/" };
  const entered = barrier();
  const opening = barrier();
  const close = vi.spyOn(sockets, "closeLease");
  const connect = vi.spyOn(sockets, "connect").mockImplementation(async () => {
    entered.resolve();
    await opening.promise;
    return randomUUID();
  });
  const open = () => app.inject({
    method: "POST", url: url + "/socket", headers, payload: { ...endpoint, protocols: [] },
  });
  const pending = Promise.resolve(open());
  await entered.promise;
  try {
    grant.mockResolvedValueOnce({ granted: true, truncated: true });
    expect((await start()).statusCode).toBe(409);
    expect(close).toHaveBeenCalledWith(leaseId);
    close.mockClear();
  } finally {
    opening.resolve();
  }
  expect((await pending).statusCode).toBe(409);
  expect(close).toHaveBeenCalledWith(leaseId);
  expect((await open()).statusCode).toBe(409);
  expect(connect).toHaveBeenCalledTimes(1);
  const relay = await app.inject({
    method: "POST", url: url + "/http", headers, payload: { ...endpoint, method: "GET" },
  });
  expect(relay.statusCode).toBe(409);
  expect(driver.http).not.toHaveBeenCalled();
  expect(driver.start).toHaveBeenCalledTimes(1);
  expect(driver.stop).not.toHaveBeenCalled();
  const deletion = await app.inject({ method: "DELETE", url: url + "?containerId=" + containerId, headers });
  expect(deletion.json()).toMatchObject({ leaseId, containerId, state: "stopped" });
  expect(driver.stop).toHaveBeenCalledExactlyOnceWith(leaseId, containerId);
});

it("sweeps a prior start on the next scan after a refused retry even before expiry", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { leaseId, containerId, start, grant } = await previewLease();
  const expiry = Date.now() + 120_000;
  driver.sweep.mockImplementation(async (retire) =>
    Number(await retire(leaseId, containerId, expiry)),
  );
  expect((await start()).statusCode).toBe(200);
  grant.mockResolvedValueOnce({ granted: false, truncated: false, rejectedReason: "permission_io" });
  expect((await start()).statusCode).toBe(409);
  expect(driver.stop).not.toHaveBeenCalled();
  await vi.advanceTimersToNextTimerAsync();
  await expect(driver.sweep.mock.results[0].value).resolves.toBe(1);
  expect(driver.stop).toHaveBeenCalledExactlyOnceWith(leaseId, containerId);
});

it("still captures failure logs and removes a container after a start attempt", async () => {
  const { app, leaseId, headers, url, start } = await previewLease();
  driver.start.mockRejectedValueOnce(new Error("preview failed readiness"));
  expect((await start()).statusCode).toBe(500);
  expect(driver.logs).toHaveBeenCalledExactlyOnceWith(leaseId);
  expect(driver.stop).toHaveBeenCalledExactlyOnceWith(leaseId);
  expect((await app.inject({ method: "GET", url: url + "/logs", headers })).json()).toEqual({ text: "fixture" });
  expect((await start()).statusCode).toBe(409);
  expect(driver.start).toHaveBeenCalledTimes(1);
});

it("withholds the retirement receipt while the previous start can still produce a workload", async () => {
  const { app, stateDir, leaseId, containerId, headers, url, start } = await previewLease();
  const lock = barrier();
  const entered = barrier();
  onTestFinished(() => lock.resolve());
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
