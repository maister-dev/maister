import "server-only";

import type { Db } from "./db";

import { and, eq, isNull } from "drizzle-orm";

import {
  executionAssignments,
  executionHostCompanyGrants,
  executionHostCompanyOffers,
  executionHostCompanyRunTokenGrants,
  executionHostEnrollments,
  executionHosts,
  runs,
  users,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { companyBindingDigest } from "./company-bindings";

type CompanyRunCredential = Readonly<{
  runId: string;
  companyId: string;
  tokenId: string;
}>;

type StampedCompanyGrant = Readonly<{
  hostId: string;
  companyId: string;
  grantRevision: bigint;
}>;

type CurrentCompanyGrant =
  | Readonly<{ kind: "legacy" | "refused" }>
  | Readonly<{ kind: "enrolled"; grant: StampedCompanyGrant }>;

async function currentCompanyRunGrant(
  db: Db,
  input: CompanyRunCredential,
): Promise<CurrentCompanyGrant> {
  const { runId, companyId } = input;
  const [scope] = await db
    .select({
      hostId: executionHosts.id,
      hostKind: executionHosts.kind,
      retiredAt: executionHosts.retiredAt,
      assignmentState: executionAssignments.state,
      revision: executionHostCompanyGrants.revision,
      offerRevision: executionHostCompanyGrants.offerRevision,
      bindingDigest: executionHostCompanyGrants.bindingDigest,
      appliedAt: executionHostCompanyGrants.appliedAt,
      acknowledged: executionHostCompanyGrants.bindingAckAction,
      ownerUserId: executionHostEnrollments.ownerUserId,
      credentialRevokedAt: executionHostEnrollments.credentialRevokedAt,
      ownerStatus: users.accountStatus,
      offerWithdrawnAt: executionHostCompanyOffers.withdrawnAt,
      liveOfferRevision: executionHostCompanyOffers.revision,
    })
    .from(runs)
    .innerJoin(
      executionAssignments,
      and(
        eq(executionAssignments.id, runs.executionAssignmentId),
        eq(executionAssignments.runId, runs.id),
      ),
    )
    .innerJoin(
      executionHosts,
      eq(executionHosts.id, executionAssignments.executionHostId),
    )
    .leftJoin(
      executionHostEnrollments,
      eq(executionHostEnrollments.hostId, executionHosts.id),
    )
    .leftJoin(users, eq(users.id, executionHostEnrollments.ownerUserId))
    .leftJoin(
      executionHostCompanyGrants,
      and(
        eq(executionHostCompanyGrants.hostId, executionHosts.id),
        eq(executionHostCompanyGrants.companyId, runs.companyId),
        isNull(executionHostCompanyGrants.revokedAt),
      ),
    )
    .leftJoin(
      executionHostCompanyOffers,
      and(
        eq(executionHostCompanyOffers.hostId, executionHosts.id),
        eq(executionHostCompanyOffers.companyId, runs.companyId),
        eq(
          executionHostCompanyOffers.revision,
          executionHostCompanyGrants.offerRevision,
        ),
      ),
    )
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.companyId, companyId),
        isNull(runs.projectId),
      ),
    );

  if (scope?.hostKind !== "outbound") return { kind: "legacy" };
  if (
    scope.retiredAt ||
    scope.credentialRevokedAt ||
    scope.assignmentState !== "active" ||
    !scope.revision ||
    !scope.appliedAt ||
    scope.acknowledged !== "install"
  ) {
    return { kind: "refused" };
  }
  if (
    scope.ownerUserId !== null &&
    (scope.ownerStatus !== "active" ||
      scope.liveOfferRevision === null ||
      scope.offerWithdrawnAt !== null)
  ) {
    return { kind: "refused" };
  }
  const expectedDigest = companyBindingDigest({
    hostId: scope.hostId,
    companyId,
    offerRevision: scope.offerRevision?.toString() ?? null,
  });
  if (scope.bindingDigest !== expectedDigest) {
    return { kind: "refused" };
  }

  return {
    kind: "enrolled",
    grant: {
      hostId: scope.hostId,
      companyId,
      grantRevision: scope.revision,
    },
  };
}

export async function stampCompanyRunHostGrant(
  db: Db,
  input: CompanyRunCredential,
): Promise<void> {
  const current = await currentCompanyRunGrant(db, input);
  if (current.kind === "refused") {
    throw new MaisterError(
      "UNAUTHORIZED",
      "A company Run credential requires the assigned host's current applied company grant",
      { details: { reason: "company_binding_required" } },
    );
  }
  if (current.kind === "enrolled") {
    await db.insert(executionHostCompanyRunTokenGrants).values({
      tokenId: input.tokenId,
      runId: input.runId,
      hostId: current.grant.hostId,
      companyId: current.grant.companyId,
      grantRevision: current.grant.grantRevision,
    });
  }
}

export async function companyRunHostGrantStillApplies(
  db: Db,
  input: CompanyRunCredential,
): Promise<boolean> {
  const current = await currentCompanyRunGrant(db, input);
  if (current.kind === "refused") return false;
  const [stamped] = await db
    .select()
    .from(executionHostCompanyRunTokenGrants)
    .where(eq(executionHostCompanyRunTokenGrants.tokenId, input.tokenId));
  if (current.kind === "legacy") return !stamped;
  if (current.kind !== "enrolled") return false;
  return (
    stamped?.runId === input.runId &&
    stamped.hostId === current.grant.hostId &&
    stamped.companyId === current.grant.companyId &&
    stamped.grantRevision === current.grant.grantRevision
  );
}
