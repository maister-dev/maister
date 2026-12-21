import type { AgentTriggerClaim } from "@/lib/agents/trigger-attempts";
import type { ScheduledAgentRequestSnapshot } from "@/lib/agents/scheduled-request";
import type { DomainEventRow } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  claimCronAgentAttempt,
  claimEventAgentAttempt,
  assertProjectAgentTriggerClaim,
  reconcileAgentTriggerAttempts,
} from "@/lib/agents/trigger-attempts";
import {
  GRAPH_ONLY_CUTOVER_REASON,
  GRAPH_ONLY_CUTOVER_SOURCE,
} from "@/lib/domain-events/cutover";
import { loadAgentContext } from "@/lib/agents/launch";
import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";
import { agentsErrorResponse } from "@/lib/agents/admin-shared";
import { domainEvents, users } from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { seedScratchRun } from "@/test-support/execution-host-seed";
import { initRepo } from "@/test-support/git-fixture";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const logLines = vi.hoisted(
  () => [] as Array<{ level: string; payload: unknown; message: unknown }>,
);

vi.mock("pino", () => {
  const record = (level: string) => (payload: unknown, message?: unknown) => {
    logLines.push({ level, payload, message });
  };
  const logger = {
    info: record("info"),
    error: record("error"),
    warn: record("warn"),
    debug: record("debug"),
    trace: record("trace"),
    fatal: record("fatal"),
    child: () => logger,
    level: "info",
  };

  return { default: () => logger };
});

let testDatabase: StartedPostgresTestDb;
let template: PostgresTestDbTemplate;
let pool: Pool;
let db: NodePgDatabase;
let projectId: string;
let agentsRoot: string;

let triggers: typeof import("@/lib/agents/triggers");
let launchModule: typeof import("@/lib/agents/launch");

const exec = promisify(execFile);

beforeAll(async () => {
  // Definitions live wherever `agents.source_path` points (ADR-089 rework:
  // an installed package dir in prod; a plain tmp dir here).
  agentsRoot = await mkdtemp(path.join(os.tmpdir(), "maister-trig-"));

  template = await startMainPostgresTestDbTemplate({
    databaseName: "maister_test",
  });

  triggers = await import("@/lib/agents/triggers");
  launchModule = await import("@/lib/agents/launch");
}, 180_000);

afterAll(async () => {
  await template?.stop();
  if (agentsRoot) await rm(agentsRoot, { recursive: true, force: true });
});

afterEach(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  logLines.length = 0;
  testDatabase = await template.createDatabase();
  pool = testDatabase.pool;
  db = testDatabase.db;
  // Every real launch places the Run. Its durable command evidence belongs to this case.
  await fakeExecutionHosts(db);

  projectId = randomUUID();
  await pool.query(
    `INSERT INTO "projects" ("id", "slug", "name", "repo_path", "main_branch", "branch_prefix", "maister_yaml_path", "task_key")
     VALUES ($1, $2, 'P', $3, 'main', 'maister/', '/tmp/maister.yaml', $4)`,
    [
      projectId,
      `p-${projectId.slice(0, 8)}`,
      `/repos/${projectId}`,
      `K${projectId
        .replace(/[^0-9A-Za-z]/g, "")
        .slice(0, 7)
        .toUpperCase()}`,
    ],
  );

  // RD4: the REAL launch path resolves the effective definition through the
  // project's pinned package — provision the test-pkg chain (revision row
  // pointing at agentsRoot + an Enabled/trusted flows pin).
  const revisionId = randomUUID();

  await pool.query(
    `INSERT INTO "flow_revisions"
       ("id", "flow_ref_id", "source", "version_label", "resolved_revision",
        "manifest_digest", "manifest", "schema_version", "installed_path", "package_status")
     VALUES ($1, 'test-pkg', 'github.com/acme/test-pkg', 'v1.0.0', 'rev-1',
             'digest', '{}'::jsonb, 1, $2, 'Installed')`,
    [revisionId, agentsRoot],
  );
  await pool.query(
    `INSERT INTO "flows"
       ("id", "project_id", "flow_ref_id", "source", "version", "installed_path",
        "manifest", "schema_version", "enabled_revision_id", "enablement_state",
        "trust_status", "version_binding")
     VALUES ($1, $2, 'test-pkg', 'github.com/acme/test-pkg', 'v1.0.0', $3,
             '{}'::jsonb, 1, $4, 'Enabled', 'trusted', 'pinned')`,
    [randomUUID(), projectId, agentsRoot, revisionId],
  );

  // (ADR-106) The package-anchored chain the REAL launch path resolves
  // through: an attached, trusted, Installed package_install at agentsRoot.
  const packageInstallId = randomUUID();

  await pool.query(
    `INSERT INTO "package_installs"
       ("id", "source_url", "name", "version_label", "resolved_revision",
        "manifest", "manifest_digest", "installed_path", "package_status", "trust_status")
     VALUES ($1, 'github.com/acme/test-pkg', 'test-pkg', 'v1.0.0', 'rev-pkg-1',
             '{"spec":{"name":"test-pkg","compat":{"engine_min":"3.9.0"},"flows":[]},"inventory":{"platformAgents":[]}}'::jsonb, 'digest', $2, 'Installed', 'trusted')`,
    [packageInstallId, agentsRoot],
  );
  await pool.query(
    `INSERT INTO "project_package_attachments"
       ("id", "project_id", "package_install_id", "package_name")
     VALUES ($1, $2, $3, 'test-pkg')`,
    [randomUUID(), projectId, packageInstallId],
  );

  // The consumer tests exercise the REAL launch path (the partial-unique
  // claim), so the runner chain must resolve: seed a ready default runner.
  await pool.query(
    `INSERT INTO "platform_acp_runners" ("id", "adapter", "capability_agent", "model", "provider", "readiness_status")
     VALUES ('trig-runner', 'claude', 'claude', 'claude-sonnet-4-6', '{"kind":"anthropic"}'::jsonb, 'Ready')
     ON CONFLICT (id) DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO "platform_runtime_settings" ("id", "default_runner_id")
     VALUES ('singleton', 'trig-runner')
     ON CONFLICT (id) DO UPDATE SET "default_runner_id" = 'trig-runner'`,
  );
});

// Seeds the definition file inside the fixture package dir + the catalog
// index row + the project link; returns the package-qualified id.
async function seedAgent(args: {
  id: string;
  triggers: string[];
  workspace?: string;
  riskTier?: string;
  kind?: "code_delivery" | "operational";
}): Promise<string> {
  const qualifiedId = `test-pkg:${args.id}`;
  const workspace = args.workspace ?? "none";
  const riskTier = args.riskTier ?? "read_only";

  await mkdir(path.join(agentsRoot, "maister-agents"), { recursive: true });
  await writeFile(
    path.join(agentsRoot, "maister-agents", `${args.id}.md`),
    `---
name: ${args.id}
description: d
${args.kind ? `kind: ${args.kind}\n` : ""}${args.kind === "operational" ? "completion: {contract: operational_v1}\n" : ""}
workspace: ${workspace}
mode: session
triggers:
${args.triggers.map((t) => `  - ${t}`).join("\n")}
risk_tier: ${riskTier}
---
${args.kind === "operational" ? "Read the task and comment context, then report the result through operational_v1 without changing project code." : "Do the thing."}
`,
    "utf8",
  );

  await pool.query(
    `INSERT INTO "agents" ("id", "package_name", "version_label", "origin", "name", "description", "workspace", "mode", "triggers", "risk_tier", "source_path")
     VALUES ($1, 'test-pkg', 'v1.0.0', 'git', $2, 'd', $5, 'session', $3::jsonb, $6, $4)`,
    [
      qualifiedId,
      args.id,
      JSON.stringify(args.triggers),
      path.join(agentsRoot, "maister-agents", `${args.id}.md`),
      workspace,
      riskTier,
    ],
  );
  await pool.query(
    `INSERT INTO "agent_project_links" ("id", "agent_id", "project_id") VALUES ($1, $2, $3)`,
    [randomUUID(), qualifiedId, projectId],
  );

  return qualifiedId;
}

function fakeEvent(overrides: Partial<DomainEventRow>): DomainEventRow {
  return {
    id: 1n as unknown as DomainEventRow["id"],
    kind: "task.created",
    projectId,
    taskId: null,
    runId: null,
    actorType: "user",
    actorId: randomUUID(),
    payload: { title: "t" },
    occurredAt: new Date(),
    createdAt: new Date(),
    txId: "0" as unknown as DomainEventRow["txId"],
    ...overrides,
  } as DomainEventRow;
}

function triggerFailureDetails(): string {
  return JSON.stringify(
    logLines
      .filter(({ level }) => level === "warn" || level === "error")
      .map(({ message, payload }) => {
        const fields = payload as Record<string, unknown> | null;

        return {
          message,
          code: fields?.code,
          reason: fields?.reason,
          error: fields?.err,
        };
      }),
  );
}

/** Persist a new owned input event; its actor is provenance, never launch authority. */
async function persistTaskEvent(
  event: DomainEventRow,
): Promise<DomainEventRow> {
  const [stored] = await testDatabase.db
    .insert(domainEvents)
    .values({
      kind: event.kind,
      projectId: event.projectId,
      taskId: event.taskId,
      runId: event.runId,
      actorType: event.actorType,
      actorId: event.actorId,
      payload: event.payload,
      occurredAt: event.occurredAt,
    })
    .returning();

  return stored;
}

async function seedTask(): Promise<string> {
  const taskId = randomUUID();

  await pool.query(
    `INSERT INTO "tasks" ("id", "project_id", "number", "title", "prompt")
     VALUES ($1, $2, $3, 'Clarify deployment', 'Deploy the service')`,
    [taskId, projectId, Math.trunc(Math.random() * 1e9) + 1],
  );

  return taskId;
}

async function seedClaimReceipt(
  claim: AgentTriggerClaim,
  snapshot: ScheduledAgentRequestSnapshot | null,
): Promise<void> {
  assertProjectAgentTriggerClaim(claim);

  const context = await loadAgentContext(testDatabase.db, {
    agentId: claim.sourceAgentId,
    projectId: claim.projectId,
    trigger: { source: "cron" },
  });
  const activity = buildAgentActivitySnapshot(
    claim.sourceAgentId,
    context.effective,
  );

  await pool.query(
    "INSERT INTO runs(id,project_id,agent_id,source_agent_id,run_kind,status,flow_version,scheduled_request_snapshot,agent_activity_snapshot,launched_at,activity_sort_at,activity_timestamp_provenance) VALUES ($1,$2,$3,$3,'agent','Pending','agent',$4::jsonb,$5::jsonb,now(),now(),'launch')",
    [
      claim.reservedRunId,
      claim.projectId,
      claim.sourceAgentId,
      JSON.stringify(snapshot),
      JSON.stringify(activity),
    ],
  );
}

describe("agent cron dispatcher (agent_tick.dispatcher)", () => {
  it("defers a full malformed due page so the next bounded tick can admit healthy work", async () => {
    const agentId = await seedAgent({ id: "poison-page", triggers: ["cron"] });
    const now = new Date();
    const launched: string[] = [];
    const launch = async (input: {
      agentId: string;
    }): Promise<{ runId: string; status: "Running" }> => {
      launched.push(input.agentId);

      return { runId: randomUUID(), status: "Running" };
    };

    await pool.query(
      "INSERT INTO agent_schedules(id,agent_id,project_id,trigger_type,cron_expr,timezone,next_fire_at,request_at_launch) SELECT gen_random_uuid()::text,$1,$2,'cron','invalid expression','UTC',$3,'private-poison-request' FROM generate_series(1,25)",
      [agentId, projectId, new Date(now.getTime() - 2000)],
    );
    await pool.query(
      "INSERT INTO agent_schedules(id,agent_id,project_id,trigger_type,cron_expr,timezone,next_fire_at) VALUES($1,$2,$3,'cron','* * * * *','UTC',$4)",
      [randomUUID(), agentId, projectId, new Date(now.getTime() - 1000)],
    );
    expect(
      await triggers.dispatchDueAgentSchedules({ db, now, launch }),
    ).toMatchObject({ due: 25, refused: 25, claimed: 0 });
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS count FROM agent_schedules WHERE project_id=$1 AND cron_expr='invalid expression' AND next_fire_at>$2 AND last_outcome='refused' AND last_error_code='CONFIG'",
          [projectId, now],
        )
      ).rows,
    ).toEqual([{ count: 25 }]);
    expect(
      await triggers.dispatchDueAgentSchedules({ db, now, launch }),
    ).toMatchObject({ due: 1, launched: 1, claimed: 1 });
    expect(launched).toEqual([agentId]);
    expect(JSON.stringify(logLines)).not.toContain("private-poison-request");
  });

  it.each(["edit", "delete"] as const)(
    "captures the committed input when %s wins before claim",
    async (mutation) => {
      const agentId = await seedAgent({
        id: "request-claim",
        triggers: ["cron"],
      });
      const scheduleId = randomUUID();
      const now = new Date();

      await pool.query(
        "INSERT INTO agent_schedules(id,agent_id,project_id,trigger_type,cron_expr,timezone,next_fire_at,request_at_launch) VALUES($1,$2,$3,'cron','* * * * *','UTC',$4,'original')",
        [scheduleId, agentId, projectId, now],
      );
      const writer = await pool.connect();
      let pending: ReturnType<typeof claimCronAgentAttempt>;

      await writer.query("BEGIN");
      try {
        await writer.query(
          mutation === "edit"
            ? "UPDATE agent_schedules SET request_at_launch='committed current request' WHERE id=$1"
            : "DELETE FROM agent_schedules WHERE id=$1",
          [scheduleId],
        );
        pending = claimCronAgentAttempt(
          testDatabase.db,
          scheduleId,
          now,
          new Date(now.getTime() + 60_000),
        );
        await expect
          .poll(
            async () =>
              (
                await pool.query(
                  "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'update %agent_schedules%') AS blocked",
                )
              ).rows[0].blocked,
            { timeout: 5000 },
          )
          .toBe(true);
      } finally {
        await writer.query("COMMIT");
        writer.release();
      }
      const claim = await pending!;

      if (mutation === "delete") {
        expect(claim).toBeNull();
        expect(
          (
            await pool.query(
              "SELECT id FROM agent_trigger_attempts WHERE schedule_id=$1",
              [scheduleId],
            )
          ).rows,
        ).toEqual([]);

        return;
      }
      expect(claim?.scheduledRequestSnapshot).toEqual({
        version: 1,
        scheduleId,
        triggerAttemptId: claim!.id,
        requestAtLaunch: "committed current request",
      });
      await pool.query("DELETE FROM agent_schedules WHERE id=$1", [scheduleId]);
      const retained = await pool.query(
        "SELECT scheduled_request_snapshot FROM agent_trigger_attempts WHERE id=$1",
        [claim!.id],
      );

      expect(retained.rows[0].scheduled_request_snapshot).toEqual(
        claim!.scheduledRequestSnapshot,
      );
      await expect(
        pool.query(
          "UPDATE agent_trigger_attempts SET scheduled_request_snapshot=NULL WHERE id=$1",
          [claim!.id],
        ),
      ).rejects.toMatchObject({
        constraint: "agent_trigger_attempt_identity_immutable",
      });
    },
  );

  it.each(["edit", "delete"] as const)(
    "keeps the original claim when a concurrent %s waits for its commit",
    async (mutation) => {
      const agentId = await seedAgent({
        id: "claim-before-mutation",
        triggers: ["cron"],
      });
      const scheduleId = randomUUID();
      const now = new Date();
      const next = new Date(now.getTime() + 60_000);

      await pool.query(
        "INSERT INTO agent_schedules(id,agent_id,project_id,trigger_type,cron_expr,timezone,next_fire_at,request_at_launch) VALUES($1,$2,$3,'cron','* * * * *','UTC',$4,'claimed original request')",
        [scheduleId, agentId, projectId, now],
      );
      const writer = await pool.connect();
      const writerPid = (await writer.query("SELECT pg_backend_pid() AS pid"))
        .rows[0].pid as number;
      let mutationWrite: Promise<unknown> | undefined;

      await writer.query("BEGIN");
      try {
        const claim = await (
          testDatabase.db as unknown as ExecutionDb
        ).transaction(async (tx) => {
          const captured = await claimCronAgentAttempt(
            tx,
            scheduleId,
            now,
            next,
          );

          expect(captured).not.toBeNull();
          mutationWrite = writer.query(
            mutation === "edit"
              ? "UPDATE agent_schedules SET request_at_launch='future request' WHERE id=$1"
              : "DELETE FROM agent_schedules WHERE id=$1",
            [scheduleId],
          );
          await expect
            .poll(
              async () =>
                (
                  await pool.query(
                    "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS blocked",
                    [writerPid],
                  )
                ).rows[0].blocked,
              { timeout: 5000 },
            )
            .toBe(true);

          return captured!;
        });

        expect(mutationWrite).toBeDefined();
        await mutationWrite;
        await writer.query("COMMIT");
        const retained = (
          await pool.query(
            "SELECT scheduled_request_snapshot FROM agent_trigger_attempts WHERE id=$1",
            [claim.id],
          )
        ).rows[0];

        expect(retained.scheduled_request_snapshot).toEqual({
          version: 1,
          scheduleId,
          triggerAttemptId: claim.id,
          requestAtLaunch: "claimed original request",
        });
        const desired = (
          await pool.query(
            "SELECT request_at_launch,next_fire_at FROM agent_schedules WHERE id=$1",
            [scheduleId],
          )
        ).rows;

        expect(desired).toEqual(
          mutation === "edit"
            ? [{ request_at_launch: "future request", next_fire_at: next }]
            : [],
        );
      } finally {
        await writer.query("ROLLBACK");
        writer.release();
      }
    },
  );

  it("IT-UX-21 rolls back the scheduled fire when its durable attempt cannot be written", async () => {
    const agentId = await seedAgent({
      id: "atomic-attempt",
      triggers: ["cron"],
    });
    const scheduleId = randomUUID();
    const now = new Date();

    await pool.query(
      "INSERT INTO agent_schedules(id,agent_id,project_id,trigger_type,cron_expr,timezone,next_fire_at,request_at_launch) VALUES ($1,$2,$3,'cron','* * * * *','UTC',$4,'private-claim-failure-sentinel')",
      [scheduleId, agentId, projectId, now],
    );
    await pool.query(
      "CREATE FUNCTION reject_test_attempt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test attempt write rejected'; END $$",
    );
    await pool.query(
      "CREATE TRIGGER reject_test_attempt BEFORE INSERT ON agent_trigger_attempts FOR EACH ROW EXECUTE FUNCTION reject_test_attempt()",
    );
    try {
      const failure = await claimCronAgentAttempt(
        testDatabase.db,
        scheduleId,
        now,
        new Date(now.getTime() + 60_000),
      ).catch((error: unknown) => error);

      expect(failure).toMatchObject({
        code: "CRASH",
        details: { sqlState: "P0001" },
      });
      expect(String(failure)).not.toContain("private-claim-failure-sentinel");
      expect(JSON.stringify(failure)).not.toContain(
        "private-claim-failure-sentinel",
      );
    } finally {
      await pool.query(
        "DROP TRIGGER reject_test_attempt ON agent_trigger_attempts",
      );
      await pool.query("DROP FUNCTION reject_test_attempt()");
    }
    expect(
      (
        await pool.query(
          "SELECT next_fire_at,last_attempt_fence FROM agent_schedules WHERE id=$1",
          [scheduleId],
        )
      ).rows[0],
    ).toEqual({ next_fire_at: now, last_attempt_fence: null });
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM agent_trigger_attempts WHERE schedule_id=$1",
          [scheduleId],
        )
      ).rows[0].n,
    ).toBe(0);
  });

  it("keeps request-bearing failure diagnostics out of cron and settings logs", async () => {
    const agentId = await seedAgent({
      id: "private-failure",
      triggers: ["cron"],
    });
    const request = "private-failure-request-sentinel";
    const now = new Date();

    await pool.query(
      "INSERT INTO agent_schedules(id,agent_id,project_id,trigger_type,cron_expr,timezone,next_fire_at,request_at_launch) VALUES ($1,$2,$3,'cron','* * * * *','UTC',$5,$4)",
      [
        randomUUID(),
        agentId,
        projectId,
        request,
        new Date(now.getTime() - 60_000),
      ],
    );
    const result = await triggers.dispatchDueAgentSchedules({
      db,
      now,
      launch: async () => {
        throw new Error(`Provider echoed ${request}`);
      },
    });

    expect(result).toMatchObject({ claimed: 1, refused: 1 });
    const evidence = (
      await pool.query(
        "SELECT a.outcome,a.reason_code,a.scheduled_request_snapshot,s.last_error_message FROM agent_trigger_attempts a JOIN agent_schedules s ON s.id=a.schedule_id WHERE a.project_id=$1",
        [projectId],
      )
    ).rows[0];

    expect(evidence.outcome).toBe("failed");
    expect(evidence.scheduled_request_snapshot.requestAtLaunch).toBe(request);
    expect(evidence.reason_code).toBe("CRASH");
    expect(evidence.last_error_message).not.toContain(request);
    const response = agentsErrorResponse(
      new Error(`SQL parameters contain ${request}`),
    );

    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(request);
    expect(
      logLines.some((line) => line.message === "agent cron fire refused"),
    ).toBe(true);
    expect(
      logLines.some((line) => line.message === "agents admin API error"),
    ).toBe(true);
    expect(JSON.stringify(logLines)).not.toContain(request);
  });

  it("IT-UX-21 recovers a lost launch receipt without redispatch and preserves detached attempt evidence", async () => {
    const agentId = await seedAgent({
      id: "recover-attempt",
      triggers: ["cron"],
    });
    const scheduleId = randomUUID();
    const now = new Date();

    await pool.query(
      "INSERT INTO agent_schedules(id,agent_id,project_id,trigger_type,cron_expr,timezone,next_fire_at,request_at_launch) VALUES ($1,$2,$3,'cron','* * * * *','UTC',$4,'recover request A')",
      [scheduleId, agentId, projectId, now],
    );
    const claim = await claimCronAgentAttempt(
      testDatabase.db,
      scheduleId,
      now,
      new Date(now.getTime() + 60_000),
    );

    expect(claim).not.toBeNull();
    await pool.query(
      "UPDATE agent_schedules SET request_at_launch='new desired request B' WHERE id=$1",
      [scheduleId],
    );
    const later = new Date(now.getTime() + 360_000);

    expect(await reconcileAgentTriggerAttempts(testDatabase.db, later)).toEqual(
      { adopted: 0, unknown: 1 },
    );
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM runs WHERE project_id=$1",
          [projectId],
        )
      ).rows[0].n,
    ).toBe(0);
    await seedClaimReceipt(claim!, claim!.scheduledRequestSnapshot);
    expect(
      await reconcileAgentTriggerAttempts(
        testDatabase.db,
        new Date(later.getTime() + 360_000),
      ),
    ).toEqual({ adopted: 1, unknown: 0 });
    expect(
      (
        await pool.query(
          "SELECT outcome,run_id FROM agent_trigger_attempts WHERE id=$1",
          [claim!.id],
        )
      ).rows[0],
    ).toEqual({ outcome: "queued", run_id: claim!.reservedRunId });
    expect(
      (
        await pool.query(
          "SELECT state FROM agent_incident_episodes WHERE project_id=$1",
          [projectId],
        )
      ).rows[0].state,
    ).toBe("resolved");
    await pool.query("DELETE FROM agent_schedules WHERE id=$1", [scheduleId]);
    await pool.query("DELETE FROM runs WHERE id=$1", [claim!.reservedRunId]);
    expect(
      (
        await pool.query(
          "SELECT source_agent_id,original_run_id,run_id FROM agent_trigger_attempts WHERE id=$1",
          [claim!.id],
        )
      ).rows[0],
    ).toEqual({
      source_agent_id: agentId,
      original_run_id: claim!.reservedRunId,
      run_id: null,
    });
  });

  it("refuses recovery adoption when a receipt has different frozen request evidence", async () => {
    const agentId = await seedAgent({
      id: "conflicting-receipt",
      triggers: ["cron"],
    });
    const scheduleId = randomUUID();
    const now = new Date();

    await pool.query(
      "INSERT INTO agent_schedules(id,agent_id,project_id,trigger_type,cron_expr,timezone,next_fire_at,request_at_launch) VALUES ($1,$2,$3,'cron','* * * * *','UTC',$4,'original request A')",
      [scheduleId, agentId, projectId, now],
    );
    const claim = await claimCronAgentAttempt(
      testDatabase.db,
      scheduleId,
      now,
      new Date(now.getTime() + 60_000),
    );

    if (!claim) throw new Error("Expected claimed invocation");
    await seedClaimReceipt(claim, {
      ...claim.scheduledRequestSnapshot!,
      requestAtLaunch: "different request B",
    });
    await expect(
      reconcileAgentTriggerAttempts(
        testDatabase.db,
        new Date(now.getTime() + 360_000),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      (
        await pool.query(
          "SELECT outcome FROM agent_trigger_attempts WHERE id=$1",
          [claim.id],
        )
      ).rows[0].outcome,
    ).toBeNull();
  });

  it("IT-UX-21 claims a due row exactly once across concurrent ticks and never backfills", async () => {
    const cronAgent = await seedAgent({ id: "cron-agent", triggers: ["cron"] });

    const past = new Date(Date.now() - 10 * 60_000);

    await pool.query(
      `INSERT INTO "agent_schedules" ("id", "agent_id", "project_id", "trigger_type", "cron_expr", "timezone", "next_fire_at")
       VALUES ($1, $2, $3, 'cron', '*/5 * * * *', 'UTC', $4)`,
      [randomUUID(), cronAgent, projectId, past],
    );

    const launches: string[] = [];
    const launch = async (
      input: Parameters<typeof launchModule.launchAgentRun>[0],
    ) => {
      launches.push(input.agentId);

      return { runId: randomUUID(), status: "Running" as const };
    };

    const [a, b] = await Promise.all([
      triggers.dispatchDueAgentSchedules({ db, launch }),
      triggers.dispatchDueAgentSchedules({ db, launch }),
    ]);

    // Exactly one tick wins the claim; the missed window fires once.
    expect(a.claimed + b.claimed).toBe(1);
    expect(launches).toEqual(["test-pkg:cron-agent"]);
    const attempts = await pool.query(
      "SELECT outcome,source_agent_id FROM agent_trigger_attempts WHERE project_id=$1",
      [projectId],
    );

    expect(attempts.rows).toEqual([
      { outcome: "launched", source_agent_id: cronAgent },
    ]);

    const row = await pool.query(
      `SELECT "next_fire_at", "last_fired_at" FROM "agent_schedules"`,
    );

    expect(new Date(row.rows[0].next_fire_at).getTime()).toBeGreaterThan(
      Date.now() - 60_000,
    );
    expect(row.rows[0].last_fired_at).not.toBeNull();

    // A third tick sees nothing due.
    const c = await triggers.dispatchDueAgentSchedules({ db, launch });

    expect(c.claimed).toBe(0);
    expect(launches).toHaveLength(1);
  });

  // ADR-151 D8: the tick filters trigger_type='cron' explicitly, so a mention
  // row (all-null cron columns) is invisible to it. Asserted, not assumed —
  // a mention row picked up here would crash on its null cron_expr.
  it("never claims a mention binding", async () => {
    const mentionAgent = await seedAgent({
      id: "mention-cron-agent",
      triggers: ["domain_event"],
    });

    await pool.query(
      `INSERT INTO "agent_schedules" ("id", "agent_id", "project_id", "trigger_type")
       VALUES ($1, $2, $3, 'mention')`,
      [randomUUID(), mentionAgent, projectId],
    );

    const launches: string[] = [];
    const summary = await triggers.dispatchDueAgentSchedules({
      db,
      launch: async (input) => {
        launches.push(input.agentId);

        return { runId: randomUUID(), status: "Running" as const };
      },
    });

    expect(summary.due).toBe(0);
    expect(summary.claimed).toBe(0);
    expect(launches).toEqual([]);
  });
});

describe("agent_triggers outbox consumer (ADR-086/087)", () => {
  it("admits only Scratch events shared at emission and dispatch", async () => {
    const agentId = await seedAgent({
      id: "scratch-event-observer",
      triggers: ["domain_event"],
    });
    const scheduleId = randomUUID();

    await pool.query(
      `INSERT INTO agent_schedules (id, agent_id, project_id, trigger_type, event_match)
       VALUES ($1, $2, $3, 'event', '{"kinds":["run.crashed"]}')`,
      [scheduleId, agentId, projectId],
    );
    const authorId = randomUUID();

    await db
      .insert(users)
      .values({ id: authorId, email: `${authorId}@test.local` });
    const privateAtEmission = await seedScratchRun(db, {
      projectId,
      createdByUserId: authorId,
      visibility: "private",
    });
    const privateAtDispatch = await seedScratchRun(db, {
      projectId,
      createdByUserId: authorId,
      visibility: "project",
    });
    const shared = await seedScratchRun(db, {
      projectId,
      createdByUserId: authorId,
      visibility: "project",
    });

    for (const { runId } of [privateAtEmission, privateAtDispatch, shared]) {
      await db.transaction((tx) =>
        emitDomainEvent({
          db: tx,
          kind: "run.crashed",
          projectId,
          runId,
          parentRunId: null,
          cause: {
            code: "CRASH",
            reason: "session_crashed",
            source: "scratch",
          },
          payload: { runId, runKind: "scratch" },
        }),
      );
    }
    await pool.query(
      `UPDATE scratch_runs SET visibility = CASE WHEN run_id = $1 THEN 'project' ELSE 'private' END
       WHERE run_id IN ($1, $2)`,
      [privateAtEmission.runId, privateAtDispatch.runId],
    );
    const events = (await db.select().from(domainEvents)).filter(
      (event) => event.kind === "run.crashed",
    );
    const sharedEvent = events.find((event) => event.runId === shared.runId);

    expect(events).toHaveLength(3);
    if (!sharedEvent) throw new Error("Shared Scratch event was not retained");
    const consumer = triggers.buildAgentTriggersConsumer({ db });

    await consumer.handle(events);

    const attempts = await pool.query<{ trigger_event_id: string }>(
      "SELECT trigger_event_id FROM agent_trigger_attempts WHERE schedule_id = $1",
      [scheduleId],
    );
    const launched = await pool.query<{
      trigger_event_id: string;
      trigger_payload: Record<string, unknown>;
    }>(
      "SELECT trigger_event_id, trigger_payload FROM runs WHERE agent_id = $1",
      [agentId],
    );
    const expected = [{ trigger_event_id: String(sharedEvent.id) }];

    expect(attempts.rows).toEqual(expected);
    expect(launched.rows).toEqual([
      {
        ...expected[0],
        trigger_payload: expect.objectContaining({
          scratchSourceRunId: shared.runId,
          payload: {
            runId: shared.runId,
            runKind: "scratch",
            cause: {
              code: "CRASH",
              reason: "session_crashed",
              source: "scratch",
            },
            parentRunId: null,
          },
        }),
      },
    ]);
    const unavailableEvent = events.find(
      (event) => event.runId === privateAtDispatch.runId,
    );

    if (!unavailableEvent)
      throw new Error("Hidden Scratch event was not retained");
    await pool.query("DELETE FROM runs WHERE id = $1", [
      privateAtDispatch.runId,
    ]);
    await expect(
      launchModule.launchAgentRun({
        projectId,
        agentId,
        trigger: {
          source: "domain_event",
          eventId: Number(unavailableEvent.id),
          payload: {
            kind: unavailableEvent.kind,
            payload: { runKind: "scratch", runId: privateAtDispatch.runId },
          },
        },
        db,
      }),
    ).rejects.toMatchObject({
      details: { reason: "project_automation_source_unavailable" },
    });
  });

  it("at-least-once redelivery of the same event converges to exactly one run", async () => {
    const eventAgent = await seedAgent({
      id: "event-agent",
      triggers: ["domain_event"],
    });

    await pool.query(
      `INSERT INTO "agent_schedules" ("id", "agent_id", "project_id", "trigger_type", "event_match")
       VALUES ($1, $2, $3, 'event', '{"kinds":["task.created"]}'::jsonb)`,
      [randomUUID(), eventAgent, projectId],
    );

    const consumer = triggers.buildAgentTriggersConsumer({ db });
    const event = await persistTaskEvent(fakeEvent({}));

    // Same window delivered twice (crash-before-advance redelivery).
    await consumer.handle([event]);
    await consumer.handle([event]);

    const runs = await pool.query(
      `SELECT "trigger_event_id", "status" FROM "runs" WHERE "agent_id" = $1`,
      [eventAgent],
    );

    expect(runs.rows).toHaveLength(1);
    expect(Number(runs.rows[0].trigger_event_id)).toBe(Number(event.id));
  });

  // ADR-163: `run.review` now has a SECOND emitter — the flow graph runner's
  // Review branch, for a delegated flow child. That widens the population this
  // consumer sees, and the widening is INTENDED, not incidental: an agent bound
  // to `run.review` fires on a delegated flow child's review exactly as it does
  // on an agent child's. Pinned so a future narrowing of the matcher (or of the
  // emit) is a loud failure rather than a silently missing trigger.
  it("delivers a FLOW child's run.review to an agent bound to that kind", async () => {
    const reviewAgent = await seedAgent({
      id: "review-watcher",
      triggers: ["domain_event"],
    });

    await pool.query(
      `INSERT INTO "agent_schedules" ("id", "agent_id", "project_id", "trigger_type", "event_match")
       VALUES ($1, $2, $3, 'event', '{"kinds":["run.review"]}'::jsonb)`,
      [randomUUID(), reviewAgent, projectId],
    );

    const consumer = triggers.buildAgentTriggersConsumer({ db });

    const review = await persistTaskEvent(
      fakeEvent({
        kind: "run.review",
        actorType: "system",
        actorId: null,
        payload: {
          runKind: "flow",
          status: "Review",
          parentRunId: randomUUID(),
        },
      }),
    );

    await consumer.handle([review]);

    const runs = await pool.query(
      `SELECT "trigger_event_id" FROM "runs" WHERE "agent_id" = $1`,
      [reviewAgent],
    );

    expect(runs.rows).toHaveLength(1);
    expect(Number(runs.rows[0].trigger_event_id)).toBe(Number(review.id));
  });

  // ADR-151 D8: the generic matcher filters trigger_type='event' explicitly,
  // so a mention binding never joins the eventMatch.kinds fan-out (its
  // event_match is null and would match nothing anyway — the point is that the
  // filter, not the null payload, is what excludes it).
  it("the generic event matcher never selects a mention binding", async () => {
    const mentionAgent = await seedAgent({
      id: "mention-generic-agent",
      triggers: ["domain_event"],
    });

    await pool.query(
      `INSERT INTO "agent_schedules" ("id", "agent_id", "project_id", "trigger_type")
       VALUES ($1, $2, $3, 'mention')`,
      [randomUUID(), mentionAgent, projectId],
    );

    const consumer = triggers.buildAgentTriggersConsumer({ db });

    await consumer.handle([
      fakeEvent({
        id: 811 as unknown as DomainEventRow["id"],
        kind: "task.created",
      }),
    ]);

    const runs = await pool.query(
      `SELECT "id" FROM "runs" WHERE "agent_id" = $1`,
      [mentionAgent],
    );
    const outcome = await pool.query(
      `SELECT "last_outcome", "last_attempt_at" FROM "agent_schedules" WHERE "agent_id" = $1`,
      [mentionAgent],
    );

    expect(runs.rows).toHaveLength(0);
    expect(outcome.rows[0]).toEqual({
      last_outcome: null,
      last_attempt_at: null,
    });
  });

  it("routes a clarification answer only to its requesting attached agent without a schedule", async () => {
    const requestingAgent = await seedAgent({
      id: "requesting-agent",
      triggers: ["domain_event"],
      kind: "operational",
    });
    const unrelatedSubscriber = await seedAgent({
      id: "unrelated-subscriber",
      triggers: ["domain_event"],
      kind: "operational",
    });
    const taskId = await seedTask();

    // This schedule is deliberately eligible for the same event. A directed
    // clarification answer must never fall through to public subscriptions.
    await pool.query(
      `INSERT INTO "agent_schedules" ("id", "agent_id", "project_id", "trigger_type", "event_match")
       VALUES ($1, $2, $3, 'event', '{"kinds":["task.clarification_answered"]}'::jsonb)`,
      [randomUUID(), unrelatedSubscriber, projectId],
    );

    const event = await persistTaskEvent(
      fakeEvent({
        id: 4001 as unknown as DomainEventRow["id"],
        kind: "task.clarification_answered",
        taskId,
        payload: {
          clarificationId: randomUUID(),
          hitlRequestId: randomUUID(),
          requestingAgentId: requestingAgent,
        },
      }),
    );
    const consumer = triggers.buildAgentTriggersConsumer({ db });

    await consumer.handle([event]);
    await consumer.handle([event]);

    const runs = await pool.query(
      `SELECT "agent_id", "trigger_event_id", "task_id" FROM "runs" WHERE "trigger_event_id" = $1`,
      [event.id],
    );

    expect(runs.rows, triggerFailureDetails()).toEqual([
      {
        agent_id: requestingAgent,
        trigger_event_id: String(event.id),
        task_id: taskId,
      },
    ]);
  });

  it.each([
    {
      name: "the requester is disabled",
      sql: `UPDATE "agents" SET "enabled" = false WHERE "id" = $1`,
    },
    {
      name: "the project attachment is disabled",
      sql: `UPDATE "agent_project_links" SET "enabled" = false WHERE "agent_id" = $1`,
    },
    {
      name: "the requester is quarantined",
      sql: `UPDATE "agents" SET "quarantined_at" = now() WHERE "id" = $1`,
    },
  ])("fails closed when $name", async ({ sql: updateSql }) => {
    const requestingAgent = await seedAgent({
      id: "ineligible-requester",
      triggers: ["domain_event"],
    });
    const taskId = await seedTask();

    await pool.query(updateSql, [requestingAgent]);

    await triggers.buildAgentTriggersConsumer({ db }).handle([
      fakeEvent({
        id: 4002 as unknown as DomainEventRow["id"],
        kind: "task.clarification_answered",
        taskId,
        payload: {
          clarificationId: randomUUID(),
          hitlRequestId: randomUUID(),
          requestingAgentId: requestingAgent,
        },
      }),
    ]);

    const runs = await pool.query(
      `SELECT count(*)::int AS n FROM "runs" WHERE "trigger_event_id" = 4002`,
    );

    expect(runs.rows[0].n).toBe(0);
  });

  it("self-actored events never re-trigger the agent; foreign actors do", async () => {
    const triager = await seedAgent({
      id: "triager",
      triggers: ["domain_event"],
    });

    await pool.query(
      `INSERT INTO "agent_schedules" ("id", "agent_id", "project_id", "trigger_type", "event_match")
       VALUES ($1, $2, $3, 'event', '{"kinds":["task.comment_added"]}'::jsonb)`,
      [randomUUID(), triager, projectId],
    );

    const consumer = triggers.buildAgentTriggersConsumer({ db });

    // The triager's own comment (the question it just asked).
    await consumer.handle([
      fakeEvent({
        id: 1001 as unknown as DomainEventRow["id"],
        kind: "task.comment_added",
        actorType: "agent",
        actorId: triager,
      }),
    ]);

    let runs = await pool.query(
      `SELECT count(*)::int AS n FROM "runs" WHERE "agent_id" = $1`,
      [triager],
    );

    expect(runs.rows[0].n).toBe(0);

    // The human's reply re-triggers it.
    await consumer.handle([
      await persistTaskEvent(
        fakeEvent({
          kind: "task.comment_added",
          actorType: "user",
          actorId: randomUUID(),
        }),
      ),
    ]);

    runs = await pool.query(
      `SELECT count(*)::int AS n FROM "runs" WHERE "agent_id" = $1`,
      [triager],
    );

    expect(runs.rows[0].n).toBe(1);
  });

  it("kind/project mismatches and refusals never throw (idempotent contract)", async () => {
    const narrowAgent = await seedAgent({
      id: "narrow-agent",
      triggers: ["domain_event"],
    });

    await pool.query(
      `INSERT INTO "agent_schedules" ("id", "agent_id", "project_id", "trigger_type", "event_match")
       VALUES ($1, $2, $3, 'event', '{"kinds":["run.failed"]}'::jsonb)`,
      [randomUUID(), narrowAgent, projectId],
    );

    const consumer = triggers.buildAgentTriggersConsumer({ db });

    // Wrong kind + wrong project: both no-ops, no throw.
    await consumer.handle([
      fakeEvent({ id: 2001 as unknown as DomainEventRow["id"] }),
      fakeEvent({
        id: 2002 as unknown as DomainEventRow["id"],
        kind: "run.failed",
        projectId: randomUUID(),
      }),
    ]);

    const runs = await pool.query(
      `SELECT count(*)::int AS n FROM "runs" WHERE "agent_id" = $1`,
      [narrowAgent],
    );

    expect(runs.rows[0].n).toBe(0);
  });

  it("does not launch an event agent for a graph-only cut-over failure", async () => {
    const agent = await seedAgent({
      id: "cutover-agent",
      triggers: ["domain_event"],
    });

    await pool.query(
      `INSERT INTO "agent_schedules" ("id", "agent_id", "project_id", "trigger_type", "event_match")
       VALUES ($1, $2, $3, 'event', '{"kinds":["run.failed"]}'::jsonb)`,
      [randomUUID(), agent, projectId],
    );

    await triggers.buildAgentTriggersConsumer({ db }).handle([
      fakeEvent({
        id: 2100 as unknown as DomainEventRow["id"],
        kind: "run.failed",
        runId: randomUUID(),
        payload: {
          reason: GRAPH_ONLY_CUTOVER_REASON,
          source: GRAPH_ONLY_CUTOVER_SOURCE,
        },
      }),
    ]);

    const runs = await pool.query(
      `SELECT count(*)::int AS n FROM "runs" WHERE "agent_id" = $1`,
      [agent],
    );

    expect(runs.rows[0].n).toBe(0);
  });

  it("pin divergence: the pinned version lacking the trigger refuses without throwing (RD4)", async () => {
    // Index row advertises domain_event, but the PINNED definition file only
    // declares manual — the effective-definition guard refuses the launch.
    const divergent = await seedAgent({
      id: "divergent-agent",
      triggers: ["manual"],
    });

    await pool.query(
      `UPDATE "agents" SET "triggers" = '["manual","domain_event"]'::jsonb WHERE "id" = $1`,
      [divergent],
    );
    await pool.query(
      `INSERT INTO "agent_schedules" ("id", "agent_id", "project_id", "trigger_type", "event_match")
       VALUES ($1, $2, $3, 'event', '{"kinds":["task.created"]}'::jsonb)`,
      [randomUUID(), divergent, projectId],
    );

    const consumer = triggers.buildAgentTriggersConsumer({ db });

    await consumer.handle([
      fakeEvent({ id: 3001 as unknown as DomainEventRow["id"] }),
    ]);

    const runs = await pool.query(
      `SELECT count(*)::int AS n FROM "runs" WHERE "agent_id" = $1`,
      [divergent],
    );

    expect(runs.rows[0].n).toBe(0);
  });
});

describe("agent launch refusals (ADR-090)", () => {
  it("refuses a risk_tier=destructive agent (PRECONDITION, ADR-041 gate)", async () => {
    const agentId = await seedAgent({
      id: "destroyer",
      triggers: ["manual"],
      riskTier: "destructive",
    });

    let err: { code?: string; message?: string } | null = null;

    try {
      await launchModule.launchAgentRun({
        agentId,
        projectId,
        trigger: { source: "manual" },
        db,
      });
    } catch (e) {
      err = e as { code?: string; message?: string };
    }

    expect(err).not.toBeNull();
    expect(err?.code).toBe("PRECONDITION");
    expect(String(err?.message)).toMatch(/destructive/);
  });

  it("refuses a repo_read launch when the parent checkout is dirty", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "maister-baseline-"));

    await exec("git", ["-C", repo, "init", "-q", "-b", "main"]);
    await writeFile(path.join(repo, "README.md"), "hi\n");
    await exec("git", ["-C", repo, "add", "-A"]);
    await exec("git", [
      "-C",
      repo,
      "-c",
      "user.email=t@t",
      "-c",
      "user.name=t",
      "commit",
      "-qm",
      "init",
    ]);
    // Leave an uncommitted file so the baseline is dirty.
    await writeFile(path.join(repo, "stray.txt"), "uncommitted\n");
    await pool.query(`UPDATE "projects" SET "repo_path" = $1 WHERE "id" = $2`, [
      repo,
      projectId,
    ]);

    const agentId = await seedAgent({
      id: "reader",
      triggers: ["manual"],
      workspace: "repo_read",
    });

    let err: { code?: string; message?: string } | null = null;

    try {
      await launchModule.launchAgentRun({
        agentId,
        projectId,
        trigger: { source: "manual" },
        db,
      });
    } catch (e) {
      err = e as { code?: string; message?: string };
    }

    expect(err).not.toBeNull();
    expect(err?.code).toBe("PRECONDITION");
    expect(String(err?.message)).toMatch(/dirty/);
  });
});

// ADR-151 — one case per row of the frozen summon decision table, plus the
// interaction cases that keep the pre-existing generic path intact.
// These comment/context observers are explicitly operational; fan-out does not
// allocate concurrent ordinary task-delivery roots. The delivery refusal below
// separately keeps user-comment provenance from becoming human launch authority.
describe("mention summons in the agent_triggers consumer (ADR-151)", () => {
  async function seedMentionAgent(args: {
    id: string;
    triggers?: string[];
    binding?: boolean;
    bindingEnabled?: boolean;
  }): Promise<{ agentId: string; scheduleId: string | null }> {
    const agentId = await seedAgent({
      id: args.id,
      triggers: args.triggers ?? ["domain_event"],
      kind: "operational",
    });

    if (args.binding === false) return { agentId, scheduleId: null };

    const scheduleId = randomUUID();

    await pool.query(
      `INSERT INTO "agent_schedules" ("id", "agent_id", "project_id", "trigger_type", "enabled")
       VALUES ($1, $2, $3, 'mention', $4)`,
      [scheduleId, agentId, projectId, args.bindingEnabled ?? true],
    );

    return { agentId, scheduleId };
  }

  async function commentEvent(over: {
    id: number;
    taskId?: string | null;
    mentionedAgentIds?: string[];
    actorType?: "user" | "agent" | "system";
    actorId?: string | null;
    runId?: string;
  }): Promise<DomainEventRow> {
    return persistTaskEvent(
      fakeEvent({
        id: over.id as unknown as DomainEventRow["id"],
        kind: "task.comment_added",
        taskId: over.taskId ?? null,
        actorType: over.actorType ?? "user",
        actorId: over.actorId ?? randomUUID(),
        runId: over.runId ?? null,
        payload: {
          taskKey: "K-1",
          commentId: randomUUID(),
          ...(over.mentionedAgentIds
            ? { mentionedAgentIds: over.mentionedAgentIds }
            : {}),
        },
      }),
    );
  }

  async function outcomeOf(scheduleId: string): Promise<Record<string, any>> {
    const rows = await pool.query(
      `SELECT "last_outcome", "last_error_code", "last_run_id" FROM "agent_schedules" WHERE "id" = $1`,
      [scheduleId],
    );

    return rows.rows[0];
  }

  async function runCount(agentId: string): Promise<number> {
    const rows = await pool.query(
      `SELECT count(*)::int AS n FROM "runs" WHERE "agent_id" = $1`,
      [agentId],
    );

    return rows.rows[0].n;
  }

  async function suppressionRows(taskId: string): Promise<any[]> {
    const rows = await pool.query(
      `SELECT "payload", "actor_type" FROM "task_activity"
       WHERE "task_id" = $1 AND "event_kind" = 'agent_summon_suppressed'`,
      [taskId],
    );

    return rows.rows;
  }

  it("a user comment does not grant manual admission to an unqualified delivery task", async () => {
    const agentId = await seedAgent({
      id: "m-delivery-unqualified",
      triggers: ["domain_event"],
      kind: "code_delivery",
    });
    const scheduleId = randomUUID();
    const repoPath = await initRepo(
      path.join(agentsRoot, `delivery-${projectId}`),
    );

    await pool.query("UPDATE projects SET repo_path=$1 WHERE id=$2", [
      repoPath,
      projectId,
    ]);
    const taskId = await seedTask();

    await pool.query(
      "INSERT INTO agent_schedules(id,agent_id,project_id,trigger_type) VALUES($1,$2,$3,'mention')",
      [scheduleId, agentId, projectId],
    );
    const event = await commentEvent({
      id: 5000,
      taskId,
      mentionedAgentIds: [agentId],
    });

    await triggers.buildAgentTriggersConsumer({ db }).handle([event]);
    await expect(
      launchModule.launchAgentRun({
        agentId,
        projectId,
        taskId,
        trigger: { source: "domain_event", eventId: Number(event.id) },
        db,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "qualification_required" },
    });

    expect(await runCount(agentId)).toBe(0);
    expect(await outcomeOf(scheduleId)).toMatchObject({
      last_outcome: "refused",
      last_error_code: "PRECONDITION",
    });
    expect(
      (
        await pool.query(
          "SELECT id FROM task_launch_intents WHERE task_id=$1",
          [taskId],
        )
      ).rows,
    ).toEqual([]);
  });

  // Row 6 — the happy path.
  it("launches a directed run carrying task_id and trigger_event_id", async () => {
    const { agentId, scheduleId } = await seedMentionAgent({ id: "m-launch" });
    const taskId = await seedTask();
    const event = await commentEvent({
      id: 5001,
      taskId,
      mentionedAgentIds: [agentId],
    });

    await triggers.buildAgentTriggersConsumer({ db }).handle([event]);

    const runs = await pool.query(
      `SELECT "task_id", "trigger_event_id", "trigger_source", "status", "agent_schedule_id", "trigger_payload", "agent_kind", "result_contract", "task_launch_intent_id"
       FROM "runs" WHERE "agent_id" = $1`,
      [agentId],
    );

    expect(runs.rows, triggerFailureDetails()).toHaveLength(1);
    expect(runs.rows[0]).toMatchObject({
      task_id: taskId,
      trigger_event_id: String(event.id),
      trigger_source: "domain_event",
      status: "Running",
      agent_schedule_id: scheduleId,
      agent_kind: "operational",
      result_contract: { kind: "agent_operational" },
      task_launch_intent_id: null,
    });
    // runs.trigger_payload stores the INNER object; its {kind, payload} core is
    // what taskCommentTriggerContextBlock routes on, and `mentionedBy` is an
    // additive sibling that leaves that routing untouched.
    expect(runs.rows[0].trigger_payload).toMatchObject({
      kind: "task.comment_added",
      payload: { taskKey: "K-1" },
      mentionedBy: { actorType: "user" },
    });
    expect(await outcomeOf(scheduleId!)).toMatchObject({
      last_outcome: "launched",
    });
  });

  // Row 1 — defensive: comments are always task-scoped.
  it("skips the whole branch when the event carries no task id", async () => {
    const { agentId, scheduleId } = await seedMentionAgent({ id: "m-notask" });

    await triggers.buildAgentTriggersConsumer({ db }).handle([
      await commentEvent({
        id: 5002,
        taskId: null,
        mentionedAgentIds: [agentId],
      }),
    ]);

    expect(await runCount(agentId)).toBe(0);
    expect(await outcomeOf(scheduleId!)).toMatchObject({ last_outcome: null });
  });

  // Rows 2 + 4 — no eligible binding at consume time.
  it.each([
    { name: "no mention binding at all", binding: false as const },
    { name: "the mention binding is disabled", bindingEnabled: false },
    { name: "the definition lacks domain_event", triggers: ["manual"] },
  ])("does not launch when $name", async (variant) => {
    const { agentId } = await seedMentionAgent({
      id: `m-skip-${Math.trunc(Math.random() * 1e6)}`,
      ...variant,
    });
    const taskId = await seedTask();

    await triggers
      .buildAgentTriggersConsumer({ db })
      .handle([
        await commentEvent({ id: 5003, taskId, mentionedAgentIds: [agentId] }),
      ]);

    expect(await runCount(agentId)).toBe(0);
    expect(await suppressionRows(taskId)).toHaveLength(0);
  });

  // Row 3 — structural loop termination.
  it("never summons an agent through its own comment", async () => {
    const { agentId, scheduleId } = await seedMentionAgent({
      id: "m-self",
      triggers: ["manual", "domain_event"],
    });
    const other = await seedMentionAgent({ id: "m-other" });
    const taskId = await seedTask();
    const source = await launchModule.launchAgentRun({
      agentId,
      projectId,
      taskId,
      trigger: { source: "manual" },
      db,
    });

    if (!("runId" in source))
      throw new Error("Operational comment source did not allocate");

    await triggers.buildAgentTriggersConsumer({ db }).handle([
      await commentEvent({
        id: 5004,
        taskId,
        mentionedAgentIds: [agentId, other.agentId],
        actorType: "agent",
        actorId: agentId,
        runId: source.runId,
      }),
    ]);

    expect(
      (await pool.query("SELECT id FROM runs WHERE agent_id=$1", [agentId]))
        .rows,
    ).toEqual([{ id: source.runId }]);
    expect(await outcomeOf(scheduleId!)).toMatchObject({ last_outcome: null });
    // Mentioning a DIFFERENT agent in the same comment still works.
    expect(await runCount(other.agentId)).toBe(1);
  });

  it("IT-EXTI-02 never adopts a same-number webhook for a lost native attempt", async () => {
    const { agentId, scheduleId } = await seedMentionAgent({ id: "adoption" });
    const event = await commentEvent({
      id: 5050,
      taskId: await seedTask(),
      mentionedAgentIds: [agentId],
    });
    const attempt = await claimEventAgentAttempt(
      testDatabase.db,
      scheduleId!,
      new Date(),
      Number(event.id),
    );

    expect(attempt).toBeTruthy();
    await activeWebhook(agentId, event);
    expect(
      await reconcileAgentTriggerAttempts(
        testDatabase.db,
        new Date(Date.now() + 360_000),
      ),
    ).toEqual({ adopted: 0, unknown: 1 });
  });

  async function activeWebhook(
    agentId: string,
    event: DomainEventRow,
  ): Promise<void> {
    await testDatabase.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL maister.agent_event_claim_writer='v1'`);
      await tx.execute(sql`WITH c AS (
        INSERT INTO agent_event_claims(project_id,source_agent_id,trigger_source,issuer_kind,issuer_key,
        issuer_token_id,external_event_id,payload_digest)
        VALUES (${projectId},${agentId},'webhook','S','token','token',${Number(event.id)},agent_event_digest('{}')) RETURNING id)
        INSERT INTO runs(id,project_id,task_id,agent_id,run_kind,status,flow_version,trigger_source,trigger_event_id,agent_event_claim_id)
        SELECT gen_random_uuid()::text,${projectId},${event.taskId},${agentId},'agent','Running','v1','webhook',${Number(event.id)},c.id FROM c`);
    });
  }

  it.each(["webhook", "manual", "cron"])(
    "IT-EXTI-02 a busy %s still suppresses the mention",
    async (source) => {
      const { agentId } = await seedMentionAgent({ id: "collision" });
      const taskId = await seedTask();
      const event = await commentEvent({
        id: 5051,
        taskId,
        mentionedAgentIds: [agentId],
      });

      if (source === "webhook") await activeWebhook(agentId, event);
      else
        await pool.query(
          `INSERT INTO runs(id,project_id,task_id,agent_id,run_kind,status,flow_version,trigger_source)
       VALUES ($1,$2,$3,$4,'agent','Running','v1',$5)`,
          [randomUUID(), projectId, taskId, agentId, source],
        );
      await triggers.buildAgentTriggersConsumer({ db }).handle([event, event]);
      expect(await suppressionRows(taskId)).toHaveLength(1);
      expect(await runCount(agentId)).toBe(1);
    },
  );

  // Rows 5 + 12 — suppression, and its structural idempotency.
  it("suppresses when the agent already has an active run and stays one row under redelivery", async () => {
    const { agentId, scheduleId } = await seedMentionAgent({ id: "m-busy" });
    const taskId = await seedTask();

    await pool.query(
      `INSERT INTO "runs" ("id", "project_id", "task_id", "agent_id", "run_kind", "status", "flow_version", "flow_revision", "started_at")
       VALUES ($1, $2, $3, $4, 'agent', 'Running', 'v1', 'manual', now())`,
      [randomUUID(), projectId, taskId, agentId],
    );

    const consumer = triggers.buildAgentTriggersConsumer({ db });
    const event = await commentEvent({
      id: 5005,
      taskId,
      mentionedAgentIds: [agentId],
    });

    await consumer.handle([event]);
    await consumer.handle([event]);

    // Only the pre-seeded run exists — no summon.
    expect(await runCount(agentId)).toBe(1);

    const notes = await suppressionRows(taskId);

    expect(notes).toHaveLength(1);
    expect(notes[0].actor_type).toBe("system");
    expect(notes[0].payload).toMatchObject({
      agentId,
      triggerEventId: String(event.id),
    });
    expect(await outcomeOf(scheduleId!)).toMatchObject({
      last_outcome: "suppressed",
    });
  });

  // Row 5 boundary — Review and Crashed are deliberately NOT suppressing.
  it.each(["Review", "Crashed"])(
    "routes an operational observer over a legacy %s delivery run",
    async (status) => {
      const { agentId } = await seedMentionAgent({
        id: `m-${status.toLowerCase()}`,
      });
      const taskId = await seedTask();

      await pool.query(
        `INSERT INTO "runs" ("id", "project_id", "task_id", "agent_id", "run_kind", "status", "flow_version", "flow_revision", "started_at", "agent_kind")
         VALUES ($1, $2, $3, $4, 'agent', $5, 'v1', 'manual', now(), 'code_delivery')`,
        [randomUUID(), projectId, taskId, agentId, status],
      );

      await triggers.buildAgentTriggersConsumer({ db }).handle([
        await commentEvent({
          id: 5006,
          taskId,
          mentionedAgentIds: [agentId],
        }),
      ]);

      expect(await runCount(agentId)).toBe(2);
      expect(await suppressionRows(taskId)).toHaveLength(0);
    },
  );

  // Row 8 — the scoped claim owns one initial Run.
  it("redelivery of the same event creates exactly one run", async () => {
    const { agentId, scheduleId } = await seedMentionAgent({ id: "m-dedup" });
    const taskId = await seedTask();
    const consumer = triggers.buildAgentTriggersConsumer({ db });
    const event = await commentEvent({
      id: 5007,
      taskId,
      mentionedAgentIds: [agentId],
    });

    await consumer.handle([event]);
    await consumer.handle([event]);

    expect(await runCount(agentId)).toBe(1);
    expect(await outcomeOf(scheduleId!)).toMatchObject({
      last_outcome: "deduplicated",
    });
    // The run the FIRST delivery created must not be read as "already busy" —
    // a suppression note here would claim the summon was skipped when it ran.
    expect(await suppressionRows(taskId)).toHaveLength(0);
  });

  // Row 7 — over-cap queues; it must never be dropped or throw.
  it("queues a summon as Pending when the agent pool is at cap", async () => {
    const { agentId, scheduleId } = await seedMentionAgent({ id: "m-queued" });
    const taskId = await seedTask();
    const launch: NonNullable<
      Parameters<typeof triggers.buildAgentTriggersConsumer>[0]
    >["launch"] = async () => ({
      runId: randomUUID(),
      status: "Pending" as const,
      queuePosition: 2,
    });

    await triggers
      .buildAgentTriggersConsumer({ db, launch })
      .handle([
        await commentEvent({ id: 5008, taskId, mentionedAgentIds: [agentId] }),
      ]);

    expect(await outcomeOf(scheduleId!)).toMatchObject({
      last_outcome: "queued",
    });
  });

  // Rows 9 + 10 — a refusal is recorded, never rethrown.
  it("records a refusal with its code and a crash as failed, without throwing", async () => {
    const refused = await seedMentionAgent({ id: "m-refused" });
    const crashed = await seedMentionAgent({ id: "m-crashed" });
    const taskId = await seedTask();
    let call = 0;
    const launch: NonNullable<
      Parameters<typeof triggers.buildAgentTriggersConsumer>[0]
    >["launch"] = async () => {
      call += 1;
      if (call === 1) {
        const { MaisterError } = await import("@/lib/errors");

        throw new MaisterError("PRECONDITION", "trust revoked");
      }
      throw new Error("boom");
    };

    await expect(
      triggers.buildAgentTriggersConsumer({ db, launch }).handle([
        await commentEvent({
          id: 5009,
          taskId,
          mentionedAgentIds: [refused.agentId, crashed.agentId],
        }),
      ]),
    ).resolves.toBeUndefined();

    expect(await outcomeOf(refused.scheduleId!)).toMatchObject({
      last_outcome: "refused",
      last_error_code: "PRECONDITION",
    });
    // The first agent's failure must not stop the second from being evaluated.
    expect(await outcomeOf(crashed.scheduleId!)).toMatchObject({
      last_outcome: "failed",
      last_error_code: "CRASH",
    });
  });

  it("launches one run per mentioned agent and dedupes a repeated id", async () => {
    const first = await seedMentionAgent({ id: "m-two-a" });
    const second = await seedMentionAgent({ id: "m-two-b" });
    const taskId = await seedTask();

    await triggers.buildAgentTriggersConsumer({ db }).handle([
      await commentEvent({
        id: 5010,
        taskId,
        mentionedAgentIds: [first.agentId, second.agentId, first.agentId],
      }),
    ]);

    expect(await runCount(first.agentId)).toBe(1);
    expect(await runCount(second.agentId)).toBe(1);
  });

  // Row 13 — additivity. The generic single-owner rule is unchanged, and the
  // (agent, event) unique makes the two paths converge on ONE run.
  it("an agent holding BOTH a mention and a generic binding gets exactly one run", async () => {
    const { agentId, scheduleId } = await seedMentionAgent({ id: "m-both" });
    const genericId = randomUUID();

    await pool.query(
      `INSERT INTO "agent_schedules" ("id", "agent_id", "project_id", "trigger_type", "event_match")
       VALUES ($1, $2, $3, 'event', '{"kinds":["task.comment_added"]}'::jsonb)`,
      [genericId, agentId, projectId],
    );

    const taskId = await seedTask();

    await triggers
      .buildAgentTriggersConsumer({ db })
      .handle([
        await commentEvent({ id: 5011, taskId, mentionedAgentIds: [agentId] }),
      ]);

    expect(await runCount(agentId)).toBe(1);
    expect(await outcomeOf(scheduleId!)).toMatchObject({
      last_outcome: "launched",
    });
    // The generic binding still fired and settled — it just deduped.
    expect(await outcomeOf(genericId)).toMatchObject({
      last_outcome: "deduplicated",
    });
  });

  it.each(["mention", "event"] as const)(
    "IT-EXTI-02 reconfiguration after %s delivery cannot change the native winner",
    async (first) => {
      const { agentId, scheduleId } = await seedMentionAgent({
        id: "reconfigured",
        bindingEnabled: first === "mention",
      });
      const genericId = randomUUID();

      await pool.query(
        `INSERT INTO agent_schedules(id,project_id,agent_id,trigger_type,event_match,enabled)
      VALUES($1,$2,$3,'event','{"kinds":["task.comment_added"]}',$4)`,
        [genericId, projectId, agentId, first === "event"],
      );
      const event = await commentEvent({
        id: 5053,
        taskId: await seedTask(),
        mentionedAgentIds: [agentId],
      });
      const consumer = triggers.buildAgentTriggersConsumer({ db });

      await consumer.handle([event]);
      const original = (
        await pool.query(
          "SELECT id,agent_schedule_id,agent_event_claim_id FROM runs WHERE agent_id=$1",
          [agentId],
        )
      ).rows;

      expect(original).toEqual([
        {
          id: expect.any(String),
          agent_schedule_id: first === "event" ? genericId : scheduleId,
          agent_event_claim_id: expect.any(String),
        },
      ]);
      await pool.query("DELETE FROM agent_schedules WHERE agent_id=$1", [
        agentId,
      ]);
      await pool.query(
        `INSERT INTO agent_schedules(id,project_id,agent_id,trigger_type,event_match)
      VALUES($1,$2,$3,'mention',null),($4,$2,$3,'event','{"kinds":["task.comment_added"]}')`,
        [randomUUID(), projectId, agentId, randomUUID()],
      );
      await consumer.handle([event, event]);
      expect(await runCount(agentId)).toBe(1);
      expect(await suppressionRows(event.taskId!)).toHaveLength(0);
      expect(
        (
          await pool.query(
            "SELECT run_id FROM agent_event_claims WHERE source_agent_id=$1",
            [agentId],
          )
        ).rows,
      ).toEqual([{ run_id: original[0].id }]);
    },
  );

  it("leaves a mention-free comment on the generic path untouched", async () => {
    const agentId = await seedAgent({
      id: "m-generic-only",
      triggers: ["domain_event"],
      kind: "operational",
    });
    const genericId = randomUUID();

    await pool.query(
      `INSERT INTO "agent_schedules" ("id", "agent_id", "project_id", "trigger_type", "event_match")
       VALUES ($1, $2, $3, 'event', '{"kinds":["task.comment_added"]}'::jsonb)`,
      [genericId, agentId, projectId],
    );

    const taskId = await seedTask();

    await triggers
      .buildAgentTriggersConsumer({ db })
      .handle([await commentEvent({ id: 5012, taskId })]);

    expect(await runCount(agentId)).toBe(1);
    expect(await outcomeOf(genericId)).toMatchObject({
      last_outcome: "launched",
    });
  });
});
