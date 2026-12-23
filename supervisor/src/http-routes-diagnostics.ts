import type { FastifyInstance } from "fastify";
import type { Logger } from "pino";
import type { HostState } from "./host-state";
import type {
  CommandRunner,
  RegisterRoutesOptions,
} from "./http-route-helpers";
import type { ModelCatalogCache } from "./model-catalog/cache";
import type { ModelSourceRegistry } from "./model-catalog/registry";
import type { SessionRegistry } from "./registry";
import type { SupervisorRelease } from "./release-manifest";
import type { RuntimeEventSubscribers } from "./runtime-event-subscribers";
import type { WorkspaceSources } from "./workspace-source";

import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";

import { z } from "zod";

import { redactEvidenceText } from "../../runtime/evidence-redaction";
import {
  CAPABILITY_PROFILE_HEADER,
  EXECUTION_HOST_CAPABILITY_VARY,
  EXECUTION_HOST_KEY_HEADER,
  EXECUTION_ISOLATION_HEADER,
  OPERATIONAL_WORKSPACE_HEADER,
  WORKSPACE_GIT_RECOVERY_HEADER,
  WORKSPACE_OUTPUT_VERIFICATION_HEADER,
} from "../../runtime/execution-host-address";
import {
  isMcpPreparationPayload,
  type McpPreparationRequest,
} from "../../runtime/mcp-distribution";

import {
  listAdapterRuntimes,
  resolveAdapterBinary,
  type AdapterRuntime,
} from "./adapter-registry";
import {
  adapterSmokeCachePath,
  isMissingFile,
  readAdapterSmokeCache,
  smokeDiagnosticForAdapter,
  type AdapterSmokeCacheRead,
} from "./adapter-smoke-cache";
import { executionHostCapabilities } from "./data-plane-capabilities";
import { createDiagnosticsCache } from "./diagnostics-cache";
import { applyFence } from "./execution-fence";
import { HostRuntimeEventError } from "./host-runtime-errors";
import { EXECUTION_HOST_PROTOCOL_VERSION } from "./host-state";
import {
  countSessionsByStatus,
  parseCommandBody,
  parseDiagnosticsRefresh,
  parseHealthStreamOption,
} from "./http-route-helpers";
import { probeMcpServer } from "./mcp-probe";
import {
  allowedMcpDigests,
  prepareWorkloadMcp,
  probeHostGhCliReadiness,
  workloadMcpServer,
} from "./mcp-workload";
import { resolveModelCatalog } from "./model-catalog/resolve";
import { ModelCatalogDraftSchema } from "./model-catalog/types";
import {
  bundledWindowsAdapter,
  nativeAdapterLaunch,
  windowsExecutableCandidates,
} from "./native-adapter-launch";
import {
  EnvRefsRequestSchema,
  McpProbeRequestSchema,
  SupervisorError,
  type SupervisorDiagnosticsResponse,
  type SupervisorHealthResponse,
} from "./types";
import { currentIsolationCapability } from "./workload-profile";
import { nativeEnvironment } from "./workspace-adapter-environment";

const DIAGNOSTICS_TTL_MS = 30_000;
const DIAGNOSTICS_STALE_WHILE_REVALIDATE_MS = 300_000;
const SUPERVISOR_STARTED_AT_MS = Date.now();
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

async function computeSupervisorDiagnostics(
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

async function smokeCacheVersion(
  runtimeRoot: string,
  logger: Logger,
): Promise<number | null> {
  try {
    return (await stat(adapterSmokeCachePath(runtimeRoot))).mtimeMs;
  } catch (err) {
    if (!isMissingFile(err)) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "adapter smoke cache cannot be inspected; treating the file as absent",
      );
    }

    return null;
  }
}

export function registerDiagnosticRoutes(deps: {
  app: FastifyInstance;
  opts: RegisterRoutesOptions;
  registry: SessionRegistry;
  hostState: HostState;
  runtimeRoot: string;
  softwareRelease: string;
  installedRelease: SupervisorRelease | null;
  workspaceSources: WorkspaceSources;
  runtimeEventSubscribers: RuntimeEventSubscribers;
  mcRegistry: ModelSourceRegistry;
  mcCache: ModelCatalogCache;
  runner: CommandRunner;
  fenceLog: Logger;
  logger: Logger;
}): void {
  const {
    app,
    opts,
    registry,
    hostState,
    runtimeRoot,
    softwareRelease,
    installedRelease,
    workspaceSources,
    runtimeEventSubscribers,
    mcRegistry,
    mcCache,
    runner,
    fenceLog,
    logger,
  } = deps;

  app.get("/health", async (req, reply) => {
    const includeStream = parseHealthStreamOption(req.query);

    if (!hostState.runtimeStorageAvailable()) {
      reply.status(503).send({
        code: "EXECUTOR_UNAVAILABLE",
        message: "runtime storage requires repair",
        details: { reason: "runtime_storage_unavailable" },
      });

      return;
    }
    let stream: SupervisorHealthResponse["stream"];

    if (includeStream) {
      try {
        stream = {
          ...hostState.runtimeEventHealthSnapshot(),
          ...runtimeEventSubscribers.counters(),
        };
      } catch (cause) {
        logger.warn({ err: cause }, "runtime-event-health-snapshot-failed");
        const storageBroken =
          cause instanceof HostRuntimeEventError &&
          cause.reason === "runtime_storage_unavailable";

        throw new SupervisorError(
          "EXECUTOR_UNAVAILABLE",
          storageBroken
            ? "runtime event health snapshot requires storage repair"
            : "runtime event health snapshot is unavailable",
          {
            cause,
            details: {
              reason: storageBroken
                ? "runtime_storage_unavailable"
                : "stream_health_unavailable",
            },
          },
        );
      }
    }

    const body: SupervisorHealthResponse = {
      status: "ready",
      host: {
        hostKey: hostState.hostKey,
        bootId: hostState.bootId,
        protocolVersion: EXECUTION_HOST_PROTOCOL_VERSION,
      },
      version: softwareRelease,
      uptimeMs: Math.max(0, Date.now() - SUPERVISOR_STARTED_AT_MS),
      checkedAt: new Date().toISOString(),
      sessions: countSessionsByStatus(registry.list()),
      ...(stream === undefined ? {} : { stream }),
    };

    reply.status(200).send(body);
  });

  app.get("/capabilities", async (req, reply) => {
    const profileV2 = req.headers[CAPABILITY_PROFILE_HEADER] === "2";
    const capabilities = executionHostCapabilities({
      identity: profileV2
        ? {
            hostKey: hostState.hostKey,
            bootId: hostState.bootId,
            storeId: hostState.storeId,
          }
        : undefined,
      logger,
    });

    logger.info(
      {
        profileVersion: profileV2 ? 2 : 1,
        eventStream: capabilities.eventStream,
        asyncPrompt: capabilities.asyncPrompt,
        runtimeObjects: capabilities.runtimeObjects,
        structuredAskQualified: capabilities.structuredAskMediaVersion === 2,
      },
      "execution-host-capabilities-read",
    );
    reply.header("Vary", EXECUTION_HOST_CAPABILITY_VARY.join(", "));
    const isolation =
      profileV2 &&
      req.headers[EXECUTION_ISOLATION_HEADER] === "1" &&
      req.headers[EXECUTION_HOST_KEY_HEADER] === hostState.hostKey
        ? currentIsolationCapability(
            hostState,
            installedRelease,
            opts.verifiedIsolation,
          )
        : undefined;
    const companyWorkspaceEnabled =
      Boolean(opts.companyWorkspaceEnabled) ||
      process.env.MAISTER_COMPANY_WORKSPACE_ENABLED === "1" ||
      hostState.countActiveCompanyBindings() > 0;
    const canPrepare =
      req.headers[EXECUTION_HOST_KEY_HEADER] === hostState.hostKey &&
      (workspaceSources.size > 0 ||
        Boolean(process.env.MAISTER_WORKSPACE_DIRECTORIES) ||
        companyWorkspaceEnabled);

    reply.status(200).send({
      ...capabilities,
      ...(isolation ? { isolation } : {}),
      ...(profileV2 && req.headers[WORKSPACE_OUTPUT_VERIFICATION_HEADER] === "1"
        ? { workspaceOutputVerification: 1 }
        : {}),
      ...(canPrepare
        ? {
            workspaceProtocol: [1],
            workspaceSyncResolver: 1,
            ...(profileV2 && req.headers[WORKSPACE_GIT_RECOVERY_HEADER] === "1"
              ? { workspaceGitRecovery: 1 }
              : {}),
            ...(profileV2 && req.headers[OPERATIONAL_WORKSPACE_HEADER] === "1"
              ? {
                  operationalWorkspace: {
                    version: 1,
                    diagnosticArchive: true,
                    worktreeBranch: true,
                    companyWorkspace: companyWorkspaceEnabled,
                  },
                }
              : {}),
          }
        : {}),
    });
  });

  const diagnostics = createDiagnosticsCache<SupervisorDiagnosticsResponse>({
    ttlMs: opts.diagnosticsCacheTtlMs ?? DIAGNOSTICS_TTL_MS,
    staleWhileRevalidateMs:
      opts.diagnosticsStaleWhileRevalidateMs ??
      DIAGNOSTICS_STALE_WHILE_REVALIDATE_MS,
    now: Date.now,
    compute: (startedAt) =>
      computeSupervisorDiagnostics(
        runtimeRoot,
        logger,
        startedAt,
        softwareRelease,
      ),
    sourceVersion: () => smokeCacheVersion(runtimeRoot, logger),
    logger: logger.child({ component: "diagnostics.cache" }),
  });

  app.get("/diagnostics", async (req, reply) => {
    const refresh = parseDiagnosticsRefresh(req.query);

    logger.debug({ refresh }, "http GET /diagnostics");
    reply.status(200).send(await diagnostics.get({ force: refresh }));
  });

  app.post("/diagnostics/env-refs", async (req, reply) => {
    const names = Array.from(
      new Set(EnvRefsRequestSchema.parse(req.body).names),
    );

    logger.info({ count: names.length }, "http POST /diagnostics/env-refs");

    reply.status(200).send({
      refs: names.map((name) => ({
        name,
        present: Boolean(process.env[name]),
      })),
    });
  });

  app.post("/model-catalog/resolve", async (req, reply) => {
    const draft = ModelCatalogDraftSchema.parse(req.body);

    if (!draft.force) {
      const hit = mcCache.get(draft);

      if (hit) {
        logger.info(
          {
            adapter: draft.adapter,
            provider: draft.provider.kind,
            cache: "hit",
            status: 200,
          },
          "http POST /model-catalog/resolve",
        );
        reply.status(200).send(hit);

        return;
      }
    }

    const result = await resolveModelCatalog(draft, mcRegistry, { logger });

    mcCache.set(draft, result);
    logger.info(
      {
        adapter: draft.adapter,
        provider: draft.provider.kind,
        cache: draft.force ? "force" : "miss",
        models: result.models.length,
        sources: result.sources.map((s) => `${s.kind}:${s.status}`),
        status: 200,
      },
      "http POST /model-catalog/resolve",
    );
    reply.status(200).send(result);
  });

  app.post("/mcp/prepare", async (req, reply) => {
    const schema = z.custom<McpPreparationRequest>(isMcpPreparationPayload);
    const parsed = parseCommandBody(req.body, "mcp.prepare", schema, {
      route: "POST /mcp/prepare",
    });
    const { refId, ...distribution } = parsed.payload;

    await runner.runCommand({
      reply,
      parsed,
      kind: "mcp.prepare",
      execute: async () => {
        const assertCurrent = () => {
          applyFence({
            state: hostState,
            fence: parsed.envelope.fence,
            logger: fenceLog,
          });
        };
        const prepared = await prepareWorkloadMcp(
          distribution,
          runtimeRoot,
          assertCurrent,
        );

        logger.info(
          {
            refId,
            digest: distribution.artifactDigest,
            cacheHit: prepared.cacheHit,
            commandId: parsed.envelope.command.id,
          },
          "assigned MCP preparation completed",
        );

        return {
          status: 200,
          body: {
            hostId: parsed.envelope.fence.hostKey,
            commandId: parsed.envelope.command.id,
            assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
            artifactDigest: distribution.artifactDigest,
            runtime: process.version,
            cacheHit: prepared.cacheHit,
          },
        };
      },
    });
  });

  app.post("/mcp-probe", async (req, reply) => {
    const { requiredTools, ...probe } = McpProbeRequestSchema.parse(req.body);
    const target = probe.distribution
      ? await workloadMcpServer(
          { ...probe, name: "probe" },
          runtimeRoot,
          () => {},
        )
      : probe;
    const result = await probeMcpServer(target, {
      ...(requiredTools ? { requiredTools } : {}),
    });

    logger.info(
      {
        transport: probe.transport,
        ok: result.ok,
        latencyMs: result.latencyMs,
      },
      "http POST /mcp-probe",
    );
    reply.status(200).send(result);
  });
}
