import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { withInstallationTransition, withStartCoordinator } from "../deploy/supervisor-install-lock.mjs";
import { startSupervisor, stopSupervisor, supervisorWebOrigin } from "../runtime/supervisor-start-controller.mjs";

test("canonical Web authority permits HTTPS case and the default port only", () => {
  assert.equal(supervisorWebOrigin("HTTPS://MAISTER.example.test:443/"), "https://maister.example.test");
  for (const invalid of ["http://host", "https://host:444", "https://a@host", "https://host/a/..", "https://host?", "https://host#"])
    assert.throws(() => supervisorWebOrigin(invalid), /HTTPS/u);
});

test("start rejects a different connection and lets a new attempt supersede an old refusal", async () => {
  const origin = "https://maister.example.test";
  const options = { origin, invitation: assert.fail, signal: AbortSignal.timeout(3_000), timeoutMs: 1_000 };
  const manager = {
    transition: (effect) => effect(),
    startWorkload: async () => {},
    startConnector: async () => {},
    prepareEnrollment: async () => ({ enrollment: "enrolled" }),
  };
  const foreign = { connection: "connected", instance: "https://different.example.test" };
  const old = { connection: "refused", refusedAt: 1, reason: "credential_revoked" };
  await assert.rejects(startSupervisor({ ...manager, status: async () => foreign }, options), /different origin/u);
  const attempts = [old, { connection: "connected", instance: origin }];
  assert.equal((await startSupervisor({ ...manager, status: async () => attempts.shift() }, options)).instance, origin);
  await assert.rejects(startSupervisor({ ...manager, status: async () => old }, { ...options, timeoutMs: 1 }), /credential_revoked/u);
});

test("IT-EDGE-ONB-02 another start can enroll while the first CLI waits for input", async () => {
  const directory = await mkdtemp(join(tmpdir(), "maister-start-lock-"));
  const origin = "https://maister.example.test";
  const signal = AbortSignal.timeout(5_000);
  let enrolledOrigin;
  let enrollmentCalls = 0;
  const entered = Promise.withResolvers();
  const invitation = Promise.withResolvers();
  const manager = {
    transition: (effect) => withInstallationTransition(join(directory, "transition"), effect, signal),
    startWorkload: async () => {},
    async prepareEnrollment(requestedOrigin) {
      if (enrolledOrigin !== undefined && enrolledOrigin !== requestedOrigin)
        throw new Error("different origin");
      return { enrollment: enrolledOrigin ? "enrolled" : "unenrolled" };
    },
    startConnector: async () => {},
    async enroll(requestedOrigin) {
      enrollmentCalls++;
      enrolledOrigin = requestedOrigin;
    },
    status: async () => ({ connection: "connected", instance: enrolledOrigin, hostId: "fixture" }),
  };
  try {
    const first = startSupervisor(manager, {
      origin, signal, invitation() { entered.resolve(); return invitation.promise; },
    });
    await entered.promise;
    const second = await startSupervisor(manager, { origin, signal, invitation: async () => "synthetic" });
    invitation.resolve("synthetic");
    assert.deepEqual(await first, second);
    assert.equal(enrollmentCalls, 1);
    await assert.rejects(() => startSupervisor(manager, {
      origin: "https://foreign.example.test", signal, invitation: assert.fail,
    }), /different origin/);
    await startSupervisor(manager, { origin, signal, invitation: assert.fail });
  } finally {
    invitation.resolve("synthetic");
    await rm(directory, { recursive: true, force: true });
  }
});

test("IT-ONB-02 stop pauses admission and refuses to stop a busy workload", async () => {
  const events = [];
  const manager = {
    transition: (effect) => effect(),
    workloadRunning: async () => true,
    status: async () => ({ paused: false }),
    pauseAdmission: async () => { events.push("paused"); },
    stopEvidence: async () => ({ quiescent: false, held: 1 }),
    stopServices: async () => { events.push("stopped"); },
  };
  await assert.rejects(
    () => stopSupervisor(manager, { timeoutMs: 1 }),
    /still active \(1 retained slot claim/,
  );
  assert.deepEqual(events, ["paused"]);
  await assert.rejects(
    () => stopSupervisor({ ...manager, stopEvidence: async () => ({ quiescent: false, held: 0 }) }, { timeoutMs: 1 }),
    /runner check/u,
  );
});

test("IT-HBA-07 one interactive start presents the code and a follower joins its connection", async () => {
  const directory = await mkdtemp(join(tmpdir(),"maister-browser-start-lock-"));
  const origin = "https://maister.example.test";
  const signal = AbortSignal.timeout(3_000);
  const entered = Promise.withResolvers();
  const approved = Promise.withResolvers();
  let enrolled = false;
  let connected = false;
  let begins = 0;
  let presentations = 0;
  const manager = {
    transition:(effect, abortSignal = signal) => withInstallationTransition(join(directory,"service"),effect,abortSignal),
    coordinateStart:(effect) => withStartCoordinator(join(directory,"browser"),effect),
    startWorkload:async()=>{},
    workloadRunning:async()=>true,
    prepareEnrollment:async()=>({enrollment:enrolled?"enrolled":"unenrolled"}),
    startConnector:async()=>{connected=true;},
    async beginBrowser() {
      begins++;
      return {state:"present",pollIntervalSeconds:0,expiresAt:new Date(Date.now()+2_000).toISOString()};
    },
    async advanceBrowser() { enrolled=true; return {state:"enrolled"}; },
    cancelBrowser:assert.fail,
    status:async()=>({connection:connected?"connected":"disconnected",instance:origin}),
  };
  const settings = {origin,signal,invitation:assert.fail,async presentBrowser() {
    presentations++;
    entered.resolve();
    await approved.promise;
  }};
  try {
    const leader = startSupervisor(manager,settings);
    await entered.promise;
    const follower = startSupervisor(manager,settings);
    approved.resolve();
    assert.deepEqual(await leader,await follower);
    await startSupervisor(manager,{...settings,presentBrowser:assert.fail});
    assert.equal(begins,1);
    assert.equal(presentations,1);
  } finally {
    approved.resolve();
    await rm(directory,{recursive:true,force:true});
  }
});

test("IT-EDGE-HBA-07 interruption uses an independent bounded cancellation signal", async () => {
  const abort = new AbortController();
  const entered = Promise.withResolvers();
  const origin = "https://maister.example.test";
  let cancellation = 0;
  const manager = {
    transition:(effect) => effect(),
    startWorkload:async()=>{},
    prepareEnrollment:async()=>({enrollment:"unenrolled",startRevision:"revision-fixture"}),
    async beginBrowser() {
      return {state:"present",pollIntervalSeconds:5,expiresAt:new Date(Date.now()+60_000).toISOString()};
    },
    advanceBrowser:assert.fail,
    async cancelBrowser(requestedOrigin, revision, signal) {
      assert.equal(requestedOrigin,origin);
      assert.equal(revision,"revision-fixture");
      assert.equal(signal.aborted,false);
      cancellation++;
      return {state:"terminal",reason:"authorization_cancelled"};
    },
  };
  const pending = startSupervisor(manager, {
    origin,signal:abort.signal,invitation:assert.fail,presentBrowser:() => entered.resolve(),
  });
  await entered.promise;
  abort.abort(new Error("fixture interrupted"));
  await assert.rejects(pending,/abort|interrupted/iu);
  assert.equal(cancellation,1);
});

test("IT-EDGE-HBA-07 the cross-process start lock is released when its owner crashes", async () => {
  const root = await mkdtemp(join(tmpdir(), "maister-crash-start-"));
  const path = join(root, "browser");
  const helper = new URL("../deploy/supervisor-install-lock.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { withStartCoordinator } from ${JSON.stringify(helper)};
    await withStartCoordinator(process.argv[1], async () => {
      process.send("locked");
      await new Promise(() => { setInterval(() => {}, 10_000); });
    });
  `, path], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const ended = once(child, "exit");
  try {
    const [ready] = await once(child, "message", { signal: AbortSignal.timeout(5_000) });
    assert.equal(ready, "locked");
    assert.deepEqual(await withStartCoordinator(path, assert.fail), { acquired: false });
    child.kill("SIGKILL");
    await ended;
    assert.deepEqual(await withStartCoordinator(path, () => "resumed"), { acquired: true, value: "resumed" });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await ended;
    await rm(root, { recursive: true, force: true });
  }
});

test("IT-HBA-11 explicit invitation takes precedence and enrolled restart leaves input unread", async () => {
  const origin = "https://maister.example.test";
  let enrollment = "unenrolled";
  let prompts = 0;
  const manager = {
    transition: (effect) => effect(),
    startWorkload: async () => {},
    startConnector: async () => {},
    prepareEnrollment: async () => ({ enrollment }),
    async enroll() { enrollment = "enrolled"; },
    beginBrowser: assert.fail,
    status: async () => ({ connection: "connected", instance: origin }),
  };
  const common = { origin, signal: AbortSignal.timeout(3_000) };
  await assert.rejects(startSupervisor(manager, { ...common, invitation: assert.fail }), /interactive terminal/u);
  await startSupervisor(manager, {
    ...common, invitationMode: true, presentBrowser: assert.fail,
    invitation: async () => { prompts++; return "fixture"; },
  });
  await startSupervisor(manager, { ...common, invitationMode: true, presentBrowser: assert.fail, invitation: assert.fail });
  assert.equal(prompts, 1);
});

test("IT-EDGE-HBA-07 service stop fences activation while the browser is open", async () => {
  const entered = Promise.withResolvers();
  const approved = Promise.withResolvers();
  const origin = "https://maister.example.test";
  let workloadRunning = true;
  const manager = {
    transition: (effect) => effect(),
    startWorkload: async () => {},
    workloadRunning: () => workloadRunning,
    prepareEnrollment: async () => ({ enrollment: "unenrolled" }),
    beginBrowser: async () => ({ state: "present", pollIntervalSeconds: 0, expiresAt: new Date(Date.now() + 2_000).toISOString() }),
    advanceBrowser: assert.fail,
    cancelBrowser: assert.fail,
    startConnector: assert.fail,
    pauseAdmission: async () => {},
    stopEvidence: async () => ({ quiescent: true, held: 0 }),
    stopServices: async () => { workloadRunning = false; },
  };
  const waiting = startSupervisor(manager, {
    origin, invitation: assert.fail, signal: AbortSignal.timeout(3_000),
    async presentBrowser() { entered.resolve(); await approved.promise; },
  });
  await entered.promise;
  await stopSupervisor(manager, {});
  approved.resolve();
  await assert.rejects(waiting, /workload stopped during browser authorization/u);
});
