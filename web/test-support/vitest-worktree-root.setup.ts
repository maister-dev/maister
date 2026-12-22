import { mkdir } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { clearInterval, setInterval } from "node:timers";

import { afterAll, beforeEach } from "vitest";

import { invocationFromEnvironment, registerRoot } from "./process-invocation";
import {
  cleanupTestWorktrees,
  createTestWorktreesRoot,
  vitestGraphRoot,
} from "./worktree-test-root";

const invocationId = `${process.env.MAISTER_TEST_WORKTREE_INVOCATION_ID ?? "vitest"}-${process.pid}`;
const worktreesRoot = createTestWorktreesRoot("vitest", invocationId);
const graphRoot = vitestGraphRoot();
const originalWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;
const originalCaseName = process.env.MAISTER_TEST_CASE_NAME;

if (process.env.MAISTER_TEST_RESOURCE_METRICS === "1") {
  const started = performance.now();
  const cpu = process.cpuUsage();
  const peak = process.memoryUsage();
  let samples = 1;
  const sample = (): void => {
    const current = process.memoryUsage();

    samples++;
    for (const key of Object.keys(peak) as (keyof NodeJS.MemoryUsage)[])
      peak[key] = Math.max(peak[key], current[key]);
  };
  const interval = setInterval(sample, 1_000).unref();

  afterAll(() => {
    clearInterval(interval);
    sample();
    process.stderr.write(
      JSON.stringify({
        event: "vitest-worker-resources",
        observationId: process.env.MAISTER_TEST_OBSERVATION_ID,
        invocationId: process.env.MAISTER_TEST_WORKTREE_INVOCATION_ID,
        worker: process.env.VITEST_WORKER_ID,
        pid: process.pid,
        elapsedMs: Math.round(performance.now() - started),
        cpuMicroseconds: process.cpuUsage(cpu),
        peakBytes: peak,
        samples,
      }) + "\n",
    );
  });
}

beforeEach((context) => {
  process.env.MAISTER_TEST_CASE_NAME = context.task.name;
});

process.env.MAISTER_WORKTREES_ROOT = worktreesRoot;
const invocation = invocationFromEnvironment();

if (invocation) {
  await mkdir(worktreesRoot, { recursive: true });
  await registerRoot(invocation, worktreesRoot, "worktrees");
}

// Separate hooks ensure either root is still retired if the other fails.
afterAll(() => cleanupTestWorktrees(graphRoot));

afterAll(async () => {
  try {
    await cleanupTestWorktrees(worktreesRoot);
  } finally {
    if (originalCaseName === undefined)
      delete process.env.MAISTER_TEST_CASE_NAME;
    else process.env.MAISTER_TEST_CASE_NAME = originalCaseName;
    if (originalWorktreesRoot === undefined) {
      delete process.env.MAISTER_WORKTREES_ROOT;
    } else {
      process.env.MAISTER_WORKTREES_ROOT = originalWorktreesRoot;
    }
  }
});
