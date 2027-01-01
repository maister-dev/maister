import type { SupervisorHealthResponse } from "../types";
import type { HttpApiContext } from "./context";

import {
  CAPABILITY_PROFILE_HEADER,
  EXECUTION_HOST_CAPABILITY_VARY,
  EXECUTION_HOST_KEY_HEADER,
  CONVERSATION_WORKSPACE_HEADER,
  EXECUTION_ISOLATION_HEADER,
  OPERATIONAL_WORKSPACE_HEADER,
  WORKSPACE_BRANCH_UPDATE_HEADER,
  WORKSPACE_GIT_RECOVERY_HEADER,
  WORKSPACE_OUTPUT_VERIFICATION_HEADER,
} from "../../../runtime/execution-host-address";
import { executionHostCapabilities } from "../data-plane-capabilities";
import {
  EXECUTION_HOST_PROTOCOL_VERSION,
  HostRuntimeEventError,
} from "../host-state";
import { SupervisorError } from "../types";
import { currentIsolationCapability } from "../workload-profile";

import { countSessionsByStatus, parseHealthStreamOption } from "./context";
import { SUPERVISOR_STARTED_AT_MS } from "./types";

export function registerHealthCapabilitiesRoutes(ctx: HttpApiContext): void {
  const {
    app,
    opts,
    hostState,
    logger,
    registry,
    runtimeEventSubscribers,
    softwareRelease,
    installedRelease,
    workspaceSources,
  } = ctx;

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
        // The block is never omitted — an opt-in failure must not impersonate
        // an older host (D5). Storage itself is available (checked above), so
        // the reason distinguishes a telemetry fault from one needing repair:
        // readiness probes ask for the legacy shape and never reach here.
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
    const addressed = req.headers[EXECUTION_HOST_KEY_HEADER] === hostState.hostKey;
    // Empty-directory lifecycle stays available for disposal after withdrawal.
    // Launch authority still requires current, independently verified isolation.
    const conversationWorkspace =
      addressed && profileV2 && req.headers[CONVERSATION_WORKSPACE_HEADER] === "1";
    const canPrepare =
      addressed &&
      (workspaceSources.size > 0 ||
        Boolean(process.env.MAISTER_WORKSPACE_DIRECTORIES) ||
        companyWorkspaceEnabled);

    reply.status(200).send({
      ...capabilities,
      ...(isolation ? { isolation } : {}),
      ...(conversationWorkspace ? { conversationWorkspace: 1 } : {}),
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
            ...(profileV2 && req.headers[WORKSPACE_BRANCH_UPDATE_HEADER] === "1"
              ? { workspaceBranchUpdate: 1 }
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
}
