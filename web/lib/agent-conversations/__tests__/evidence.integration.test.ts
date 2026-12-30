import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { expect, it } from "vitest";

import { validateAnswer } from "../answer";
import { readTurnSource } from "../citations";
import {
  privateSessionFixture,
  commitConversationWrite,
  writePair,
} from "@/test-support/project-agent-conversation";
import { expectWebApiContract } from "@/test-support/web-api-contract";

import {
  assembleCompletedEvidence,
  rehydrateCompletedEvidence,
} from "../evidence";
import { packEvidence } from "../packet";

import { tasks } from "@/lib/db/schema";
import { recordTaskTargetActivity } from "@/lib/social/activity";
import { seedCompletedAgentAttempt } from "@/test-support/agent-completion";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

const hidden = { details: { reason: "conversation_resource_not_found" } };

it("IT-PAE-01 retains the original attempt, input and acceptance after reassignment, upgrade and cleanup", async () => {
  await withSelectedHostCase("private_evidence", async ({ database }) => {
    const anchor = await seedCompletedAgentAttempt(database);
    const {
      projectId,
      taskId,
      runId,
      agentId,
      agentLinkId,
      worktreeLinkId,
      userId,
    } = anchor;
    const { db, pool } = database;
    const packageName = agentId.split(":")[0];
    await pool.query(
      `INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status)
        SELECT id,'local',$1,version,revision,'{}','fixture','/absent/'||id,'Installed','trusted'
        FROM (VALUES ('pkg-1','v1.0.0','first'),('pkg-2','v2.0.0','second')) AS versioned(id,version,revision)`,
      [packageName],
    );
    await pool.query(
      "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,'pkg-1',$3)",
      [randomUUID(), projectId, packageName],
    );
    const initial = await assembleCompletedEvidence(db, anchor);

    await db.transaction(async (tx) => {
      await tx
        .update(tasks)
        .set({ status: "InFlight", revision: 3 })
        .where(eq(tasks.id, taskId));
      await tx
        .update(tasks)
        .set({
          assignedAgentLinkId: worktreeLinkId,
          targetRevision: 2,
          revision: 4,
        })
        .where(eq(tasks.id, taskId));
      await recordTaskTargetActivity(tx, {
        taskId,
        projectId,
        actor: { type: "user", id: userId },
        payload: {
          previousTarget: { kind: "agent", attachmentId: agentLinkId },
          nextTarget: { kind: "agent", attachmentId: worktreeLinkId },
          previousTargetRevision: 1,
          nextTargetRevision: 2,
        },
      });
    });
    await pool.query(
      "UPDATE agent_project_links SET prompt_override='New persona',link_revision=link_revision+1 WHERE id=$1",
      [agentLinkId],
    );
    await pool.query("UPDATE agents SET version_label='v2.0.0' WHERE id=$1", [
      agentId,
    ]);
    expect(
      (
        await pool.query(
          "UPDATE project_package_attachments SET package_install_id='pkg-2' WHERE project_id=$1 AND package_install_id='pkg-1'",
          [projectId],
        )
      ).rowCount,
    ).toBe(1);
    await pool.query(
      "UPDATE tasks SET title='Current title',prompt='New instructions',revision=revision+1 WHERE id=$1",
      [taskId],
    );

    const packet = await assembleCompletedEvidence(db, anchor);
    expect(packet.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "task",
          excerpt: expect.stringContaining("Write findings"),
        }),
        expect.objectContaining({
          kind: "instructions",
          excerpt: "Original persona",
        }),
        expect.objectContaining({
          kind: "configuration",
          excerpt: expect.stringContaining("v1.0.0"),
        }),
        expect.objectContaining({
          kind: "result",
          revision: "1",
          excerpt: expect.stringContaining("Retained findings"),
        }),
        expect.objectContaining({
          kind: "delivery",
          author: userId,
          excerpt: expect.stringContaining("non_code_acceptance"),
        }),
      ]),
    );
    expect(packet.manifest).toEqual(initial.manifest);
    expect(
      await rehydrateCompletedEvidence(db, anchor, initial.manifest),
    ).toEqual(initial);
    expect(JSON.stringify(packet)).not.toMatch(
      /New persona|Current title|New instructions|v2\.0\.0|\/tmp\//,
    );
    expect(JSON.stringify(packet.manifest)).not.toMatch(
      /Original persona|Retained findings/,
    );

    const other = await seedCompletedAgentAttempt(database);
    for (const invalid of [
      { taskId: other.taskId },
      { runId: other.runId },
      { projectId: other.projectId },
      { agentId: anchor.worktreeAgentId },
      { agentLinkId: worktreeLinkId },
      { userId: other.userId },
    ]) {
      await expect(
        assembleCompletedEvidence(db, { ...anchor, ...invalid }),
      ).rejects.toMatchObject(hidden);
    }
    const closure = await pool.query(
      "DELETE FROM task_activity WHERE task_id=$1 AND event_kind='task_completed' RETURNING id",
      [taskId],
    );
    expect(closure.rowCount).toBe(1);
    await expect(assembleCompletedEvidence(db, anchor)).rejects.toMatchObject(
      hidden,
    );
    await pool.query(
      `INSERT INTO task_activity(id,project_id,task_id,event_kind,actor_type,payload)
      VALUES($1,$2,$3,'task_completed','system',jsonb_build_object('runId',$4::text,'cause','pr_merged'))`,
      [randomUUID(), projectId, taskId, runId],
    );
    const unattributed = await assembleCompletedEvidence(db, anchor);
    expect(
      unattributed.sources.find((s) => s.kind === "delivery"),
    ).toMatchObject({ author: null });
    await expect(
      rehydrateCompletedEvidence(db, anchor, initial.manifest),
    ).rejects.toMatchObject(hidden);
    await pool.query(
      "DELETE FROM project_members WHERE user_id=$1 AND project_id=$2",
      [userId, projectId],
    );
    await expect(
      rehydrateCompletedEvidence(db, anchor, unattributed.manifest),
    ).rejects.toMatchObject(hidden);
  });
}, 120_000);

it("IT-PAE-01 budgets the whole packet before dispatch and marks Unicode-safe excerpt clipping", () => {
  const anchor = { taskId: "task", runId: "run" };
  const item = {
    sourceId: "ref",
    kind: "review" as const,
    revision: "1",
    recordedAt: null,
    provenance: "review",
    label: "review",
    excerpt: "🧪".repeat(2001),
  };
  const packet = packEvidence(anchor, [item], []);
  expect(packet.sources[0]).toMatchObject({
    excerpt: "🧪".repeat(2000),
    truncated: true,
  });
  expect(() =>
    packEvidence(
      anchor,
      Array.from({ length: 7 }, (_, n) => ({ ...item, sourceId: String(n) })),
      [],
    ),
  ).toThrow(
    expect.objectContaining({ details: { reason: "context_budget_exceeded" } }),
  );
});

it("IT-PAE-02 binds claims to the exact public span, conceals all sources after an uncited dependency changes", async () => {
  await withSelectedHostCase("private_citations", async ({ database }) => {
    const { db, pool } = database;
    const anchor = await seedCompletedAgentAttempt(database);
    const { projectId, userId, agentId, taskId, runId } = anchor;
    const equipment = await privateSessionFixture(database, {
      ...anchor,
      snapshot: {
        version: 1,
        agentId,
        packageName: agentId.split(":")[0],
        packageInstallId: "pkg-1",
        definitionSha256: "b".repeat(64),
        displayName: "Designer",
        packageVersion: "v1.0.0",
        packageRevision: null,
      },
    });
    const hitlId = randomUUID();
    const reason = "This must support old clients.";
    const question = "Allow compatibility?";
    await pool.query(
      `INSERT INTO hitl_requests
      (id,run_id,step_id,kind,prompt,schema,response,answer_attribution,responded_at,additional_note,review_tip_sha)
      VALUES ($1,$2,'review','form',$3,'{}','"yes"',$4,now(),$5,$6)`,
      [
        hitlId,
        runId,
        question,
        { version: 1, answeredVia: "session", ownerUserId: userId },
        reason,
        "9".repeat(40),
      ],
    );
    const { sources, manifest } = await assembleCompletedEvidence(db, anchor);
    const scope = { kind: "completed_attempt" as const, taskId, runId };
    const decision = sources.find((s) => s.kind === "human_answer");
    const result = sources.find((s) => s.kind === "result");
    if (!decision || !result)
      throw new Error("Expected recorded answer and retained result");
    const citations = [{ handle: decision.handle, span: null }];
    const valid = {
      version: 1,
      facts: [
        {
          text: "Retained findings",
          citations: [{ handle: result.handle, span: null }],
        },
      ],
      rationale: [{ text: reason, citations }],
      interpretations: [
        { text: "Compatibility may explain the extra branch.", citations },
      ],
      missingEvidence: ["No deployment evidence."],
      suggestions: [],
      generalAdvice: null,
      clarification: null,
    };
    const validate = (changes: Record<string, unknown>) =>
      validateAnswer(JSON.stringify({ ...valid, ...changes }), scope, sources);
    expect(validate({})).toEqual({ disposition: "answered", answer: valid });
    expectWebApiContract("ProjectAgentConversationAnswerV1", valid);
    for (const change of [
      { rationale: [{ text: question, citations }] },
      { facts: [{ text: "Deployed successfully.", citations }] },
      {
        interpretations: [{ text: "Read https://invalid.example", citations }],
      },
      { facts: [{ text: reason, citations: [{ handle: "E99", span: null }] }] },
      { reasoning: "private thought", toolInput: { body: "private payload" } },
    ])
      expect(validate(change), JSON.stringify(change)).toEqual({
        disposition: "invalid_answer",
      });

    const { conversationId, runId: turnId } = equipment;
    await commitConversationWrite(database, (client) =>
      writePair(client, equipment, {
        envelope: {
          version: 1,
          kind: "new",
          question: "Why?",
          scope,
          references: [],
        },
        manifest,
      }),
    );
    const request = {
      projectId,
      userId,
      agentId,
      conversationId,
      turnId,
      handle: result.handle,
    };
    const source = await readTurnSource(db, request);
    expectWebApiContract("ProjectAgentConversationSource", source);
    expect(source).toMatchObject({
      kind: "result",
      revision: "1",
      runId,
      taskId,
      sha256: result.sha256,
    });
    expect(source).not.toHaveProperty("sourceId");
    for (const change of [
      { userId: randomUUID() },
      { turnId: runId },
      { handle: "E24" },
      { conversationId: randomUUID() },
    ]) {
      await expect(
        readTurnSource(db, { ...request, ...change }),
      ).rejects.toMatchObject(hidden);
    }
    await pool.query("DELETE FROM hitl_requests WHERE id=$1", [hitlId]);
    await expect(readTurnSource(db, request)).rejects.toMatchObject(hidden);
  });
}, 120_000);
