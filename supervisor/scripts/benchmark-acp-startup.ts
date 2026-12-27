import type { BootedHost } from "../src/__tests__/_fixtures/boot-host";

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { cpus, release, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

import {
  bootHost,
  cleanupRuntimeRoot,
  createEnvelope,
  envelope,
  fenceFor,
  postJson,
} from "../src/__tests__/_fixtures/boot-host";
import { ProtectedSessionCreateResultSchema } from "../src/runtime-events";
import { isSupervisorError } from "../src/types";

import { bootDarwinBenchmarkHost } from "./isolation/darwin-benchmark-host";

type Limits = Readonly<{ p50Ms: number; p95Ms: number }>;
type Distribution = Readonly<{
  count: number;
  p50Ms: number | null;
  p95Ms: number | null;
  samplesMs: readonly number[];
  withinLimits: boolean | null;
}>;
type Failure = Readonly<{
  runId: string;
  stage: "boot" | "prepare" | "create" | "delete" | "stop" | "cleanup";
  outcome: "refused" | "timeout" | "failed";
  status?: number;
  reason: string;
  retainedRuntimeRoot?: string;
}>;

class BenchmarkError extends Error {}

function requireEvidence(
  condition: unknown,
  reason: string,
): asserts condition {
  if (!condition) throw new BenchmarkError(reason);
}

function responseFailure(body: unknown): BenchmarkError {
  if (
    body &&
    typeof body === "object" &&
    "message" in body &&
    typeof body.message === "string" &&
    /timed out|timeout/iu.test(body.message)
  )
    return new BenchmarkError("operation_timeout");

  if (
    body &&
    typeof body === "object" &&
    "code" in body &&
    typeof body.code === "string"
  )
    return new BenchmarkError(body.code);

  return new BenchmarkError("unexpected_http_status");
}

async function awaitNativeCleanup(root: string): Promise<void> {
  const deadline = performance.now() + 5000;

  while ((await readdir(root)).some((name) => name.startsWith("owned."))) {
    requireEvidence(
      performance.now() < deadline,
      "unconfirmed_native_retirement",
    );
    await delay(25);
  }
}

async function limitsForHost(): Promise<Limits | null> {
  if (process.platform === "darwin" && process.arch === "arm64")
    return { p50Ms: 160, p95Ms: 170 };
  if (process.platform === "linux" && process.arch === "x64") {
    const os = await readFile("/etc/os-release", "utf8");

    if (/^ID="?ubuntu"?$/mu.test(os) && /^VERSION_ID="?24\.04"?$/mu.test(os))
      return { p50Ms: 575, p95Ms: 650 };
  }

  return null;
}

function summarize(
  samplesMs: readonly number[],
  limits: Limits | null,
): Distribution {
  const ordered = [...samplesMs].sort((left, right) => left - right);
  const p50Ms = ordered[Math.ceil(0.5 * ordered.length) - 1] ?? null;
  const p95Ms = ordered[Math.ceil(0.95 * ordered.length) - 1] ?? null;

  return {
    count: samplesMs.length,
    p50Ms,
    p95Ms,
    samplesMs,
    withinLimits:
      limits && p50Ms !== null && p95Ms !== null
        ? p50Ms <= limits.p50Ms && p95Ms <= limits.p95Ms
        : null,
  };
}

/** From supervisor/ run env -i PATH="$PATH" HOME="$emptyDir" node --import tsx scripts/benchmark-acp-startup.ts. */
async function benchmark(): Promise<void> {
  const args = process.argv.slice(2);

  requireEvidence(
    args.every((arg) => arg === "--darwin-offline" || arg === "--smoke") &&
      new Set(args).size === args.length,
    "unsupported_benchmark_arguments",
  );
  const offline = args.includes("--darwin-offline");
  const smoke = args.includes("--smoke");

  requireEvidence(!offline || process.platform === "darwin", "darwin_required");
  const fixture = offline ? "darwin-offline-acp.c" : "mock-acp-lifecycle.mjs";
  const freshCount = smoke ? 1 : 20;
  const reusedCount = smoke ? 1 : 30;

  requireEvidence(process.env.HOME, "temporary_home_required");
  requireEvidence(
    (await readdir(process.env.HOME)).length === 0,
    "empty_home_required",
  );
  requireEvidence(
    Object.keys(process.env).every((key) =>
      ["HOME", "PATH", "TMPDIR", "__CF_USER_TEXT_ENCODING"].includes(key),
    ),
    "clean_environment_required",
  );
  const revision = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const limits = offline || smoke ? null : await limitsForHost();
  const failures: Failure[] = [];
  const fresh: number[] = [];
  const reused: number[] = [];
  let warmupMs: number | null = null;
  let attempted = 0;
  let deleted = 0;
  let hostsStopped = 0;
  let rootsRemoved = 0;

  async function measureHost(runIds: readonly string[]): Promise<void> {
    let runId = runIds[0];
    let stage: Failure["stage"] = "boot";
    let status: number | undefined;
    let host: BootedHost | undefined;
    let runtimeRoot: string | undefined;

    function recordFailure(error: unknown): void {
      const reason =
        error instanceof BenchmarkError
          ? error.message
          : isSupervisorError(error)
            ? error.code
            : "operation_failed";
      const outcome =
        status === 408 ||
        status === 504 ||
        (error instanceof Error &&
          /timed out|timeout/iu.test(error.name + error.message))
          ? "timeout"
          : status && status >= 400 && status < 500
            ? "refused"
            : "failed";

      failures.push({
        runId,
        stage,
        outcome,
        status,
        reason,
        ...(stage === "cleanup" && runtimeRoot
          ? { retainedRuntimeRoot: runtimeRoot }
          : {}),
      });
    }

    try {
      runtimeRoot = await mkdtemp(
        offline ? "/tmp/ms-b." : join(tmpdir(), "maister-acp-startup-"),
      );
      const enforced = offline
        ? await bootDarwinBenchmarkHost(runtimeRoot)
        : null;

      host = enforced?.host ?? (await bootHost({ fixture, runtimeRoot }));
      for (runId of runIds) {
        stage = "prepare";
        status = undefined;
        const nativeFence = {
          runId: randomUUID(),
          hostKey: host.hostState.hostKey,
          assignmentId: randomUUID(),
          assignmentEpoch: 1,
        };
        const fence = enforced ? nativeFence : fenceFor(host, runId);
        const request = enforced
          ? await enforced.prepare(nativeFence)
          : await createEnvelope(host, fence);

        stage = "create";
        attempted++;
        const start = performance.now();
        const launched = await postJson(`${host.url}/sessions`, request);
        const elapsed = performance.now() - start;

        status = launched.status;
        if (status !== 201) throw responseFailure(launched.body);
        const {
          sessionId,
          acpSessionId,
        }: {
          sessionId: unknown;
          acpSessionId: unknown;
        } = launched.body ?? {};

        requireEvidence(
          typeof sessionId === "string" && sessionId.length > 0,
          "missing_session_id",
        );
        requireEvidence(
          typeof acpSessionId === "string" && acpSessionId.length > 0,
          "missing_acp_session_id",
        );
        const live = host.registry.get(sessionId);

        requireEvidence(
          live?.acpSessionId === acpSessionId,
          "session_mismatch",
        );
        requireEvidence(
          live.record.createdByCommandId === request.command.id,
          "command_mismatch",
        );
        const applied = enforced
          ? ProtectedSessionCreateResultSchema.parse(launched.body)
              .isolationApplied
          : null;

        if (applied)
          requireEvidence(
            host.hostState.isolation.get(applied.executionId)?.phase ===
              "applied",
            "missing_isolation_application",
          );
        if (runId === "warmup") warmupMs = elapsed;
        else if (runId.startsWith("fresh-")) fresh.push(elapsed);
        else reused.push(elapsed);

        stage = "delete";
        status = undefined;
        const stopped = await postJson(
          `${host.url}/sessions/${sessionId}`,
          envelope("session.delete", fence),
          "DELETE",
        );

        status = stopped.status;
        if (status !== 204) throw responseFailure(stopped.body);
        const [processRecord] = host.hostState.sessionProcessesForRun(
          fence.runId,
        );

        requireEvidence(
          processRecord?.commandId === request.command.id,
          "release_command_mismatch",
        );
        requireEvidence(
          processRecord.phase === "released",
          "process_not_released",
        );
        if (applied)
          requireEvidence(
            host.hostState.isolation.get(applied.executionId)
              ?.retirement_kind === "scope_empty",
            "isolation_scope_not_retired",
          );
        deleted++;
      }
    } catch (error) {
      recordFailure(error);
    } finally {
      status = undefined;
      if (host) {
        stage = "stop";
        try {
          await host.stop();
          hostsStopped++;
        } catch (error) {
          recordFailure(error);
        }
      }
      if (runtimeRoot) {
        stage = "cleanup";
        try {
          if (offline) await awaitNativeCleanup(runtimeRoot);
          await cleanupRuntimeRoot(runtimeRoot);
          rootsRemoved++;
        } catch (error) {
          recordFailure(error);
        }
      }
    }
  }

  // Never replace a failed sample or continue a cohort with an uncertain owner.
  for (let i = 0; i < freshCount && failures.length === 0; i++)
    await measureHost([`fresh-${i}`]);
  if (failures.length === 0)
    await measureHost([
      "warmup",
      ...Array.from({ length: reusedCount }, (_, i) => `repeat-${i}`),
    ]);

  const valid =
    failures.length === 0 &&
    warmupMs !== null &&
    fresh.length === freshCount &&
    reused.length === reusedCount &&
    deleted === attempted &&
    hostsStopped === freshCount + 1 &&
    rootsRemoved === hostsStopped;
  const freshHostFirstLaunch = summarize(fresh, limits);
  const reusedHostNewLaunch = summarize(reused, limits);
  const report = {
    revision,
    node: process.version,
    os: process.platform,
    kernel: release(),
    arch: process.arch,
    cpu: cpus()[0].model,
    uid: process.geteuid?.(),
    fixture,
    topology: offline
      ? "synthetic-darwin-developer-launchd-worktree"
      : "synthetic-direct-adopted-directory",
    mode: smoke ? "smoke" : "benchmark",
    valid,
    attempted,
    deleted,
    hostsStopped,
    rootsRemoved,
    failures,
    limits,
    warmupMs,
    freshHostFirstLaunch,
    reusedHostNewLaunch,
  };

  process.stdout.write(`${JSON.stringify(report)}\n`);
  if (
    !valid ||
    freshHostFirstLaunch.withinLimits === false ||
    reusedHostNewLaunch.withinLimits === false
  )
    process.exitCode = 1;
}

try {
  await benchmark();
} catch (error) {
  const reason =
    error instanceof BenchmarkError ? error.message : "benchmark_setup_failed";

  process.stderr.write(`${JSON.stringify({ valid: false, reason })}\n`);
  process.exitCode = 1;
}
