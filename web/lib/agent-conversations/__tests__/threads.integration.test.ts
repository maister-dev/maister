import type { Db } from "@/lib/execution-host/db";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it, vi } from "vitest";

import { buildAuthorizedPrompt } from "../prompt-authority";
import { bindPrivateTurn, insertPrivateTurn } from "../store";
import { previewConversation, sendConversation } from "../intake";
import { turnReceipt } from "../receipts";
import {
  cancelConversationTurn,
  releaseSettledConversation,
} from "../settlement";

import { agentPromptOwners } from "@/lib/agents/prompt-owner";
import * as retained from "@/lib/execution-host/workspace-retained-operation";
import { completeCommand } from "@/test-support/private-workspace-retirement";
import { insertExistingTask } from "@/test-support/existing-task";
import * as embedding from "@/lib/agent-memory-vault/embedding-profile";
import { applyPromptOwner } from "@/lib/execution-host/prompt-owner-application";
import {
  conversationDiagnostics,
  seedConversationAdmission,
} from "@/test-support/conversation-admission";
import {
  raceBehindLock,
  readAcrossWriters,
} from "@/test-support/fault-barriers";
import * as schema from "@/lib/db/schema";
import { startMainAndBrainPostgresTestDb } from "@/test-support/pg-container";
import { resolveConversationProfile } from "../profile";
import { applyVaultMutation } from "@/lib/agent-memory-vault/store";
import { prepareHumanProjectVault } from "@/lib/agent-memory-vault/project-access";
import { agentMemoryVaultLimits } from "@/lib/agent-memory-vault/limits";
import { parseAgentMemoryMutation } from "@/lib/agent-memory-vault/commands";
import { scriptAgentTurn } from "@/test-support/fake-execution-host";
import {
  privateReply,
  runPrivateQuestion,
  scriptConversationHost,
} from "@/test-support/private-agent-execution";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

import {
  previewProjectAgentChange,
  confirmProjectAgentChange,
} from "../changes";
import { assertChangeOriginAvailable } from "../change-origin";
import { getConversation, searchConversations } from "../thread-store";
import { openConversationStream } from "../stream";
import { assembleTurnContext } from "../context";
import { readAuthorizedThread } from "../citations";

it("IT-EDGE-PAC-04 rechecks a source-free reader revoked during the thread lock wait", async () => {
  await withSelectedHostCase(
    "private_reader_wait",
    async ({ database, root }) => {
      const { actor } = await seedConversationAdmission(database, root);
      const db: Db = database.db;
      const { pool } = database;
      const intent = {
        kind: "new" as const,
        scope: { kind: "general" as const },
        references: [],
        question: "Where should we start?",
      };
      const { proof, sources } = await previewConversation(db, actor, intent);
      expect(sources).toEqual([]);
      const { receipt } = await sendConversation(db, actor, randomUUID(), {
        intent,
        proof,
      });
      const owner = { ...actor, conversationId: receipt.conversationId };
      const detail = () => getConversation(db, owner, () => ({ limit: 1 }));
      const search = () =>
        searchConversations(db, actor, { limit: 1, archive: "all" });
      expect((await detail()).turns.items[0].question).toBe(intent.question);
      expect((await search()).items).toHaveLength(1);
      // The opposite order must protect every grant until the read transaction ends.
      await db.transaction(async (tx) => {
        await readAuthorizedThread(tx, owner);
        for (const [query, id] of [
          ["SELECT id FROM users WHERE id=$1 FOR UPDATE NOWAIT", actor.userId],
          [
            "SELECT id FROM projects WHERE id=$1 FOR UPDATE NOWAIT",
            actor.projectId,
          ],
          [
            "SELECT id FROM project_members WHERE user_id=$1 FOR UPDATE NOWAIT",
            actor.userId,
          ],
        ]) {
          await expect(pool.query(query, [id])).rejects.toMatchObject({
            code: "55P03",
          });
        }
      });
      const stream = () =>
        openConversationStream(
          db,
          owner,
          new Request("https://example.test/stream"),
        );
      for (const [name, read] of Object.entries({ detail, search, stream })) {
        await expect(
          readAcrossWriters<unknown>(
            db,
            "private_reader_" + name,
            [
              sql`WITH held AS (
                SELECT project_id FROM project_agent_conversations
                WHERE id=${owner.conversationId} FOR UPDATE
              ) UPDATE project_members m SET role='viewer' FROM held
                WHERE m.project_id=held.project_id AND m.user_id=${actor.userId}`,
            ],
            read,
          ),
        ).rejects.toMatchObject({
          details: { reason: "conversation_resource_not_found" },
        });
        await pool.query(
          "UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2",
          [actor.projectId, actor.userId],
        );
      }
    },
  );
}, 120_000);

async function taskDialogue(
  database: StartedPostgresTestDb,
  root: string,
  resources: AsyncDisposableStack,
) {
  const retirement = vi
    .spyOn(retained, "settleRetainedWorkspaceCommand")
    .mockImplementation(completeCommand);

  resources.defer(() => {
    retirement.mockRestore();
  });
  const { actor, fake, taskId, host } = await seedConversationAdmission(
    database,
    root,
  );
  const retire = scriptConversationHost(fake);
  const { db } = database;
  const reply = async (turnId: string, text: string, handles = ["E1"]) => {
    const claim = {
      text,
      citations: handles.map((handle) => ({ handle, span: null })),
    };

    scriptAgentTurn(fake, {
      text: JSON.stringify({
        ...privateReply,
        generalAdvice: null,
        interpretations: [claim],
      }),
    });
    const command = await runPrivateQuestion(database, turnId);

    await applyPromptOwner({
      db,
      owners: agentPromptOwners,
      commandId: command.id,
      signal: new AbortController().signal,
    });
    expect(await releaseSettledConversation(db, turnId)).toBe(false);
    expect(await retire(db, host, turnId)).toBe("retired");
    expect(await releaseSettledConversation(db, turnId)).toBe(true);

    return claim;
  };

  return { actor, taskId, reply, fake, host };
}

it("IT-PAI-01 keeps an exception and its replies out of ordinary follow-ups and reviewed changes", async () => {
  await withSelectedHostCase(
    "private_task_exception",
    async ({ database, root, resources }) => {
      const { db, pool } = database;
      const { actor, taskId, reply } = await taskDialogue(
        database,
        root,
        resources,
      );

      await pool.query(
        "UPDATE project_members SET role='admin' WHERE project_id=$1 AND user_id=$2",
        [actor.projectId, actor.userId],
      );
      const scope = {
        kind: "task" as const,
        taskId,
        taskException: true as const,
      };
      const intent = {
        kind: "new" as const,
        scope,
        references: [],
        question: "PRIVATE freeze waiver?",
      };
      const preview = await previewConversation(db, actor, intent);
      const {
        receipt: { turnId, conversationId },
      } = await sendConversation(db, actor, randomUUID(), {
        intent,
        proof: preview.proof,
      });
      const owner = { ...actor, conversationId };
      const interpretation = "Apply only the exceptional timing.";
      const claim = await reply(turnId, interpretation);
      const detail = await getConversation(db, owner, () => ({ limit: 5 }));
      const [first] = detail.turns.items;

      expect(first.answer?.interpretations).toEqual([claim]);
      expect(first.actions).not.toContain("preview_change");
      await expect(
        previewProjectAgentChange(
          db,
          { ...owner, turnId },
          {
            action: "vault_create",
            path: "rule.md",
            sourceHandles: ["E1"],
            base: null,
            body: "Repeat this waiver.",
            rationale: "A general convention.",
          },
        ),
      ).rejects.toMatchObject({ details: { reason: "source_not_exportable" } });
      const other = randomUUID();

      await insertExistingTask(db, {
        id: other,
        projectId: actor.projectId,
        number: 2,
        attemptNumber: 1,
        title: "Unrelated work",
        prompt: "Ordinary deadline",
      });
      const follow = {
        kind: "append" as const,
        conversationId,
        expectedVersion: detail.conversation.version,
        scope,
        question: "What about this deadline?",
        references: [],
      };
      const executionDb: Db = db;
      const exceptionalFollowUp =
        "This deadline is specific to the temporary waiver.";
      let version = follow.expectedVersion;

      for (const [selected, includesException] of [
        [scope, true],
        [{ ...scope, taskId: other }, false],
        [{ kind: "task", taskId }, false],
        [{ kind: "general" }, false],
      ] as const) {
        const next = { ...follow, scope: selected, expectedVersion: version };
        const { proof } = await previewConversation(db, actor, next);
        const { receipt } = await sendConversation(db, actor, randomUUID(), {
          intent: next,
          proof,
        });
        const { prompt } = await executionDb.transaction((tx) =>
          buildAuthorizedPrompt(tx, receipt.turnId),
        );

        expect(prompt.includes(intent.question)).toBe(includesException);
        expect(prompt.includes(interpretation)).toBe(includesException);
        expect(prompt).not.toContain(exceptionalFollowUp);
        if (includesException) {
          await reply(receipt.turnId, exceptionalFollowUp);
          version = (await turnReceipt(db, receipt.turnId)).version;
          continue;
        }
        const stop = await cancelConversationTurn(
          db,
          { ...owner, turnId: receipt.turnId },
          receipt.version,
        );

        version = stop.receipt.version;
      }
      expect(
        (
          await pool.query(
            "SELECT id FROM agent_memory_vaults UNION ALL SELECT id FROM project_agent_conversation_change_receipts",
          )
        ).rows,
      ).toEqual([]);
    },
    (options) => startMainAndBrainPostgresTestDb(options),
  );
}, 120_000);

it("IT-PAC-08 reauthorizes selected work on a fresh session, remaps prior citations and serializes append and retry", async () => {
  await withSelectedHostCase(
    "private_turn_context",
    async ({ database, root, resources }) => {
      const { db, pool } = database;
      const { actor, taskId, reply } = await taskDialogue(
        database,
        root,
        resources,
      );
      const vector = vi.spyOn(
        embedding,
        "resolveOptionalMemoryEmbeddingProfile",
      );
      const initial = {
        kind: "new",
        scope: { kind: "task", taskId },
        question: "What is requested?",
        references: [],
      } as const;
      const intent = { ...initial, references: [] };
      const preview = await previewConversation(db, actor, intent);
      expect(preview.sources).toMatchObject([
        { kind: "task", taskId, runId: null, handle: "E1" },
      ]);
      const { receipt } = await sendConversation(db, actor, randomUUID(), {
        intent,
        proof: preview.proof,
      });
      const { turnId, conversationId } = receipt;

      await reply(turnId, "Inspect the assignment.");
      const first = await turnReceipt(db, turnId);
      expect(first).toMatchObject({ disposition: "answered", released: true });
      const task = {
        id: randomUUID(),
        projectId: actor.projectId,
        number: 2,
        attemptNumber: 1,
        title: "Second task",
        prompt: "Review findings",
      };
      await insertExistingTask(db, task);
      const follow = {
        kind: "append" as const,
        conversationId,
        expectedVersion: first.version,
        scope: { kind: "general" as const },
        references: [{ kind: "task" as const, taskId: task.id }],
        question: "Compare the two.",
      };
      const next = await previewConversation(db, actor, follow);
      expect(next.sources).toMatchObject([
        { taskId: task.id, handle: "E1" },
        { taskId, handle: "E2" },
      ]);
      const key = randomUUID();
      const send = () =>
        sendConversation(db, actor, key, { intent: follow, proof: next.proof });
      const settledSends = await raceBehindLock(
        pool,
        "SELECT id FROM projects WHERE id=$1 FOR UPDATE",
        [actor.projectId],
        [send, send],
      );
      expect(settledSends.every((r) => r.status === "fulfilled")).toBe(true);
      const responses = settledSends.map((r) => {
        if (r.status !== "fulfilled") throw r.reason;
        return r.value;
      });
      expect(responses.map((x) => x.replayed).sort()).toEqual([false, true]);
      const second = responses[0].receipt;
      const executionDb: Db = db;
      const { prompt } = await executionDb.transaction((tx) =>
        buildAuthorizedPrompt(tx, second.turnId),
      );
      expect(prompt).toContain("Inspect the assignment.");
      expect(prompt).toContain('"citations":[{"handle":"E2"');
      const { receipt: cancelled } = await cancelConversationTurn(
        db,
        { ...actor, conversationId, turnId: second.turnId },
        second.version,
      );
      const retry = {
        kind: "retry" as const,
        conversationId,
        expectedVersion: cancelled.version,
        retryOfTurnId: second.turnId,
      };
      const review = await previewConversation(db, actor, retry);
      const retryKey = randomUUID();
      const resume = () =>
        sendConversation(db, actor, retryKey, {
          intent: retry,
          proof: review.proof,
        });
      const settledRetries = await raceBehindLock(
        pool,
        "SELECT id FROM projects WHERE id=$1 FOR UPDATE",
        [actor.projectId],
        [resume, resume],
      );
      expect(settledRetries.every((r) => r.status === "fulfilled")).toBe(true);
      const retries = settledRetries.map((r) => {
        if (r.status !== "fulfilled") throw r.reason;
        return r.value;
      });
      expect(retries.map((x) => x.replayed).sort()).toEqual([false, true]);
      expect(
        (
          await pool.query(
            `SELECT COUNT(DISTINCT s.run_id)::int AS turns,COUNT(DISTINCT s.id)::int AS sessions,
    (SELECT count(*)::int FROM brain_snapshots) AS snapshots FROM run_sessions s JOIN runs r ON r.id=s.run_id WHERE r.agent_conversation_id=$1`,
            [conversationId],
          )
        ).rows[0],
      ).toEqual({ turns: 3, sessions: 3, snapshots: 0 });
      expect(vector).not.toHaveBeenCalled();
      await pool.query(
        "UPDATE tasks SET prompt='Changed',revision=revision+1 WHERE id=$1",
        [taskId],
      );
      await expect(resume()).rejects.toMatchObject({
        details: { reason: "conversation_resource_not_found" },
      });
    },
    (options) => startMainAndBrainPostgresTestDb(options),
  );
}, 120_000);

it("IT-PAC-08 bounds prior exchanges across a full thread and refuses the 65th send without minting a session", async () => {
  await withSelectedHostCase(
    "private_thread_limit",
    async ({ database, root }) => {
      const { actor, profile, taskId } = await seedConversationAdmission(
        database,
        root,
      );
      const db: Db = database.db;
      const fields = {
        scope: { kind: "general" as const },
        references: [{ kind: "task" as const, taskId }],
      };
      const conversationId = await db.transaction(async (tx) => {
        const { manifest } = await assembleTurnContext(
          tx,
          actor,
          {
            version: 1,
            kind: "new",
            ...fields,
            question: "Question number 1.",
          },
          { history: [], packets: new Map() },
        );
        const input = {
          ownerUserId: actor.userId,
          sourceAgentId: actor.agentId,
          projectId: actor.projectId,
          agentLinkId: actor.agentLinkId,
          configuration: profile.configuration,
          activity: profile.activity,
          profile: profile.profile,
          resolution: profile.resolution,
          manifest,
        };
        const turn = (n: number) => ({
          ...input,
          receipt: { key: randomUUID(), digest: "a".repeat(64) },
          envelope: {
            version: 1 as const,
            ...fields,
            kind: n === 1 ? ("new" as const) : ("append" as const),
            question: `Question number ${n}.`,
          },
        });
        let current = await insertPrivateTurn(tx, turn(1));
        for (let n = 1; n <= 63; n++) {
          await tx.execute(
            sql`UPDATE runs SET status='Done',ended_at=now() WHERE id=${current.runId}`,
          );
          await tx.execute(
            sql`UPDATE project_agent_conversation_turns SET disposition='running',exec_deadline_at=now()+interval '5 minutes' WHERE run_id=${current.runId}`,
          );
          await tx.execute(
            sql`UPDATE project_agent_conversation_turns SET disposition='answered',settled_at=now(),released_at=now(),answer_payload=${JSON.stringify(privateReply)}::jsonb WHERE run_id=${current.runId}`,
          );
          if (n < 63)
            current = await bindPrivateTurn(tx, turn(n + 1), {
              conversationId: current.conversationId,
              ordinal: n + 1,
              priorTurnRunId: current.runId,
              retryOfTurnRunId: null,
            });
        }
        return current.conversationId;
      });
      const intent = {
        kind: "append" as const,
        ...fields,
        conversationId,
        question: "Last question",
        expectedVersion: "1",
      };
      const { proof } = await previewConversation(db, actor, intent);
      const { receipt } = await sendConversation(db, actor, randomUUID(), {
        intent,
        proof,
      });
      const { packet } = await db.transaction((tx) =>
        buildAuthorizedPrompt(tx, receipt.turnId),
      );
      expect(packet.exchanges?.map((e) => e.question)).toEqual(
        [58, 59, 60, 61, 62, 63].map((n) => `Question number ${n}.`),
      );
      const { receipt: done } = await cancelConversationTurn(
        db,
        { ...actor, turnId: receipt.turnId, conversationId },
        receipt.version,
      );
      await expect(
        previewConversation(db, actor, {
          ...intent,
          expectedVersion: done.version,
        }),
      ).rejects.toMatchObject({ details: { reason: "thread_limit_exceeded" } });
      let statements = 0;
      const counted = drizzle(database.pool, {
        schema,
        logger: {
          logQuery() {
            statements++;
          },
        },
      });
      const owner = { ...actor, conversationId };
      const page = await getConversation(counted, owner, () => ({ limit: 64 }));
      const detailQueries = statements;
      const listed = await searchConversations(counted, actor, {
        archive: "open",
        limit: 1,
      });
      const searchQueries = statements - detailQueries;
      expect(page.turns.items).toHaveLength(64);
      expect(page.turns.items.at(-1)?.receipt).toEqual(done);
      expect(listed.items.map((item) => item.conversationId)).toEqual([
        conversationId,
      ]);
      // Keep headroom for constant-cost authorization changes. A per-turn
      // source or receipt query would add at least 64 statements to this read.
      expect(detailQueries).toBeLessThanOrEqual(15);
      expect(searchQueries).toBeLessThanOrEqual(12);
      await database.pool.query(
        "UPDATE tasks SET prompt='Changed',revision=revision+1 WHERE id=$1",
        [taskId],
      );
      await expect(
        getConversation(db, owner, () => ({ limit: 1 })),
      ).rejects.toMatchObject({
        details: { reason: "conversation_resource_not_found" },
      });
    },
  );
}, 120_000);

async function seedDeploymentMemory(
  { db, pool }: StartedPostgresTestDb,
  {
    userId,
    projectId,
    agentId,
    agentLinkId,
  }: Awaited<ReturnType<typeof taskDialogue>>["actor"],
) {
  const {
    rows: [project],
  } = await pool.query("SELECT slug FROM projects WHERE id=$1", [projectId]);
  await pool.query(
    "UPDATE project_members SET role='admin' WHERE user_id=$1 AND project_id=$2",
    [userId, projectId],
  );
  await pool.query(
    "INSERT INTO agent_memory_cutover(generation) VALUES(1) ON CONFLICT DO NOTHING",
  );
  await pool.query(
    "UPDATE agent_project_links SET memory_enabled=true,link_revision=link_revision+1 WHERE id=$1",
    [agentLinkId],
  );
  const command = parseAgentMemoryMutation({
    command: "create",
    path: "/memories/deployment.md",
    file_text: "Deployment convention",
    ifRevisionId: null,
    ifHash: null,
    requestKey: randomUUID(),
  });
  await applyVaultMutation(
    db,
    command,
    prepareHumanProjectVault({
      userId,
      agentId,
      slug: project.slug,
      action: "editSettings",
    }),
    agentMemoryVaultLimits(),
  );
}

it("IT-PAC-08 preserves inherited task and memory citations through general and scoped replay and change review", async () => {
  await withSelectedHostCase(
    "private_replay_handles",
    async ({ database, root, resources }) => {
      const { db, pool } = database;
      const { actor, fake, host, taskId, reply } = await taskDialogue(
        database,
        root,
        resources,
      );
      await seedDeploymentMemory(database, actor);
      fake.setDiagnostics(
        conversationDiagnostics(
          host.hostKey,
          await resolveConversationProfile(db, actor),
        ),
      );
      const task = { kind: "task" as const, taskId };
      const intent = {
        kind: "new" as const,
        scope: { kind: "general" as const },
        question: "Deployment",
        references: [task],
      };
      const preview = await previewConversation(db, actor, intent);
      expect(preview.sources).toMatchObject([
        { kind: "task", handle: "E1" },
        { kind: "memory", handle: "E2" },
      ]);
      const { receipt } = await sendConversation(db, actor, randomUUID(), {
        intent,
        proof: preview.proof,
      });
      const { conversationId } = receipt;
      let turnId = receipt.turnId;
      await reply(turnId, "Inspect the assigned release.", ["E1", "E2"]);
      const other = randomUUID();
      await insertExistingTask(db, {
        id: other,
        projectId: actor.projectId,
        number: 2,
        attemptNumber: 1,
        title: "Second task",
        prompt: "Review findings",
      });

      for (const scope of [
        intent.scope,
        { kind: "task" as const, taskId: other },
      ]) {
        const next = {
          kind: "append" as const,
          conversationId,
          scope,
          expectedVersion: (await turnReceipt(db, turnId)).version,
          question: "Why?",
          references: [],
        };
        const handles = scope.kind === "general" ? ["E1", "E2"] : ["E2", "E3"];
        const review = await previewConversation(db, actor, next);
        expect(review.sources.slice(-2)).toMatchObject([
          { kind: "task", taskId, handle: handles[0] },
          { kind: "memory", handle: handles[1] },
        ]);
        const run = await sendConversation(db, actor, randomUUID(), {
          intent: next,
          proof: review.proof,
        });
        turnId = run.receipt.turnId;
        await reply(turnId, "Compare the two sources.", handles);
      }
      const owner = { ...actor, turnId, conversationId };
      const proposal = {
        action: "vault_create" as const,
        path: "release.md",
        base: null,
        sourceHandles: ["E2", "E3"],
        rationale: "Keep a verified convention.",
        body: "Confirm the target release before rollout.",
      };
      const { proof } = await previewProjectAgentChange(db, owner, proposal);
      const change = await confirmProjectAgentChange(db, owner, randomUUID(), {
        intent: proposal,
        proof,
      });
      const executionDb: Db = db;
      const check = () =>
        executionDb.transaction((tx) =>
          assertChangeOriginAvailable(tx, "vault", change.receipt.id, {
            required: true,
            reviewerId: actor.userId,
          }),
        );
      await check();
      await pool.query(
        "UPDATE tasks SET prompt='Changed',revision=revision+1 WHERE id=$1",
        [taskId],
      );
      await expect(check()).rejects.toMatchObject({
        details: { reason: "conversation_resource_not_found" },
      });
    },
    (options) => startMainAndBrainPostgresTestDb(options),
  );
}, 120_000);

it("IT-PAC-08 and IT-EDGE-PAC-07 intersect vault and Brain grants, without embedding calls or private query persistence", async () => {
  await withSelectedHostCase(
    "private_lexical",
    async ({ database, root }) => {
      const { db, pool } = database;
      const { actor, fake, host } = await seedConversationAdmission(
        database,
        root,
      );
      const { userId, projectId, agentLinkId } = actor;
      const itemId = randomUUID();
      await pool.query(
        "UPDATE projects SET brain_enabled=true,ambient_memory_enabled=true WHERE id=$1",
        [projectId],
      );
      await seedDeploymentMemory(database, actor);
      await pool.query(
        "INSERT INTO brain_items(id,project_id,kind,title,content,confidence,content_hash) VALUES($1,$2,'assertion','Deployment','Deployment follows review',0.9,$1)",
        [itemId, projectId],
      );
      const refresh = async () =>
        fake.setDiagnostics(
          conversationDiagnostics(
            host.hostKey,
            await resolveConversationProfile(db, actor),
          ),
        );
      await refresh();
      const vector = vi.spyOn(
        embedding,
        "resolveOptionalMemoryEmbeddingProfile",
      );
      const general = {
        kind: "new" as const,
        scope: { kind: "general" as const },
        question: "Deployment",
        references: [],
      };
      const brain = {
        ...general,
        references: [{ kind: "knowledge" as const, itemId, revisionId: "1" }],
      };
      const hidden = { details: { reason: "conversation_resource_not_found" } };
      await expect(previewConversation(db, actor, brain)).rejects.toMatchObject(
        hidden,
      );
      const memory = await previewConversation(db, actor, general);
      expect(memory.sources.map((s) => s.kind)).toEqual(["memory"]);
      await pool.query(
        "UPDATE agent_project_links SET can_read_brain=true,link_revision=link_revision+1 WHERE id=$1",
        [agentLinkId],
      );
      await refresh();
      const allowed = await previewConversation(db, actor, brain);
      expect(allowed.sources.map((s) => s.kind)).toEqual([
        "knowledge",
        "memory",
      ]);
      expect(
        (await previewConversation(db, actor, general)).sources.map(
          (s) => s.kind,
        ),
      ).toEqual(["memory", "knowledge"]);
      const { receipt } = await sendConversation(db, actor, randomUUID(), {
        intent: brain,
        proof: allowed.proof,
      });
      expect(receipt.disposition).toBe("queued");
      await pool.query(
        "UPDATE brain_items SET visibility='restricted' WHERE id=$1",
        [itemId],
      );
      await expect(
        sendConversation(db, actor, randomUUID(), {
          intent: brain,
          proof: allowed.proof,
        }),
      ).rejects.toMatchObject(hidden);
      // Reverse split-principal grant (EDGE-PAC-07): agent retains can_read_brain
      // while user loses project membership for a brain item in another project.
      await pool.query(
        "UPDATE brain_items SET visibility='owner_grants' WHERE id=$1",
        [itemId],
      );
      await pool.query(
        "DELETE FROM project_members WHERE user_id=$1 AND project_id=$2",
        [userId, projectId],
      );
      await expect(previewConversation(db, actor, brain)).rejects.toMatchObject(
        hidden,
      );
      await expect(
        previewConversation(db, actor, general),
      ).rejects.toMatchObject(hidden);
      expect(vector).not.toHaveBeenCalled();
      expect(
        (await pool.query("SELECT count(*)::int AS n FROM brain_snapshots"))
          .rows,
      ).toEqual([{ n: 0 }]);
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM project_agent_conversation_turns",
          )
        ).rows,
      ).toEqual([{ n: 1 }]);
    },
    (options) => startMainAndBrainPostgresTestDb(options),
  );
}, 120_000);
