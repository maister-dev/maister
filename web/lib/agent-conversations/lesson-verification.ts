import "server-only";

import type { VaultRevisionRestriction } from "@/lib/company/types";
import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";
import type { ConversationActor } from "./access";
import type { LessonRequest, LessonReview } from "./lesson-contract";
import type { EvidenceAnchor } from "./source";

import { sql } from "drizzle-orm";
import pino from "pino";

import { authorizeCompletedAttempt, lockConversationReader } from "./access";
import {
  acceptedApplication,
  historicalRevision,
  lessonCheck,
} from "./consultation-evidence";
import { conversationRefusal } from "./http-errors";
import { lessonReview } from "./lesson-contract";
import { retrySourceContention } from "./retry-contention";

import { readExistingProjectVault } from "@/lib/agent-memory-vault/project-access";
import { readVaultPayload } from "@/lib/agent-memory-vault/store";
import { retryDigest } from "@/lib/agents/retry-digest";
import { recordArtifact } from "@/lib/flows/graph/artifact-store";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";

const log = pino({
  name: "agent-lesson-review",
  level: process.env.LOG_LEVEL ?? "info",
});
type Owner = ConversationActor & { taskId: string };

function unavailable(): never {
  log.warn({ reason: "unavailable" }, "[FIX:R08] Refused lesson verification");
  throw conversationRefusal("conversation_resource_not_found");
}

/** Require an actual full view of a previously approved revision by this primary. */
async function reviewedNote(
  tx: ExecutionDbTransaction,
  anchor: EvidenceAnchor,
  revisionId: string,
) {
  const vaultId = await readExistingProjectVault(tx, anchor);
  if (!vaultId) return unavailable();
  const {
    rows: [source],
  } = await tx.execute<VaultRevisionRestriction>(sql`
    SELECT 'agent_vault_revision_v1' AS kind,m.vault_id AS "vaultId",
      m.note_id AS "noteId",m.id AS "revisionId",m.content_sha256 AS "contentSha256"
    FROM agent_memory_consultations c
    JOIN runs r ON r.id=c.run_id
    JOIN agent_memory_revisions m ON m.vault_id=c.vault_id AND m.id=c.revision_id
      AND m.note_id=c.note_id AND m.content_sha256=c.content_sha256
    JOIN agent_memory_notes n ON n.id=m.note_id AND n.vault_id=m.vault_id AND n.deleted_at IS NULL
    JOIN agent_memory_proposals p ON p.vault_id=m.vault_id AND p.applied_operation_id=m.operation_id
      AND p.state='accepted' AND p.decided_at<=r.launched_at
    WHERE c.run_id=${anchor.runId} AND c.vault_id=${vaultId}
      AND c.revision_id=${revisionId} AND c.operation_kind='view'
      AND c.returned_scope='note' AND c.returned_sha256=m.content_sha256
    LIMIT 1 FOR SHARE OF c,m,n,p NOWAIT`);
  if (!source) return unavailable();
  const retained = await historicalRevision(tx, anchor, source);
  if (!retained) return unavailable();
  return retained;
}

/** Serialize with result invalidation and keep one independent human receipt per binding. */
export function reviewLessonUse(
  db: Db,
  owner: Owner,
  input: LessonRequest,
): Promise<LessonReview> {
  return retrySourceContention(() =>
    db.transaction(async (tx) => {
      await lockConversationReader(tx, owner);
      if (
        !(await lockProjectWriteGrant(tx, owner.projectId, owner.userId, [
          "editTask",
        ]))
      )
        return unavailable();

      const { runId, revisionId, resultSha256, action } = input;
      const {
        rows: [run],
      } = await tx.execute<{ linkId: string }>(sql`
      SELECT r.agent_link_id AS "linkId" FROM runs r
      WHERE r.id=${runId} AND r.project_id=${owner.projectId} AND r.task_id=${owner.taskId}
        AND r.source_agent_id=${owner.agentId} AND r.agent_conversation_id IS NULL
        AND r.execution_role='primary' AND r.status='Done'
      FOR NO KEY UPDATE NOWAIT`);
      if (!run?.linkId) return unavailable();
      const anchor = { ...owner, runId, agentLinkId: run.linkId };
      const { closure } = await authorizeCompletedAttempt(tx, anchor, null);
      const { rows } = await tx.execute(sql`
      SELECT 1 FROM run_results WHERE run_id=${runId} AND revision=${closure.resultRevision}
      FOR SHARE NOWAIT`);
      if (!rows.length) return unavailable();

      const report = await acceptedApplication(tx, anchor, closure);
      const { source, revision } = await reviewedNote(tx, anchor, revisionId);
      const text = lessonCheck(source, report);
      if (!text) return unavailable();
      if (report?.resultSha256 !== resultSha256)
        throw conversationRefusal("version_conflict");

      const id =
        "lesson:" +
        retryDigest([owner.userId, runId, revisionId, resultSha256]);
      const {
        rows: [existing],
      } = await tx.execute<{ current: boolean; bound: boolean }>(sql`
      SELECT validity='current' AND superseded_by_id IS NULL AS current,
        run_id=${runId} AND producer='human' AND kind='test_report' AND retention='run'
          AND locator->>'kind'='inline' AND locator->>'text'=${text} AS bound
      FROM artifact_instances WHERE id=${id} FOR UPDATE NOWAIT`);
      if (existing && !existing.bound)
        throw conversationRefusal("version_conflict");
      let state: LessonReview["state"] = existing
        ? existing.current
          ? "verified"
          : "withdrawn"
        : "eligible";

      if (action === "confirm" && state !== "verified") {
        // The artifact owner's upsert must never reactivate a withdrawn receipt.
        if (existing) throw conversationRefusal("version_conflict");
        await recordArtifact(
          {
            id,
            runId,
            nodeId: null,
            nodeAttemptId: null,
            kind: "test_report",
            producer: "human",
            locator: { kind: "inline", text },
          },
          tx,
        );
        state = "verified";
      }
      if (action === "withdraw" && state !== "withdrawn") {
        if (!existing) throw conversationRefusal("version_conflict");
        await tx.execute(
          sql`UPDATE artifact_instances SET validity='stale' WHERE id=${id}`,
        );
        state = "withdrawn";
      }

      const review = lessonReview.safeParse({
        state,
        path: revision.path,
        text: await readVaultPayload(tx, revision),
      });
      if (!review.success)
        throw conversationRefusal("selection_limit_exceeded");
      log.info(
        { action, state, userId: owner.userId, runId, artifactId: id },
        "[FIX:R08] Reviewed lesson against the accepted report",
      );
      return review.data;
    }),
  );
}
