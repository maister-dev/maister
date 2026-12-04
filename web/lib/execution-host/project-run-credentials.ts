import "server-only";

import type { Db } from "./db";

import { and, eq, isNull } from "drizzle-orm";

import {
  executionAssignments,
  executionHostProjectGrants,
  executionHosts,
  executionHostRunTokenGrants,
  runs,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { bindingControl } from "./project-binding-delivery";

type RunCredential = Readonly<{ runId: string; projectId: string; tokenId: string }>;
type Grant = Pick<
  typeof executionHostRunTokenGrants.$inferInsert,
  "hostId" | "projectId" | "grantRevision"
>;
type CurrentGrant =
  | Readonly<{ kind: "legacy" | "refused" }>
  | Readonly<{ kind: "enrolled"; grant: Grant }>;

async function currentRunGrant(db: Db, input: RunCredential): Promise<CurrentGrant> {
  const { runId, projectId } = input;
  const [scope] = await db
    .select({
      hostId: executionHosts.id,
      hostKind: executionHosts.kind,
      retiredAt: executionHosts.retiredAt,
      assignmentState: executionAssignments.state,
      revision: executionHostProjectGrants.revision,
      appliedAt: executionHostProjectGrants.appliedAt,
      acknowledged: executionHostProjectGrants.bindingAckAction,
    })
    .from(runs)
    .innerJoin(executionAssignments, and(
      eq(executionAssignments.id, runs.executionAssignmentId),
      eq(executionAssignments.runId, runs.id),
    ))
    .innerJoin(executionHosts, eq(executionHosts.id, executionAssignments.executionHostId))
    .leftJoin(executionHostProjectGrants, and(
      eq(executionHostProjectGrants.hostId, executionHosts.id),
      eq(executionHostProjectGrants.projectId, runs.projectId),
      isNull(executionHostProjectGrants.revokedAt),
    ))
    .where(and(eq(runs.id, runId), eq(runs.projectId, projectId)));
  if (scope?.hostKind !== "outbound") return { kind: "legacy" };
  if (scope.retiredAt || scope.assignmentState !== "active" ||
    !scope.revision || !scope.appliedAt || scope.acknowledged !== "install")
    return { kind: "refused" };
  const update = await bindingControl(db, scope.hostId, {
    operation: "applyProjectBinding",
    arguments: [projectId, scope.revision.toString()],
  });
  if (update.arguments[0].kind !== "install") return { kind: "refused" };
  return {
    kind: "enrolled",
    grant: { hostId: scope.hostId, projectId, grantRevision: scope.revision },
  };
}

export async function stampRunHostGrant(db: Db, input: RunCredential): Promise<void> {
  const current = await currentRunGrant(db, input);
  if (current.kind === "refused")
    throw new MaisterError("UNAUTHORIZED", "A Run credential requires the assigned host's current project grant", {
      details: { reason: "project_binding_required" },
    });
  if (current.kind === "enrolled")
    await db.insert(executionHostRunTokenGrants).values({ tokenId: input.tokenId, ...current.grant });
}

export async function runHostGrantStillApplies(db: Db, input: RunCredential): Promise<boolean> {
  const current = await currentRunGrant(db, input);
  if (current.kind === "refused") return false;
  const [stamped] = await db.select().from(executionHostRunTokenGrants)
    .where(eq(executionHostRunTokenGrants.tokenId, input.tokenId));
  if (current.kind === "legacy") return !stamped;
  if (current.kind !== "enrolled") return false;
  return (
    stamped?.hostId === current.grant.hostId &&
    stamped.projectId === current.grant.projectId &&
    stamped.grantRevision === current.grant.grantRevision
  );
}
