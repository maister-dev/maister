import type { BootedHost } from "../src/__tests__/_fixtures/boot-host";

import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { cpus, release, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import {
  bootHost,
  cleanupRuntimeRoot,
  createEnvelope,
  envelope,
  fenceFor,
  postJson,
} from "../src/__tests__/_fixtures/boot-host";
import { isSupervisorError } from "../src/types";

const fixture = "mock-acp-lifecycle.mjs";
const freshCount = 20;
const reusedCount = 30;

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

  return new BenchmarkError("unexpected_http_status");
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
  const limits = await limitsForHost();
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

      failures.push({ runId, stage, outcome, status, reason });
    }

    try {
      runtimeRoot = await mkdtemp(join(tmpdir(), "maister-acp-startup-"));
      host = await bootHost({ fixture, runtimeRoot });
      for (runId of runIds) {
        stage = "prepare";
        status = undefined;
        const fence = fenceFor(host, runId);
        const request = await createEnvelope(host, fence);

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
        const [processRecord] = host.hostState.sessionProcessesForRun(runId);

        requireEvidence(
          processRecord?.commandId === request.command.id,
          "release_command_mismatch",
        );
        requireEvidence(
          processRecord.phase === "released",
          "process_not_released",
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
    topology: "synthetic-direct-adopted-directory",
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
