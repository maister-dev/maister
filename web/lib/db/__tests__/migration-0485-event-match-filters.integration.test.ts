import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it, vi } from "vitest";

import { agentDefinitionSha256 } from "@/lib/agents/activity-snapshot";
import { createCompanySpecialistBinding } from "@/lib/agents/company-bindings";
import { dispatchCompanyAgentEvents } from "@/lib/agents/company-event-dispatch";
import { createCompanyEventSchedule } from "@/lib/agents/company-event-schedules";
import { createCompanyFlowBinding } from "@/lib/agents/company-flow-bindings";
import { reserveCompanyFlowRun } from "@/lib/agents/company-flow-launch";
import {
  parseAgentDefinition,
  renderAgentDefinition,
} from "@/lib/agents/definition";
import {
  getProjectAgentsView,
  updateAgentLink,
} from "@/lib/agents/project-links";
import { projectSourceContentDigest } from "@/lib/agents/project-source-review";
import { buildAgentTriggersConsumer } from "@/lib/agents/triggers";
import { createCompanyGrants } from "@/lib/company/grants";
import { AGENT_TRIGGER_EVENT_KINDS } from "@/lib/domain-events/taxonomy";
import * as schema from "@/lib/db/schema";
import { lockAgentEventClaim } from "@/lib/agents/event-claims";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { installPackageRevision } from "@/lib/packages/attach";
import { resolveFlowExportContract } from "@/lib/run-results/flow-export";
import {
  loadProjectEventAppointment,
  loadProjectEventReplacementSource,
} from "@/lib/specialist-assignments/project-event-appointment";
import { createSpecialistAssignment } from "@/lib/specialist-assignments/store";
import { git, initRepo } from "@/test-support/git-fixture";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import {
  startMainPostgresTestDb,
  startMainPostgresTestDbUpTo,
} from "@/test-support/pg-container";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import { seedActiveUser } from "@/test-support/librarian-seed";

describe("migration 0485 & structured event_match.filters (integration)", () => {
  it("preserves existing filterless { kinds } bindings and exact legacy SHA-256 review digest across upgrade from 0484", async () => {
    const predecessor = "0484_mcp_supported_agents_agy";
    const database = await startMainPostgresTestDbUpTo(
      { databaseName: "event_match_0485_upgrade" },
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

      // CHECK rejects malformed event_match.filters (non-object or empty {})
      await expect(
        pool.query(
          `UPDATE agent_schedules SET event_match = '{"kinds":["task.created"],"filters":"bad"}'::jsonb WHERE id = $1`,
          [scheduleId],
        ),
      ).rejects.toThrow(/agent_schedules_event_shape_check/);

      await expect(
        pool.query(
          `UPDATE agent_schedules SET event_match = '{"kinds":["task.created"],"filters":{}}'::jsonb WHERE id = $1`,
          [scheduleId],
        ),
      ).rejects.toThrow(/agent_schedules_event_shape_check/);

      // Valid structured filters persist cleanly + exercise reviewed trigger guard & retry SQL
      const reviewedAt = "2026-12-06T00:00:00Z";
      const filteredReview = {
        schemaVersion: 2,
        reviewerUserId: userId,
        reviewedAt,
        sourceRevision: 2,
        sourceSha256: filteredDigest,
        eventCursor: "0",
        sourceSharing: "none",
      };

      await pool.query(
        `UPDATE agent_schedules
         SET event_match = '{"kinds":["task.created"],"filters":{"actorTypes":["user"]}}'::jsonb,
             project_source_review = $2::jsonb,
             last_attempt_fence = 1
         WHERE id = $1`,
        [scheduleId, JSON.stringify(filteredReview)],
      );

      const [ev] = await db
        .insert(schema.domainEvents)
        .values({
          kind: "task.created",
          projectId,
          actorType: "user",
          actorId: userId,
          occurredAt: new Date(),
          payload: {},
        })
        .returning();

      const validAttemptId = randomUUID();
      const reservedRunId = randomUUID();
      const baseSnapshot = {
        version: 3,
        scheduleId,
        triggerType: "event",
        cronExpr: null,
        timezone: null,
        eventKinds: ["task.created"],
        owner: { kind: "project", projectId },
        review: filteredReview,
      };

      // Directly exercise agent_trigger_attempt_shape_check via INSERT (isolating the
      // table CHECK constraint from BEFORE INSERT triggers inside a rolled-back tx):
      const shapeClient = await pool.connect();

      try {
        await shapeClient.query("BEGIN");
        await shapeClient.query(
          `ALTER TABLE agent_trigger_attempts DISABLE TRIGGER USER`,
        );

        // 1) v3 cron snapshot carrying eventFilters -> rejected specifically by agent_trigger_attempt_shape_check
        await shapeClient.query("SAVEPOINT sp_cron");
        await expect(
          shapeClient.query(
            `INSERT INTO agent_trigger_attempts
               (id, schedule_id, source_agent_id, project_id, trigger_source, trigger_event_id, delivery_key, fence, provenance, binding_snapshot, reserved_run_id, original_run_id, claimed_at, due_at)
             VALUES ($1, $2, $3, $4, 'cron', NULL, $5, 1, 'claim', $6::jsonb, $7, $7, NOW(), NOW())`,
            [
              randomUUID(),
              scheduleId,
              agentId,
              projectId,
              `cron:shape-check-${randomUUID()}`,
              JSON.stringify({
                version: 3,
                scheduleId,
                triggerType: "cron",
                cronExpr: "0 9 * * *",
                timezone: "UTC",
                eventKinds: null,
                eventFilters: { actorTypes: ["user"] },
                owner: { kind: "project", projectId },
                review: filteredReview,
              }),
              randomUUID(),
            ],
          ),
        ).rejects.toThrow(/agent_trigger_attempt_shape_check/);
        await shapeClient.query("ROLLBACK TO SAVEPOINT sp_cron");

        // 2) v3 event snapshot carrying empty eventFilters {} -> rejected specifically by agent_trigger_attempt_shape_check
        await shapeClient.query("SAVEPOINT sp_empty");
        await expect(
          shapeClient.query(
            `INSERT INTO agent_trigger_attempts
               (id, schedule_id, source_agent_id, project_id, trigger_source, trigger_event_id, delivery_key, fence, provenance, binding_snapshot, reserved_run_id, original_run_id, claimed_at, due_at)
             VALUES ($1, $2, $3, $4, 'domain_event', $5, $6, 1, 'claim', $7::jsonb, $8, $8, NOW(), NOW())`,
            [
              randomUUID(),
              scheduleId,
              agentId,
              projectId,
              ev.id,
              `event:shape-check-${randomUUID()}`,
              JSON.stringify({ ...baseSnapshot, eventFilters: {} }),
              randomUUID(),
            ],
          ),
        ).rejects.toThrow(/agent_trigger_attempt_shape_check/);
        await shapeClient.query("ROLLBACK TO SAVEPOINT sp_empty");
      } finally {
        await shapeClient.query("ROLLBACK").catch(() => {});
        shapeClient.release();
      }

      // Empty eventFilters {} in reviewed v3 binding_snapshot is also rejected by the BEFORE INSERT trigger
      await expect(
        pool.query(
          `INSERT INTO agent_trigger_attempts
             (id, schedule_id, source_agent_id, project_id, trigger_source, trigger_event_id, delivery_key, fence, provenance, binding_snapshot, reserved_run_id, original_run_id)
           VALUES ($1, $2, $3, $4, 'domain_event', $5, $6, 1, 'claim', $7::jsonb, $8, $8)`,
          [
            randomUUID(),
            scheduleId,
            agentId,
            projectId,
            ev.id,
            `event:${ev.id}`,
            JSON.stringify({ ...baseSnapshot, eventFilters: {} }),
            randomUUID(),
          ],
        ),
      ).rejects.toThrow(/Reviewed project invocation must match/);

      // Mismatched eventFilters rejected by guard_project_reviewed_trigger_insert()
      await expect(
        pool.query(
          `INSERT INTO agent_trigger_attempts
             (id, schedule_id, source_agent_id, project_id, trigger_source, trigger_event_id, delivery_key, fence, provenance, binding_snapshot, reserved_run_id, original_run_id)
           VALUES ($1, $2, $3, $4, 'domain_event', $5, $6, 1, 'claim', $7::jsonb, $8, $8)`,
          [
            randomUUID(),
            scheduleId,
            agentId,
            projectId,
            ev.id,
            `event:${ev.id}`,
            JSON.stringify({
              ...baseSnapshot,
              eventFilters: { actorTypes: ["agent"] },
            }),
            randomUUID(),
          ],
        ),
      ).rejects.toThrow(/Reviewed project invocation must match/);

      const claimDb = drizzle(pool, { schema });
      const eventSource = {
        projectId,
        agentId,
        trigger: { source: "domain_event", eventId: Number(ev.id) },
      };

      // Matching eventFilters succeeds through BOTH CHECK and trigger guard
      await claimDb.transaction(async (tx) => {
        const claim = await lockAgentEventClaim(tx, eventSource);

        if (!claim) throw new Error("Missing native event claim");
        await tx.execute(
          sql`SELECT set_config('maister.task_launch_writer', 'v3', true)`,
        );
        await tx.execute(sql`
          INSERT INTO runs (id, project_id, status, run_kind, flow_version, flow_revision, agent_id, source_agent_id, activity_sort_at, activity_timestamp_provenance, agent_schedule_id, trigger_source, trigger_event_id, agent_event_claim_id)
          VALUES (${reservedRunId}, ${projectId}, 'Failed', 'agent', 'agent', 'manual', ${agentId}, ${agentId}, now(), 'verified_creation', ${scheduleId}, 'domain_event', ${ev.id}, ${claim.id})
        `);
        await tx.execute(sql`
          INSERT INTO agent_trigger_attempts
            (id, schedule_id, source_agent_id, project_id, trigger_source, trigger_event_id, delivery_key, fence, provenance, binding_snapshot, reserved_run_id, original_run_id, run_id, outcome, claimed_at, due_at, settled_at, agent_event_claim_id)
          VALUES (${validAttemptId}, ${scheduleId}, ${agentId}, ${projectId}, 'domain_event', ${ev.id}, ${`event:${ev.id}`}, 1, 'claim', ${JSON.stringify(
            {
              ...baseSnapshot,
              eventFilters: { actorTypes: ["user"] },
            },
          )}::jsonb, ${reservedRunId}, ${reservedRunId}, ${reservedRunId}, 'launched', now(), now(), now(), ${claim.id})
        `);
      });

      const appointmentObj = {
        schemaVersion: 1 as const,
        kind: "event" as const,
        runId: reservedRunId,
        attemptId: validAttemptId,
        scheduleId,
        eventId: ev.id,
      };
      const appointment = JSON.stringify(appointmentObj);
      const retryBefore = await pool.query<{ ok: boolean }>(
        `SELECT public.project_event_retry_source_matches($1, $2, $3::jsonb) AS ok`,
        [reservedRunId, userId, appointment],
      );

      expect(retryBefore.rows[0]?.ok).toBe(true);

      // Verify project-event-appointment.ts (reviewed native admission + replacement retry)
      // accepts BOTH eventFilters AND >16 eventKinds (all 19 AGENT_TRIGGER_EVENT_KINDS)!
      await pool.query(
        `INSERT INTO project_members (id, project_id, user_id, role)
         VALUES ($1, $2, $3, 'admin')
         ON CONFLICT DO NOTHING`,
        [randomUUID(), projectId, userId],
      );
      const loadedReplacement = await db.transaction((tx) =>
        loadProjectEventReplacementSource(tx, appointmentObj),
      );

      expect(loadedReplacement.agentId).toBe(agentId);
      expect(loadedReplacement.event.kind).toBe("task.created");

      const allKindsScheduleId = randomUUID();
      const allKindsReview = {
        schemaVersion: 2 as const,
        reviewerUserId: userId,
        reviewedAt,
        sourceRevision: 1,
        sourceSha256: projectSourceContentDigest({
          triggerType: "event",
          cronExpr: null,
          timezone: null,
          eventMatch: {
            kinds: [...AGENT_TRIGGER_EVENT_KINDS],
            filters: { actorTypes: ["user"] },
          },
        }),
        eventCursor: "0",
        sourceSharing: "none" as const,
      };

      await pool.query(
        `INSERT INTO agent_schedules
           (id, project_id, agent_id, trigger_type, event_match, enabled, project_source_review, last_attempt_fence, created_at)
         VALUES ($1, $2, $3, 'event', $4::jsonb, true, $5::jsonb, 1, now() - interval '10 seconds')`,
        [
          allKindsScheduleId,
          projectId,
          agentId,
          JSON.stringify({
            kinds: [...AGENT_TRIGGER_EVENT_KINDS],
            filters: { actorTypes: ["user"] },
          }),
          JSON.stringify(allKindsReview),
        ],
      );
      const allKindsAttemptId = randomUUID();
      const allKindsRunId = randomUUID();

      await claimDb.transaction(async (tx) => {
        const claim = await lockAgentEventClaim(tx, eventSource);

        if (!claim) throw new Error("Missing all-kinds event claim");
        await tx.execute(sql`
          INSERT INTO agent_trigger_attempts
            (id, schedule_id, source_agent_id, project_id, trigger_source, trigger_event_id, delivery_key, fence, provenance, binding_snapshot, reserved_run_id, original_run_id, claimed_at, due_at, agent_event_claim_id)
          VALUES (${allKindsAttemptId}, ${allKindsScheduleId}, ${agentId}, ${projectId}, 'domain_event', ${ev.id}, ${`event:${ev.id}:all19`}, 1, 'claim', ${JSON.stringify(
            {
              ...baseSnapshot,
              scheduleId: allKindsScheduleId,
              eventKinds: [...AGENT_TRIGGER_EVENT_KINDS],
              eventFilters: { actorTypes: ["user"] },
              review: allKindsReview,
            },
          )}::jsonb, ${allKindsRunId}, ${allKindsRunId}, now(), now(), ${claim.id})
        `);
      });
      const loadedAllKinds = await db.transaction((tx) =>
        loadProjectEventAppointment(tx, {
          schemaVersion: 1,
          kind: "event",
          runId: allKindsRunId,
          attemptId: allKindsAttemptId,
          scheduleId: allKindsScheduleId,
          eventId: ev.id,
        }),
      );

      expect(loadedAllKinds.agentId).toBe(agentId);
      expect(loadedAllKinds.event.id).toBe(String(ev.id));

      // Mutating stored event_match.filters invalidates retry eligibility in SQL AND appointment admission
      await pool.query(
        `UPDATE agent_schedules
         SET event_match = '{"kinds":["task.created"],"filters":{"actorTypes":["system"]}}'::jsonb
         WHERE id = $1`,
        [scheduleId],
      );
      const retryAfter = await pool.query<{ ok: boolean }>(
        `SELECT public.project_event_retry_source_matches($1, $2, $3::jsonb) AS ok`,
        [reservedRunId, userId, appointment],
      );

      expect(retryAfter.rows[0]?.ok).toBe(false);

      await pool.query(
        `UPDATE agent_schedules
         SET event_match = '{"kinds":["task.created"],"filters":{"actorTypes":["system"]}}'::jsonb
         WHERE id = $1`,
        [allKindsScheduleId],
      );
      await expect(
        db.transaction((tx) =>
          loadProjectEventAppointment(tx, {
            schemaVersion: 1,
            kind: "event",
            runId: allKindsRunId,
            attemptId: allKindsAttemptId,
            scheduleId: allKindsScheduleId,
            eventId: ev.id,
          }),
        ),
      ).rejects.toMatchObject({
        code: "CONFIG",
        details: { reason: "project_source_review_changed" },
      });

      // True concurrent FOR UPDATE contention test:
      // Hold a row lock on scheduleId while narrowing event_match.filters from
      // actorTypes=["user"] -> ["system"], and launch claimEventAgentAttempt
      // concurrently. Prove the claim blocks at FOR UPDATE, receives `tx`,
      // reads the post-commit narrowed row, and returns null with 0 attempt rows.
      await pool.query(
        `UPDATE agent_schedules
         SET event_match = '{"kinds":["task.created"],"filters":{"actorTypes":["user"]}}'::jsonb
         WHERE id = $1`,
        [scheduleId],
      );
      const { claimEventAgentAttempt } = await import(
        "@/lib/agents/trigger-attempts"
      );
      const [secondEv] = await db
        .insert(schema.domainEvents)
        .values({
          kind: "task.created",
          projectId,
          companyId: null,
          actorType: "user",
          actorId: userId,
          occurredAt: new Date(Date.now() + 20_000),
          payload: { taskId: randomUUID() },
        })
        .returning();

      const lockClient = await pool.connect();
      let verifyRan = false;
      let sawTx = false;
      let claimResolvedBeforeCommit = false;

      try {
        await lockClient.query("BEGIN");
        await lockClient.query(
          `SELECT id FROM agent_schedules WHERE id = $1 FOR UPDATE`,
          [scheduleId],
        );

        const claimPromise = claimEventAgentAttempt(
          db,
          scheduleId,
          new Date(),
          Number(secondEv.id),
          {
            verifyLockedBinding: async (locked, tx) => {
              verifyRan = true;
              // Query inside tx (must not deadlock or use outer pool)
              const res = await tx
                .select({ id: schema.agentSchedules.id })
                .from(schema.agentSchedules)
                .where(eq(schema.agentSchedules.id, locked.id));

              sawTx = res.length === 1;

              return (
                locked.triggerType === "event" &&
                Boolean(locked.eventMatch?.filters?.actorTypes?.includes("user"))
              );
            },
          },
        ).then((res) => {
          claimResolvedBeforeCommit = true;

          return res;
        });

        await new Promise((r) => setTimeout(r, 80));
        expect(claimResolvedBeforeCommit).toBe(false);
        expect(verifyRan).toBe(false);

        await lockClient.query(
          `UPDATE agent_schedules
           SET event_match = '{"kinds":["task.created"],"filters":{"actorTypes":["system"]}}'::jsonb
           WHERE id = $1`,
          [scheduleId],
        );
        await lockClient.query("COMMIT");

        const driftedClaim = await claimPromise;

        expect(verifyRan).toBe(true);
        expect(sawTx).toBe(true);
        expect(driftedClaim).toBeNull();
      } finally {
        await lockClient.query("ROLLBACK").catch(() => {});
        lockClient.release();
      }

      const attemptCountForSecondEv = (
        await pool.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM agent_trigger_attempts WHERE schedule_id = $1 AND trigger_event_id = $2`,
          [scheduleId, secondEv.id],
        )
      ).rows[0]!;

      expect(Number(attemptCountForSecondEv.count)).toBe(0);
    } finally {
      await database.stop();
    }
  }, 180_000);

  it("skips non-matching event_match.filters before telemetry claim or fan-out ownership so matching sibling bindings fire", async () => {
    const database = await startMainPostgresTestDb({
      databaseName: "event_match_filters_dispatch",
    });
    const pkgRoot = await mkdtemp(path.join(os.tmpdir(), "maister-0485-pkg-"));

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
        status: "InFlight",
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

      // Exercise real run.escalated (reason + cause shadow fix), gate.failed (event.taskId=NULL -> runs.taskId fallback),
      // runKinds + actorTypes axes, and malformed stored filters refusal!
      const escalatedScheduleId = randomUUID();
      const gateScheduleId = randomUUID();
      const malformedScheduleId = randomUUID();

      await pool.query(
        `INSERT INTO agent_schedules (id, agent_id, project_id, trigger_type, event_match, enabled)
         VALUES
           ($1, $4, $6, 'event', $7::jsonb, true),
           ($2, $5, $6, 'event', $8::jsonb, true),
           ($3, $4, $6, 'event', $9::jsonb, true)`,
        [
          escalatedScheduleId,
          gateScheduleId,
          malformedScheduleId,
          agentIdA,
          agentIdB,
          projectId,
          JSON.stringify({
            kinds: ["run.escalated"],
            filters: {
              causes: ["node_interrupt"],
              actorTypes: ["user"],
              runKinds: ["flow"],
            },
          }),
          JSON.stringify({
            kinds: ["gate.failed"],
            filters: { taskStatuses: ["InFlight"], flowIds: ["flow-a"] },
          }),
          JSON.stringify({
            kinds: ["gate.failed"],
            filters: { unknownAxis: ["bad"] },
          }),
        ],
      );

      const [escalatedEvent] = await db
        .insert(schema.domainEvents)
        .values({
          kind: "run.escalated",
          projectId,
          taskId,
          runId,
          actorType: "user",
          actorId: "operator-1",
          occurredAt: new Date(),
          payload: {
            runId,
            reason: "node_interrupt",
            nodeId: "implement",
            cause: "operator",
          },
        })
        .returning();

      const [gateFailedEvent] = await db
        .insert(schema.domainEvents)
        .values({
          kind: "gate.failed",
          projectId,
          taskId: null, // Production gate-store omits taskId!
          runId,
          actorType: "system",
          actorId: null,
          occurredAt: new Date(),
          payload: { runId, gateId: "lint", gateKind: "command_check", blocking: true },
        })
        .returning();

      launchSpy.mockClear();
      await consumer.handle([escalatedEvent, gateFailedEvent]);

      expect(launchSpy).toHaveBeenCalledTimes(2);
      expect(launchSpy).toHaveBeenCalledWith(
        expect.objectContaining({ agentScheduleId: escalatedScheduleId }),
      );
      expect(launchSpy).toHaveBeenCalledWith(
        expect.objectContaining({ agentScheduleId: gateScheduleId }),
      );

      const [malformedRow] = await db
        .select()
        .from(schema.agentSchedules)
        .where(eq(schema.agentSchedules.id, malformedScheduleId));

      expect(malformedRow.lastOutcome).toBe("refused");

      // Exercise project-links.ts persistence of >16 eventKinds + eventFilters + clearing + refusal on cron
      await updateAgentLink(
        {
          projectId,
          agentId: agentIdA,
          actorUserId: "admin-1",
          patch: {
            schedulesRevision: 1,
            schedules: [
              {
                triggerType: "event",
                eventKinds: [...AGENT_TRIGGER_EVENT_KINDS],
                eventFilters: { flowIds: ["flow-a"], actorTypes: ["user"] },
                enabled: true,
              },
            ],
          },
        },
        db,
      );

      const viewAfterSave = await getProjectAgentsView(projectId, db);
      const savedAgent = viewAfterSave.attached.find(
        (a) => a.agent.id === agentIdA,
      );

      expect(savedAgent?.schedules).toHaveLength(1);
      expect(savedAgent?.schedules[0]?.eventKinds).toHaveLength(
        AGENT_TRIGGER_EVENT_KINDS.length,
      );
      expect(savedAgent?.schedules[0]?.eventFilters).toEqual({
        actorTypes: ["user"],
        flowIds: ["flow-a"],
      });

      const savedScheduleId = savedAgent!.schedules[0]!.id;

      // Clear eventFilters (null) on the existing binding by stable id -> drops filters key, keeps id
      await updateAgentLink(
        {
          projectId,
          agentId: agentIdA,
          actorUserId: "admin-1",
          patch: {
            schedulesRevision: savedAgent!.schedulesRevision,
            schedules: [
              {
                id: savedScheduleId,
                triggerType: "event",
                eventKinds: ["task.created"],
                eventFilters: null,
                enabled: true,
              },
            ],
          },
        },
        db,
      );

      const viewAfterClear = await getProjectAgentsView(projectId, db);
      const clearedAgent = viewAfterClear.attached.find(
        (a) => a.agent.id === agentIdA,
      );

      expect(clearedAgent?.schedules).toHaveLength(1);
      expect(clearedAgent?.schedules[0]?.id).toBe(savedScheduleId);
      expect(clearedAgent?.schedules[0]?.eventFilters).toBeUndefined();
      const rawCleared = (
        await pool.query<{ event_match: Record<string, unknown> }>(
          `SELECT event_match FROM agent_schedules WHERE id = $1`,
          [savedScheduleId],
        )
      ).rows[0]!;

      expect("filters" in rawCleared.event_match).toBe(false);

      // Single-enabled-owner-per-eventKind refusal (ADR-240 Decision #3) even with disjoint filters
      await expect(
        updateAgentLink(
          {
            projectId,
            agentId: agentIdA,
            actorUserId: "admin-1",
            patch: {
              schedulesRevision: clearedAgent!.schedulesRevision,
              schedules: [
                {
                  id: savedScheduleId,
                  triggerType: "event",
                  eventKinds: ["task.created"],
                  eventFilters: { actorTypes: ["user"] },
                  enabled: true,
                },
                {
                  triggerType: "event",
                  eventKinds: ["task.created"],
                  eventFilters: { actorTypes: ["system"] },
                  enabled: true,
                },
              ],
            },
          },
          db,
        ),
      ).rejects.toMatchObject({ code: "CONFIG" });

      await expect(
        updateAgentLink(
          {
            projectId,
            agentId: agentIdA,
            actorUserId: "admin-1",
            patch: {
              schedulesRevision: clearedAgent!.schedulesRevision,
              schedules: [
                {
                  triggerType: "cron",
                  cronExpr: "0 9 * * *",
                  timezone: "UTC",
                  eventFilters: null,
                },
              ],
            },
          },
          db,
        ),
      ).rejects.toMatchObject({ code: "CONFIG" });
    } finally {
      await database.stop();
      await rm(pkgRoot, { recursive: true, force: true });
    }
  }, 180_000);

  it("evaluates company event_match.filters against coordinatorFlowBinding / causes and enforces company SQL guards", async () => {
    const database = await startMainPostgresTestDb({
      databaseName: "event_match_company_0485",
    });
    const tmpRoot = await mkdtemp(
      path.join(os.tmpdir(), "event-match-company-0485-"),
    );
    const homedirSpy = vi.spyOn(os, "homedir").mockReturnValue(tmpRoot);

    try {
      const { db, pool } = database;
      const administratorId = randomUUID();
      const requesterId = randomUUID();

      await pool.query(
        `INSERT INTO users (id, email, role, account_status)
         VALUES ($1, $2, 'admin', 'active'), ($3, $4, 'member', 'active')`,
        [
          administratorId,
          `${administratorId}@example.test`,
          requesterId,
          `${requesterId}@example.test`,
        ],
      );

      const authority = await createCompanyGrants(db, administratorId, {
        principalKind: "user",
        principalId: requesterId,
        actions: [
          "specialists:read",
          "specialists:manage",
          "assignments:read",
          "assignments:submit",
          "assignments:update",
        ],
        idempotencyKey: randomUUID(),
      });
      const companyId = authority.page.companyId;

      const runnerId = randomUUID();

      await db.insert(schema.platformAcpRunners).values({
        id: runnerId,
        adapter: "claude",
        capabilityAgent: "claude",
        model: "company-event-filters-fixture",
        provider: { kind: "anthropic" },
        readinessStatus: "Ready",
      });

      const sourceDir = path.join(tmpRoot, "source");

      await cp(path.resolve("test-fixtures/rah-native"), sourceDir, {
        recursive: true,
        filter: (entryPath) => !entryPath.split(path.sep).includes(".git"),
      });

      const rolePath = path.join(
        sourceDir,
        "maister-agents/evidence-researcher.md",
      );

      await writeFile(
        rolePath,
        (await readFile(rolePath, "utf8"))
          .replace(
            "workspace: none",
            "specialist:\n  responsibilities: [Coordinate authorized evidence review]\n  targetClasses: [stand]\nflow: rah-control\nworkspace: none",
          )
          .replace("  - flow", "  - flow\n  - domain_event"),
      );
      const watcherRolePath = path.join(
        sourceDir,
        "maister-agents/contradiction-researcher.md",
      );

      await writeFile(
        watcherRolePath,
        (await readFile(watcherRolePath, "utf8"))
          .replace(
            "workspace: none",
            "kind: operational\ncompletion:\n  contract: operational_v1\nspecialist:\n  responsibilities: [Watch escalated company runs]\n  targetClasses: [stand]\nworkspace: none",
          )
          .replace("  - flow", "  - flow\n  - domain_event"),
      );
      const flowYamlPath = path.join(sourceDir, "flows/rah-control/flow.yaml");

      await writeFile(
        flowYamlPath,
        [
          "schemaVersion: 1",
          "name: rah-control",
          "compat:",
          "  engine_min: 3.12.0",
          "execution:",
          "  workspace: none",
          "  completion: result",
          "result:",
          "  export:",
          "    schema: ./schemas/evidence-findings.v1.json",
          "    native_contract: evidence_findings_v1",
          "    from:",
          "      - diagnose",
          "    required: true",
          "nodes:",
          "  - id: diagnose",
          "    type: ai_coding",
          "    action:",
          '      prompt: "Investigate {{ assignment.objective }} using {{ assignment.input }}."',
          "    output:",
          "      result:",
          "        schema: ./schemas/evidence-findings.v1.json",
          "        required: true",
          "    transitions:",
          "      success: done",
          "",
        ].join("\n"),
      );

      await initRepo(sourceDir);
      await git(
        sourceDir,
        "tag",
        "-a",
        "rah/company-event-filters-v1",
        "-m",
        "Company event filter integration test",
      );

      const installed = await installPackageRevision({
        source: sourceDir,
        version: "rah/company-event-filters-v1",
        db,
      });

      await pool.query(
        `UPDATE package_installs SET trust_status = 'trusted' WHERE id = $1`,
        [installed.id],
      );
      await pool.query(
        `UPDATE flows SET trust_status = 'trusted' WHERE package_install_id = $1`,
        [installed.id],
      );

      const pin = (
        await pool.query<{
          name: string;
          installed_path: string;
          resolved_revision: string;
        }>(
          `SELECT name, installed_path, resolved_revision FROM package_installs WHERE id = $1`,
          [installed.id],
        )
      ).rows[0]!;
      const agentId = "rah:evidence-researcher";
      const watcherAgentId = "rah:contradiction-researcher";
      const role = parseAgentDefinition(
        agentId,
        await readFile(
          path.join(pin.installed_path, "maister-agents/evidence-researcher.md"),
          "utf8",
        ),
      );
      const watcherRole = parseAgentDefinition(
        watcherAgentId,
        await readFile(
          path.join(
            pin.installed_path,
            "maister-agents/contradiction-researcher.md",
          ),
          "utf8",
        ),
      );
      const flow = (
        await pool.query<{
          id: string;
          manifest_digest: string;
          installed_path: string;
          manifest: unknown;
        }>(
          `SELECT id, manifest_digest, installed_path, manifest FROM flow_revisions WHERE flow_ref_id = 'rah-f-rah-control' AND resolved_revision = $1`,
          [pin.resolved_revision],
        )
      ).rows[0]!;

      await pool.query(
        `UPDATE flow_revisions SET exec_trust = 'trusted' WHERE id = $1`,
        [flow.id],
      );

      const specialist = await createCompanySpecialistBinding(
        db,
        requesterId,
        role.id,
        {
          owner: { kind: "company", companyId },
          packageInstallId: installed.id,
          packageRevision: pin.resolved_revision,
          definitionSha256: agentDefinitionSha256(role),
          coordinatorFlowRevisionId: flow.id,
          runnerId,
          enabled: true,
          configuration: {},
          grantActions: ["assignments:read"],
          idempotencyKey: randomUUID(),
        },
      );
      const coordinator = await createCompanyFlowBinding(db, requesterId, {
        owner: specialist.specialist.owner,
        specialistBindingId: specialist.specialist.bindingId,
        specialistRevision: specialist.specialist.configRevision,
        flowRevisionId: flow.id,
        manifestSha256: flow.manifest_digest,
        execution: { workspace: "none", completion: "result" },
        enabled: true,
        roleMappings: {},
        idempotencyKey: randomUUID(),
      });

      const watcherSpecialist = await createCompanySpecialistBinding(
        db,
        requesterId,
        watcherRole.id,
        {
          owner: { kind: "company", companyId },
          packageInstallId: installed.id,
          packageRevision: pin.resolved_revision,
          definitionSha256: agentDefinitionSha256(watcherRole),
          runnerId,
          enabled: true,
          configuration: {},
          grantActions: ["assignments:read"],
          idempotencyKey: randomUUID(),
        },
      );

      await createCompanyGrants(db, administratorId, {
        principalKind: "agent",
        principalId: agentId,
        actions: ["assignments:read"],
        idempotencyKey: randomUUID(),
      });
      await createCompanyGrants(db, administratorId, {
        principalKind: "agent",
        principalId: watcherAgentId,
        actions: ["assignments:read"],
        idempotencyKey: randomUUID(),
      });

      const specialistBindingId = specialist.specialist.bindingId;
      const watcherBindingId = watcherSpecialist.specialist.bindingId;
      const coordinatorBindingId = coordinator.binding.id;

      // Reserve a real company coordinator run (runs.flow_id IS NULL; coordinatorFlowBinding lives in company_execution_snapshot!)
      const exportContract = await resolveFlowExportContract({
        flowRefId: "rah-f-rah-control",
        manifest: flow.manifest as Parameters<
          typeof resolveFlowExportContract
        >[0]["manifest"],
        revision: {
          id: flow.id,
          installedPath: flow.installed_path,
          resolvedRevision: pin.resolved_revision,
        },
      });

      if (!exportContract) {
        throw new Error("Missing flow export contract in test fixture");
      }

      const assignment = await createSpecialistAssignment(db, requesterId, {
        owner: specialist.specialist.owner,
        specialistBindingId,
        responsibleAgentId: role.id,
        objectiveInput: {
          objective: "Diagnose configured stand",
          expectedOutcome: "Evidence-linked diagnosis",
          input: "Inspect only",
          targetIds: ["stand:configured"],
          inputRefs: [],
          constraints: [],
          expectedResult: {
            schemaRef: exportContract.schemaRef,
            schemaVersion: exportContract.schemaVersion,
            sha256: exportContract.sha256,
            required: true,
          },
          verification: [{ kind: "result", referenceId: null, required: true }],
        },
        standingDefinition: {
          schemaVersion: 1,
          agentId: role.id,
          packageInstallId: installed.id,
          packageName: pin.name,
          packageRevision: pin.resolved_revision,
          definitionSha256: agentDefinitionSha256(role),
          definition: role,
          configuration: {},
        },
        sourceRestrictions: [],
        scheduledRequest: null,
        executionPolicy: specialist.specialist.executionPolicy,
        origin: { kind: "manual", interactionId: randomUUID() },
        destination: { kind: "inbox", userId: requesterId },
      });
      const { hosts } = await fakeExecutionHosts(db);
      const producingReservation = await reserveCompanyFlowRun(
        db,
        requesterId,
        {
          companyId,
          assignmentId: assignment.id,
          assignmentRevision: assignment.revision,
          inputRevision: assignment.inputRevision,
          bindingId: specialistBindingId,
          bindingRevision: specialist.specialist.configRevision,
          coordinatorBindingId,
          coordinatorBindingRevision: coordinator.binding.revision,
          triggerSource: "manual",
        },
        hosts,
      );
      const producingRunId = producingReservation.runId;

      await pool.query(
        `UPDATE runs
           SET knowledge_access = jsonb_set(knowledge_access, '{state}', '"complete"'::jsonb)
         WHERE id = $1`,
        [producingRunId],
      );

      // Create company event schedules via createCompanyEventSchedule with eventFilters
      // (distinct watcher specialist so dispatch is not suppressed as self-authored)
      const nonMatchingSchedule = await createCompanyEventSchedule(
        db,
        requesterId,
        {
          owner: { kind: "company", companyId },
          specialistBindingId: watcherBindingId,
          eventKinds: ["run.escalated"],
          eventFilters: { flowIds: ["other-coordinator"] },
          enabled: true,
          idempotencyKey: randomUUID(),
        },
      );
      const matchingSchedule = await createCompanyEventSchedule(
        db,
        requesterId,
        {
          owner: { kind: "company", companyId },
          specialistBindingId: watcherBindingId,
          eventKinds: ["run.escalated"],
          eventFilters: {
            flowIds: [coordinatorBindingId],
            causes: ["budget_exceeded"],
          },
          enabled: true,
          idempotencyKey: randomUUID(),
        },
      );
      const nonMatchingCompanySchedId = nonMatchingSchedule.scheduleId;
      const matchingCompanySchedId = matchingSchedule.scheduleId;

      const [companyEvent] = await db
        .insert(schema.domainEvents)
        .values({
          kind: "run.escalated",
          projectId: null,
          companyId,
          runId: producingRunId,
          actorType: "system",
          actorId: null,
          occurredAt: new Date(Date.now() + 5000),
          payload: { runId: producingRunId, reason: "budget_exceeded" },
        })
        .returning();

      await dispatchCompanyAgentEvents(db, [companyEvent], hosts);

      // Non-matching company schedule skipped BEFORE claim -> 0 trigger attempts!
      const nonMatchAttempts = await pool.query(
        `SELECT id FROM agent_trigger_attempts WHERE schedule_id = $1`,
        [nonMatchingCompanySchedId],
      );

      expect(nonMatchAttempts.rows).toHaveLength(0);

      // Matching company schedule claimed a v2 attempt with exact eventFilters!
      const matchAttempts = await pool.query<{
        id: string;
        binding_snapshot: Record<string, unknown>;
        reserved_run_id: string;
      }>(
        `SELECT id, binding_snapshot, reserved_run_id FROM agent_trigger_attempts WHERE schedule_id = $1`,
        [matchingCompanySchedId],
      );

      expect(matchAttempts.rows).toHaveLength(1);
      expect(matchAttempts.rows[0]!.binding_snapshot.eventFilters).toEqual({
        causes: ["budget_exceeded"],
        flowIds: [coordinatorBindingId],
      });

      // check_company_trigger_attempt_scope() rejects mismatched eventFilters on company v2 attempt
      await pool.query(
        `UPDATE agent_schedules SET last_attempt_fence = 99 WHERE id = $1`,
        [matchingCompanySchedId],
      );
      await expect(
        pool.query(
          `INSERT INTO agent_trigger_attempts
             (id, schedule_id, source_agent_id, project_id, company_id, trigger_source, trigger_event_id, delivery_key, fence, provenance, binding_snapshot, reserved_run_id, original_run_id)
           VALUES ($1, $2, $3, NULL, $4, 'domain_event', $5, $6, 99, 'claim', $7::jsonb, $8, $8)`,
          [
            randomUUID(),
            matchingCompanySchedId,
            watcherAgentId,
            companyId,
            companyEvent.id,
            `event:${companyEvent.id}:mismatch`,
            JSON.stringify({
              ...matchAttempts.rows[0]!.binding_snapshot,
              eventFilters: { causes: ["hook_trip"] },
            }),
            randomUUID(),
          ],
        ),
      ).rejects.toThrow(/Company invocation must preserve/);

      // company_event_retry_source() enforces eventFilters equality in SQL
      // (dispatchCompanyAgentEvents already reserved the real company run via reserveCompanyEventAssignment!)
      const retryRunId = matchAttempts.rows[0]!.reserved_run_id;

      const companyRetryMatch = await db.execute(
        sql`SELECT * FROM public.company_event_retry_source(${retryRunId}, ${requesterId})`,
      );

      expect(companyRetryMatch.rows).toHaveLength(1);

      // Directly prove company_event_retry_source() rejects when ONLY event_match.filters
      // changes (keeping company_config_revision identical inside an isolated rolled-back tx,
      // so revision cannot mask the eventFilters predicate!), AND prove
      // agent_trigger_attempt_shape_check rejects company v2 eventFilters: {} directly.
      const coCheckClient = await pool.connect();

      try {
        await coCheckClient.query("BEGIN");
        await coCheckClient.query(
          `ALTER TABLE agent_schedules DISABLE TRIGGER USER`,
        );
        await coCheckClient.query(
          `ALTER TABLE agent_trigger_attempts DISABLE TRIGGER USER`,
        );

        await coCheckClient.query(
          `UPDATE agent_schedules
              SET event_match = $2::jsonb
            WHERE id = $1`,
          [
            matchingCompanySchedId,
            JSON.stringify({
              kinds: ["run.escalated"],
              filters: { flowIds: [coordinatorBindingId], causes: ["hook_trip"] },
            }),
          ],
        );
        const companyRetryMismatch = await coCheckClient.query(
          `SELECT * FROM public.company_event_retry_source($1, $2)`,
          [retryRunId, requesterId],
        );

        expect(companyRetryMismatch.rows).toHaveLength(0);

        await coCheckClient.query("SAVEPOINT sp_co_shape");
        await expect(
          coCheckClient.query(
            `INSERT INTO agent_trigger_attempts
               (id, schedule_id, source_agent_id, project_id, company_id, trigger_source, trigger_event_id, delivery_key, fence, provenance, binding_snapshot, reserved_run_id, original_run_id, claimed_at, due_at)
             VALUES ($1, $2, $3, NULL, $4, 'domain_event', $5, $6, 99, 'claim', $7::jsonb, $8, $8, NOW(), NOW())`,
            [
              randomUUID(),
              matchingCompanySchedId,
              watcherAgentId,
              companyId,
              companyEvent.id,
              `event:co-shape-${randomUUID()}`,
              JSON.stringify({
                ...matchAttempts.rows[0]!.binding_snapshot,
                eventFilters: {},
              }),
              randomUUID(),
            ],
          ),
        ).rejects.toThrow(/agent_trigger_attempt_shape_check/);
        await coCheckClient.query("ROLLBACK TO SAVEPOINT sp_co_shape");
      } finally {
        await coCheckClient.query("ROLLBACK").catch(() => {});
        coCheckClient.release();
      }

      // createCompanyEventSchedule filterless creation_digest idempotency (ADR-240 Decision #2):
      // omitted, null, and {} eventFilters produce identical creation_digest -> duplicate: true;
      // differing eventFilters under the same idempotencyKey -> CONFLICT; invalid -> CONFIG.
      const idemKey = randomUUID();
      const firstFilterless = await createCompanyEventSchedule(
        db,
        requesterId,
        {
          owner: { kind: "company", companyId },
          specialistBindingId: watcherBindingId,
          eventKinds: ["run.done"],
          enabled: true,
          idempotencyKey: idemKey,
        },
      );

      expect(firstFilterless.duplicate).toBe(false);

      const replayNull = await createCompanyEventSchedule(db, requesterId, {
        owner: { kind: "company", companyId },
        specialistBindingId: watcherBindingId,
        eventKinds: ["run.done"],
        eventFilters: null,
        enabled: true,
        idempotencyKey: idemKey,
      });

      expect(replayNull.duplicate).toBe(true);
      expect(replayNull.scheduleId).toBe(firstFilterless.scheduleId);

      const replayEmpty = await createCompanyEventSchedule(db, requesterId, {
        owner: { kind: "company", companyId },
        specialistBindingId: watcherBindingId,
        eventKinds: ["run.done"],
        eventFilters: {},
        enabled: true,
        idempotencyKey: idemKey,
      });

      expect(replayEmpty.duplicate).toBe(true);
      expect(replayEmpty.scheduleId).toBe(firstFilterless.scheduleId);

      await expect(
        createCompanyEventSchedule(db, requesterId, {
          owner: { kind: "company", companyId },
          specialistBindingId: watcherBindingId,
          eventKinds: ["run.done"],
          eventFilters: { causes: ["budget_exceeded"] },
          enabled: true,
          idempotencyKey: idemKey,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      await expect(
        createCompanyEventSchedule(db, requesterId, {
          owner: { kind: "company", companyId },
          specialistBindingId: watcherBindingId,
          eventKinds: ["run.done"],
          eventFilters: { flowIds: ["bad\uD800"] },
          enabled: true,
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "CONFIG" });

      // Malformed stored company event_match.filters fails closed (last_outcome = 'refused')
      await pool.query(
        `UPDATE agent_schedules
           SET event_match = '{"kinds":["run.done"],"filters":{"actorTypes":["bogus"]}}'::jsonb,
               company_config_revision = company_config_revision + 1
         WHERE id = $1`,
        [firstFilterless.scheduleId],
      );
      const [doneEvent] = await db
        .insert(schema.domainEvents)
        .values({
          kind: "run.done",
          projectId: null,
          companyId,
          runId: producingRunId,
          actorType: "system",
          actorId: null,
          occurredAt: new Date(Date.now() + 10_000),
          payload: { runId: producingRunId },
        })
        .returning();

      await dispatchCompanyAgentEvents(db, [doneEvent], hosts);
      const malformedCompany = (
        await pool.query<{ last_outcome: string | null }>(
          `SELECT last_outcome FROM agent_schedules WHERE id = $1`,
          [firstFilterless.scheduleId],
        )
      ).rows[0]!;

      expect(malformedCompany.last_outcome).toBe("refused");

      // Company event filter axes (runKinds + actorTypes) reject non-matching events cleanly
      const runScopedBinding = await createCompanyEventSchedule(db, requesterId, {
        owner: { kind: "company", companyId },
        specialistBindingId: watcherBindingId,
        eventKinds: ["run.done"],
        eventFilters: { runKinds: ["scratch"], actorTypes: ["user"] },
        enabled: true,
        idempotencyKey: randomUUID(),
      });
      const [otherDoneEvent] = await db
        .insert(schema.domainEvents)
        .values({
          kind: "run.done",
          projectId: null,
          companyId,
          runId: producingRunId,
          actorType: "system",
          actorId: null,
          occurredAt: new Date(Date.now() + 20_000),
          payload: { runId: producingRunId },
        })
        .returning();

      await dispatchCompanyAgentEvents(db, [otherDoneEvent], hosts);
      const runScopedOutcome = (
        await pool.query<{ last_outcome: string | null }>(
          `SELECT last_outcome FROM agent_schedules WHERE id = $1`,
          [runScopedBinding.scheduleId],
        )
      ).rows[0]!;

      expect(runScopedOutcome.last_outcome).toBeNull();
    } finally {
      homedirSpy.mockRestore();
      await database.stop();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  }, 180_000);
});
