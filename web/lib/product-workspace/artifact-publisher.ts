import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TokenActor } from "@/lib/tokens/verify";
import type { ProductPublisher } from "./artifact-publication";

import { and, eq, gt, isNull, or, sql } from "drizzle-orm";

import {
  assertRunKnowledgeDisclosure,
  authorizeRunsKnowledgeDisclosure,
} from "@/lib/brain/knowledge-run-disclosure";
import {
  executionAssignments,
  nodeAttempts,
  projectTokens,
  runs,
  scratchRuns,
} from "@/lib/db/schema";
import { requireProjectActionForUser } from "@/lib/authz";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { MaisterError } from "@/lib/errors";

export const PRODUCT_ARTIFACT_SCOPE = "product_artifact:publish";
export const RUN_ATTACHMENT_PUBLISH_SCOPE = "run_attachment:publish";

async function publisherBinding(
  tx: Pick<Db, "select">,
  tokenId: string,
  runId: string,
  scope: typeof PRODUCT_ARTIFACT_SCOPE | typeof RUN_ATTACHMENT_PUBLISH_SCOPE,
) {
  const [row] = await tx
    .select({
      turn: sql<string>`coalesce(${nodeAttempts.id}::text, ${scratchRuns.activePromptIntent}->'owner'->'ref'->>'turnId')`,
      ownerId: projectTokens.owner_user_id,
      projectId: runs.projectId,
      assignmentId: executionAssignments.id,
      epoch: executionAssignments.epoch,
    })
    .from(projectTokens)
    .innerJoin(
      runs,
      and(
        eq(runs.id, projectTokens.bound_run_id),
        eq(runs.projectId, projectTokens.project_id),
      ),
    )
    .leftJoin(
      nodeAttempts,
      and(
        eq(nodeAttempts.id, projectTokens.knowledge_node_attempt_id),
        eq(nodeAttempts.runId, runs.id),
        eq(nodeAttempts.nodeId, runs.currentStepId),
      ),
    )
    .leftJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .innerJoin(
      executionAssignments,
      and(
        eq(executionAssignments.id, runs.executionAssignmentId),
        eq(executionAssignments.runId, runs.id),
      ),
    )
    .where(
      and(
        eq(projectTokens.id, tokenId),
        eq(runs.id, runId),
        isNull(projectTokens.revoked_at),
        sql`${projectTokens.scopes} ? ${scope}`,
        gt(projectTokens.expires_at, new Date()),
        isNull(runs.companyId),
        isNull(runs.localPackageId),
        eq(runs.status, "Running"),
        or(
          and(
            eq(projectTokens.origin_kind, "orchestrator_run"),
            eq(runs.runKind, "flow"),
            eq(nodeAttempts.status, "Running"),
            sql`${projectTokens.name}=concat('orchestrator-run:', ${runs.id}, ':product:', ${executionAssignments.id})`,
          ),
          and(
            eq(projectTokens.origin_kind, "product_scratch"),
            eq(runs.runKind, "scratch"),
            isNull(scratchRuns.personalMemoryProtectedAt),
            eq(scratchRuns.createdByUserId, projectTokens.owner_user_id),
            sql`${projectTokens.name}=concat('product-scratch:', ${runs.id}, ':', ${executionAssignments.id}, ':', ${executionAssignments.epoch})`,
            sql`${scratchRuns.activePromptIntent}->'owner'->'ref'->>'assignmentId'=${executionAssignments.id}`,
          ),
        ),
        eq(executionAssignments.state, "active"),
      ),
    )
    .limit(1)
    .for("share", { of: projectTokens });

  if (!row?.turn || !row.projectId)
    throw new MaisterError(
      "UNAUTHORIZED",
      "Run publication authority changed",
    );

  return row;
}

export type PublicationOwner = Readonly<{
  kind: "token";
  tokenId: string;
  projectId: string;
  ownerId: string | null;
}>;

export async function recheckPublicationOwner(
  tx: Db,
  owner: PublicationOwner,
  expected: { runId: string; turnId: string; assignmentId: string; assignmentEpoch: number },
  scope: typeof PRODUCT_ARTIFACT_SCOPE | typeof RUN_ATTACHMENT_PUBLISH_SCOPE,
): Promise<void> {
  const current = await publisherBinding(tx, owner.tokenId, expected.runId, scope);
  if (
    current.turn !== expected.turnId || current.assignmentId !== expected.assignmentId ||
    current.epoch !== expected.assignmentEpoch || current.projectId !== owner.projectId ||
    current.ownerId !== owner.ownerId
  ) throw new MaisterError("CONFLICT", "Publication assignment or turn changed");
  if (owner.ownerId && !(await lockProjectWriteGrant(tx, owner.projectId, owner.ownerId, ["readRepoFiles"])))
    throw new MaisterError("UNAUTHORIZED", "Publication source access changed");
  await authorizeRunsKnowledgeDisclosure(tx, owner.ownerId
    ? { kind: "user", userId: owner.ownerId }
    : { kind: "token", tokenId: owner.tokenId }, [expected.runId]);
}

export async function authorizeProductPublisher(
  db: Db,
  actor: TokenActor,
  runId: string,
): Promise<ProductPublisher> {
  return authorizeRunBoundPublisher(db, actor, runId, PRODUCT_ARTIFACT_SCOPE);
}

export async function authorizeRunBoundPublisher(
  db: Db,
  actor: TokenActor,
  runId: string,
  scope: typeof PRODUCT_ARTIFACT_SCOPE | typeof RUN_ATTACHMENT_PUBLISH_SCOPE,
): Promise<ProductPublisher> {
  if (
    actor.tokenKind !== "project" ||
    !actor.projectId ||
    actor.boundRunId !== runId ||
    !actor.scopes.includes(scope)
  ) {
    throw new MaisterError("UNAUTHORIZED", "Run publication is unavailable");
  }
  const initial = await publisherBinding(db, actor.tokenId, runId, scope);
  if (initial.projectId !== actor.projectId)
    throw new MaisterError("UNAUTHORIZED", "Run publication project changed");
  const principal = initial.ownerId
    ? { kind: "user" as const, userId: initial.ownerId }
    : { kind: "token" as const, tokenId: actor.tokenId };

  if (initial.ownerId && initial.projectId)
    await requireProjectActionForUser(
      initial.ownerId,
      initial.projectId,
      "readRepoFiles",
    );
  await assertRunKnowledgeDisclosure(db, principal, runId);

  const producerAuthority: PublicationOwner = {
    kind: "token", tokenId: actor.tokenId, ownerId: initial.ownerId, projectId: initial.projectId,
  };
  const placement = {
    runId,
    assignmentId: initial.assignmentId,
    assignmentEpoch: initial.epoch,
    turnId: initial.turn,
  };
  return {
    ...placement,
    producerAuthority,
    recheck: (tx) => recheckPublicationOwner(tx, producerAuthority, placement, scope),
  };
}
