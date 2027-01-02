import type { Db } from "@/lib/execution-host/db";
import type { seedCompletedAgentAttempt } from "../../test-support/agent-completion";

import { randomUUID } from "node:crypto";

import {
  parseAgentMemoryMutation,
  parseAgentMemoryView,
} from "@/lib/agent-memory-vault/commands";
import {
  memoryReplySigner,
  recordMemoryConsultation,
} from "@/lib/agent-memory-vault/consultation";
import { stageProjectAgentMemory } from "@/lib/agent-memory-vault/injection";
import { agentMemoryVaultLimits } from "@/lib/agent-memory-vault/limits";
import { MEMORY_INDEX } from "@/lib/agent-memory-vault/paths";
import { prepareHumanProjectVault } from "@/lib/agent-memory-vault/project-access";
import { decideVaultProposal } from "@/lib/agent-memory-vault/review";
import { applyVaultMutation } from "@/lib/agent-memory-vault/store";
import { viewAgentMemory } from "@/lib/agent-memory-vault/view";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { recordArtifact } from "@/lib/flows/graph/artifact-store";

import {
  agentCompletionFixture,
  seedAcceptedReport,
} from "../../test-support/agent-completion";
import {
  retainMemoryDispatch,
  seedMemoryPrompt,
} from "../../test-support/agent-memory-consultation";
import { seedLocalHost } from "../../test-support/execution-host-seed";
import { seedActiveUser } from "../../test-support/librarian-seed";

type Database = Parameters<typeof seedCompletedAgentAttempt>[0];
type Anchor = Awaited<ReturnType<typeof seedCompletedAgentAttempt>>;

async function approveLesson(database: Database, anchor: Anchor) {
  const { pool, db } = database;
  const userId = await seedActiveUser(db, { role: "admin" });
  await pool.query("INSERT INTO agent_memory_cutover(generation) VALUES (1)");
  await pool.query(
    "UPDATE agent_project_links SET memory_enabled=true WHERE id=$1",
    [anchor.agentLinkId],
  );
  const prepare = prepareHumanProjectVault({
    agentId: anchor.agentId,
    userId,
    slug: anchor.primary.slug,
    action: "editSettings",
  });
  const create = (path: string, text: string) =>
    parseAgentMemoryMutation({
      command: "create",
      path,
      file_text: text,
      ifRevisionId: null,
      ifHash: null,
      requestKey: randomUUID(),
    });
  const index = await applyVaultMutation(
    db,
    create(MEMORY_INDEX, "Use staged deployment"),
    prepare,
    agentMemoryVaultLimits(),
  );
  if (index.status !== "applied")
    throw new Error("Expected committed memory index");
  const path = "/memories/deploy.md";
  const pending = await applyVaultMutation(
    db,
    create(path, "Check release signature."),
    async (tx) => ({
      ...(await prepare(tx)),
      writeAdmission: "review_required",
    }),
    agentMemoryVaultLimits(),
  );
  if (pending.status !== "pending") throw new Error("Expected reviewed lesson");
  await decideVaultProposal(db, {
    proposalId: pending.proposalId,
    userId,
    decision: "accept",
    requestKey: randomUUID(),
    expectedVersion: 1,
  });
  const {
    rows: [lesson],
  } = await pool.query<{ revisionId: string; contentSha256: string }>(
    `SELECT r.id AS "revisionId",r.content_sha256 AS "contentSha256"
    FROM agent_memory_revisions r JOIN agent_memory_proposals p
      ON p.applied_operation_id=r.operation_id AND p.vault_id=r.vault_id
    WHERE p.id=$1 AND p.state='accepted'`,
    [pending.proposalId],
  );
  if (!lesson) throw new Error("Expected an approved lesson revision");
  return { ...lesson, path };
}

/** Keep the injected index distinct from a full read with independent evidence of application. */
export async function historicalAttempt(database: Database, original: Anchor) {
  const { agentId, agentLinkId, runnerId, userId, projectId } = original;
  const { pool } = database;
  const slug = original.primary.slug;
  const db: Db = database.db;
  const { revisionId, contentSha256, path } = await approveLesson(
    database,
    original,
  );
  const accepted = await seedAcceptedReport(
    database,
    {
      memberId: userId,
      projectId,
      slug,
      runnerId,
      reportAgentId: agentId,
      reportLinkId: agentLinkId,
    },
    2,
    `Applied vault revision ${revisionId} sha256:${contentSha256}.`,
  );
  const { runId, resultSha256 } = accepted;
  const { id: hostId } = await seedLocalHost(database.db);
  const { id: sessionKey } = await db.transaction((tx) =>
    mintAssignment(tx, { runId, hostId, reason: "launch" }),
  );
  const staged = await stageProjectAgentMemory(
    db,
    { runId, agentId, projectId, sessionKey },
    false,
  );
  if (staged.mode !== "vault" || !staged.text)
    throw new Error("Missing dispatched memory index");
  const session = await seedMemoryPrompt(
    database,
    runId,
    hostId,
    sessionKey,
    staged.text,
  );
  const sign = await memoryReplySigner(db, runId);
  if (!sign) throw new Error("Missing historical consultation signer");
  const reply = await viewAgentMemory(
    db,
    parseAgentMemoryView({ command: "view", path }),
    prepareHumanProjectVault({
      agentId,
      userId,
      slug,
      action: "readRepoFiles",
    }),
  );
  const event = await session.event(1, "read", sign("note", reply), reply);
  if ((await recordMemoryConsultation(db, event)) !== 1)
    throw new Error("Missing verified consultation");
  await retainMemoryDispatch(database, runId, sessionKey, session, staged.text);
  await recordArtifact(
    {
      id: randomUUID(),
      runId,
      nodeId: null,
      nodeAttemptId: null,
      kind: "test_report",
      producer: "gate",
      locator: {
        kind: "inline",
        text: JSON.stringify({
          status: "passed",
          revisionId,
          contentSha256,
          resultSha256,
        }),
      },
    },
    db,
  );

  await pool.query(
    "UPDATE tasks SET status='InFlight',revision=revision+1 WHERE id=$1",
    [original.taskId],
  );
  const successorId = await agentCompletionFixture(
    database,
  ).insertDirectPrimaryAgentRun({
    ...original.primary,
    correction: {
      predecessorRunId: original.runId,
      resultSha256: original.resultSha256,
      inspectQueued: async (intentId) => {
        const queued = await pool.query(
          "SELECT id FROM task_launch_intents WHERE id=$1 AND run_id IS NULL",
          [intentId],
        );
        if (!queued.rowCount)
          throw new Error("Expected a correction before binding");
      },
    },
  });
  return { accepted, successorId };
}
