import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { BoundClient } from "@/lib/execution-host/client";
import type { AgentMcpServer } from "@/lib/capabilities/agent-map";

import { randomUUID } from "node:crypto";

import { and, eq, isNull, like } from "drizzle-orm";

import {
  SCRATCH_QUESTION_SCOPE,
  SCRATCH_QUESTION_PREFIX,
} from "./structured-ask-contract";

import { agentFacadeMcpServerForRun } from "@/lib/agents/launch";
import { projectTokens, runs, scratchRuns } from "@/lib/db/schema";
import { lockCurrentSessionAssignment } from "@/lib/execution-host/session-binding";
import { stampRunHostGrant } from "@/lib/execution-host/project-run-credentials";
import { generateToken } from "@/lib/tokens/secret";
import { readMediaQuestionVersion } from "@/lib/services/structured-ask-media";

export async function scratchQuestionFacade(
  db: Db,
  client: BoundClient,
  runner: { adapter: string; model: string } | null,
): Promise<AgentMcpServer | null> {
  const { runId, id: assignmentId, epoch } = client.assignment;
  const credential = generateToken();
  const facade = await agentFacadeMcpServerForRun(
    db,
    runId,
    credential.secret,
    "scratch-ask",
  );

  if (!facade) return null;

  const valid = await db.transaction(async (tx) => {
    const assignment = await lockCurrentSessionAssignment(tx, {
      runId,
      assignmentId,
    });

    if (!assignment || assignment.epoch !== epoch) return false;
    const [owner] = await tx
      .select({
        projectId: scratchRuns.projectId,
        userId: scratchRuns.createdByUserId,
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

    if (!owner?.projectId) return false;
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
      prefix: credential.prefix,
      token_hash: credential.hash,
      scopes: [SCRATCH_QUESTION_SCOPE],
      expires_at: new Date(Date.now() + 8 * 60 * 60 * 1000),
    });
    await stampRunHostGrant(tx, { tokenId, runId, projectId: owner.projectId });

    return { version: await readMediaQuestionVersion(tx, assignment.id, runner, { domain: "scratch" }) };
  });

  return valid
    ? {
        ...facade,
        name: "maister-ask",
        env: {
          ...facade.env,
          ...(valid.version && { MAISTER_SCOPED_ASK_VERSION: valid.version }),
        },
      }
    : null;
}
