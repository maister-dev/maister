import type { Logger } from "pino";
import type { AdapterRuntime } from "../adapter-registry";
import type {
  AdapterSmokeCacheRead,
  ConversationInstallation,
} from "../adapter-smoke-cache";
import type { RunnerLaunch, SupervisorDiagnosticsResponse } from "../types";

import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import os from "node:os";
import { delimiter, join } from "node:path";

import { ConversationSessionSchema } from "../../../runtime/conversation-session";
import {
  type ConversationSmokeV1,
  conversationPolicyDigest,
  freshConversationSmoke,
} from "../../../runtime/conversation-smoke";
import { redactEvidenceText } from "../../../runtime/evidence-redaction";
import { runnerSmokeProfileDigest } from "../../../runtime/runner-smoke-profile";
import { listAdapterRuntimes, resolveAdapterBinary } from "../adapter-registry";
import {
  adapterSmokeCachePath,
  isMissingFile,
  readAdapterSmokeCache,
  readConversationSmokeCache,
  smokeDiagnosticForAdapter,
} from "../adapter-smoke-cache";
import { allowedMcpDigests, probeHostGhCliReadiness } from "../mcp-workload";
import * as conversationScope from "../conversation-scope";
import {
  bundledWindowsAdapter,
  nativeAdapterLaunch,
  windowsExecutableCandidates,
} from "../native-adapter-launch";
import { SupervisorError } from "../types";
import { nativeEnvironment } from "../workspace-adapter-environment";

const DIAGNOSTIC_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DIAGNOSTIC_ENV_REFS: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "DASHSCOPE_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_PROJECT",
  "OPENAI_API_KEY",
  "ZAI_API_KEY",
];

const VERSION_PROBE_MAX_OUTPUT_CHARS = 4_096;

const PROBE_ALLOWED_ENV_NAMES = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "TZ",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "SystemRoot",
  "SYSTEMROOT",
  "PATHEXT",
]);

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);

    if (!info.isFile()) return false;
    await access(candidate, fsConstants.X_OK);

    return true;
  } catch {
    return false;
  }
}

async function findExecutablePath(binary: string): Promise<string | null> {
  const bundled = bundledWindowsAdapter(binary);

  if (bundled) return (await isExecutableFile(bundled)) ? bundled : null;
  const candidates =
    binary.includes("/") || binary.includes("\\")
      ? [binary]
      : (process.env.PATH ?? "")
          .split(delimiter)
          .filter(Boolean)
          .map((entry) => join(entry, binary));

  for (const candidate of candidates.flatMap(windowsExecutableCandidates)) {
    if (await isExecutableFile(candidate)) return candidate;
  }

  return null;
}

function diagnosticEnvRefs(): SupervisorDiagnosticsResponse["envRefs"] {
  const configured = (process.env.MAISTER_DIAGNOSTIC_ENV_REFS ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => DIAGNOSTIC_ENV_NAME_RE.test(name));
  const names = Array.from(new Set([...DIAGNOSTIC_ENV_REFS, ...configured]));

  return names
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({
      name,
      present: Boolean(process.env[name]),
    }));
}

function sanitizedProbeEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(nativeEnvironment(process.env)).filter(
      ([name]) =>
        PROBE_ALLOWED_ENV_NAMES.has(name) ||
        name.startsWith("LC_") ||
        name.startsWith("XDG_"),
    ),
  );
}

function appendBounded(current: string, chunk: Buffer, limit: number): string {
  if (current.length >= limit) return current;

  return (current + chunk.toString("utf8")).slice(0, limit);
}

async function probeAdapterVersion(
  runtime: AdapterRuntime,
  binary: string,
  configuredBinary: string,
): Promise<{ version: string | null; error: string | null }> {
  const args = runtime.versionProbeArgs;

  if (!args) return { version: null, error: null };

  return new Promise((resolveP) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let timer: ReturnType<typeof setTimeout>;
    let killWaitTimer: ReturnType<typeof setTimeout> | undefined;
    const launch = nativeAdapterLaunch(configuredBinary, args);
    const child = spawn(
      launch.binary === configuredBinary ? binary : launch.binary,
      launch.arguments,
      {
        env: sanitizedProbeEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        ...(process.platform !== "win32" ? { detached: true } : {}),
      },
    );
    const settle = (result: {
      version: string | null;
      error: string | null;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killWaitTimer) clearTimeout(killWaitTimer);
      resolveP(result);
    };

    timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid !== undefined && process.platform !== "win32") {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already exited */
        }
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (
        child.pid === undefined ||
        child.exitCode !== null ||
        child.signalCode !== null
      ) {
        settle({ version: null, error: "version probe timed out" });

        return;
      }
      child.once("exit", () => {
        settle({ version: null, error: "version probe timed out" });
      });
      killWaitTimer = setTimeout(() => {
        settle({ version: null, error: "version probe timed out" });
      }, 500);
      killWaitTimer.unref();
    }, 1_000);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk, VERSION_PROBE_MAX_OUTPUT_CHARS);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk, VERSION_PROBE_MAX_OUTPUT_CHARS);
    });
    child.once("error", (err) => {
      settle({ version: null, error: redactEvidenceText(err.message).text });
    });
    child.once("close", (code, signal) => {
      if (timedOut) {
        settle({ version: null, error: "version probe timed out" });

        return;
      }
      if (code !== 0) {
        const safeStderr = redactEvidenceText(stderr.trim()).text.slice(0, 512);
        const exitDesc = signal
          ? `killed by ${signal}`
          : `exited ${code ?? "unknown"}`;

        settle({
          version: null,
          error: safeStderr
            ? `version probe ${exitDesc}: ${safeStderr}`
            : `version probe ${exitDesc}`,
        });

        return;
      }

      const rawVersion =
        (stdout.trim() || stderr.trim()).split(/\r?\n/)[0]?.trim() || null;
      const version = rawVersion
        ? redactEvidenceText(rawVersion).text.slice(0, 256)
        : null;

      settle({ version, error: null });
    });
  });
}

// The private launcher loads the installed ACP package directly. Running a
// different executable from PATH cannot attest to that version.
export async function conversationAdapterVersion(): Promise<string | null> {
  if (
    os.platform() !== "linux" ||
    resolveAdapterBinary({ adapter: "claude" }).source === "override"
  )
    return null;
  try {
    return conversationScope.conversationAdapterPackageVersion();
  } catch {
    // A missing or incompatible adapter must never qualify the private purpose.
    return null;
  }
}

type ConversationHost = ConversationInstallation &
  Readonly<{ runtimeRoot: string }>;

export async function currentConversationSmoke(
  host: ConversationHost,
): Promise<ConversationSmokeV1 | null> {
  const cachePath = adapterSmokeCachePath(host.runtimeRoot);
  const evidence = await readConversationSmokeCache(cachePath, host);

  if (!evidence) return null;
  if (evidence.adapterVersion !== (await conversationAdapterVersion()))
    return null;
  // A newer or in-flight probe supersedes the previous success even during
  // the binary check. Re-read the atomically published receipt first.
  const latest = await readConversationSmokeCache(cachePath, host);

  if (!latest || latest.adapterVersion !== evidence.adapterVersion) return null;

  if (latest.status === "ok") {
    if (!freshConversationSmoke(latest, new Date())) {
      return { ...latest, status: "stale" };
    }
    try {
      conversationScope.conversationRuntime();
    } catch {
      return null;
    }
  }

  return latest;
}

/** Do not mutate the shared diagnostics snapshot or cache a private receipt in it. */
export async function withConversationDiagnostics(
  snapshot: SupervisorDiagnosticsResponse,
  host: ConversationHost,
): Promise<SupervisorDiagnosticsResponse> {
  const conversationV1 = await currentConversationSmoke(host);
  if (!conversationV1) return snapshot;

  return {
    ...snapshot,
    adapters: snapshot.adapters.map(adapter => adapter.id !== "claude" ? adapter : {
      ...adapter,
      ...(conversationV1.status === "ok" ? { available: true, error: null } : {}),
      version: conversationV1.adapterVersion,
      smoke: { ...adapter.smoke, conversationV1 },
    }),
  };
}

export async function assertConversationSmokeReady(
  input: ConversationHost & Readonly<{ runner: RunnerLaunch; isolationPolicyDigest: string }>,
): Promise<void> {
  const runner = ConversationSessionSchema.shape.runner.safeParse(input.runner);
  const evidence = runner.success && await currentConversationSmoke(input);

  if (
    !runner.success || !evidence || evidence.status !== "ok" ||
    evidence.runnerProfileDigest !== runnerSmokeProfileDigest(runner.data) ||
    evidence.policyDigest !== conversationPolicyDigest(input.isolationPolicyDigest)
  ) {
    throw new SupervisorError("EXECUTOR_UNAVAILABLE", "Conversation isolation evidence is unavailable", {
      details: { reason: "isolation_unavailable" },
    });
  }
}

async function diagnoseAdapterBinary(
  runtime: AdapterRuntime,
  smokeCache: AdapterSmokeCacheRead,
  logger: Logger,
): Promise<SupervisorDiagnosticsResponse["adapters"][number]> {
  const resolution = resolveAdapterBinary({ adapter: runtime.id });
  const smoke = smokeDiagnosticForAdapter(runtime.id, smokeCache);

  const isOverride = resolution.source === "override";
  const source: "path" | "override" = isOverride ? "override" : "path";
  const executablePath = await findExecutablePath(resolution.binary);
  const versionProbe = executablePath
    ? await probeAdapterVersion(runtime, executablePath, resolution.binary)
    : { version: null, error: null };
  const available =
    executablePath !== null && !versionProbe.error && smoke.status !== "error";
  const error =
    executablePath === null
      ? isOverride
        ? `adapter override is not executable: ${resolution.binary}`
        : `adapter binary not found on PATH: ${resolution.binary}`
      : (versionProbe.error ??
        (smoke.status === "error" ? smoke.reason : null));
  const diagnostic = {
    id: runtime.id,
    binary: resolution.binary,
    source,
    path: executablePath ?? (isOverride ? resolution.binary : null),
    available,
    version: versionProbe.version,
    error,
    smoke,
  };

  logger.debug(
    {
      adapter: runtime.id,
      source,
      available,
      smokeStatus: smoke.status,
      staleReason: smoke.readOnlySession.staleReason,
    },
    "adapter diagnostics computed",
  );

  return diagnostic;
}

// ADR-224: one full host probe. `startedAt` becomes `checkedAt`, so a cached
// snapshot reports when its probe began, not when it was served.
export async function computeSupervisorDiagnostics(
  runtimeRoot: string,
  logger: Logger,
  startedAt: number,
  softwareRelease: string,
): Promise<SupervisorDiagnosticsResponse> {
  const smokeCache = await readAdapterSmokeCache(
    adapterSmokeCachePath(runtimeRoot),
  );

  return {
    status: "ready",
    version: softwareRelease,
    checkedAt: new Date(startedAt).toISOString(),
    adapters: await Promise.all(
      listAdapterRuntimes().map((runtime) =>
        diagnoseAdapterBinary(runtime, smokeCache, logger),
      ),
    ),
    envRefs: diagnosticEnvRefs(),
    workloadReadiness: {
      ghCli: await probeHostGhCliReadiness(),
      allowedMcpDigests: allowedMcpDigests(),
    },
  };
}

// ADR-224 DIAG-07: the smoke cache is rewritten by an external script, so its
// mtime is the snapshot's source version; an absent file is `null`.
export async function smokeCacheVersion(
  runtimeRoot: string,
  logger: Logger,
): Promise<number | null> {
  try {
    return (await stat(adapterSmokeCachePath(runtimeRoot))).mtimeMs;
  } catch (err) {
    // A missing file is normal; any other failure is a host fault, so it is
    // logged before the version degrades to `null`.
    if (!isMissingFile(err)) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "adapter smoke cache cannot be inspected; treating the file as absent",
      );
    }

    return null;
  }
}
