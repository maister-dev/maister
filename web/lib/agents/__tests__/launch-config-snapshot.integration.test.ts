// ADR-111 (D5): the agent config is resolved ONCE at launch and snapshotted
// onto runs.agent_config. The prompt injection reads THAT snapshot, never
// re-resolving from the (mutable) agent_project_links.config — so mutating the
// instance config AFTER spawn changes neither the snapshot nor the injected
// block. Driven through launchAgentRun against real Postgres, with allocated
// starts deferred so reservations can be inspected before supervisor dispatch.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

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

import { canonicalCommandJson } from "../../../../runtime/command-json";

import originalOperationalContract from "./operational-v1-original.fixture.json";

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { setPackageMcpScope } from "@/lib/packages/mcp-scope";
import { agentTaskLaunchCapabilityDigest } from "@/lib/tasks/launch-agent-resolution";
import { parseOperationalResult } from "@/lib/run-results/operational-schema";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

vi.mock("@/lib/scheduler/start-allocated-run", () => ({
  startAllocatedRun: vi.fn(async () => ({ started: false, queuePosition: 1 })),
}));

let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: NodePgDatabase;
let cacheRoot: string;
let worktreesTmp: string;
let originalWorktreesRoot: string | undefined;

let launchAgentRun: typeof import("@/lib/agents/launch").launchAgentRun;
let buildAgentPrompt: typeof import("@/lib/agents/launch").buildAgentPrompt;

beforeAll(async () => {
  cacheRoot = await mkdtemp(path.join(os.tmpdir(), "maister-cfg-cache-"));

  testDatabase = await startMainPostgresTestDb({
    databaseName: "maister_test",
  });

  pool = testDatabase.pool;
  db = testDatabase.db;
  // ADR-166: every launch places the run on the local execution host.
  await fakeExecutionHosts(db);

  ({ launchAgentRun, buildAgentPrompt } = await import("@/lib/agents/launch"));
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
  await rm(cacheRoot, { recursive: true, force: true });
});

let projectId: string;
let projectSlug: string;
let executorId: string;

beforeEach(async () => {
  worktreesTmp = await mkdtemp(path.join(os.homedir(), ".maister-cfg-wt-"));
  originalWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;
  process.env.MAISTER_WORKTREES_ROOT = worktreesTmp;

  await pool.query(`DELETE FROM "runs"`);
  await pool.query(`DELETE FROM "agent_project_links"`);
  await pool.query(`DELETE FROM "agents"`);
  await pool.query(`DELETE FROM "project_package_attachments"`);
  await pool.query(`DELETE FROM "package_installs"`);
  await pool.query(`DELETE FROM "projects"`);

  projectId = randomUUID();
  projectSlug = `p-${projectId.slice(0, 8)}`;
  executorId = randomUUID();

  await pool.query(
    `INSERT INTO "projects" ("id", "slug", "name", "repo_path", "main_branch", "branch_prefix", "maister_yaml_path", "task_key", "next_task_number")
     VALUES ($1, $2, 'P', '/tmp/cfg-repo', 'main', 'maister/', '/tmp/maister.yaml', $3, 1)`,
    [
      projectId,
      projectSlug,
      `K${projectId
        .replace(/[^0-9A-Za-z]/g, "")
        .slice(0, 7)
        .toUpperCase()}`,
    ],
  );

  await (db as any)
    .insert((await import("@/lib/db/schema")).platformAcpRunners)
    .values(testPlatformRunnerRow(executorId, "claude"));
  await pool.query(
    `INSERT INTO "platform_runtime_settings" ("id", "default_runner_id")
     VALUES ('singleton', $1)
     ON CONFLICT (id) DO UPDATE SET "default_runner_id" = $1`,
    [executorId],
  );
});

afterEach(async () => {
  if (originalWorktreesRoot === undefined) {
    delete process.env.MAISTER_WORKTREES_ROOT;
  } else {
    process.env.MAISTER_WORKTREES_ROOT = originalWorktreesRoot;
  }
  await rm(worktreesTmp, { recursive: true, force: true });
});

const CONFIG_BLOCK = [
  "config:",
  "  - key: detect_duplicates",
  "    type: boolean",
  "    default: true",
  "  - key: intake_mode",
  "    type: enum",
  "    values:",
  "      - triage_only",
  "      - clarify",
  "    default: clarify",
  "",
].join("\n");

// A workspace:none agent whose .md declares config, attached+trusted, with an
// agent_project_links row carrying the instance config override.
async function seedTriager(
  instanceConfig: Record<string, unknown> | null,
): Promise<string> {
  const installedPath = path.join(cacheRoot, `pkg-${randomUUID().slice(0, 8)}`);

  await mkdir(path.join(installedPath, "maister-agents"), { recursive: true });
  await writeFile(
    path.join(installedPath, "maister-agents", "triager.md"),
    `---
name: Triager
description: d
workspace: none
mode: session
triggers:
  - manual
  - cron
  - webhook
  - domain_event
risk_tier: read_only
${CONFIG_BLOCK}---
Classify the task.
`,
    "utf8",
  );

  const packageInstallId = randomUUID();

  await pool.query(
    `INSERT INTO "package_installs"
       ("id", "source_url", "name", "version_label", "resolved_revision",
        "manifest", "manifest_digest", "installed_path", "package_status", "trust_status")
     VALUES ($1, 'github.com/acme/aif', 'aif', 'v1.0.0', 'rev-1',
             '{}'::jsonb, 'digest', $2, 'Installed', 'trusted')`,
    [packageInstallId, installedPath],
  );
  await pool.query(
    `INSERT INTO "project_package_attachments"
       ("id", "project_id", "package_install_id", "package_name")
     VALUES ($1, $2, $3, 'aif')`,
    [randomUUID(), projectId, packageInstallId],
  );

  const agentId = "aif:triager";

  await pool.query(
    `INSERT INTO "agents" ("id", "package_name", "version_label", "origin", "name", "description", "workspace", "mode", "triggers", "risk_tier", "config_schema", "source_path", "enabled")
     VALUES ($1, 'aif', 'v1.0.0', 'git', 'Triager', 'd', 'none', 'session', '["manual","cron","webhook","domain_event"]'::jsonb, 'read_only', $2::jsonb, $3, true)`,
    [
      agentId,
      JSON.stringify([
        { key: "detect_duplicates", type: "boolean", default: true },
        {
          key: "intake_mode",
          type: "enum",
          values: ["triage_only", "clarify"],
          default: "clarify",
        },
      ]),
      path.join(installedPath, "maister-agents", "triager.md"),
    ],
  );
  await pool.query(
    `INSERT INTO "agent_project_links" ("id", "agent_id", "project_id", "config")
     VALUES ($1, $2, $3, $4::jsonb)`,
    [
      randomUUID(),
      agentId,
      projectId,
      instanceConfig === null ? null : JSON.stringify(instanceConfig),
    ],
  );

  return agentId;
}

async function runAgentConfig(
  runId: string,
): Promise<Record<string, unknown> | null> {
  const res = await pool.query(
    `SELECT "agent_config" FROM "runs" WHERE "id" = $1`,
    [runId],
  );

  return res.rows[0].agent_config as Record<string, unknown> | null;
}

async function seedOperationalQuestionTriager(): Promise<string> {
  const agentId = await seedTriager(null);
  const source = (
    await pool.query<{ source_path: string }>(
      "SELECT source_path FROM agents WHERE id=$1",
      [agentId],
    )
  ).rows[0].source_path;

  await writeFile(
    source,
    (await readFile(source, "utf8")).replace(
      "mode: session",
      "kind: operational\ncompletion: {contract: operational_v1}\nmode: session",
    ),
  );
  await pool.query(
    "UPDATE agents SET kind='operational', completion_contract=$2::jsonb WHERE id=$1",
    [agentId, JSON.stringify({ contract: "operational_v1" })],
  );
  await pool.query("UPDATE package_installs SET manifest=$1::jsonb", [
    JSON.stringify({ spec: { compat: { engine_min: "3.9.0" } } }),
  ]);

  return agentId;
}

describe("ADR-111 launch-time config snapshot", () => {
  it("captures the local persona for manual and triggered reservations and delivers the original prompt after editing the link", async () => {
    const agentId = await seedTriager(null);
    const { resolveEffectiveAgentDefinition } =
      await import("@/lib/agents/effective");
    const effective = await resolveEffectiveAgentDefinition(
      { agentId, projectId },
      db,
    );
    const original = "  Current project role.\n";

    await pool.query(
      "UPDATE agent_project_links SET prompt_override=$1 WHERE project_id=$2 AND agent_id=$3",
      [original, projectId, agentId],
    );
    for (const source of ["manual", "webhook"] as const) {
      const launched = await launchAgentRun({
        agentId,
        projectId,
        trigger: { source },
        db,
      });

      if (!("runId" in launched))
        throw new Error("Expected reserved agent run");
      await pool.query(
        "UPDATE agent_project_links SET prompt_override=$1 WHERE project_id=$2 AND agent_id=$3",
        ["Edited project role.", projectId, agentId],
      );
      const {
        rows: [witness],
      } = await pool.query(
        "SELECT project_agent_profile FROM runs WHERE id=$1",
        [launched.runId],
      );

      expect(witness.project_agent_profile).toMatchObject({
        prompt: original,
        promptOrigin: "project",
        packageInstallId: effective.packageInstallId,
      });
      const prompt = await buildAgentPrompt(db, effective.parsed, {
        id: launched.runId,
        agentId,
        projectId,
        triggerSource: source,
        projectAgentProfile: witness.project_agent_profile,
      });

      expect(prompt.startsWith(original)).toBe(true);
      expect(prompt).not.toContain("Edited project role.");
      await pool.query(
        "UPDATE agent_project_links SET prompt_override=$1 WHERE project_id=$2 AND agent_id=$3",
        [original, projectId, agentId],
      );
    }
  });
  it("retains independent claimed requests through queued launches after schedule deletion", async () => {
    const agentId = await seedTriager({ intake_mode: "triage_only" });
    const requests = [
      "Check {{ literal }} and @capability tokens.\nПроверка 😀",
      "Prepare a separate recurring report.\nДругой запрос",
    ];
    const now = new Date();
    const schedules = requests.map((request) => ({
      id: randomUUID(),
      request,
    }));

    for (const { id: scheduleId, request } of schedules) {
      await pool.query(
        "INSERT INTO agent_schedules(id,agent_id,project_id,trigger_type,cron_expr,timezone,next_fire_at,request_at_launch) VALUES($1,$2,$3,'cron','* * * * *','UTC',$4,$5)",
        [scheduleId, agentId, projectId, now, request],
      );
    }
    const { claimCronAgentAttempt } =
      await import("@/lib/agents/trigger-attempts");

    for (const { id: scheduleId, request } of schedules) {
      const claim = (await claimCronAgentAttempt(
        testDatabase.db,
        scheduleId,
        now,
        new Date(now.getTime() + 60_000),
      ))!;

      await pool.query("DELETE FROM agent_schedules WHERE id=$1", [scheduleId]);
      const result = await launchAgentRun({
        agentId,
        projectId,
        trigger: { source: "cron" },
        agentScheduleId: scheduleId,
        runId: claim.reservedRunId,
        agentTriggerReservation: {
          attemptId: claim.id,
          runId: claim.reservedRunId,
        },
        db,
      });

      expect(result).toMatchObject({
        runId: claim.reservedRunId,
        status: "Pending",
      });
      const row = (
        await pool.query("SELECT * FROM runs WHERE id=$1", [
          claim.reservedRunId,
        ])
      ).rows[0];

      expect(row.agent_schedule_id).toBeNull();
      expect(row.scheduled_request_snapshot.requestAtLaunch).toBe(request);
      const effective = await import("@/lib/agents/effective");
      const definition = await effective.resolveEffectiveAgentDefinition(
        { agentId, projectId },
        db,
      );
      const prompt = await buildAgentPrompt(db, definition.parsed, {
        ...row,
        triggerSource: row.trigger_source,
        scheduledRequestSnapshot: row.scheduled_request_snapshot,
        agentConfig: row.agent_config,
        projectId,
      });

      expect(prompt).toContain("## Current request (scheduled invocation)");
      expect(prompt).toContain(request);
      expect(prompt).toContain("triage_only");
      expect(prompt.split(request)).toHaveLength(2);
      expect(prompt).not.toContain(
        requests.find((other) => other !== request)!,
      );
    }
  });

  it("IT-UX-13 settles a persisted run after actual workspace preparation fails", async () => {
    const agentId = await seedTriager(null);
    const runId = randomUUID();

    await writeFile(
      path.join(worktreesTmp, projectSlug),
      "Blocking file retained for diagnosis",
    );
    await expect(
      launchAgentRun({
        runId,
        agentId,
        projectId,
        trigger: { source: "manual" },
        db,
      }),
    ).rejects.toMatchObject({ code: "ENOTDIR" });
    expect(
      (
        await pool.query(
          "SELECT status,source_agent_id FROM runs WHERE id=$1",
          [runId],
        )
      ).rows[0],
    ).toEqual({ status: "Failed", source_agent_id: agentId });
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM agent_incident_occurrences WHERE original_run_id=$1",
          [runId],
        )
      ).rows[0].n,
    ).toBe(1);
    expect(await readFile(path.join(worktreesTmp, projectSlug), "utf8")).toBe(
      "Blocking file retained for diagnosis",
    );
  });

  it("IT-RPS-03 rejects a remote sibling before reserving a local agent run", async () => {
    const locator = "https://example.org/remote/sibling.git";
    await declareCurrentTestDatabaseWriter(testDatabase);
    await pool.query(
      `INSERT INTO projects (id,slug,name,task_key,source_kind,repo_url,source_locator_digest)
       VALUES ($1,'remote-sibling','Remote','RMT','remote',$2,$3)`,
      [randomUUID(), locator, createHash("sha256").update(locator).digest("hex")],
    );
    const agentId = await seedTriager(null);
    await pool.query("UPDATE agent_project_links SET context_repos=$1 WHERE agent_id=$2",
      [JSON.stringify([{ project: "remote-sibling" }]), agentId]);
    await expect(launchAgentRun({
      agentId, projectId, trigger: { source: "manual" }, db,
    })).rejects.toMatchObject({ code: "PRECONDITION", details: { reason: "project_binding_required" } });
    expect((await pool.query("SELECT id FROM runs WHERE project_id=$1", [projectId])).rows).toEqual([]);
  });

  it("IT-EDGE-RPS-03 refuses remote operational launches before reservation", async () => {
    const locator = "https://example.org/remote/triager.git";
    await declareCurrentTestDatabaseWriter(testDatabase);
    await pool.query("DELETE FROM projects WHERE id=$1", [projectId]);
    await pool.query(
      `INSERT INTO projects (id,slug,name,task_key,source_kind,repo_url,source_locator_digest)
       VALUES ($1,$2,'Remote','RMT','remote',$3,$4)`,
      [projectId, projectSlug, locator, createHash("sha256").update(locator).digest("hex")],
    );
    const agentId = await seedOperationalQuestionTriager();
    await expect(launchAgentRun({
      agentId, projectId, trigger: { source: "manual" }, db,
    })).rejects.toMatchObject({ code: "PRECONDITION", details: { reason: "project_binding_required" } });
    expect((await pool.query("SELECT id FROM runs WHERE project_id=$1", [projectId])).rows).toEqual([]);
  });

  it("IT-UX-01 UX-IT01 IT-OPA-03 IT-OPA-04 IT-EDGE-OPA-01 freezes operational kind, definition and completion before Pending dispatch and package detachment", async () => {
    const agentId = await seedTriager(null);
    const source = (
      await pool.query("SELECT source_path FROM agents WHERE id = $1", [
        agentId,
      ])
    ).rows[0].source_path as string;
    const original = (await readFile(source, "utf8")).replace(
      "mode: session",
      "kind: operational\ncompletion: {contract: operational_v1}\nmode: session",
    );

    await writeFile(source, original);
    await pool.query("UPDATE package_installs SET manifest = $1::jsonb", [
      JSON.stringify({
        spec: {
          schemaVersion: 1,
          name: "aif",
          flows: [],
          capabilities: [],
          compat: { engine_min: "3.9.0" },
        },
        inventory: { skills: [], agents: [], platformAgents: ["triager"] },
      }),
    ]);
    const result = await launchAgentRun({
      agentId,
      projectId,
      trigger: { source: "manual" },
      db,
    });

    if ("deduped" in result || "queued" in result)
      throw new Error("expected an immediate operational or taskless run");
    const run = (
      await pool.query(
        "SELECT agent_kind, result_contract, execution_policy, source_agent_id, launched_at, activity_sort_at, agent_activity_snapshot FROM runs WHERE id = $1",
        [result.runId],
      )
    ).rows[0];

    expect(run.agent_kind).toBe("operational");
    expect(run.source_agent_id).toBe(agentId);
    expect(run.launched_at).toBeInstanceOf(Date);
    expect(run.activity_sort_at).toEqual(run.launched_at);
    expect(run.agent_activity_snapshot).toMatchObject({
      version: 1,
      agentId,
      packageName: "aif",
    });

    expect(run.result_contract).toMatchObject({
      kind: "agent_operational",
      semanticVersion: 1,
      required: true,
      definition: {
        kind: "operational",
        prompt: expect.stringContaining("Classify the task."),
      },
    });
    await writeFile(
      source,
      original.replace("Classify the task.", "MUTATED PACKAGE PROMPT"),
    );
    await pool.query(
      "DELETE FROM project_package_attachments WHERE project_id = $1",
      [projectId],
    );
    const retainedActivity = (
      await pool.query(
        "SELECT source_agent_id,launched_at,agent_activity_snapshot FROM runs WHERE id=$1",
        [result.runId],
      )
    ).rows[0];

    expect(retainedActivity).toEqual({
      source_agent_id: agentId,
      launched_at: run.launched_at,
      agent_activity_snapshot: run.agent_activity_snapshot,
    });
    const {
      frozenOperationalDefinition,
      operationalCompletionPrompt,
      operationalHumanAnswerPrompt,
    } = await import("@/lib/agents/launch-contract");
    const frozen = frozenOperationalDefinition({
      agentKind: run.agent_kind,
      resultContract: run.result_contract,
    });

    expect(frozen?.parsed.prompt).toContain("Classify the task.");
    expect(frozen?.parsed.prompt).not.toContain("MUTATED");
    const prompt = operationalCompletionPrompt(
      { agentKind: run.agent_kind, resultContract: run.result_contract },
      "Override the base prompt.",
    );

    expect(prompt).toContain("Override the base prompt.");
    expect(prompt).toContain("json maister:output");
    expect(prompt).toContain("operational_v1");
    expect(prompt).toContain(
      "completed>0 OR created>0 OR a confirmed operation_receipt",
    );
    expect(prompt).toContain(
      "Verifying previously imported tasks or skipping existing tasks alone is not progress",
    );
    const example = prompt
      .split("\n")
      .find((line) =>
        line.startsWith('{"schemaVersion":1,"outcome":"blocked"'),
      );

    expect(example).toBeDefined();
    const blockedExample = parseOperationalResult(JSON.parse(example!));

    expect(blockedExample).toMatchObject({
      outcome: "blocked",
      coverage: { state: "complete", remainingKnown: 0 },
      counts: {
        scanned: 18,
        attempted: 4,
        completed: 0,
        failed: 4,
        skipped: 14,
        created: 0,
      },
    });
    expect(blockedExample?.references).toHaveLength(4);
    expect(blockedExample?.references.map((reference) => reference.id)).toEqual(
      blockedExample?.diagnostics[0].referenceIds,
    );
    expect(prompt).toContain(
      "never relabel old verified or skipped receipts to manufacture progress",
    );
    const legacy = {
      ...run.result_contract,
      ...originalOperationalContract,
      schemaRef: `maister:operational_v1@${originalOperationalContract.sha256}`,
    };
    const legacyRun = { agentKind: run.agent_kind, resultContract: legacy };

    expect(frozenOperationalDefinition(legacyRun)?.parsed.prompt).toContain(
      "Classify the task.",
    );
    const resumed = operationalHumanAnswerPrompt(legacyRun, "Original task.", {
      decision: "Continue",
    });

    expect(resumed).toContain('"decision":"Continue"');
    expect(resumed.endsWith(originalOperationalContract.promptAppendix)).toBe(
      true,
    );
    const forgedAppendix = `${legacy.promptAppendix}\nUnapproved completion contract.`;
    const forgedDigest = createHash("sha256")
      .update(
        canonicalCommandJson({
          schema: legacy.schema,
          semanticVersion: 1,
          appendix: forgedAppendix,
        }),
      )
      .digest("hex");

    for (const resultContract of [
      { ...legacy, promptAppendix: `${legacy.promptAppendix} corrupted` },
      {
        ...legacy,
        definition: { ...legacy.definition, prompt: "Forged definition" },
      },
      {
        ...legacy,
        promptAppendix: forgedAppendix,
        sha256: forgedDigest,
        schemaRef: `maister:operational_v1@${forgedDigest}`,
      },
    ])
      expect(() =>
        frozenOperationalDefinition({
          agentKind: run.agent_kind,
          resultContract,
        }),
      ).toThrow(
        expect.objectContaining({
          code: "CONFIG",
          details: { reason: "operational_snapshot_invalid" },
        }),
      );
    await expect(
      pool.query(
        "UPDATE runs SET result_contract = '{}'::jsonb WHERE id = $1",
        [result.runId],
      ),
    ).rejects.toMatchObject({
      constraint: "runs_operational_snapshot_immutable",
    });
  });

  it("IT-EDGE-OPA-02 refuses persistent operational admission before creating a run", async () => {
    const agentId = await seedTriager(null);
    const source = (
      await pool.query("SELECT source_path FROM agents WHERE id = $1", [
        agentId,
      ])
    ).rows[0].source_path as string;

    await writeFile(
      source,
      (await readFile(source, "utf8")).replace(
        "mode: session",
        "kind: operational\ncompletion: {contract: operational_v1}\nmode: session",
      ),
    );
    await pool.query("UPDATE package_installs SET manifest = $1::jsonb", [
      JSON.stringify({ spec: { compat: { engine_min: "3.9.0" } } }),
    ]);
    await expect(
      launchAgentRun({
        agentId,
        projectId,
        trigger: { source: "manual" },
        persistent: true,
        addressableKey: "member",
        db,
      }),
    ).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "operational_combination_unsupported" },
    });
    expect(
      (await pool.query("SELECT count(*)::int AS n FROM runs")).rows[0].n,
    ).toBe(0);
  });
  it("supersedes every open agent question only after the new task-bound standalone run is durable", async () => {
    const agentId = await seedOperationalQuestionTriager();
    const schema = await import("@/lib/db/schema");
    const taskId = randomUUID();
    const sourceRunId = randomUUID();
    const hitlRequestId = randomUUID();

    await db.insert(schema.tasks).values({
      id: taskId,
      projectId,
      number: 1,
      title: "Clarify deployment target",
      prompt: "Deploy the service",
    });
    await db.insert(schema.runs).values({
      id: sourceRunId,
      runKind: "agent",
      projectId,
      taskId,
      agentId,
      status: "Done",
      flowVersion: "agent",
      flowRevision: "manual",
      agentWorkspace: "none",
    });
    await db.insert(schema.hitlRequests).values({
      id: hitlRequestId,
      runId: sourceRunId,
      stepId: "agent",
      kind: "agent_question",
      taskId,
      activationState: "active",
      reTriggerMode: "agent",
      prompt: "Which deployment target should be used?",
      schema: {
        schemaVersion: 1,
        fields: [
          {
            name: "target",
            type: "enum",
            required: true,
            options: ["staging", "production"],
          },
        ],
      },
    });
    await db.insert(schema.taskClarifications).values({
      id: randomUUID(),
      taskId,
      seq: 1,
      sourceHitlRequestId: hitlRequestId,
      originRunId: sourceRunId,
      originAgentId: agentId,
      originKind: "agent_run",
      question: "Which deployment target should be used?",
      questionSchema: {
        schemaVersion: 1,
        fields: [
          {
            name: "target",
            type: "enum",
            required: true,
            options: ["staging", "production"],
          },
        ],
      },
      reTriggerMode: "agent",
    });
    await db.insert(schema.assignments).values({
      id: randomUUID(),
      projectId,
      runId: sourceRunId,
      taskId,
      hitlRequestId,
      actionKind: "agent_question",
      title: "Agent clarification required",
    });

    const result = await launchAgentRun({
      agentId,
      projectId,
      taskId,
      trigger: { source: "manual" },
      db,
    });

    if ("deduped" in result || "queued" in result)
      throw new Error("expected an immediate operational or taskless run");

    const [question] = await db
      .select({
        supersededAt: schema.hitlRequests.supersededAt,
        supersededByRunId: schema.hitlRequests.supersededByRunId,
      })
      .from(schema.hitlRequests)
      .where(
        (await import("drizzle-orm")).eq(schema.hitlRequests.id, hitlRequestId),
      );
    const [assignment] = await db
      .select({ status: schema.assignments.status })
      .from(schema.assignments)
      .where(
        (await import("drizzle-orm")).eq(
          schema.assignments.hitlRequestId,
          hitlRequestId,
        ),
      );
    const [successor] = await db
      .select({ id: schema.runs.id, taskId: schema.runs.taskId })
      .from(schema.runs)
      .where((await import("drizzle-orm")).eq(schema.runs.id, result.runId));

    expect(successor).toEqual({ id: result.runId, taskId });
    expect(question?.supersededAt).toBeInstanceOf(Date);
    expect(question?.supersededByRunId).toBe(result.runId);
    expect(assignment?.status).toBe("cancelled");
  });

  it("rolls back the successor when superseding an active question fails", async () => {
    const agentId = await seedOperationalQuestionTriager();
    const schema = await import("@/lib/db/schema");
    const taskId = randomUUID();
    const sourceRunId = randomUUID();
    const hitlRequestId = randomUUID();

    await db.insert(schema.tasks).values({
      id: taskId,
      projectId,
      number: 1,
      title: "Clarify deployment target",
      prompt: "Deploy the service",
    });
    await db.insert(schema.runs).values({
      id: sourceRunId,
      runKind: "agent",
      projectId,
      taskId,
      agentId,
      status: "Done",
      flowVersion: "agent",
      flowRevision: "manual",
      agentWorkspace: "none",
    });
    await db.insert(schema.hitlRequests).values({
      id: hitlRequestId,
      runId: sourceRunId,
      stepId: "agent",
      kind: "agent_question",
      taskId,
      activationState: "active",
      reTriggerMode: "agent",
      prompt: "Which deployment target should be used?",
      schema: {
        schemaVersion: 1,
        fields: [
          {
            name: "target",
            type: "enum",
            required: true,
            options: ["staging", "production"],
          },
        ],
      },
    });
    await db.insert(schema.taskClarifications).values({
      id: randomUUID(),
      taskId,
      seq: 1,
      sourceHitlRequestId: hitlRequestId,
      originRunId: sourceRunId,
      originAgentId: agentId,
      originKind: "agent_run",
      question: "Which deployment target should be used?",
      questionSchema: {
        schemaVersion: 1,
        fields: [
          {
            name: "target",
            type: "enum",
            required: true,
            options: ["staging", "production"],
          },
        ],
      },
      reTriggerMode: "agent",
    });
    await db.insert(schema.assignments).values({
      id: randomUUID(),
      projectId,
      runId: sourceRunId,
      taskId,
      hitlRequestId,
      actionKind: "agent_question",
      title: "Agent clarification required",
    });

    await pool.query(`
      CREATE FUNCTION raise_agent_question_supersession() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'forced agent-question supersession failure'
          USING CONSTRAINT='test_agent_question_supersession';
      END;
      $$
    `);
    await pool.query(`
      CREATE TRIGGER raise_agent_question_supersession
      BEFORE UPDATE OF superseded_at ON hitl_requests
      FOR EACH ROW
      WHEN (NEW.kind = 'agent_question')
      EXECUTE FUNCTION raise_agent_question_supersession()
    `);

    try {
      await expect(
        launchAgentRun({
          agentId,
          projectId,
          taskId,
          trigger: { source: "manual" },
          db,
        }),
      ).rejects.toMatchObject({
        code: "CRASH",
        details: {
          sqlState: "P0001",
          constraint: "test_agent_question_supersession",
        },
      });
    } finally {
      await pool.query(
        "DROP TRIGGER IF EXISTS raise_agent_question_supersession ON hitl_requests",
      );
      await pool.query(
        "DROP FUNCTION IF EXISTS raise_agent_question_supersession()",
      );
    }

    const successors = await db
      .select({ id: schema.runs.id })
      .from(schema.runs)
      .where(
        (await import("drizzle-orm")).and(
          (await import("drizzle-orm")).eq(schema.runs.taskId, taskId),
          (await import("drizzle-orm")).ne(schema.runs.id, sourceRunId),
        ),
      );
    const [question] = await db
      .select({ supersededAt: schema.hitlRequests.supersededAt })
      .from(schema.hitlRequests)
      .where(
        (await import("drizzle-orm")).eq(schema.hitlRequests.id, hitlRequestId),
      );
    const [assignment] = await db
      .select({ status: schema.assignments.status })
      .from(schema.assignments)
      .where(
        (await import("drizzle-orm")).eq(
          schema.assignments.hitlRequestId,
          hitlRequestId,
        ),
      );

    expect(successors).toEqual([]);
    expect(question?.supersededAt).toBeNull();
    expect(assignment?.status).toBe("open");
  });

  it("rejects an unbound required MCP before allocating a Run under inherited tool policy", async () => {
    const agentId = await seedTriager(null);
    const {
      rows: [agent],
    } = await pool.query<{ source_path: string }>(
      "SELECT source_path FROM agents WHERE id=$1",
      [agentId],
    );
    const original = await readFile(agent.source_path, "utf8");

    await writeFile(
      agent.source_path,
      original.replace(/^---\n/, "---\ncapability_profile: {mcps: [design]}\n"),
    );
    await expect(
      launchAgentRun({
        agentId,
        projectId,
        trigger: { source: "manual" },
        db,
      }),
    ).rejects.toMatchObject({
      details: { reason: "required_mcp_binding_missing" },
    });
    expect(
      (await pool.query("SELECT id FROM runs WHERE project_id=$1", [projectId]))
        .rows,
    ).toEqual([]);
  });

  it("invalidates accepted capability evidence after a project MCP scope change", async () => {
    await seedTriager(null);
    const {
      rows: [attachment],
    } = await pool.query<{
      id: string;
      package_install_id: string;
      scope_revision: number;
    }>(
      "SELECT id,package_install_id,scope_revision FROM project_package_attachments WHERE project_id=$1",
      [projectId],
    );

    await pool.query(
      `UPDATE package_installs SET manifest='{"spec":{"mcps":[{"id":"design","scope":"package"}]}}'::jsonb WHERE id=$1`,
      [attachment.package_install_id],
    );
    const accepted = await agentTaskLaunchCapabilityDigest(testDatabase.db, projectId);
    const current = await setPackageMcpScope(
      {
        projectId,
        attachmentId: attachment.id,
        refId: "design",
        mutation: {
          scope: "project",
          expectedInstallId: attachment.package_install_id,
          expectedRevision: attachment.scope_revision,
        },
      },
      testDatabase.db,
    );

    expect(current?.sharedWithAgents).toBe(true);
    expect(await agentTaskLaunchCapabilityDigest(testDatabase.db, projectId)).not.toBe(
      accepted,
    );
  });

  it("persists runs.agent_config = resolved (instance over declared default)", async () => {
    const agentId = await seedTriager({ intake_mode: "triage_only" });

    const result = await launchAgentRun({
      agentId,
      projectId,
      trigger: { source: "manual" },
      db,
    });

    if ("deduped" in result || "queued" in result)
      throw new Error("expected an immediate operational or taskless run");

    // intake_mode overridden by the instance; detect_duplicates is the default.
    expect(await runAgentConfig(result.runId)).toEqual({
      detect_duplicates: true,
      intake_mode: "triage_only",
    });
    expect(
      (
        await pool.query("SELECT knowledge_access FROM runs WHERE id=$1", [
          result.runId,
        ])
      ).rows[0]?.knowledge_access,
    ).toBeNull();
  });

  it("IT-CBE-04 freezes server-owned project input restrictions before a native specialist can start", async () => {
    const agentId = await seedTriager(null);
    const result = await launchAgentRun({
      agentId,
      projectId,
      trigger: { source: "manual" },
      db,
      resultContract: {
        kind: "agent_profile",
        nativeContract: "evidence_findings_v1",
        profileName: "findings",
        schemaRef: "native@aaaaaaaaaaaa:findings.v1",
        schemaVersion: 1,
        sha256: "b".repeat(64),
        required: true,
        schema: { schemaVersion: 1, fields: [] },
        sourceFlowRevisionId: "pinned-native-profile",
      },
    });

    if ("deduped" in result) throw new Error("unexpected dedup");
    expect(
      (
        await pool.query(
          "SELECT status,knowledge_access FROM runs WHERE id=$1",
          [result.runId],
        )
      ).rows[0],
    ).toEqual({
      status: "Pending",
      knowledge_access: {
        schemaVersion: 1,
        state: "complete",
        generation: 1,
        restrictions: [{ kind: "project_context", projectId }],
      },
    });
  });

  it("a null instance snapshots all declared defaults", async () => {
    const agentId = await seedTriager(null);

    const result = await launchAgentRun({
      agentId,
      projectId,
      trigger: { source: "manual" },
      db,
    });

    if ("deduped" in result || "queued" in result)
      throw new Error("expected an immediate operational or taskless run");

    expect(await runAgentConfig(result.runId)).toEqual({
      detect_duplicates: true,
      intake_mode: "clarify",
    });
  });

  it("mutating agent_project_links.config AFTER spawn changes neither the snapshot nor the injected block", async () => {
    const agentId = await seedTriager({ intake_mode: "triage_only" });

    const result = await launchAgentRun({
      agentId,
      projectId,
      trigger: { source: "manual" },
      db,
    });

    if ("deduped" in result || "queued" in result)
      throw new Error("expected an immediate operational or taskless run");

    const snapshotBefore = await runAgentConfig(result.runId);

    // Mutate the instance config to the opposite value AFTER the run launched.
    await pool.query(
      `UPDATE "agent_project_links" SET "config" = $1::jsonb WHERE "agent_id" = $2 AND "project_id" = $3`,
      [JSON.stringify({ intake_mode: "clarify" }), agentId, projectId],
    );

    // The persisted snapshot is unchanged by the post-launch mutation.
    expect(await runAgentConfig(result.runId)).toEqual(snapshotBefore);
    expect(snapshotBefore).toEqual({
      detect_duplicates: true,
      intake_mode: "triage_only",
    });

    // The prompt built from the persisted run reads the snapshot — still the
    // original value, NOT the mutated instance value.
    const runRows = await (db as any)
      .select()
      .from((await import("@/lib/db/schema")).runs)
      .where(
        (await import("drizzle-orm")).eq(
          (await import("@/lib/db/schema")).runs.id,
          result.runId,
        ),
      );
    const { resolveEffectiveAgentDefinition } =
      await import("@/lib/agents/effective");
    const effective = await resolveEffectiveAgentDefinition(
      { agentId, projectId },
      db,
    );
    const prompt = await buildAgentPrompt(db, effective.parsed, runRows[0]);

    expect(prompt).toContain("Effective configuration");
    expect(prompt).toContain("triage_only");
    expect(prompt).not.toContain("clarify");
  });
});

it.each(["manual", "domain_event", "webhook"] as const)(
  "preserves ordinary %s payloads without interpreting scheduled input",
  async (source) => {
    const agentId = await seedTriager(null);
    const payload = {
      kind: "budget_restart",
      requestAtLaunch: "ordinary payload data",
    };
    const launched = await launchAgentRun({
      agentId,
      projectId,
      trigger: { source, payload },
      db,
    });

    if (!("runId" in launched)) throw new Error("Expected ordinary launch");
    const row = (
      await pool.query(
        "SELECT scheduled_request_snapshot,trigger_payload FROM runs WHERE id=$1",
        [launched.runId],
      )
    ).rows[0];

    expect(row).toEqual({
      scheduled_request_snapshot: null,
      trigger_payload: payload,
    });
    await expect(
      launchAgentRun({
        agentId,
        projectId,
        trigger: { source },
        scheduledRequestSnapshot: {
          version: 1,
          scheduleId: randomUUID(),
          triggerAttemptId: randomUUID(),
          requestAtLaunch: "forged source",
        },
        db,
      }),
    ).rejects.toMatchObject({ code: "CONFIG" });
  },
);

describe("ADR-255 P6 unified effective profile & attachment digest (IT-DAD-03)", () => {
  it("IT-DAD-03: resolves one effective profile with distinct linkRevision vs schedulesRevision, extends attachmentDigest across capability controls, preserves fields on schedule-only edits, and rejects stale saves", async () => {
    const agentId = await seedTriager({ intake_mode: "triage_only" });
    const {
      resolveEffectiveProjectAgentProfile,
      readProjectAgentProfile,
      captureProjectAgentProfile,
      retainedProjectAgentProfile,
    } = await import("@/lib/agents/project-instance-profile");
    const { updateAgentLink } = await import("@/lib/agents/project-links");
    const { readBindingImpact } = await import("@/lib/agents/binding-review");
    const { taskAgentAttachmentDigest } =
      await import("@/lib/tasks/agent-attachment-digest");
    const { agentProjectLinks } = await import("@/lib/db/schema");
    const { and, eq } = await import("drizzle-orm");

    const loadLink = async () => {
      const [row] = await db
        .select()
        .from(agentProjectLinks)
        .where(
          and(
            eq(agentProjectLinks.projectId, projectId),
            eq(agentProjectLinks.agentId, agentId),
          ),
        );

      return row;
    };

    const initialProfile = await resolveEffectiveProjectAgentProfile(
      db as any,
      { projectId, agentId },
    );

    expect(initialProfile.profileVersion).toBe(2);
    expect(initialProfile.revisions).toEqual({
      linkRevision: 1,
      schedulesRevision: 1,
    });
    expect(initialProfile.runner.resolvedRunnerId).toBe(executorId);
    expect(initialProfile.runner.origin).toBe("platform_default");
    expect(initialProfile.prompt.origin).toBe("package");
    expect(initialProfile.config.resolved).toEqual({
      detect_duplicates: true,
      intake_mode: "triage_only",
    });
    expect(initialProfile.config.origins).toEqual({
      detect_duplicates: "package_default",
      intake_mode: "instance_override",
    });
    expect(initialProfile.skills.mode).toBe("inherited_all");
    expect(initialProfile.nativeSubagentPolicy).toEqual({
      policy: "inherited",
      origin: "inherited",
    });
    expect(initialProfile.toolAuthority).toEqual({
      override: null,
      origin: "inherited",
    });

    const baselineDigest = initialProfile.attachmentDigest;
    const linkBefore = await loadLink();

    expect(baselineDigest).toBe(
      taskAgentAttachmentDigest(linkBefore, { additionalMcpRefs: [] }),
    );

    // Non-execution-relevant schedule-only edit: preserves every other link
    // field (`config`, capability controls) and leaves `taskAgentAttachmentDigest`
    // identical even as both `schedulesRevision` and DB-triggered `linkRevision`
    // advance to invalidate stale binding reviews.
    const impactBeforeSchedule = await readBindingImpact(db as any, {
      projectId,
      agentId,
    });

    await updateAgentLink(
      {
        projectId,
        agentId,
        review: impactBeforeSchedule.guard,
        patch: {
          schedulesRevision: 1,
          schedules: [
            {
              triggerType: "cron",
              cronExpr: "0 9 * * *",
              timezone: "UTC",
              enabled: true,
            },
          ],
        },
      },
      db as any,
    );

    const afterSchedule = await resolveEffectiveProjectAgentProfile(db as any, {
      projectId,
      agentId,
    });

    expect(afterSchedule.revisions).toEqual({
      linkRevision: 2,
      schedulesRevision: 2,
    });
    expect(afterSchedule.config.resolved).toEqual({
      detect_duplicates: true,
      intake_mode: "triage_only",
    });
    expect(afterSchedule.attachmentDigest).toBe(baselineDigest);

    // v1 profile reader preserves schedules_revision as its revision.
    expect(await readProjectAgentProfile(db as any, projectId, agentId)).toEqual({
      revision: 2,
      promptOverride: null,
      additionalMcpRefs: [],
    });

    // Save capability controls (selectedSkillPins, toolAuthorityOverride,
    // nativeSubagentPolicy) with expectedInstallId + expectedLinkRevision.
    // Seed real catalog-enabled ready capability import + skill files so
    // T32 selected-skill validation verifies real digests end-to-end.
    const { packageSkillTreeDigest } =
      await import("../../../../runtime/package-skill-tree");
    const {
      rows: [pkgInfo],
    } = await pool.query<{
      attachment_id: string;
      installed_path: string;
    }>(
      `SELECT a.id AS attachment_id, i.installed_path
       FROM project_package_attachments a
       JOIN package_installs i ON i.id = a.package_install_id
       WHERE a.project_id = $1 AND a.package_name = 'aif'`,
      [projectId],
    );
    await mkdir(path.join(pkgInfo.installed_path, "skills", "alpha-skill"), {
      recursive: true,
    });
    await mkdir(path.join(pkgInfo.installed_path, "skills", "beta-skill"), {
      recursive: true,
    });
    await writeFile(
      path.join(pkgInfo.installed_path, "skills", "alpha-skill", "SKILL.md"),
      "# Alpha\n",
      "utf8",
    );
    await writeFile(
      path.join(pkgInfo.installed_path, "skills", "beta-skill", "SKILL.md"),
      "# Beta\n",
      "utf8",
    );
    await pool.query(
      `INSERT INTO "capability_imports"
         ("id", "project_id", "package_install_id", "capability_ref_id", "source",
          "version_tag", "resolved_revision", "manifest_digest", "manifest",
          "installed_path", "setup_status", "package_status", "trust_status")
       VALUES ($1, $2, $3, 'core-skills', 'flow-package', 'v1.0.0', 'rev-1',
               'digest', '{}'::jsonb, $4, 'not_required', 'Installed', 'trusted')`,
      [
        randomUUID(),
        projectId,
        initialProfile.packageInstallId,
        pkgInfo.installed_path,
      ],
    );

    const impactBeforeCap = await readBindingImpact(db as any, {
      projectId,
      agentId,
    });
    const pinA = {
      packageName: "aif",
      attachmentId: pkgInfo.attachment_id,
      packageInstallId: initialProfile.packageInstallId,
      resolvedRevision: "rev-1",
      bundleId: "core-skills",
      slug: "alpha-skill",
      treeDigest: await packageSkillTreeDigest(
        path.join(pkgInfo.installed_path, "skills", "alpha-skill"),
      ),
    };
    const pinB = {
      packageName: "aif",
      attachmentId: pkgInfo.attachment_id,
      packageInstallId: initialProfile.packageInstallId,
      resolvedRevision: "rev-1",
      bundleId: "core-skills",
      slug: "beta-skill",
      treeDigest: await packageSkillTreeDigest(
        path.join(pkgInfo.installed_path, "skills", "beta-skill"),
      ),
    };

    // Stale expectedLinkRevision must be refused with CONFLICT.
    await expect(
      updateAgentLink(
        {
          projectId,
          agentId,
          review: impactBeforeCap.guard,
          patch: {
            expectedLinkRevision: 99,
            expectedInstallId: initialProfile.packageInstallId,
            nativeSubagentPolicy: "allowed",
          },
        },
        db as any,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Stale expectedInstallId must be refused with CONFLICT.
    await expect(
      updateAgentLink(
        {
          projectId,
          agentId,
          review: impactBeforeCap.guard,
          patch: {
            expectedLinkRevision: 2,
            expectedInstallId: "wrong-install-id",
            nativeSubagentPolicy: "allowed",
          },
        },
        db as any,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Valid capability controls save bumps linkRevision to 3 while keeping
    // schedulesRevision = 2 (proving linkRevision and schedulesRevision diverge!).
    await updateAgentLink(
      {
        projectId,
        agentId,
        review: impactBeforeCap.guard,
        patch: {
          expectedLinkRevision: 2,
          expectedInstallId: initialProfile.packageInstallId,
          selectedSkillPins: [pinB, pinA],
          toolAuthorityOverride: {
            allowedTools: ["Read", "Grep"],
            withheldOptionalMcps: ["optional-mcp"],
            strictEnforcement: true,
          },
          nativeSubagentPolicy: "allowed",
        },
      },
      db as any,
    );

    const afterCap = await resolveEffectiveProjectAgentProfile(db as any, {
      projectId,
      agentId,
    });

    expect(afterCap.revisions).toEqual({
      linkRevision: 3,
      schedulesRevision: 2,
    });
    expect(afterCap.skills.mode).toBe("explicit_pinned");
    expect(afterCap.skills.selectedSkillPins).toHaveLength(2);
    expect(afterCap.toolAuthority).toEqual({
      override: {
        allowedTools: ["Grep", "Read"],
        withheldOptionalMcps: ["optional-mcp"],
        strictEnforcement: true,
      },
      origin: "link_override",
    });
    expect(afterCap.nativeSubagentPolicy).toEqual({
      policy: "allowed",
      origin: "link_override",
    });
    expect(afterCap.attachmentDigest).not.toBe(baselineDigest);

    // Order-invariant canonical digest: swapping pin order & allowedTools order
    // produces the exact same attachmentDigest.
    const capLink = await loadLink();
    const permutedDigest = taskAgentAttachmentDigest(
      {
        ...capLink,
        selectedSkillPins: [pinA, pinB],
        toolAuthorityOverride: {
          allowedTools: ["Grep", "Read"],
          withheldOptionalMcps: ["optional-mcp"],
          strictEnforcement: true,
        },
      },
      { additionalMcpRefs: [] },
    );

    expect(permutedDigest).toBe(afterCap.attachmentDigest);

    // Explicit empty selectedSkillPins ([]) produces a distinct digest from inherited (null).
    const emptyPinsDigest = taskAgentAttachmentDigest(
      {
        ...linkBefore,
        selectedSkillPins: [],
      },
      { additionalMcpRefs: [] },
    );

    expect(emptyPinsDigest).not.toBe(baselineDigest);

    // Non-execution-relevant routeWhenOverride change does NOT change attachmentDigest.
    const routeOnlyDigest = taskAgentAttachmentDigest(
      {
        ...capLink,
        routeWhenOverride: "Prefer for backend triage",
      },
      { additionalMcpRefs: [] },
    );

    expect(routeOnlyDigest).toBe(afterCap.attachmentDigest);

    // Frozen snapshot captures capability controls while remaining v1-compatible.
    const { resolveEffectiveAgentDefinition } =
      await import("@/lib/agents/effective");
    const effective = await resolveEffectiveAgentDefinition(
      { projectId, agentId },
      db,
    );
    const snapshot = await db.transaction((tx) =>
      captureProjectAgentProfile(tx as any, {
        projectId,
        agentId,
        packageName: effective.packageName,
        packageInstallId: effective.packageInstallId,
        definition: effective.parsed,
      }),
    );

    expect(snapshot.version).toBe(1);
    expect(snapshot.linkRevision).toBe(2); // v1 schedules_revision
    expect(snapshot.attachmentLinkRevision).toBe(3);
    expect(snapshot.nativeSubagentPolicy).toBe("allowed");
    expect(snapshot.selectedSkillPins).toHaveLength(2);
    expect(snapshot.toolAuthorityOverride).toEqual({
      allowedTools: ["Grep", "Read"],
      withheldOptionalMcps: ["optional-mcp"],
      strictEnforcement: true,
    });
    expect(
      retainedProjectAgentProfile(snapshot, {
        projectId,
        agentId,
        packageInstallId: effective.packageInstallId,
      }),
    ).toEqual(snapshot);

    // Set -> clear -> restored inheritance reproduces exact baseline digest!
    const impactBeforeClear = await readBindingImpact(db as any, {
      projectId,
      agentId,
    });

    await updateAgentLink(
      {
        projectId,
        agentId,
        review: impactBeforeClear.guard,
        patch: {
          expectedLinkRevision: 3,
          expectedInstallId: initialProfile.packageInstallId,
          selectedSkillPins: null,
          toolAuthorityOverride: null,
          nativeSubagentPolicy: "inherited",
        },
      },
      db as any,
    );

    const restored = await resolveEffectiveProjectAgentProfile(db as any, {
      projectId,
      agentId,
    });

    expect(restored.revisions).toEqual({
      linkRevision: 4,
      schedulesRevision: 2,
    });
    expect(restored.attachmentDigest).toBe(baselineDigest);
    expect(restored.skills.mode).toBe("inherited_all");
    expect(restored.nativeSubagentPolicy).toEqual({
      policy: "inherited",
      origin: "inherited",
    });
  });
});
