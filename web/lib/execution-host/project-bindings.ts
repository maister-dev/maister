import "server-only";

import type { Db } from "./db";

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { normalizePublicationOrigin } from "../../../runtime/workspace-publication";
import {
  isWorkspaceSourceRef,
  workspaceEvidenceDigest,
} from "../../../runtime/workspace-prepare";
import {
  executionHostEnrollments,
  executionHostProjectGrants,
  projects,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { MaisterError } from "@/lib/errors";
import { takeSchedulerLock } from "@/lib/scheduler";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { databaseNow } from "./enrollment/invitations";

const log = pino({ name: "project-execution-host-bindings" });
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);
const revision = z.string().regex(/^(0|[1-9][0-9]{0,18})$/u);

export const projectBindingMutation = z.discriminatedUnion("kind", [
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
  | "repoUrl"
  | "mainBranch"
  | "configExportRevision"
  | "executionHostPreferenceRevision"
  | "defaultExecutionHostId"
>;
type HostBinding = {
  host_id: string;
  display_name: string;
  personal: boolean;
  offer_id: string | null;
  grant_revision: string | null;
  binding_digest: string | null;
  applied_at: Date | null;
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
      "Refresh project host settings before changing a binding",
    );
}

function projectSourceQuery(db: Db, projectId: string) {
  return db
    .select({
      id: projects.id,
      repoUrl: projects.repoUrl,
      mainBranch: projects.mainBranch,
      configExportRevision: projects.configExportRevision,
      defaultExecutionHostId: projects.defaultExecutionHostId,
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
): Promise<HostBinding[]> {
  return db
    .execute<HostBinding>(
      sql`
    SELECT host.id AS host_id, host.display_name, (enrollment.owner_user_id IS NOT NULL) AS personal,
      offer.revision::text AS offer_id, grant_row.revision::text AS grant_revision,
      grant_row.binding_digest, grant_row.applied_at
    FROM execution_host_enrollments enrollment
    JOIN execution_hosts host ON host.id = enrollment.host_id
    LEFT JOIN execution_host_project_offers offer ON offer.host_id = host.id
      AND offer.project_id = ${projectId} AND offer.withdrawn_at IS NULL
    LEFT JOIN execution_host_project_grants grant_row ON grant_row.host_id = host.id
      AND grant_row.project_id = ${projectId} AND grant_row.revoked_at IS NULL
      AND grant_row.offer_revision IS NOT DISTINCT FROM offer.revision
    LEFT JOIN users owner ON owner.id = enrollment.owner_user_id
    WHERE host.retired_at IS NULL AND enrollment.credential_revoked_at IS NULL
      AND (enrollment.owner_user_id IS NULL OR (offer.revision IS NOT NULL AND owner.account_status = 'active'))
    ORDER BY host.id
  `,
    )
    .then(({ rows }) => rows);
}

function approvedGitLocator(value: string | null): string | null {
  if (!value || value.length > 4096 || /[\s\\]/u.test(value)) return null;
  const url = URL.parse(value);
  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "ssh:") ||
    !url.hostname ||
    url.pathname === "/" ||
    url.password ||
    url.search ||
    url.hash ||
    (url.username &&
      (url.protocol !== "ssh:" || !/^[a-z_][a-z0-9_-]{0,63}$/iu.test(url.username)))
  )
    return null;
  return url.href;
}

function projectSource(project: Project) {
  const locator = approvedGitLocator(project.repoUrl);
  const branch = `refs/heads/${project.mainBranch}`;
  return {
    repositoryId: project.id,
    sourceRevision: project.configExportRevision.toString(),
    locator,
    origin: locator === null ? null : normalizePublicationOrigin(locator),
    branch: isWorkspaceSourceRef(branch) ? branch : null,
  };
}

function bindingDigest(
  project: Project,
  hostId: string,
  offerId: string | null,
): string {
  return workspaceEvidenceDigest({
    hostId,
    offerId,
    source: projectSource(project),
  });
}

function projectBindingSettings(
  project: Project,
  rows: readonly HostBinding[],
  revisions: readonly BindingRevision[],
) {
  const source = projectSource(project);
  const placement = project.defaultExecutionHostId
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
      row.applied_at?.toISOString() ?? null,
    ]),
  });
  const bindings = rows.slice(0, 100).map((row) => ({
    hostId: row.host_id,
    displayName: row.display_name,
    offerId: row.offer_id,
    repositoryId: source.repositoryId,
    sourceRevision: source.sourceRevision,
    grantRevision: row.grant_revision,
    appliedAt: row.applied_at?.toISOString() ?? null,
    state:
      row.grant_revision === null
        ? "offered"
        : row.binding_digest !==
            bindingDigest(project, row.host_id, row.offer_id)
          ? "sourceChanged"
          : row.applied_at
            ? "applied"
            : "pendingApply",
  }));
  return {
    body: { placement, preferenceRevision, eligibilityRevision, bindings },
    etag: `"${preferenceRevision}:${eligibilityRevision}"`,
  };
}

export async function getProjectBindingSettings(
  db: Db,
  { projectId, actorId }: Authority,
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
    return projectBindingSettings(
      project,
      await readProjectBindings(tx, projectId),
      await readBindingRevisions(tx, projectId),
    );
  }, { isolationLevel: "repeatable read" });
}

export async function changeProjectBinding(
  db: Db,
  authority: Authority,
  ifMatch: string | null,
  mutation: Mutation,
): Promise<string> {
  const { projectId, actorId } = authority;
  if (!ifMatch || !/^"[1-9][0-9]{0,15}:[a-f0-9]{64}"$/u.test(ifMatch))
    throw settingsConflict(
      "settings_revision_mismatch",
      "Use the current project host settings ETag",
    );
  const hostId =
    mutation.kind === "approveBinding"
      ? mutation.binding.hostId
      : mutation.hostId;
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
