import type { HostState, OpenHostStateOptions } from "./host-state/types";

import { randomUUID } from "node:crypto";
import path from "node:path";

import { createIsolationStore } from "./isolation-store";
import { createIsolationMcpFacadeStore } from "./isolation-mcp-facade-store";
import { createProtectedSessionHomeStore } from "./protected-session-home-store";
import { projectReceiptStore } from "./non-run-receipts";
import { createOperationalIntegrityStore } from "./operational-integrity-store";
import { auditRuntimeFileBudget } from "./runtime-file-budget";
import { inventoryRuntimeFiles } from "./runtime-file-inventory";
import { runtimeLimitsFromEnv, validateRuntimeLimits } from "./runtime-limits";
import { readHostProcessContext } from "./session-process-context";
import { createSqliteStorage } from "./sqlite-storage";
import { createBindingsStore } from "./host-state/bindings";
import {
  createHostStateContext,
  resolveOrMintHostKey,
  runStartupAudits,
} from "./host-state/context";
import { createFencesAndProcessesStore } from "./host-state/fences-and-processes";
import { auditRuntimeEventState, createOutboxStore } from "./host-state/outbox";
import { createReceiptsStore } from "./host-state/receipts";
import { createRuntimeFilesAndObjectsStore } from "./host-state/runtime-files-and-objects";
import { openAndMigrateHostDb } from "./host-state/schema";
import { HOST_STATE_FILE, HostRuntimeEventError } from "./host-state/types";
import { createWorkspacesStore } from "./host-state/workspaces";

export { workspaceProjectBindingDigest } from "./host-state/bindings";
export {
  EXECUTION_HOST_PROTOCOL_VERSION,
  HOST_KEY_PATTERN,
  HOST_STATE_FILE,
  HOST_STATE_SCHEMA_VERSION,
  HostKeyConflictError,
  HostRuntimeEventError,
  HostStateUnwritableError,
  RUNTIME_EVENT_HEALTH_SNAPSHOT_SQL,
  RUNTIME_EVENT_PRUNE_INTERVAL_MS,
  defaultHostStateDir,
  hostStateDirFromEnv,
  isUnconfirmedWorkspaceReceipt,
  keyPrefix,
  mintHostKey,
} from "./host-state/types";
export type {
  AppendRuntimeEventInput,
  BoundedPruner,
  BoundedPrunerPass,
  CommandReceiptRow,
  CommandRetirementProof,
  HostCompanyBindingRow,
  HostRuntimeEventRow,
  HostRuntimeObjectRow,
  HostState,
  OpenHostStateOptions,
  OperationalQuiescenceCheck,
  OperationalQuiescenceMode,
  ReceiptPhase,
  ReceiptRetirementOutcome,
  RegisterSessionProcess,
  RunFence,
  RuntimeEventHealthSnapshot,
  RuntimeEventOutboxStats,
  RuntimeEventPressureEpisode,
  RuntimeEventPruneMode,
  RuntimeEventPruneState,
  RuntimeEventSpanPage,
  RuntimeEventSpanUnavailableReason,
  SessionProcessObligation,
  SettledReceiptRow,
  WorkspaceExecutionState,
  WorkspaceRow,
  WorkspaceWaitWitness,
} from "./host-state/types";
export {
  startBoundedPruner,
  startRuntimeEventPruner,
} from "./host-state/pruner";

export function openHostState(opts: OpenHostStateOptions = {}): HostState {
  const limits = opts.limits
    ? validateRuntimeLimits(opts.limits)
    : runtimeLimitsFromEnv();
  const now = opts.now ?? (() => new Date());
  const processContext = readHostProcessContext();
  const log = opts.logger?.child({ component: "host-state" });
  const stateDir = opts.inMemory ? null : path.resolve(opts.stateDir ?? "");

  if (!opts.inMemory && !opts.stateDir) {
    throw new Error("openHostState requires stateDir unless inMemory is set");
  }
  const { db, stateDirReal, storeId } = openAndMigrateHostDb({
    stateDir,
    processContext,
    log,
    now,
  });

  try {
    const hostKey = resolveOrMintHostKey(db, opts.pinnedKey, now);

    runStartupAudits(
      db,
      limits,
      auditRuntimeEventState,
      auditRuntimeFileBudget,
    );
    const storage = createSqliteStorage({
      db,
      file: stateDir ? path.join(stateDir, HOST_STATE_FILE) : null,
      limits,
      logger: log,
    });
    const bootId = randomUUID();
    const isolation = createIsolationStore({
      db,
      storage,
      hostKey,
      storeId,
      bootId,
      now,
      ...processContext,
    });
    const { reserveInTransaction: reserveMcpFacade, ...isolationMcpFacades } =
      createIsolationMcpFacadeStore({
        db,
        storage,
        hostKey,
        storeId,
        bootId,
        now,
        ...processContext,
      });
    const protectedSessionHomes = createProtectedSessionHomeStore({
      db,
      hostKey,
      storeId,
      bootId,
      write: (operation) => storage.write(operation),
    });
    const ctx = createHostStateContext({
      db,
      storage,
      limits,
      hostKey,
      bootId,
      storeId,
      stateDirReal,
      processContext,
      log,
      now,
    });

    // An old process cannot still own a parser reservation on this single host.
    db.exec("DELETE FROM runtime_frame_file_credits");
    db.exec("DELETE FROM runtime_event_frames");
    ctx.observeCapacity();

    const operationalIntegrity = createOperationalIntegrityStore({
      db,
      storage,
      stateDirReal,
      now,
      logger: opts.logger,
    });
    const outbox = createOutboxStore(ctx, () => {
      void operationalIntegrity
        .reclaimAllReleasedWorkspaceSnapshots()
        .catch(() => {});
    });
    const workspaces = createWorkspacesStore(ctx, isolation);
    const receipts = createReceiptsStore(ctx, {
      reserveMcpFacade,
      getHostState: () => state,
      appendRuntimeEvent: outbox.appendRuntimeEvent,
    });
    const state: HostState = {
      limits,
      hostKey,
      bootId,
      storeId,
      stateDirReal,
      isolation,
      protectedSessionHomes,
      isolationMcpFacades,
      projectOperations: projectReceiptStore({
        db,
        storage,
        hostKey,
        storeId,
        stateDirReal,
        now,
        isolation,
        assertPhysicalAdmission: ctx.assertPhysicalAdmission,
      }),
      operationalIntegrity,
      runtimeStorageAvailable: storage.available,
      reportRuntimeStorageFailure: storage.reportFailure,
      subscribeRuntimeStorageFailure: storage.subscribeFailure,
      runtimeStorageSnapshot: storage.snapshot,
      ...createBindingsStore(ctx),
      ...createFencesAndProcessesStore(ctx, {
        isolation,
        isolationMcpFacades,
        workspaces,
      }),
      ...workspaces,
      ...createRuntimeFilesAndObjectsStore(ctx),
      ...outbox,
      ...receipts,
      close() {
        db.close();
      },
    };

    log?.info(
      {
        hostKey,
        bootId,
        stateDir: stateDir ?? ":memory:",
        pinned: Boolean(opts.pinnedKey?.trim()),
        retainedReceipts: state.retainedReceiptCount(),
      },
      "execution-host-identity",
    );
    if (stateDirReal) {
      try {
        inventoryRuntimeFiles({
          db,
          objectRoot: path.join(stateDirReal, "runtime-objects"),
          limits,
          write: storage.write,
        });
      } catch (error) {
        throw new HostRuntimeEventError(
          "runtime_storage_unavailable",
          "runtime file startup inventory failed; preserve files and repair storage before restarting",
          { cause: error },
        );
      }
    }

    return state;
  } catch (error) {
    if (db.isOpen) db.close();
    throw error;
  }
}
