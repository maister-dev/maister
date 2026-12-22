import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { invocationRecords, readProcessSnapshot } from "../web/test-support/process-invocation.ts";

// Standalone control. Never signal a discovered PID or use Docker for cleanup.
// Keep the ledger private so an interrupted run can be inspected independently.
const stage = process.argv[2];
assert(["allocation", "seed", "selected-seed", "browser"].includes(stage), "Choose allocation, seed, selected-seed or browser");
const seed = stage === "seed" ? "E2E seed" : "Selected browser sets";
const directory = await mkdtemp(join(tmpdir(), "maister-interrupt-"));
const child = spawn(process.execPath, [
  "--import", "tsx", "e2e/run.ts", "e2e/workbench-git.spec.ts",
  ...(stage === "seed" ? ["e2e/i18n-client-messages.spec.ts"] : []),
], {
  cwd: fileURLToPath(new URL("../web/", import.meta.url)),
  env: { ...process.env, MAISTER_TEST_EVIDENCE_DIR: directory },
  stdio: ["ignore", "pipe", "pipe"],
});
const completion = once(child, "close");
const lines = createInterface({ input: child.stdout });
const errors = createInterface({ input: child.stderr });
let invocation;
let worktrees;
let sent = false;
let unexpectedBuild = false;
let sweep;
const prepared = [];
const started = [];
const stopped = [];

function observe(line) {
  if (!line.startsWith("{")) return;
  let row;
  try {
    row = JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (stage === "browser" && !sent && row.event === "browser-authenticated" &&
      invocation && row.invocationId === invocation.id && row.worker >= 0) {
    sent = child.kill("SIGTERM");
    return;
  }
  if (row.event === "sweep-kill" && row.invocationId === invocation?.id)
    console.error(JSON.stringify({ event: row.event, role: row.role, pid: row.pid, pgid: row.pgid, signal: row.signal }));
  if (row.pid !== child.pid) return;
  if (row.msg === "e2e invocation minted") invocation = { id: row.invocationId, directory: row.ledger };
  if (row.event === "browser-worktrees") worktrees = row.worktreesRoot;
  if (row.event === "browser-preparation") prepared.push(row.label);
  if (row.event === "sweep-complete") sweep = row.outcome;
  if (row.name === "test-database" && row.phase === "ready") started.push(row.containerId);
  if (row.name === "test-database" && row.phase === "stop") stopped.push(row.containerId);
  const interrupt = stage === "allocation"
    ? row.name === "test-database" && row.phase === "container-create-start"
    : (stage === "seed" || stage === "selected-seed") && row.event === "browser-preparation" && row.label === seed;
  if (!sent && interrupt) sent = child.kill("SIGTERM");
}

lines.on("line", observe);
errors.on("line", line => {
  observe(line);
  if (stage !== "browser" && line.includes('"event":"process-registered"') && line.includes('"role":"build"')) {
    unexpectedBuild = true;
    child.kill("SIGTERM");
  }
});
console.log(JSON.stringify({ event: "interruption-start", stage, directory }));
const [code, signal] = await completion;
assert(invocation && worktrees, "Missing wrapper ownership");
assert.equal(invocation.directory, join(directory, "maister-e2e", "processes", invocation.id));
const records = await invocationRecords(invocation);
const roots = records.filter(record => record.kind === "root").map(record => record.root);
assert(roots.length, "Missing browser state registration");
for (const root of [...roots, worktrees])
  await assert.rejects(lstat(root), { code: "ENOENT" });
const processes = await readProcessSnapshot(invocation);
assert.equal(processes.filter(process => process.owned && !process.zombie).length, 0, "Surviving process");
assert.equal(started.length, 1);
assert.match(started[0], /^[0-9a-f]{64}$/);
assert.deepEqual(stopped, started, "Expected exactly one matching database stop");
const remaining = execFileSync("docker", ["ps", "-aq", "--filter", "id=" + started[0]], { encoding: "utf8" });
assert.equal(remaining.trim(), "", "Owned database container survived");
assert.deepEqual(prepared, stage === "allocation" ? [] : ["lib/db/migrate.ts", "lib/db/migrate-brain.ts", seed]);
assert(sent && !unexpectedBuild, "Missed the requested interruption boundary");
assert.equal(signal, null);
assert.equal(code, 143);
assert.equal(sweep, "clean");
console.log(JSON.stringify({ event: "interruption-verified", stage, code, sweep, roots: roots.length, prepared }));
