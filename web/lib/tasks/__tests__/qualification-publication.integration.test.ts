import type { OperationalResultV1 } from "@/lib/run-results/operational-types";
import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";
import { frozenOperationalDefinition } from "@/lib/agents/launch-contract";
import {
  platformAcpRunners,
  runs,
  taskQualifications,
  tasks,
} from "@/lib/db/schema";
import { prepareAgentRunFinalization } from "@/lib/agents/finalization";
import {
  captureOperationalBaseline,
  captureOperationalGeneration,
} from "@/lib/agents/operational-integrity";
import { operationalWorkspace } from "@/lib/agents/operational-context";
import { addDetachedWorktree } from "@/lib/worktree";
import { attachAgent, updateAgentLink } from "@/lib/agents/project-links";
import { registerPackageAgents } from "@/lib/agents/registry";
import { attachPackage, installPackageRevision } from "@/lib/packages/attach";
import { sendTaskToTriage } from "@/lib/services/triage";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { mkdir } from "node:fs/promises";
import { createTask, updateTask } from "@/lib/services/tasks";
import {
  loadTaskQualificationInput,
  prepareTaskQualification,
} from "@/lib/tasks/qualification";
import { lockTaskLaunchReservation } from "@/lib/tasks/launch-locks";
import { getTaskQualificationSummaries } from "@/lib/tasks/qualification-queries";
import { seedAgentRun } from "@/test-support/agent-run-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { qualificationFixture } from "@/test-support/task-qualification";
import { operationalSuccessFixture } from "@/test-support/operational-agent";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let db: Db;
let root: string;
const oldRoot = process.env.MAISTER_WORKTREES_ROOT;

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "qualification_publication",
  });
  db = database.db as Db;
  root = await mkdtempReal("qualification-publication-");
  process.env.MAISTER_WORKTREES_ROOT = path.join(root, "worktrees");
  await fakeExecutionHosts(db);
}, 180_000);
afterAll(async () => {
  if (oldRoot === undefined) delete process.env.MAISTER_WORKTREES_ROOT;
  else process.env.MAISTER_WORKTREES_ROOT = oldRoot;
  await database?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

async function fixture(snapshot?: null) {
  const templateId = await seedAgentRun(db, {
    runtimeRoot: root,
    workspace: "repo_read",
    resultContract: null,
    operational: true,
    definition:
      "---\nname: Qualifier\ndescription: qualify requests\nkind: operational\ncompletion: {contract: operational_v1}\ntask_qualification: {contract: v1, role: qualifier}\nmode: session\nworkspace: repo_read\nworkspace_ref: task_target\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nInspect the task.",
  });
  const [template] = await db
    .select()
    .from(runs)
    .where(eq(runs.id, templateId));
  const runId = randomUUID();

  if (!template.projectId || !template.agentId)
    throw new Error("Fixture project missing");
  const run = {
    ...template,
    id: runId,
    projectId: template.projectId,
    executionAssignmentId: null,
  };

  await database.pool.query(
    "UPDATE projects SET task_qualification_override='required' WHERE id=$1",
    [run.projectId],
  );
  const task = await createTask(
    { title: "Feature", prompt: "Implement a precise behavior" },
    { projectId: run.projectId },
    db,
  );
  const context = await operationalWorkspace(db, run);

  if (context.ownerKind !== "project")
    throw new Error("Expected a project fixture");

  await addDetachedWorktree({
    projectRepoPath: context.repoPath,
    worktreePath: context.cwd,
    committish: "main",
  });
  const baseline = await captureOperationalGeneration(
    db,
    context.cwd,
    await captureOperationalBaseline(db, context.cwd, "ephemeral_checkout"),
    [],
  );

  await db.insert(runs).values({
    ...run,
    taskId: task.taskId,
    sourceAgentId: template.agentId,
    agentActivitySnapshot: buildAgentActivitySnapshot(
      template.agentId,
      frozenOperationalDefinition(template)!,
    ),
    launchedAt: new Date(),
    activitySortAt: new Date(),
    activityTimestampProvenance: "launch",
    taskQualificationSnapshot:
      snapshot === null
        ? null
        : {
            version: 1,
            role: "qualifier",
            taskId: task.taskId,
            target: "main",
            sha: baseline.head,
          },
    operationalIntegrityBaseline: baseline,
  });
  const tokenId = randomUUID();

  await database.pool.query(
    "INSERT INTO project_tokens(id,project_id,name,prefix,token_hash,scopes,token_kind,agent_id) VALUES ($1,$2,$3,'fixture',$4,$6::jsonb,'agent',$5)",
    [
      tokenId,
      run.projectId,
      `agent-run:${runId}`,
      randomUUID(),
      run.agentId,
      JSON.stringify(["tasks:triage"]),
    ],
  );
  const flowId = randomUUID();

  await database.pool.query(
    "INSERT INTO flows(id,project_id,flow_ref_id,source,version,installed_path,manifest,schema_version,enablement_state,trust_status) VALUES ($1,$2,'fixture:delivery','local','v1','/unused','{}',1,'Enabled','trusted')",
    [flowId, run.projectId],
  );
  const submit = async () => {
    const input = await loadTaskQualificationInput(
      db,
      run.projectId,
      task.taskId,
    );
    const prepared = await prepareTaskQualification(db, {
      projectId: run.projectId,
      taskId: task.taskId,
      author: { kind: "agent_run", runId, tokenId },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: input.inputRevision,
        expectedQualificationRevision: input.currentQualificationRevision,
        qualification: qualificationFixture(),
        flowId,
        enqueue: true,
      },
    });

    return db.transaction(prepared.apply);
  };
  const finish = async (
    qualificationId?: string,
    outcome: "Done" | "Failed" | "Abandoned" | "Crashed" = "Done",
    malformed = false,
    report: OperationalResultV1 = operationalSuccessFixture(),
  ) =>
    prepareAgentRunFinalization(runId, outcome, {
      db: db,
      finalText: malformed
        ? "success"
        : `\`\`\`json maister:output\n${JSON.stringify({ ...report, references: qualificationId ? [{ kind: "other", id: qualificationId, state: "confirmed" }] : [] })}\n\`\`\``,
    });

  return {
    runId,
    taskId: task.taskId,
    projectId: run.projectId,
    tokenId,
    context,
    submit,
    finish,
  };
}
async function read(taskId: string) {
  return (
    await database.pool.query(
      "SELECT current_qualification_id,triage_status,launch_mode FROM tasks WHERE id=$1",
      [taskId],
    )
  ).rows[0];
}
it("IT-UX-22 publishes only with canonical clean terminal evidence, rolls back atomically and replays once", async () => {
  const f = await fixture();
  const candidate = await f.submit();

  expect(await read(f.taskId)).toMatchObject({
    current_qualification_id: null,
    launch_mode: null,
  });
  const prepared = await f.finish(candidate.qualificationId);

  await expect(
    db.transaction(async (tx) => {
      await prepared.apply(tx);
      throw new Error("Injected rollback");
    }),
  ).rejects.toThrow("Injected rollback");
  expect(await read(f.taskId)).toMatchObject({
    current_qualification_id: null,
  });
  expect(
    (
      await database.pool.query(
        "SELECT count(*)::int n FROM run_results WHERE run_id=$1",
        [f.runId],
      )
    ).rows[0].n,
  ).toBe(0);
  expect(await db.transaction(prepared.apply)).toMatchObject({
    status: "Done",
  });
  expect(await read(f.taskId)).toMatchObject({
    current_qualification_id: candidate.qualificationId,
    triage_status: "triaged",
    launch_mode: "auto",
  });
  expect(await db.transaction(prepared.apply)).toEqual({ finalized: false });
  expect(
    (
      await database.pool.query(
        "SELECT publication_state FROM task_qualifications WHERE id=$1",
        [candidate.qualificationId],
      )
    ).rows[0].publication_state,
  ).toBe("accepted");
  const manual = await fixture();

  await database.pool.query(
    "UPDATE tasks SET launch_intent='none' WHERE id=$1",
    [manual.taskId],
  );
  const proposed = await manual.submit();
  const manualFinal = await manual.finish(proposed.qualificationId);

  expect(await db.transaction(manualFinal.apply)).toMatchObject({
    status: "Done",
  });
  expect(await read(manual.taskId)).toMatchObject({
    current_qualification_id: proposed.qualificationId,
    triage_status: "triaged",
    launch_mode: null,
  });
});
it("IT-UX-22 rejects unsafe, incomplete, stale and unauthorized evidence without enqueue", async () => {
  for (const variant of [
    "missing",
    "snapshot",
    "reference",
    "malformed",
    "dirty",
    "cancel",
    "crash",
    "edited",
    "revoked",
    "deleted",
    "failed",
    "partial",
  ] as const) {
    const f = await fixture(variant === "snapshot" ? null : undefined);
    const candidate =
      variant === "missing" || variant === "snapshot" ? null : await f.submit();

    if (variant === "dirty")
      await writeFile(
        path.join(f.context.cwd, "unexpected.ts"),
        "unexpected source",
      );
    if (variant === "edited")
      await updateTask(
        f.taskId,
        f.projectId,
        { prompt: "New requirements" },
        db,
      );
    if (variant === "revoked")
      await database.pool.query(
        "UPDATE project_tokens SET revoked_at=now() WHERE id=$1",
        [f.tokenId],
      );
    if (variant === "deleted")
      await database.pool.query(
        "DELETE FROM agents WHERE id=(SELECT agent_id FROM runs WHERE id=$1)",
        [f.runId],
      );
    const prepared = await f.finish(
      variant === "reference" ? undefined : candidate?.qualificationId,
      variant === "cancel"
        ? "Abandoned"
        : variant === "crash"
          ? "Crashed"
          : variant === "failed"
            ? "Failed"
            : "Done",
      variant === "malformed",
      variant === "partial"
        ? {
            ...operationalSuccessFixture(),
            outcome: "partial",
            coverage: { state: "incomplete", remainingKnown: 1 },
            counts: {
              scanned: 2,
              attempted: 2,
              completed: 1,
              failed: 1,
              skipped: 0,
              created: 0,
            },
            diagnostics: [
              {
                code: "assessment_remainder_failed",
                severity: "error",
                operation: "qualification",
                message: "One required operation failed.",
                retryable: false,
                remediation:
                  "Inspect confirmed effects before another attempt.",
              },
            ],
          }
        : operationalSuccessFixture(),
    );
    const receipt = await db.transaction(prepared.apply);

    expect(receipt, variant).toMatchObject({
      status:
        variant === "cancel"
          ? "Abandoned"
          : variant === "crash"
            ? "Crashed"
            : "Failed",
    });
    expect(await read(f.taskId), variant).toMatchObject({
      current_qualification_id: null,
      launch_mode: null,
    });
    if (candidate)
      expect(
        (
          await database.pool.query(
            "SELECT publication_state FROM task_qualifications WHERE id=$1",
            [candidate.qualificationId],
          )
        ).rows[0].publication_state,
        variant,
      ).toBe("rejected");
  }
});
it("IT-UX-22 serializes human and finalizer writers in both real lock orders without lost decisions", async () => {
  for (const humanFirst of [true, false]) {
    const f = await fixture();
    const candidate = await f.submit();
    const userId = randomUUID();

    await database.pool.query(
      "INSERT INTO users(id,email,name,role,account_status,must_change_password) VALUES ($1,$2,'Reviewer','admin','active',false)",
      [userId, `${userId}@example.test`],
    );
    const input = await loadTaskQualificationInput(db, f.projectId, f.taskId);
    const value = {
      ...qualificationFixture(),
      decision: "needs_review" as const,
      reasonCodes: ["human_review"],
      nextActions: ["Review the intended behavior"],
    };
    const human = await prepareTaskQualification(db, {
      projectId: f.projectId,
      taskId: f.taskId,
      author: { kind: "user", identity: userId, userId },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: input.inputRevision,
        expectedQualificationRevision: null,
        qualification: value,
      },
    });
    const finish = await f.finish(candidate.qualificationId);
    let release!: () => void;
    let entered!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const locked = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const first = db.transaction(async (tx) => {
      const result = await (humanFirst ? human.apply(tx) : finish.apply(tx));

      entered();
      await barrier;

      return result;
    });

    await locked;
    const second = db.transaction(async (tx) => {
      if (humanFirst) return await finish.apply(tx);

      return await human.apply(tx);
    });
    const captured = second.then(
      (value) => ({ value }),
      (error) => ({ error }),
    );

    release();
    await first;
    const later = await captured;

    if (humanFirst) {
      expect(later).toMatchObject({ value: { status: "Failed" } });
      expect((await read(f.taskId)).triage_status).toBe("flagged");
    } else {
      expect(later).toMatchObject({ error: { code: "CONFLICT" } });
      expect((await read(f.taskId)).current_qualification_id).toBe(
        candidate.qualificationId,
      );
    }
  }
});

async function seedRoutingFixture(label: string) {
  const f = await fixture();
  const memberId = randomUUID();
  const runnerId = `route-runner-${label}-${f.projectId.slice(0, 6)}`;
  const pkgDir = path.join(root, `routing-pkg-${label}-${randomUUID().slice(0, 6)}`);

  await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
  await writeFile(
    path.join(pkgDir, "maister-package.yaml"),
    [
      "schemaVersion: 1",
      `name: route-${label}`,
      "compat:",
      '  engine_min: "3.19.0"',
      "flows: []",
      "",
    ].join("\n"),
    "utf8",
  );
  for (const [stem, title] of [
    ["dev-a", "Dev A"],
    ["dev-b", "Dev B"],
  ] as const) {
    await writeFile(
      path.join(pkgDir, "maister-agents", `${stem}.md`),
      [
        "---",
        `name: ${title}`,
        `description: ${title} coder`,
        "workspace: worktree",
        "mode: session",
        "triggers:",
        "  - manual",
        "risk_tier: standard",
        `route_when: "Use ${title} for scoped changes."`,
        "---",
        `Deliver changes as ${title}.`,
        "",
      ].join("\n"),
      "utf8",
    );
  }

  await database.pool.query(
    "INSERT INTO users(id,email,name,role,account_status,must_change_password) VALUES ($1,$2,'Member','member','active',false)",
    [memberId, `${memberId}@example.test`],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES ($1,$2,$3,'member')",
    [randomUUID(), f.projectId, memberId],
  );
  await database.db
    .insert(platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "claude"));
  await database.pool.query(
    "INSERT INTO platform_runtime_settings(id,default_runner_id) VALUES ('singleton',$1) ON CONFLICT (id) DO UPDATE SET default_runner_id = $1",
    [runnerId],
  );
  await database.pool.query(
    "UPDATE projects SET default_runner_id = $1 WHERE id = $2",
    [runnerId, f.projectId],
  );

  const [projRow] = (
    await database.pool.query<{ slug: string; task_key: string }>(
      "SELECT slug, task_key FROM projects WHERE id = $1",
      [f.projectId],
    )
  ).rows;
  const installed = await installPackageRevision({
    source: pkgDir,
    version: `route-${label}/v1.0.0`,
    trustStatus: "trusted",
    db,
  });

  await attachPackage({
    db,
    projectId: f.projectId,
    projectSlug: projRow.slug,
    packageInstallId: installed.id,
    workspaceRoot: root,
  });
  await registerPackageAgents(installed.id, db);

  const linkA = await attachAgent(
    {
      projectId: f.projectId,
      agentId: `route-${label}:dev-a`,
      enabled: true,
      taskParticipation: "manual",
    },
    db,
  );
  const linkB = await attachAgent(
    {
      projectId: f.projectId,
      agentId: `route-${label}:dev-b`,
      enabled: true,
      taskParticipation: "manual",
    },
    db,
  );
  const flowId = (
    await database.pool.query<{ id: string }>(
      "SELECT id FROM flows WHERE project_id = $1 LIMIT 1",
      [f.projectId],
    )
  ).rows[0].id;

  const spawnQualifierRunForTask = async (
    taskId: string,
    opts?: { triageRound?: string | null; inputRevision?: number },
  ) => {
    const [template] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, f.runId));
    const newRunId = randomUUID();
    const newTokenId = randomUUID();
    const candidateRun = {
      ...template,
      id: newRunId,
      taskId,
      status: "Running" as const,
      operationalTerminal: null,
      operationalCleanup: null,
      operationalAttentionReason: null,
      endedAt: null,
      executionAssignmentId: null,
    };
    const wsContext = await operationalWorkspace(db, candidateRun);

    if (wsContext.ownerKind !== "project") {
      throw new Error("Expected project workspace context");
    }
    await addDetachedWorktree({
      projectRepoPath: wsContext.repoPath,
      worktreePath: wsContext.cwd,
      committish: "main",
    });
    const newBaseline = await captureOperationalGeneration(
      db,
      wsContext.cwd,
      await captureOperationalBaseline(db, wsContext.cwd, "ephemeral_checkout"),
      [],
    );

    await db.insert(runs).values({
      ...candidateRun,
      taskQualificationSnapshot: {
        version: 1,
        role: "qualifier",
        taskId,
        target: "main",
        sha: newBaseline.head,
        ...(opts?.inputRevision !== undefined
          ? { inputRevision: opts.inputRevision }
          : {}),
        triageRound: opts?.triageRound ?? null,
      },
      operationalIntegrityBaseline: newBaseline,
    });
    await database.pool.query(
      "INSERT INTO project_tokens(id,project_id,bound_run_id,origin_kind,name,prefix,token_hash,scopes,token_kind,agent_id) VALUES ($1,$2,$3,'agent_run',$4,'fx',$5,$6::jsonb,'agent',$7)",
      [
        newTokenId,
        f.projectId,
        newRunId,
        `agent-run:${newRunId}`,
        randomUUID(),
        JSON.stringify(["tasks:triage"]),
        template.agentId,
      ],
    );
    const finishRun = (qualificationId: string) =>
      prepareAgentRunFinalization(newRunId, "Done", {
        db,
        finalText: `\`\`\`json maister:output\n${JSON.stringify({
          ...operationalSuccessFixture(),
          references: [
            { kind: "other", id: qualificationId, state: "confirmed" },
          ],
        })}\n\`\`\``,
      });

    return { runId: newRunId, tokenId: newTokenId, finishRun };
  };

  return {
    ...f,
    memberId,
    runnerId,
    slug: projRow.slug,
    taskKey: projRow.task_key,
    linkA,
    linkB,
    flowId,
    spawnQualifierRunForTask,
  };
}

it.each(["omit", "replace"] as const)(
  "publishes a same-Flow route with runner action %s and fences stale edits",
  async (action) => {
    const fx = await seedRoutingFixture(action);
    const initialRunner = `pinned-${fx.runnerId}`;

    await db
      .insert(platformAcpRunners)
      .values(testPlatformRunnerRow(initialRunner, "claude"));
    await updateTask(
      fx.taskId,
      fx.projectId,
      { flowId: fx.flowId, runnerId: initialRunner, actorUserId: fx.memberId },
      db,
    );
    const [before] = await db.select().from(tasks).where(eq(tasks.id, fx.taskId));
    const prepared = await prepareTaskQualification(db, {
      projectId: fx.projectId,
      taskId: fx.taskId,
      author: { kind: "agent_run", runId: fx.runId, tokenId: fx.tokenId },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: 1,
        expectedQualificationRevision: null,
        qualification: qualificationFixture(),
        routing: {
          targetKind: "flow",
          flowId: "fixture:delivery",
          ...(action === "replace" ? { runnerId: fx.runnerId } : {}),
          enqueue: true,
        },
      },
    });
    const candidate = await db.transaction(prepared.apply);
    const finished = await fx.finish(candidate.qualificationId);

    expect(await db.transaction(finished.apply)).toMatchObject({ status: "Done" });
    const [after] = await db.select().from(tasks).where(eq(tasks.id, fx.taskId));
    const expectedRunner = action === "replace" ? fx.runnerId : initialRunner;

    expect(after).toMatchObject({
      flowId: fx.flowId,
      runnerId: expectedRunner,
      revision: before.revision + (action === "replace" ? 1 : 0),
      targetRevision: before.targetRevision,
      currentQualificationId: candidate.qualificationId,
      launchMode: "auto",
    });
    expect((await getTaskQualificationSummaries(db, [fx.taskId])).get(fx.taskId))
      .toMatchObject({
        routingStatus: "applied",
        proposedRouting: { flowId: fx.flowId, runnerId: expectedRunner },
      });
    if (action === "replace") {
      await expect(
        updateTask(
          fx.taskId,
          fx.projectId,
          {
            expectedRevision: before.revision,
            runnerId: initialRunner,
            actorUserId: fx.memberId,
          },
          db,
        ),
      ).rejects.toMatchObject({ details: { reason: "stale_revision" } });
    }
  },
);

it("preserves the frozen runner when publishing an older same-Flow candidate", async () => {
  const fx = await seedRoutingFixture("preupgrade");

  await updateTask(
    fx.taskId,
    fx.projectId,
    { flowId: fx.flowId, runnerId: fx.runnerId, actorUserId: fx.memberId },
    db,
  );
  const input = await loadTaskQualificationInput(db, fx.projectId, fx.taskId);
  const [source] = await db.select().from(runs).where(eq(runs.id, fx.runId));
  const [task] = await db
    .update(tasks)
    .set({ qualificationRevisionCounter: 1 })
    .where(eq(tasks.id, fx.taskId))
    .returning();
  // Earlier v2 writers encoded omission as null even for the same target.
  const [candidate] = await db
    .insert(taskQualifications)
    .values({
      projectId: fx.projectId,
      taskId: fx.taskId,
      revision: 1,
      inputRevision: input.inputRevision,
      inputDigest: input.inputDigest,
      requestKey: randomUUID(),
      payloadDigest: "a".repeat(64),
      authorKind: "agent_run",
      authorIdentity: source.sourceAgentId!,
      authorTokenId: fx.tokenId,
      authorRunId: fx.runId,
      originalRunId: fx.runId,
      evidenceTarget: input.target,
      evidenceSha: source.taskQualificationSnapshot!.sha,
      publicationState: "candidate",
      value: qualificationFixture(),
      routing: {
        schemaVersion: 2,
        targetKind: "flow",
        flowId: task.flowId,
        runnerId: null,
        baseBranch: task.baseBranch,
        enqueue: false,
        routeDigest: "b".repeat(64),
        expected: {
          flowId: task.flowId,
          runnerId: task.runnerId,
          baseBranch: task.baseBranch,
          targetRevision: task.targetRevision,
        },
      },
    })
    .returning();
  const finished = await fx.finish(candidate.id);

  expect(await db.transaction(finished.apply)).toMatchObject({ status: "Done" });
  const [after] = await db.select().from(tasks).where(eq(tasks.id, fx.taskId));

  expect(after).toMatchObject({
    runnerId: fx.runnerId,
    revision: task.revision,
    currentQualificationId: candidate.id,
  });
});

it("rechecks the exact qualifier grant when staging and publishing structured routing", async () => {
  const fx = await seedRoutingFixture("grant");
  const prepared = await prepareTaskQualification(db, {
    projectId: fx.projectId,
    taskId: fx.taskId,
    author: { kind: "agent_run", runId: fx.runId, tokenId: fx.tokenId },
    request: {
      requestKey: randomUUID(),
      expectedInputRevision: 1,
      expectedQualificationRevision: null,
      qualification: qualificationFixture(),
      routing: {
        targetKind: "agent",
        attachmentId: fx.linkA.linkId,
        expectedLinkRevision: 1,
      },
    },
  });
  const setScope = (scope: string) =>
    database.pool.query("UPDATE project_tokens SET scopes=$1::jsonb WHERE id=$2", [
      JSON.stringify([scope]),
      fx.tokenId,
    ]);

  await setScope("*");
  await expect(db.transaction(prepared.apply)).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
  await setScope("tasks:triage");
  const candidate = await db.transaction(prepared.apply);
  const finished = await fx.finish(candidate.qualificationId);

  await setScope("*");
  expect(await db.transaction(finished.apply)).toMatchObject({ status: "Failed" });
  expect(await read(fx.taskId)).toMatchObject({
    current_qualification_id: null,
    launch_mode: null,
  });
});

it("IT-DAR-03 validates strict routing union and same-project link on INSERT, applies verified agent target once without invalidating assessment, and protects explicit/held tasks", async () => {
  const fx = await seedRoutingFixture("dar03");

  // 1. Reject runnerId injection on agent routing proposal.
  const input0 = await loadTaskQualificationInput(db, fx.projectId, fx.taskId);

  await expect(
    prepareTaskQualification(db, {
      projectId: fx.projectId,
      taskId: fx.taskId,
      author: { kind: "agent_run", runId: fx.runId, tokenId: fx.tokenId },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: input0.inputRevision,
        expectedQualificationRevision: input0.currentQualificationRevision,
        qualification: qualificationFixture(),
        routing: {
          targetKind: "agent",
          attachmentId: fx.linkA.linkId,
          expectedLinkRevision: 1,
          runnerId: fx.runnerId,
        } as never,
      },
    }),
  ).rejects.toMatchObject({ code: "CONFIG" });

  // 2. Reject conflicting structured routing + legacy flowId.
  await expect(
    prepareTaskQualification(db, {
      projectId: fx.projectId,
      taskId: fx.taskId,
      author: { kind: "agent_run", runId: fx.runId, tokenId: fx.tokenId },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: input0.inputRevision,
        expectedQualificationRevision: input0.currentQualificationRevision,
        qualification: qualificationFixture(),
        flowId: fx.flowId,
        routing: {
          targetKind: "agent",
          attachmentId: fx.linkA.linkId,
          expectedLinkRevision: 1,
        },
      } as never,
    }),
  ).rejects.toMatchObject({ code: "CONFIG" });

  // 3. Reject stale expectedLinkRevision on agent routing.
  await expect(
    prepareTaskQualification(db, {
      projectId: fx.projectId,
      taskId: fx.taskId,
      author: { kind: "agent_run", runId: fx.runId, tokenId: fx.tokenId },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: input0.inputRevision,
        expectedQualificationRevision: input0.currentQualificationRevision,
        qualification: qualificationFixture(),
        routing: {
          targetKind: "agent",
          attachmentId: fx.linkA.linkId,
          expectedLinkRevision: 99,
        },
      },
    }).then((p) => db.transaction(p.apply)),
  ).rejects.toMatchObject({ code: "CONFLICT" });

  // 4. Stage valid agent route candidate -> 202 candidate does NOT mutate task target!
  const beforeRow = (
    await database.pool.query(
      "SELECT revision, target_revision, qualification_input_revision, assigned_agent_link_id, flow_id, current_qualification_id FROM tasks WHERE id = $1",
      [fx.taskId],
    )
  ).rows[0];
  const staged = await db.transaction(
    (
      await prepareTaskQualification(db, {
        projectId: fx.projectId,
        taskId: fx.taskId,
        author: { kind: "agent_run", runId: fx.runId, tokenId: fx.tokenId },
        request: {
          requestKey: randomUUID(),
          expectedInputRevision: input0.inputRevision,
          expectedQualificationRevision: input0.currentQualificationRevision,
          qualification: qualificationFixture(),
          routing: {
            targetKind: "agent",
            attachmentId: fx.linkA.linkId,
            expectedLinkRevision: 1,
            enqueue: true,
          },
        },
      })
    ).apply,
  );

  expect(staged.publicationState).toBe("candidate");
  const duringCandidate = (
    await database.pool.query(
      "SELECT assigned_agent_link_id, flow_id, target_revision, current_qualification_id FROM tasks WHERE id = $1",
      [fx.taskId],
    )
  ).rows[0];

  expect(duringCandidate).toEqual({
    assigned_agent_link_id: null,
    flow_id: null,
    target_revision: beforeRow.target_revision,
    current_qualification_id: null,
  });

  // 5. DB immutability guard preserves routing immutability on UPDATE.
  await expect(
    database.pool.query(
      "UPDATE task_qualifications SET routing = '{}'::jsonb WHERE id = $1",
      [staged.qualificationId],
    ),
  ).rejects.toThrow(/immutable/);

  // 6. Clean operational publication atomically applies agent target, increments revision & target_revision once, preserves current_qualification_id & input_revision, and never auto-enqueues in P4!
  const finalized = await fx.finish(staged.qualificationId);

  await db.transaction(async (tx) => {
    expect(await finalized.apply(tx)).toMatchObject({ status: "Done" });
    // A concurrent opt-out must wait for publication before scanning armed tasks.
    await expect(
      database.pool.query(
        "SELECT id FROM projects WHERE id=$1 FOR NO KEY UPDATE NOWAIT",
        [fx.projectId],
      ),
    ).rejects.toMatchObject({ code: "55P03" });
  });
  const afterPublish = (
    await database.pool.query(
      "SELECT revision, target_revision, target_source, qualification_input_revision, assigned_agent_link_id, flow_id, current_qualification_id, launch_mode, launch_armed_at, triage_status FROM tasks WHERE id = $1",
      [fx.taskId],
    )
  ).rows[0];

  expect(afterPublish).toMatchObject({
    revision: beforeRow.revision + 1,
    target_revision: beforeRow.target_revision + 1,
    target_source: "triage",
    qualification_input_revision: beforeRow.qualification_input_revision,
    assigned_agent_link_id: fx.linkA.linkId,
    flow_id: null,
    current_qualification_id: staged.qualificationId,
    launch_mode: null,
    launch_armed_at: null,
    triage_status: "triaged",
  });
  const summary = async (taskId: string) =>
    (await getTaskQualificationSummaries(db, [taskId])).get(taskId);

  expect(await summary(fx.taskId)).toMatchObject({ routingStatus: "applied" });

  // 7. Legacy null PUT on an agent-assigned task preserves assigned_agent_link_id.
  await updateTask(
    fx.taskId,
    fx.projectId,
    {
      title: "Feature",
      prompt: "Implement a precise behavior",
      flowId: null,
      legacyPutPreserveAgent: true,
      actorUserId: fx.memberId,
    },
    db,
  );
  const afterLegacyPut = (
    await database.pool.query(
      "SELECT assigned_agent_link_id, flow_id FROM tasks WHERE id = $1",
      [fx.taskId],
    )
  ).rows[0];

  expect(afterLegacyPut).toEqual({
    assigned_agent_link_id: fx.linkA.linkId,
    flow_id: null,
  });

  // 8. Protected explicit target without consent stays suggestion (even if qualifier proposes a Flow).
  const protectedTask = await createTask(
    {
      title: "Explicit Agent Task",
      prompt: "Assigned explicitly by member",
      executionTarget: { kind: "agent", attachmentId: fx.linkA.linkId },
    },
    { projectId: fx.projectId, actorUserId: fx.memberId },
    db,
  );
  const qProtected = await fx.spawnQualifierRunForTask(protectedTask.taskId);
  const protInput = await loadTaskQualificationInput(
    db,
    fx.projectId,
    protectedTask.taskId,
  );
  const protCand = await db.transaction(
    (
      await prepareTaskQualification(db, {
        projectId: fx.projectId,
        taskId: protectedTask.taskId,
        author: {
          kind: "agent_run",
          runId: qProtected.runId,
          tokenId: qProtected.tokenId,
        },
        request: {
          requestKey: randomUUID(),
          expectedInputRevision: protInput.inputRevision,
          expectedQualificationRevision: protInput.currentQualificationRevision,
          qualification: qualificationFixture(),
          routing: { targetKind: "flow", flowId: fx.flowId },
        },
      })
    ).apply,
  );
  const protFinish = await qProtected.finishRun(protCand.qualificationId);

  expect(await db.transaction(protFinish.apply)).toMatchObject({
    status: "Done",
  });
  const protAfter = (
    await database.pool.query(
      "SELECT assigned_agent_link_id, flow_id, target_revision, current_qualification_id FROM tasks WHERE id = $1",
      [protectedTask.taskId],
    )
  ).rows[0];

  expect(protAfter).toEqual({
    assigned_agent_link_id: fx.linkA.linkId,
    flow_id: null,
    target_revision: 1,
    current_qualification_id: protCand.qualificationId,
  });
  expect(await summary(protectedTask.taskId)).toMatchObject({
    routingStatus: "proposed",
  });
  await updateTask(
    protectedTask.taskId,
    fx.projectId,
    {
      executionTarget: { kind: "flow", flowId: fx.flowId },
      expectedTargetRevision: 1,
      actorUserId: fx.memberId,
    },
    db,
  );
  // Manual assignment to the proposed Flow cannot retroactively apply it.
  expect(await summary(protectedTask.taskId)).toMatchObject({
    routingStatus: "stale",
    proposedRouting: { staleReason: "target_revision_changed" },
  });

  // 9. Cross-project link INSERT rejected directly by DB routing guard.
  const otherFx = await seedRoutingFixture("dar03b");

  const insertRouting = (routing: Record<string, unknown>) =>
    database.pool.query(
      `INSERT INTO task_qualifications(project_id,task_id,revision,input_revision,input_digest,request_key,payload_digest,author_kind,author_identity,evidence_target,evidence_sha,value,routing,publication_state,published_at)
       VALUES ($1,$2,99,1,$3,$4,$5,'user',$6,'main',$7,$8::jsonb,$9::jsonb,'accepted',now())`,
      [
        fx.projectId,
        protectedTask.taskId,
        "a".repeat(64),
        randomUUID(),
        "b".repeat(64),
        fx.memberId,
        "0".repeat(40),
        JSON.stringify(qualificationFixture()),
        JSON.stringify(routing),
      ],
    );
  const routing = {
          schemaVersion: 2,
          targetKind: "agent",
          flowId: null,
          attachmentId: fx.linkA.linkId,
          expectedLinkRevision: 1,
          runnerId: null,
          baseBranch: null,
          enqueue: false,
          routeDigest: "c".repeat(64),
  };

  await expect(insertRouting({ ...routing, attachmentId: otherFx.linkA.linkId }))
    .rejects.toMatchObject({ code: "23514", constraint: "task_qualification_routing_link_scope" });
  for (const patch of [
    { routeDigest: undefined }, { expectedLinkRevision: undefined },
    { expectedLinkRevision: 2147483648 }, { enqueue: undefined }, { enqueue: "false" },
  ]) {
    await expect(insertRouting({ ...routing, ...patch }))
      .rejects.toMatchObject({ code: "23514", constraint: "task_qualification_routing_shape" });
  }

  // 10. Disabled link before publication causes candidate rejection.
  await updateAgentLink(
    {
      projectId: fx.projectId,
      agentId: `route-dar03:dev-b`,
      patch: { enabled: false },
    },
    db,
  );
  const disabledTask = await createTask(
    { title: "Disabled Link Target", prompt: "Needs routing" },
    { projectId: fx.projectId, actorUserId: fx.memberId },
    db,
  );
  const qDisabled = await fx.spawnQualifierRunForTask(disabledTask.taskId);
  const disInput = await loadTaskQualificationInput(
    db,
    fx.projectId,
    disabledTask.taskId,
  );

  await expect(
    prepareTaskQualification(db, {
      projectId: fx.projectId,
      taskId: disabledTask.taskId,
      author: {
        kind: "agent_run",
        runId: qDisabled.runId,
        tokenId: qDisabled.tokenId,
      },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: disInput.inputRevision,
        expectedQualificationRevision: disInput.currentQualificationRevision,
        qualification: qualificationFixture(),
        routing: {
          targetKind: "agent",
          attachmentId: fx.linkB.linkId,
          expectedLinkRevision: 2,
        },
      },
    }).then((p) => db.transaction(p.apply)),
  ).rejects.toMatchObject({ code: "PRECONDITION" });
});

it.each(["edit", "contention", "hold"] as const)(
  "retires reassignment consent on %s without overwriting the human target",
  async (scenario) => {
    const fx = await seedRoutingFixture("consent-" + scenario);
    const executionTarget = { kind: "agent" as const, attachmentId: fx.linkA.linkId };
    const title = "Protected assignment";
    const { taskId, number } = await createTask(
      { title, prompt: title, executionTarget }, { projectId: fx.projectId, actorUserId: fx.memberId }, db,
    );

    await sendTaskToTriage({
      taskId, projectId: fx.projectId, taskRef: `${fx.taskKey}-${number}`, title,
      actor: { type: "user", id: fx.memberId }, allowReassignment: true,
      expectedInputRevision: 1, expectedTargetRevision: 1, idempotencyKey: randomUUID(),
    }, db);
    const { rows: [task] } = await database.pool.query(
      "SELECT reassignment_consent FROM tasks WHERE id=$1", [taskId],
    );
    const qualifier = await fx.spawnQualifierRunForTask(taskId, {
      triageRound: task.reassignment_consent.triageRound,
      inputRevision: task.reassignment_consent.inputRevision,
    });
    const input = await loadTaskQualificationInput(db, fx.projectId, taskId);
    const candidate = await db.transaction((await prepareTaskQualification(db, {
      projectId: fx.projectId, taskId,
      author: { kind: "agent_run", runId: qualifier.runId, tokenId: qualifier.tokenId },
      request: {
        requestKey: randomUUID(), expectedInputRevision: input.inputRevision,
        expectedQualificationRevision: input.currentQualificationRevision,
        qualification: scenario === "hold" ? {
          ...qualificationFixture(),
          decision: "needs_review",
          reasonCodes: ["human_review"],
          nextActions: ["Review proposed change"],
        } : qualificationFixture(),
        routing: scenario === "hold" ? { targetKind: "none" } : {
          targetKind: "agent", expectedLinkRevision: 1,
          attachmentId: scenario === "edit" ? fx.linkB.linkId : fx.linkA.linkId,
        },
      },
    })).apply);
    if (scenario === "edit") {
      await updateTask(taskId, fx.projectId, {
        executionTarget, promotionMode: "pull_request", sessionUserId: fx.memberId,
      }, db);
    }
    const terminal = await qualifier.finishRun(candidate.qualificationId);
    await db.transaction(async (holder) => {
      if (scenario !== "edit") await lockTaskLaunchReservation(holder, taskId);
      expect(await db.transaction(terminal.apply)).toMatchObject({ status: "Done" });
    });
    expect((await database.pool.query(
      `SELECT assigned_agent_link_id,target_revision,reassignment_consent,launch_armed_at,
        current_qualification_id FROM tasks WHERE id=$1`, [taskId],
    )).rows[0]).toEqual({
      assigned_agent_link_id: fx.linkA.linkId, target_revision: 1, reassignment_consent: null,
      launch_armed_at: null, current_qualification_id: candidate.qualificationId,
    });
  },
);

it("IT-EDGE-DAR-02 binds one-use reassignment consent to actor, revisions, and triage round so spent consent, competing rounds, and intervening edits cannot overwrite protected targets", async () => {
  const fx = await seedRoutingFixture("edge02");

  // 1. Explicit target A -> session send-to-triage WITH reassignment consent -> qualifier reassigns to B and consumes consent.
  const task1 = await createTask(
    {
      title: "Consented Reassign",
      prompt: "Start on A, allow triage reassignment to B",
      executionTarget: { kind: "agent", attachmentId: fx.linkA.linkId },
    },
    { projectId: fx.projectId, actorUserId: fx.memberId },
    db,
  );

  const consentKey1 = randomUUID();

  const send = {
    taskId: task1.taskId,
    projectId: fx.projectId,
    taskRef: `${fx.taskKey}-${task1.number}`,
    title: "Consented Reassign",
    actor: { type: "user" as const, id: fx.memberId },
    allowReassignment: true,
  };
  const revisions = { expectedInputRevision: 1, expectedTargetRevision: 1 };
  const request = { ...send, ...revisions, idempotencyKey: consentKey1 };

  await expect(sendTaskToTriage(send, db)).rejects.toMatchObject({
    code: "CONFIG", details: { reason: "reassignment_consent_revision_required" },
  });
  await expect(sendTaskToTriage({ ...send, ...revisions }, db)).rejects.toMatchObject({
    code: "CONFIG", details: { reason: "reassignment_consent_idempotency_required" },
  });
  await sendTaskToTriage(request, db);
  await sendTaskToTriage(request, db);
  await expect(sendTaskToTriage({ ...request, expectedTargetRevision: 2 }, db)).rejects.toMatchObject({
    code: "CONFLICT", details: { reason: "reassignment_idempotency_conflict" },
  });
  expect((await database.pool.query(
    "SELECT count(*)::int AS n FROM domain_events WHERE task_id = $1 AND kind = 'task.triage_requeued'",
    [task1.taskId],
  )).rows[0].n).toBe(1);
  const consentedRow = (
    await database.pool.query(
      "SELECT reassignment_consent, qualification_input_revision, target_revision FROM tasks WHERE id = $1",
      [task1.taskId],
    )
  ).rows[0];

  expect(consentedRow.reassignment_consent).toMatchObject({
    version: 1,
    actorUserId: fx.memberId,
    targetRevision: 1,
    inputRevision: consentedRow.qualification_input_revision,
    idempotencyKey: consentKey1,
  });

  // Unbound / stale qualifier (triageRound = null) cannot consume Round 1's consent even after reading live task state!
  const qUnbound = await fx.spawnQualifierRunForTask(task1.taskId, {
    triageRound: null,
    inputRevision: consentedRow.qualification_input_revision,
  });
  const inUnbound = await loadTaskQualificationInput(db, fx.projectId, task1.taskId);
  const candUnbound = await db.transaction(
    (
      await prepareTaskQualification(db, {
        projectId: fx.projectId,
        taskId: task1.taskId,
        author: {
          kind: "agent_run",
          runId: qUnbound.runId,
          tokenId: qUnbound.tokenId,
        },
        request: {
          requestKey: randomUUID(),
          expectedInputRevision: inUnbound.inputRevision,
          expectedQualificationRevision:
            inUnbound.currentQualificationRevision,
          qualification: qualificationFixture(),
          routing: {
            targetKind: "agent",
            attachmentId: fx.linkB.linkId,
            expectedLinkRevision: 1,
          },
        },
      })
    ).apply,
  );

  expect(
    await db.transaction((await qUnbound.finishRun(candUnbound.qualificationId)).apply),
  ).toMatchObject({ status: "Done" });
  const afterUnbound = (
    await database.pool.query(
      "SELECT assigned_agent_link_id, target_revision, reassignment_consent FROM tasks WHERE id = $1",
      [task1.taskId],
    )
  ).rows[0];

  expect(afterUnbound.assigned_agent_link_id).toBe(fx.linkA.linkId);
  expect(afterUnbound.reassignment_consent?.triageRound).toBe(
    consentedRow.reassignment_consent.triageRound,
  );

  const q1 = await fx.spawnQualifierRunForTask(task1.taskId, {
    triageRound: consentedRow.reassignment_consent.triageRound,
    inputRevision: consentedRow.qualification_input_revision,
  });
  const in1 = await loadTaskQualificationInput(db, fx.projectId, task1.taskId);
  const cand1 = await db.transaction(
    (
      await prepareTaskQualification(db, {
        projectId: fx.projectId,
        taskId: task1.taskId,
        author: { kind: "agent_run", runId: q1.runId, tokenId: q1.tokenId },
        request: {
          requestKey: randomUUID(),
          expectedInputRevision: in1.inputRevision,
          expectedQualificationRevision: in1.currentQualificationRevision,
          qualification: qualificationFixture(),
          routing: {
            targetKind: "agent",
            attachmentId: fx.linkB.linkId,
            expectedLinkRevision: 1,
          },
        },
      })
    ).apply,
  );
  const fin1 = await q1.finishRun(cand1.qualificationId);

  await db.transaction(async (tx) => {
    expect(await fin1.apply(tx)).toMatchObject({ status: "Done" });
    // A concurrent role revocation cannot commit between the final authority
    // check and publication of the reassignment.
    await expect(
      database.pool.query(
        "SELECT id FROM project_members WHERE project_id = $1 AND user_id = $2 FOR UPDATE NOWAIT",
        [fx.projectId, fx.memberId],
      ),
    ).rejects.toMatchObject({ code: "55P03" });
  });
  const afterConsume = (
    await database.pool.query(
      "SELECT assigned_agent_link_id, target_revision, target_source, reassignment_consent, current_qualification_id FROM tasks WHERE id = $1",
      [task1.taskId],
    )
  ).rows[0];

  expect(afterConsume).toEqual({
    assigned_agent_link_id: fx.linkB.linkId,
    target_revision: 2,
    target_source: "triage",
    reassignment_consent: null,
    current_qualification_id: cand1.qualificationId,
  });

  // 2. Spent consent cannot rearm on a second qualification submission (back to A stays suggestion!).
  const q2 = await fx.spawnQualifierRunForTask(task1.taskId);
  const in2 = await loadTaskQualificationInput(db, fx.projectId, task1.taskId);
  const cand2 = await db.transaction(
    (
      await prepareTaskQualification(db, {
        projectId: fx.projectId,
        taskId: task1.taskId,
        author: { kind: "agent_run", runId: q2.runId, tokenId: q2.tokenId },
        request: {
          requestKey: randomUUID(),
          expectedInputRevision: in2.inputRevision,
          expectedQualificationRevision: in2.currentQualificationRevision,
          qualification: qualificationFixture(),
          routing: {
            targetKind: "agent",
            attachmentId: fx.linkA.linkId,
            expectedLinkRevision: 1,
          },
        },
      })
    ).apply,
  );
  const fin2 = await q2.finishRun(cand2.qualificationId);

  expect(await db.transaction(fin2.apply)).toMatchObject({ status: "Done" });
  const afterSecond = (
    await database.pool.query(
      "SELECT assigned_agent_link_id, target_revision, reassignment_consent FROM tasks WHERE id = $1",
      [task1.taskId],
    )
  ).rows[0];

  expect(afterSecond).toEqual({
    assigned_agent_link_id: fx.linkB.linkId,
    target_revision: 2,
    reassignment_consent: null,
  });
  const transitions = await database.pool.query<{ witness: unknown }>(
    `SELECT agent_target_witness AS witness FROM task_activity
     WHERE task_id = $1 AND event_kind = 'execution_target_changed'
       AND payload->>'targetSource' = 'triage'`,
    [task1.taskId],
  );

  expect(transitions.rows.map(({ witness }) => witness)).toEqual([
    {
      version: 1,
      previous: { agentId: "route-edge02:dev-a", linkId: fx.linkA.linkId },
      next: { agentId: "route-edge02:dev-b", linkId: fx.linkB.linkId },
      previousTargetRevision: 1,
      nextTargetRevision: 2,
    },
  ]);

  // 3. Intervening human prompt edit clears reassignment_consent via DB trigger!
  const task2 = await createTask(
    {
      title: "Edit Clears Consent",
      prompt: "Original prompt",
      executionTarget: { kind: "agent", attachmentId: fx.linkA.linkId },
    },
    { projectId: fx.projectId, actorUserId: fx.memberId },
    db,
  );

  await sendTaskToTriage(
    {
      taskId: task2.taskId,
      projectId: fx.projectId,
      taskRef: `${fx.taskKey}-${task2.number}`,
      title: "Edit Clears Consent",
      actor: { type: "user", id: fx.memberId },
      allowReassignment: true,
      expectedInputRevision: 1,
      expectedTargetRevision: 1,
      idempotencyKey: randomUUID(),
    },
    db,
  );
  await updateTask(
    task2.taskId,
    fx.projectId,
    { prompt: "Human edited requirements after consent", actorUserId: fx.memberId },
    db,
  );
  const afterEdit = (
    await database.pool.query(
      "SELECT reassignment_consent FROM tasks WHERE id = $1",
      [task2.taskId],
    )
  ).rows[0];

  expect(afterEdit.reassignment_consent).toBeNull();

  // 4. Competing earlier round cannot consume a newer round's consent!
  const task3 = await createTask(
    {
      title: "Competing Rounds",
      prompt: "Protect newer round consent",
      executionTarget: { kind: "agent", attachmentId: fx.linkA.linkId },
    },
    { projectId: fx.projectId, actorUserId: fx.memberId },
    db,
  );

  await sendTaskToTriage(
    {
      taskId: task3.taskId,
      projectId: fx.projectId,
      taskRef: `${fx.taskKey}-${task3.number}`,
      title: "Competing Rounds",
      actor: { type: "user", id: fx.memberId },
      allowReassignment: true,
      expectedInputRevision: 1,
      expectedTargetRevision: 1,
      idempotencyKey: randomUUID(),
    },
    db,
  );
  const round1 = (
    await database.pool.query(
      "SELECT reassignment_consent, qualification_input_revision FROM tasks WHERE id = $1",
      [task3.taskId],
    )
  ).rows[0];
  const qOld = await fx.spawnQualifierRunForTask(task3.taskId, {
    triageRound: round1.reassignment_consent.triageRound,
    inputRevision: round1.qualification_input_revision,
  });
  const inOld = await loadTaskQualificationInput(db, fx.projectId, task3.taskId);
  const candOld = await db.transaction(
    (
      await prepareTaskQualification(db, {
        projectId: fx.projectId,
        taskId: task3.taskId,
        author: { kind: "agent_run", runId: qOld.runId, tokenId: qOld.tokenId },
        request: {
          requestKey: randomUUID(),
          expectedInputRevision: inOld.inputRevision,
          expectedQualificationRevision: inOld.currentQualificationRevision,
          qualification: qualificationFixture(),
          routing: {
            targetKind: "agent",
            attachmentId: fx.linkB.linkId,
            expectedLinkRevision: 1,
          },
        },
      })
    ).apply,
  );

  // Newer send-to-triage bumps input_revision and mints a new triageRound consent!
  await sendTaskToTriage(
    {
      taskId: task3.taskId,
      projectId: fx.projectId,
      taskRef: `${fx.taskKey}-${task3.number}`,
      title: "Competing Rounds",
      actor: { type: "user", id: fx.memberId },
      allowReassignment: true,
      expectedInputRevision: round1.qualification_input_revision,
      expectedTargetRevision: 1,
      idempotencyKey: randomUUID(),
    },
    db,
  );
  const newerConsent = (
    await database.pool.query(
      "SELECT reassignment_consent FROM tasks WHERE id = $1",
      [task3.taskId],
    )
  ).rows[0].reassignment_consent;
  const finOld = await qOld.finishRun(candOld.qualificationId);

  expect(await db.transaction(finOld.apply)).toMatchObject({
    status: "Failed",
  });
  const afterOld = (
    await database.pool.query(
      "SELECT assigned_agent_link_id, reassignment_consent FROM tasks WHERE id = $1",
      [task3.taskId],
    )
  ).rows[0];

  expect(afterOld.assigned_agent_link_id).toBe(fx.linkA.linkId);
  expect(afterOld.reassignment_consent).toEqual(newerConsent);

  // Revoke the consenting user's grant after submission but before publication.
  const fresh = await loadTaskQualificationInput(db, fx.projectId, task1.taskId);
  await sendTaskToTriage({
    ...request, expectedInputRevision: fresh.inputRevision,
    expectedTargetRevision: 2, idempotencyKey: randomUUID(),
  }, db);
  const current = await loadTaskQualificationInput(db, fx.projectId, task1.taskId);
  const { rows: [row] } = await database.pool.query(
    "SELECT reassignment_consent FROM tasks WHERE id=$1", [task1.taskId],
  );
  const revoked = await fx.spawnQualifierRunForTask(task1.taskId, {
    triageRound: row.reassignment_consent.triageRound, inputRevision: current.inputRevision,
  });
  const pending = await prepareTaskQualification(db, {
    projectId: fx.projectId, taskId: task1.taskId,
    author: { kind: "agent_run", runId: revoked.runId, tokenId: revoked.tokenId },
    request: {
      requestKey: randomUUID(), expectedInputRevision: current.inputRevision,
      expectedQualificationRevision: current.currentQualificationRevision,
      qualification: qualificationFixture(),
      routing: { targetKind: "agent", attachmentId: fx.linkA.linkId, expectedLinkRevision: 1 },
    },
  });
  const candidate = await db.transaction(pending.apply);
  const finish = await revoked.finishRun(candidate.qualificationId);

  await database.pool.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [fx.projectId, fx.memberId]);
  expect(await db.transaction(finish.apply)).toMatchObject({ status: "Done" });
  expect((await database.pool.query(
    "SELECT assigned_agent_link_id, target_revision, reassignment_consent FROM tasks WHERE id=$1", [task1.taskId],
  )).rows[0]).toMatchObject({
    assigned_agent_link_id: fx.linkB.linkId,
    target_revision: 2,
    reassignment_consent: null,
  });

  // Re-granting the user later MUST NOT let a second qualifier on the same
  // triageRound consume the already-cleared consent from the refused publication.
  await database.pool.query(
    "INSERT INTO project_members(id, project_id, user_id, role) VALUES($1, $2, $3, 'member')",
    [randomUUID(), fx.projectId, fx.memberId],
  );
  const afterRefusal = await loadTaskQualificationInput(db, fx.projectId, task1.taskId);
  const secondQualifier = await fx.spawnQualifierRunForTask(task1.taskId, {
    triageRound: row.reassignment_consent.triageRound,
    inputRevision: afterRefusal.inputRevision,
  });
  const secondPending = await prepareTaskQualification(db, {
    projectId: fx.projectId,
    taskId: task1.taskId,
    author: {
      kind: "agent_run",
      runId: secondQualifier.runId,
      tokenId: secondQualifier.tokenId,
    },
    request: {
      requestKey: randomUUID(),
      expectedInputRevision: afterRefusal.inputRevision,
      expectedQualificationRevision: afterRefusal.currentQualificationRevision,
      qualification: qualificationFixture(),
      routing: {
        targetKind: "agent",
        attachmentId: fx.linkA.linkId,
        expectedLinkRevision: 1,
      },
    },
  });
  const secondCandidate = await db.transaction(secondPending.apply);
  const secondFinish = await secondQualifier.finishRun(
    secondCandidate.qualificationId,
  );

  expect(await db.transaction(secondFinish.apply)).toMatchObject({
    status: "Done",
  });
  expect(
    (
      await database.pool.query(
        "SELECT assigned_agent_link_id, target_revision, reassignment_consent FROM tasks WHERE id=$1",
        [task1.taskId],
      )
    ).rows[0],
  ).toMatchObject({
    assigned_agent_link_id: fx.linkB.linkId,
    target_revision: 2,
    reassignment_consent: null,
  });
});
