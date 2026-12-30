import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { expect, it } from "vitest";
import { Client } from "pg";

import { declareWriterCapability } from "@/lib/db/writer-capability";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import {
  assertDatabaseNotAheadOfBinary,
  findPendingMigrations,
} from "@/lib/db/check-migrations";
import { createMigrationRootBefore } from "@/lib/db/m43-cutover-migration-root";
import { pgErrorOf } from "@/lib/db/pg-error";
import {
  backfillStageDLaunchRequestPage,
  STAGE_D_LAUNCH_REQUEST_VALIDATION,
} from "@/lib/db/stage-d-launch-backfill";
import { declareExecutionHostRegistryWriter } from "@/lib/execution-host/hosts";
import { retryDigest } from "@/lib/agents/retry-guards";
import { defaultDeliveryPolicy } from "@/lib/runs/delivery-policy";
import { defaultExecutionPolicy } from "@/lib/runs/execution-policy";
import {
  declareCurrentTestDatabaseWriter,
  startBarePostgresTestDb,
} from "@/test-support/pg-container";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { qualificationFixture } from "@/test-support/task-qualification";
import { assertPredecessorCannotBoot } from "@/test-support/predecessor-boot";
import { mkdtempReal } from "@/test-support/worktree-test-root";

it("DB-EDGE-HPL-01 preserves retained owners and counts ambiguous physical execution on upgrade", async () => {
  const fixture = await startBarePostgresTestDb({
    databaseName: "stage_d_host_upgrade",
  });
  const migrationsFolder = resolve("lib/db/migrations");
  let predecessorRoot: string | null = null;
  let expansionRoot: string | null = null;
  let worktreeRoot: string | null = null;
  const legacyWriter = new Client({ connectionString: fixture.databaseUrl });

  try {
    predecessorRoot = await createMigrationRootBefore(
      migrationsFolder,
      "0457_stage_d_host_registry",
    );
    await migrate(fixture.db, { migrationsFolder: predecessorRoot });
    await declareCurrentTestDatabaseWriter(fixture);
    await legacyWriter.connect();
    await declareWriterCapability(legacyWriter);
    worktreeRoot = await mkdtempReal("maister-stage-d-launch-history-");
    const launchFixture = await seedTaskLaunchFixture(fixture, worktreeRoot);
    const { stdout: head } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: launchFixture.repo,
    });

    async function acceptLegacyIntent(number: number) {
      const taskId = randomUUID();

      await fixture.pool.query(
        `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, runner_id, launch_intent)
         VALUES ($1, $2, $5, 'Stage D retained intent', 'Preserve the frozen input', $3, $4, 'triage_then_launch')`,
        [
          taskId,
          launchFixture.projectId,
          launchFixture.flowId,
          launchFixture.runnerId,
          number,
        ],
      );
      // Freeze the predecessor's qualification without reading newer task columns.
      const {
        rows: [task],
      } = await legacyWriter.query<{
        revision: number;
        qualificationInputRevision: number;
        title: string;
        prompt: string;
        statementRevision: number | null;
        sourceVersion: string | null;
      }>(
        `UPDATE tasks SET qualification_revision_counter=1 WHERE id=$1
          RETURNING revision,qualification_input_revision AS "qualificationInputRevision",
          title,prompt,statement_revision AS "statementRevision",qualification_source_version AS "sourceVersion"`,
        [taskId],
      );
      const material = {
        projectId: launchFixture.projectId,
        taskId,
        title: task.title,
        prompt: task.prompt,
        statementRevision: task.statementRevision,
        sourceVersion: task.sourceVersion,
        target: "main",
        deliveryTarget: "main",
        clarifications: [],
      };
      const snapshot = { version: 2, number, ...material };
      const {
        rows: [assessment],
      } = await legacyWriter.query<{
        id: string;
        revision: number;
        input_digest: string;
        evidence_target: string;
        evidence_sha: string;
      }>(
        `INSERT INTO task_qualifications(id,project_id,task_id,revision,input_revision,input_digest,request_key,payload_digest,
           author_kind,author_identity,author_user_id,evidence_target,evidence_sha,value,routing,publication_state,published_at)
         VALUES($1,$2,$3,1,$4,$5,$6,$7,'user',$8,$8,'main',$9,$10,
           '{"flowId":null,"runnerId":null,"baseBranch":null,"enqueue":true}','accepted',clock_timestamp())
         RETURNING id,revision,input_digest,evidence_target,evidence_sha`,
        [
          randomUUID(),
          launchFixture.projectId,
          taskId,
          task.qualificationInputRevision,
          retryDigest({
            version: 1,
            ...material,
            inputRevision: task.qualificationInputRevision,
          }),
          randomUUID(),
          retryDigest(qualificationFixture()),
          launchFixture.userId,
          head.trim(),
          qualificationFixture(),
        ],
      );

      await legacyWriter.query(
        "UPDATE tasks SET current_qualification_id=$1,current_qualification_revision=1 WHERE id=$2",
        [assessment.id, taskId],
      );
      const {
        rows: [flow],
      } = await fixture.pool.query<{ enabled_revision_id: string }>(
        "SELECT enabled_revision_id FROM flows WHERE id=$1",
        [launchFixture.flowId],
      );
      const inputDigest = retryDigest(snapshot);
      const settings = {
        version: 2,
        kind: "flow",
        workspace: "worktree",
        agentId: null,
        definitionSha256: null,
        flowId: launchFixture.flowId,
        flowRefId: launchFixture.flowId,
        flowRevisionId: flow.enabled_revision_id,
        packageInstallId: null,
        sessions: [
          {
            sessionName: "default",
            runnerId: launchFixture.runnerId,
            runnerSnapshot: { id: launchFixture.runnerId },
            runnerConfigDigest: inputDigest,
          },
        ],
        baseBranch: assessment.evidence_target,
        targetBranch: assessment.evidence_target,
        baseCommit: assessment.evidence_sha,
        promotionMode: "local_merge",
        autoPromote: false,
        deliveryPolicy: defaultDeliveryPolicy(assessment.evidence_target),
        executionPolicy: defaultExecutionPolicy(),
        taskSettingsDigest: inputDigest,
        resolutionToken: inputDigest,
        capabilityResolutionDigest: inputDigest,
        resolvedCapabilitySet: {
          flowRevisionId: flow.enabled_revision_id,
          capabilities: [],
          mcps: [],
        },
      };
      const basis = {
        kind: "automatic",
        qualificationId: assessment.id,
        qualificationRevision: assessment.revision,
        qualificationInputDigest: assessment.input_digest,
        evidenceTarget: assessment.evidence_target,
        evidenceSha: assessment.evidence_sha,
      };
      const requestKey = randomUUID();
      const intentId = randomUUID();

      // Exercise the predecessor INSERT shape without asking the current binary to read later schema columns.
      await legacyWriter.query(
        `INSERT INTO task_launch_intents
        (id,project_id,task_id,principal_kind,principal_id,launch_source,operation,request_key,payload_digest,
          task_revision,input_revision,input_digest,input_snapshot,settings_digest,settings_snapshot,basis,due_at)
        VALUES ($1,$2,$3,'system','scheduler','scheduler','launch',$4,$5,$6,$7,$8,$9,$10,$11,$12,clock_timestamp())`,
        [
          intentId,
          launchFixture.projectId,
          taskId,
          requestKey,
          retryDigest({ taskId, requestKey }),
          task.revision,
          task.qualificationInputRevision,
          inputDigest,
          snapshot,
          retryDigest(settings),
          settings,
          basis,
        ],
      );

      return { intent: { intentId }, requestKey };
    }

    const { intent, requestKey } = await acceptLegacyIntent(1);
    const frozenIntent = async () =>
      (
        await fixture.pool.query<{ row: Record<string, unknown> }>(
          "SELECT to_jsonb(i) AS row FROM task_launch_intents i WHERE id = $1",
          [intent.intentId],
        )
      ).rows;
    const beforeIntent = await frozenIntent();

    const host = randomUUID();
    const project = randomUUID();
    const acceptedRun = randomUUID();
    const acceptedAssignment = randomUUID();
    const pendingRun = randomUUID();
    const pendingAssignment = randomUUID();
    const workspace = randomUUID();
    const command = randomUUID();

    await fixture.pool.query(
      `INSERT INTO projects (id, slug, name, repo_path, task_key)
       VALUES ($1, 'stage-d-fixture', 'Stage D upgrade', '/tmp/stage-d-fixture', 'STGD')`,
      [project],
    );
    await fixture.pool.query(
      `INSERT INTO execution_hosts (id, host_key, kind, display_name, transport, capabilities)
       VALUES ($1, 'eh_stage_d_predecessor', 'local_direct', 'Direct predecessor',
         '{"kind":"local_direct"}', '{"workspaceProtocol":[1]}')`,
      [host],
    );
    for (const [run, status, assignment] of [
      [acceptedRun, "Pending", acceptedAssignment],
      [pendingRun, "Pending", pendingAssignment],
    ]) {
      await fixture.pool.query(
        `INSERT INTO runs (id, project_id, run_kind, status, flow_version, flow_revision)
         VALUES ($1, $2, 'scratch', $3, 'scratch', 'manual')`,
        [run, project, status],
      );
      await fixture.pool.query(
        `INSERT INTO execution_assignments (id, run_id, execution_host_id, epoch, state, placement_reason)
         VALUES ($1, $2, $3, 1, 'active', 'launch')`,
        [assignment, run, host],
      );
      await fixture.pool.query(
        "UPDATE runs SET execution_assignment_id = $2 WHERE id = $1",
        [run, assignment],
      );
    }
    await fixture.pool.query(
      `INSERT INTO workspaces
         (id, project_id, run_id, branch, ownership_kind, execution_host_id,
          preparation_assignment_id, workspace_generation, workspace_input_digest)
       VALUES ($1, $2, $3, 'maister/retained', 'host_owned', $4, $5, 1, $6)`,
      [
        workspace,
        project,
        acceptedRun,
        host,
        acceptedAssignment,
        "a".repeat(64),
      ],
    );
    await fixture.pool.query(
      `INSERT INTO execution_commands
         (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch, kind,
          attempts, max_attempts, state, transport_state, target_session_id, payload)
       VALUES ($1, $2, $3, $4, 1, 'workspace.prepare', 1, 3, 'delivering', 'unknown', $5, jsonb_build_object('inputDigest', $6::text))`,
      [
        command,
        acceptedRun,
        acceptedAssignment,
        host,
        workspace,
        "a".repeat(64),
      ],
    );
    await fixture.db.transaction(async (tx) => {
      await declareExecutionHostRegistryWriter(tx);
      await tx.execute(sql`
        INSERT INTO execution_hosts (id, host_key, kind, display_name, transport, retired_at)
        VALUES (${randomUUID()}, 'eh_stage_d_peer', 'local_direct',
                'Configured peer', '{"kind":"local_direct","role":"secondary"}', NULL),
               (${randomUUID()}, 'eh_stage_d_retired', 'local_direct',
                'Retired host', '{"kind":"local_direct"}', now())
      `);
    });
    const registry = async () =>
      (await fixture.pool.query("SELECT * FROM execution_hosts ORDER BY id"))
        .rows;
    const originalRegistry = await registry();

    // A legacy worker could skip the debit whenever its capacity feature was not configured.
    await fixture.pool.query("DELETE FROM execution_host_slot_reservations");
    const retained = async () => {
      const result = await fixture.pool.query(
        `SELECT w.id, w.execution_host_id, w.workspace_generation, a.epoch,
                c.id AS command_id, c.transport_state
         FROM workspaces w JOIN execution_assignments a ON a.id=w.preparation_assignment_id
         JOIN execution_commands c ON c.execution_assignment_id=a.id WHERE w.id=$1`,
        [workspace],
      );

      return result.rows;
    };
    const before = await retained();

    expect(before).toEqual([
      {
        id: workspace,
        execution_host_id: host,
        workspace_generation: 1,
        epoch: 1,
        command_id: command,
        transport_state: "unknown",
      },
    ]);
    expect(
      (
        await fixture.pool.query(
          "SELECT to_regclass('execution_host_delivery') AS name",
        )
      ).rows[0],
    ).toEqual({ name: null });

    expansionRoot = await createMigrationRootBefore(
      migrationsFolder,
      STAGE_D_LAUNCH_REQUEST_VALIDATION,
    );
    await migrate(fixture.db, { migrationsFolder: expansionRoot });
    const worker = await fixture.pool.connect();

    try {
      await expect(
        backfillStageDLaunchRequestPage(drizzle(worker), 1),
      ).resolves.toEqual({
        afterIntentId: intent.intentId,
        scanned: "1",
        complete: false,
      });
      // v1 admissions remain authoritative even when their ID lands before
      // the current cursor. The mirror must commit in the admission itself.
      const late = await acceptLegacyIntent(2);

      expect(
        (
          await fixture.pool.query(
            "SELECT request_key, policy_version FROM task_launch_requests WHERE id = $1",
            [late.intent.intentId],
          )
        ).rows,
      ).toEqual([{ request_key: late.requestKey, policy_version: 1 }]);
      const comesAfter = late.intent.intentId > intent.intentId;

      await expect(
        backfillStageDLaunchRequestPage(fixture.db, 10),
      ).resolves.toEqual({
        afterIntentId: comesAfter ? late.intent.intentId : intent.intentId,
        scanned: comesAfter ? "2" : "1",
        complete: true,
      });
    } finally {
      worker.release();
    }
    await migrate(fixture.db, { migrationsFolder });
    await migrate(fixture.db, { migrationsFolder });
    await expect(findPendingMigrations(fixture.db)).resolves.toEqual([]);
    await expect(
      assertDatabaseNotAheadOfBinary(fixture.db),
    ).resolves.toBeUndefined();
    await assertPredecessorCannotBoot(fixture.databaseUrl, predecessorRoot);

    expect(await retained()).toEqual(before);
    expect(await registry()).toEqual(originalRegistry);
    expect(await frozenIntent()).toEqual(
      beforeIntent.map(({ row }) => ({
        row: {
          ...row,
          isolation_capture_version: null,
          execution_witness: null,
          agent_link_id: null,
        },
      })),
    );
    expect(
      (
        await fixture.pool.query(
          "SELECT request_key, policy_version, isolation_capture_version FROM task_launch_requests WHERE id = $1",
          [intent.intentId],
        )
      ).rows,
    ).toEqual([
      {
        request_key: requestKey,
        policy_version: 1,
        isolation_capture_version: null,
      },
    ]);
    expect(
      (
        await fixture.pool.query(
          "SELECT assignment_id FROM execution_host_slot_reservations",
        )
      ).rows,
    ).toEqual([{ assignment_id: acceptedAssignment }]);
    await fixture.pool.query(
      "UPDATE projects SET execution_host_auto_placement=true WHERE id = $1",
      [launchFixture.projectId],
    );
    await expect(acceptLegacyIntent(3)).rejects.toMatchObject({
      code: "23514",
      constraint: "stage_d_launch_policy_writer",
    });
    expect(
      (
        await fixture.pool.query(
          "SELECT count(*)::int AS count FROM task_launch_requests WHERE project_id=$1",
          [launchFixture.projectId],
        )
      ).rows,
    ).toEqual([{ count: 2 }]);
    const rejectedWriter = await fixture.db
      .transaction(async (tx) => {
        await declareExecutionHostRegistryWriter(tx);
        await tx.execute(sql`
        INSERT INTO execution_hosts (id, host_key, kind, display_name, transport)
        VALUES (${randomUUID()}, 'eh_stage_d_outbound', 'outbound', 'Outbound', '{"kind":"outbound"}')
      `);
      })
      .then(
        () => null,
        (error: unknown) => pgErrorOf(error),
      );

    expect(rejectedWriter).toMatchObject({
      code: "23514",
      constraint: "stage_d_host_registry_writer",
    });

    const enrolledHost = randomUUID();

    await fixture.db.transaction(async (tx) => {
      await declareExecutionHostRegistryWriter(tx);
      await tx.execute(sql`
        UPDATE execution_hosts SET retired_at = now() WHERE host_key = 'eh_stage_d_peer'
      `);
      await tx.execute(sql`
        UPDATE execution_hosts SET retired_at = now(), transport = '{"kind":"local_direct","role":"secondary"}'
        WHERE id = ${host}
      `);
    });
    await fixture.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.execute(sql`
        INSERT INTO execution_hosts (id, host_key, kind, display_name, transport)
        VALUES (${enrolledHost}, 'eh_stage_d_outbound', 'outbound', 'Outbound', '{"kind":"outbound"}')
      `);
    });
    await fixture.pool.query(
      "UPDATE projects SET execution_host_auto_placement=false, default_execution_host_id=$2 WHERE id=$1",
      [launchFixture.projectId, enrolledHost],
    );
    await expect(acceptLegacyIntent(4)).rejects.toMatchObject({
      code: "23514",
      constraint: "stage_d_launch_policy_writer",
    });
    await fixture.pool.query(
      "UPDATE projects SET default_execution_host_id=NULL WHERE id=$1",
      [launchFixture.projectId],
    );
    const compatible = await acceptLegacyIntent(5);

    expect(
      (
        await fixture.pool.query(
          "SELECT request_key, policy_version FROM task_launch_requests WHERE id=$1",
          [compatible.intent.intentId],
        )
      ).rows,
    ).toEqual([{ request_key: compatible.requestKey, policy_version: 1 }]);
  } finally {
    await legacyWriter.end();
    await fixture.stop();
    if (predecessorRoot)
      await rm(predecessorRoot, { recursive: true, force: true });
    if (expansionRoot)
      await rm(expansionRoot, { recursive: true, force: true });
    if (worktreeRoot) await rm(worktreeRoot, { recursive: true, force: true });
  }
}, 180_000);
