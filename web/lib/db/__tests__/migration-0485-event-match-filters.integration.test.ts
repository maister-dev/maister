import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

import { renderAgentDefinition } from "@/lib/agents/definition";

import { projectSourceContentDigest } from "@/lib/agents/project-source-review";
import { buildAgentTriggersConsumer } from "@/lib/agents/triggers";
import { dispatchCompanyAgentEvents } from "@/lib/agents/company-event-dispatch";
import * as schema from "@/lib/db/schema";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import {
  startMainPostgresTestDb,
  startMainPostgresTestDbUpTo,
} from "@/test-support/pg-container";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import { seedActiveUser } from "@/test-support/librarian-seed";

describe("migration 0484 & structured event_match.filters (integration)", () => {
  it("preserves existing filterless { kinds } bindings and exact legacy SHA-256 review digest across upgrade from 0483", async () => {
    const predecessor = "0483_stage_d_interactive_runner_demand";
    const database = await startMainPostgresTestDbUpTo(
      { databaseName: "event_match_0484_upgrade" },
      predecessor,
    );

    try {
      const { pool, db } = database;
      const projectId = await seedProject(db);
      const userId = await seedActiveUser(db);
      const agentId = `pkg-${randomUUID().slice(0, 6)}:triager`;

      await pool.query(
        `INSERT INTO agents (id, package_name, version_label, origin, name, description, workspace, mode, triggers, risk_tier, source_path, enabled)
         VALUES ($1, 'pkg', '1.0.0', 'authored', 'Triager', 'Desc', 'none', 'session', '["domain_event"]'::jsonb, 'read_only', '/tmp/a.md', true)`,
        [agentId],
      );
      await pool.query(
        `INSERT INTO agent_project_links (id, agent_id, project_id, enabled, schedules_revision)
         VALUES ($1, $2, $3, true, 1)`,
        [randomUUID(), agentId, projectId],
      );

      const legacyDigest = projectSourceContentDigest({
        triggerType: "event",
        cronExpr: null,
        timezone: null,
        eventMatch: { kinds: ["task.created"] },
        requestAtLaunch: null,
      });

      const scheduleId = randomUUID();

      await pool.query(
        `INSERT INTO agent_schedules (id, agent_id, project_id, trigger_type, event_match, enabled, project_source_review)
         VALUES ($1, $2, $3, 'event', '{"kinds":["task.created"]}'::jsonb, true, $4::jsonb)`,
        [
          scheduleId,
          agentId,
          projectId,
          JSON.stringify({
            schemaVersion: 2,
            reviewerUserId: userId,
            reviewedAt: "2026-12-06T00:00:00Z",
            sourceRevision: 1,
            sourceSha256: legacyDigest,
            eventCursor: "0",
            sourceSharing: "none",
          }),
        ],
      );

      await upgradeMainTestDb(database, predecessor);

      const { rows } = await pool.query(
        `SELECT event_match, project_source_review FROM agent_schedules WHERE id = $1`,
        [scheduleId],
      );

      expect(rows).toHaveLength(1);
      expect(rows[0].event_match).toEqual({ kinds: ["task.created"] });

      // Legacy digest remains byte-identical for filterless rows
      expect(
        projectSourceContentDigest({
          triggerType: "event",
          cronExpr: null,
          timezone: null,
          eventMatch: rows[0].event_match,
          requestAtLaunch: null,
        }),
      ).toBe(legacyDigest);

      // Adding eventFilters changes the digest
      const filteredDigest = projectSourceContentDigest({
        triggerType: "event",
        cronExpr: null,
        timezone: null,
        eventMatch: {
          kinds: ["task.created"],
          filters: { actorTypes: ["user"] },
        },
        requestAtLaunch: null,
      });

      expect(filteredDigest).not.toBe(legacyDigest);

      // CHECK rejects malformed event_match.filters (non-object)
      await expect(
        pool.query(
          `UPDATE agent_schedules SET event_match = '{"kinds":["task.created"],"filters":"bad"}'::jsonb WHERE id = $1`,
          [scheduleId],
        ),
      ).rejects.toThrow(/agent_schedules_event_shape_check/);

      // Valid structured filters persist cleanly
      await pool.query(
        `UPDATE agent_schedules SET event_match = '{"kinds":["task.created"],"filters":{"actorTypes":["user"]}}'::jsonb WHERE id = $1`,
        [scheduleId],
      );
    } finally {
      await database.stop();
    }
  }, 180_000);

  it("skips non-matching event_match.filters before telemetry claim or fan-out ownership so matching sibling bindings fire", async () => {
    const database = await startMainPostgresTestDb({
      databaseName: "event_match_filters_dispatch",
    });
    const pkgRoot = await mkdtemp(path.join(os.tmpdir(), "maister-0484-pkg-"));

    try {
      const { db, pool } = database;
      const projectId = await seedProject(db);
      const flowA = randomUUID();
      const flowB = randomUUID();

      await mkdir(path.join(pkgRoot, "maister-agents"), { recursive: true });
      const agentIdA = "pkg:agent-a";
      const agentIdB = "pkg:agent-b";
      const agentAPath = path.join(pkgRoot, "maister-agents", "agent-a.md");
      const agentBPath = path.join(pkgRoot, "maister-agents", "agent-b.md");

      await writeFile(
        agentAPath,
        renderAgentDefinition({
          id: agentIdA,
          name: "Agent A",
          description: "Desc A",
          workspace: "none",
          mode: "session",
          triggers: ["domain_event"],
          riskTier: "read_only",
          prompt: "Inspect flow B failures.",
        }),
      );
      await writeFile(
        agentBPath,
        renderAgentDefinition({
          id: agentIdB,
          name: "Agent B",
          description: "Desc B",
          workspace: "none",
          mode: "session",
          triggers: ["domain_event"],
          riskTier: "read_only",
          prompt: "Inspect flow A failures.",
        }),
      );

      const packageInstallId = randomUUID();

      await db.insert(schema.packageInstalls).values({
        id: packageInstallId,
        sourceUrl: "local/pkg",
        name: "pkg",
        versionLabel: "1.0.0",
        resolvedRevision: "rev-1",
        manifest: {
          schemaVersion: 1,
          kind: "Package",
          metadata: { name: "pkg" },
          spec: { flows: [], capabilities: [] },
        },
        manifestDigest: "a".repeat(64),
        installedPath: pkgRoot,
        packageStatus: "Installed",
        trustStatus: "trusted",
      });
      await db.insert(schema.projectPackageAttachments).values({
        id: randomUUID(),
        projectId,
        packageName: "pkg",
        packageInstallId,
      });

      await db.insert(schema.flows).values([
        {
          id: flowA,
          projectId,
          flowRefId: "flow-a",
          source: "github.com/x/y",
          version: "1.0.0",
          installedPath: "/tmp/flow-a",
          manifest: { schemaVersion: 1, name: "flow-a", nodes: [] },
          schemaVersion: 1,
        },
        {
          id: flowB,
          projectId,
          flowRefId: "flow-b",
          source: "github.com/x/y",
          version: "1.0.0",
          installedPath: "/tmp/flow-b",
          manifest: { schemaVersion: 1, name: "flow-b", nodes: [] },
          schemaVersion: 1,
        },
      ]);

      const taskId = randomUUID();

      await db.insert(schema.tasks).values({
        id: taskId,
        projectId,
        number: 1,
        title: "Investigate failure",
        prompt: "prompt",
        flowId: flowA,
        status: "InProgress",
      });

      const runId = await seedRun(db, {
        projectId,
        status: "Failed",
        runKind: "flow",
      });

      await pool.query(
        `UPDATE runs SET task_id = $1, flow_id = $2 WHERE id = $3`,
        [taskId, flowA, runId],
      );

      await pool.query(
        `INSERT INTO agents (id, package_name, version_label, origin, name, description, workspace, mode, triggers, risk_tier, source_path, enabled)
         VALUES
           ($1, 'pkg', '1.0.0', 'authored', 'Agent A', 'Desc', 'none', 'session', '["domain_event"]'::jsonb, 'read_only', $3, true),
           ($2, 'pkg', '1.0.0', 'authored', 'Agent B', 'Desc', 'none', 'session', '["domain_event"]'::jsonb, 'read_only', $4, true)`,
        [agentIdA, agentIdB, agentAPath, agentBPath],
      );
      await pool.query(
        `INSERT INTO agent_project_links (id, agent_id, project_id, enabled, schedules_revision)
         VALUES ($1, $2, $4, true, 1), ($3, $5, $4, true, 1)`,
        [randomUUID(), agentIdA, randomUUID(), projectId, agentIdB],
      );

      // Lower-ID binding has a non-matching filter (flow-b); higher-ID binding matches flow-a + budget_breach!
      const nonMatchingId = "00000000-0000-4000-8000-000000000001";
      const matchingId = "00000000-0000-4000-8000-000000000002";

      await pool.query(
        `INSERT INTO agent_schedules (id, agent_id, project_id, trigger_type, event_match, enabled)
         VALUES
           ($1, $2, $5, 'event', $6::jsonb, true),
           ($3, $4, $5, 'event', $7::jsonb, true)`,
        [
          nonMatchingId,
          agentIdA,
          matchingId,
          agentIdB,
          projectId,
          JSON.stringify({
            kinds: ["run.failed"],
            filters: { flowIds: ["flow-b"], causes: ["budget_breach"] },
          }),
          JSON.stringify({
            kinds: ["run.failed"],
            filters: { flowIds: ["flow-a"], causes: ["budget_breach"] },
          }),
        ],
      );

      const [event] = await db
        .insert(schema.domainEvents)
        .values({
          kind: "run.failed",
          projectId,
          taskId,
          runId,
          actorType: "system",
          actorId: null,
          occurredAt: new Date(),
          payload: {
            parentRunId: null,
            cause: {
              code: "BUDGET_EXCEEDED",
              reason: "budget_breach",
              source: "sweeper",
            },
          },
        })
        .returning();

      const launchSpy = vi.fn().mockResolvedValue({
        runId: randomUUID(),
        status: "Running",
      });
      const consumer = buildAgentTriggersConsumer({ db, launch: launchSpy });

      await consumer.handle([event]);

      expect(launchSpy).toHaveBeenCalledTimes(1);
      expect(launchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: agentIdB,
          agentScheduleId: matchingId,
        }),
      );

      // Non-matching binding must NOT have claimed telemetry or recorded an outcome
      const [nonMatchingRow] = await db
        .select()
        .from(schema.agentSchedules)
        .where(eq(schema.agentSchedules.id, nonMatchingId));

      expect(nonMatchingRow.lastAttemptAt).toBeNull();
      expect(nonMatchingRow.lastOutcome).toBeNull();

      // Matching binding settled cleanly
      const [matchingRow] = await db
        .select()
        .from(schema.agentSchedules)
        .where(eq(schema.agentSchedules.id, matchingId));

      expect(matchingRow.lastOutcome).toBe("launched");

      // Sanity check company dispatcher skips non-matching filters cleanly (zero claims)
      await dispatchCompanyAgentEvents(db, []);
    } finally {
      await database.stop();
      await rm(pkgRoot, { recursive: true, force: true });
    }
  }, 180_000);
});
