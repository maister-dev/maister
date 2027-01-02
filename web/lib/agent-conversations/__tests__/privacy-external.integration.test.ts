import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import type { Db } from "@/lib/execution-host/db";
import type { LoggerOptions } from "pino";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

import { awaitTokenAuditWrites } from "@/test-support/token-audit-quiescence";
import { GET as readArtifacts } from "@/app/api/v1/ext/runs/[runId]/artifacts/route";
import { POST as reportGate } from "@/app/api/v1/ext/runs/[runId]/gates/[gateId]/report/route";
import { GET as readRun } from "@/app/api/v1/ext/runs/[runId]/route";
import { issueAgentRunToken } from "@/lib/agents/tokens";
import { runs } from "@/lib/db/schema";
import {
  mintAssignment,
  releaseAssignmentForRun,
} from "@/lib/execution-host/assignments";
import { listAgentIncidentGroups } from "@/lib/runs/agent-incident-projection";
import { applyAgentTerminalIncidents } from "@/lib/runs/agent-incidents";
import { resolveActiveBoundRun } from "@/lib/runs/bound-run";
import { reconcileTerminalCostRollups } from "@/lib/runs/cost-reconcile-sweep";
import { listExternalArtifacts } from "@/lib/runs/external-artifacts";
import {
  getRunChangeSummary,
  loadRunChangeSummaryAccess,
} from "@/lib/runs/change-summary";
import {
  queryRunTokens,
  queryRunTreeTokensByKind,
  queryTokensSpentSince,
} from "@/lib/runs/cost-rollups";
import {
  authorizePeekRun,
  peekPath,
  peekSummaries,
} from "@/lib/runs/peek-read-model";
import { loadRunPublicResult } from "@/lib/runs/run-result-dto";
import { getRunDTO } from "@/lib/services/runs/run-dto";
import { issueToken } from "@/lib/tokens/issue";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import {
  commitConversationWrite,
  conversationFixture,
  writePair,
} from "@/test-support/project-agent-conversation";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

let database: StartedPostgresTestDb;
const logs = vi.hoisted((): string[] => []);

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
vi.mock("pino", async (original) => {
  const pino = await original<typeof import("pino")>();

  return {
    ...pino,
    default: (options: LoggerOptions) =>
      pino.default(
        { ...options, level: "debug" },
        { write: (entry) => logs.push(entry) },
      ),
  };
});

function request(secret: string, runId: string, suffix = ""): NextRequest {
  return new NextRequest(`http://localhost/api/v1/ext/runs/${runId}${suffix}`, {
    headers: {
      authorization: `Bearer ${secret}`,
      "x-maister-mcp-profile": "personal-assistant",
    },
  });
}

async function responseOf(
  response: Promise<Response>,
): Promise<{ status: number; body: string }> {
  const result = await response;
  return { status: result.status, body: await result.text() };
}

it("IT-EDGE-PAC-01 keeps private executions out of shared peek, DTO, external MCP and project cost summaries", async () => {
  await withSelectedHostCase(
    "private_external",
    async ({ database: pg, root, resources }) => {
      database = pg;
      resources.defer(awaitTokenAuditWrites);
      const { db, pool } = database;
      const pair = await conversationFixture(database, root);
      const { userId, projectId, agentId, runId } = pair;
      const shared = randomUUID();

      await pool.query(
        `INSERT INTO runs
      (id,project_id,agent_id,run_kind,agent_kind,agent_workspace,flow_version,status,started_at,
       source_agent_id,agent_link_id,isolation_capture_version,isolation_decisions,
       launched_at,activity_sort_at,activity_timestamp_provenance,agent_activity_snapshot)
      VALUES ($1,$2,$3,'agent','code_delivery','none','agent','Running',now(),$3,$4,1,$5,now(),now(),'launch',$6)`,
        [shared, projectId, agentId, pair.linkId, pair.capture, pair.snapshot],
      );
      const actor = await issueAgentRunToken({
        db,
        runId: shared,
        projectId,
        agentId,
      });
      const personal = await issueToken(
        {
          tokenKind: "user",
          projectId: null,
          ownerUserId: userId,
          name: "personal",
          scopes: ["runs:read", "runs:artifacts:read"],
        },
        db,
      );
      const service = await issueToken(
        { projectId, name: "gate", scopes: ["gates:report"] },
        db,
      );
      const gateId = randomUUID();
      const routes = {
        personal: (id: string) =>
          readRun(request(personal.secret, id), {
            params: Promise.resolve({ runId: id }),
          }),
        artifacts: (id: string) =>
          readArtifacts(request(personal.secret, id, "/artifacts"), {
            params: Promise.resolve({ runId: id }),
          }),
        agent: (id: string) =>
          readRun(
            new NextRequest(`http://localhost/api/v1/ext/runs/${id}`, {
              headers: { authorization: `Bearer ${actor.secret}` },
            }),
            { params: Promise.resolve({ runId: id }) },
          ),
        gate: (id: string) =>
          reportGate(
            new NextRequest(
              `http://localhost/api/v1/ext/runs/${id}/gates/${gateId}/report`,
              {
                method: "POST",
                body: JSON.stringify({ status: "invalid" }),
                headers: {
                  authorization: `Bearer ${service.secret}`,
                  "content-type": "application/json",
                  "idempotency-key": randomUUID(),
                },
              },
            ),
            { params: Promise.resolve({ runId: id, gateId }) },
          ),
      };

      const started = new Date(0);
      const sharedCost = () =>
        queryTokensSpentSince([projectId], started, { client: db });
      const incidents = () => listAgentIncidentGroups(db, userId, [projectId]);
      const incidentDb: Db = db;
      const terminal = (id: string) =>
        incidentDb.transaction(async (tx) => {
          const [run] = await tx.select().from(runs).where(eq(runs.id, id));

          return applyAgentTerminalIncidents(tx, {
            run,
            status: "Failed",
            endedAt: new Date(),
            transitionId: randomUUID(),
            reason: "agent_prompt_dispatch_failed",
            terminal: null,
            reported: null,
          });
        });

      await pool.query(
        "INSERT INTO run_cost_rollups(run_id,input_tokens) VALUES ($1,42)",
        [shared],
      );
      const before = await sharedCost();

      expect(before).toBe(42);
      expect(await terminal(shared)).toHaveLength(1);
      const visibleIncidents = await incidents();

      expect(visibleIncidents).toMatchObject([
        {
          title: pair.snapshot.displayName,
          failedRunCount: 1,
          representativeRunId: shared,
        },
      ]);
      expect((await routes.personal(shared)).status).toBe(200);
      expect((await routes.artifacts(shared)).status).toBe(200);
      expect((await routes.gate(shared)).status).toBe(422);
      const { user } = await authorizePeekRun(userId, shared, db);
      const missing = randomUUID();

      await commitConversationWrite(database, async (client) => {
        await writePair(client, {
          ...pair,
          snapshot: { ...pair.snapshot, displayName: "private sentinel" },
        });
        await client.query(
          "UPDATE runs SET status='Running',started_at=now() WHERE id=$1",
          [runId],
        );
        await client.query(
          "UPDATE project_agent_conversation_turns SET disposition='running',exec_deadline_at=now()+interval '5 minutes' WHERE run_id=$1",
          [runId],
        );
        await client.query(
          "INSERT INTO run_cost_rollups(run_id,input_tokens) VALUES ($1,9876)",
          [runId],
        );
        await client.query(
          `INSERT INTO artifact_instances(id,run_id,kind,producer,visibility,validity,locator)
        VALUES ($1,$2,'plan','runner','shared','current',$3)`,
          [randomUUID(), runId, { kind: "inline", text: "private sentinel" }],
        );
        // A stray ledger row must not turn a private execution into a shared result.
        await client.query(
          `INSERT INTO run_results
        (id,run_id,revision,validity,schema_ref,schema_sha256,schema_version,
         producer_kind,producer_ref,value,value_bytes,engine_version)
        VALUES ($1,$2,1,'valid','maister:agent_task@'||repeat('a',64),repeat('a',64),
         1,'agent_session',$3,'{"private":"sentinel"}',22,'3.19.0')`,
          [randomUUID(), runId, randomUUID()],
        );
      });
      const { id: hostId } = await seedLocalHost(db);
      const assignment = await incidentDb.transaction((tx) =>
        mintAssignment(tx, { runId, hostId, reason: "launch" }),
      );
      expect.soft(await terminal(runId)).toEqual([]);
      expect.soft(await incidents()).toEqual(visibleIncidents);
      expect
        .soft(await resolveActiveBoundRun(db, runId, projectId))
        .toEqual(await resolveActiveBoundRun(db, missing, projectId));
      expect.soft(await sharedCost()).toBe(before);
      expect
        .soft(
          await queryTokensSpentSince([projectId], started, {
            client: db,
            viewerUserId: userId,
          }),
        )
        .toBe(before);
      expect(await queryRunTokens(runId, { client: db })).toBe(9876);
      expect
        .soft(await queryRunTreeTokensByKind(runId, { client: db }))
        .toMatchObject({ runCount: 0, totalTokens: 0 });
      expect.soft(await getRunDTO(runId, projectId, db)).toBeNull();
      expect
        .soft(await listExternalArtifacts(db, runId, new URLSearchParams()))
        .toEqual({ items: [], nextCursor: null });
      expect.soft(await loadRunChangeSummaryAccess(runId, userId)).toBeNull();
      expect.soft(await loadRunPublicResult(db, runId)).toBeNull();
      const hidden = {
        code: "PRECONDITION",
        details: { reason: "run_unavailable" },
      };

      await expect
        .soft(authorizePeekRun(userId, runId, db))
        .rejects.toMatchObject(hidden);
      await expect
        .soft(peekPath(userId, runId, runId))
        .rejects.toMatchObject(hidden);
      await expect
        .soft(peekSummaries(user, [shared, runId]))
        .rejects.toMatchObject(hidden);
      for (const [surface, read] of Object.entries(routes)) {
        const absent = await responseOf(read(missing));

        expect.soft(absent.status, surface).toBe(404);
        expect.soft(await responseOf(read(runId)), surface).toEqual(absent);
      }
      await expect(
        getRunChangeSummary({ runId, scope: "run" }),
      ).resolves.toBeNull();
      expect(await getRunDTO(shared, projectId, db)).toMatchObject({
        id: shared,
        status: "Running",
      });
      expect(await peekSummaries(user, [shared])).toMatchObject([
        { runId: shared },
      ]);
      await commitConversationWrite(database, async (client) => {
        await client.query(
          "UPDATE runs SET status='Failed',ended_at=now() WHERE id=$1",
          [runId],
        );
        await client.query(
          "UPDATE project_agent_conversation_turns SET disposition='failed',settled_at=now() WHERE run_id=$1",
          [runId],
        );
      });
      await incidentDb.transaction((tx) =>
        releaseAssignmentForRun(tx, runId, "failed"),
      );
      expect(
        await reconcileTerminalCostRollups({
          client: db,
          reconcile: async (id) => {
            throw new Error(`private sentinel for ${id}`);
          },
        }),
      ).toEqual({ candidates: 1, reconciled: 0 });
      await awaitTokenAuditWrites();
      expect(logs.join("")).toContain("cost-reconcile-sweep skipped run");
      expect(logs.join("")).toContain("assignment-minted");
      expect(logs.join("")).toContain("assignment-released");
      expect(
        logs.some(
          (entry) =>
            entry.includes(runId) ||
            entry.includes(assignment.id) ||
            entry.includes("private sentinel"),
        ),
      ).toBe(false);
    },
  );
}, 180_000);
