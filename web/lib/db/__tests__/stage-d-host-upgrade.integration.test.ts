import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { expect, it } from "vitest";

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
import {
  acceptAutomaticTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { prepareTaskQualification } from "@/lib/tasks/qualification";
import {
  declareCurrentTestDatabaseWriter,
  startBarePostgresTestDb,
} from "@/test-support/pg-container";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { qualificationFixture } from "@/test-support/task-qualification";
import { mkdtempReal } from "@/test-support/worktree-test-root";

const execFileAsync = promisify(execFile);

async function assertPredecessorCannotBoot(
  databaseUrl: string,
  journal: string,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "maister-stage-d-predecessor-"));
  const dbRoot = join(root, "lib/db");
  const module = pathToFileURL(resolve("lib/db/check-migrations.ts")).href;
  const registerShim = pathToFileURL(
    resolve("scripts/_register-shim.mjs"),
  ).href;
  try {
    await mkdir(dbRoot, { recursive: true });
    await symlink(journal, join(dbRoot, "migrations"), "dir");
    await expect(
      execFileAsync(
        process.execPath,
        [
          "--import",
          registerShim,
          "--import",
          import.meta.resolve("tsx"),
          "--input-type=module",
          "--eval",
          `
        import pg from ${JSON.stringify(import.meta.resolve("pg"))};
        import { drizzle } from ${JSON.stringify(import.meta.resolve("drizzle-orm/node-postgres"))};
        import { assertDatabaseNotAheadOfBinary } from ${JSON.stringify(module)};
        const pool = new pg.Pool({ connectionString: process.env.DB_URL });
        try {
          await assertDatabaseNotAheadOfBinary(drizzle(pool));
        } finally {
          await pool.end();
        }
      `,
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            DB_URL: databaseUrl,
            TSX_TSCONFIG_PATH: resolve("tsconfig.json"),
          },
        },
      ),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("database is ahead of this binary"),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it("DB-EDGE-HPL-01 preserves retained owners and counts ambiguous physical execution on upgrade", async () => {
  const fixture = await startBarePostgresTestDb({
    databaseName: "stage_d_host_upgrade",
  });
  const migrationsFolder = resolve("lib/db/migrations");
  let predecessorRoot: string | null = null;
  let expansionRoot: string | null = null;
  let worktreeRoot: string | null = null;

  try {
    predecessorRoot = await createMigrationRootBefore(
      migrationsFolder,
      "0435_stage_d_host_registry",
    );
    await migrate(fixture.db, { migrationsFolder: predecessorRoot });
    await declareCurrentTestDatabaseWriter(fixture);
    worktreeRoot = await mkdtempReal("maister-stage-d-launch-history-");
    const launchFixture = await seedTaskLaunchFixture(fixture, worktreeRoot);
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
      const qualification = await prepareTaskQualification(fixture.db, {
        projectId: launchFixture.projectId,
        taskId,
        author: {
          kind: "user",
          identity: launchFixture.userId,
          userId: launchFixture.userId,
        },
        request: {
          requestKey: randomUUID(),
          expectedInputRevision: 1,
          expectedQualificationRevision: null,
          qualification: qualificationFixture(),
          enqueue: true,
        },
      });
      await fixture.db.transaction(qualification.apply);
      const {
        rows: [task],
      } = await fixture.pool.query<{ revision: number }>(
        "SELECT revision FROM tasks WHERE id = $1",
        [taskId],
      );
      const requestKey = randomUUID();
      const intent = await acceptAutomaticTaskLaunch(
        fixture.db,
        {
          taskId,
          expectedTaskRevision: task.revision,
          expectedSettingsToken: await taskLaunchSettingsToken(
            fixture.db,
            taskId,
          ),
        },
        requestKey,
      );
      return { intent, requestKey };
    }

    const { intent, requestKey } = await acceptLegacyIntent(1);
    const frozenIntent = async () =>
      (
        await fixture.pool.query(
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
    expect(await frozenIntent()).toEqual(beforeIntent);
    expect(
      (
        await fixture.pool.query(
          "SELECT request_key, policy_version FROM task_launch_requests WHERE id = $1",
          [intent.intentId],
        )
      ).rows,
    ).toEqual([{ request_key: requestKey, policy_version: 1 }]);
    expect(
      (
        await fixture.pool.query(
          "SELECT assignment_id FROM execution_host_slot_reservations",
        )
      ).rows,
    ).toEqual([{ assignment_id: acceptedAssignment }]);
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
  } finally {
    await fixture.stop();
    if (predecessorRoot)
      await rm(predecessorRoot, { recursive: true, force: true });
    if (expansionRoot)
      await rm(expansionRoot, { recursive: true, force: true });
    if (worktreeRoot) await rm(worktreeRoot, { recursive: true, force: true });
  }
}, 180_000);
