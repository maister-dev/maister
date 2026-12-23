import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { BoundClient } from "@/lib/execution-host/client";
import type { AgentMcpServer } from "@/lib/capabilities/agent-map";

import { randomUUID } from "node:crypto";

import { and, eq, isNull, like, sql } from "drizzle-orm";

import {
  SCRATCH_QUESTION_SCOPE,
  SCRATCH_QUESTION_PREFIX,
} from "./structured-ask-contract";

import { agentFacadeMcpServerForRun } from "@/lib/agents/facade-mcp";
import { projectTokens, runs, scratchRuns } from "@/lib/db/schema";
import { lockCurrentSessionAssignment } from "@/lib/execution-host/session-binding";
import { stampRunHostGrant } from "@/lib/execution-host/project-run-credentials";
import { generateToken } from "@/lib/tokens/secret";
import { readMediaQuestionVersion } from "@/lib/services/structured-ask-media";

export type PreparedScratchQuestionFacade = Readonly<{
  credential: ReturnType<typeof generateToken>;
  facade: AgentMcpServer;
}>;

export type PreCreateLeaseFence = Readonly<{
  leaseToken: string;
}>;

export async function prepareScratchQuestionFacade(
  db: Db,
  client: BoundClient,
): Promise<PreparedScratchQuestionFacade | null> {
  const credential = generateToken();
  const facade = await agentFacadeMcpServerForRun(
    db,
    client.assignment.runId,
    credential.secret,
    "scratch-ask",
  );

  return facade ? { credential, facade } : null;
}

export async function issueScratchQuestionFacadeInTx(
  tx: Db,
  client: BoundClient,
  prepared: PreparedScratchQuestionFacade,
  runner: { adapter: string; model: string } | null,
  fence?: PreCreateLeaseFence,
): Promise<AgentMcpServer | null> {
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
        eq(runs.id, runId),
        eq(runs.runKind, "scratch"),
        isNull(runs.localPackageId),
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

  const prefix = SCRATCH_QUESTION_PREFIX + runId + ":";

  await tx
    .update(projectTokens)
    .set({ revoked_at: new Date(), revocation_reason: "revoked" })
    .where(
      and(
        eq(projectTokens.project_id, owner.projectId),
        like(projectTokens.name, prefix + "%"),
        isNull(projectTokens.revoked_at),
      ),
    );
  const tokenId = randomUUID();
  await tx.insert(projectTokens).values({
    id: tokenId,
    project_id: owner.projectId,
    bound_run_id: runId,
    origin_kind: "scratch_question",
    owner_user_id: owner.userId,
    name: prefix + assignmentId + ":" + String(epoch),
    token_kind: "project",
    prefix: prepared.credential.prefix,
    token_hash: prepared.credential.hash,
    scopes: [SCRATCH_QUESTION_SCOPE],
    expires_at: new Date(Date.now() + 8 * 60 * 60 * 1000),
  });
  await stampRunHostGrant(tx, { tokenId, runId, projectId: owner.projectId });

  const version = await readMediaQuestionVersion(tx, assignment.id, runner, {
    domain: "scratch",
  });

  return {
    ...prepared.facade,
    name: "maister-ask",
    env: {
      ...prepared.facade.env,
      ...(version && { MAISTER_SCOPED_ASK_VERSION: version }),
    },
  };
}

export async function scratchQuestionFacade(
  db: Db,
  client: BoundClient,
  runner: { adapter: string; model: string } | null,
): Promise<AgentMcpServer | null> {
  const prepared = await prepareScratchQuestionFacade(db, client);

  if (!prepared) return null;

  return db.transaction((tx) =>
    issueScratchQuestionFacadeInTx(tx, client, prepared, runner),
  );
}
