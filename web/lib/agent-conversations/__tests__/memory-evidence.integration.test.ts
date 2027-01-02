import type { EvidenceWitness } from "../inputs";
import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { expect, it, vi, onTestFinished } from "vitest";

import {
  parseAgentMemoryMutation,
  parseAgentMemoryView,
} from "@/lib/agent-memory-vault/commands";
import { stageProjectAgentMemory } from "@/lib/agent-memory-vault/injection";
import { agentMemoryVaultLimits } from "@/lib/agent-memory-vault/limits";
import { MEMORY_INDEX } from "@/lib/agent-memory-vault/paths";
import { prepareHumanProjectVault } from "@/lib/agent-memory-vault/project-access";
import { redactMemoryRevision } from "@/lib/agent-memory-vault/redaction";
import { applyVaultMutation } from "@/lib/agent-memory-vault/store";
import {
  memoryReplySigner,
  recordMemoryConsultation,
} from "@/lib/agent-memory-vault/consultation";
import { viewAgentMemory } from "@/lib/agent-memory-vault/view";
import { searchMemory } from "@/lib/agent-memory-vault/search";
import { decideVaultProposal } from "@/lib/agent-memory-vault/review";
import { recordArtifact } from "@/lib/flows/graph/artifact-store";
import {
  retainMemoryDispatch,
  seedMemoryPrompt,
} from "@/test-support/agent-memory-consultation";
import { mintAssignment } from "@/lib/execution-host/assignments";
import {
  seedAcceptedReport,
  seedCompletedAgentAttempt,
} from "@/test-support/agent-completion";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import { seedActiveUser } from "@/test-support/librarian-seed";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

import {
  assembleCompletedEvidence,
  rehydrateCompletedEvidence,
} from "../evidence";
import { sourceSummary } from "../receipts";
import { reviewLessonUse } from "../lesson-verification";
import { memoryEvidence } from "../memory-evidence";
import { modelEvidence, packEvidence } from "../packet";

it("retains the exact dispatched index and path only while both principals can read them", async () => {
  await withSelectedHostCase("memory_evidence", async ({ database }) => {
    const { db, pool } = database;
    const anchor = await seedCompletedAgentAttempt(database);
    const { agentId, projectId, agentLinkId, runId, taskId, userId } = anchor;
    const admin = await seedActiveUser(db, { role: "admin" });
    const read = (selected?: readonly EvidenceWitness[]) =>
      memoryEvidence(db, anchor, selected);

    await pool.query("INSERT INTO agent_memory_cutover(generation) VALUES (1)");
    await pool.query(
      "UPDATE agent_project_links SET memory_enabled=true WHERE id=$1",
      [agentLinkId],
    );
    expect(await read()).toEqual([]);
    expect(
      (await pool.query("SELECT id FROM agent_memory_vaults")).rowCount,
    ).toBe(0);
    const prepare = prepareHumanProjectVault({
      userId: admin,
      agentId,
      slug: anchor.primary.slug,
      action: "editSettings",
    });

    async function write(change: Record<string, unknown>) {
      const result = await applyVaultMutation(
        db,
        parseAgentMemoryMutation({ ...change, requestKey: randomUUID() }),
        prepare,
        agentMemoryVaultLimits(),
      );

      if (result.status !== "applied")
        throw new Error("Expected committed memory");

      return result.affected[0]!;
    }
    const create = (path: string, file_text: string) =>
      write({
        command: "create",
        path,
        file_text,
        ifHash: null,
        ifRevisionId: null,
      });
    const index = await create(MEMORY_INDEX, "Use staged deployment");
    const path = await create(
      "/memories/notes/release.md",
      "Body omitted from dispatch",
    );
    const { id: hostId } = await seedLocalHost(db);
    const writer: Db = db;
    const assignment = await writer.transaction((tx) =>
      mintAssignment(tx, { runId, hostId, reason: "launch" }),
    );
    const staged = await stageProjectAgentMemory(
      db,
      { runId, agentId, projectId, sessionKey: assignment.id },
      false,
    );

    if (staged.mode !== "vault" || !staged.text)
      throw new Error("Expected a staged memory manifest");
    expect(await read()).toEqual([]);
    vi.stubEnv("AUTH_SECRET", randomUUID());
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const owner = await seedMemoryPrompt(
      database,
      runId,
      hostId,
      assignment.id,
      staged.text,
    );
    const sign = await memoryReplySigner(writer, runId);
    const search = await searchMemory(
      writer,
      { q: "deployment", mode: "lexical", limit: 5 },
      prepare,
    );
    const page = await viewAgentMemory(
      writer,
      parseAgentMemoryView({ command: "view", path: path.path }),
      prepare,
    );
    const searchEvent = await owner.event(
      1,
      "find",
      sign!("snippet", search),
      search,
    );
    const viewEvent = await owner.event(2, "read", sign!("note", page), page);
    const key = await retainMemoryDispatch(
      database,
      runId,
      assignment.id,
      owner,
      staged.text,
    );
    const edited = await write({
      command: "str_replace",
      path: MEMORY_INDEX,
      old_str: "staged",
      new_str: "immediate",
      ifRevisionId: index.revisionId,
      ifHash: index.hash,
    });
    const items = await read();

    expect(items).toMatchObject([
      {
        kind: "memory",
        sourceId: index.noteId,
        revision: index.revisionId,
        excerpt: "Use staged deployment",
        memoryEvidence: ["available", "injected"],
        restrictions: [
          {
            kind: "agent_vault_revision_v1",
            revisionId: index.revisionId,
            contentSha256: index.hash,
          },
        ],
      },
      {
        kind: "memory",
        sourceId: path.noteId,
        revision: path.revisionId,
        excerpt: path.path,
        memoryEvidence: ["available"],
      },
    ]);
    expect(JSON.stringify(items)).not.toMatch(
      /Body omitted|immediate|consulted|applied/,
    );
    const witness: EvidenceWitness = {
      kind: "memory",
      taskId,
      runId,
      sourceId: index.noteId,
      revision: index.revisionId,
      handle: "E1",
      sha256: null,
    };

    expect(await read([witness])).toEqual([items[0]]);
    expect(await read([{ ...witness, revision: edited.revisionId }])).toEqual(
      [],
    );
    expect(await read([{ ...witness, runId: randomUUID() }])).toEqual([]);
    expect(
      await memoryEvidence(db, {
        ...anchor,
        agentLinkId: anchor.worktreeLinkId,
      }),
    ).toEqual([]);
    await pool.query(
      "UPDATE run_messages SET prompt_dispatch_key='different' WHERE run_id=$1",
      [runId],
    );
    expect(await read([witness])).toEqual([]);
    await pool.query(
      "UPDATE run_messages SET prompt_dispatch_key=$2 WHERE run_id=$1",
      [runId, key],
    );
    await pool.query(
      "UPDATE agent_project_links SET memory_enabled=false WHERE id=$1",
      [agentLinkId],
    );
    expect(await read([witness])).toEqual([]);
    await pool.query(
      "UPDATE agent_project_links SET memory_enabled=true WHERE id=$1",
      [agentLinkId],
    );
    await pool.query(
      "UPDATE project_members SET role='viewer' WHERE user_id=$1",
      [userId],
    );
    expect(await read([witness])).toEqual([]);
    await pool.query(
      "UPDATE project_members SET role='member' WHERE user_id=$1",
      [userId],
    );
    expect(await read([witness])).toEqual([items[0]]);
    // Delivery may be projected after prompt settlement and a newer revision.
    expect(await recordMemoryConsultation(writer, searchEvent)).toBe(1);
    expect(await recordMemoryConsultation(writer, viewEvent)).toBe(1);
    const consulted = await read();

    expect(consulted).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceId: index.noteId,
          revision: index.revisionId,
          memoryEvidence: ["available", "injected"],
          label: "memory_search_hit",
          limitation: "snippet_only",
        }),
        expect.objectContaining({
          sourceId: path.noteId,
          revision: path.revisionId,
          excerpt: "Body omitted from dispatch",
          memoryEvidence: ["available", "consulted"],
          limitation: null,
        }),
      ]),
    );
    const snippet = consulted.find(
      (item) => item.limitation === "snippet_only",
    );
    if (!snippet) throw new Error("Missing recorded search hit");
    const legacy = packEvidence(
      anchor,
      [
        {
          ...snippet,
          label: "memory_consulted",
          memoryEvidence: ["available", "injected", "consulted"],
        },
      ],
      [],
    );
    const replay = packEvidence(
      anchor,
      await read(legacy.manifest.sources),
      [],
    );
    expect(replay.manifest).toEqual(legacy.manifest);
    expect(sourceSummary(replay.sources[0]).label).toBe("memory_search_hit");
    expect(modelEvidence(replay.sources[0]).memoryEvidence).toEqual([
      "available",
      "injected",
    ]);
    expect(await read([{ ...witness, revision: edited.revisionId }])).toEqual(
      [],
    );
    await pool.query(
      "UPDATE project_members SET role='viewer' WHERE user_id=$1",
      [userId],
    );
    expect(await read()).toEqual([]);
    await pool.query(
      "UPDATE project_members SET role='member' WHERE user_id=$1",
      [userId],
    );
    await redactMemoryRevision(db, admin, index.revisionId, {
      reason: "Withdraw old text",
      requestKey: randomUUID(),
    });
    expect(await read([witness])).toEqual([]);
    expect(await read()).toEqual(
      consulted.filter((item) => item.sourceId === path.noteId),
    );
  });
}, 120_000);

it("requires an independent current check of the same approved revision and accepted report before crediting application", async () => {
  vi.stubEnv("AUTH_SECRET", randomUUID());
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  await withSelectedHostCase("lesson_checks", async ({ database }) => {
    const db: Db = database.db;
    const anchor = await seedCompletedAgentAttempt(database);
    const { userId, agentId, projectId } = anchor;
    const slug = anchor.primary.slug;

    await database.pool.query(
      "INSERT INTO agent_memory_cutover(generation) VALUES (1)",
    );
    await database.pool.query(
      "UPDATE agent_project_links SET memory_enabled=true WHERE id=$1",
      [anchor.agentLinkId],
    );
    const admin = await seedActiveUser(database.db, { role: "admin" });
    const prepare = prepareHumanProjectVault({
      agentId,
      userId: admin,
      slug,
      action: "editSettings",
    });
    const pending = await applyVaultMutation(
      db,
      parseAgentMemoryMutation({
        command: "create",
        path: "/memories/deploy.md",
        file_text: "Check release signature.",
        ifRevisionId: null,
        ifHash: null,
        requestKey: randomUUID(),
      }),
      async (tx) => ({
        ...(await prepare(tx)),
        writeAdmission: "review_required",
      }),
      agentMemoryVaultLimits(),
    );

    if (pending.status !== "pending")
      throw new Error("Expected reviewed memory");
    await decideVaultProposal(db, {
      proposalId: pending.proposalId,
      userId: admin,
      decision: "accept",
      requestKey: randomUUID(),
      expectedVersion: 1,
    });
    const {
      rows: [approved],
    } = await database.pool.query<{
      revisionId: string;
      contentSha256: string;
      path: string;
    }>(
      `SELECT r.id AS "revisionId",r.content_sha256 AS "contentSha256",r.path
       FROM agent_memory_revisions r JOIN agent_memory_proposals p ON p.applied_operation_id=r.operation_id AND p.vault_id=r.vault_id
       WHERE p.id=$1 AND p.state='accepted'`,
      [pending.proposalId],
    );
    const { revisionId, contentSha256 } = approved;
    const fresh = await seedAcceptedReport(
      database,
      {
        projectId,
        slug,
        memberId: userId,
        runnerId: anchor.runnerId,
        reportAgentId: agentId,
        reportLinkId: anchor.agentLinkId,
      },
      2,
      `Applied vault revision ${revisionId} sha256:${contentSha256}.`,
    );
    const { runId, resultSha256 } = fresh;
    const { id: hostId } = await seedLocalHost(database.db);
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx, { runId, hostId, reason: "launch" }),
    );
    const session = await seedMemoryPrompt(
      database,
      runId,
      hostId,
      assignment.id,
    );
    const sign = await memoryReplySigner(db, runId);
    const reply = await viewAgentMemory(
      db,
      parseAgentMemoryView({ command: "view", path: approved.path }),
      prepareHumanProjectVault({
        agentId,
        userId,
        slug,
        action: "readRepoFiles",
      }),
    );
    const event = await session.event(1, "read", sign!("note", reply), reply);

    expect(await recordMemoryConsultation(db, event)).toBe(1);
    const request = { runId, revisionId, resultSha256 };
    const verify = (action: "review" | "confirm" | "withdraw") =>
      reviewLessonUse(db, fresh, { ...request, action });
    const hidden = { details: { reason: "conversation_resource_not_found" } };

    await expect(verify("review")).resolves.toEqual({
      state: "eligible",
      path: approved.path,
      text: "Check release signature.",
    });
    await expect(
      reviewLessonUse(
        db,
        { ...fresh, taskId: anchor.taskId },
        {
          ...request,
          action: "confirm",
        },
      ),
    ).rejects.toMatchObject(hidden);
    await expect(
      reviewLessonUse(db, fresh, {
        ...request,
        action: "confirm",
        resultSha256: anchor.resultSha256,
      }),
    ).rejects.toMatchObject({ details: { reason: "version_conflict" } });
    await database.pool.query(
      "UPDATE project_members SET role='viewer' WHERE user_id=$1 AND project_id=$2",
      [userId, projectId],
    );
    await expect(verify("confirm")).rejects.toMatchObject(hidden);
    await database.pool.query(
      "UPDATE project_members SET role='member' WHERE user_id=$1 AND project_id=$2",
      [userId, projectId],
    );
    const check = { status: "passed", revisionId, contentSha256, resultSha256 };
    const retain = (
      producer: "runner" | "gate" | "human",
      value: typeof check,
    ) =>
      recordArtifact(
        {
          id: randomUUID(),
          runId,
          nodeId: null,
          nodeAttemptId: null,
          kind: "test_report",
          producer,
          locator: { kind: "inline", text: JSON.stringify(value) },
        },
        db,
      );
    const read = async (digest: string | null) =>
      (
        await memoryEvidence(db, fresh, undefined, {
          resultRevision: 1,
          resultSha256: digest,
        })
      )[0]?.memoryEvidence;

    await retain("runner", check);
    await retain("gate", { ...check, status: "failed" });
    await retain("gate", { ...check, revisionId: randomUUID() });
    await retain("gate", { ...check, resultSha256: anchor.resultSha256 });
    expect(await read(resultSha256)).toEqual(["available", "consulted"]);
    const snapshot = async (selected?: readonly EvidenceWitness[]) =>
      packEvidence(
        fresh,
        await memoryEvidence(db, fresh, selected, {
          resultRevision: 1,
          resultSha256,
        }),
        [],
      );
    const consulted = await snapshot();
    await expect(
      Promise.all([verify("confirm"), verify("confirm")]),
    ).resolves.toMatchObject([{ state: "verified" }, { state: "verified" }]);
    const checks = await database.pool.query(
      "SELECT locator FROM artifact_instances WHERE run_id=$1 AND producer='human'",
      [runId],
    );

    expect(checks.rowCount).toBe(1);
    expect(JSON.parse(checks.rows[0].locator.text)).toEqual(check);
    expect(await snapshot(consulted.manifest.sources)).toEqual(consulted);
    expect(await read(null)).toEqual(["available", "consulted"]);
    expect(await read(anchor.resultSha256)).toEqual(["available", "consulted"]);
    expect(await read(resultSha256)).toEqual([
      "available",
      "consulted",
      "applied",
    ]);
    const retained = await assembleCompletedEvidence(db, fresh);
    expect(
      retained.sources.find((s) => s.revision === revisionId)?.memoryEvidence,
    ).toContain("applied");
    await expect(
      rehydrateCompletedEvidence(db, fresh, retained.manifest),
    ).resolves.toEqual(retained);
    await expect(verify("withdraw")).resolves.toMatchObject({
      state: "withdrawn",
    });
    await expect(verify("withdraw")).resolves.toMatchObject({
      state: "withdrawn",
    });
    await expect(verify("confirm")).rejects.toMatchObject({
      details: { reason: "version_conflict" },
    });
    await expect(
      rehydrateCompletedEvidence(db, fresh, retained.manifest),
    ).rejects.toMatchObject(hidden);
    expect(await read(resultSha256)).toEqual(["available", "consulted"]);
  });
}, 120_000);
