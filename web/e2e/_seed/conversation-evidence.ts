import type { ConversationEnvelope } from "@/lib/agent-conversations/inputs";
import type { EvidenceSource } from "@/lib/agent-conversations/source";
import type { Db } from "@/lib/execution-host/db";
import type { seedCompletedAgentAttempt } from "../../test-support/agent-completion";

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";

import bcrypt from "bcryptjs";
import { drizzle } from "drizzle-orm/node-postgres";

import * as schema from "@/lib/db/schema";
import { declareWriterCapability } from "@/lib/db/writer-capability";

import {
  migrateTestDatabase,
  retireIdleTestDatabaseSessions,
} from "../../test-support/migrate-test-database";
import { git, initRepo } from "../../test-support/git-fixture";

import { insertDirectPrimaryAgentRun, withTaskLaunchTransaction } from "../../test-support/primary-task-launch";

import { seedAssignedReportTask } from "./agent-report";
import { createE2EDbPool } from "./db";
import { browserStatePath } from "./state";

register(
  new URL("../../scripts/_server-only-shim.mjs", import.meta.url),
  import.meta.url,
);

async function decisionEvidence(
  database: Parameters<typeof seedCompletedAgentAttempt>[0],
  anchor: Awaited<ReturnType<typeof seedCompletedAgentAttempt>>,
) {
  const { runId, taskId, userId } = anchor;
  const { pool } = database;
  const answerId = randomUUID();
  const reason = "Compatibility with the old client is required.";

  await pool.query(
    `INSERT INTO hitl_requests
      (id,run_id,step_id,kind,prompt,schema,response,answer_attribution,responded_at,additional_note,review_tip_sha)
      VALUES ($1,$2,'review','form','Keep compatibility?','{}','"yes"',$3,now(),$4,$5)`,
    [
      answerId,
      runId,
      { version: 1, answeredVia: "session", ownerUserId: userId },
      reason,
      "9".repeat(40),
    ],
  );
  const feedback = ["Keep the abstraction.", "Remove the abstraction."];

  for (const [index, line] of feedback.entries())
    await pool.query(
      `INSERT INTO review_comments
       (id,run_id,hitl_request_id,node_id,gate_attempt,author_user_id,author_label,file_path,side,line,line_content,body)
       VALUES ($1,$2,$3,'review',1,$4,'Reviewer','src/checks.ts','new',$5,'line',$6)`,
      [randomUUID(), runId, answerId, userId, 17 + index, line],
    );
  const envelope: ConversationEnvelope = {
    version: 1,
    kind: "new",
    question: "Why keep this abstraction?",
    scope: { kind: "completed_attempt", taskId, runId },
    references: [],
  };

  function answer(sources: readonly EvidenceSource[]) {
    function claim(text: string) {
      const item = sources.find((candidate) =>
        candidate.excerpt?.includes(text),
      );

      if (!item)
        throw new Error(
          "Missing authorized evidence in the controlled browser packet",
        );

      return { text, citations: [{ handle: item.handle, span: null }] };
    }

    return {
      version: 1,
      facts: feedback.map(claim),
      rationale: [claim(reason)],
      interpretations: [],
      suggestions: [],
      missingEvidence: ["No rationale was recorded for either review comment."],
      generalAdvice: null,
      clarification: null,
    };
  }

  return {
    answerId,
    feedback,
    reason,
    envelope,
    pairs: [{ taskId, runId }],
    answer,
  };
}

/** Accept a real retained revision while its source tree exists, then remove the exact tree. */
async function closedWorkspace(
  database: Parameters<typeof seedCompletedAgentAttempt>[0],
  seedAttempt: typeof seedCompletedAgentAttempt,
) {
  const root = browserStatePath("historical-" + randomUUID());
  const repoPath = await initRepo(join(root, "repo"));
  const worktreePath = join(root, "primary");
  const baseCommit = await git(repoPath, "rev-parse", "HEAD");

  await git(repoPath, "worktree", "add", "--detach", worktreePath, baseCommit);
  const anchor = await seedAttempt(database, {
    repoPath,
    worktreePath,
    baseCommit,
  });
  const {
    rows: [record],
  } = await database.pool.query<{ path: string; repo: string; base: string }>(
    `SELECT preparation_identity->>'worktreePath' AS path,preparation_identity->>'parentRepoPath' AS repo,
      preparation_identity->>'baseCommit' AS base FROM task_launch_intents WHERE run_id=$1`,
    [anchor.runId],
  );

  if (
    record?.path !== worktreePath ||
    record.repo !== repoPath ||
    record.base !== baseCommit ||
    !existsSync(worktreePath)
  )
    throw new Error(
      "Expected a retained launch witness for this exact worktree",
    );
  await git(repoPath, "worktree", "remove", worktreePath);
  if (existsSync(worktreePath))
    throw new Error("Historical worktree is still present");

  return anchor;
}

/** A controlled answer for browser rendering, never a launch or host attestation. */
/** Historical attempts precede the irreversible isolation cutover. */
async function seedHistoryPage(
  pool: Parameters<typeof insertDirectPrimaryAgentRun>[0],
  primary: Awaited<ReturnType<typeof seedCompletedAgentAttempt>>["primary"],
) {
  for (let i = 1; i <= 16; i += 1) {
    const taskId = randomUUID();
    const taskNumber = await withTaskLaunchTransaction(pool, (tx) =>
      seedAssignedReportTask(tx, {
        id: taskId, projectId: primary.projectId, title: `Preceding work item ${i}`,
        prompt: "Filler primary history", status: "Done", revision: 1,
        assignedAgentLinkId: primary.linkId, targetRevision: primary.targetRevision,
      }),
    );
    const at = new Date(Date.now() + (10 + i) * 1000);

    await insertDirectPrimaryAgentRun(pool, {
      ...primary, status: "Done", taskId, taskNumber,
      timestamps: { launch: at, start: at, end: at },
    });
  }
}

async function seed({ seedScrollFiller = false } = {}) {
  const connection = process.env.DB_URL;

  if (
    !connection ||
    !/^\/private_receipt_[a-f0-9]{32}$/.test(new URL(connection).pathname)
  )
    throw new Error(
      "Private browser receipt requires its own disposable database",
    );
  const { seedCompletedAgentAttempt } =
    await import("../../test-support/agent-completion");
  const {
    activatePrivateFixture,
    retainedPrivateSession,
    commitConversationWrite,
    writePair,
  } = await import("../../test-support/project-agent-conversation");
  const { assembleTurnContext } =
    await import("@/lib/agent-conversations/context");
  const { comparisonEvidence } = await import("./comparison-evidence");
  const { getConversation } =
    await import("@/lib/agent-conversations/thread-store");
  const pool = createE2EDbPool(connection);

  pool.options.onConnect = declareWriterCapability;
  try {
    await migrateTestDatabase(pool, {
      migrationsFolder: "./lib/db/migrations",
    });
    await migrateTestDatabase(pool, {
      migrationsFolder: "./lib/db/brain-migrations",
      migrationsTable: "__drizzle_brain_migrations",
    });
    const db = Object.assign(drizzle(pool), drizzle(pool, { schema }));
    const database = { db, pool };
    const name = process.argv[2] ?? "decision";
    const original =
      name === "journey"
        ? await closedWorkspace(database, seedCompletedAgentAttempt)
        : await seedCompletedAgentAttempt(database);
    const historical =
      name === "history"
        ? await (
            await import("./history-evidence")
          ).historicalAttempt(database, original)
        : null;
    const anchor = historical
      ? { ...original, ...historical.accepted }
      : original;
    const { agentId, runId, userId, primary } = anchor;
    const cases = {
      decision: decisionEvidence,
      history: decisionEvidence,
      journey: decisionEvidence,
      comparison: comparisonEvidence,
    };

    if (
      name !== "decision" &&
      name !== "comparison" &&
      name !== "journey" &&
      name !== "history"
    )
      throw new Error("Unknown receipt scenario");
    const scenario = await cases[name](database, anchor);
    const { answerId, feedback, reason, envelope, pairs } = scenario;
    if (historical) {
      envelope.references.push({
        kind: "run",
        taskId: original.taskId,
        runId: historical.successorId,
      });
      pairs.push({ taskId: original.taskId, runId: original.runId });
    }

    if (name === "journey") {
      await pool.query(
        `INSERT INTO runs(id,project_id,task_id,run_kind,agent_kind,agent_id,source_agent_id,status,flow_version,flow_revision,agent_workspace,execution_role,launched_at,activity_sort_at,activity_timestamp_provenance,agent_activity_snapshot,started_at,ended_at)
    SELECT $1,project_id,task_id,run_kind,agent_kind,agent_id,source_agent_id,'Done',flow_version,flow_revision,agent_workspace,'auxiliary',now(),now(),'launch',agent_activity_snapshot,now(),now() FROM runs WHERE id=$2`,
        [randomUUID(), runId],
      );
    }
    await pool.query(
      `UPDATE projects SET next_task_number = GREATEST(next_task_number,
         COALESCE((SELECT MAX(number) + 1 FROM tasks WHERE project_id = $1), 1))
       WHERE id = $1`,
      [anchor.projectId],
    );
    if (seedScrollFiller) await seedHistoryPage(pool, primary);
    if (historical) await retireIdleTestDatabaseSessions(pool);
    await activatePrivateFixture(database, anchor.runnerId);
    const session = await retainedPrivateSession(database, {
      ...anchor,
      snapshot: {
        version: 1,
        agentId,
        packageName: agentId.split(":")[0],
        packageInstallId: "pkg-1",
        definitionSha256: "b".repeat(64),
        displayName: "Designer",
        packageVersion: "v1.0.0",
        packageRevision: "revision-5",
      },
    });
    const password = process.env.MAISTER_RECEIPT_FIXTURE_PASSWORD;

    if (!password) throw new Error("Missing private receipt login");
    const email = primary.slug + "-member@test.local";

    await pool.query(
      "UPDATE users SET password_hash=$2,must_change_password=false WHERE id=$1",
      [userId, await bcrypt.hash(password, 12)],
    );
    const authorized: Db = db;
    const { sources, manifest } = await authorized.transaction((tx) =>
      assembleTurnContext(tx, anchor, envelope, {
        history: [],
        packets: new Map(),
      }),
    );
    const answer = scenario.answer(sources);
    const model = sources.find((s) => s.kind === "configuration");

    if (!model) throw new Error("Missing original configuration");
    await commitConversationWrite(database, async (client) => {
      await writePair(client, session, {
        envelope,
        manifest,
        profile: primary.projectAgentProfile,
      });
      await client.query(
        `UPDATE project_agent_conversation_turns SET disposition='running',
        exec_deadline_at=now()+interval '5 minutes' WHERE run_id=$1`,
        [session.runId],
      );
      await client.query(
        `UPDATE runs SET status='Done',started_at=now(),ended_at=now() WHERE id=$1`,
        [session.runId],
      );
      await client.query(
        `UPDATE project_agent_conversation_turns SET disposition='answered',settled_at=now(),
        released_at=now(),answer_payload=$2 WHERE run_id=$1`,
        [session.runId, answer],
      );
    });
    const disclosed = await getConversation(
      db,
      {
        userId,
        agentId,
        projectId: anchor.projectId,
        conversationId: session.conversationId,
      },
      () => ({ limit: 64 }),
    );

    if (!disclosed.turns.items[0]?.answer)
      throw new Error("Controlled answer failed production projection");
    const base =
      "/projects/" + primary.slug + "/agents/" + encodeURIComponent(agentId);

    return {
      base,
      model: model.handle,
      pairs,
      runId,
      userId,
      email,
      answerId,
      feedback,
      reason,
      conversationId: session.conversationId,
    };
  } finally {
    await pool.end();
  }
}

export type SeededConversationEvidence = Awaited<ReturnType<typeof seed>>;

process.stdout.write("receipt=" + JSON.stringify(await seed({ seedScrollFiller: process.argv.includes("--scroll-filler") })) + "\n");
