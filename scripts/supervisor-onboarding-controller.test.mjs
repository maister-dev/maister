import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { withInstallationTransition } from "../deploy/supervisor-install-lock.mjs";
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
