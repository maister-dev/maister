import "server-only";
import { refreshBoundFlowProjections } from "@/lib/project-dependencies/host-flow-projections";

import type { Db } from "./db";
import type { ProjectDefaultRunnerReadiness } from "../../../runtime/execution-host-project-binding";

import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { bindingDigest, projectSource } from "./project-binding-authority";
import { PROJECT_DEFAULT_RUNNER_READINESS } from "../../../runtime/execution-host-project-binding";
import {
  workspaceEvidenceDigest,
} from "../../../runtime/workspace-prepare";
import {
  executionHostEnrollments,
  executionHostProjectGrants,
  executionHosts,
  projects,
  platformAcpRunners,
  platformRuntimeSettings,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { MaisterError } from "@/lib/errors";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";

import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { projectRunnerSmokeDigest, matchesProjectRunnerEvidence, runnerTransportRefusal, supportsRunnerCheck } from "./project-readiness-predicate";
import { executionProfileDigest, noteInteractiveRunnerDemand } from "./project-run-readiness";
import { databaseNow } from "./enrollment/invitations";
import { hasActiveDeliveryLease } from "./enrollment/session-lease";
import { personalHostGrantActiveSql } from "./grant-eligibility-sql";
import { eligibleDirectHostIds } from "./project-preference";
import { projectHostPageLimit, readProjectHostCursor, signProjectHostCursor } from "./project-host-cursor";

export { bindingDigest, projectSource };

const log = pino({ name: "project-execution-host-bindings" });
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);
const revision = z.string().regex(/^(0|[1-9][0-9]{0,18})$/u);
const projectPlacementSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("inherit") }),
  z.strictObject({ kind: z.literal("anyEligible") }),
  z.strictObject({ kind: z.literal("pinned"), executionHostId: id }),
]);

export const projectBindingMutation = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("setPolicy"),
    placement: projectPlacementSchema,
  }),
  z.strictObject({
    kind: z.literal("approveBinding"),
    binding: z.strictObject({
      hostId: id,
      repositoryId: id,
      sourceRevision: revision,
      offerId: revision.optional(),
    }),
  }),
  z.strictObject({
    kind: z.literal("removeBinding"),
    hostId: id,
    grantRevision: revision,
  }),
]);

type Authority = Readonly<{ projectId: string; actorId: string }>;
type Mutation = z.infer<typeof projectBindingMutation>;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Project = Pick<
  typeof projects.$inferSelect,
  | "id"
  | "sourceKind"
  | "sourceLocatorDigest"
  | "repoPath"
  | "maisterYamlPath"
  | "repoUrl"
  | "mainBranch"
  | "executionHostSourceRevision"
  | "executionHostPreferenceRevision"
  | "executionHostAutoPlacement"
  | "defaultExecutionHostId"
>;
type Runner = typeof platformAcpRunners.$inferSelect;
type Probe = { runnerRevision: string; effectiveProfileDigest: string; profileDigest: string | null;
  reason: string | null; checkedAt: string; expiresAt: string };
type HostBinding = {
  host_id: string;
  display_name: string;
  personal: boolean;
  offer_id: string | null;
  grant_revision: string | null;
  previous_source_changed: boolean | null;
  binding_digest: string | null;
  applied_at: string | null;
  connected: boolean;
  acknowledged: boolean;
  delivery_generation: string | null;
  delivery_mode: "wss" | "httpsPoll" | null;
  operations: string[] | null;
  probes: Record<string, Probe>;
  check_in_progress: boolean;
  cooldown_until: string | null;
};
type BindingRevision = {
  kind: "offer" | "grant";
  host_id: string;
  revision: string;
  removed: boolean;
};

function settingsConflict(reason: string, message: string): MaisterError {
  return new MaisterError("CONFLICT", message, { details: { reason } });
}

function assertSettingsTag(ifMatch: string | null, current: string): void {
  if (ifMatch !== current)
    throw settingsConflict(
      "settings_revision_mismatch",
      "Refresh project host settings before changing placement or a binding",
    );
}

function projectSourceQuery(db: Db, projectId: string) {
  return db
    .select({
      id: projects.id,
      sourceKind: projects.sourceKind,
      sourceLocatorDigest: projects.sourceLocatorDigest,
      repoPath: projects.repoPath,
      maisterYamlPath: projects.maisterYamlPath,
      repoUrl: projects.repoUrl,
      mainBranch: projects.mainBranch,
      executionHostSourceRevision: projects.executionHostSourceRevision,
      defaultExecutionHostId: projects.defaultExecutionHostId,
      executionHostAutoPlacement: projects.executionHostAutoPlacement,
      executionHostPreferenceRevision: projects.executionHostPreferenceRevision,
    })
    .from(projects)
    .where(eq(projects.id, projectId));
}

async function readBindingRevisions(
  db: Db,
  projectId: string,
): Promise<BindingRevision[]> {
  const { rows } = await db.execute<BindingRevision>(sql`
    WITH offers AS (
      SELECT DISTINCT ON (host_id) 'offer' AS kind, host_id,
        revision::text AS revision, withdrawn_at IS NOT NULL AS removed
      FROM execution_host_project_offers
      WHERE project_id = ${projectId}
      ORDER BY host_id, execution_host_project_offers.revision DESC
    ), grants AS (
      SELECT DISTINCT ON (host_id) 'grant' AS kind, host_id,
        revision::text AS revision, revoked_at IS NOT NULL AS removed
      FROM execution_host_project_grants
      WHERE project_id = ${projectId}
      ORDER BY host_id, execution_host_project_grants.revision DESC
    )
    SELECT * FROM offers UNION ALL SELECT * FROM grants ORDER BY kind, host_id
  `);
  return rows;
}

async function lockProjectSource(
  tx: Transaction,
  projectId: string,
): Promise<Project | undefined> {
  const [project] = await projectSourceQuery(tx, projectId).for("update");
  return project;
}

function readProjectBindings(
  db: Db,
  projectId: string,
  runnerIds: readonly string[] = [],
  checkedRunnerId: string | null = null,
): Promise<HostBinding[]> {
  return db
    .execute<HostBinding>(
      sql`
    SELECT host.id AS host_id, host.display_name, (enrollment.owner_user_id IS NOT NULL) AS personal,
      offer.revision::text AS offer_id, grant_row.revision::text AS grant_revision,
      grant_row.binding_digest, grant_row.applied_at::text AS applied_at,
      -- Revoked rows explain a stale approval only. They cannot contribute
      -- grant identity, readiness or ACK evidence to the active binding.
      CASE WHEN grant_row.revision IS NULL THEN (
        SELECT prior.source_revision <> project.execution_host_source_revision::text
        FROM execution_host_project_grants prior
        WHERE prior.project_id = project.id AND prior.host_id = host.id
          AND prior.offer_revision IS NOT DISTINCT FROM offer.revision
          AND prior.revoked_at IS NOT NULL
        ORDER BY prior.revision DESC LIMIT 1
      ) END AS previous_source_changed,
      ${hasActiveDeliveryLease(db, sql`host.id`)} AS connected,
      coalesce(grant_row.binding_ack_generation = delivery.generation
        AND grant_row.binding_ack_action = 'install', false) AS acknowledged,
      delivery.generation::text AS delivery_generation, delivery.mode AS delivery_mode,
      delivery.effective_operations AS operations,
      coalesce(probes.evidence, '{}') AS probes,
      coalesce(check_row.in_flight_until > statement_timestamp(), false) AS check_in_progress,
      CASE WHEN check_row.cooldown_until > statement_timestamp() THEN check_row.cooldown_until::text END AS cooldown_until
    FROM execution_host_enrollments enrollment
    JOIN execution_hosts host ON host.id = enrollment.host_id
    JOIN projects project ON project.id = ${projectId}
    LEFT JOIN execution_host_delivery delivery ON delivery.host_id = host.id
    LEFT JOIN execution_host_observations observed ON observed.host_id = host.id
    LEFT JOIN execution_host_project_offers offer ON offer.host_id = host.id
      AND offer.project_id = ${projectId} AND offer.withdrawn_at IS NULL
    LEFT JOIN execution_host_project_grants grant_row ON grant_row.host_id = host.id
      AND grant_row.project_id = ${projectId} AND grant_row.revoked_at IS NULL
      AND grant_row.offer_revision IS NOT DISTINCT FROM offer.revision
    LEFT JOIN LATERAL (
      SELECT jsonb_object_agg(probe.runner_id, jsonb_build_object(
        'runnerRevision', probe.runner_revision, 'effectiveProfileDigest', probe.effective_profile_digest,
        'profileDigest', probe.runner_smoke_profile_digest, 'reason', probe.reason,
        'checkedAt', probe.checked_at, 'expiresAt', probe.expires_at
      )) AS evidence FROM execution_host_project_readiness probe
      WHERE probe.host_id = host.id AND probe.project_id = project.id AND probe.grant_revision = grant_row.revision
        AND probe.runner_id = ANY(${sql.param(runnerIds)}::text[]) AND probe.observation_id = observed.observation_id
        AND probe.expires_at > statement_timestamp()
    ) probes ON true
    LEFT JOIN execution_host_runner_check_locks check_row ON check_row.host_id = host.id
      AND check_row.project_id = project.id AND check_row.grant_revision = grant_row.revision
      AND check_row.runner_id = ${checkedRunnerId}
    LEFT JOIN users owner ON owner.id = enrollment.owner_user_id
    WHERE host.retired_at IS NULL AND enrollment.credential_revoked_at IS NULL
      AND ${personalHostGrantActiveSql({
        ownerUserId: sql`enrollment.owner_user_id`,
        ownerAccountStatus: sql`owner.account_status`,
        offerRevision: sql`offer.revision`,
        offerWithdrawnAt: sql`offer.withdrawn_at`,
      })}
    ORDER BY host.id COLLATE "C"
  `,
    )
    .then(({ rows }) => rows);
}

const defaultRunnerReadiness = z.enum(PROJECT_DEFAULT_RUNNER_READINESS);

function runnerReadiness(row: HostBinding, runner: Runner): {
  readiness: ProjectDefaultRunnerReadiness; probe: Probe | null; runnerRevision: string;
} {
  const runnerRevision = projectRunnerRevision(runner);
  const result = (readiness: ProjectDefaultRunnerReadiness, probe: Probe | null = null) =>
    ({ readiness, probe, runnerRevision });
  if (!row.connected || !row.delivery_generation || !row.delivery_mode || !row.operations)
    return result("host_disconnected");
  if (!row.acknowledged) return result("binding_pending");
  if (!runner.enabled) return result("runner_disabled");
  const refusal = runnerTransportRefusal(row.operations);
  if (refusal) return result(refusal);
  const profile = executionProfileDigest({
    generation: BigInt(row.delivery_generation), mode: row.delivery_mode, effectiveOperations: row.operations,
  });
  const probe = row.probes[runner.id] ?? null;
  if (!probe || !matchesProjectRunnerEvidence({ ...probe, runnerSmokeProfileDigest: probe.profileDigest }, runnerRevision, profile, projectRunnerSmokeDigest(runner))) return result("probe_pending");
  const readiness = defaultRunnerReadiness.safeParse(probe.reason ?? "ready");
  return readiness.success ? result(readiness.data, probe) : result("probe_pending");
}

function projectBindingSettings(
  project: Project,
  rows: readonly HostBinding[],
  revisions: readonly BindingRevision[],
  displayRows: readonly HostBinding[] = [],
  defaultRunner?: Runner,
  selectedRunner?: Runner,
) {
  const source = projectSource(project);
  const placement = project.executionHostAutoPlacement
    ? { kind: "anyEligible" as const }
    : project.defaultExecutionHostId
    ? {
        kind: "pinned" as const,
        executionHostId: project.defaultExecutionHostId,
      }
    : { kind: "inherit" as const };
  const preferenceRevision = String(project.executionHostPreferenceRevision);
  const eligibilityRevision = workspaceEvidenceDigest({
    source,
    revisions,
    hosts: rows.map((row) => [
      row.host_id,
      row.offer_id,
      row.grant_revision,
      row.binding_digest,
      row.applied_at,
    ]),
  });
  const bindings = displayRows.map((row) => {
    const state = row.grant_revision === null
        ? row.previous_source_changed ? "sourceChanged" : "offered"
        : row.binding_digest !==
            bindingDigest(project, row.host_id, row.offer_id)
          ? "sourceChanged"
          : row.applied_at
            ? "applied"
            : "pendingApply";
    const selected = selectedRunner ? runnerReadiness(row, selectedRunner) : null;
    const probe = state === "applied" ? selected?.probe : null;
    return {
      hostId: row.host_id,
      displayName: row.display_name,
      offerId: row.offer_id,
      repositoryId: source.repositoryId,
      sourceRevision: source.sourceRevision,
      grantRevision: row.grant_revision,
      appliedAt: row.applied_at === null ? null : new Date(row.applied_at).toISOString(),
      state,
      connectionState: row.connected ? "connected" as const : "disconnected" as const,
      defaultRunnerReadiness: state === "applied"
        ? defaultRunner ? runnerReadiness(row, defaultRunner).readiness
          : !row.connected ? "host_disconnected" as const : !row.acknowledged ? "binding_pending" as const : "runner_unselected" as const
        : null,
      selectedRunnerReadiness: selectedRunner && selected ? {
        runnerId: selectedRunner.id, runnerRevision: selected.runnerRevision,
        readiness: state === "applied" ? selected.readiness : "binding_pending" as const,
        profileDigest: probe?.profileDigest ?? null,
        checkedAt: probe ? new Date(probe.checkedAt).toISOString() : null,
        expiresAt: probe ? new Date(probe.expiresAt).toISOString() : null,
        checkCapable: state === "applied" && row.connected && row.acknowledged && selectedRunner.enabled &&
          Boolean(row.operations && supportsRunnerCheck(row.operations)),
        checkInProgress: row.check_in_progress,
        cooldownUntil: row.cooldown_until ? new Date(row.cooldown_until).toISOString() : null,
      } : null,
    };
  });
  const sourceReason = !source.origin ? "portable_source_required" as const : !source.branch ? "invalid_source_branch" as const : null;
  const sourceDetails = { repositoryId: source.repositoryId, sourceRevision: source.sourceRevision,
    locator: source.origin ? source.locator : null, branch: source.branch, reason: sourceReason };
  return {
    body: { placement, preferenceRevision, eligibilityRevision, bindings, source: sourceDetails },
    etag: `"${preferenceRevision}:${eligibilityRevision}"`,
  };
}

export async function getProjectBindingSettings(
  db: Db,
  { projectId, actorId }: Authority,
  url?: string,
  refreshRunnerDemand = false,
) {
  return db.transaction(async (tx) => {
    await assertTaskLaunchUserAuthority(tx, projectId, actorId, [
      "editSettings",
    ]);
    const [project] = await projectSourceQuery(tx, projectId);
    if (!project)
      throw settingsConflict(
        "settings_revision_mismatch",
        "Project host settings changed",
      );
    const scope = { projectId, actorId, audience: "settings" as const };
    const after = url ? readProjectHostCursor(url, scope) : undefined;
    const selectedId = url ? new URL(url).searchParams.get("runnerId") : null;
    if (selectedId !== null && !id.safeParse(selectedId).success)
      throw new MaisterError("CONFIG", "Select a valid runner");
    const [defaults] = await tx.select({ runnerId: sql<string | null>`coalesce(${projects.defaultRunnerId}, ${platformRuntimeSettings.defaultRunnerId})` })
      .from(projects).leftJoin(platformRuntimeSettings, eq(platformRuntimeSettings.id, "singleton"))
      .where(eq(projects.id, projectId));
    const ids = [defaults?.runnerId, selectedId].filter((id): id is string => Boolean(id));
    const runners = ids.length ? await tx.select().from(platformAcpRunners)
      .where(inArray(platformAcpRunners.id, ids)) : [];
    const defaultRunner = runners.find((runner) => runner.id === defaults?.runnerId);
    const selectedRunner = selectedId === null ? defaultRunner : runners.find((runner) => runner.id === selectedId);
    if (refreshRunnerDemand && selectedRunner && selectedRunner.id !== defaultRunner?.id)
      await noteInteractiveRunnerDemand(tx, projectId, [selectedRunner.id]);
    const scopedIds = [...new Set([defaultRunner?.id, selectedRunner?.id].filter((value) => value !== undefined))];
    const rows = await readProjectBindings(tx, projectId, scopedIds, selectedRunner?.id);

    const directIds = await eligibleDirectHostIds(tx, project.id);
    const directHosts = directIds.length ? await tx.select({ id: executionHosts.id, displayName: executionHosts.displayName })
      .from(executionHosts).where(inArray(executionHosts.id, [...directIds])).orderBy(executionHosts.id) : [];
    const pin = rows.find(({ host_id }) => host_id === project.defaultExecutionHostId);
    const settings = projectBindingSettings(project, rows, await readBindingRevisions(tx, projectId), rows, defaultRunner, selectedRunner);
    const viewStates = settings.body.bindings;
    const eligible = after ? viewStates.filter(({ hostId }) => hostId > after.id) : viewStates;
    const page = eligible.slice(0, projectHostPageLimit);
    const tail = page.at(-1);
    const choices = await tx.select({ id: platformAcpRunners.id, adapter: platformAcpRunners.adapter, model: platformAcpRunners.model })
      .from(platformAcpRunners).where(eq(platformAcpRunners.enabled, true)).orderBy(platformAcpRunners.id);
    const runnerChoices = choices
      .map(({ id: runnerId, adapter, model }) => ({ id: runnerId, label: `${runnerId} · ${adapter} · ${model}` }));

    return {
      etag: settings.etag,
      body: {
        ...settings.body, bindings: page, directHosts, runnerChoices, defaultRunnerId: defaultRunner?.id ?? null,
        pinnedHostLabel: pin?.display_name ?? directHosts.find(({ id }) => id === project.defaultExecutionHostId)?.displayName ?? null,
        nextCursor: tail && eligible.length > page.length ? signProjectHostCursor(scope, { id: tail.hostId }) : null,
        viewRevision: workspaceEvidenceDigest({ authority: settings.etag, directHosts, runnerChoices, states: viewStates }),
      },
    };
  }, { isolationLevel: "repeatable read" });
}

export type ProjectBindingSettings = Awaited<ReturnType<typeof getProjectBindingSettings>>["body"];

async function setPlacement(
  tx: Transaction,
  project: Project,
  hosts: readonly HostBinding[],
  placement: z.infer<typeof projectPlacementSchema>,
): Promise<bigint> {
  const auto = placement.kind === "anyEligible";
  const hostId = placement.kind === "pinned" ? placement.executionHostId : null;
  const existingRevision = project.executionHostPreferenceRevision;
  if (auto === project.executionHostAutoPlacement && hostId === project.defaultExecutionHostId)
    return BigInt(existingRevision);
  if (hostId) {
    const grant = hosts.find((host) => host.host_id === hostId);
    const approved = grant?.binding_digest &&
      grant.binding_digest === bindingDigest(project, hostId, grant.offer_id);
    if (!approved && !(await eligibleDirectHostIds(tx, project.id)).includes(hostId))
      throw settingsConflict("host_ineligible", "Select a host approved for this project");
  }
  if (existingRevision === Number.MAX_SAFE_INTEGER)
    throw settingsConflict("settings_revision_mismatch", "The project host preference revision is exhausted");
  const revision = existingRevision + 1;
  await tx.update(projects).set({
    defaultExecutionHostId: hostId,
    executionHostAutoPlacement: auto,
    executionHostPreferenceRevision: revision,
  }).where(eq(projects.id, project.id));
  return BigInt(revision);
}

export function isProjectBindingETag(value: string | null): value is string {
  return value !== null && /^"[1-9][0-9]{0,15}:[a-f0-9]{64}"$/u.test(value);
}

export async function changeProjectBinding(
  db: Db,
  authority: Authority,
  ifMatch: string | null,
  mutation: Mutation,
): Promise<string> {
  const { projectId, actorId } = authority;
  if (!isProjectBindingETag(ifMatch))
    throw settingsConflict(
      "settings_revision_mismatch",
      "Use the current project host settings ETag",
    );
  const hostId =
    mutation.kind === "approveBinding"
      ? mutation.binding.hostId
      : mutation.kind === "removeBinding" ? mutation.hostId : null;
  const revision = await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    await assertTaskLaunchUserAuthority(tx, projectId, actorId, [
      "editSettings",
    ]);
    const project = await lockProjectSource(tx, projectId);
    if (!project)
      throw settingsConflict(
        "settings_revision_mismatch",
        "Project host settings changed",
      );
    if (hostId)
      await tx
        .select({ hostId: executionHostEnrollments.hostId })
        .from(executionHostEnrollments)
        .where(eq(executionHostEnrollments.hostId, hostId))
        .for("update");
    const hosts = await readProjectBindings(tx, projectId);
    const currentTag = projectBindingSettings(
      project,
      hosts,
      await readBindingRevisions(tx, projectId),
    ).etag;
    if (mutation.kind === "setPolicy") {
      assertSettingsTag(ifMatch, currentTag);
      return setPlacement(tx, project, hosts, mutation.placement);
    }
    if (hostId === null) throw new Error("Missing project binding host");
    const [previous] = await tx
      .select()
      .from(executionHostProjectGrants)
      .where(
        and(
          eq(executionHostProjectGrants.hostId, hostId),
          eq(executionHostProjectGrants.projectId, projectId),
        ),
      )
      .orderBy(desc(executionHostProjectGrants.revision))
      .limit(1);

    if (mutation.kind === "removeBinding") {
      if (!previous || mutation.grantRevision !== previous.revision.toString())
        throw settingsConflict(
          "binding_revision_mismatch",
          "Refresh the binding revision before removing it",
        );
      if (previous.revokedAt) return previous.revision;
      assertSettingsTag(ifMatch, currentTag);
      await declareStageDHostRegistryWriter(tx);
      await tx
        .update(executionHostProjectGrants)
        .set({ revokedAt: await databaseNow(tx) })
        .where(
          and(
            eq(executionHostProjectGrants.hostId, hostId),
            eq(executionHostProjectGrants.projectId, projectId),
            eq(executionHostProjectGrants.revision, previous.revision),
            isNull(executionHostProjectGrants.revokedAt),
          ),
        );
      if (project.sourceKind === "remote")
        await refreshBoundFlowProjections(tx, projectId);
      return previous.revision;
    }

    const host = hosts.find((candidate) => candidate.host_id === hostId);
    if (!host || (mutation.binding.offerId ?? null) !== host.offer_id)
      throw settingsConflict(
        "host_offer_required",
        "The host must be offered to this project before it can be approved",
      );
    const source = projectSource(project);
    if (
      !source.origin ||
      !source.branch ||
      mutation.binding.repositoryId !== source.repositoryId ||
      mutation.binding.sourceRevision !== source.sourceRevision
    )
      throw settingsConflict(
        "repo_binding_source_changed",
        "Approve the project's current repository and source revision",
      );
    const digest = bindingDigest(project, hostId, host.offer_id);
    if (previous?.revokedAt === null && previous.bindingDigest === digest)
      return previous.revision;
    assertSettingsTag(ifMatch, currentTag);
    const now = await databaseNow(tx);
    await declareStageDHostRegistryWriter(tx);
    if (previous?.revokedAt === null)
      await tx
        .update(executionHostProjectGrants)
        .set({ revokedAt: now })
        .where(
          and(
            eq(executionHostProjectGrants.hostId, hostId),
            eq(executionHostProjectGrants.projectId, projectId),
            eq(executionHostProjectGrants.revision, previous.revision),
            isNull(executionHostProjectGrants.revokedAt),
          ),
        );
    const newRevision = (previous?.revision ?? 0n) + 1n;
    await tx.insert(executionHostProjectGrants).values({
      hostId,
      projectId,
      revision: newRevision,
      approvedByUserId: actorId,
      approvedAt: now,
      offerRevision: host.offer_id === null ? null : BigInt(host.offer_id),
      repositoryId: source.repositoryId,
      sourceRevision: source.sourceRevision,
      bindingDigest: digest,
    });
    if (project.sourceKind === "remote")
      await refreshBoundFlowProjections(tx, projectId);
    return newRevision;
  });
  log.info(
    {
      hostId,
      projectId,
      actorId,
      mutation: mutation.kind,
      revision: revision.toString(),
    },
    "project execution host binding reconciled",
  );
  return revision.toString();
}
