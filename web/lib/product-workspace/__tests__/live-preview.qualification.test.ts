import type { Db } from "@/lib/execution-host/db";
import type { LivePreviewProfile } from "../../../../runtime/live-preview-profile";
import type { RealSupervisor } from "@/test-support/real-supervisor";

import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { chromium } from "@playwright/test";
import { and, eq } from "drizzle-orm";
import { chromium as previewChromium } from "playwright-core";
import sharp from "sharp";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";

import { openHostState } from "../../../../supervisor/src/host-state";
import { executionAssignments, livePreviewLeases, projectMembers, users, workspaces } from "@/lib/db/schema";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { defaultTransport } from "@/lib/execution-host/default-transport";
import { getAuthorizedLivePreview, isLivePreviewAvailable, readManagedLivePreviewLogs,
  reconcileManagedLivePreviews, startManagedLivePreview, stopManagedLivePreview } from "@/lib/execution-host/live-preview-leases";
import { ensureLocalExecutionHost, resetRegistrarStateForTests } from "@/lib/execution-host/registrar";
import { hashPassword } from "@/lib/password";
import { approveLivePreviewProfile, saveLivePreviewProfile } from "@/lib/project-config-persistence/live-preview";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import { startMainAndBrainPostgresTestDb } from "@/test-support/pg-container";
import { startRealSupervisor, useRealSupervisorUrl } from "@/test-support/real-supervisor";
import { buildProductionWeb, signInWithCredentials, startRealWeb } from "@/test-support/real-web";
import { mkdtempReal } from "@/test-support/worktree-test-root";

import { closeLivePreviewBrowser, inputLivePreviewBrowser, livePreviewFrameEvents, openLivePreviewBrowser, readLivePreviewFrame } from "../live-preview-browser";
import { verifyLivePreviewCapture } from "../live-preview-capture";

const network = process.env.MAISTER_R3_LIVE_TEST_NETWORK;
const image = process.env.MAISTER_R3_LIVE_TEST_IMAGE;
const deployed = process.env.MAISTER_R3_LIVE_DEPLOYED === "1";
const fixture = `
const http = require("node:http");
const crypto = require("node:crypto");
const { readFileSync, statSync } = require("node:fs");
let connections = 0;
const app = http.createServer((req, res) => {
  if (req.url === "/health") { res.end("ready"); return; }
  if (req.url.startsWith("/review-module.mjs?")) {
    res.setHeader("content-type", "text/javascript");
    console.log("Fixture served review module");
    res.end(readFileSync("/workspace/review-module.mjs"));
    return;
  }
  res.setHeader("content-type", "text/html");
  res.end(\`<!doctype html>
<body style="margin:0">
<main style="height:2400px">
  <input autofocus style="position:absolute;top:20px;left:20px;width:200px;height:35px">
  <div id="socket" style="position:absolute;top:100px;left:200px;width:80px;height:80px"></div>
  <button id="review" style="position:absolute;top:420px;left:300px;width:80px;height:40px;border:0;background:#cfb62b">Review</button>
  <div style="position:absolute;top:760px;left:300px;width:90px;height:40px;background:#b55b27"></div>
</main>
<script>
  const input = document.querySelector("input");
  input.oninput = () => {
    if (input.value === "unique review draft") document.body.style.background = "#127b35";
  };
  const review = document.querySelector("#review");
  review.onclick = () => { review.style.background = "#6c3472"; };
  const indicator = document.querySelector("#socket");
  if (location.pathname === "/animated") {
    let shade = 0;
    const tick = () => {
      indicator.style.background = "rgb(" + (shade++ % 255) + ",0,0)";
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        review.style.background = "#8e4431";
      }
    });
  } else {
    const ws = new WebSocket("ws://" + location.host + "/updates", "preview-fixture-hmr");
    ws.onmessage = async ({ data }) => {
      const module = await import("/review-module.mjs?v=" + encodeURIComponent(data));
      indicator.style.background = module.indicatorColor;
    };
  }
</script>\`);
});
app.on("upgrade", (req, socket) => {
  if (req.url !== "/updates" || req.headers["sec-websocket-protocol"] !== "preview-fixture-hmr") {
    socket.end();
    return;
  }
  const connection = ++connections;
  console.log("Fixture preview socket opened", connection);
  socket.on("data", () => socket.end());
  const accept=crypto.createHash("sha1").update(req.headers["sec-websocket-key"]+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Protocol: preview-fixture-hmr\\r\\nSec-WebSocket-Accept: "+accept+"\\r\\n\\r\\n");
  let lastVersion;
  const publishModuleRevision = () => {
    const version = String(statSync("/workspace/review-module.mjs").mtimeMs);
    if (lastVersion === version) return;
    lastVersion = version;
    const bytes = Buffer.from(version);
    socket.write(Buffer.concat([Buffer.from([0x81, bytes.length]), bytes]));
  };
  publishModuleRevision();
  const updates = setInterval(publishModuleRevision, 150);
  socket.once("close", () => {
    clearInterval(updates);
    console.log("Fixture preview socket closed", connection);
  });
});
app.listen(Number(process.env.PORT), "0.0.0.0", ()=>console.log("Qualified local app ready"));
`;

it("IT-PVE-04 IT-PVE-05 E2E-PVE-06 E2E-PVE-07 QL-PVE-08 IT-EDGE-PVE-01 runs and captures an isolated live app on its addressed supervisor", async () => {
  if (!network || !image)
    throw new Error(
      "Set MAISTER_R3_LIVE_TEST_NETWORK and MAISTER_R3_LIVE_TEST_IMAGE for live preview qualification",
    );
  const root = await mkdtempReal("r3-live-app-");
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, "worktree");
  await mkdir(worktree, { mode: 0o755 });
  await chmod(root, 0o755);
  await writeFile(join(worktree, "app.cjs"), fixture, { mode: 0o644 });
  const modulePath = join(worktree, "review-module.mjs");
  const writeModuleColor = (color: string) => writeFile(modulePath,
    `export const indicatorColor = ${JSON.stringify(color)};`, { mode: 0o644 });
  await writeModuleColor("#284baa");
  if (deployed) await buildProductionWeb(join(root, "build.log"));
  const database = await startMainAndBrainPostgresTestDb({ databaseName: "r3_live_preview" });
  onTestFinished(() => database.stop());
  const db = database.db as unknown as Db;
  const key = "live-preview-fixture-only-control-key-00000000";
  vi.stubEnv("MAISTER_LIVE_PREVIEW_CONTROL_KEY", key);
  vi.stubEnv("MAISTER_LIVE_PREVIEW_LOCAL_BROWSER", "1");
  onTestFinished(() => { vi.unstubAllEnvs(); resetRegistrarStateForTests(); });
  let supervisor: RealSupervisor = await startRealSupervisor({
    workspaceRoots: [root],
    env: { MAISTER_LIVE_PREVIEW_DOCKER_NETWORK: network!, MAISTER_LIVE_PREVIEW_CONTROL_KEY: key,
      MAISTER_WORKSPACE_DIRECTORIES: JSON.stringify({ fixture: worktree }) },
  });
  const restoreUrl = useRealSupervisorUrl(supervisor.url);
  onTestFinished(async () => { restoreUrl(); await supervisor.stop(); });
  const health = await (await fetch(supervisor.url + "/health")).json() as { host: { hostKey: string } };
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", health.host.hostKey);
  const registration = await ensureLocalExecutionHost({ db, transport: defaultTransport() });
  if (registration.status !== "registered") throw new Error("Preview host did not register");
  const project = await seedProjectRow(database.db);
  const ownerId = randomUUID(), reviewerId = randomUUID(), boardViewerId = randomUUID();
  const credentials = { email: "live-owner@example.test", password: "FixturePreview123!" };
  await db.insert(users).values([
    { id: ownerId, email: credentials.email, accountStatus: "active", passwordHash: await hashPassword(credentials.password) },
    { id: reviewerId, email: "live-reviewer@example.test", accountStatus: "active" },
    { id: boardViewerId, email: "live-board-viewer@example.test", accountStatus: "active" },
  ]);
  await db.insert(projectMembers).values([
    { id: randomUUID(), projectId: project.id, userId: ownerId, role: "owner" },
    { id: randomUUID(), projectId: project.id, userId: reviewerId, role: "member" },
    { id: randomUUID(), projectId: project.id, userId: boardViewerId, role: "viewer" },
  ]);
  const host = registration.host;
  async function prepareActiveRun() {
    const runId = await seedRun(database.db, { projectId: project.id, runKind: "flow", status: "Running" });
    const assignment = await db.transaction((tx) => mintAssignment(tx, { runId, hostId: host.id, reason: "launch" }));
    const handle = "ws_" + randomUUID().replaceAll("-", "");
    const state = openHostState({ stateDir: supervisor.stateDir, pinnedKey: host.hostKey });
    try {
      state.insertWorkspace({
        id: handle, runId, projectSlug: project.slug, kind: "directory", path: worktree, realPath: worktree,
        repoPath: null, runDir: worktree, contextMounts: null, adoptedAt: new Date().toISOString(), releasedAt: null,
      });
      state.setFence(runId, assignment.id, assignment.epoch);
      state.recordWorkspaceInput(handle, 1, "a".repeat(64), "directory");
      state.recordWorkspaceMaterialization(handle, 1, "b".repeat(64));
    } finally {
      state.close();
    }
    await db.update(executionAssignments).set({ executionWorkspaceId: handle }).where(eq(executionAssignments.id, assignment.id));
    await db.insert(workspaces).values({
      id: randomUUID(), runId, projectId: project.id, branch: "fixture", ownershipKind: "host_owned",
      executionHostId: host.id, executionWorkspaceId: handle, workspaceGeneration: 1,
      workspaceInputDigest: "a".repeat(64),
      workspaceMaterializationGeneration: 1, preparationAssignmentId: assignment.id,
    });
    return { runId, assignment };
  }
  const { runId, assignment } = await prepareActiveRun();
  const declaration: LivePreviewProfile = {
    image: image!, executable: "/usr/bin/node", args: ["/workspace/app.cjs"],
    environment: { MAISTER_PREVIEW_WS_PROTOCOLS: "preview-fixture-hmr" },
    port: 4321, readinessPath: "/health", cpuMillis: 500, memoryMiB: 128, processes: 32,
    idleMs: 120000, durationMs: 240000,
  };
  const profile = await saveLivePreviewProfile(db, project.id, ownerId, {
    id: "demo", label: "Application demo", declaration,
  });
  const start = (userId: string) => startManagedLivePreview(db, {
    runId, profileId: "demo", userId, intentKey: "qualified-demo",
  });
  await expect(start(ownerId)).rejects.toMatchObject({ details: { reason: "resource_unavailable" } });
  await approveLivePreviewProfile(db, project.id, ownerId, profile.id, profile.digest);
  expect(await isLivePreviewAvailable(db, assignment.id)).toBe(true);
  expect(await isLivePreviewAvailable(db, null)).toBe(false);
  vi.stubEnv("MAISTER_LIVE_PREVIEW_LOCAL_BROWSER", "0");
  expect(await isLivePreviewAvailable(db, assignment.id)).toBe(false);
  vi.stubEnv("MAISTER_LIVE_PREVIEW_LOCAL_BROWSER", "1");
  const lease = await start(ownerId);
  onTestFinished(() => stopManagedLivePreview(db, runId, lease.id, ownerId));
  expect(lease.state).toBe("ready");
  expect((await start(ownerId)).id).toBe(lease.id);
  await expect(startManagedLivePreview(db, { runId, profileId: "demo", userId: ownerId, intentKey: "competing-demo" }))
    .rejects.toMatchObject({ code: "CONFLICT" });
  expect(await readManagedLivePreviewLogs(db, runId, lease.id, reviewerId)).toContain("Qualified local app ready");
  await expect(start(reviewerId)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await expect(stopManagedLivePreview(db, runId, lease.id, reviewerId)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  const owner = { runId, leaseId: lease.id, userId: reviewerId };
  // Observe the real local browser without touching its lease or session while it expires.
  const launch = vi.spyOn(previewChromium, "launch");
  onTestFinished(() => { launch.mockRestore(); });
  const browser = await openLivePreviewBrowser(db, owner);
  const previewBrowser = await launch.mock.results[0]!.value;
  launch.mockRestore();
  expect(browser.viewport).toEqual({ width: 1024, height: 640 });
  const readOwnerLogs = () => readManagedLivePreviewLogs(db, runId, lease.id, ownerId);
  await expect.poll(readOwnerLogs, { timeout: 10_000 }).toContain("Fixture served review module");
  await expect.poll(async () => {
    const next = await inputLivePreviewBrowser(db, owner, browser.sessionId,
      { type: "resize", viewport: { width: 1024, height: 640 } });
    return pixel((await readLivePreviewFrame(db, owner, browser.sessionId, next.frameId)).png, 215, 120);
  }, { timeout: 10_000 }).toEqual([40, 75, 170]);
  const changed = await inputLivePreviewBrowser(db, owner, browser.sessionId, { type: "type", text: "unique review draft" });
  const displayed = await readLivePreviewFrame(db, owner, browser.sessionId, changed.frameId);
  async function pixel(bytes: Buffer, left: number, top: number) {
    const buffer = await sharp(bytes).extract({ left, top, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    return [...buffer];
  }
  expect(await pixel(displayed.png, 410, 40)).toEqual([18, 123, 53]);
  const websocket = await inputLivePreviewBrowser(db, owner, browser.sessionId,
    { type: "resize", viewport: { width: 960, height: 600 } });
  expect(await pixel((await readLivePreviewFrame(db, owner, browser.sessionId, websocket.frameId)).png, 215, 120))
    .toEqual([40, 75, 170]);
  expect((await readLivePreviewFrame(db, owner, browser.sessionId, changed.frameId)).digest).toBe(displayed.digest);
  const staleClick = { type: "click", frameId: changed.frameId, x: 320, y: 440 } as const;
  await expect(inputLivePreviewBrowser(db, owner, browser.sessionId, staleClick)).rejects.toMatchObject({
    code: "CONFLICT", details: { reason: "stale_live_preview_frame" }, frame: { frameId: websocket.frameId },
  });
  const acceptedFrame = await readLivePreviewFrame(db, owner, browser.sessionId, websocket.frameId);
  expect(await pixel(acceptedFrame.png, 308, 427)).toEqual([207, 182, 43]);
  const clickedFrame = await inputLivePreviewBrowser(db, owner, browser.sessionId, { ...staleClick, frameId: websocket.frameId });
  expect(await pixel((await readLivePreviewFrame(db, owner, browser.sessionId, clickedFrame.frameId)).png, 308, 427))
    .toEqual([108, 52, 114]);
  await writeModuleColor("#af3d1e");
  let hotFrameId = clickedFrame.frameId;
  await expect.poll(async () => {
    const next = await inputLivePreviewBrowser(db, owner, browser.sessionId, { type: "resize", viewport: websocket.viewport });
    hotFrameId = next.frameId;
    return pixel((await readLivePreviewFrame(db, owner, browser.sessionId, hotFrameId)).png, 215, 120);
  }, { timeout: 10_000 }).toEqual([175, 61, 30]);
  expect(await pixel((await readLivePreviewFrame(db, owner, browser.sessionId, hotFrameId)).png, 410, 40))
    .toEqual([18, 123, 53]);
  const scroll = { type: "scroll", frameId: hotFrameId, x: 310, y: 300, deltaX: 0, deltaY: 520 } as const;
  await inputLivePreviewBrowser(db, owner, browser.sessionId,
    scroll);
  // Wheel dispatch can return before Chromium paints the scrolled viewport.
  await expect.poll(async () => {
    const next = await inputLivePreviewBrowser(db, owner, browser.sessionId,
      { type: "resize", viewport: { width: 960, height: 600 } });
    return pixel((await readLivePreviewFrame(db, owner, browser.sessionId, next.frameId)).png, 325, 250);
  }, { timeout: 10_000 }).toEqual([181, 91, 39]);
  await expect(readLivePreviewFrame(db, owner, browser.sessionId, changed.frameId))
    .rejects.toMatchObject({ details: { reason: "resource_unavailable" } });
  const animated = await inputLivePreviewBrowser(db, owner, browser.sessionId, { type: "navigate", path: "/animated" });
  await expect.poll(async () => {
    const next = await inputLivePreviewBrowser(db, owner, browser.sessionId, { type: "resize", viewport: animated.viewport });
    return next.frameId;
  }).not.toBe(animated.frameId);
  const clickOnStableTarget = inputLivePreviewBrowser(db, owner, browser.sessionId,
    { type: "click", frameId: animated.frameId, x: 320, y: 440 });
  await expect(clickOnStableTarget).resolves.toMatchObject({ path: "/animated" });
  const animatedClick = await clickOnStableTarget;
  expect(await pixel((await readLivePreviewFrame(db, owner, browser.sessionId, animatedClick.frameId)).png, 308, 427))
    .toEqual([108, 52, 114]);
  const changedTarget = await inputLivePreviewBrowser(db, owner, browser.sessionId, { type: "key", key: "Enter" });
  expect(await pixel((await readLivePreviewFrame(db, owner, browser.sessionId, changedTarget.frameId)).png, 308, 427))
    .toEqual([142, 68, 49]);
  await expect(inputLivePreviewBrowser(db, owner, browser.sessionId,
    { type: "click", frameId: animatedClick.frameId, x: 320, y: 440 })).rejects.toMatchObject({
    code: "CONFLICT", details: { reason: "stale_live_preview_frame" },
    frame: { path: "/animated", viewport: changedTarget.viewport },
  });
  const stillChanged = await inputLivePreviewBrowser(db, owner, browser.sessionId, { type: "resize", viewport: changedTarget.viewport });
  expect(await pixel((await readLivePreviewFrame(db, owner, browser.sessionId, stillChanged.frameId)).png, 308, 427))
    .toEqual([142, 68, 49]);
  const beforeReload = await inputLivePreviewBrowser(db, owner, browser.sessionId, { type: "refresh" });
  const afterReload = await inputLivePreviewBrowser(db, owner, browser.sessionId, { type: "refresh" });
  await expect(inputLivePreviewBrowser(db, owner, browser.sessionId,
    { type: "click", frameId: beforeReload.frameId, x: 320, y: 440 })).rejects.toMatchObject({
    code: "CONFLICT", details: { reason: "stale_live_preview_frame" },
    frame: { path: "/animated", viewport: afterReload.viewport },
  });
  await closeLivePreviewBrowser(db, owner, browser.sessionId);
  await supervisor.kill("SIGKILL");
  expect(await isLivePreviewAvailable(db, assignment.id)).toBe(false);
  supervisor = await supervisor.restart();
  expect(await isLivePreviewAvailable(db, assignment.id)).toBe(true);
  const reopened = await openLivePreviewBrowser(db, owner);
  expect((await readLivePreviewFrame(db, owner, reopened.sessionId, reopened.frameId)).digest).toMatch(/^[a-f0-9]{64}$/);
  await expect.poll(async () => (await readOwnerLogs()).includes("Fixture preview socket opened 2"))
    .toBe(true);
  await expect(start(boardViewerId)).rejects.toMatchObject({ details: { reason: "resource_unavailable" } });
  await expect(readManagedLivePreviewLogs(db, runId, lease.id, boardViewerId))
    .rejects.toMatchObject({ details: { reason: "resource_unavailable" } });
  await db.update(projectMembers).set({ role: "viewer" })
    .where(and(eq(projectMembers.userId, reviewerId), eq(projectMembers.projectId, project.id)));
  await expect.poll(async () => (await readOwnerLogs()).includes("Fixture preview socket closed 2"), { timeout: 10_000 })
    .toBe(true);
  await expect(getAuthorizedLivePreview(db, runId, lease.id, reviewerId)).rejects.toMatchObject({ details: { reason: "resource_unavailable" } });
  await expect(openLivePreviewBrowser(db, owner)).rejects.toMatchObject({ details: { reason: "resource_unavailable" } });
  await expect(readLivePreviewFrame(db, owner, reopened.sessionId, reopened.frameId))
    .rejects.toMatchObject({ details: { reason: "resource_unavailable" } });
  await db.update(livePreviewLeases).set({ touchedAt: new Date(0) }).where(eq(livePreviewLeases.id, lease.id));
  await reconcileManagedLivePreviews(db);
  expect((await db.query.livePreviewLeases.findFirst({ where: eq(livePreviewLeases.id, lease.id) }))?.state).toBe("stopped");
  await stopManagedLivePreview(db, runId, lease.id, ownerId);
  await expect(getAuthorizedLivePreview(db, runId, lease.id, ownerId)).rejects.toMatchObject({ details: { reason: "resource_unavailable" } });

  const broken = await saveLivePreviewProfile(db, project.id, ownerId, {
    id: "broken", label: "Failed application",
    declaration: { ...declaration, args: ["-e", 'console.log("Scoped failure log"); setTimeout(() => process.exit(1), 750)'] },
  });
  await approveLivePreviewProfile(db, project.id, ownerId, broken.id, broken.digest);
  await expect(startManagedLivePreview(db, { runId, profileId: broken.id, userId: ownerId, intentKey: "failed-ready" }))
    .rejects.toBeInstanceOf(Error);
  const failed = await db.query.livePreviewLeases.findFirst({ where: and(eq(livePreviewLeases.runId, runId),
    eq(livePreviewLeases.intentKey, "failed-ready")) });
  if (!failed) throw new Error("Expected a reserved failed-start receipt");
  await reconcileManagedLivePreviews(db);
  expect(await readManagedLivePreviewLogs(db, runId, failed.id, ownerId)).toContain("Scoped failure log");

  const expiring = await startManagedLivePreview(db, { runId, profileId: profile.id, userId: ownerId, intentKey: "browser-expiry" });
  onTestFinished(() => stopManagedLivePreview(db, runId, expiring.id, ownerId));
  const expiringOwner = { runId, leaseId: expiring.id, userId: ownerId };
  const disconnected = await openLivePreviewBrowser(db, expiringOwner);
  const events = await livePreviewFrameEvents(db, expiringOwner, disconnected.sessionId, AbortSignal.timeout(5_000));
  const reader = events.getReader();
  expect((await reader.read()).done).toBe(false);
  await reader.cancel();
  const contexts = previewBrowser.contexts();
  expect(contexts).toHaveLength(1);
  const [expiringContext] = contexts;

  try {
    await db.update(livePreviewLeases).set({ expiresAt: new Date(0) }).where(eq(livePreviewLeases.id, expiring.id));
    await expect.poll(() => previewBrowser.contexts().includes(expiringContext!), { timeout: 10_000 }).toBe(false);
    expect(previewBrowser.isConnected()).toBe(true);
  } finally {
    await db.update(livePreviewLeases).set({ expiresAt: expiring.expiresAt }).where(eq(livePreviewLeases.id, expiring.id));
  }
  await getAuthorizedLivePreview(db, runId, expiring.id, ownerId);
  await expect(readLivePreviewFrame(db, expiringOwner, disconnected.sessionId, disconnected.frameId))
    .rejects.toMatchObject({ details: { reason: "resource_unavailable" } });
  await stopManagedLivePreview(db, runId, expiring.id, ownerId);

  if (deployed) {
    const contenders = await Promise.all(Array.from({ length: 5 }, prepareActiveRun));
    const startContender = (target: string) => startManagedLivePreview(db, {
      runId: target, profileId: profile.id, userId: ownerId, intentKey: "host-capacity",
    });
    const occupied = await Promise.all(contenders.slice(0, 4).map(async ({ runId }) => {
      const lease = await startContender(runId);
      onTestFinished(() => stopManagedLivePreview(db, runId, lease.id, ownerId));
      return lease.id;
    }));
    await expect(startContender(contenders[4].runId)).rejects.toMatchObject({ code: "CONFLICT" });
    await supervisor.kill("SIGKILL");
    try {
      await db.update(livePreviewLeases).set({ touchedAt: new Date(0) })
        .where(eq(livePreviewLeases.intentKey, "host-capacity"));
      await reconcileManagedLivePreviews(db);
      await expect(startContender(contenders[4].runId)).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      supervisor = await supervisor.restart();
    }
    await reconcileManagedLivePreviews(db);
    const retired = await db.query.livePreviewLeases.findMany({ where: eq(livePreviewLeases.intentKey, "host-capacity") });
    expect(retired.map(({ id, state }) => ({ id, state })).sort((a, b) => a.id.localeCompare(b.id)))
      .toEqual(occupied.sort().map((id) => ({ id, state: "stopped" })));
    const replacement = await startContender(contenders[4].runId);
    expect(replacement.state).toBe("ready");
    await stopManagedLivePreview(db, replacement.runId, replacement.id, ownerId);
    const options = {
      databaseUrl: database.databaseUrl, supervisorUrl: supervisor.url,
      runtimeRoot: join(root, "web-runtime"), worktreesRoot: join(root, "web-worktrees"),
      env: { MAISTER_SCHEDULER_TIMER_ENABLED: "false", MAISTER_CRON_TOKEN: undefined },
    };
    await Promise.all([mkdir(options.runtimeRoot), mkdir(options.worktreesRoot)]);
    let web = await startRealWeb(options);
    onTestFinished(() => web.stop());
    const cookie = await signInWithCredentials(web.url, credentials);
    const endpoint = `${web.url}/api/runs/${runId}/live-previews`;
    const headers = { cookie, origin: web.url, "content-type": "application/json" };
    const startHttp = await fetch(endpoint, { method: "POST", headers,
      body: JSON.stringify({ profileId: profile.id, intentKey: "deployed-http" }) });
    expect(startHttp.status, await startHttp.clone().text()).toBe(201);
    const productionLease = await startHttp.json() as { id: string; state: string };
    expect(productionLease.state).toBe("ready");
    onTestFinished(() => stopManagedLivePreview(db, runId, productionLease.id, ownerId));
    const url = `${endpoint}/${productionLease.id}`;
    const externalBrowser = await chromium.launch();
    onTestFinished(() => externalBrowser.close());
    const browserContext = await externalBrowser.newContext({ extraHTTPHeaders: { cookie } });
    const page = await browserContext.newPage();
    const frameResponses: number[] = [];
    page.on("response", (response) => {
      if (response.url().startsWith(url + "?") && new URL(response.url()).searchParams.has("frame"))
        frameResponses.push(response.status());
    });
    const previewPath = `/work/runs/${runId}/live/${productionLease.id}`;
    await page.goto(web.url + previewPath);
    const image = page.getByRole("img", { name: "Live application frame" });
    const frameButton = page.getByRole("button", { name: "Live application frame" });
    await image.waitFor();
    await expect.poll(async () => {
      const visible = await image.evaluate((element) => {
        const displayedImage = element as HTMLImageElement;
        if (!displayedImage.complete || !displayedImage.naturalWidth) return [];
        const canvas = document.createElement("canvas");
        canvas.width = displayedImage.naturalWidth;
        canvas.height = displayedImage.naturalHeight;
        const context = canvas.getContext("2d");
        if (!context) return [];
        context.drawImage(displayedImage, 0, 0);
        return [...context.getImageData(215, 120, 1, 1).data].slice(0, 3);
      });
      return { visible, frameLoaded: frameResponses.includes(200) };
    }, { timeout: 10_000 }).toEqual({ visible: [175, 61, 30], frameLoaded: true });
    const captureButton = page.getByRole("button", { name: "Capture screenshot" });
    await expect.poll(() => captureButton.isEnabled()).toBe(true);
    function waitForInput() {
      return page.waitForResponse((response) => response.url() === url && response.request().method() === "POST");
    }
    const displayedFrame = () => image.evaluate((element) => new URL((element as HTMLImageElement).src).searchParams.get("frame"));
    const initialFrameId = await displayedFrame();
    const input = waitForInput();
    await frameButton.press("Space");
    const clicked = await input;
    expect(clicked.status(), await clicked.text()).toBe(200);
    expect(clicked.request().postDataJSON()).toMatchObject({ action: { type: "click", frameId: initialFrameId, x: 512, y: 320 } });
    const captured = page.waitForResponse((response) => response.url().includes("capture=1"));
    await captureButton.click();
    const png = await captured;
    expect(png.ok()).toBe(true);
    const receipt = png.headers()["x-maister-capture-receipt"];
    const draft = page.getByRole("img", { name: "Screenshot of the displayed application frame" });
    await expect.poll(() => draft.evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBe(1024);
    expect(await page.getByRole("button", { name: "Add to conversation draft" }).count()).toBe(0);
    const bytes = new Uint8Array(await draft.evaluate(async (image) =>
      [...new Uint8Array(await (await fetch((image as HTMLImageElement).src)).arrayBuffer())]));
    const evidence = JSON.parse(Buffer.from(receipt.split(".")[0], "base64url").toString("utf8")) as {
      runId: string; userId: string; expiresAt: number; capture: { sha256: string };
    };
    expect(evidence.runId).toBe(runId);
    expect(evidence.userId).toBe(ownerId);
    expect(evidence.expiresAt).toBeGreaterThan(Date.now());
    expect(evidence.capture.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(verifyLivePreviewCapture(receipt, { runId, userId: ownerId, bytes, mimeType: "image/png" }))
      .toMatchObject({ leaseId: productionLease.id, viewport: { width: 1024, height: 640 } });
    await page.getByRole("button", { name: "Discard screenshot" }).click();
    await page.route(url, async (route) => {
      const { sessionId } = route.request().postDataJSON() as { sessionId: string };
      const resized = await fetch(url, { method: "POST", headers, body: JSON.stringify({
        kind: "input", sessionId, action: { type: "resize", viewport: { width: 960, height: 600 } },
      }) });
      expect(resized.status).toBe(200);
      await route.continue();
    }, { times: 1 });
    const staleFrameId = await displayedFrame();
    const conflicted = waitForInput();
    await frameButton.press("Space");
    const conflict = await conflicted;
    expect(conflict.status()).toBe(409);
    expect(conflict.request().postDataJSON()).toMatchObject({ action: { type: "click", frameId: staleFrameId } });
    const current = z.object({ details: z.object({ reason: z.literal("stale_live_preview_frame") }),
      frame: z.object({ frameId: z.string() }) }).parse(await conflict.json());
    expect(current.frame.frameId).not.toBe(staleFrameId);
    await page.getByRole("alert").filter({ hasText: "The application changed" }).waitFor();
    await expect.poll(displayedFrame).toBe(current.frame.frameId);
    await expect.poll(() => captureButton.isEnabled()).toBe(true);
    const retried = waitForInput();
    await frameButton.press("Space");
    const retriedClick = await retried;
    expect(retriedClick.status()).toBe(200);
    expect(retriedClick.request().postDataJSON()).toMatchObject({ action: {
      type: "click", frameId: current.frame.frameId, x: 480, y: 300,
    } });
    await page.close();
    await web.kill("SIGKILL");
    web = await web.restart();
    const revisited = await browserContext.newPage();
    await revisited.goto(web.url + previewPath);
    await revisited.getByRole("img", { name: "Live application frame" }).waitFor();
    expect((await fetch(url, { method: "DELETE", headers })).status).toBe(204);
    await revisited.close();
  }
  const edited = await saveLivePreviewProfile(db, project.id, ownerId, {
    id: "demo", label: "Application demo", declaration: { ...declaration, cpuMillis: 600 },
  });
  expect(edited.approvedDigest).toBeNull();
  await expect(approveLivePreviewProfile(db, project.id, ownerId, profile.id, profile.digest))
    .rejects.toMatchObject({ code: "CONFLICT" });
}, 900_000);
