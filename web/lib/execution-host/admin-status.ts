import "server-only";

import type { Logger } from "pino";
import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHost } from "@/lib/db/schema";
import type { ExecutionObservabilitySummary } from "@/lib/execution-host/events/lag-observation";
import type { ExecutionEventLagReadModel } from "@/types/execution-host-observability";
import type { SchedulerClockStatus } from "@/types/scheduler";
import type { DurableWorkerState } from "@/lib/workers/health";
import type { SelectedExecutionEndpoint } from "./selected-endpoint";
import type { ExecutionHostDescriptor } from "../../../runtime/execution-host-descriptor";
import type { ProjectRunOperation } from "../../../runtime/execution-host-control";

import { sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";
import { negotiatedExecutionIsolation } from "../../../runtime/execution-host-profile";
import { missingProjectRunOperations } from "../../../runtime/execution-host-control";

import {
  configuredAdditionalExecutionEndpoints,
  configuredSelectedExecutionEndpoint,
} from "./selected-endpoint";

import { assertCompanyRunReadAccessInTransaction } from "@/lib/agents/company-run-read-access";
import { requireGlobalRole } from "@/lib/authz";
import { isRunKnowledgeUnavailable } from "@/lib/brain/knowledge-run-disclosure";
import { authorizeCompanyUserAction } from "@/lib/company/authority";
import { getDb } from "@/lib/db/client";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { collectExecutionEventLag } from "@/lib/execution-host/events/lag-read-model";
import { parseExecutionObservability } from "@/lib/execution-host/events/lag-observation";
import { getPlatformStatus } from "@/lib/execution-host/platform-status";
import { loadRunTimings } from "@/lib/queries/run-timing";
import { getSchedulerClockStatus } from "@/lib/queries/scheduler";
import { isRunUnavailableError } from "@/lib/scratch-runs/visibility";
import { scratchRunVisibleSql } from "@/lib/scratch-runs/visibility-sql";
import {
  DEFAULT_SYSTEM_SWEEP_JOB_ID,
  TERMINAL_SCHEDULER_JOB_RUN_STATUSES,
} from "@/lib/scheduler/jobs";
import { durableWorkersHealth } from "@/lib/workers/health";
import {
  isolationMatchesEnrolledDescriptor,
  readQualifiedIsolationCapability,
  type IsolationDeliveryEvidence,
} from "./capability-evidence";
import { reservedHostOccupancy } from "./host-capacity-evidence";
import { hasActiveDeliveryLease } from "./enrollment/session-lease";
import { InvalidKeysetCursorError, parseCursorPayload, signCursorPayload } from "@/lib/keyset-cursor";

const defaultLogger = pino({
  name: "admin-execution-host-status",
  level: process.env.LOG_LEVEL ?? "info",
});

const HOST_LIMIT = 20;
const ACTIVE_SLOT_LIMIT = 200;
const ACTIVE_SLOT_STATUSES = [
  "Pending",
  "Running",
  "NeedsInput",
  "NeedsInputIdle",
  "HumanWorking",
] as const;
const ACTIVE_SLOT_RUN_KINDS = ["flow", "agent", "scratch"] as const;
const hostPageNamespace = "admin-execution-hosts";
const hostPageCursor = z.strictObject({
  userId: z.string().min(1).max(256), active: z.boolean(), registeredAt: z.string().min(1).max(48), id: z.string().min(1).max(128),
});
type HostPageCursor = z.infer<typeof hostPageCursor>;
type InventoryPage = Readonly<{ hosts: readonly AdminExecutionHostRow[]; nextCursor: string | null; total: number; revision: string }>;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CURSOR = /^(0|[1-9][0-9]{0,18})$/;
const POISON_CURSOR_MAX_LENGTH = 256;

function terminalSchedulerAttemptStatusSql() {
  return sql.join(
    TERMINAL_SCHEDULER_JOB_RUN_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );
}

type AdminStatusDb = Db;

type OutboundStatus = Readonly<{
  connected: boolean;
  missingRunOperations: readonly ProjectRunOperation[];
  connectionReason: "revoked" | "owner_inactive" | "draining" | "missing_run_operations" | null;
  transport: "wss" | "httpsPoll" | null;
  sessionId: string | null;
  storeId: string | null;
  observedAt: string | null;
  descriptor: ExecutionHostDescriptor | null;
  occupiedSlots: number;
  totalSlots: number | null;
  revision: string;
  ownerLabel: string | null;
  readyProjects: number;
}>;

type HostRow = {
  id: string;
  host_key: string;
  display_name: string;
  kind: ExecutionHost["kind"];
  readiness: ExecutionHost["readiness"];
  readiness_reason: string | null;
  last_boot_id: string | null;
  registry_boot_id: string | null;
  last_seen_at: Date | string | null;
  capabilities: Record<string, unknown>;
  registered_at: Date | string;
  retired_at: Date | string | null;
  connected: boolean;
  credential_revoked: boolean;
  owner_inactive: boolean;
  draining: boolean;
  effective_operations: string[] | null;
  mode: OutboundStatus["transport"];
  session_id: string | null;
  delivery_boot_id: string | null;
  delivery_generation: string | null;
  credential_generation: string | null;
  observation_id: string | null;
  store_id: string | null;
  descriptor: ExecutionHostDescriptor | null;
  observed_at: Date | string | null;
  occupied_slots: number;
  total_slots: number | null;
  owner_label: string | null;
  revision: string | null;
  ready_projects: number;
  cursor_registered_at: string;
};

type LatestObservationRow = {
  id: string;
  status: string;
  claimed_at: Date | string;
  finished_at: Date | string | null;
  summary: Record<string, unknown> | null;
};

type HostIsolationReadiness = Readonly<{
  version: 1;
  status: "eligible" | "unavailable" | "legacy";
  os: "darwin" | "linux" | "win32" | null;
  action: "choose_host" | "retry_verification" | "wait_for_host" | null;
}>;

export type AdminExecutionHostRow = Readonly<{
  id: string;
  hostKey: string;
  displayName: string;
  kind: string;
  readiness: string;
  readinessReason: string | null;
  bootId: string | null;
  lastSeenAt: string | null;
  version: string | null;
  capabilities: Record<string, unknown>;
  registeredAt: string;
  retiredAt: string | null;
  outbound?: OutboundStatus;
  isolation: HostIsolationReadiness;
}>;

export type AdminPanelFailure = Readonly<{ unavailable: true }>;

type AdminSelectedHost =
  | Readonly<{
      kind: "registered";
      hostKey: string;
      hostId: string;
      draining?: true;
      maxConcurrentRuns?: number;
    }>
  | Readonly<{ kind: "unregistered" | "registry_unavailable"; hostKey: string }>
  | Readonly<{ kind: "invalid_configuration" }>;

export type AdminActiveSlotType =
  "flow" | "agent" | "project_scratch" | "private_scratch";

export type AdminActiveSlotAuthor = Readonly<{
  id: string;
  name: string | null;
  email: string;
}>;

export type AdminActiveSlotProject = Readonly<{
  id: string;
  slug: string;
  name: string;
}>;

export type AdminActiveSlotUsage = Readonly<{
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
}>;

export type AdminActiveSlot = Readonly<{
  runId: string;
  type: AdminActiveSlotType;
  status: string;
  author: AdminActiveSlotAuthor | null;
  project: AdminActiveSlotProject | null;
  startedAt: string;
  elapsedMs: number;
  executionMs: number | null;
  usage: AdminActiveSlotUsage;
  title: string | null;
  href: string | null;
  canOpen: boolean;
  canOperationalStop: boolean;
}>;

export type AdminExecutionHostStatus = Readonly<{
  sampledAt: string;
  hosts: readonly AdminExecutionHostRow[] | AdminPanelFailure;
  selectedHost: AdminSelectedHost | null;
  additionalHosts?: readonly AdminSelectedHost[];
  lag: ExecutionEventLagReadModel | AdminPanelFailure;
  latestSweep:
    | Readonly<{
        attemptId: string;
        status: string;
        claimedAt: string;
        finishedAt: string | null;
        observation: ExecutionObservabilitySummary | null;
        observationStatus: "available" | "unsupported";
      }>
    | AdminPanelFailure
    | null;
  activeSlots?: readonly AdminActiveSlot[] | AdminPanelFailure;
  workers: Readonly<Record<string, DurableWorkerState>>;
  schedulerClock: SchedulerClockStatus;
  poisonCursor: true | null;
  hostNextCursor?: string | null;
  hostPageCursor?: string | null;
  hostTotal?: number;
  hostInventoryRevision?: string;
}>;

export function isPanelUnavailable(value: unknown): value is AdminPanelFailure {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as AdminPanelFailure).unavailable === true
  );
}

function iso(value: Date | string | null): string | null {
  if (value === null) return null;

  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function rowsOf<T>(result: { rows?: unknown[] }): T[] {
  return (result.rows ?? []) as T[];
}

const legacyHostCapabilities = z.object({
  supervisorVersion: z.string().max(128).optional(), protocolVersion: z.number().int().optional(),
  workspaceProtocol: z.array(z.number().int()).max(16).optional(),
  adapters: z.array(z.string().max(128)).max(64).optional().catch(undefined),
  dataPlane: z.object({ version: z.string().max(128), eventStream: z.boolean(), asyncPrompt: z.boolean(), runtimeObjects: z.boolean() }).optional(),
});

async function listHosts(db: AdminStatusDb, limit: number, after?: HostPageCursor): Promise<{ rows: HostRow[]; total: number; revision: string }> {
  const { rows: [page] } = await db.execute<{ rows: HostRow[]; total: number; revision: string }>(sql`
    WITH hosts AS (
    SELECT
      h.id, h.host_key, h.display_name, h.kind, h.readiness, h.readiness_reason,
      coalesce(o.boot_id, h.last_boot_id) AS last_boot_id, h.last_boot_id AS registry_boot_id,
      greatest(h.last_seen_at, o.observed_at, d.last_contact_at) AS last_seen_at,
      h.capabilities, h.registered_at, h.retired_at, h.registered_at::text AS cursor_registered_at,
      e.revision::text AS revision, owner.email AS owner_label,
      (d.closed_at IS NULL AND d.expires_at > statement_timestamp()
        AND c.state = 'active' AND e.credential_revoked_at IS NULL AND h.retired_at IS NULL
        AND (e.owner_user_id IS NULL OR owner.account_status = 'active')) IS TRUE AS connected,
      e.credential_revoked_at IS NOT NULL AS credential_revoked,
      e.owner_user_id IS NOT NULL AND owner.account_status IS DISTINCT FROM 'active' AS owner_inactive,
      e.drain_requested_at IS NOT NULL AS draining,
      d.effective_operations,
      d.mode, d.session_id, d.boot_id AS delivery_boot_id,
      d.generation::text AS delivery_generation, d.credential_generation::text AS credential_generation,
      e.store_id, o.observation_id, o.descriptor, o.observed_at,
      CASE WHEN o.owner_slots IS NOT NULL THEN least(o.owner_slots, e.slot_ceiling) END AS total_slots,
      (SELECT count(DISTINCT readiness.project_id) FROM execution_host_project_readiness readiness
        JOIN execution_host_project_grants grant_row ON grant_row.host_id = h.id
          AND grant_row.project_id = readiness.project_id AND grant_row.revision = readiness.grant_revision
          AND grant_row.revoked_at IS NULL AND grant_row.binding_ack_generation = d.generation
        JOIN projects project ON project.id = readiness.project_id AND project.archived_at IS NULL
          AND grant_row.source_revision = project.execution_host_source_revision::text
        WHERE readiness.host_id = h.id AND readiness.reason IS NULL
          AND readiness.observation_id = o.observation_id AND readiness.expires_at > statement_timestamp())::int AS ready_projects,
      CASE WHEN e.host_id IS NOT NULL THEN ${reservedHostOccupancy(sql`h.id`)}::integer END AS occupied_slots
    FROM execution_hosts h
    LEFT JOIN execution_host_observations o ON o.host_id = h.id
    LEFT JOIN execution_host_enrollments e ON e.host_id = h.id
    LEFT JOIN execution_host_delivery d ON d.host_id = h.id
    LEFT JOIN execution_host_credentials c ON c.host_id = d.host_id AND c.generation = d.credential_generation
    LEFT JOIN users owner ON owner.id = e.owner_user_id
    ${after ? sql`WHERE ((h.retired_at IS NULL), h.registered_at, h.id) < (${after.active}, ${after.registeredAt}::timestamptz, ${after.id})` : sql``}
    ORDER BY (h.retired_at IS NULL) DESC, h.registered_at DESC, h.id DESC
    LIMIT ${limit + 1})
    SELECT coalesce(jsonb_agg(to_jsonb(hosts) ORDER BY (retired_at IS NULL) DESC, registered_at DESC, id DESC), '[]'::jsonb) AS rows,
      (SELECT count(*)::int FROM execution_hosts) AS total,
      (SELECT revision::text FROM execution_host_inventory_revision WHERE id='singleton') AS revision
    FROM hosts
  `);
  if (!page.revision) throw new MaisterError("PRECONDITION", "Execution host inventory has no revision");
  return page;
}

function isolationDeliveryEvidence(row: HostRow): IsolationDeliveryEvidence | null {
  if (!row.connected || !row.delivery_boot_id || !row.delivery_generation ||
    !row.credential_generation || !row.effective_operations || !row.mode ||
    !row.session_id || !row.store_id) return null;

  return {
    bootId: row.delivery_boot_id,
    credentialGeneration: BigInt(row.credential_generation),
    effectiveOperations: row.effective_operations,
    generation: BigInt(row.delivery_generation),
    hostId: row.id,
    mode: row.mode,
    observationId: row.observation_id,
    sessionId: row.session_id,
    storeId: row.store_id,
  };
}

function hostIsolationReadiness(row: HostRow): HostIsolationReadiness {
  const environment = row.descriptor?.executionEnvironment?.os;
  const os = environment === "darwin" || environment === "linux" || environment === "win32"
    ? environment
    : null;
  const base = { version: 1, os } as const;
  const outbound = row.kind === "outbound";

  if (row.retired_at !== null || row.credential_revoked || row.owner_inactive || row.draining)
    return { ...base, status: "unavailable", action: "choose_host" };

  const lease = outbound ? isolationDeliveryEvidence(row) : null;
  if (outbound ? !lease : row.readiness !== "ready")
    return { ...base, status: "unavailable", action: "wait_for_host" };

  if (lease ? !negotiatedExecutionIsolation(lease.effectiveOperations) : row.capabilities.isolation === undefined)
    return { ...base, status: "legacy", action: "choose_host" };

  const qualified = readQualifiedIsolationCapability({
    id: row.id,
    hostKey: row.host_key,
    kind: row.kind,
    lastBootId: row.registry_boot_id,
    capabilities: row.capabilities,
    readiness: row.readiness,
    retiredAt: null,
  }, lease);
  if (!qualified || (outbound && (!row.descriptor || !isolationMatchesEnrolledDescriptor(qualified.capability, row.descriptor))))
    return { ...base, status: "unavailable", action: "retry_verification" };

  return { ...base, os: qualified.capability.os, status: "eligible", action: null };
}

function hostInventoryRow(row: HostRow): AdminExecutionHostRow {
    const missing = row.connected
      ? missingProjectRunOperations(row.effective_operations ?? [])
      : [];
    const capabilities = legacyHostCapabilities.safeParse(row.capabilities);
    return {
      id: row.id,
      hostKey: row.host_key,
      displayName: row.display_name,
      kind: row.kind,
      readiness: row.readiness,
      readinessReason: row.readiness_reason,
      bootId: row.last_boot_id,
      lastSeenAt: iso(row.last_seen_at),
      version: row.descriptor?.supervisor?.release ?? capabilities.data?.supervisorVersion ?? null,
      capabilities: capabilities.data ?? {},
      registeredAt: iso(row.registered_at)!,
      retiredAt: iso(row.retired_at),
      isolation: hostIsolationReadiness(row),
      ...(row.kind === "outbound" ? { outbound: {
        connected: row.connected,
        missingRunOperations: missing,
        connectionReason: row.credential_revoked ? "revoked" as const
          : row.owner_inactive ? "owner_inactive" as const
          : row.draining ? "draining" as const
          : missing.length > 0 ? "missing_run_operations" as const : null,
        transport: row.mode,
        sessionId: row.connected ? row.session_id : null,
        storeId: row.store_id,
        observedAt: iso(row.observed_at),
        descriptor: row.descriptor,
        occupiedSlots: row.occupied_slots,
        totalSlots: row.total_slots,
        revision: row.revision ?? "1",
        ownerLabel: row.owner_label,
        readyProjects: row.connected ? row.ready_projects : 0,
      } } : {}),
    };
}

export function readHostInventoryCursor(raw: string | string[] | undefined, userId: string): HostPageCursor | undefined {
  if (raw === undefined) return undefined;
  const cursor = typeof raw === "string" ? hostPageCursor.safeParse(parseCursorPayload(hostPageNamespace, raw)) : null;
  if (!cursor?.success || cursor.data.userId !== userId)
    throw new InvalidKeysetCursorError("Execution host cursor does not match this administrator");
  return cursor.data;
}

export async function readInventoryInvalidation(db: AdminStatusDb): Promise<Readonly<{ revision: string; presence: string }>> {
  const { rows: [value] } = await db.execute<{ revision: string; presence: string }>(sql`
    SELECT revision::text AS revision, (
      SELECT md5(coalesce(jsonb_agg(host.id ORDER BY host.id)::text, '[]'))
      FROM execution_hosts host
      WHERE host.kind='outbound' AND host.retired_at IS NULL AND ${hasActiveDeliveryLease(db, sql`host.id`)}
    ) AS presence
    FROM execution_host_inventory_revision WHERE id='singleton'
  `);
  if (!value) throw new MaisterError("PRECONDITION", "Execution host inventory has no revision");
  return value;
}

export async function readAdminHostInventory(db: AdminStatusDb, userId: string | undefined, after?: HostPageCursor, limit = HOST_LIMIT): Promise<InventoryPage> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new MaisterError("CONFIG", "Execution host page size must be 1–100");
  const { rows, total, revision } = await listHosts(db, limit, after);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    hosts: page.map(hostInventoryRow), total, revision,
    nextCursor: last && userId && rows.length > limit ? signCursorPayload(hostPageNamespace, {
      userId, active: last.retired_at === null, registeredAt: last.cursor_registered_at, id: last.id,
    }) : null,
  };
}

type ConfiguredHostLookup = readonly Pick<AdminExecutionHostRow, "id" | "hostKey" | "retiredAt">[] | AdminPanelFailure;

function observedConfiguredHost(
  hosts: ConfiguredHostLookup,
  { hostKey, draining, maxConcurrentRuns }: SelectedExecutionEndpoint,
): AdminSelectedHost {
  if (isPanelUnavailable(hosts))
    return { kind: "registry_unavailable", hostKey };
  const host = hosts.find(
    (candidate) => candidate.hostKey === hostKey && !candidate.retiredAt,
  );

  return host
    ? {
        kind: "registered",
        hostKey,
        hostId: host.id,
        ...(draining ? { draining: true } : {}),
        ...(maxConcurrentRuns === undefined ? {} : { maxConcurrentRuns }),
      }
    : { kind: "unregistered", hostKey };
}

function readSelectedHost(hosts: ConfiguredHostLookup): AdminSelectedHost | null {
  try {
    const configured = configuredSelectedExecutionEndpoint();

    return configured ? observedConfiguredHost(hosts, configured) : null;
  } catch (error) {
    if (isMaisterError(error) && error.code === "CONFIG")
      return { kind: "invalid_configuration" };
    throw error;
  }
}

function readAdditionalHosts(hosts: ConfiguredHostLookup): readonly AdminSelectedHost[] {
  try {
    return configuredAdditionalExecutionEndpoints().map((host) =>
      observedConfiguredHost(hosts, host),
    );
  } catch (error) {
    if (isMaisterError(error) && error.code === "CONFIG")
      return [{ kind: "invalid_configuration" }];
    throw error;
  }
}

async function latestSweepObservation(db: AdminStatusDb) {
  const result = await db.execute(sql`
    SELECT id, status, claimed_at, finished_at, summary
    FROM scheduler_job_runs
    WHERE job_id = ${DEFAULT_SYSTEM_SWEEP_JOB_ID}
      AND status IN (${terminalSchedulerAttemptStatusSql()})
    ORDER BY claimed_at DESC, id DESC
    LIMIT 1
  `);
  const row = rowsOf<LatestObservationRow>(result)[0];

  if (row === undefined) return null;
  const observation = parseExecutionObservability(
    row.summary?.executionObservability,
  );

  return {
    attemptId: row.id,
    status: row.status,
    claimedAt: iso(row.claimed_at)!,
    finishedAt: iso(row.finished_at),
    observation,
    observationStatus: observation ? "available" : "unsupported",
  } as const;
}

export function parsePoisonCursorSearchParams(
  params: Record<string, string | string[] | undefined>,
): { runId: string; consumerName: string } | undefined {
  const runId = params.poisonRun;
  const consumerName = params.poisonConsumer;

  if (runId === undefined && consumerName === undefined) return undefined;
  if (
    typeof runId !== "string" ||
    typeof consumerName !== "string" ||
    runId.length === 0 ||
    consumerName.length === 0 ||
    runId.length > POISON_CURSOR_MAX_LENGTH ||
    consumerName.length > POISON_CURSOR_MAX_LENGTH
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "poison pagination requires one non-empty poisonRun and poisonConsumer value",
    );
  }

  return { runId, consumerName };
}

async function settlePanel<T>(
  read: () => Promise<T>,
  panel: string,
  logger: Logger,
): Promise<T | AdminPanelFailure> {
  try {
    return await read();
  } catch (error) {
    logger.warn({ panel, ...queryErrorDiagnostics(error) }, "admin-execution-host-panel-failed");

    return { unavailable: true };
  }
}

type ActiveSlotRow = {
  run_id: string;
  run_kind: "flow" | "agent" | "scratch";
  company_id: string | null;
  status: string;
  started_at: Date | string;
  project_id: string | null;
  project_slug: string | null;
  project_name: string | null;
  author_id: string | null;
  author_name: string | null;
  author_email: string | null;
  is_project_scratch: boolean;
  can_open: boolean;
  slot_title: string | null;
  input_tokens: number | string | null;
  output_tokens: number | string | null;
  cache_read_tokens: number | string | null;
  cache_creation_tokens: number | string | null;
};

async function readCompanySlotControls(
  db: AdminStatusDb,
  companyId: string,
  runId: string,
  viewerUserId: string | null,
): Promise<Pick<AdminActiveSlot, "canOpen" | "canOperationalStop">> {
  if (viewerUserId === null)
    return { canOpen: false, canOperationalStop: false };

  try {
    return await db.transaction(async (tx) => {
      await assertCompanyRunReadAccessInTransaction(tx, viewerUserId, runId);

      try {
        await authorizeCompanyUserAction(
          tx,
          viewerUserId,
          companyId,
          "assignments:cancel",
        );

        return { canOpen: true, canOperationalStop: true };
      } catch (error) {
        if (!isMaisterError(error) || error.code !== "UNAUTHORIZED")
          throw error;

        return { canOpen: true, canOperationalStop: false };
      }
    });
  } catch (error) {
    if (!isRunUnavailableError(error) && !isRunKnowledgeUnavailable(error))
      throw error;

    return { canOpen: false, canOperationalStop: false };
  }
}

async function listActiveSlots(
  db: AdminStatusDb,
  now: Date,
  viewerUserId: string | null,
  logger: Logger,
): Promise<AdminActiveSlot[]> {
  const statusList = sql.join(
    ACTIVE_SLOT_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );
  const kindList = sql.join(
    ACTIVE_SLOT_RUN_KINDS.map((kind) => sql`${kind}`),
    sql`, `,
  );
  const viewerVisible = scratchRunVisibleSql(viewerUserId, {
    runs: "r",
    scratchRuns: "sr",
  });
  const projectVisible = scratchRunVisibleSql(null, {
    runs: "r",
    scratchRuns: "sr",
  });

  // Never select sr.initial_prompt, sr.error_message, r.error_message, or workspaces.branch.
  const result = await db.execute(sql`
    SELECT
      r.id AS run_id,
      r.run_kind,
      r.company_id,
      r.status,
      r.started_at,
      p.id AS project_id,
      p.slug AS project_slug,
      p.name AS project_name,
      u.id AS author_id,
      u.name AS author_name,
      u.email AS author_email,
      (r.run_kind = 'scratch' AND ${projectVisible}) AS is_project_scratch,
      CASE
        WHEN r.run_kind = 'scratch' THEN (${viewerVisible})
        ELSE true
      END AS can_open,
      CASE
        WHEN r.run_kind = 'scratch' THEN
          CASE WHEN (${viewerVisible}) THEN sr.name ELSE NULL END
        WHEN r.run_kind = 'flow' THEN COALESCE(t.title, f.flow_ref_id)
        ELSE COALESCE(r.agent_activity_snapshot->>'displayName', a.name, r.agent_id)
      END AS slot_title,
      COALESCE(rcr.input_tokens, 0) AS input_tokens,
      COALESCE(rcr.output_tokens, 0) AS output_tokens,
      COALESCE(rcr.cache_read_tokens, 0) AS cache_read_tokens,
      COALESCE(rcr.cache_creation_tokens, 0) AS cache_creation_tokens
    FROM runs r
    LEFT JOIN scratch_runs sr ON sr.run_id = r.id
    LEFT JOIN projects p ON p.id = r.project_id
    LEFT JOIN tasks t ON t.id = r.task_id
    LEFT JOIN flows f ON f.id = r.flow_id
    LEFT JOIN agents a ON a.id = r.agent_id
    LEFT JOIN users u ON u.id = COALESCE(sr.created_by_user_id, r.created_by_user_id)
    LEFT JOIN run_cost_rollups rcr ON rcr.run_id = r.id
    WHERE r.status IN (${statusList})
      AND r.run_kind IN (${kindList})
      AND r.agent_conversation_id IS NULL
    ORDER BY r.started_at DESC, r.id DESC
    LIMIT ${ACTIVE_SLOT_LIMIT}
  `);

  const rows = rowsOf<ActiveSlotRow>(result);
  const timings = await loadRunTimings(
    db,
    rows.map((row) => row.run_id),
    now,
  );

  const slots: AdminActiveSlot[] = [];

  // Each Company check takes short-lived authority locks under its own transaction.
  for (const row of rows) {
    const type: AdminActiveSlotType =
      row.run_kind === "scratch"
        ? row.is_project_scratch
          ? "project_scratch"
          : "private_scratch"
        : row.run_kind;

    const controls =
      row.company_id === null
        ? { canOpen: row.can_open, canOperationalStop: true }
        : await readCompanySlotControls(
            db,
            row.company_id,
            row.run_id,
            viewerUserId,
          );
    const timing = timings.get(row.run_id);
    const startedDate =
      row.started_at instanceof Date
        ? row.started_at
        : new Date(row.started_at);
    const elapsedMs =
      timing?.durationMs ?? Math.max(0, now.getTime() - startedDate.getTime());
    const executionMs = timing?.executionMs ?? null;
    const inputTokens = Number(row.input_tokens ?? 0);
    const outputTokens = Number(row.output_tokens ?? 0);
    const cacheReadTokens = Number(row.cache_read_tokens ?? 0);
    const cacheCreationTokens = Number(row.cache_creation_tokens ?? 0);

    slots.push({
      runId: row.run_id,
      type,
      status: row.status,
      author:
        row.author_id && row.author_email
          ? {
              id: row.author_id,
              name: row.author_name,
              email: row.author_email,
            }
          : null,
      project:
        row.project_id && row.project_slug && row.project_name
          ? {
              id: row.project_id,
              slug: row.project_slug,
              name: row.project_name,
            }
          : null,
      startedAt: iso(row.started_at)!,
      elapsedMs,
      executionMs,
      usage: {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
        totalTokens:
          inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens,
      },
      title: controls.canOpen ? row.slot_title : null,
      href: controls.canOpen
        ? row.run_kind === "scratch"
          ? `/scratch-runs/${row.run_id}`
          : `/runs/${row.run_id}`
        : null,
      ...controls,
    });
  }

  logger.debug(
    {
      adminUserId: viewerUserId,
      totalActiveSlots: slots.length,
      anonymizedPrivateCount: slots.filter(
        (slot) => slot.type === "private_scratch" && !slot.canOpen,
      ).length,
    },
    "admin active slots collected",
  );

  return slots;
}

export async function getAdminExecutionHostStatus(
  input: {
    db?: AdminStatusDb;
    now?: Date;
    poisonAfter?: { runId: string; consumerName: string };
    inventory?: { userId: string; raw?: string; after?: HostPageCursor };
    logger?: Logger;
    viewerUserId?: string | null;
  } = {},
): Promise<AdminExecutionHostStatus> {
  const db = input.db ?? (getDb() as unknown as AdminStatusDb);
  const now = input.now ?? new Date();
  const logger = input.logger ?? defaultLogger;
  const health = await getPlatformStatus();
  // D6: this page exists to diagnose a lagging or unreachable plane, so one
  // panel's failure — typically the collector hitting its 2 s statement
  // timeout, exactly the condition an operator came here to see — must not
  // take the stored sweep evidence and host list down with it.
  const [inventory, configuredHosts, lag, latestSweep, activeSlots] = await Promise.all([
    settlePanel(() => readAdminHostInventory(db, input.inventory?.userId, input.inventory?.after), "hosts", logger),
    settlePanel(async () => (await db.execute<{ id: string; hostKey: string; retiredAt: null }>(sql`
      SELECT id, host_key AS "hostKey", retired_at AS "retiredAt"
      FROM execution_hosts WHERE kind = 'local_direct' AND retired_at IS NULL
    `)).rows, "configured-hosts", logger),
    settlePanel(
      () =>
        collectExecutionEventLag({
          db,
          health,
          now,
          poisonAfter: input.poisonAfter,
        }),
      "lag",
      logger,
    ),
    settlePanel(() => latestSweepObservation(db), "latestSweep", logger),
    settlePanel(
      () => listActiveSlots(db, now, input.viewerUserId ?? null, logger),
      "activeSlots",
      logger,
    ),
  ]);

  const additionalHosts = readAdditionalHosts(configuredHosts);
  return {
    sampledAt: now.toISOString(),
    hosts: isPanelUnavailable(inventory) ? inventory : inventory.hosts,
    selectedHost: readSelectedHost(configuredHosts),
    ...(isPanelUnavailable(inventory) ? {} : {
      hostNextCursor: inventory.nextCursor, hostTotal: inventory.total, hostInventoryRevision: inventory.revision,
    }),
    hostPageCursor: input.inventory?.raw ?? null,
    ...(additionalHosts.length ? { additionalHosts } : {}),
    lag,
    latestSweep,
    activeSlots,
    workers: durableWorkersHealth(),
    schedulerClock: getSchedulerClockStatus(),
    // The pager needs only the presence of a cursor. Never echo caller IDs.
    poisonCursor: input.poisonAfter ? true : null,
  };
}

// Takes the RAW search params rather than a parsed cursor so the role check
// cannot be ordered after input parsing: an unauthenticated caller must not be
// able to tell a malformed cursor from a well-formed one.
export async function requireAdminExecutionHostStatus(
  input: {
    db?: AdminStatusDb;
    now?: Date;
    searchParams?: Record<string, string | string[] | undefined>;
    logger?: Logger;
  } = {},
): Promise<AdminExecutionHostStatus> {
  const admin = await requireGlobalRole("admin");

  const { searchParams, ...rest } = input;
  const poisonAfter = parsePoisonCursorSearchParams(searchParams ?? {});
  const raw = searchParams?.hostsAfter;
  const after = readHostInventoryCursor(raw, admin.id);

  return getAdminExecutionHostStatus({
    ...rest,
    viewerUserId: admin?.id ?? null,
    ...(poisonAfter ? { poisonAfter } : {}),
    inventory: { userId: admin.id, raw: typeof raw === "string" ? raw : undefined, after },
  });
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function formatProjectionRearmCommand(
  input: Readonly<{
    consumerName: string;
    runId: string;
    poisonEventId: string | null;
    lastRunSequence: string | null;
    errorEventId: string | null;
    errorGeneration: string | null;
  }>,
): string | null {
  if (
    input.consumerName.length === 0 ||
    input.runId.length === 0 ||
    input.poisonEventId === null ||
    input.poisonEventId.length === 0 ||
    input.errorEventId !== input.poisonEventId ||
    input.errorGeneration === null ||
    !UUID.test(input.errorGeneration) ||
    (input.lastRunSequence !== null && !CURSOR.test(input.lastRunSequence))
  )
    return null;

  return [
    "pnpm --filter maister-web execution:projection:rearm",
    `--consumer ${shellQuote(input.consumerName)}`,
    `--run ${shellQuote(input.runId)}`,
    `--event ${shellQuote(input.poisonEventId)}`,
    `--cursor ${shellQuote(input.lastRunSequence ?? "null")}`,
    `--error-generation ${shellQuote(input.errorGeneration)}`,
  ].join(" ");
}
