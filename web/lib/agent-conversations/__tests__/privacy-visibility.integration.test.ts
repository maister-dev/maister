import type { KnowledgeRecipient } from "@/lib/brain/knowledge-run-disclosure";
import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

import { DELETE as deleteRunner } from "@/app/api/admin/acp-runners/[runnerId]/route";
import * as authz from "@/lib/authz";
import * as dbClient from "@/lib/db/client";
import { getActivityFeed } from "@/lib/queries/activity";
import { listWorkspaceReconciliationFindings } from "@/lib/queries/workspace-reconciliation-findings";
import { seedWorkspace } from "@/test-support/execution-host-seed";

import { issueAgentRunToken } from "@/lib/agents/tokens";
import { resetBrainSchemaProbe } from "@/lib/brain/guard";
import {
  authorizeRunMemoryContextAccess,
  loadInjectedMemoryForViewer,
  loadRunInjectedMemoryForViewer,
  recordBrainSnapshotFeedback,
} from "@/lib/brain/injected-memory-read";
import {
  assertRunKnowledgeDisclosure,
  filterDisclosableRunIds,
  protectRunKnowledgeStream,
} from "@/lib/brain/knowledge-run-disclosure";
import {
  assertScratchRunVisibleForActor,
  runIdVisibleToViewerSql,
  scratchRunVisibleSql,
} from "@/lib/scratch-runs/visibility";
import { issueUserAccessToken } from "@/lib/tokens/issue";
import { runProjectResolver } from "@/lib/tokens/run-project";
import {
  addProjectMember,
  seedActiveUser,
} from "@/test-support/librarian-seed";
import { migrateTestDatabase } from "@/test-support/migrate-test-database";
import {
  commitConversationWrite,
  conversationFixture,
  writePair,
} from "@/test-support/project-agent-conversation";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

const missing = {
  code: "PRECONDITION",
  details: { reason: "run_unavailable" },
};
const unavailableSource = {
  code: "PRECONDITION",
  details: { reason: "knowledge_reference_unavailable" },
};

async function visibleRows(db: Db, viewer: string | null): Promise<string[]> {
  const { rows } = await db.execute<{
    id: string;
    referenced: boolean;
    direct: boolean;
  }>(sql`
    SELECT r.id, ${runIdVisibleToViewerSql(sql`r.id`, viewer)} AS referenced,
      ${scratchRunVisibleSql(viewer, { runs: "r", scratchRuns: "s" })} AS direct
    FROM runs r LEFT JOIN scratch_runs s ON s.run_id=r.id
    WHERE ${scratchRunVisibleSql(viewer, { runs: "r", scratchRuns: "s" })}
       OR ${runIdVisibleToViewerSql(sql`r.id`, viewer)}
    ORDER BY r.id`);
  expect(rows.every((row) => row.referenced && row.direct)).toBe(true);
  return rows.map((row) => row.id);
}

it("IT-EDGE-PAC-01 hides private Runs and their memory behind generic discovery, token, knowledge and snapshot readers", async () => {
  await withSelectedHostCase(
    "private_run_visibility",
    async ({ database, root, resources }) => {
      const { db, pool } = database;
      const fixture = await conversationFixture(database, root);
      const { runId, userId, projectId, agentId, capture } = fixture;
      const ordinary = randomUUID();
      const member = await seedActiveUser(db);
      const admin = await seedActiveUser(db, { role: "admin" });

      await addProjectMember(db, { projectId, userId: member, role: "member" });
      await pool.query(
        `INSERT INTO runs(id,project_id,agent_id,run_kind,status,flow_version,flow_revision,
      isolation_capture_version,isolation_decisions)
      VALUES ($1,$2,$3,'agent','Running','agent','manual',1,$4)`,
        [ordinary, projectId, agentId, capture],
      );
      const pat = await issueUserAccessToken(
        { ownerUserId: member, name: "Privacy reader" },
        db,
      );
      const agent = await issueAgentRunToken({
        projectId,
        agentId,
        runId: ordinary,
        db,
      });
      const viewers = [userId, member, admin];
      const recipients: readonly (KnowledgeRecipient | undefined)[] = [
        ...viewers.map((id) => ({ kind: "user" as const, userId: id })),
        { kind: "personal_read", userId: member, tokenId: pat.tokenId },
        { kind: "token", tokenId: agent.tokenId },
        undefined,
      ];
      const baseline = await visibleRows(db, member);

      expect(baseline).toEqual([ordinary]);
      expect(await runProjectResolver(ordinary)({ db })).toBe(projectId);
      const runnerId = fixture.runner.id;
      const dbAccess = vi.spyOn(dbClient, "getDb").mockReturnValue(db);
      resources.defer(() => dbAccess.mockRestore());
      const session = vi.spyOn(authz, "requireGlobalRole").mockResolvedValue({
        id: admin,
        role: "admin",
        accountStatus: "active",
        mustChangePassword: false,
      });
      resources.defer(() => session.mockRestore());

      const adminConflict = async (): Promise<unknown> => {
        const response = await deleteRunner(
          new NextRequest("http://localhost/api/admin/acp-runners/" + runnerId, {
            method: "DELETE",
            headers: { host: "localhost", origin: "http://localhost" },
          }),
          {
            params: Promise.resolve({ runnerId }),
          },
        );
        expect(response.status).toBe(409);
        return response.json();
      };
      const publicPin = await adminConflict();
      expect(publicPin).toMatchObject({
        code: "CONFLICT",
        message: expect.stringContaining("platformDefault"),
      });
      await commitConversationWrite(database, (client) =>
        writePair(client, fixture),
      );
      expect.soft(await adminConflict()).toEqual(publicPin);

      // Simulate stale operational rows, including one linked only by provenance.
      for (const [index, id] of [runId, ordinary].entries()) {
        await seedWorkspace(db, {
          runId: id,
          projectId,
          worktreePath: root + "/" + id,
          parentRepoPath: root,
        });
        await pool.query(
          `INSERT INTO workspace_reconciliation_findings(
        id,identity_fingerprint,candidate_kind,relative_path,provenance_run_id,project_id,run_id,state)
        VALUES ($1,$2,'row_missing_path',$2,$2,$3,$2,'observed')`,
          ["wrf_" + String(index).repeat(40), id, projectId],
        );
      }
      await pool.query(
        `INSERT INTO workspace_reconciliation_findings(
      id,identity_fingerprint,candidate_kind,relative_path,provenance_run_id,state)
      VALUES ('wrf_' || repeat('a',40),'orphan','rowless_managed',$1,$1,'observed')`,
        [runId],
      );
      const visible = await listWorkspaceReconciliationFindings({ limit: 1 });
      expect.soft(visible.findings.map((row) => row.runId)).toEqual([ordinary]);
      expect.soft(visible.nextCursor).toBeNull();
      expect
        .soft((await getActivityFeed(projectId)).map((event) => event.id))
        .toEqual(["run-" + ordinary]);

      for (const viewer of [...viewers, null]) {
        expect(await visibleRows(db, viewer)).toEqual(baseline);
        await assertScratchRunVisibleForActor(db, ordinary, viewer);
        await expect(
          assertScratchRunVisibleForActor(db, runId, viewer),
        ).rejects.toMatchObject(missing);
      }
      expect(await runProjectResolver(runId)({ db })).toBeNull();
      for (const recipient of recipients) {
        expect(
          await filterDisclosableRunIds(db, recipient, [runId, ordinary]),
        ).toEqual(new Set([ordinary]));
        await assertRunKnowledgeDisclosure(db, recipient, ordinary);
        await expect(
          assertRunKnowledgeDisclosure(db, recipient, runId),
        ).rejects.toMatchObject(unavailableSource);
      }
      const upstream = new ReadableStream<Uint8Array>();
      await expect(
        protectRunKnowledgeStream(
          db,
          { kind: "user", userId },
          runId,
          upstream,
        ),
      ).rejects.toMatchObject(unavailableSource);
      await expect(upstream.getReader().read()).resolves.toMatchObject({
        done: true,
      });

      await migrateTestDatabase(pool, {
        migrationsFolder: "./lib/db/brain-migrations",
        migrationsTable: "__drizzle_brain_migrations",
      });
      resources.defer(resetBrainSchemaProbe);
      await pool.query(
        `INSERT INTO brain_snapshots(id,project_id,run_id,surface,actor_type,
      actor_id,trigger,query,query_hash,retrieval_mode,returned_items,rendered_chars,scope_counts,ranker_version)
      SELECT 'snapshot-' || id,project_id,id,'agent','agent',agent_id,'ambient','context',
        repeat('a',64),'lexical-only','[]',0,'{"personal":0,"project":0,"company":0,"vault":0}','hybrid-rrf-v2'
      FROM runs WHERE id IN ($1,$2)`,
        [ordinary, runId],
      );
      await pool.query(
        `UPDATE runs SET agent_memory_hash=repeat('c',64),agent_memory_hash_format='legacy-file-v1' WHERE id=$1`,
        [runId],
      );

      for (const viewerId of viewers) {
        await authorizeRunMemoryContextAccess(db, viewerId, ordinary);
        await expect(
          authorizeRunMemoryContextAccess(db, viewerId, runId),
        ).rejects.toMatchObject(missing);
        await expect(
          loadRunInjectedMemoryForViewer(db, viewerId, runId),
        ).rejects.toMatchObject(missing);
        const blocks = await loadInjectedMemoryForViewer(db, viewerId, {
          kind: "snapshots",
          snapshotIds: [`snapshot-${ordinary}`, `snapshot-${runId}`],
        });
        expect(blocks.map((block) => block.snapshotId)).toEqual([
          `snapshot-${ordinary}`,
        ]);
      }
      await expect(
        recordBrainSnapshotFeedback(
          db,
          {
            id: userId,
            role: "admin",
            accountStatus: "active",
            mustChangePassword: false,
          },
          `snapshot-${runId}`,
          { action: "dismiss", itemKey: "private" },
        ),
      ).rejects.toMatchObject(unavailableSource);
    },
  );
}, 180_000);
