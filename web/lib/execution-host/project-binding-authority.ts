import "server-only";

import type { ExecutionHostBindingControl, ExecutionHostBindingRelay } from "../../../runtime/execution-host-control";
import type { Db } from "./db";

import { and, desc, eq, isNull } from "drizzle-orm";

import { approvedGitLocator } from "../../../runtime/execution-host-project-binding";
import { isWorkspaceSourceRef, workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { normalizePublicationOrigin } from "../../../runtime/workspace-publication";
import { executionHostEnrollments, executionHostProjectGrants, executionHostProjectOffers, projects, users } from "@/lib/db/schema";
import { projectSourceFromRow } from "@/lib/project-source";
import { MaisterError } from "@/lib/errors";
import { readActiveDeliveryLease } from "./enrollment/session-lease";

export function projectSource(
  project: Pick<typeof projects.$inferSelect, "id" | "repoUrl" | "mainBranch" | "executionHostSourceRevision" |
    "sourceKind" | "sourceLocatorDigest" | "repoPath" | "maisterYamlPath">,
) {
  const checked = projectSourceFromRow(project);
  const locator = checked.kind === "remote" ? checked.locator : approvedGitLocator(project.repoUrl);
  const branch = `refs/heads/${project.mainBranch}`;
  return {
    repositoryId: project.id,
    sourceRevision: project.executionHostSourceRevision.toString(),
    locator,
    origin: locator === null ? null : normalizePublicationOrigin(locator),
    branch: isWorkspaceSourceRef(branch) ? branch : null,
  };
}

export function bindingDigest(
  project: Parameters<typeof projectSource>[0],
  hostId: string,
  offerId: string | null,
): string {
  return workspaceEvidenceDigest({
    hostId,
    offerId,
    source: projectSource(project),
  });
}

export function bindingUnavailable(message: string): MaisterError {
  return new MaisterError("PRECONDITION", message, {
    details: { reason: "project_binding_changed" },
  });
}

export async function bindingControl(
  db: Pick<Db, "select">,
  hostId: string,
  request: ExecutionHostBindingRelay,
): Promise<ExecutionHostBindingControl> {
  const [projectId, expectedRevision] = request.arguments;
  const [current] = await db
    .select({
      grant: executionHostProjectGrants,
      project: projects,
      ownerId: executionHostEnrollments.ownerUserId,
      credentialRevokedAt: executionHostEnrollments.credentialRevokedAt,
      ownerStatus: users.accountStatus,
      offer: executionHostProjectOffers,
    })
    .from(executionHostProjectGrants)
    .innerJoin(projects, eq(projects.id, executionHostProjectGrants.projectId))
    .innerJoin(
      executionHostEnrollments,
      eq(executionHostEnrollments.hostId, executionHostProjectGrants.hostId),
    )
    .leftJoin(users, eq(users.id, executionHostEnrollments.ownerUserId))
    .leftJoin(
      executionHostProjectOffers,
      and(
        eq(executionHostProjectOffers.hostId, executionHostProjectGrants.hostId),
        eq(executionHostProjectOffers.projectId, projectId),
        eq(executionHostProjectOffers.revision, executionHostProjectGrants.offerRevision),
      ),
    )
    .where(
      and(
        eq(executionHostProjectGrants.hostId, hostId),
        eq(executionHostProjectGrants.projectId, projectId),
      ),
    )
    .orderBy(desc(executionHostProjectGrants.revision))
    .limit(1);
  if (!current || current.grant.revision.toString() !== expectedRevision)
    throw bindingUnavailable("The approved repository binding was replaced");
  const { grant, project, ownerId, ownerStatus, offer, credentialRevokedAt } = current;
  const scope = {
    projectId,
    repositoryId: grant.repositoryId,
    revision: expectedRevision,
    digest: grant.bindingDigest,
  };
  const source = projectSource(project);
  const { locator, branch } = source;
  const install =
    !grant.revokedAt &&
    !credentialRevokedAt &&
    !project.archivedAt &&
    (ownerId === null || (ownerStatus === "active" && offer?.withdrawnAt === null)) &&
    locator !== null &&
    branch !== null &&
    grant.repositoryId === source.repositoryId &&
    grant.sourceRevision === source.sourceRevision &&
    grant.bindingDigest === bindingDigest(project, hostId, grant.offerRevision?.toString() ?? null);
  return {
    operation: "applyProjectBinding",
    arguments: [
      install
        ? {
            kind: "install",
            ...scope,
            sourceRevision: source.sourceRevision,
            locator,
            ref: branch,
          }
        : { kind: "remove", ...scope },
    ],
  };
}

function bindingRequired(): never {
  throw new MaisterError("UNAUTHORIZED", "The host needs an applied grant for this repository", {
    details: { reason: "project_binding_required" },
  });
}

// Only a verified, previously installed grant can be awaiting a new lease ACK.
export async function readWorkspaceProjectBinding(
  db: Pick<Db, "select">,
  hostId: string,
  repositoryId: string,
) {
  const [grant] = await db
    .select({
      projectId: executionHostProjectGrants.projectId,
      revision: executionHostProjectGrants.revision,
      generation: executionHostProjectGrants.bindingAckGeneration,
    })
    .from(executionHostProjectGrants)
    .where(and(
      eq(executionHostProjectGrants.hostId, hostId),
      eq(executionHostProjectGrants.repositoryId, repositoryId),
      isNull(executionHostProjectGrants.revokedAt),
      eq(executionHostProjectGrants.bindingAckAction, "install"),
    ))
    .limit(1);
  if (grant && grant.generation !== null) {
    const control = await bindingControl(db, hostId, {
      operation: "applyProjectBinding",
      arguments: [grant.projectId, grant.revision.toString()],
    });
    const [update] = control.arguments;
    if (update.kind === "install") {
      const lease = await readActiveDeliveryLease(db, hostId);
      if (!lease) {
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "The execution host is momentarily disconnected. Retry shortly.",
          { details: { reason: "host_channel_unavailable" } },
        );
      }
      if (grant.generation <= lease.generation)
        return grant.generation === lease.generation ? update : null;
    }
  }
  return bindingRequired();
}

export async function requireAppliedProjectBinding(
  db: Pick<Db, "select">,
  hostId: string,
  repositoryId: string,
) {
  return (await readWorkspaceProjectBinding(db, hostId, repositoryId)) ?? bindingRequired();
}
