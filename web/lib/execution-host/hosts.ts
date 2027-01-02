import type { Db } from "./db";
import type { ExecutionHostReadiness } from "./types";
import type { RunStatus } from "@/lib/db/schema";
import type {
  CapabilityEvidenceEnvelope,
  OperationalWorkspaceCapability,
} from "../../../runtime/structured-ask-capability";
import type { IsolationCapability } from "../../../runtime/execution-isolation";

import { randomUUID } from "node:crypto";

import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import pino, { type Logger } from "pino";
import { EXECUTION_HOST_PERMANENTLY_LOST } from "./types";

import {
  executionAssignments,
  executionHosts,
  runs,
  type ExecutionHost,
} from "@/lib/db/schema";
import {
  declareExecutionHostRegistryWriter,
  declareStageDHostRegistryWriter,
} from "@/lib/db/stage-d-writer-capability";

export { declareExecutionHostRegistryWriter };

export const LOCAL_DIRECT_KIND = "local_direct" as const;

// Run statuses under which a driver is executing right now — the legacy
// (pre-ADR-166, NULL assignment) candidate set.
export const LIVE_DRIVER_RUN_STATUSES = ["Running", "NeedsInput"] as const;

// Whether an `active` assignment under this run status is OWNED: a driver is
// live (Running/NeedsInput) or designated and waiting for a slot (Pending — the
// launch/recover claim minted it, the promotion binds it). Exhaustive over
// `runs.status` so a new status is a compile error here, not a silent
// deny-list miss: the sweep releases only the non-owned side, and the registrar
// refuses an identity change while the old host still owns one.
const ASSIGNMENT_OWNED_BY_RUN_STATUS = {
  Pending: true,
  Running: true,
  NeedsInput: true,
  NeedsInputIdle: false,
  HumanWorking: false,
  WaitingOnChildren: false,
  Waiting: false,
  Review: false,
  Crashed: false,
  Done: false,
  Abandoned: false,
  Failed: false,
} as const satisfies Record<RunStatus, boolean>;

const RUN_STATUSES = Object.keys(ASSIGNMENT_OWNED_BY_RUN_STATUS) as RunStatus[];

export const DRIVER_OWNED_RUN_STATUSES: readonly RunStatus[] =
  RUN_STATUSES.filter((status) => ASSIGNMENT_OWNED_BY_RUN_STATUS[status]);

export const STALE_ASSIGNMENT_RUN_STATUSES: readonly RunStatus[] =
  RUN_STATUSES.filter((status) => !ASSIGNMENT_OWNED_BY_RUN_STATUS[status]);

const defaultLog = pino({
  name: "execution-host",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "hosts" });

export type HostCapabilities = {
  protocolVersion: number;
  supervisorVersion: string;
  adapters: string[];
  workspaceProtocol?: [1];
  conversationWorkspace?: 1;
  workspaceSyncResolver?: 1;
  workspaceGitRecovery?: 1;
  workspaceBranchUpdate?: 1;
  operationalWorkspace?: OperationalWorkspaceCapability;
  isolation?: IsolationCapability;
  workspaceOutputVerification?: 1;
  multiWindowUploadV2?: boolean;
  workspaceFileRefV1?: boolean;
  structuredAskMediaVersion?: 2;
  structuredAskFileRunners?: string[];
  capabilityEvidence?: CapabilityEvidenceEnvelope;
  directProjectRunners?: Readonly<{ checkedAt: string; revisions: Readonly<Record<string, string>> }>;
  dataPlane?: {
    version: "execution-host-data-plane.v1";
    eventStream: boolean;
    asyncPrompt: boolean;
    runtimeObjects: boolean;
    limits: {
      maxEventBytes: number;
      maxObjectBytes: number;
      maxReplayBatch: number;
    };
  } | null;
};


export async function findActiveLocalHost(
  db: Db,
): Promise<ExecutionHost | null> {
  const rows = await db
    .select()
    .from(executionHosts)
    .where(
      and(
        eq(executionHosts.kind, LOCAL_DIRECT_KIND),
        isNull(executionHosts.retiredAt),
        sql`coalesce(${executionHosts.transport}->>'role', 'default') = 'default'`,
      ),
    )
    .limit(1);

  return rows[0] ?? null;
}

// Serializes the registrar's identity-change policy: lock → verify → commit.
export async function lockActiveLocalHost(
  tx: Db,
): Promise<ExecutionHost | null> {
  const rows = await tx
    .select()
    .from(executionHosts)
    .where(
      and(
        eq(executionHosts.kind, LOCAL_DIRECT_KIND),
        isNull(executionHosts.retiredAt),
        sql`coalesce(${executionHosts.transport}->>'role', 'default') = 'default'`,
      ),
    )
    .for("update")
    .limit(1);

  return rows[0] ?? null;
}

export async function getHostById(
  db: Db,
  id: string,
): Promise<ExecutionHost | null> {
  const rows = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, id))
    .limit(1);

  return rows[0] ?? null;
}

export async function getHostByKey(db: Db, hostKey: string): Promise<ExecutionHost | null> {
  const [host] = await db.select().from(executionHosts).where(eq(executionHosts.hostKey, hostKey));
  return host ?? null;
}

export async function lockHostByKey(tx: Db, hostKey: string): Promise<ExecutionHost | null> {
  const [host] = await tx.select().from(executionHosts).where(eq(executionHosts.hostKey, hostKey)).for("update");
  return host ?? null;
}

export async function insertLocalHost(
  tx: Db,
  input: {
    hostKey: string;
    bootId: string;
    capabilities: HostCapabilities;
    displayName?: string;
    role?: "secondary";
    now?: Date;
    logger?: Logger;
  },
): Promise<ExecutionHost> {
  const now = input.now ?? new Date();
  await declareExecutionHostRegistryWriter(tx);
  const [row] = await tx
    .insert(executionHosts)
    .values({
      id: randomUUID(),
      hostKey: input.hostKey,
      kind: LOCAL_DIRECT_KIND,
      displayName: input.displayName ?? "local supervisor",
      transport: { kind: LOCAL_DIRECT_KIND, ...(input.role ? { role: input.role } : {}) },
      capabilities: input.capabilities,
      readiness: "ready",
      readinessReason: null,
      lastBootId: input.bootId,
      lastSeenAt: now,
      registeredAt: now,
      updatedAt: now,
    })
    .returning();

  (input.logger ?? defaultLog).info(
    { hostId: row.id, hostKey: row.hostKey, bootId: input.bootId },
    "execution-host-registered",
  );

  return row;
}

export async function touchLocalHost(
  tx: Db,
  id: string,
  patch: {
    bootId: string;
    capabilities: HostCapabilities;
    now?: Date;
  },
): Promise<ExecutionHost | null> {
  const now = patch.now ?? new Date();
  await declareExecutionHostRegistryWriter(tx);
  const [row] = await tx
    .update(executionHosts)
    .set({
      lastBootId: patch.bootId,
      capabilities: patch.capabilities,
      readiness: "ready",
      readinessReason: null,
      lastSeenAt: now,
      updatedAt: now,
    })
    .where(eq(executionHosts.id, id))
    .returning();

  return row ?? null;
}

export async function markHostReadiness(
  db: Db,
  id: string,
  readiness: ExecutionHostReadiness,
  reason: string | null,
  now: Date = new Date(),
): Promise<ExecutionHost | null> {
  return db.transaction(async (tx) => {
    // Event ingest also degrades enrolled outbound hosts on identity conflicts.
    await declareStageDHostRegistryWriter(tx);
    const [row] = await tx
      .update(executionHosts)
      .set({ readiness, readinessReason: reason, updatedAt: now })
      .where(and(eq(executionHosts.id, id),
        sql`${executionHosts.readinessReason} IS DISTINCT FROM ${EXECUTION_HOST_PERMANENTLY_LOST}`))
      .returning();
    return row ?? null;
  });
}

export async function retireHost(
  tx: Pick<Db, "execute" | "update">,
  id: string,
  now: Date = new Date(),
  logger: Logger = defaultLog,
): Promise<ExecutionHost | null> {
  await declareExecutionHostRegistryWriter(tx);
  const [row] = await tx
    .update(executionHosts)
    .set({ retiredAt: now, updatedAt: now })
    .where(and(eq(executionHosts.id, id), isNull(executionHosts.retiredAt)))
    .returning();

  if (row) {
    logger.warn(
      { hostId: row.id, hostKey: row.hostKey },
      "execution-host-retired-idle",
    );
  }

  return row ?? null;
}

// Does this host still own an `active` assignment of a run that will need it
// (live or queued)? The registrar refuses an identity change while the answer
// is non-zero.
export async function countLiveAssignmentsForHost(
  db: Db,
  hostId: string,
): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(executionAssignments)
    .innerJoin(runs, eq(runs.id, executionAssignments.runId))
    .where(
      and(
        eq(executionAssignments.executionHostId, hostId),
        eq(executionAssignments.state, "active"),
        inArray(runs.status, [...DRIVER_OWNED_RUN_STATUSES]),
      ),
    );

  return Number(row?.n ?? 0);
}

export async function listLiveRunIdsForHost(
  db: Db,
  hostId: string,
  limit = 20,
): Promise<string[]> {
  const rows = await db
    .select({ runId: executionAssignments.runId })
    .from(executionAssignments)
    .innerJoin(runs, eq(runs.id, executionAssignments.runId))
    .where(
      and(
        isNull(runs.agentConversationId),
        eq(executionAssignments.executionHostId, hostId),
        eq(executionAssignments.state, "active"),
        inArray(runs.status, [...DRIVER_OWNED_RUN_STATUSES]),
      ),
    )
    .orderBy(sql`${runs.startedAt} asc`)
    .limit(limit);

  return rows.map((r) => r.runId);
}
