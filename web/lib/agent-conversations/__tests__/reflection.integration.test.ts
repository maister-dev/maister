import type { Db } from "@/lib/execution-host/db";
import type { ConversationScope } from "../inputs";

import { randomUUID } from "node:crypto";

import { expect, it, vi } from "vitest";

import {
  decideVaultProposal,
  lockVaultReview,
} from "@/lib/agent-memory-vault/review";
import { updateTask } from "@/lib/services/tasks";
import { getProjectAgentWork } from "@/lib/agents/work-outcomes";
import { applyPromptOwner } from "@/lib/execution-host/prompt-owner-application";
import { agentPromptOwners } from "@/lib/agents/prompt-owner";
import {
  privateReply,
  runPrivateQuestion,
  scriptConversationHost,
} from "@/test-support/private-agent-execution";
import { scriptAgentTurn } from "@/test-support/fake-execution-host";
import { completeCommand } from "@/test-support/private-workspace-retirement";
import * as retained from "@/lib/execution-host/workspace-retained-operation";
import { seedActiveUser } from "@/test-support/librarian-seed";
import { getProposalReviewDetail } from "@/lib/queries/inbox-review-actions";
import {
  listProposalReviews,
  readProposalReviewCounter,
} from "@/lib/queries/knowledge-memory-reviews";
import { seedAcceptedReport } from "@/test-support/agent-completion";
import { activateConversationAdmission } from "@/test-support/conversation-admission";
import { seedOfflineAgentProject } from "@/test-support/offline-agent-admission";
import {
  declareCurrentTestDatabaseWriter,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { insertExistingTask } from "@/test-support/existing-task";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

import {
  previewProjectAgentChange,
  confirmProjectAgentChange,
} from "../changes";
import { readTurnSource } from "../citations";
import { getConversation, searchConversations } from "../thread-store";
import { releaseSettledConversation } from "../settlement";
import { openConversationStream } from "../stream";
import { reflectionContext, reflectionEvidence } from "../reflection";
import { assembleTurnContext } from "../context";
import { previewConversation, sendConversation } from "../intake";
import { validateAnswer } from "../answer";
import { buildAuthorizedPrompt } from "../prompt-authority";

type Comparison = Extract<ConversationScope, { kind: "comparison" }>;
const limit = { details: { reason: "selection_limit_exceeded" } };
const hidden = { details: { reason: "conversation_resource_not_found" } };
const question = (scope: Comparison) => ({
  kind: "new" as const,
  question: "What findings recur and what evidence contradicts them?",
  scope,
  references: [],
});

async function historicalProject(
  database: StartedPostgresTestDb,
  root: string,
) {
  vi.stubEnv("AUTH_SECRET", randomUUID());
  await declareCurrentTestDatabaseWriter(database);
  const fixture = await seedOfflineAgentProject(database, root);
  const {
    rows: [link],
  } = await database.pool.query<{ id: string }>(
    "UPDATE agent_project_links SET task_participation='manual' WHERE project_id=$1 AND agent_id=$2 RETURNING id",
    [fixture.projectId, fixture.agentId],
  );

  return { ...fixture, agentLinkId: link.id };
}

it("IT-PAR-01 freezes ten tasks with twenty distinct settled Runs across paging, edits and half-open UTC offsets", async () => {
  await withSelectedHostCase(
    "reflection_window",
    async ({ database, root }) => {
      const db: Db = database.db;
      const { pool } = database;
      const project = await historicalProject(database, root);
      const { projectId, agentId, agentLinkId } = project;
      const pairs: Comparison["pairs"] = [];

      await pool.query(
        "UPDATE projects SET task_qualification_override='legacy' WHERE id=$1",
        [projectId],
      );
      // 90 elapsed days, spanning the spring DST transition.
      const scope: Comparison = {
        kind: "comparison",
        from: "2025-02-01T00:00:00-05:00",
        to: "2025-05-02T01:00:00-04:00",
        pairs,
      };
      const preview = (changes: Partial<Comparison> = {}) =>
        previewConversation(db, actor, question({ ...scope, ...changes }));

      for (let i = 0; i < 10; i++) {
        const id = randomUUID();

        await insertExistingTask(database.db, {
          id,
          projectId,
          number: i + 2,
          attemptNumber: 1,
          title: "Selected " + i,
          prompt: "Review helpers",
          qualificationMode: "legacy",
        });
        for (let j = 0; j < 2; j++) {
          const runId = randomUUID();

          await pool.query(
            `INSERT INTO runs(id,project_id,task_id,run_kind,agent_id,source_agent_id,agent_link_id,status,flow_version,execution_role,launched_at,activity_sort_at,activity_timestamp_provenance,ended_at)
          VALUES($1,$2,$3,'agent',$4,$4,$5,'Done','agent','auxiliary',$6,$6,'launch',$6::timestamptz+interval '2 minutes')`,
            [
              runId,
              projectId,
              id,
              agentId,
              agentLinkId,
              j === 0 ? scope.from : "2025-05-02T04:59:59.999999Z",
            ],
          );
          pairs.push({ taskId: id, runId });
        }
      }
      const { actor } = await activateConversationAdmission(database, project);
      const { taskId } = pairs[0];
      const valid = await preview();

      expect(valid.selectionDigest).toMatch(/^[a-f0-9]{64}$/u);
      expect(valid.profileComparisons).toEqual(
        pairs.map((pair) => ({
          ...pair,
          definition: "unknown",
          persona: "unknown",
          runner: "unknown",
          model: "unknown",
        })),
      );
      expect(valid.sources.map((s) => s.runId).sort()).toEqual(
        pairs.map((p) => p.runId).sort(),
      );
      expect(valid.limitations).toContain("no_demonstrated_recurrence");
      // Deterministic two-connection barrier: hold an active UPDATE on tasks
      // while preview() runs on another connection and verify selectionDigest
      // remains stable across the concurrent edit.
      const blocker = await pool.connect();
      let pendingUpdate: Promise<unknown> | undefined;
      try {
        await blocker.query("BEGIN");
        const {
          rows: [{ pid: blockerPid }],
        } = await blocker.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid FROM tasks WHERE id=$1 FOR UPDATE",
          [taskId],
        );
        pendingUpdate = pool.query(
          "UPDATE tasks SET title='Edited after selection',revision=revision+1 WHERE id=$1",
          [taskId],
        );
        await expect
          .poll(async () => {
            const { rowCount } = await pool.query(
              "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))",
              [blockerPid],
            );
            return rowCount;
          })
          .toBe(1);
        const duringEdit = await preview();
        expect(duringEdit.selectionDigest).toBe(valid.selectionDigest);
      } finally {
        await blocker.query("ROLLBACK");
        blocker.release();
        await pendingUpdate;
      }
      expect((await preview()).selectionDigest).toBe(valid.selectionDigest);
      const first = await getProjectAgentWork(db, {
        ...actor,
        taskId,
        limit: 1,
      });
      const attemptCursor = first.attempts.nextCursor;

      if (!attemptCursor)
        throw new Error("Expected a page of selected attempts");
      for (const [expectedTargetRevision, executionTarget] of [
        { kind: "agent" as const, attachmentId: agentLinkId },
        { kind: "unassigned" as const },
        { kind: "agent" as const, attachmentId: agentLinkId },
      ].entries())
        await updateTask(
          taskId,
          projectId,
          {
            actorUserId: actor.userId,
            expectedTargetRevision,
            executionTarget,
          },
          db,
        );
      const second = await getProjectAgentWork(db, {
        ...actor,
        taskId,
        limit: 1,
        attemptCursor,
      });

      expect(
        [first, second]
          .flatMap((page) => page.attempts.items.map((item) => item.runId))
          .sort(),
      ).toEqual(
        pairs
          .slice(0, 2)
          .map((pair) => pair.runId)
          .sort(),
      );
      const equivalent = await preview({
        from: "2025-02-01T05:00:00Z",
        to: "2025-05-02T05:00:00Z",
      });

      expect(equivalent.selectionDigest).toBe(valid.selectionDigest);
      expect(equivalent.sources).toEqual(valid.sources);
      expect(
        (await preview({ pairs: [...pairs].reverse() })).selectionDigest,
      ).not.toBe(valid.selectionDigest);
      await expect(
        preview({ to: "2025-05-02T05:00:00.000001Z" }),
      ).rejects.toMatchObject(limit);
      await expect(
        preview({ to: "2025-05-02T04:59:59.999999Z" }),
      ).rejects.toMatchObject(limit);
      await expect(
        preview({ pairs: [...pairs, { taskId, runId: randomUUID() }] }),
      ).rejects.toMatchObject(limit);
      await expect(
        preview({
          pairs: [
            ...pairs.slice(0, -1),
            { taskId: randomUUID(), runId: randomUUID() },
          ],
        }),
      ).rejects.toMatchObject(limit);
      await expect(
        preview({ pairs: [pairs[0], pairs[0]] }),
      ).rejects.toMatchObject(limit);
      await expect(
        preview({ pairs: [{ ...pairs[0], taskId: pairs[2].taskId }] }),
      ).rejects.toMatchObject(hidden);
      // Exercise the exact aggregate UTF-8 budget through the real preview, including aliases.
      const small = { ...scope, pairs: pairs.slice(0, 8) };

      await pool.query(
        `INSERT INTO run_messages(id,run_id,sequence,role,content)
        SELECT gen_random_uuid(),id,1,'assistant',repeat('🔎',1190) FROM runs WHERE id=ANY($1)`,
        [small.pairs.map((pair) => pair.runId)],
      );
      const initial = question(small);
      const packet = await db.transaction((tx) =>
        assembleTurnContext(
          tx,
          actor,
          { version: 1, ...initial },
          { history: [], packets: new Map() },
        ),
      );
      const baseBytes = Buffer.byteLength(
        JSON.stringify({
          question: "",
          scope: small.kind,
          limitations: ["no_demonstrated_recurrence"],
          sources: reflectionEvidence(small, packet.sources),
        }),
      );
      const remaining = 48 * 1024 - baseBytes;
      const text =
        "🔎".repeat(Math.floor(remaining / 4)) + "x".repeat(remaining % 4);
      const budgeted = (question: string) =>
        previewConversation(db, actor, { ...initial, question });

      expect((await budgeted(text)).sources).toHaveLength(16);
      await expect(budgeted(text + "!")).rejects.toMatchObject({
        details: { reason: "context_budget_exceeded" },
      });
      expect(
        (await pool.query("SELECT id FROM execution_commands")).rows,
      ).toEqual([]);
    },
  );
}, 120_000);

const missingCheck = "The release check was missing.";
async function startComparison(
  database: StartedPostgresTestDb,
  root: string,
  reviews: readonly string[],
) {
  const db: Db = database.db;
  const { pool } = database;
  const project = await historicalProject(database, root);
  const { projectId, agentId, agentLinkId, userId, runnerId } = project;
  const {
    rows: [{ slug }],
  } = await pool.query<{ slug: string }>(
    "SELECT slug FROM projects WHERE id=$1",
    [projectId],
  );
  const pairs: Comparison["pairs"] = [];

  for (let i = 0; i < 3; i++) {
    const { runId, taskId } = await seedAcceptedReport(
      database,
      {
        slug,
        projectId,
        runnerId,
        memberId: userId,
        reportAgentId: agentId,
        reportLinkId: agentLinkId,
      },
      i + 2,
    );

    for (let seq = 1; i < reviews.length && seq <= (i === 0 ? 2 : 1); seq++)
      await pool.query(
        `INSERT INTO run_messages(id,run_id,sequence,role,sender_user_id,content,delivery)
          VALUES($1,$2,$3,'user',$4,$5,'prompted')`,
        [randomUUID(), runId, seq, userId, reviews[i]],
      );
    await pool.query(
      `INSERT INTO run_messages(id,run_id,sequence,role,content)
       SELECT gen_random_uuid(),$1,n,'assistant','Recorded progress ' || n
       FROM generate_series(3,6) n`,
      [runId],
    );
    pairs.push({ taskId, runId });
  }
  const { actor, fake, host } = await activateConversationAdmission(
    database,
    project,
  );

  await pool.query(
    "UPDATE project_members SET role='admin' WHERE project_id=$1 AND user_id=$2",
    [projectId, userId],
  );
  await pool.query(
    "INSERT INTO agent_memory_cutover(generation) VALUES (1) ON CONFLICT DO NOTHING",
  );
  await pool.query(
    "UPDATE agent_project_links SET memory_enabled=true,memory_write_policy='auto' WHERE id=$1",
    [agentLinkId],
  );
  const now = Date.now();
  const scope: Comparison = {
    kind: "comparison",
    from: new Date(now - 86_400_000).toISOString(),
    to: new Date(now + 86_400_000).toISOString(),
    pairs,
  };
  const intent = question(scope);
  const preview = await previewConversation(db, actor, intent);
  const { receipt } = await sendConversation(db, actor, randomUUID(), {
    intent,
    proof: preview.proof,
  });

  return {
    db,
    pool,
    scope,
    pairs,
    actor,
    receipt,
    host,
    fake,
    preview,
    intent,
  };
}
it("IT-PAR-02 requires independent findings and the contrary case, collapses repeated feedback and withdraws the whole packet on revocation", async () => {
  await withSelectedHostCase(
    "reflection_findings",
    async ({ database, root }) => {
      const { db, pool, scope, pairs, actor, receipt, fake, preview } =
        await startComparison(database, root, [
          missingCheck,
          missingCheck,
          "The release check was present.",
        ]);
      const load = () =>
        db.transaction((tx) => buildAuthorizedPrompt(tx, receipt.turnId));
      const { packet, prompt } = await load();

      expect(preview.limitations).toContain("evidence_subset");
      expect(packet.sources).toHaveLength(24);
      for (const { runId } of pairs) {
        const selected = packet.sources.filter((s) => s.runId === runId);

        expect(selected.map((s) => s.kind)).toEqual(
          expect.arrayContaining([
            "execution_witness",
            "delivery",
            "result",
            "review",
          ]),
        );
      }
      // A later transcript row cannot displace an already bound citation.
      await pool.query(
        "INSERT INTO run_messages(id,run_id,sequence,role,content) VALUES($1,$2,7,'assistant','Late transcript')",
        [randomUUID(), pairs[0].runId],
      );
      expect((await load()).packet.manifest).toEqual(packet.manifest);
      expect(prompt).toContain("selectedTask");
      for (const p of pairs) expect(prompt).not.toContain(p.runId);
      const comments = packet.sources.filter((s) => s.kind === "review");

      expect(comments).toHaveLength(3);
      const citations = comments.map((s) => ({ handle: s.handle, span: null }));
      const contrary = comments.find((s) => s.excerpt?.includes("present"));

      if (!contrary) throw new Error("Expected the retained counterexample");
      const repeated = citations.filter((c) => c.handle !== contrary.handle);
      const answer = {
        ...privateReply,
        generalAdvice: null,
        interpretations: [
          { text: "Two reviews lacked verification.", citations: repeated },
        ],
      };
      const validate = (value: unknown) =>
        validateAnswer(JSON.stringify(value), scope, packet.sources)
          .disposition;

      expect(validate(answer)).toBe("invalid_answer");
      const factsOnly = {
        ...answer,
        interpretations: [],
        facts: [
          { text: "The release check was missing.", citations: repeated },
        ],
      };

      expect(validate(factsOnly)).toBe("invalid_answer");
      expect(
        validate({
          ...factsOnly,
          facts: [],
          missingEvidence: ["Insufficient evidence to compare outcomes."],
        }),
      ).toBe("answered");
      const complete = {
        ...answer,
        facts: [
          {
            text: "The release check was present.",
            citations: [{ handle: contrary.handle, span: null }],
          },
        ],
      };

      expect(validate(complete)).toBe("answered");
      expect(
        validate({
          ...factsOnly,
          facts: [...factsOnly.facts, ...complete.facts],
        }),
      ).toBe("answered");
      expect(
        validate({
          ...complete,
          interpretations: [
            { ...answer.interpretations[0], citations: repeated.slice(0, 1) },
          ],
        }),
      ).toBe("invalid_answer");
      const single = { ...scope, pairs: [pairs[0]] };
      const checked = await previewConversation(db, actor, question(single));

      expect(checked.profileComparisons).toEqual([
        {
          ...pairs[0],
          definition: "changed",
          persona: "changed",
          runner: "changed",
          model: "changed",
        },
      ]);
      expect(checked.limitations).toContain("no_demonstrated_recurrence");
      expect(
        validateAnswer(JSON.stringify(complete), single, packet.sources)
          .disposition,
      ).toBe("invalid_answer");
      // Even the disclosure-only path used by external reviewers must fail closed on a missing witness.
      const incomplete = {
        ...packet.manifest,
        sources: packet.manifest.sources.filter(
          (source) => source.runId !== pairs[2].runId,
        ),
      };

      await expect(
        db.transaction((tx) => reflectionContext(tx, actor, scope, incomplete)),
      ).rejects.toMatchObject(hidden);
      const diagnostics = fake.transport.diagnostics.bind(fake.transport);

      vi.spyOn(fake.transport, "diagnostics").mockImplementationOnce(
        async (opts) => {
          await pool.query(
            'UPDATE runs SET knowledge_access=\'{"schemaVersion":1,"state":"unknown","generation":1,"restrictions":[]}\' WHERE id=$1',
            [contrary.runId],
          );
          return diagnostics(opts);
        },
      );
      await expect(
        previewConversation(db, actor, question(scope)),
      ).rejects.toMatchObject(hidden);
      await expect(load()).rejects.toMatchObject(hidden);
      expect(
        (await pool.query("SELECT id FROM execution_commands")).rows,
      ).toEqual([]);
    },
  );
}, 120_000);

it("IT-EDGE-PAR-01 closes streams and suppresses an entire settled comparison and pending export when its uncited third source is revoked", async () => {
  await withSelectedHostCase(
    "reflection_review",
    async ({ database, root, resources }) => {
      vi.stubEnv("DB_URL", database.databaseUrl);
      const retirement = vi
        .spyOn(retained, "settleRetainedWorkspaceCommand")
        .mockImplementation(completeCommand);

      resources.defer(() => {
        retirement.mockRestore();
      });
      const { db, pool, pairs, actor, receipt, host, fake, preview, intent } =
        await startComparison(database, root, [missingCheck, missingCheck]);
      const { turnId, conversationId } = receipt;
      const owner = { ...actor, conversationId, turnId };
      const handle = preview.sources.find(
        (source) => source.kind === "review" && source.runId === pairs[0].runId,
      )!.handle;
      const retire = scriptConversationHost(fake);

      scriptAgentTurn(fake, {
        text: JSON.stringify({
          ...privateReply,
          generalAdvice: null,
          facts: [
            {
              text: "The release check was missing.",
              citations: preview.sources
                .filter((source) => source.kind === "review")
                .map((source) => ({ handle: source.handle, span: null })),
            },
          ],
        }),
      });
      const command = await runPrivateQuestion(database, turnId);

      await applyPromptOwner({
        db,
        owners: agentPromptOwners,
        commandId: command.id,
        signal: new AbortController().signal,
      });
      expect(await retire(db, host, turnId)).toBe("retired");
      expect(await releaseSettledConversation(db, turnId)).toBe(true);
      const detail = () => getConversation(db, owner, () => ({ limit: 10 }));

      expect(JSON.stringify(await detail())).toContain(
        "The release check was missing.",
      );
      const change = {
        action: "vault_create" as const,
        path: "checks.md",
        base: null,
        body: "Record verification per release.",
        rationale: "Require a documented release check.",
        sourceHandles: [handle],
      };
      const { proof } = await previewProjectAgentChange(db, owner, change);
      const key = randomUUID();
      const confirm = () =>
        confirmProjectAgentChange(db, owner, key, { intent: change, proof });
      const { receipt: proposal } = await confirm();
      const auditor = await seedActiveUser(database.db, { role: "admin" });
      const review = () =>
        db.transaction((tx) => lockVaultReview(tx, proposal.id, auditor));
      const inbox = () =>
        listProposalReviews(db, auditor, {
          kind: "vault",
          projectId: actor.projectId,
          limit: 10,
        });

      expect((await inbox()).items.map((item) => item.id)).toContain(
        proposal.id,
      );

      const approvedBase = await review();

      expect(approvedBase.proposal.state).toBe("pending");
      const open = () =>
        openConversationStream(
          db,
          owner,
          new Request("https://example.test/events"),
        );
      const stream = await open();
      const reader = stream.body!.getReader();

      resources.defer(async () => {
        await reader.cancel();
      });
      expect(new TextDecoder().decode((await reader.read()).value)).toContain(
        "conversation.reset",
      );
      await pool.query(
        'UPDATE runs SET knowledge_access=\'{"schemaVersion":1,"state":"unknown","generation":1,"restrictions":[]}\' WHERE id=$1',
        [pairs[2].runId],
      );
      expect(await reader.read()).toEqual({ done: true, value: undefined });
      await expect(open()).rejects.toMatchObject(hidden);
      await expect(detail()).rejects.toMatchObject(hidden);
      await expect(
        readTurnSource(db, { ...owner, handle }),
      ).rejects.toMatchObject(hidden);
      expect(
        await searchConversations(db, actor, { limit: 10, archive: "all" }),
      ).toEqual({ items: [], nextCursor: null, limitation: null });
      await expect(
        previewConversation(db, actor, intent),
      ).rejects.toMatchObject(hidden);
      await expect(
        previewProjectAgentChange(db, owner, change),
      ).rejects.toMatchObject(hidden);
      await expect(confirm()).rejects.toMatchObject(hidden);
      const invisible = { details: { reason: "agent_memory_unavailable" } };

      await expect(review()).rejects.toMatchObject(invisible);
      expect(await inbox()).toMatchObject({
        items: [],
        total: 0,
        nextCursor: null,
      });
      expect(await readProposalReviewCounter(db, auditor)).toMatchObject({
        reviews: 0,
      });
      await expect(
        getProposalReviewDetail(db, auditor, {
          kind: "vault",
          id: proposal.id,
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION" });
      await expect(
        decideVaultProposal(db, {
          proposalId: proposal.id,
          userId: auditor,
          expectedVersion: approvedBase.proposal.version,
          decision: "accept",
          requestKey: randomUUID(),
        }),
      ).rejects.toMatchObject(invisible);
      expect(
        (await pool.query("SELECT state FROM agent_memory_proposals")).rows,
      ).toEqual([{ state: "pending" }]);
      expect(
        (await pool.query("SELECT id FROM agent_memory_notes")).rows,
      ).toEqual([]);
      const fresh = await previewConversation(
        db,
        actor,
        question({ ...intent.scope, pairs: pairs.slice(0, 2) }),
      );

      expect(fresh.selectionDigest).not.toBe(preview.selectionDigest);
    },
  );
}, 120_000);
