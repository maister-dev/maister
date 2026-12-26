import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { BoundClient } from "@/lib/execution-host/client";

import { randomUUID } from "node:crypto";

import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { PRODUCT_ARTIFACT_SCOPE, RUN_ATTACHMENT_PUBLISH_SCOPE } from "./artifact-publisher";

import { agentFacadeMcpServerForRun } from "@/lib/agents/facade-mcp";
import { projectTokens, runs, scratchRuns } from "@/lib/db/schema";
import { lockCurrentSessionAssignment } from "@/lib/execution-host/session-binding";
import { readDataPlaneMediaCapability } from "@/lib/services/structured-ask-media";
import { stampRunHostGrant } from "@/lib/execution-host/project-run-credentials";
import { generateToken } from "@/lib/tokens/secret";

const log = pino({
  name: "product-scratch-publication",
  level: process.env.LOG_LEVEL ?? "info",
});

// A branch request has its own idempotency key. Its original conversation determines facade eligibility.
const productLaunch = sql<boolean>`CASE WHEN ${scratchRuns.branchSourceRunId} IS NULL THEN ${scratchRuns.launchKey} IS NOT NULL
  ELSE EXISTS (WITH RECURSIVE lineage(run_id, branch_source_run_id, launch_key) AS (
    SELECT s.run_id, s.branch_source_run_id, s.launch_key FROM scratch_runs s WHERE s.run_id=${scratchRuns.branchSourceRunId}
    UNION SELECT s.run_id, s.branch_source_run_id, s.launch_key FROM scratch_runs s JOIN lineage ON s.run_id=lineage.branch_source_run_id
  ) SELECT 1 FROM lineage WHERE branch_source_run_id IS NULL AND launch_key IS NOT NULL) END`;

export type PreparedProductScratchFacade = Readonly<{
  prefix: string;
  hash: string;
  facade: NonNullable<Awaited<ReturnType<typeof agentFacadeMcpServerForRun>>>;
}>;

export async function prepareProductScratchFacade(
  db: Db,
  client: BoundClient,
): Promise<PreparedProductScratchFacade | null> {
  const { runId } = client.assignment;
  const [eligible] = await db
    .select({ id: scratchRuns.runId })
    .from(scratchRuns)
    .where(
      and(
        eq(scratchRuns.runId, runId),
        productLaunch,
        isNotNull(scratchRuns.projectId),
      ),
    )
    .limit(1);

  if (!eligible) return null;
  const { secret, prefix, hash } = generateToken();
  const facade = await agentFacadeMcpServerForRun(
    db,
    runId,
    secret,
    "product-artifact",
  );

  if (!facade) {
    log.debug({ runId }, "Product artifact facade is unavailable");

    return null;
  }

  return { prefix, hash, facade };
}

export async function issueProductScratchFacadeInTx(
  tx: Db,
  client: BoundClient,
  prepared: PreparedProductScratchFacade,
  fence?: Readonly<{ leaseToken: string }>,
) {
  const { runId, id: assignmentId, epoch } = client.assignment;
  const assignment = await lockCurrentSessionAssignment(tx, {
    runId,
    assignmentId,
  });

  if (!assignment || assignment.epoch !== epoch) return null;
  const [owner] = await tx
    .select({
      projectId: scratchRuns.projectId,
      userId: scratchRuns.createdByUserId,
      preCreateStage: scratchRuns.preCreateStage,
      preCreateLeaseToken: scratchRuns.preCreateLeaseToken,
      leaseValid: sql<boolean>`${scratchRuns.preCreateLeaseExpiresAt} > clock_timestamp()`,
      deadlineValid: sql<boolean>`(${scratchRuns.preCreateDeadlineAt} IS NULL OR ${scratchRuns.preCreateDeadlineAt} > clock_timestamp())`,
    })
    .from(scratchRuns)
    .innerJoin(runs, eq(runs.id, scratchRuns.runId))
    .where(
      and(
        eq(scratchRuns.runId, runId),
        productLaunch,
        isNull(runs.companyId),
      ),
    )
    .for("update", { of: scratchRuns });

  if (!owner?.projectId) return null;
  if (
    fence &&
    (owner.preCreateStage !== "claimed_for_create" ||
      owner.preCreateLeaseToken !== fence.leaseToken ||
      !owner.leaseValid ||
      !owner.deadlineValid)
  ) {
    return null;
  }

  const tokenId = randomUUID();
  const media = await readDataPlaneMediaCapability(tx, assignmentId);

  await tx
    .update(projectTokens)
    .set({ revoked_at: new Date(), revocation_reason: "revoked" })
    .where(
      and(
        eq(projectTokens.bound_run_id, runId),
        eq(projectTokens.origin_kind, "product_scratch"),
        isNull(projectTokens.revoked_at),
      ),
    );
  await tx.insert(projectTokens).values({
    id: tokenId,
    project_id: owner.projectId,
    bound_run_id: runId,
    origin_kind: "product_scratch",
    name: `product-scratch:${runId}:${assignmentId}:${epoch}`,
    token_kind: "project",
    owner_user_id: owner.userId,
    prefix: prepared.prefix,
    token_hash: prepared.hash,
    scopes: media
      ? [PRODUCT_ARTIFACT_SCOPE, RUN_ATTACHMENT_PUBLISH_SCOPE]
      : [PRODUCT_ARTIFACT_SCOPE],
    expires_at: new Date(Date.now() + 8 * 60 * 60 * 1000),
  });
  await stampRunHostGrant(tx, { tokenId, runId, projectId: owner.projectId });

  log.debug(
    { runId, assignmentId, epoch, tokenId, media },
    "Product artifact capability issued",
  );

  return media
    ? {
        ...prepared.facade,
        env: { ...prepared.facade.env, MAISTER_RUN_ATTACHMENT_PUBLISH: "1" },
      }
    : prepared.facade;
}

export async function productScratchFacade(db: Db, client: BoundClient) {
  const prepared = await prepareProductScratchFacade(db, client);

  if (!prepared) return null;

  return db.transaction((tx) =>
    issueProductScratchFacadeInTx(tx, client, prepared),
  );
}
