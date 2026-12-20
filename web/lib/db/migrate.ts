import type { PoolClient } from "pg";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import "@/lib/load-env";

import { rm } from "node:fs/promises";
import { join } from "node:path";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import pino from "pino";

import {
  findMainMigrationJournalEntry,
  findPendingMigrations,
  mainMigrationHash,
  mainMigrationLedgerHighWater,
  readMainMigrationJournal,
  assertDatabaseNotAheadOfBinary,
} from "./check-migrations";
import { configureMigrationSession } from "./migration-session";
import {
  backfillStageDLaunchRequestPage,
  STAGE_D_LAUNCH_REQUEST_VALIDATION,
} from "./stage-d-launch-backfill";
import {
  ALL_MIGRATION_STAGE_NAMES,
  EXECUTION_AB_STAGES,
  isExecutionAbStage,
  isExternalCutoverStage,
  isMigrationStage,
  planMigrationStage,
  type ExecutionAbStage,
  type MigrationStage,
} from "./migration-stages";
import {
  M43_CUTOVER_MIGRATION,
  readM43CutoverTelemetry,
  type M43CutoverTelemetry,
} from "./m43-cutover-telemetry";
import {
  createMigrationRootBefore,
  createMigrationRootThrough,
} from "./m43-cutover-migration-root";
import { maskDbUrl, resolvePostgresDbUrl } from "./postgres-url";

import { backfillAttentionPublicationPage } from "@/lib/notifications/attention-baseline";
import { backfillAgentActivityPage } from "@/lib/runs/agent-activity-backfill";
import { UPGRADE_MAINTENANCE_ENV } from "@/lib/maintenance/upgrade-fence";
import { MaisterError } from "@/lib/errors";
import {
  GRAPH_ONLY_CUTOVER_REASON,
  GRAPH_ONLY_CUTOVER_SOURCE,
} from "@/lib/domain-events/cutover";

const log = pino({ name: "db:migrate" });
const MIGRATIONS_FOLDER = "./lib/db/migrations";
const MIGRATIONS_DIR = join(process.cwd(), "lib/db/migrations");
const STAGE_B_DESTRUCTIVE_CUTOVER_MIGRATION = "0134_lovely_tarot";
const SCRATCH_VISIBILITY_CUTOVER = "0440_scratch_run_visibility";
const AGENT_EVENT_WRITER_CUTOVER = "0529_agent_event_writer_cutover";
const PERSONAL_DESTINATION_CUTOVER = "0537_personal_destination_cutover";

function canReadM43Telemetry(pending: readonly string[]): boolean {
  return pending[0] === M43_CUTOVER_MIGRATION;
}

function logM43CutoverTelemetry(telemetry: M43CutoverTelemetry): void {
  log.info(
    {
      migration: M43_CUTOVER_MIGRATION,
      candidateCount: telemetry.candidateCount,
      transitionedCount: telemetry.transitionedCount,
      nodeAttemptsClosed: telemetry.nodeAttemptsClosed,
      hitlRequestsCancelled: telemetry.hitlRequestsCancelled,
      assignmentsClosed: telemetry.assignmentsClosed,
      sessionsCleared: telemetry.sessionsCleared,
    },
    "M43 graph-only cut-over migration summary",
  );

  for (const candidate of telemetry.candidates) {
    log.warn(
      {
        migration: M43_CUTOVER_MIGRATION,
        runId: candidate.runId,
        priorStatus: candidate.priorStatus,
        reason: GRAPH_ONLY_CUTOVER_REASON,
        source: GRAPH_ONLY_CUTOVER_SOURCE,
      },
      "M43 graph-only cut-over transitioned run to Failed",
    );
  }
}

type MigrationDb = Parameters<typeof findPendingMigrations>[0] &
  Parameters<typeof migrate>[0];

async function assertDrainedDatabase(
  db: MigrationDb,
  migration: string,
  reason: string,
): Promise<void> {
  const [activity] = (
    await db.execute<{ otherSessions: number }>(sql`
      SELECT count(*)::integer AS "otherSessions"
      FROM pg_stat_activity
      WHERE datname = current_database()
        -- PostgreSQL can hide the backend type of sessions owned by another role.
        AND (backend_type IS NULL OR backend_type = 'client backend')
        AND pid <> pg_backend_pid()
    `)
  ).rows;

  if (activity.otherSessions > 0) {
    log.warn({ migration, reason, ...activity }, "cutover migration refused");
    throw new MaisterError(
      "PRECONDITION",
      `Migration ${migration} requires a drained database. Stop all previous Web processes, disconnect other database clients, then retry.`,
      { details: { reason, ...activity } },
    );
  }
  log.info({ migration }, "cutover migration has no other database sessions");
}

async function assertPersonalDestinationLeasesDrained(
  db: MigrationDb,
): Promise<void> {
  const [leases] = (
    await db.execute<{ activeLeases: number }>(sql`
      SELECT count(*)::integer AS "activeLeases"
      FROM webhook_deliveries d
      JOIN webhook_subscriptions w ON d.subscription_id = w.id
      WHERE w.owner_user_id IS NOT NULL
        AND d.status = 'pending'
        AND d.lease_expires_at > clock_timestamp()
    `)
  ).rows;

  if (leases.activeLeases > 0) {
    const reason = "personal_destination_cutover_requires_drained_leases";

    log.warn(
      { migration: PERSONAL_DESTINATION_CUTOVER, reason, ...leases },
      "personal destination cutover refused",
    );
    throw new MaisterError(
      "PRECONDITION",
      `Migration ${PERSONAL_DESTINATION_CUTOVER} requires drained personal webhook delivery leases. Stop legacy delivery workers and wait for active leases to expire before retrying.`,
      { details: { reason, ...leases } },
    );
  }
}

async function applyMainLineage(
  db: MigrationDb,
  pending: readonly string[],
  migrationsFolder: string = MIGRATIONS_FOLDER,
): Promise<void> {
  if (pending.includes(SCRATCH_VISIBILITY_CUTOVER)) {
    if (pending[0] !== SCRATCH_VISIBILITY_CUTOVER) {
      const root = await createMigrationRootBefore(
        MIGRATIONS_DIR,
        SCRATCH_VISIBILITY_CUTOVER,
      );

      try {
        await migrate(db, { migrationsFolder: root });
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    }

    await assertDrainedDatabase(
      db,
      SCRATCH_VISIBILITY_CUTOVER,
      "scratch_visibility_requires_drained_database",
    );
  }

  if (pending.includes(STAGE_D_LAUNCH_REQUEST_VALIDATION)) {
    const expansionRoot = await createMigrationRootBefore(
      MIGRATIONS_DIR,
      STAGE_D_LAUNCH_REQUEST_VALIDATION,
    );

    try {
      await migrate(db, { migrationsFolder: expansionRoot });
    } finally {
      await rm(expansionRoot, { force: true, recursive: true });
    }

    while (!(await backfillStageDLaunchRequestPage(db, 1000)).complete) {
      // The cursor and mirrored rows commit together after each page.
    }
  }

  if (pending.includes(AGENT_EVENT_WRITER_CUTOVER)) {
    const remainingBefore0529 = await findPendingMigrations(db);

    if (remainingBefore0529[0] !== AGENT_EVENT_WRITER_CUTOVER) {
      const root = await createMigrationRootBefore(
        MIGRATIONS_DIR,
        AGENT_EVENT_WRITER_CUTOVER,
      );

      try {
        await migrate(db, { migrationsFolder: root });
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    }

    // Pre-run backfill outside ACCESS EXCLUSIVE so 0529's locked catch-up is bounded.
    await db.execute(sql`SELECT backfill_agent_event_claims()`);
    await assertDrainedDatabase(
      db,
      AGENT_EVENT_WRITER_CUTOVER,
      "agent_event_cutover_requires_drained_database",
    );
  }

  if (pending.includes(PERSONAL_DESTINATION_CUTOVER)) {
    const remainingBefore0537 = await findPendingMigrations(db);

    if (remainingBefore0537[0] !== PERSONAL_DESTINATION_CUTOVER) {
      const root = await createMigrationRootBefore(
        MIGRATIONS_DIR,
        PERSONAL_DESTINATION_CUTOVER,
      );

      try {
        await migrate(db, { migrationsFolder: root });
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    }

    await assertDrainedDatabase(
      db,
      PERSONAL_DESTINATION_CUTOVER,
      "personal_destination_cutover_requires_drained_database",
    );
    await assertPersonalDestinationLeasesDrained(db);
  }

  await migrate(db, { migrationsFolder });
}

// D9 step 2: the destructive stages remove the compatibility state an active
// legacy run still reads. Migration 0134 carries the same guard; refusing here
// first reports the bounded count and the remediation instead of aborting a
// half-applied chain on a raised exception.
async function assertLegacyWorkDrained(
  db: MigrationDb,
  stage: ExecutionAbStage,
): Promise<void> {
  const active = await db.execute(
    sql`SELECT id FROM runs
        WHERE execution_data_plane_mode = 'legacy_file_v1'
          AND status NOT IN ('Done', 'Failed', 'Crashed', 'Abandoned')
        ORDER BY id`,
  );

  if (active.rows.length === 0) return;

  const runIds = active.rows.slice(0, 5).map((row) => String(row.id));

  log.error(
    {
      stage,
      reason: "active_legacy_work",
      unresolvedCount: active.rows.length,
      runIds,
      remediation: `drain or terminate every active legacy run before ${stage}; ${UPGRADE_MAINTENANCE_ENV}=1 keeps the installation from admitting new ones`,
    },
    "staged migration refused",
  );

  throw new Error(
    `${stage} refused (active_legacy_work): ${active.rows.length} legacy run(s) are not terminal`,
  );
}

function parseStageArgument(argv: readonly string[]): MigrationStage | null {
  const index = argv.findIndex(
    (arg) => arg === "--stage" || arg.startsWith("--stage="),
  );

  if (index < 0) {
    const unknown = argv.filter((arg) => arg.startsWith("-"));

    if (unknown.length > 0) {
      throw new Error(
        `unknown migration argument ${unknown[0]}; the only supported flag is --stage <${ALL_MIGRATION_STAGE_NAMES.join("|")}>`,
      );
    }

    return null;
  }

  const arg = argv[index];
  const value = arg.startsWith("--stage=")
    ? arg.slice("--stage=".length)
    : (argv[index + 1] ?? "");

  if (!isMigrationStage(value)) {
    throw new Error(
      `unknown migration stage ${JSON.stringify(value)}; expected one of ${ALL_MIGRATION_STAGE_NAMES.join(", ")}`,
    );
  }

  return value;
}

// One stage does one operation: it applies exactly the migrations its boundary
// covers, proves the withheld ones are still pending, and refuses instead of
// guessing when the ledger disagrees with the journal.
async function applyExecutionAbStage(
  db: MigrationDb,
  stage: MigrationStage,
): Promise<void> {
  const plan = planMigrationStage({
    stage,
    journal: readMainMigrationJournal(),
    pending: await findPendingMigrations(db),
    ledgerHighWater: await mainMigrationLedgerHighWater(db),
  });

  if (plan.outcome === "refused") {
    log.error(
      {
        stage,
        reason: plan.reason,
        blockedTags: plan.blockedTags,
        remediation: plan.remediation,
      },
      "staged migration refused",
    );

    throw new Error(`${stage} refused (${plan.reason}): ${plan.remediation}`);
  }

  if (plan.outcome === "satisfied") {
    log.info(
      { stage, boundaryTag: plan.boundaryTag },
      "staged migrations already committed",
    );

    return;
  }

  if (isExecutionAbStage(stage)) {
    if (EXECUTION_AB_STAGES[stage].requiresDrainedLegacyWork) {
      await assertLegacyWorkDrained(db, stage);
    }
  } else if (isExternalCutoverStage(stage)) {
    if (plan.plannedTags.includes("0134_lovely_tarot")) {
      await assertLegacyWorkDrained(db, "execution-ab-associations");
    }
  }

  log.info(
    {
      stage,
      boundaryTag: plan.boundaryTag,
      plannedMigrations: plan.plannedTags.map((tag) => ({
        tag,
        hash: mainMigrationHash(tag),
      })),
      withheldTags: plan.withheldTags,
    },
    "applying staged migrations",
  );

  let stageRoot: string | null = null;

  try {
    stageRoot = plan.boundaryTag
      ? await createMigrationRootThrough(MIGRATIONS_DIR, plan.boundaryTag)
      : null;
    await applyMainLineage(db, plan.plannedTags, stageRoot ?? MIGRATIONS_FOLDER);
  } finally {
    if (stageRoot) await rm(stageRoot, { force: true, recursive: true });
  }

  const remaining = await findPendingMigrations(db);
  const unapplied = plan.plannedTags.filter((tag) => remaining.includes(tag));
  const escaped = plan.withheldTags.filter((tag) => !remaining.includes(tag));

  if (unapplied.length > 0 || escaped.length > 0) {
    throw new Error(
      `${stage} did not hold its boundary: unapplied=${JSON.stringify(unapplied)} escaped=${JSON.stringify(escaped)}`,
    );
  }

  log.info(
    {
      stage,
      appliedTags: plan.plannedTags,
      withheldTags: plan.withheldTags,
      unresolvedCount: remaining.length,
    },
    "staged migrations committed",
  );
}

async function main(): Promise<void> {
  const stage = parseStageArgument(process.argv.slice(2));
  const url = resolvePostgresDbUrl();

  log.info(
    { driver: "postgres", url: maskDbUrl(url), stage },
    "running migrations",
  );
  const pool = new Pool({ connectionString: url });

  let client: PoolClient | undefined;
  let preM43MigrationRoot: string | null = null;
  let preStageBMigrationRoot: string | null = null;
  let m43TelemetryLogged = false;

  try {
    client = await pool.connect();
    await configureMigrationSession(client);
    const db = drizzle(client);

    await assertDatabaseNotAheadOfBinary(db);
    const pending = await findPendingMigrations(db);
    const m43Pending = pending.includes(M43_CUTOVER_MIGRATION);
    const m43Entry = findMainMigrationJournalEntry(M43_CUTOVER_MIGRATION);

    if (!m43Entry) {
      throw new Error(
        `migration journal does not contain ${M43_CUTOVER_MIGRATION}`,
      );
    }

    if (m43Pending) {
      const highWater = await mainMigrationLedgerHighWater(db);

      if (highWater !== null && highWater >= m43Entry.when) {
        throw new Error(
          `cannot run ${M43_CUTOVER_MIGRATION}: its hash is missing but migration ledger high-water ${highWater} is at or after journal timestamp ${m43Entry.when}; repair the migration ledger before retrying`,
        );
      }
    }

    if (m43Pending && !canReadM43Telemetry(pending)) {
      preM43MigrationRoot = await createMigrationRootBefore(
        MIGRATIONS_DIR,
        M43_CUTOVER_MIGRATION,
      );
      await migrate(db, { migrationsFolder: preM43MigrationRoot });

      const remaining = await findPendingMigrations(db);

      if (remaining[0] !== M43_CUTOVER_MIGRATION) {
        throw new Error(
          `cannot capture M43 cut-over telemetry: expected ${M43_CUTOVER_MIGRATION} to be next, found ${remaining[0] ?? "no pending migration"}`,
        );
      }
    }

    const m43Telemetry = m43Pending ? await readM43CutoverTelemetry(db) : null;

    if (stage) {
      await applyExecutionAbStage(db, stage);

      if (m43Telemetry) logM43CutoverTelemetry(m43Telemetry);

      log.info({ stage }, "migrations done");

      return;
    }

    if (
      pending.includes(STAGE_B_DESTRUCTIVE_CUTOVER_MIGRATION) &&
      pending[0] !== STAGE_B_DESTRUCTIVE_CUTOVER_MIGRATION
    ) {
      preStageBMigrationRoot = await createMigrationRootBefore(
        MIGRATIONS_DIR,
        STAGE_B_DESTRUCTIVE_CUTOVER_MIGRATION,
      );
      await migrate(db, { migrationsFolder: preStageBMigrationRoot });

      if (m43Telemetry) {
        logM43CutoverTelemetry(m43Telemetry);
        m43TelemetryLogged = true;
      }

      const remaining = await findPendingMigrations(db);

      if (remaining[0] !== STAGE_B_DESTRUCTIVE_CUTOVER_MIGRATION) {
        throw new Error(
          `cannot stage the Stage B data-plane cut-over: expected ${STAGE_B_DESTRUCTIVE_CUTOVER_MIGRATION} to be next, found ${remaining[0] ?? "no pending migration"}`,
        );
      }

      log.info(
        { nextMigration: STAGE_B_DESTRUCTIVE_CUTOVER_MIGRATION },
        "Stage B additive data-plane migrations committed; validating destructive preservation cut-over",
      );
    }

    const pendingToApply =
      preM43MigrationRoot || preStageBMigrationRoot
        ? await findPendingMigrations(db)
        : pending;

    await applyMainLineage(db, pendingToApply);

    if (pendingToApply.length > 0) {
      log.info(
        {
          appliedCount: pendingToApply.length,
          appliedTags: pendingToApply,
        },
        "[DbMigrate] applied pending main migrations",
      );
    }

    while (
      !(await backfillAgentActivityPage(db as unknown as ExecutionDb, 100))
        .complete
    ) {
      // Each page commits its own durable restart cursor.
    }

    while (
      !(await backfillAttentionPublicationPage(db as unknown as ExecutionDb))
        .complete
    ) {
      // Insert-only pages preserve a newer publisher baseline on restart.
    }

    if (m43Telemetry && !m43TelemetryLogged) {
      logM43CutoverTelemetry(m43Telemetry);
    }

    log.info("migrations done");
  } finally {
    try {
      if (preM43MigrationRoot) {
        await rm(preM43MigrationRoot, { force: true, recursive: true });
      }
      if (preStageBMigrationRoot) {
        await rm(preStageBMigrationRoot, { force: true, recursive: true });
      }
    } finally {
      client?.release();
      await pool.end();
    }
  }
}

main().catch((err) => {
  log.error({ err }, "migration failed");
  process.exit(1);
});
