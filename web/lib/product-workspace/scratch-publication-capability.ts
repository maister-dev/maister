import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { BoundClient } from "@/lib/execution-host/client";

import { randomUUID } from "node:crypto";

import { and, eq, isNotNull, isNull } from "drizzle-orm";
import pino from "pino";

import { PRODUCT_ARTIFACT_SCOPE, RUN_ATTACHMENT_PUBLISH_SCOPE } from "./artifact-publisher";

import { agentFacadeMcpServerForRun } from "@/lib/agents/launch";
import { projectTokens, runs, scratchRuns } from "@/lib/db/schema";
import { lockCurrentSessionAssignment } from "@/lib/execution-host/session-binding";
import { readMediaQuestionVersion } from "@/lib/services/structured-ask-media";
import { stampRunHostGrant } from "@/lib/execution-host/project-run-credentials";
import { generateToken } from "@/lib/tokens/secret";

const log = pino({
  name: "product-scratch-publication",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function productScratchFacade(db: Db, client: BoundClient) {
  const { runId, id: assignmentId, epoch } = client.assignment;
  const [eligible] = await db
    .select({ id: scratchRuns.runId })
    .from(scratchRuns)
    .where(
      and(
        eq(scratchRuns.runId, runId),
        isNotNull(scratchRuns.launchKey),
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
  const tokenId = randomUUID();
  const issued = await db.transaction(async (tx) => {
    const assignment = await lockCurrentSessionAssignment(tx, {
      runId,
      assignmentId,
    });

    if (!assignment || assignment.epoch !== epoch) return null;
    const [owner] = await tx
      .select({
        projectId: scratchRuns.projectId,
        userId: scratchRuns.createdByUserId,
      })
      .from(scratchRuns)
      .innerJoin(runs, eq(runs.id, scratchRuns.runId))
      .where(
        and(
          eq(scratchRuns.runId, runId),
          isNotNull(scratchRuns.launchKey),
          isNull(runs.companyId),
        ),
      )
      .for("update", { of: scratchRuns });

    if (!owner?.projectId) return null;
    const media = await readMediaQuestionVersion(tx, assignmentId) === "2";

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
      prefix,
      token_hash: hash,
      scopes: media ? [PRODUCT_ARTIFACT_SCOPE, RUN_ATTACHMENT_PUBLISH_SCOPE] : [PRODUCT_ARTIFACT_SCOPE],
      expires_at: new Date(Date.now() + 8 * 60 * 60 * 1000),
    });
    await stampRunHostGrant(tx, { tokenId, runId, projectId: owner.projectId });

    return { media };
  });

  if (!issued) return null;
  log.debug(
    { runId, assignmentId, epoch, tokenId, media: issued.media },
    "Product artifact capability issued",
  );

  return issued.media ? { ...facade, env: { ...facade.env, MAISTER_RUN_ATTACHMENT_PUBLISH: "1" } } : facade;
}
