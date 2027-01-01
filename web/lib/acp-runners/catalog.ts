import "server-only";

import type { RunnerCatalogEntry, RunnerSlotBinding } from "./resolve";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";

import { and, eq } from "drizzle-orm";

import * as schemaModule from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { getAdapterSupportById } from "@/lib/acp-runners/adapter-support";

const {
  platformAcpRunners,
  flowRunnerRemaps,
  platformRuntimeSettings,
  projects,
} = schemaModule as unknown as Record<string, any>;

// A minimal read surface — every caller already holds a Drizzle client or a
// transaction; both satisfy this.
type Db = { select: (...args: any[]) => any };

function runnerProviderKind(
  provider: unknown,
  fallback?: string,
): string {
  if (
    provider &&
    typeof provider === "object" &&
    "kind" in provider &&
    typeof (provider as { kind?: unknown }).kind === "string"
  ) {
    return (provider as { kind: string }).kind;
  }

  if (fallback !== undefined) return fallback;

  throw new MaisterError(
    "CONFIG",
    `platform ACP runner has invalid provider payload: ${JSON.stringify(provider)}`,
  );
}

function buildRunnerCatalogEntry(
  row: Record<string, any>,
  fallbackProviderKind?: string,
): RunnerCatalogEntry {
  return {
    id: row.id,
    adapter: row.adapter,
    capabilityAgent: row.capabilityAgent,
    model: row.model,
    env: row.env,
    provider: row.provider,
    providerKind: runnerProviderKind(row.provider, fallbackProviderKind),
    permissionPolicy: row.permissionPolicy,
    readOnlyCapable:
      getAdapterSupportById(row.capabilityAgent)?.readOnlyCapable === true,
    enabled: row.enabled,
    ready: row.readinessStatus === "Ready",
  };
}

export function runnerCatalogEntry(
  row: Record<string, any>,
): RunnerCatalogEntry {
  return buildRunnerCatalogEntry(row);
}

export function runnerCatalogEntryWithFallback(
  row: Record<string, any>,
  fallbackProviderKind = "unknown",
): RunnerCatalogEntry {
  return buildRunnerCatalogEntry(row, fallbackProviderKind);
}

// M42 (ADR-114): the single source for the platform ACP runner catalog used by
// every launch-time resolution site (flow sessions, consensus slots, scratch,
// task-launch preview).
export async function loadRunnerCatalog(db: Db): Promise<RunnerCatalogEntry[]> {
  const runnerRows = await db.select().from(platformAcpRunners);

  return (runnerRows as Record<string, any>[]).map((row) =>
    runnerCatalogEntry(row),
  );
}

/** Resolve identities before a supervisor is chosen. Admission separately requires its readiness evidence. */
export async function loadAddressedRunnerCatalog(db: Db): Promise<RunnerCatalogEntry[]> {
  return (await loadRunnerCatalog(db)).filter(({ enabled }) => enabled).map((runner) => ({ ...runner, ready: true }));
}

/** Projects using remote sources or outbound hosts verify per-host readiness at admission. */
export async function loadProjectRunnerCatalog(
  db: Db,
  project: Pick<typeof schemaModule.projects.$inferSelect, "sourceKind"> & {
    defaultExecutionHostId?: string | null;
    executionHostAutoPlacement?: boolean;
  },
  opts?: {
    executionHostId?: string | null;
    placement?: TaskLaunchPlacementPolicy;
  },
): Promise<RunnerCatalogEntry[]> {
  if (project.sourceKind === "remote" || project.executionHostAutoPlacement ||
      opts?.placement?.kind === "anyEligible")
    return loadAddressedRunnerCatalog(db);
  const hostId = opts?.placement?.executionHostId ?? opts?.executionHostId ?? project.defaultExecutionHostId ?? null;
  if (hostId) {
    const [host] = await db
      .select({ kind: schemaModule.executionHosts.kind })
      .from(schemaModule.executionHosts)
      .where(eq(schemaModule.executionHosts.id, hostId))
      .limit(1);
    if (host?.kind === "outbound") return loadAddressedRunnerCatalog(db);
  }
  return loadRunnerCatalog(db);
}

export async function loadParentRunnerSlot(
  db: Db,
  parentRunId: string,
  slotKey: string,
): Promise<typeof schemaModule.runSessions.$inferSelect | undefined> {
  const { runSessions } = schemaModule;
  const [slot] = await db
    .select()
    .from(runSessions)
    .where(
      and(
        eq(runSessions.runId, parentRunId),
        eq(runSessions.sessionName, slotKey),
      ),
    )
    .for("share");
  if (!slot) {
    // Host-owned graphs persist every role at admission. Only legacy manager runs
    // may resolve a missing slot from the current catalog.
    const { workspaces } = schemaModule;
    const [owned] = await db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.runId, parentRunId),
          eq(workspaces.ownershipKind, "host_owned"),
        ),
      )
      .limit(1);
    if (owned)
      throw new MaisterError(
        "PRECONDITION",
        "The admitted consensus session is missing",
        {
          details: { reason: "launch_input_snapshot_incomplete", slotKey },
        },
      );
  }
  return slot;
}

/** The parent's supervisor supplies readiness proof for outbound roles. */
export async function loadParentRunnerCatalog(
  db: Db,
  parentRunId: string,
): Promise<RunnerCatalogEntry[]> {
  const { workspaces, executionHosts } = schemaModule;
  const [owner] = await db
    .select({ kind: executionHosts.kind })
    .from(workspaces)
    .innerJoin(
      executionHosts,
      eq(executionHosts.id, workspaces.executionHostId),
    )
    .where(
      and(
        eq(workspaces.runId, parentRunId),
        eq(workspaces.ownershipKind, "host_owned"),
      ),
    );
  return owner?.kind === "outbound"
    ? loadAddressedRunnerCatalog(db)
    : loadRunnerCatalog(db);
}

// M42 (ADR-114): the per-slot bindings for a (project, flow revision). Keyed by
// `slot_key`; `Mapped` rows carry a concrete host runner, `Pending` rows are
// awaiting a connect-time binding.
export async function loadFlowRunnerBindings(
  db: Db,
  projectId: string,
  flowRevisionId: string,
): Promise<RunnerSlotBinding[]> {
  const rows = await db
    .select({
      slotKey: flowRunnerRemaps.slotKey,
      mappedRunnerId: flowRunnerRemaps.mappedRunnerId,
      status: flowRunnerRemaps.status,
    })
    .from(flowRunnerRemaps)
    .where(
      and(
        eq(flowRunnerRemaps.projectId, projectId),
        eq(flowRunnerRemaps.flowRevisionId, flowRevisionId),
      ),
    );

  return rows as RunnerSlotBinding[];
}

export async function loadProjectPlatformRunnerDefaults(
  db: Db,
  projectId: string,
): Promise<{
  readonly project: { readonly defaultRunnerId?: string | null };
  readonly platform: { readonly defaultRunnerId?: string | null };
}> {
  const [projectRows, platformRows] = await Promise.all([
    db
      .select({ defaultRunnerId: projects.defaultRunnerId })
      .from(projects)
      .where(eq(projects.id, projectId)),
    db
      .select({ defaultRunnerId: platformRuntimeSettings.defaultRunnerId })
      .from(platformRuntimeSettings)
      .where(eq(platformRuntimeSettings.id, "singleton")),
  ]);

  return {
    project: { defaultRunnerId: projectRows[0]?.defaultRunnerId ?? null },
    platform: { defaultRunnerId: platformRows[0]?.defaultRunnerId ?? null },
  };
}
