import type { ScheduledAgentRequestSnapshot } from "@/lib/agents/scheduled-request";
import type { Db } from "@/lib/execution-host/db";

import { createHash, randomUUID } from "node:crypto";
import { rm, writeFile, readFile, access } from "node:fs/promises";
import path from "node:path";

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  getAgentRetryOptions,
  acceptAgentRetry,
  runAgentRetryAdmissionSweep,
  getAgentRetryReceipt,
} from "@/lib/agents/retry";
import { parseAgentRetryRecipe } from "@/lib/agents/retry-snapshot";
import { assertRetryRecipeCurrent } from "@/lib/agents/retry-ownership";
import { prepareUndispatchedAgentFailure } from "@/lib/agents/finalization";
import { getAgentRetryBatchOptions } from "@/lib/agents/retry-batch";
import { runs, runSessions, platformAcpRunners, capabilityRecords, agentProjectMcpAdditions } from "@/lib/db/schema";
import { captureProjectAgentProfile } from "@/lib/agents/project-instance-profile";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { allocateAgentRetryWorktree } from "@/lib/agents/retry-allocation";
import { agentWorkdirPath } from "@/lib/agents/workspace-paths";
import { agentWorktreeBranchName, buildAgentPrompt } from "@/lib/agents/launch";
import { git } from "@/test-support/git-fixture";
import * as worktreeLifecycle from "@/lib/worktree";
import { rearmAgentRetryCleanup } from "@/lib/agents/retry";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import { seedAgentRun } from "@/test-support/agent-run-seed";
import { seedReviewSkillPins } from "@/test-support/agent-grants";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { loadTaskQualificationInput } from "@/lib/tasks/qualification";
import { qualificationFixture } from "@/test-support/task-qualification";
import { insertCommand } from "@/lib/execution-host/commands";
import {
  prepareAgentRetry,
  retryRecipeFor,
  retryDigest,
} from "@/lib/agents/retry-preparation";
import { agentRetryIntents } from "@/lib/db/schema";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

vi.mock(
  import("@/lib/scheduler/start-allocated-run"),
  () => import("@/test-support/queued-allocated-run"),
);
let database: StartedPostgresTestDb;
let sessionUserId: string | null = null;

// Direct handlers have no Next request lifetime; durable admission remains real SQL.
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: vi.fn(),
}));
vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
vi.mock("@/auth", () => ({
  auth: async () => (sessionUserId ? { user: { id: sessionUserId } } : null),
  signIn: vi.fn(),
  signOut: vi.fn(),
  handlers: {},
}));
let root: string;
const previousRoot = process.env.MAISTER_WORKTREES_ROOT;

beforeAll(async () => {
  database = await startMainPostgresTestDb({ databaseName: "agent_retry" });
  root = await mkdtempReal("agent-retry-");
  process.env.MAISTER_WORKTREES_ROOT = path.join(root, "worktrees");
  await fakeExecutionHosts(database.db);
}, 180_000);

afterAll(async () => {
  if (previousRoot === undefined) delete process.env.MAISTER_WORKTREES_ROOT;
  else process.env.MAISTER_WORKTREES_ROOT = previousRoot;
  await database?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

async function fixture(
  workspace: "none" | "worktree" = "none",
  scheduledRequestSnapshot?: ScheduledAgentRequestSnapshot,
): Promise<{
  runId: string;
  userId: string;
  projectId: string;
  runnerId: string;
}> {
  const runId = await seedAgentRun(database.db, {
    runtimeRoot: root,
    scheduledRequestSnapshot,
    definition: `---\nname: Researcher\ndescription: inspect\nmode: session\nworkspace: ${workspace}\ntriggers: [manual, cron]\nrisk_tier: read_only\nplatform_mcp: false\n---\nInspect the task.`,
    workspace,
    resultContract: null,
  });

  return finishedFixture(runId);
}

async function finishedFixture(runId: string): Promise<{
  runId: string;
  userId: string;
  projectId: string;
  runnerId: string;
}> {
  const [run] = await database.db.select().from(runs).where(eq(runs.id, runId));
  const [session] = await database.db
    .select()
    .from(runSessions)
    .where(eq(runSessions.runId, runId));
  const userId = randomUUID();

  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status,must_change_password) VALUES ($1,$2,'member','active',false)",
    [userId, `${userId}@example.test`],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES ($1,$2,$3,'member')",
    [randomUUID(), run.projectId, userId],
  );
  await database.pool.query(
    "INSERT INTO platform_runtime_settings(id,default_runner_id) VALUES ('singleton',$1) ON CONFLICT(id) DO UPDATE SET default_runner_id=excluded.default_runner_id",
    [session.runnerId],
  );
  const prepared = await prepareUndispatchedAgentFailure(runId, {
    db: database.db,
    reason: "agent_dispatch_failed",
  });

  await database.db.transaction(prepared.apply);

  return {
    runId,
    userId,
    projectId: run.projectId!,
    runnerId: session.runnerId!,
  };
}

it.each(["pre_work_retry", "fresh_qualification"] as const)(
  "IT-CBE-06 legacy %s retry admission cannot downgrade a native source through a previously issued preview",
  async (strategy) => {
    const source =
      strategy === "fresh_qualification"
        ? await failedQualificationFixture()
        : await fixture();
    const preview = await getAgentRetryOptions(
      database.db,
      source.runId,
      source.userId,
    );

    expect(preview.eligible).toBe(true);
    await database.pool.query(
      "UPDATE runs SET knowledge_access=$2::jsonb WHERE id=$1",
      [
        source.runId,
        JSON.stringify({
          schemaVersion: 1,
          state: "complete",
          generation: 1,
          restrictions: [
            { kind: "project_context", projectId: source.projectId },
          ],
        }),
      ],
    );
    expect(
      await getAgentRetryOptions(database.db, source.runId, source.userId),
    ).toMatchObject({ eligible: false, reason: "retry_source_unsupported" });
    await expect(
      acceptAgentRetry(database.db, source.runId, source.userId, {
        requestKey: randomUUID(),
        previewFingerprint: preview.previewFingerprint,
        runnerId: source.runnerId,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "retry_source_unsupported" },
    });
    expect(
      (
        await database.pool.query(
          "SELECT id FROM agent_retry_intents WHERE source_run_id=$1",
          [source.runId],
        )
      ).rows,
    ).toEqual([]);
  },
);

it("accepts a positively proven operational pre-dispatch failure even when its outcome cause is operational_execution_failed", async () => {
  const runId = await seedAgentRun(database.db, {
    runtimeRoot: root,
    definition:
      "---\nname: Operator\ndescription: inspect\nkind: operational\ncompletion: {contract: operational_v1}\nmode: session\nworkspace: none\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nInspect.",
    workspace: "none",
    resultContract: null,
    operational: true,
  });
  const source = await finishedFixture(runId);
  const options = await getAgentRetryOptions(database.db, runId, source.userId);

  expect(options).toMatchObject({ eligible: true, reason: null });
  expect(
    (
      await database.pool.query(
        "SELECT payload->>'failurePhase' phase FROM domain_events WHERE run_id=$1 AND kind='run.failed' ORDER BY occurred_at DESC LIMIT 1",
        [runId],
      )
    ).rows[0].phase,
  ).toBe("before_dispatch");
});

it("refuses authenticated cross-origin operational launch before allocation and preserves a real same-origin taskless launch", async () => {
  const runId = await seedAgentRun(database.db, {
    runtimeRoot: root,
    definition:
      "---\nname: Operator\ndescription: inspect\nkind: operational\ncompletion: {contract: operational_v1}\nmode: session\nworkspace: none\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nInspect.",
    workspace: "none",
    resultContract: null,
    operational: true,
  });
  const source = await finishedFixture(runId);
  const {
    rows: [context],
  } = await database.pool.query<{ slug: string; agent_id: string }>(
    "SELECT p.slug,r.agent_id FROM runs r JOIN projects p ON p.id=r.project_id WHERE r.id=$1",
    [runId],
  );
  const { POST } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/launch/route");
  const { NextRequest } = await import("next/server");
  const url = `http://test/api/projects/${context!.slug}/agents/${encodeURIComponent(context!.agent_id)}/launch`;
  const params = {
    params: Promise.resolve({
      slug: context!.slug,
      agentId: context!.agent_id,
    }),
  };

  sessionUserId = source.userId;
  const refused = await POST(
    new NextRequest(url, {
      method: "POST",
      headers: { Origin: "https://evil.invalid" },
      body: "{}",
    }),
    params,
  );

  expect(refused.status).toBe(403);
  expect(
    (
      await database.pool.query("SELECT id FROM runs WHERE project_id=$1", [
        source.projectId,
      ])
    ).rows,
  ).toHaveLength(1);
  const accepted = await POST(
    new NextRequest(url, {
      method: "POST",
      headers: { Origin: "http://test" },
      body: "{}",
    }),
    params,
  );

  expect(accepted.status).toBe(202);
  expect(await accepted.json()).toMatchObject({ status: "Pending" });
  expect(
    (
      await database.pool.query<{ task_id: string | null }>(
        "SELECT task_id FROM runs WHERE project_id=$1",
        [source.projectId],
      )
    ).rows,
  ).toEqual([{ task_id: null }, { task_id: null }]);
});

it("refuses authenticated cross-origin batch retry before accepting any item", async () => {
  const source = await fixture();
  const {
    rows: [context],
  } = await database.pool.query<{ slug: string; agent_id: string }>(
    "SELECT p.slug,r.agent_id FROM runs r JOIN projects p ON p.id=r.project_id WHERE r.id=$1",
    [source.runId],
  );
  const options = await getAgentRetryBatchOptions(
    database.db,
    { ...source, agentId: context!.agent_id },
    { runIds: [source.runId] },
  );
  const { POST } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/retry/route");
  const { NextRequest } = await import("next/server");

  expect(options.items).toHaveLength(1);
  expect(options.items[0]!.options?.eligible).toBe(true);
  sessionUserId = source.userId;
  const response = await POST(
    new NextRequest(
      `http://test/api/projects/${context!.slug}/agents/${encodeURIComponent(context!.agent_id)}/retry`,
      {
        method: "POST",
        headers: { Origin: "https://evil.invalid" },
        body: JSON.stringify({
          runnerId: source.runnerId,
          items: options.items.map((item) => ({
            runId: item.runId,
            requestKey: randomUUID(),
            previewFingerprint: item.options!.previewFingerprint,
            strategy: item.options!.strategy,
          })),
        }),
      },
    ),
    {
      params: Promise.resolve({
        slug: context!.slug,
        agentId: context!.agent_id,
      }),
    },
  );

  expect(response.status).toBe(403);
  expect(
    (
      await database.pool.query(
        "SELECT id FROM agent_retry_intents WHERE source_run_id=$1",
        [source.runId],
      )
    ).rows,
  ).toEqual([]);
  expect(
    (
      await database.pool.query(
        "SELECT id FROM runs WHERE retry_of_run_id=$1",
        [source.runId],
      )
    ).rows,
  ).toEqual([]);
});

async function failedQualificationFixture(): Promise<
  Awaited<ReturnType<typeof fixture>> & { taskId: string; agentId: string }
> {
  const runId = await seedAgentRun(database.db, {
    runtimeRoot: root,
    definition:
      "---\nname: Qualifier\ndescription: qualify\nkind: operational\ncompletion: {contract: operational_v1}\ntask_qualification: {contract: v1, role: qualifier}\nmode: session\nworkspace: repo_read\nworkspace_ref: task_target\ntriggers: [manual, domain_event]\nrisk_tier: read_only\nplatform_mcp: false\n---\nAssess the current task.",
    workspace: "repo_read",
    resultContract: null,
  });
  const source = await finishedFixture(runId);
  const taskId = randomUUID();
  const agent = await database.pool.query(
    "SELECT agent_id FROM runs WHERE id=$1",
    [runId],
  );

  await database.pool.query(
    "UPDATE package_installs SET manifest=jsonb_build_object('spec',jsonb_build_object('schemaVersion',1,'name',name,'flows','[]'::jsonb,'capabilities','[]'::jsonb,'compat','{\"engine_min\":\"3.10.0\"}'::jsonb),'inventory','{\"skills\":[],\"agents\":[],\"platformAgents\":[\"researcher\"]}'::jsonb) WHERE id=(SELECT package_install_id FROM project_package_attachments WHERE project_id=$1)",
    [source.projectId],
  );
  await database.pool.query(
    "INSERT INTO tasks(id,project_id,number,title,prompt,triage_status) VALUES ($1,$2,1,'Imported issue','Inspect the issue','triaged')",
    [taskId, source.projectId],
  );
  await database.pool.query(
    "UPDATE projects SET task_qualification_override='required' WHERE id=$1",
    [source.projectId],
  );
  await database.pool.query(
    "UPDATE runs SET task_id=$2,trigger_source='domain_event',trigger_payload='{\"kind\":\"task.created\"}' WHERE id=$1",
    [runId, taskId],
  );
  await database.pool.query(
    "UPDATE run_sessions SET acp_session_id='legacy-failed-claude-session' WHERE run_id=$1",
    [runId],
  );

  return { ...source, taskId, agentId: agent.rows[0].agent_id as string };
}

it("prepares a fresh current-task qualification for a legacy failed triager, opts the task in, and prevents duplicate old-run attempts", async () => {
  const source = await failedQualificationFixture();
  const options = await getAgentRetryOptions(
    database.db,
    source.runId,
    source.userId,
  );

  expect(options).toMatchObject({
    eligible: true,
    reason: null,
    strategy: "fresh_qualification",
    qualificationOptIn: true,
    selectedRunnerId: source.runnerId,
  });
  const request = {
    runnerId: source.runnerId,
    requestKey: randomUUID(),
    previewFingerprint: options.previewFingerprint,
    strategy: "fresh_qualification",
  };
  const receipt = await acceptAgentRetry(
    database.db,
    source.runId,
    source.userId,
    request,
  );

  expect(receipt.intentState).toBe("accepted");
  expect(
    (
      await database.pool.query(
        "SELECT qualification_mode,qualification_input_revision FROM tasks WHERE id=$1",
        [source.taskId],
      )
    ).rows[0],
  ).toEqual({
    qualification_mode: "required",
    qualification_input_revision: 1,
  });
  expect(
    await acceptAgentRetry(database.db, source.runId, source.userId, request),
  ).toEqual(receipt);
  await runAgentRetryAdmissionSweep(database.db);
  const settled = await getAgentRetryReceipt(
    database.db,
    source.runId,
    receipt.retryIntentId,
    source.userId,
  );

  expect(settled).toMatchObject({
    intentState: "launched",
    runStatus: "Pending",
  });
  const successor = (
    await database.pool.query(
      "SELECT task_id,trigger_source,task_qualification_snapshot FROM runs WHERE id=$1",
      [settled.runId],
    )
  ).rows[0];

  expect(successor).toMatchObject({
    task_id: source.taskId,
    trigger_source: "manual",
    task_qualification_snapshot: { role: "qualifier", taskId: source.taskId },
  });
  const recipe = (
    await database.pool.query(
      "SELECT recipe FROM agent_retry_intents WHERE id=$1",
      [receipt.retryIntentId],
    )
  ).rows[0].recipe;

  expect(successor.task_qualification_snapshot.sha).toBe(
    recipe.qualificationSha,
  );
  const [successorRun] = await database.db
    .select()
    .from(runs)
    .where(eq(runs.id, settled.runId!));

  expect(successorRun.executionPolicy).toEqual(recipe.policy);
  expect(successorRun.agentConfig ?? {}).toEqual(recipe.configuration);
  const prompt = await buildAgentPrompt(
    database.db,
    recipe.definition.parsed,
    successorRun,
  );

  expect(prompt).toContain("## Fresh qualification request");
  expect(
    await buildAgentPrompt(database.db, recipe.definition.parsed, {
      ...successorRun,
      agentActivitySnapshot: {
        ...successorRun.agentActivitySnapshot,
        retryOrigin: {
          sourceRunId: source.runId,
          intentId: receipt.retryIntentId,
          originalEventId: null,
        },
      },
    }),
  ).not.toContain("## Fresh qualification request");
  expect(
    (
      await database.pool.query(
        "SELECT acp_session_id FROM run_sessions WHERE run_id=$1",
        [source.runId],
      )
    ).rows[0].acp_session_id,
  ).toBe("legacy-failed-claude-session");
});

it("refuses a fresh assessment if its target moves between delivery preparation and launch", async () => {
  const source = await failedQualificationFixture();
  const options = await getAgentRetryOptions(
    database.db,
    source.runId,
    source.userId,
  );
  const receipt = await acceptAgentRetry(
    database.db,
    source.runId,
    source.userId,
    {
      runnerId: source.runnerId,
      requestKey: randomUUID(),
      previewFingerprint: options.previewFingerprint,
      strategy: "fresh_qualification",
    },
  );
  const resolve = worktreeLifecycle.resolveBaseCommit;
  let resolutions = 0;
  const race = vi
    .spyOn(worktreeLifecycle, "resolveBaseCommit")
    .mockImplementation(async (input) => {
      resolutions += 1;
      if (resolutions === 2)
        await git(
          input.projectRepoPath,
          "commit",
          "--allow-empty",
          "-m",
          "Advance qualification target during launch",
        );

      return resolve(input);
    });

  try {
    await runAgentRetryAdmissionSweep(database.db);
  } finally {
    race.mockRestore();
  }
  const settled = await getAgentRetryReceipt(
    database.db,
    source.runId,
    receipt.retryIntentId,
    source.userId,
  );

  expect(resolutions).toBe(2);
  expect(settled).toMatchObject({
    intentState: "refused",
    refusalReason: "retry_context_changed",
    runId: null,
  });
});

it("uses the changed configured runner and serializes different failed sources for the same task into one assessment", async () => {
  const source = await failedQualificationFixture();
  const alternativeId = randomUUID();
  const alternative = testRunnerSnapshot(alternativeId, "codex");

  await database.db.insert(platformAcpRunners).values({
    id: alternativeId,
    adapter: "codex",
    capabilityAgent: "codex",
    model: alternative.model,
    provider: { kind: "openai" },
    permissionPolicy: "default",
    readinessStatus: "Ready",
    readinessReasons: [],
    enabled: true,
  });
  await database.pool.query(
    "UPDATE agent_project_links SET runner_override_id=$2 WHERE project_id=$1",
    [source.projectId, alternativeId],
  );
  const [original] = await database.db
    .select()
    .from(runs)
    .where(eq(runs.id, source.runId));
  const otherRunId = randomUUID();

  await database.db.insert(runs).values({ ...original, id: otherRunId });
  const first = await getAgentRetryOptions(
    database.db,
    source.runId,
    source.userId,
  );
  const second = await getAgentRetryOptions(
    database.db,
    otherRunId,
    source.userId,
  );

  expect(first.selectedRunnerId).toBe(alternativeId);
  const requests = [
    { sourceRunId: source.runId, options: first },
    { sourceRunId: otherRunId, options: second },
  ];
  const outcomes = await Promise.allSettled(
    requests.map((item) =>
      acceptAgentRetry(database.db, item.sourceRunId, source.userId, {
        runnerId: alternativeId,
        requestKey: randomUUID(),
        previewFingerprint: item.options.previewFingerprint,
        strategy: "fresh_qualification",
      }),
    ),
  );

  expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(
    1,
  );
  expect(outcomes.find((item) => item.status === "rejected")).toMatchObject({
    reason: { details: { reason: "retry_task_busy" } },
  });
  await runAgentRetryAdmissionSweep(database.db);
  expect(
    (
      await database.pool.query(
        "SELECT count(*)::int total FROM runs WHERE task_id=$1 AND status='Pending'",
        [source.taskId],
      )
    ).rows[0].total,
  ).toBe(1);
});

it("refuses unresolved source commands and active task work", async () => {
  const unresolved = await failedQualificationFixture();
  const assignment = (
    await database.pool.query(
      "SELECT * FROM execution_assignments WHERE run_id=$1 ORDER BY epoch DESC LIMIT 1",
      [unresolved.runId],
    )
  ).rows[0];

  await insertCommand(database.db, {
    runId: unresolved.runId,
    assignmentId: assignment.id,
    hostId: assignment.execution_host_id,
    assignmentEpoch: assignment.epoch,
    kind: "session.cancel",
    payload: {},
    maxAttempts: 3,
  });
  expect(
    await getAgentRetryOptions(
      database.db,
      unresolved.runId,
      unresolved.userId,
    ),
  ).toMatchObject({ eligible: false, reason: "reconciliation_required" });
  const active = await failedQualificationFixture();
  const [old] = await database.db
    .select()
    .from(runs)
    .where(eq(runs.id, active.runId));

  await database.db
    .insert(runs)
    .values({ ...old, id: randomUUID(), status: "Running", endedAt: null });
  expect(
    await getAgentRetryOptions(database.db, active.runId, active.userId),
  ).toMatchObject({ eligible: false, reason: "retry_task_busy" });
});

it.each(["ready", "needs_information"] as const)(
  "skips an accepted current %s assessment and permits reassessment after repository evidence changes",
  async (decision) => {
    const complete = await failedQualificationFixture();
    const repo = (
      await database.pool.query("SELECT repo_path FROM projects WHERE id=$1", [
        complete.projectId,
      ])
    ).rows[0].repo_path as string;
    const sha = (await git(repo, "rev-parse", "main")).trim();

    await database.pool.query(
      "UPDATE tasks SET qualification_mode='required',triage_status=NULL WHERE id=$1",
      [complete.taskId],
    );
    const input = await loadTaskQualificationInput(
      database.db,
      complete.projectId,
      complete.taskId,
    );
    const qualificationId = randomUUID();
    const assessment = {
      ...qualificationFixture(),
      decision,
      ...(decision === "needs_information"
        ? {
            reasonCodes: ["scope_unclear"],
            nextActions: ["Clarify the requested scope"],
          }
        : {}),
    };

    await database.db.transaction(async (tx) => {
      await tx.execute(
        sql`INSERT INTO task_qualifications(id,project_id,task_id,revision,input_revision,input_digest,request_key,payload_digest,author_kind,author_identity,evidence_target,evidence_sha,value,routing,publication_state,published_at) VALUES (${qualificationId},${complete.projectId},${complete.taskId},1,${input.inputRevision},${input.inputDigest},${randomUUID()},${"a".repeat(64)},'project_token','verified-human-token','main',${sha},${JSON.stringify(assessment)}::jsonb,'{"flowId":null,"runnerId":null,"baseBranch":null,"enqueue":false}'::jsonb,'accepted',now())`,
      );
      await tx.execute(
        sql`UPDATE tasks SET current_qualification_id=${qualificationId},current_qualification_revision=1,qualification_revision_counter=1,triage_status=${decision === "ready" ? "triaged" : "flagged"},triage_flag_origin=${decision === "ready" ? null : "qualification"} WHERE id=${complete.taskId}`,
      );
    });
    expect(
      await getAgentRetryOptions(database.db, complete.runId, complete.userId),
    ).toMatchObject({ eligible: false, reason: "retry_qualification_current" });
    await writeFile(
      path.join(repo, "new-evidence.txt"),
      "Updated repository evidence",
    );
    await git(repo, "add", "new-evidence.txt");
    await git(repo, "commit", "-m", "Advance qualification target");
    expect(
      await getAgentRetryOptions(database.db, complete.runId, complete.userId),
    ).toMatchObject({ eligible: true, strategy: "fresh_qualification" });
  },
);

it.each(["absent", "captured"] as const)(
  "continues a version-one retry with %s request input without changing its bytes or digest",
  async (input) => {
    const snapshot =
      input === "captured"
        ? {
            version: 1 as const,
            scheduleId: randomUUID(),
            triggerAttemptId: randomUUID(),
            requestAtLaunch: "Original legacy retry request 😀",
          }
        : undefined;
    const source = await fixture("none", snapshot);
    const prepared = await prepareAgentRetry(
      database.db,
      source.runId,
      source.userId,
    );
    const recipe = await retryRecipeFor(database.db, prepared, source.runnerId);

    if (recipe.version !== 2)
      throw new Error("Expected current version-two recipe");
    const {
      version: _version,
      strategy: _strategy,
      qualificationSha: _sha,
      ...current
    } = recipe;
    const legacy = {
      ...current,
      version: 1 as const,
      contextDigest: prepared.legacyContextDigest,
    };
    const id = randomUUID();

    await database.db.insert(agentRetryIntents).values({
      id,
      projectId: source.projectId,
      sourceAgentId: recipe.agentId,
      sourceRunId: source.runId,
      actorIdentity: `user:${source.userId}`,
      actorUserId: source.userId,
      requestKey: randomUUID(),
      requestDigest: retryDigest({ id }),
      selectedRunnerId: source.runnerId,
      recipe: legacy,
      previewFingerprint: prepared.options.previewFingerprint,
      successorRunId: randomUUID(),
      dueAt: new Date(Date.now() - 1000),
    });
    const before = (
      await database.pool.query(
        "SELECT recipe::text AS recipe FROM agent_retry_intents WHERE id=$1",
        [id],
      )
    ).rows[0].recipe;

    expect(JSON.parse(before).version).toBe(1);
    if (!snapshot)
      expect(JSON.parse(before)).not.toHaveProperty("scheduledRequestSnapshot");
    await runAgentRetryAdmissionSweep(database.db);
    const receipt = await getAgentRetryReceipt(
      database.db,
      source.runId,
      id,
      source.userId,
    );

    expect(receipt).toMatchObject({
      intentState: "launched",
      runStatus: "Pending",
    });
    const after = (
      await database.pool.query(
        "SELECT recipe::text AS recipe FROM agent_retry_intents WHERE id=$1",
        [id],
      )
    ).rows[0].recipe;

    expect(after).toBe(before);
    expect(
      (
        await database.pool.query(
          "SELECT scheduled_request_snapshot FROM runs WHERE id=$1",
          [receipt.runId],
        )
      ).rows[0].scheduled_request_snapshot,
    ).toEqual(snapshot ?? null);
  },
);

async function acceptRetryWithGrants(source: Awaited<ReturnType<typeof fixture>>) {
  const { rows: [binding] } = await database.pool.query<{
    agent_id: string;
    id: string;
  }>(
    "SELECT agent_id,id FROM agent_project_links WHERE project_id=$1",
    [source.projectId],
  );
  const target = { projectId: source.projectId, agentId: binding.agent_id };
  const effective = await resolveEffectiveAgentDefinition(target, database.db);
  await database.db.insert(capabilityRecords).values({
    id: randomUUID(), projectId: source.projectId, capabilityRefId: "design",
    kind: "mcp", source: "project", label: "Design",
    agents: ["claude"], enforceability: "enforced",
    material: { transport: "http", url: "https://example.test/mcp" },
  });
  await database.db.insert(agentProjectMcpAdditions).values({ linkId: binding.id, refId: "design" });
  const profile = await database.db.transaction((tx) => captureProjectAgentProfile(tx, {
    ...target, definition: effective.parsed, packageName: effective.packageName,
    packageInstallId: effective.packageInstallId,
  }));
  expect(profile.mcpTargets.map((target) => target.refId)).toContain("design");
  await database.db.update(runs).set({ projectAgentProfile: profile }).where(eq(runs.id, source.runId));
  const options = await getAgentRetryOptions(database.db, source.runId, source.userId);
  expect(options.eligible).toBe(true);
  const accepted = await acceptAgentRetry(database.db, source.runId, source.userId, {
    runnerId: source.runnerId, requestKey: randomUUID(), previewFingerprint: options.previewFingerprint,
  });

  return { accepted, profile };
}

it("refuses a retry whose frozen MCP permissions exceed the attachment after acceptance", async () => {
  const source = await fixture("none");
  const { accepted } = await acceptRetryWithGrants(source);
  await database.pool.query(
    "UPDATE agent_project_links SET tool_authority_override=$2 WHERE project_id=$1",
    [source.projectId, { withheldOptionalMcps: ["design"] }],
  );
  await runAgentRetryAdmissionSweep(database.db);
  expect(await getAgentRetryReceipt(database.db, source.runId, accepted.retryIntentId, source.userId))
    .toMatchObject({ intentState: "refused", runId: null });
  expect((await database.pool.query("SELECT id FROM runs WHERE retry_of_run_id=$1", [source.runId])).rowCount)
    .toBe(0);
});

it.each(["untrusted", "changed", "unchanged"] as const)(
  "checks the separately selected skill before retry allocation when the provider is %s",
  async (state) => {
    const db: Db = database.db;
    const source = await fixture("worktree");
    const pins = await seedReviewSkillPins(database, source.projectId, path.join(root, source.projectId));

    await database.pool.query(
      "UPDATE agent_project_links SET selected_skill_pins=$2::jsonb WHERE project_id=$1",
      [source.projectId, JSON.stringify(pins)],
    );
    const { accepted, profile } = await acceptRetryWithGrants(source);

    expect(profile.selectedSkillPins).toEqual(pins);
    const [intent] = await db.select().from(agentRetryIntents)
      .where(eq(agentRetryIntents.id, accepted.retryIntentId));
    const recipe = parseAgentRetryRecipe(intent.recipe);

    if (recipe.version !== 2) throw new Error("Expected project retry recipe");
    if (state === "untrusted")
      await database.pool.query(
        "UPDATE package_installs SET trust_status='untrusted' WHERE id=$1",
        [pins[0].packageInstallId],
      );
    if (state === "changed")
      await writeFile(path.join(root, source.projectId, "tools", "skills", "review", "SKILL.md"), "# Edited\n");
    if (state === "untrusted")
      await expect(db.transaction((tx) => assertRetryRecipeCurrent(tx, recipe)))
        .rejects.toMatchObject({ details: { reason: "retry_context_changed" } });
    if (state === "unchanged") {
      await db.transaction(async (tx) => {
        await assertRetryRecipeCurrent(tx, recipe);
        await expect(database.pool.query(
          "SELECT id FROM package_installs WHERE id=$1 FOR UPDATE NOWAIT",
          [pins[0].packageInstallId],
        )).rejects.toMatchObject({ code: "55P03" });
      });
    }

    await runAgentRetryAdmissionSweep(db);
    const receipt = await getAgentRetryReceipt(db, source.runId, accepted.retryIntentId, source.userId);

    if (state === "unchanged") {
      expect(receipt).toMatchObject({ intentState: "launched", runStatus: "Pending" });
      const [successor] = await db.select().from(runs).where(eq(runs.retryOfRunId, source.runId));

      expect(successor.id).toBe(receipt.runId);
      expect(successor.projectAgentProfile?.selectedSkillPins).toEqual(pins);
    } else {
      expect(receipt).toMatchObject({ intentState: "refused", refusalReason: "retry_context_changed", runId: null });
      const [refused] = await db.select().from(agentRetryIntents)
        .where(eq(agentRetryIntents.id, accepted.retryIntentId));

      expect(refused.allocation).toBeNull();
      expect(await db.select().from(runs).where(eq(runs.retryOfRunId, source.runId))).toEqual([]);
    }
  },
);

it("IT-UX-14 accepts one immutable retry of a proven pre-work failure, converges replay and concurrent admission, and leaves a capacity-queued child visible", async () => {
  const snapshot = {
    version: 1 as const,
    scheduleId: randomUUID(),
    triggerAttemptId: randomUUID(),
    requestAtLaunch: "Original retry request: Отчёт 😀",
  };
  const fixtureData = await fixture("none", snapshot);
  const {
    rows: [binding],
  } = await database.pool.query<{
    agent_id: string;
    package_install_id: string;
  }>(
    "SELECT l.agent_id,a.package_install_id FROM agent_project_links l JOIN project_package_attachments a ON a.project_id=l.project_id WHERE l.project_id=$1",
    [fixtureData.projectId],
  );
  const originalProfile = {
    version: 1,
    projectId: fixtureData.projectId,
    agentId: binding.agent_id,
    packageInstallId: binding.package_install_id,
    prompt: "Original private role",
    promptSha256: createHash("sha256")
      .update("Original private role")
      .digest("hex"),
    promptOrigin: "project",
    packageMcpRefs: [],
    additionalMcpRefs: [],
    sharedMcps: [],
    mcpTargets: [],
    linkRevision: 1,
  };

  await database.pool.query(
    "UPDATE runs SET project_agent_profile=$2 WHERE id=$1",
    [fixtureData.runId, originalProfile],
  );
  await database.pool.query(
    "UPDATE agent_project_links SET prompt_override='Changed role' WHERE project_id=$1",
    [fixtureData.projectId],
  );
  const alternativeId = randomUUID();
  const alternative = testRunnerSnapshot(alternativeId, "codex");

  await database.db.insert(platformAcpRunners).values({
    id: alternativeId,
    adapter: "codex",
    capabilityAgent: "codex",
    model: alternative.model,
    provider: { kind: "openai" },
    permissionPolicy: "default",
    readinessStatus: "Ready",
    readinessReasons: [],
    enabled: true,
  });
  const options = await getAgentRetryOptions(
    database.db,
    fixtureData.runId,
    fixtureData.userId,
  );

  expect(options).toMatchObject({ eligible: true, reason: null });
  const request = {
    runnerId: alternativeId,
    requestKey: randomUUID(),
    previewFingerprint: options.previewFingerprint,
  };
  const first = await acceptAgentRetry(
    database.db,
    fixtureData.runId,
    fixtureData.userId,
    request,
  );

  expect(first).toMatchObject({ intentState: "accepted", runId: null });
  expect(
    await acceptAgentRetry(
      database.db,
      fixtureData.runId,
      fixtureData.userId,
      request,
    ),
  ).toEqual(first);
  await expect(
    acceptAgentRetry(database.db, fixtureData.runId, fixtureData.userId, {
      ...request,
      requestKey: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await Promise.all([
    runAgentRetryAdmissionSweep(database.db),
    runAgentRetryAdmissionSweep(database.db),
  ]);
  const receipt = await getAgentRetryReceipt(
    database.db,
    fixtureData.runId,
    first.retryIntentId,
    fixtureData.userId,
  );

  expect(receipt).toMatchObject({
    intentState: "launched",
    runStatus: "Pending",
  });
  const children = (
    await database.pool.query(
      "SELECT retry_of_run_id,trigger_source,trigger_event_id,agent_config,status,scheduled_request_snapshot,project_agent_profile FROM runs WHERE retry_of_run_id=$1",
      [fixtureData.runId],
    )
  ).rows;

  expect(children).toHaveLength(1);
  expect(children[0].scheduled_request_snapshot).toEqual(snapshot);
  expect(children[0].project_agent_profile).toEqual(originalProfile);
  const recipe = (
    await database.pool.query(
      "SELECT recipe FROM agent_retry_intents WHERE id=$1",
      [first.retryIntentId],
    )
  ).rows[0].recipe;

  expect(recipe).toMatchObject({
    version: 2,
    strategy: "pre_work_retry",
    scheduledRequestSnapshot: snapshot,
  });
  expect(children[0]).toMatchObject({
    retry_of_run_id: fixtureData.runId,
    trigger_source: "cron",
    trigger_event_id: null,
    status: "Pending",
  });
  expect(
    (
      await database.pool.query(
        "SELECT state,recipe FROM agent_retry_intents WHERE id=$1",
        [first.retryIntentId],
      )
    ).rows[0].recipe.runner.id,
  ).toBe(alternativeId);
  expect(
    (
      await database.pool.query(
        "SELECT runner_id FROM run_sessions WHERE run_id=$1",
        [receipt.runId],
      )
    ).rows[0].runner_id,
  ).toBe(alternativeId);
  expect(
    (
      await database.pool.query(
        "SELECT runner_id FROM run_sessions WHERE run_id=$1",
        [fixtureData.runId],
      )
    ).rows[0].runner_id,
  ).toBe(fixtureData.runnerId);
  expect(
    (
      await database.pool.query(
        "SELECT runner_override_id FROM agent_project_links WHERE project_id=$1",
        [fixtureData.projectId],
      )
    ).rows[0].runner_override_id,
  ).toBeNull();
});

it("IT-UX-15 refuses unknown work and stale previews, and revokes delayed execution when the accepting actor loses access", async () => {
  const source = await fixture();
  const options = await getAgentRetryOptions(
    database.db,
    source.runId,
    source.userId,
  );

  await expect(
    acceptAgentRetry(database.db, source.runId, source.userId, {
      runnerId: source.runnerId,
      requestKey: randomUUID(),
      previewFingerprint: "0".repeat(64),
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const receipt = await acceptAgentRetry(
    database.db,
    source.runId,
    source.userId,
    {
      runnerId: source.runnerId,
      requestKey: randomUUID(),
      previewFingerprint: options.previewFingerprint,
    },
  );

  await database.pool.query("DELETE FROM project_members WHERE user_id=$1", [
    source.userId,
  ]);
  // Authority revocation is the subject; make this receipt unambiguously due
  // across PostgreSQL microseconds and the sweep's millisecond clock boundary.
  await database.pool.query(
    "UPDATE agent_retry_intents SET due_at=clock_timestamp()-interval '1 second' WHERE id=$1",
    [receipt.retryIntentId],
  );
  await runAgentRetryAdmissionSweep(database.db);
  expect(
    (
      await database.pool.query(
        "SELECT state,refusal_reason FROM agent_retry_intents WHERE id=$1",
        [receipt.retryIntentId],
      )
    ).rows[0],
  ).toEqual({ state: "refused", refusal_reason: "retry_authority_revoked" });
  expect(
    (
      await database.pool.query(
        "SELECT id FROM runs WHERE retry_of_run_id=$1",
        [source.runId],
      )
    ).rows,
  ).toEqual([]);
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES ($1,$2,$3,'member')",
    [randomUUID(), source.projectId, source.userId],
  );
  await database.pool.query(
    "UPDATE run_sessions SET acp_session_id='unresolved-source' WHERE run_id=$1",
    [source.runId],
  );
  expect(
    await getAgentRetryOptions(database.db, source.runId, source.userId),
  ).toMatchObject({ eligible: false, reason: "reconciliation_required" });
});

async function abandonedAllocation(
  source: Awaited<ReturnType<typeof fixture>>,
): Promise<{
  intentId: string;
  successorId: string;
  worktree: string;
  repo: string;
  claim: { intentId: string; owner: string; fence: number };
}> {
  const options = await getAgentRetryOptions(
    database.db,
    source.runId,
    source.userId,
  );
  const accepted = await acceptAgentRetry(
    database.db,
    source.runId,
    source.userId,
    {
      runnerId: source.runnerId,
      requestKey: randomUUID(),
      previewFingerprint: options.previewFingerprint,
    },
  );
  const intent = (
    await database.pool.query(
      "UPDATE agent_retry_intents SET lease_owner='crash-fixture',lease_fence=lease_fence+1,lease_expires_at=now()+interval '5 minutes' WHERE id=$1 RETURNING *",
      [accepted.retryIntentId],
    )
  ).rows[0];
  const project = (
    await database.pool.query("SELECT * FROM projects WHERE id=$1", [
      source.projectId,
    ])
  ).rows[0];
  const run = (
    await database.pool.query("SELECT agent_id FROM runs WHERE id=$1", [
      source.runId,
    ])
  ).rows[0];
  const worktree = agentWorkdirPath(project.slug, intent.successor_run_id);
  const branch = agentWorktreeBranchName({
    prefix: project.branch_prefix,
    agentId: run.agent_id,
    runId: intent.successor_run_id,
  });
  const claim = {
    intentId: intent.id,
    owner: "crash-fixture",
    fence: intent.lease_fence,
  };

  await allocateAgentRetryWorktree(database.db, claim, {
    runId: intent.successor_run_id,
    projectId: source.projectId,
    repositoryPath: project.repo_path,
    path: worktree,
    branch,
    baseCommit: (await git(project.repo_path, "rev-parse", "main")).trim(),
  });
  await database.pool.query(
    "UPDATE agent_retry_intents SET lease_expires_at=now()-interval '1 second' WHERE id=$1",
    [intent.id],
  );

  return {
    intentId: intent.id,
    successorId: intent.successor_run_id,
    worktree,
    repo: project.repo_path,
    claim,
  };
}

it("IT-UX-15 adopts only the exact preallocated worktree after a dead owner, fences stale insertion, and preserves foreign bytes through cleanup failure and explicit rearm", async () => {
  const clean = await fixture("worktree");
  const abandoned = await abandonedAllocation(clean);

  await runAgentRetryAdmissionSweep(database.db);
  expect(
    await getAgentRetryReceipt(
      database.db,
      clean.runId,
      abandoned.intentId,
      clean.userId,
    ),
  ).toMatchObject({
    intentState: "launched",
    runId: abandoned.successorId,
    runStatus: "Pending",
    cleanup: { state: "released" },
  });
  expect(
    (
      await database.pool.query(
        "SELECT count(*)::int total FROM runs WHERE retry_of_run_id=$1",
        [clean.runId],
      )
    ).rows[0].total,
  ).toBe(1);
  await expect(
    allocateAgentRetryWorktree(database.db, abandoned.claim, {
      runId: abandoned.successorId,
      projectId: clean.projectId,
      repositoryPath: abandoned.repo,
      path: abandoned.worktree,
      branch: "foreign",
      baseCommit: "a".repeat(40),
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const dirty = await fixture("worktree");
  const interrupted = await abandonedAllocation(dirty);

  await writeFile(
    path.join(interrupted.worktree, "unexpected.txt"),
    "preserve this diagnosis",
  );
  const index = (
    await git(interrupted.worktree, "rev-parse", "--git-path", "index")
  ).trim();
  const lock = path.isAbsolute(index)
    ? `${index}.lock`
    : path.join(interrupted.worktree, `${index}.lock`);

  await writeFile(lock, "");
  await database.pool.query(
    "UPDATE agent_retry_intents SET allocation=jsonb_set(allocation,'{attempts}','4') WHERE id=$1",
    [interrupted.intentId],
  );
  await runAgentRetryAdmissionSweep(database.db);
  const refused = await getAgentRetryReceipt(
    database.db,
    dirty.runId,
    interrupted.intentId,
    dirty.userId,
  );

  expect(refused).toMatchObject({
    intentState: "refused",
    runId: null,
    cleanup: { state: "exhausted" },
  });
  expect(
    await readFile(path.join(interrupted.worktree, "unexpected.txt"), "utf8"),
  ).toBe("preserve this diagnosis");
  const request = {
    requestKey: randomUUID(),
    expectedDispositionRevision: refused.cleanup!.revision,
  };

  await expect(
    rearmAgentRetryCleanup(
      database.db,
      dirty.runId,
      interrupted.intentId,
      dirty.userId,
      { ...request, expectedDispositionRevision: 1 },
    ),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const rearmed = await rearmAgentRetryCleanup(
    database.db,
    dirty.runId,
    interrupted.intentId,
    dirty.userId,
    request,
  );

  expect(
    await rearmAgentRetryCleanup(
      database.db,
      dirty.runId,
      interrupted.intentId,
      dirty.userId,
      request,
    ),
  ).toEqual(rearmed);
  await rm(lock);
  await runAgentRetryAdmissionSweep(database.db);
  const settled = await getAgentRetryReceipt(
    database.db,
    dirty.runId,
    interrupted.intentId,
    dirty.userId,
  );

  expect(settled).toMatchObject({
    intentState: "refused",
    runId: null,
    cleanup: { state: "released" },
  });
  await expect(access(interrupted.worktree)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(
    (
      await git(
        interrupted.repo,
        "show",
        `maister/archive/${interrupted.successorId}:unexpected.txt`,
      )
    ).trim(),
  ).toBe("preserve this diagnosis");
  expect(
    (
      await database.pool.query(
        "SELECT id FROM runs WHERE retry_of_run_id=$1",
        [dirty.runId],
      )
    ).rows,
  ).toEqual([]);
});

it("IT-UX-14 enforces the actual retry HTTP boundary, excludes protected recipes and rejects untrusted body locators and revoked grants", async () => {
  const { GET } = await import("@/app/api/runs/[runId]/retry-options/route");
  const { POST } = await import("@/app/api/runs/[runId]/retry/route");
  const source = await fixture();
  const params = { params: Promise.resolve({ runId: source.runId }) };

  sessionUserId = source.userId;
  const optionsResponse = await GET(
    new Request("http://test/retry-options"),
    params,
  );
  const options = await optionsResponse.json();

  expect(optionsResponse.status).toBe(200);
  expect(options).toMatchObject({ eligible: true, existingIntentId: null });
  expect(JSON.stringify(options)).not.toMatch(
    /installedPath|sourcePath|permissionPolicy|authToken|apiKey/,
  );
  const request = {
    runnerId: source.runnerId,
    requestKey: randomUUID(),
    previewFingerprint: options.previewFingerprint,
  };
  const crossOrigin = await POST(
    new Request("http://test/retry", {
      method: "POST",
      headers: { Origin: "https://evil.invalid" },
      body: JSON.stringify(request),
    }),
    params,
  );

  expect(crossOrigin.status).toBe(403);
  expect(
    (
      await database.pool.query(
        "SELECT id FROM agent_retry_intents WHERE source_run_id=$1",
        [source.runId],
      )
    ).rows,
  ).toEqual([]);
  expect(
    (
      await database.pool.query(
        "SELECT id FROM runs WHERE retry_of_run_id=$1",
        [source.runId],
      )
    ).rows,
  ).toEqual([]);

  expect(
    (
      await POST(
        new Request("http://test/retry", {
          method: "POST",
          headers: { Origin: "http://test" },
          body: JSON.stringify({ ...request, projectId: source.projectId }),
        }),
        params,
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await POST(
        new Request("http://test/retry", {
          method: "POST",
          headers: { Origin: "http://test" },
          body: "{",
        }),
        params,
      )
    ).status,
  ).toBe(400);
  await database.pool.query(
    "UPDATE project_members SET role='viewer' WHERE user_id=$1",
    [source.userId],
  );
  expect(
    (await GET(new Request("http://test/retry-options"), params)).status,
  ).toBe(403);
  await database.pool.query(
    "UPDATE project_members SET role='member' WHERE user_id=$1",
    [source.userId],
  );
  const receipt = await acceptAgentRetry(
    database.db,
    source.runId,
    source.userId,
    request,
  );

  expect(
    await getAgentRetryOptions(database.db, source.runId, source.userId),
  ).toMatchObject({
    eligible: false,
    reason: "retry_successor_already_owned",
    existingIntentId: receipt.retryIntentId,
  });
  await database.pool.query(
    "UPDATE agent_project_links SET enabled=false WHERE project_id=$1",
    [source.projectId],
  );
  await runAgentRetryAdmissionSweep(database.db);
  expect(
    await getAgentRetryReceipt(
      database.db,
      source.runId,
      receipt.retryIntentId,
      source.userId,
    ),
  ).toMatchObject({ intentState: "refused", runId: null });
  expect(
    (
      await database.pool.query(
        "SELECT count(*)::int total FROM runs WHERE retry_of_run_id=$1",
        [source.runId],
      )
    ).rows[0].total,
  ).toBe(0);
});

it("version-dispatches retained recipes without defaults and rejects company ownership, definition and reference laundering", async () => {
  const source = await fixture();
  const prepared = await prepareAgentRetry(
    database.db,
    source.runId,
    source.userId,
  );
  const project = await retryRecipeFor(database.db, prepared, source.runnerId);
  const reference = {
    id: randomUUID(),
    revision: 1,
    snapshotSha256: "a".repeat(64),
  };

  if (project.version !== 2)
    throw new Error("Expected version-two project recipe");
  const { qualificationSha: _qualificationSha, ...base } = project;
  const company = {
    ...base,
    definition: {
      ...base.definition,
      manifest: {
        spec: {
          schemaVersion: 1,
          name: base.definition.packageName,
          flows: [],
          capabilities: [],
        },
        inventory: { skills: [], agents: [], platformAgents: [] },
      },
    },
    version: 3,
    strategy: "pre_work_retry",
    owner: { kind: "company", companyId: randomUUID() },
    projectId: null,
    project: null,
    taskId: null,
    taskRevision: null,
    specialistBinding: reference,
    coordinatorFlowBinding: null,
    assignment: {
      id: randomUUID(),
      inputRevision: 1,
      inputSha256: "b".repeat(64),
    },
  };

  expect(parseAgentRetryRecipe(project)).toEqual(project);
  expect(parseAgentRetryRecipe(company)).toEqual(company);
  for (const change of [
    { version: 4 },
    { projectId: source.projectId },
    { taskId: randomUUID() },
    { strategy: "fresh_qualification" },
    { specialistBinding: { ...reference, revision: 0 } },
    { coordinatorFlowBinding: { ...reference, snapshotSha256: "forged" } },
    { assignment: { ...company.assignment, inputRevision: 2147483648 } },
    { agentId: "other:role" },
    { owner: { kind: "project", projectId: source.projectId } },
    { confirmation: "model-supplied" },
  ]) {
    expect(() => parseAgentRetryRecipe({ ...company, ...change })).toThrowError(
      expect.objectContaining({
        code: "CONFIG",
        details: { reason: "retry_recipe_invalid" },
      }),
    );
  }
});
