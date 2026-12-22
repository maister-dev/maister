import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  assertInvocationReleased, createInvocation, fixtureProcessEnvironment, FIXTURE_WATCHDOG,
  registerSpawnedProcess, releaseInvocation, signalInvocationProcess,
} from "../web/test-support/process-invocation.ts";
import { retainLaneReaper } from "../web/test-support/lane-reaper.ts";

const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
assert.equal(process.argv.length, 3, "Provide an installed sibling Git worktree root");
const peer = await realpath(process.argv[2]);
const gitPath = (cwd, option) => realpath(execFileSync("git", ["rev-parse", "--path-format=absolute", option],
  { cwd, encoding: "utf8" }).trim());
assert.equal(await gitPath(peer, "--show-toplevel"), peer);
assert.notEqual(root, peer);
assert.equal(await gitPath(peer, "--git-common-dir"), await gitPath(root, "--git-common-dir"));

const directory = await mkdtemp(join(tmpdir(), "maister-template-proof-"));
const fixture = fileURLToPath(new URL("./template-owner-worker.mjs", import.meta.url));
const workers = [];
const failures = [];
const deadline = AbortSignal.timeout(90_000);

async function start(tree, value) {
  const invocation = await createInvocation(directory);
  const child = spawn(process.execPath, ["--import", FIXTURE_WATCHDOG, "--import", "tsx", fixture, String(value)], {
    cwd: join(tree, "web"), detached: true, env: { ...process.env, ...await fixtureProcessEnvironment(invocation) },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  const closed = once(child, "close");
  const ready = Promise.race([once(child, "message", { signal: deadline }), closed.then(() => [null])]);
  void ready.catch(() => {});
  const worker = { child, invocation, closed, released: false };
  workers.push(worker);
  const record = await registerSpawnedProcess(invocation, {
    role: "fixture", caseName: "template-peer", rootRole: "invocation", root: null, bootId: invocation.id, logFile: null,
  }, child);
  worker.identity = record.identity;
  const [data] = await ready;
  assert.equal(data?.value, value, "Template worker did not reach its committed write");
  assert.match(data.container, /^[a-f0-9]{64}$/);
  assert.match(data.name, /^\/case_[a-f0-9]{32}$/);
  worker.data = data;
  return worker;
}

async function release(worker) {
  const errors = await releaseInvocation(worker.invocation, "template-proof");
  worker.released = true;
  return errors;
}

// The parent holds the same Ryuk lease as a real lane. Worker death must
// surface as a failed lane, with independently verified physical containment.
await retainLaneReaper(deadline);
try {
  const first = await start(root, 1);
  const second = await start(peer, 2);
  assert.notEqual(first.data.container, second.data.container);
  assert.notEqual(first.data.name, second.data.name);
  await signalInvocationProcess(first.invocation, first.identity, "SIGKILL");
  assert.deepEqual(await first.closed, [null, "SIGKILL"]);
  const errors = await release(first);
  assert.equal(errors.length, 1, "Expected exactly one leaked database after SIGKILL");
  assert.match(errors[0].message, /^template-proof leaked 1 container\(s\); terminal cleanup removed/);
  await assertInvocationReleased(first.invocation);
  deadline.throwIfAborted();
  second.child.send("check");
  assert.deepEqual(await Promise.race([second.closed, once(deadline, "abort")]), [0, null]);
  assert.deepEqual(await release(second), []);
  await assertInvocationReleased(second.invocation);
  console.log(JSON.stringify({ event: "template-isolation-verified", killed: first.invocation.id,
    retained: second.invocation.id, expectedWorkerFailure: "SIGKILL", siblingReadback: 2 }));
} catch (error) {
  failures.push(error);
} finally {
  for (const worker of workers.filter(item => !item.released)) {
    try {
      if (worker.child.exitCode === null && worker.child.signalCode === null) {
        if (worker.identity) await signalInvocationProcess(worker.invocation, worker.identity, "SIGKILL");
        else worker.child.kill("SIGKILL");
        await worker.closed;
      }
      failures.push(...await release(worker));
    } catch (error) {
      failures.push(error);
    }
  }
}
if (failures.length) throw new AggregateError(failures, "Template isolation failed");
