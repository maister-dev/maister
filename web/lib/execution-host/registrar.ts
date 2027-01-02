import type { Db } from "./db";
import type { ExecutionHost } from "@/lib/db/schema";
import type { ExecutionHostTransport } from "./contracts";
import type { HostCapabilities } from "./hosts";
import type { AdditionalExecutionEndpoint, SelectedExecutionEndpoint } from "./selected-endpoint";

import pino, { type Logger } from "pino";
import { eq } from "drizzle-orm";

import {
  countLiveAssignmentsForHost,
  declareExecutionHostRegistryWriter,
  findActiveLocalHost,
  getHostByKey,
  insertLocalHost,
  listLiveRunIdsForHost,
  lockActiveLocalHost,
  lockHostByKey,
  markHostReadiness,
  retireHost,
  touchLocalHost,
} from "./hosts";
import { defaultTransport, pinnedExecutionHostTransport } from "./default-transport";
import { configuredSelectedExecutionEndpoint } from "./selected-endpoint";
import { EXECUTION_HOST_PERMANENTLY_LOST, HOST_IDENTITY_MISMATCH_REASON } from "./types";

import { getDb } from "@/lib/db/client";
import { executionHosts, platformAcpRunners } from "@/lib/db/schema";
import { evaluateRunnerReadiness, projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { isUniqueViolation } from "@/lib/db/pg-error";
import { MaisterError } from "@/lib/errors";
import {
  CAPABILITY_EVIDENCE_VERSION,
  parseCapabilityEvidenceEnvelope,
  parseStructuredAskTuple,
} from "../../../runtime/structured-ask-capability";

const defaultLog = pino({
  name: "execution-host",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "registrar" });

export type ObservedHost = {
  hostKey: string;
  bootId: string;
  capabilities: HostCapabilities;
};

export type RegistrationAction =
  "insert" | "touch" | "restart" | "retire_and_insert" | "refuse";

export type RegistrationObservation = {
  activeRow: Pick<ExecutionHost, "hostKey" | "lastBootId"> | null;
  observed: Pick<ObservedHost, "hostKey" | "bootId">;
  liveAssignments: number;
};

// ADR-166 D1 identity-change policy as DATA — first matching row wins. The
// registrar applies the action under a `SELECT … FOR UPDATE` of the active
// local row (lock → verify → commit), so two web processes cannot both insert.
export const REGISTRATION_POLICY: ReadonlyArray<{
  readonly when: (o: RegistrationObservation) => boolean;
  readonly action: RegistrationAction;
}> = [
  { when: (o) => o.activeRow === null, action: "insert" },
  {
    when: (o) =>
      o.activeRow?.hostKey === o.observed.hostKey &&
      o.activeRow.lastBootId === o.observed.bootId,
    action: "touch",
  },
  {
    when: (o) => o.activeRow?.hostKey === o.observed.hostKey,
    action: "restart",
  },
  { when: (o) => o.liveAssignments === 0, action: "retire_and_insert" },
  { when: () => true, action: "refuse" },
];

export function decideRegistration(
  observation: RegistrationObservation,
): RegistrationAction {
  for (const rule of REGISTRATION_POLICY) {
    if (rule.when(observation)) return rule.action;
  }

  /* istanbul ignore next -- the last rule always matches */
  return "refuse";
}

export type RegistrationResult =
  | {
      status: "registered";
      host: ExecutionHost;
      action: Exclude<RegistrationAction, "refuse">;
      // A new supervisor process behind the same key: its live sessions are
      // gone. The periodic reconcile sweep (`system_sweep`, ≤ 60 s) classifies
      // the runs it owned — the registrar itself never runs domain sweeps, so
      // a resolution can never wait on work that resolves through it.
      restarted: boolean;
    }
  | { status: "refused"; host: ExecutionHost; liveRunIds: string[] }
  | {
      status: "unavailable";
      reason: string;
      message: string;
      host: ExecutionHost | null;
    };

export const UNAVAILABLE_MARK_INTERVAL_MS = 30_000;

type RegistrarState = {
  // Per host id: the last `unavailable` readiness write (both the unreachable
  // and the refused branch) — at most one write and one log per window.
  unavailableMarkedAt: Map<string, number>;
};

declare global {
  var __maisterRegistrarState: RegistrarState | undefined;
}

// HMR-safe process state (mirrors the sweeper handles on globalThis).
const state: RegistrarState = globalThis.__maisterRegistrarState ?? {
  unavailableMarkedAt: new Map(),
};

globalThis.__maisterRegistrarState = state;

export function resetRegistrarStateForTests(): void {
  state.unavailableMarkedAt.clear();
}

function readPreservedDirectProjectRunners(
  capabilities: Record<string, unknown> | null | undefined,
): HostCapabilities["directProjectRunners"] {
  const candidate = capabilities?.directProjectRunners;

  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate))
    return undefined;
  const record = candidate as Record<string, unknown>;

  if (
    typeof record.checkedAt !== "string" ||
    !record.revisions ||
    typeof record.revisions !== "object" ||
    Array.isArray(record.revisions)
  )
    return undefined;
  const entries = Object.entries(record.revisions as Record<string, unknown>);

  if (!entries.every(([, value]) => typeof value === "string"))
    return undefined;

  return {
    checkedAt: record.checkedAt,
    revisions: Object.fromEntries(entries as Array<[string, string]>),
  };
}

async function observeDirectProjectRunners(
  db: Db,
  transport: ExecutionHostTransport,
  now: Date,
  timeoutMs?: number,
): Promise<HostCapabilities["directProjectRunners"]> {
  const diagnostic = await transport.diagnostics({ refresh: true, timeoutMs });
  if (diagnostic.kind !== "ready") return;
  const runners = await db.select().from(platformAcpRunners).where(eq(platformAcpRunners.enabled, true));
  return {
    checkedAt: now.toISOString(),
    revisions: Object.fromEntries(runners.filter((runner) =>
      evaluateRunnerReadiness({ runner, diagnostics: diagnostic.diagnostics }).status === "Ready",
    ).map((runner) => [runner.id, projectRunnerRevision(runner)])),
  };
}

export type EnsureLocalHostOptions = {
  db?: Db;
  transport?: ExecutionHostTransport;
  now?: () => Date;
  logger?: Logger;
  healthTimeoutMs?: number;
  /** Skip forcing `GET /diagnostics?refresh=true` on post-placement attestation
   * calls (`hostForAssignment`) while preserving existing `directProjectRunners`
   * across same-boot touches. Defaults to `true`. */
  refreshDirectRunners?: boolean;
};

function withinMarkWindow(hostId: string, now: Date): boolean {
  const last = state.unavailableMarkedAt.get(hostId);

  return (
    last !== undefined && now.getTime() - last < UNAVAILABLE_MARK_INTERVAL_MS
  );
}

async function markUnavailable(
  db: Db,
  reason: string,
  message: string,
  now: Date,
  logger: Logger,
  peer?: AdditionalExecutionEndpoint,
): Promise<RegistrationResult> {
  const row = peer ? await getHostByKey(db, peer.hostKey) : await findActiveLocalHost(db);

  if (row && row.retiredAt === null && (!peer || row.transport.role === "secondary")) {
    // At most one readiness write per 30 s window (D1) — a down supervisor
    // must not turn every launch attempt into an UPDATE.
    if (!withinMarkWindow(row.id, now)) {
      await markHostReadiness(db, row.id, "unavailable", reason, now);
      state.unavailableMarkedAt.set(row.id, now.getTime());
      logger.warn(
        { hostKey: row.hostKey, hostId: row.id, reason, message },
        "execution-host-unavailable",
      );
    }
  }

  return { status: "unavailable", reason, message, host: row };
}

// ADR-166 D1: observe `GET /health`, then apply the identity-change policy
// under the active row's lock. Never throws on an unreachable or refused
// host — launches keep today's 503 through the resolver instead.
export async function ensureLocalExecutionHost(
  opts: EnsureLocalHostOptions = {},
): Promise<RegistrationResult> {
  return registerExecutionHost(opts, configuredSelectedExecutionEndpoint());
}

export function ensureAdditionalExecutionHost(
  peer: AdditionalExecutionEndpoint,
  opts: EnsureLocalHostOptions = {},
): Promise<RegistrationResult> {
  return registerExecutionHost(
    { ...opts, transport: opts.transport ?? pinnedExecutionHostTransport(peer) },
    peer,
    peer,
  );
}

async function registerExecutionHost(
  opts: EnsureLocalHostOptions,
  selected: SelectedExecutionEndpoint | null,
  peer?: AdditionalExecutionEndpoint,
): Promise<RegistrationResult> {
  const db = opts.db ?? getDb();
  const transport = opts.transport ?? defaultTransport();
  const logger = opts.logger ?? defaultLog;
  const now = opts.now ?? (() => new Date());
  const unavailable = (reason: string, message: string): Promise<RegistrationResult> =>
    markUnavailable(db, reason, message, now(), logger, peer);
  const health = await transport.health({
    timeoutMs: opts.healthTimeoutMs,
  });

  if (health.kind !== "ready") {
    return unavailable(health.reason, health.message);
  }
  if (!health.identity) {
    return unavailable(
      selected ? "workspace_protocol_unsupported" : "no_identity",
      "supervisor /health carries no execution-host identity (pre-ADR-166 supervisor)",
    );
  }
  if (selected && selected.hostKey !== health.identity.hostKey) {
    logger.debug(
      {
        expectedHostKey: selected.hostKey,
        observedHostKey: health.identity.hostKey,
      },
      "execution-host-endpoint-identity-mismatch",
    );

    return unavailable(
      HOST_IDENTITY_MISMATCH_REASON,
      "selected supervisor endpoint is announcing a different host key",
    );
  }

  let dataPlane: Awaited<ReturnType<ExecutionHostTransport["capabilities"]>>;

  try {
    dataPlane = await transport.capabilities({
      timeoutMs: opts.healthTimeoutMs,
    });
  } catch (error) {
    return unavailable(
      selected ? "workspace_protocol_unsupported" : "capabilities_invalid",
      error instanceof Error
        ? `supervisor capability discovery failed: ${error.message}`
        : "supervisor capability discovery failed",
    );
  }
  const requiresCapabilitiesIdentity =
    dataPlane !== null &&
    dataPlane !== undefined &&
    (dataPlane.multiWindowUploadV2 !== undefined ||
      dataPlane.workspaceFileRefV1 !== undefined ||
      dataPlane.workspaceBranchUpdate !== undefined ||
      dataPlane.isolation !== undefined ||
      dataPlane.conversationWorkspace !== undefined ||
      dataPlane.workspaceOutputVerification !== undefined);
  if (
    dataPlane &&
    ((requiresCapabilitiesIdentity &&
      (dataPlane.hostKey === undefined ||
        dataPlane.bootId === undefined ||
        dataPlane.storeId === undefined)) ||
      (dataPlane.hostKey !== undefined &&
        dataPlane.hostKey !== health.identity.hostKey) ||
      (dataPlane.bootId !== undefined &&
        dataPlane.bootId !== health.identity.bootId))
  ) {
    logger.warn(
      {
        hostKey: health.identity.hostKey,
        identityRequired: requiresCapabilitiesIdentity,
        hostKeyMatched:
          dataPlane.hostKey !== undefined
            ? dataPlane.hostKey === health.identity.hostKey
            : !requiresCapabilitiesIdentity,
        bootIdMatched:
          dataPlane.bootId !== undefined
            ? dataPlane.bootId === health.identity.bootId
            : !requiresCapabilitiesIdentity,
        storeIdPresent: dataPlane.storeId !== undefined,
      },
      "execution-host-capabilities-identity-mismatch",
    );

    return unavailable(
      HOST_IDENTITY_MISMATCH_REASON,
      "supervisor /capabilities identity does not match /health",
    );
  }
  if (
    selected &&
    (!dataPlane?.eventStream ||
      !dataPlane.asyncPrompt ||
      !dataPlane.runtimeObjects ||
      (peer && dataPlane.workspaceProtocol?.[0] !== 1))
  ) {
    return unavailable(
      "workspace_protocol_unsupported",
      "selected supervisor lacks the durable execution data plane",
    );
  }

  const observedAt = now();
  const refreshDirectRunners = opts.refreshDirectRunners !== false;
  const directProjectRunners =
    selected && refreshDirectRunners
      ? await observeDirectProjectRunners(
          db,
          transport,
          observedAt,
          opts.healthTimeoutMs,
        )
      : undefined;
  const structuredAsk = parseStructuredAskTuple(
    dataPlane?.structuredAskMediaVersion,
    dataPlane?.structuredAskFileRunners,
  );
  const observed: ObservedHost = {
    hostKey: health.identity.hostKey,
    bootId: health.identity.bootId,
    capabilities: {
      protocolVersion: health.identity.protocolVersion,
      supervisorVersion: health.version,
      adapters: [],
      ...(directProjectRunners ? { directProjectRunners } : {}),
      ...(structuredAsk.ok &&
      structuredAsk.structuredAskMediaVersion === 2 &&
      structuredAsk.structuredAskFileRunners?.length
        ? {
            structuredAskMediaVersion: 2 as const,
            structuredAskFileRunners: structuredAsk.structuredAskFileRunners,
          }
        : {}),
      ...(dataPlane?.multiWindowUploadV2 ? { multiWindowUploadV2: true } : {}),
      ...(dataPlane?.workspaceFileRefV1 ? { workspaceFileRefV1: true } : {}),
      ...(dataPlane?.workspaceOutputVerification === 1
        ? { workspaceOutputVerification: 1 as const }
        : {}),
      ...(selected && dataPlane?.isolation ? { isolation: dataPlane.isolation } : {}),
      ...(dataPlane
        ? {
            capabilityEvidence: {
              evidenceVersion: CAPABILITY_EVIDENCE_VERSION,
              sourceMode: "direct",
              bootId: health.identity.bootId,
              storeId: dataPlane.storeId ?? null,
              observedAt: observedAt.toISOString(),
            },
          }
        : {}),
      ...(selected && dataPlane?.conversationWorkspace === 1 ? { conversationWorkspace: 1 } : {}),
      ...(selected && dataPlane?.workspaceProtocol
        ? {
            workspaceProtocol: dataPlane.workspaceProtocol,
            ...(dataPlane.workspaceGitRecovery
              ? { workspaceGitRecovery: dataPlane.workspaceGitRecovery }
              : {}),
            ...(dataPlane.workspaceBranchUpdate
              ? { workspaceBranchUpdate: dataPlane.workspaceBranchUpdate }
              : {}),
            ...(dataPlane.operationalWorkspace
              ? { operationalWorkspace: dataPlane.operationalWorkspace }
              : {}),
            ...(dataPlane.workspaceSyncResolver
              ? { workspaceSyncResolver: dataPlane.workspaceSyncResolver }
              : {}),
          }
        : {}),
      dataPlane: dataPlane
        ? {
            version: dataPlane.dataPlaneVersion,
            eventStream: dataPlane.eventStream,
            asyncPrompt: dataPlane.asyncPrompt,
            runtimeObjects: dataPlane.runtimeObjects,
            limits: dataPlane.limits,
          }
        : null,
    },
  };

  const apply = async (): Promise<RegistrationResult> =>
    db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      const activeRow = peer ? await lockHostByKey(txDb, peer.hostKey) : await lockActiveLocalHost(txDb);
      const observedRow = activeRow?.hostKey === observed.hostKey
        ? activeRow : await lockHostByKey(txDb, observed.hostKey);
      if (observedRow?.kind === "outbound") {
        return {
          status: "unavailable", reason: HOST_IDENTITY_MISMATCH_REASON,
          host: observedRow, message: "The observed identity belongs to an outbound supervisor",
        };
      }
      if (observedRow?.readinessReason === EXECUTION_HOST_PERMANENTLY_LOST)
        return {
          status: "unavailable", reason: EXECUTION_HOST_PERMANENTLY_LOST,
          host: observedRow, message: "This supervisor identity was permanently isolated",
        };
      const priorStoreId = observedRow
        ? (parseCapabilityEvidenceEnvelope(
            observedRow.capabilities.capabilityEvidence,
          )?.storeId ?? null)
        : null;
      if (
        observedRow &&
        !observedRow.retiredAt &&
        priorStoreId !== null &&
        dataPlane?.storeId !== priorStoreId
      ) {
        const at = now();
        if (
          observedRow.readiness !== "unavailable" ||
          observedRow.readinessReason !== HOST_IDENTITY_MISMATCH_REASON ||
          !withinMarkWindow(observedRow.id, at)
        ) {
          await markHostReadiness(
            txDb,
            observedRow.id,
            "unavailable",
            HOST_IDENTITY_MISMATCH_REASON,
            at,
          );
          state.unavailableMarkedAt.set(observedRow.id, at.getTime());
        }
        logger.warn(
          {
            hostId: observedRow.id,
            hostKey: observed.hostKey,
            storeIdMatched: false,
            storeIdPresent: dataPlane?.storeId !== undefined,
          },
          "execution-host-capabilities-store-mismatch",
        );

        return {
          status: "unavailable",
          reason: HOST_IDENTITY_MISMATCH_REASON,
          host: {
            ...observedRow,
            readiness: "unavailable",
            readinessReason: HOST_IDENTITY_MISMATCH_REASON,
          },
          message:
            "supervisor /capabilities store identity does not match prior evidence",
        };
      }
      if (!peer && !activeRow && selected && observedRow?.transport.role === "secondary" && !observedRow.retiredAt) {
        // An operator can nominate an existing peer once no default is active.
        // Keep the peer's ID and all its retained assignments and workspaces.
        await declareExecutionHostRegistryWriter(txDb);
        await tx.update(executionHosts).set({ transport: { kind: "local_direct" } })
          .where(eq(executionHosts.id, observedRow.id));
        const restarted = observedRow.lastBootId !== observed.bootId;
        const preservedRunners =
          !restarted && !refreshDirectRunners
            ? readPreservedDirectProjectRunners(observedRow.capabilities)
            : undefined;
        const promotedCapabilities: HostCapabilities = preservedRunners
          ? {
              ...observed.capabilities,
              directProjectRunners: preservedRunners,
            }
          : observed.capabilities;
        const host = await touchLocalHost(txDb, observedRow.id, {
          bootId: observed.bootId,
          capabilities: promotedCapabilities,
          now: now(),
        });
        if (!host) throw new MaisterError("CONFLICT", "Registered execution host disappeared during promotion", {
          details: { hostId: observedRow.id },
        });
        return { status: "registered", host, action: restarted ? "restart" : "touch", restarted };
      }
      if (peer && activeRow && (activeRow.retiredAt !== null || activeRow.transport.role !== "secondary"))
        return {
          status: "unavailable", reason: HOST_IDENTITY_MISMATCH_REASON,
          host: activeRow, message: "The configured peer key already belongs to a different registry role",
        };
      const liveAssignments = activeRow
        ? await countLiveAssignmentsForHost(txDb, activeRow.id)
        : 0;
      const action = decideRegistration({
        activeRow,
        observed,
        liveAssignments,
      });
      const at = now();

      switch (action) {
        case "insert": {
          const host = await insertLocalHost(txDb, {
            hostKey: observed.hostKey,
            bootId: observed.bootId,
            capabilities: observed.capabilities,
            ...(peer ? { role: "secondary", displayName: peer.displayName } : {}),
            now: at,
            logger,
          });

          logger.info(
            { hostKey: host.hostKey, hostId: host.id, bootId: observed.bootId },
            "execution-host-registered",
          );

          return { status: "registered", host, action, restarted: false };
        }
        case "touch":
        case "restart": {
          const previousBootId = activeRow!.lastBootId;
          const preservedRunners =
            action === "touch" && !refreshDirectRunners
              ? readPreservedDirectProjectRunners(activeRow!.capabilities)
              : undefined;
          const touchedCapabilities: HostCapabilities = preservedRunners
            ? {
                ...observed.capabilities,
                directProjectRunners: preservedRunners,
              }
            : observed.capabilities;
          const host = (await touchLocalHost(txDb, activeRow!.id, {
            bootId: observed.bootId,
            capabilities: touchedCapabilities,
            now: at,
          }))!;

          if (action === "restart") {
            logger.info(
              {
                hostKey: host.hostKey,
                hostId: host.id,
                previousBootId,
                bootId: observed.bootId,
              },
              "execution-host-restarted",
            );
          }

          return {
            status: "registered",
            host,
            action,
            restarted: action === "restart",
          };
        }
        case "retire_and_insert": {
          await retireHost(txDb, activeRow!.id, at, logger);
          const host = await insertLocalHost(txDb, {
            hostKey: observed.hostKey,
            bootId: observed.bootId,
            capabilities: observed.capabilities,
            now: at,
            logger,
          });

          logger.info(
            {
              hostKey: host.hostKey,
              hostId: host.id,
              retiredHostKey: activeRow!.hostKey,
            },
            "execution-host-registered",
          );

          return { status: "registered", host, action, restarted: false };
        }
        case "refuse": {
          const liveRunIds = await listLiveRunIdsForHost(txDb, activeRow!.id);

          // Same window as the unreachable branch: while refused, every
          // resolution observes the mismatch, but only one per window writes
          // readiness and logs the remediation.
          if (!withinMarkWindow(activeRow!.id, at)) {
            await markHostReadiness(
              txDb,
              activeRow!.id,
              "unavailable",
              "identity_changed",
              at,
            );
            state.unavailableMarkedAt.set(activeRow!.id, at.getTime());
            logger.error(
              {
                storedHostKey: activeRow!.hostKey,
                observedHostKey: observed.hostKey,
                liveAssignments,
                liveRunIds,
                remediation:
                  "pin the stored key on the new supervisor (MAISTER_EXECUTION_HOST_KEY), or stop/abandon the listed runs before switching hosts",
              },
              "execution-host-identity-mismatch",
            );
          }

          return { status: "refused", host: activeRow!, liveRunIds };
        }
      }
    });

  let result: RegistrationResult;

  try {
    result = await apply();
  } catch (err) {
    // Two web processes raced the partial unique index: the loser re-reads
    // and lands on `touch`/`restart` against the winner's row.
    if (!isUniqueViolation(err)) throw err;
    result = await apply();
  }

  if (result.status === "registered") {
    state.unavailableMarkedAt.delete(result.host.id);
  }

  return result;
}
