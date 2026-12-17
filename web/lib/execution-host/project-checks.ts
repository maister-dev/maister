import "server-only";
import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";
import type { ProjectOperationRelay } from "../../../runtime/execution-host-project-operation";

import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  createProjectChecks,
  readProjectObservation,
  verifyProjectObservation,
} from "../../../runtime/project-checks";
import {
  matchesPublicationPullRequest,
  normalizePublicationOrigin,
} from "../../../runtime/workspace-publication";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import {
  projects,
  runs,
  runPublications,
  runWaits,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { readTrustedWaitDelivery } from "@/lib/waits/facts";
import { waitConditionSchema } from "@/lib/waits/manifest";
import { requireAppliedProjectBinding } from "./project-binding-authority";
import { readActiveDeliveryLease } from "./enrollment/session-lease";
import { transportForSelectedHostId } from "./default-transport";

function refused(): never {
  throw new MaisterError(
    "PRECONDITION",
    "The publication or approved provider observation changed",
    {
      details: { reason: "publication_observation_stale" },
    },
  );
}

/** Resolve the wait on the delivering replica. A relay never supplies the repository or required checks. */
export async function projectChecksControl(
  db: Db,
  lease: ActiveDeliveryLease,
  request: ProjectOperationRelay,
) {
  const [operationId, waitId, deadline] = request.arguments;
  const remaining = Date.parse(deadline) - Date.now();
  if (
    !lease.effectiveOperations.includes("observeProjectChecks") ||
    !Number.isFinite(remaining) ||
    remaining <= 0 ||
    remaining > 30_000
  )
    refused();
  const [owner] = await db
    .select({
      publication: runPublications,
      wait: runWaits,
      revision: projects.executionHostSourceRevision,
    })
    .from(runWaits)
    .innerJoin(
      runPublications,
      and(
        eq(runPublications.id, runWaits.publicationId),
        eq(runPublications.projectId, runWaits.projectId),
        eq(runPublications.runId, runWaits.runId),
      ),
    )
    .innerJoin(runs, eq(runs.id, runWaits.runId))
    .innerJoin(projects, eq(projects.id, runWaits.projectId))
    .innerJoin(
      workspaces,
      and(
        eq(workspaces.id, runPublications.workspaceId),
        eq(workspaces.runId, runs.id),
      ),
    )
    .where(
      and(
        eq(runWaits.id, waitId),
        inArray(runWaits.state, ["open", "resolved"]),
        inArray(runs.status, ["Waiting", "Pending", "Running", "Review"]),
        eq(runPublications.phase, "observed"),
        isNull(projects.archivedAt),
        isNull(workspaces.removedAt),
        eq(workspaces.ownershipKind, "host_owned"),
        eq(workspaces.executionHostId, lease.hostId),
        eq(workspaces.publishedRemote, runPublications.remoteName),
        sql`'refs/heads/' || ${workspaces.publishedBranch} = ${runPublications.headRef}`,
        sql`NOT EXISTS (SELECT 1 FROM run_publications newer WHERE newer.run_id=${runPublications.runId} AND newer.generation>${runPublications.generation} AND newer.phase='observed')`,
      ),
    );
  if (!owner || owner.wait.bindingHeadSha !== owner.publication.sourceHead)
    refused();
  const p = owner.publication;
  const binding = await requireAppliedProjectBinding(
    db,
    lease.hostId,
    p.projectId,
  );
  if (
    binding.sourceRevision !== owner.revision.toString() ||
    normalizePublicationOrigin(binding.locator) !== p.repoIdentity ||
    (p.prNumber !== null &&
      (!p.prUrl ||
        !matchesPublicationPullRequest(p.repoIdentity, p.prUrl, p.prNumber)))
  )
    refused();
  const { wait } = owner;
  const { timeoutSeconds: _timeout, ...parameters } = wait.condition.parameters;
  const condition = waitConditionSchema.parse({
    kind: wait.conditionKind,
    ...parameters,
  });
  if (condition.kind !== "ci" && condition.kind !== "pr") refused();
  const delivery =
    condition.kind === "ci" &&
    condition.transport === "push" &&
    wait.state === "open"
      ? await readTrustedWaitDelivery(db, wait)
      : null;
  const issuer =
    condition.kind === "ci" && !delivery
      ? condition.transport === "push"
        ? condition.provider_issuer
        : condition.issuer
      : undefined;
  return createProjectChecks({
    operationId,
    waitId,
    deadline,
    hostId: lease.hostId,
    storeId: lease.storeId,
    authorityDigest: workspaceEvidenceDigest([
      binding.digest,
      lease.generation.toString(),
      lease.sessionId,
      wait.condition,
      wait.version,
      delivery?.sourceId ?? null,
    ]),
    projectId: p.projectId,
    grantRevision: binding.revision,
    sourceRevision: binding.sourceRevision,
    publicationId: p.id,
    publicationGeneration: p.generation,
    repoIdentity: p.repoIdentity,
    commit: p.sourceHead,
    ref: p.headRef,
    baseRef: p.baseRef,
    prNumber: p.prNumber,
    query: condition.kind === "pr" ? "pr" : issuer ? "ci" : "ref",
    issuer: issuer ?? "provider",
    checks: condition.kind === "ci" && issuer ? condition.checks : [],
  });
}

export async function observeBoundPublication(
  db: Db,
  hostId: string,
  waitId: string,
  publicationId: string,
  deadline: number,
) {
  const request: ProjectOperationRelay & { operation: "observeProjectChecks" } =
    {
      operation: "observeProjectChecks",
      arguments: [
        randomUUID(),
        waitId,
        new Date(Math.min(deadline, Date.now() + 25_000)).toISOString(),
      ],
    };
  const current = async () => {
    const lease = await readActiveDeliveryLease(db, hostId);
    if (!lease) refused();
    const scope = await projectChecksControl(db, lease, request);
    if (scope.publicationId !== publicationId) refused();
    return scope;
  };
  const before = await current();
  const transport = await transportForSelectedHostId(db, hostId);
  if (!transport.observeProjectChecks) refused();
  const result = await transport.observeProjectChecks(request);
  if (result.status === 429) return { rateLimited: true } as const;
  if (
    result.status !== 200 ||
    (await current()).requestDigest !== before.requestDigest
  )
    refused();
  const receipt = readProjectObservation(result.body);
  const facts = verifyProjectObservation(before, receipt);
  return {
    rateLimited: false,
    facts,
    query: receipt.query,
    eventId: receipt.eventId,
    generation: before.publicationGeneration,
  } as const;
}
