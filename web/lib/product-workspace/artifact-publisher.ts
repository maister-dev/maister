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
  async function binding(tx: Pick<Db, "select">) {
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
          eq(projectTokens.id, actor.tokenId),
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
      .limit(1);

    if (!row?.turn || !row.projectId)
      throw new MaisterError(
        "UNAUTHORIZED",
        "Run publication authority changed",
      );

    return row;
  }
  const initial = await binding(db);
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

  return {
    runId,
    assignmentId: initial.assignmentId,
    assignmentEpoch: initial.epoch,
    turnId: initial.turn,
    async recheck(tx) {
      const current = await binding(tx);

      if (
        current.turn !== initial.turn ||
        current.assignmentId !== initial.assignmentId ||
        current.epoch !== initial.epoch
      ) {
        throw new MaisterError(
          "CONFLICT",
          "Publication assignment or turn changed",
        );
      }
      if (
        current.ownerId &&
        current.projectId &&
        !(await lockProjectWriteGrant(tx, current.projectId, current.ownerId, [
          "readRepoFiles",
        ]))
      ) {
        throw new MaisterError(
          "UNAUTHORIZED",
          "Publication source access changed",
        );
      }
      await authorizeRunsKnowledgeDisclosure(tx, principal, [runId]);
    },
  };
}
