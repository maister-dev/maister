import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import { readBindingImpact } from "@/lib/agents/binding-review";
import { inspectBinding } from "@/lib/agents/external-binding";
import { loadProjectAgentsPanelData } from "@/lib/agents/project-agents-view";
import { detachAgent, updateAgentLink } from "@/lib/agents/project-links";
import { retryDigest } from "@/lib/agents/retry-digest";
import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import * as schema from "@/lib/db/schema";
import { listAssignableAgentSummaries } from "@/lib/queries/project-catalog";
import {
  evaluateProjectAttachmentsTaskEligibility,
  parseTaskExecutionTargetInput,
} from "@/lib/tasks/execution-target";
import { insertAssignedTask, insertAssignedTaskInTransaction } from "@/test-support/assigned-task";
import { insertActivePrincipal } from "@/test-support/active-principal";
import { addProjectMember } from "@/test-support/librarian-seed";
import {
  seedAgent,
  startDelegationCase,
  type DelegationSeedCtx,
} from "@/test-support/delegation-seed";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
} from "@/test-support/pg-container";
import { bindTaskIntent, withTaskLaunchTransaction } from "@/test-support/primary-task-launch";

let template: PostgresTestDbTemplate;

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "r4_project_agents_view_test",
  });
}, 180_000);

afterAll(async () => {
  await template?.stop();
});

describe("loadProjectAgentsPanelData (R4 Phase 2)", () => {
  it("enforces readBoard vs readRepoFiles redaction, skips divergence queries when forbidden, and projects effective MCPs and flows", async () => {
    const testDb = await startDelegationCase(template);
    const { projectId } = testDb;
    const db = drizzle(testDb.pool, { schema });
    const { id: userId } = await insertActivePrincipal(testDb.db, {
      role: "admin",
    });
    const agentId = await seedAgent(testDb, {
      id: "helper",
      triggers: ["manual", "cron"],
    });

    await db
      .update(schema.projects)
      .set({
        deliveryPolicyDefault: {
          strategy: "merge",
          trigger: "auto_on_ready",
          push: "never",
          targetBranch: "main",
        },
      })
      .where(eq(schema.projects.id, projectId));
    await db
      .update(schema.agentProjectLinks)
      .set({
        promptOverride: "Use the project-specific instructions.",
        deliveryPolicyOverride: { trigger: "manual" },
      })
      .where(eq(schema.agentProjectLinks.agentId, agentId));

    await db.insert(schema.agentSchedules).values({
      id: randomUUID(),
      projectId,
      agentId,
      triggerType: "cron",
      cronExpr: "0 9 * * *",
      timezone: "UTC",
      nextFireAt: new Date("2040-01-01T00:00:00Z"),
      enabled: true,
      requestAtLaunch: "Sensitive repo prompt",
    });

    const mcpRequirements = [
      {
        refId: "github",
        declaredBy: [`agent:${agentId}`],
        classification: "ready",
      },
      {
        refId: "other-mcp",
        declaredBy: ["agent:someone-else"],
        classification: "ready",
      },
    ];

    const spy = vi.spyOn(testDb.pool, "query");

    onTestFinished(() => {
      spy.mockRestore();
    });
    const divergenceQueries = () =>
      spy.mock.calls.filter(
        ([query]: [string | { text: string }, ...unknown[]]) =>
          /prompt_override\s+IS\s+NOT\s+NULL/i.test(
            typeof query === "string" ? query : query.text,
          ),
      );
    const noRepoData = await loadProjectAgentsPanelData(
      { projectId, userId, canReadRepoFiles: false, mcpRequirements },
      db,
    );

    expect(divergenceQueries()).toHaveLength(0);
    expect(noRepoData.availableFlows).toEqual([
      { id: "test-pkg", label: "test-pkg" },
    ]);
    expect(noRepoData.attached).toHaveLength(1);
    expect(noRepoData.attached[0].projectDelivery).toMatchObject({
      strategy: "merge",
      trigger: "auto_on_ready",
      targetBranch: "main",
    });
    expect(noRepoData.attached[0].agent).toMatchObject({ kind: "code_delivery", workspace: "none" });
    expect(noRepoData.attached[0].deliveryPolicyOverride).toMatchObject({
      trigger: "manual",
    });
    expect(noRepoData.attached[0].promptDiverged).toBe(false);
    expect(noRepoData.attached[0].agent.effectiveMcps).toEqual([
      { refId: "github", classification: "ready" },
    ]);
    expect(noRepoData.attached[0].schedules).toHaveLength(1);
    expect("requestAtLaunch" in noRepoData.attached[0].schedules[0]).toBe(
      false,
    );
    expect("assignmentReview" in noRepoData.attached[0].schedules[0]).toBe(
      false,
    );

    const withRepoData = await loadProjectAgentsPanelData(
      {
        projectId,
        userId,
        canReadRepoFiles: true,
        mcpRequirements,
      },
      db,
    );

    expect(divergenceQueries()).toHaveLength(1);
    expect(withRepoData.attached[0].promptDiverged).toBe(true);
    expect(withRepoData.attached[0].schedules[0].requestAtLaunch).toBe(
      "Sensitive repo prompt",
    );

    const filtered = await loadProjectAgentsPanelData(
      {
        projectId,
        userId,
        canReadRepoFiles: false,
        mcpRequirements,
        agentId: "non-existent-agent",
      },
      db,
    );

    expect(filtered.attached).toEqual([]);
    expect(filtered.available).toEqual([]);
  });

  it("validates attachment targets against the edited base until the project selects an explicit branch", async () => {
    const fixture = await startDelegationCase(template);
    const { projectId } = fixture;
    const db = drizzle(fixture.pool, { schema });
    const agentId = await seedAgent(fixture, { id: "delivery" });
    const target = { projectId, agentId };
    await writeFile(
      path.join(fixture.agentsRoot, "maister-agents", "delivery.md"),
      "---\nname: Delivery\ndescription: Delivery\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\n---\nDeliver.\n",
    );
    const policy = { strategy: "pull_request", push: "never", trigger: "manual" } as const;
    const release = "review-release";
    await db.update(schema.projects).set({
      deliveryPolicyDefault: { ...policy, targetBranch: null },
      deliveryPolicyRestrictions: { allowedTargetBranches: [release] },
    }).where(eq(schema.projects.id, projectId));
    const update = async (patch: Parameters<typeof updateAgentLink>[0]["patch"]): Promise<void> =>
      updateAgentLink({ ...target, review: (await readBindingImpact(db, target)).guard, patch }, db);
    await update({ branchBase: release, deliveryPolicyOverride: { trigger: "auto_on_ready" } });
    const { id: userId } = await insertActivePrincipal(fixture.db, { role: "admin" });
    const panel = await loadProjectAgentsPanelData({ projectId, userId, canReadRepoFiles: true, mcpRequirements: [] }, db);
    expect(panel.attached[0]).toMatchObject({
      branchBase: release,
      projectDelivery: { targetBranch: null },
      deliveryPolicyOverride: { trigger: "auto_on_ready" },
      agent: { workspace: "worktree" },
    });
    await expect(update({ branchBase: "main" })).rejects.toMatchObject({
      details: { reason: "delivery_policy_restricted", field: "targetBranch", targetBranch: "main" },
    });
    await db.update(schema.projects).set({
      deliveryPolicyDefault: { ...policy, targetBranch: release },
    }).where(eq(schema.projects.id, projectId));
    await update({ branchBase: "main" });
  });

  it("lets project opt-out disarm an assigned task while detach waits for the project lock", async () => {
    const fixture = await startDelegationCase(template);
    const { projectId } = fixture;
    const db = drizzle(fixture.pool, { schema });
    const agentId = await seedAgent(fixture, { id: "detach-opt-out" });
    const taskId = randomUUID();

    await db
      .update(schema.projects)
      .set({ taskQueueSettings: { allowAgentAutoLaunch: true } })
      .where(eq(schema.projects.id, projectId));
    await updateAgentLink(
      {
        projectId,
        agentId,
        review: (await readBindingImpact(db, { projectId, agentId })).guard,
        patch: { taskParticipation: "automatic" },
      },
      db,
    );
    const [link] = await db
      .select({ id: schema.agentProjectLinks.id })
      .from(schema.agentProjectLinks)
      .where(eq(schema.agentProjectLinks.agentId, agentId));

    await insertAssignedTask(db, {
      id: taskId,
      projectId,
      number: 1,
      title: "Armed task",
      prompt: "Review",
      status: "Backlog",
      assignedAgentLinkId: link.id,
      targetRevision: 1,
      targetSource: "explicit",
      triageStatus: "triaged",
      launchMode: "auto",
      launchArmedAt: new Date(),
    });
    const { guard } = await readBindingImpact(db, { projectId, agentId });
    let pending: ReturnType<typeof detachAgent> | undefined;

    try {
      await db.transaction(async (tx) => {
        await tx
          .update(schema.projects)
          .set({ taskQueueSettings: { allowAgentAutoLaunch: false } })
          .where(eq(schema.projects.id, projectId));
        pending = detachAgent(
          {
            projectId,
            agentId,
            review: guard,
            clearAssignedTasks: true,
          },
          db,
        );
        await expect
          .poll(
            async () => {
              await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
              const blocked = await tx.execute(sql`
            SELECT pid FROM pg_stat_activity
             WHERE datname = current_database()
               AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
               AND query ILIKE '%FROM projects%FOR NO KEY UPDATE%'`);

              return blocked.rows.length;
            },
            { timeout: 5_000 },
          )
          .toBe(1);

        // Fail immediately if the waiting detach already holds this task row.
        await tx.execute(
          sql`SELECT id FROM tasks WHERE id=${taskId} FOR UPDATE NOWAIT`,
        );
        const disarmed = await tx.execute(sql`
          UPDATE tasks SET launch_mode=NULL, launch_armed_at=NULL, queue_claimed_at=NULL
           WHERE project_id=${projectId} AND assigned_agent_link_id IS NOT NULL
             AND status IN ('Backlog','InFlight') AND launch_mode='auto'
          RETURNING id`);

        expect(disarmed.rows).toEqual([{ id: taskId }]);
      });
    } finally {
      if (pending)
        await expect(pending).resolves.toEqual({ clearedTaskCount: 1 });
    }
    const [task] = await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.id, taskId));

    expect(task).toMatchObject({
      assignedAgentLinkId: null,
      launchArmedAt: null,
      targetRevision: 2,
    });
  });

  const seedCustomAgent = async (
    ctx: DelegationSeedCtx,
    opts: {
      stem: string;
      frontmatter: string;
      kind?: "code_delivery" | "operational";
      mode?: "session" | "subagent";
      workspace?: "none" | "repo_read" | "worktree";
      riskTier?: "read_only" | "standard" | "destructive";
      triggers?: string[];
      flowRef?: string | null;
      configSchema?: unknown;
      linkConfig?: Record<string, unknown> | null;
      enabled?: boolean;
    },
  ): Promise<{ agentId: string; linkId: string }> => {
    const agentId = `test-pkg:${opts.stem}`;
    const linkId = randomUUID();

    await mkdir(path.join(ctx.agentsRoot, "maister-agents"), {
      recursive: true,
    });
    await writeFile(
      path.join(ctx.agentsRoot, "maister-agents", `${opts.stem}.md`),
      `---\n${opts.frontmatter.trim()}\n---\nPrompt body for ${opts.stem}.\n`,
      "utf8",
    );
    await ctx.pool.query(
      `INSERT INTO agents (
        id, package_name, version_label, origin, name, description,
        kind, completion_contract, mode, workspace, risk_tier, triggers, flow_ref, config_schema, source_path
      ) VALUES ($1, 'test-pkg', 'v1', 'project_package', $2, 'd', $3, $4::jsonb, $5, $6, $7, $8::jsonb, $9, $10::jsonb, $11)`,
      [
        agentId,
        opts.stem,
        opts.kind ?? "code_delivery",
        opts.kind === "operational"
          ? JSON.stringify({ contract: "operational_v1" })
          : null,
        opts.mode ?? "session",
        opts.workspace ?? "worktree",
        opts.riskTier ?? "standard",
        JSON.stringify(opts.triggers ?? ["manual"]),
        opts.flowRef ?? null,
        opts.configSchema ? JSON.stringify(opts.configSchema) : null,
        path.join(ctx.agentsRoot, "maister-agents", `${opts.stem}.md`),
      ],
    );
    await ctx.pool.query(
      `INSERT INTO agent_project_links (id, project_id, agent_id, enabled, config)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        linkId,
        ctx.projectId,
        agentId,
        opts.enabled ?? true,
        opts.linkConfig ? JSON.stringify(opts.linkConfig) : null,
      ],
    );

    return { agentId, linkId };
  };

  async function assignmentProject() {
    const testDb = await startDelegationCase(template);
    const { projectId } = testDb;
    const db = drizzle(testDb.pool, { schema });

    // Operational and qualifier definitions require package compat.engine_min >= 3.18.0.
    await testDb.pool.query(
      `UPDATE package_installs
          SET manifest = '{"spec":{"schema_version":1,"name":"test-pkg","compat":{"engine_min":"3.18.0"},"flows":[],"capabilities":[],"mcps":[]},"inventory":{"skills":[],"agents":[],"platformAgents":[]}}'::jsonb
        WHERE name = 'test-pkg'`,
    );
    const dev = await seedCustomAgent(testDb, {
      stem: "dev-eligible",
      frontmatter: `
name: Developer
description: Direct task developer
workspace: worktree
mode: session
triggers:
  - manual
risk_tier: standard
config:
  - key: style
    type: enum
    values: [strict, relaxed]
    default: strict
`,
      configSchema: [
        {
          key: "style",
          type: "enum",
          values: ["strict", "relaxed"],
          default: "strict",
        },
      ],
    });

    return { testDb, projectId, db, dev };
  }

  it("rejects mixed target selectors and keeps legacy Flow aliases precise", () => {
    expect(() =>
      parseTaskExecutionTargetInput({
        executionTarget: { kind: "agent", attachmentId: "link-1" },
        flowId: "flow-1",
      }),
    ).toThrow(/not both/i);
    expect(() =>
      parseTaskExecutionTargetInput({
        executionTarget: { kind: "agent", attachmentId: "link-1" },
        runnerId: "runner-1",
      }),
    ).toThrow(/runner/i);
    expect(() =>
      parseTaskExecutionTargetInput({
        executionTarget: { kind: "agent", attachmentId: "link-1" },
        runnerOverrides: { worker: "runner-1" },
      }),
    ).toThrow(/runner/i);
    expect(parseTaskExecutionTargetInput({ flowId: "flow-1" })).toEqual({
      kind: "set",
      target: { kind: "flow", flowId: "flow-1" },
      viaLegacyFlowId: true,
    });
    expect(
      parseTaskExecutionTargetInput({
        executionTarget: { kind: "unassigned" },
      }),
    ).toEqual({
      kind: "set",
      target: { kind: "unassigned" },
      viaLegacyFlowId: false,
    });
  });

  it("IT-DTA-02 evaluates shared attachment eligibility and rejects ineligible opt-ins", async () => {
    const { projectId, db, dev, testDb } = await assignmentProject();
    const op = await seedCustomAgent(testDb, {
      stem: "op-agent",
      kind: "operational",
      workspace: "none",
      frontmatter: `
name: Operational
description: Operational helper
kind: operational
completion:
  contract: operational_v1
workspace: none
mode: session
triggers:
  - manual
risk_tier: read_only
`,
    });
    const qualifier = await seedCustomAgent(testDb, {
      stem: "qualifier-agent",
      kind: "operational",
      workspace: "repo_read",
      frontmatter: `
name: Qualifier
description: Task qualifier
kind: operational
completion:
  contract: operational_v1
task_qualification:
  contract: v1
  role: qualifier
workspace: repo_read
workspace_ref: task_target
mode: session
triggers:
  - manual
risk_tier: read_only
`,
    });
    const specialist = await seedCustomAgent(testDb, {
      stem: "specialist-agent",
      frontmatter: `
name: Specialist
description: Specialist only
specialist:
  responsibilities: [review]
  targetClasses: [security]
workspace: worktree
mode: session
triggers:
  - manual
risk_tier: standard
`,
    });
    const subagent = await seedCustomAgent(testDb, {
      stem: "sub-agent",
      mode: "subagent",
      triggers: ["flow"],
      frontmatter: `
name: Subagent
description: Flow subagent
workspace: worktree
mode: subagent
triggers:
  - flow
risk_tier: standard
`,
    });
    const flowBound = await seedCustomAgent(testDb, {
      stem: "flow-driver",
      flowRef: "test-pkg",
      frontmatter: `
name: Flow Driver
description: Drives flow
flow: test-pkg
workspace: worktree
mode: session
triggers:
  - manual
risk_tier: standard
`,
    });
    const repoRead = await seedCustomAgent(testDb, {
      stem: "reader-agent",
      workspace: "repo_read",
      frontmatter: `
name: Reader
description: Read-only checkout
workspace: repo_read
mode: session
triggers:
  - manual
risk_tier: read_only
`,
    });
    const eventReader = await seedCustomAgent(testDb, {
      stem: "event-reader",
      workspace: "repo_read",
      triggers: ["manual", "domain_event"],
      frontmatter: `
name: Event reader
description: Inspect the branch of the triggering Run
workspace: repo_read
workspace_ref: trigger
mode: session
triggers: [manual, domain_event]
risk_tier: read_only
`,
    });
    const destructive = await seedCustomAgent(testDb, {
      stem: "destructive-agent",
      riskTier: "destructive",
      frontmatter: `
name: Destructive
description: Destructive agent
workspace: worktree
mode: session
triggers:
  - manual
risk_tier: destructive
`,
    });
    const cronOnly = await seedCustomAgent(testDb, {
      stem: "cron-only",
      triggers: ["cron"],
      frontmatter: `
name: Cron Only
description: Scheduled only
workspace: worktree
mode: session
triggers:
  - cron
risk_tier: standard
`,
    });
    const badConfig = await seedCustomAgent(testDb, {
      stem: "stale-config",
      frontmatter: `
name: Stale Config
description: Has stale persisted config
workspace: worktree
mode: session
triggers:
  - manual
risk_tier: standard
config:
  - key: style
    type: enum
    values: [strict, relaxed]
    default: strict
`,
      configSchema: [
        {
          key: "style",
          type: "enum",
          values: ["strict", "relaxed"],
          default: "strict",
        },
      ],
      linkConfig: { style: "removed_enum_value" },
    });

    // Evaluate shared eligibility before opt-in.
    const initialEligibility = await evaluateProjectAttachmentsTaskEligibility(
      projectId,
      db,
    );
    const devInitial = initialEligibility.get(dev.linkId);

    expect(devInitial).toMatchObject({
      linkId: dev.linkId,
      agentId: dev.agentId,
      taskParticipation: "off",
      canParticipate: true,
      eligible: false,
    });
    expect(devInitial?.blockers).toEqual(["task_participation_off"]);
    expect(initialEligibility.get(op.linkId)?.blockers).toContain(
      "kind_not_code_delivery",
    );
    expect(initialEligibility.get(qualifier.linkId)?.blockers).toEqual(
      expect.arrayContaining([
        "kind_not_code_delivery",
        "qualifier_excluded",
      ]),
    );
    expect(initialEligibility.get(specialist.linkId)?.blockers).toContain(
      "specialist_excluded",
    );
    expect(initialEligibility.get(subagent.linkId)?.blockers).toEqual(
      expect.arrayContaining(["mode_not_session", "manual_trigger_required"]),
    );
    expect(initialEligibility.get(flowBound.linkId)?.blockers).toContain(
      "flow_bound",
    );
    // ADR-255 (P7/DAD-09): non-writing code_delivery sessions (repo_read/none)
    // are structurally eligible with a frozen non_code_report obligation.
    expect(initialEligibility.get(repoRead.linkId)).toMatchObject({
      canParticipate: true,
      eligible: false,
      deliveryObligation: "non_code_report",
    });
    expect(initialEligibility.get(repoRead.linkId)?.blockers).toEqual([
      "task_participation_off",
    ]);
    expect(initialEligibility.get(eventReader.linkId)).toMatchObject({
      canParticipate: false,
      blockers: expect.arrayContaining(["workspace_ref_requires_event"]),
    });
    expect(initialEligibility.get(destructive.linkId)?.blockers).toContain(
      "risk_tier_destructive",
    );
    expect(initialEligibility.get(cronOnly.linkId)?.blockers).toContain(
      "manual_trigger_required",
    );
    expect(initialEligibility.get(badConfig.linkId)?.blockers).toContain(
      "config_invalid",
    );

    // Picker / catalog excludes all attachments before opt-in.
    expect(await listAssignableAgentSummaries(projectId, db)).toEqual([]);

    // Opt-in rejects ineligible links.
    for (const excluded of [
      op,
      qualifier,
      specialist,
      subagent,
      flowBound,
      eventReader,
      destructive,
      cronOnly,
      badConfig,
    ]) {
      const { guard } = await readBindingImpact(db, {
        projectId,
        agentId: excluded.agentId,
      });

      await expect(
        updateAgentLink(
          {
            projectId,
            agentId: excluded.agentId,
            review: guard,
            patch: { taskParticipation: "manual" },
          },
          db,
        ),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "target_ineligible" },
      });
    }
  });

  it("requires current reviews for participation changes and respects package trust", async () => {
    const { projectId, db, dev, testDb } = await assignmentProject();
    const devReview1 = (
      await readBindingImpact(db, { projectId, agentId: dev.agentId })
    ).guard;

    // P5 unlocks 'automatic' participation on eligible attachments.
    await updateAgentLink(
      {
        projectId,
        agentId: dev.agentId,
        review: devReview1,
        patch: { taskParticipation: "automatic" },
      },
      db,
    );

    const devReview2 = (
      await readBindingImpact(db, { projectId, agentId: dev.agentId })
    ).guard;

    // Switching back to manual with current review; linkRevision bumps and catalog/panel agree.
    await updateAgentLink(
      {
        projectId,
        agentId: dev.agentId,
        review: devReview2,
        patch: { taskParticipation: "manual" },
      },
      db,
    );

    // Stale review is refused.
    await expect(
      updateAgentLink(
        {
          projectId,
          agentId: dev.agentId,
          review: devReview2,
          patch: { taskParticipation: "off" },
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "agent_binding_changed" },
    });

    const catalogAfterOptIn = await listAssignableAgentSummaries(projectId, db);

    expect(catalogAfterOptIn).toHaveLength(1);
    expect(catalogAfterOptIn[0]).toMatchObject({
      attachmentId: dev.linkId,
      agentId: dev.agentId,
      name: "Developer",
      taskParticipation: "manual",
    });

    const viewer = await insertActivePrincipal(testDb.db, { role: "viewer" });
    await addProjectMember(testDb.db, { projectId, userId: viewer.id, role: "viewer" });
    const panelData = await loadProjectAgentsPanelData(
      {
        projectId,
        userId: viewer.id,
        canReadRepoFiles: false,
        mcpRequirements: [],
      },
      db,
    );
    const devPanelRow = panelData.attached.find(
      (row) => row.linkId === dev.linkId,
    );

    expect(devPanelRow).toMatchObject({
      linkId: dev.linkId,
      linkRevision: 3,
      taskParticipation: "manual",
      taskAssignment: {
        eligible: true,
        canParticipate: true,
        blockers: [],
        assignedTaskCount: 0,
        activeAssignedTaskCount: 0,
      },
    });

    // Missing trust blocks eligibility and hides attachment from catalog.
    await testDb.pool.query(
      "UPDATE package_installs SET trust_status = 'untrusted'",
    );
    const untrustedEval = await evaluateProjectAttachmentsTaskEligibility(
      projectId,
      db,
    );

    expect(untrustedEval.get(dev.linkId)?.eligible).toBe(false);
    expect(untrustedEval.get(dev.linkId)?.blockers).toContain(
      "package_untrusted",
    );
    expect(await listAssignableAgentSummaries(projectId, db)).toEqual([]);
    await testDb.pool.query(
      "UPDATE package_installs SET trust_status = 'trusted'",
    );
  });

  it("protects active owners on detach and rechecks runner and isolation on reattachment", async () => {
    const { projectId, db, dev, testDb } = await assignmentProject();
    const { guard } = await readBindingImpact(db, { projectId, agentId: dev.agentId });

    await updateAgentLink({
      projectId, agentId: dev.agentId, review: guard, patch: { taskParticipation: "manual" },
    }, db);
    const devInitial = (await evaluateProjectAttachmentsTaskEligibility(projectId, db)).get(dev.linkId);
    const backlogTaskId = randomUUID();
    const doneTaskId = randomUUID();

    await db.transaction(async (tx) => {
      const assignment = {
        projectId,
        revision: 0,
        assignedAgentLinkId: dev.linkId,
        targetSource: "explicit",
        qualificationInputRevision: 1,
      } as const;

      await insertAssignedTaskInTransaction(tx, {
        ...assignment,
        id: backlogTaskId,
        number: 1,
        title: "Backlog task",
        prompt: "Do backlog work",
        status: "Backlog",
        triageStatus: "triaged",
        targetRevision: 1,
      });
      await insertAssignedTaskInTransaction(tx, {
        ...assignment,
        id: doneTaskId,
        number: 2,
        title: "Done task",
        prompt: "Completed work",
        status: "Done",
        targetRevision: 2,
      });
    });

    const impactWithTasks = await readBindingImpact(db, {
      projectId,
      agentId: dev.agentId,
    });

    expect(impactWithTasks.assignedTaskIds.sort()).toEqual(
      [backlogTaskId, doneTaskId].sort(),
    );
    expect(impactWithTasks.activeAssignedTaskIds).toEqual([]);
    expect(impactWithTasks.terminalAssignedTaskIds).toEqual([doneTaskId]);

    // Refused when assigned tasks exist without explicit clearAssignedTasks.
    await expect(
      detachAgent(
        {
          projectId,
          agentId: dev.agentId,
          review: impactWithTasks.guard,
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "agent_detach_assigned_tasks_exist" },
    });

    // Insert an active primary Run on backlogTaskId via a valid canonical intent.
    const activeIntentId = randomUUID();
    const activeRunId = randomUUID();
    const userId = randomUUID();

    await testDb.pool.query(
      "INSERT INTO users (id, email, name) VALUES ($1, $2, 'Detach Tester')",
      [userId, `detach-${userId}@test.local`],
    );

    const defSha = "a".repeat(64);
    const { provider: _p, env: _e, ...runnerIdentity } =
      testRunnerSnapshot("runner-1");
    const witness = {
      version: 1,
      role: "primary",
      targetKind: "agent",
      flowId: null,
      attachmentId: dev.linkId,
      targetRevision: 1,
      inputRevision: 1,
      attachmentDigest: "2".repeat(64),
      resultContractSha256: "1".repeat(64),
      predecessorRunId: null,
    };
    const agentInput = {
      version: 2,
      projectId,
      taskId: backlogTaskId,
      number: 1,
      title: "Backlog task",
      prompt: "Do backlog work",
      statementRevision: null,
      sourceVersion: null,
      clarifications: [],
      target: "main",
      deliveryTarget: "main",
    };
    const agentSettings = {
      version: 2,
      kind: "agent",
      workspace: "worktree",
      agentId: dev.agentId,
      definitionSha256: defSha,
      flowId: null,
      flowRefId: null,
      flowRevisionId: null,
      packageInstallId: null,
      sessions: [
        {
          sessionName: "default",
          runnerId: "runner-1",
          runnerSnapshot: runnerIdentity,
          runnerConfigDigest: "b".repeat(64),
        },
      ],
      baseBranch: "main",
      baseCommit: "a".repeat(40),
      targetBranch: "main",
      promotionMode: "pull_request",
      autoPromote: false,
      deliveryPolicy: {
        strategy: "pull_request",
        push: "manual",
        trigger: "manual",
        targetBranch: "main",
      },
      executionPolicy: { preset: "supervised" },
      resolvedCapabilitySet: null,
      capabilityResolutionDigest: "8".repeat(64),
      taskSettingsDigest: "c".repeat(64),
      resolutionToken: "d".repeat(64),
    };
    const inputDigest = retryDigest(agentInput);
    const settingsDigest = retryDigest(agentSettings);
    const agentTaskContract = {
      kind: "agent_task",
      schemaVersion: 1,
      required: true,
      schemaRef: `maister:agent_task@${"1".repeat(64)}`,
      sha256: "1".repeat(64),
      schema: { type: "object" },
    };

    // This detach case needs distinct input and settings digests and the
    // verified_creation provenance of a bound, undispatched Run.
    await withTaskLaunchTransaction(testDb.pool, async (seedClient) => {
      await seedClient.query(
        `INSERT INTO task_launch_intents (
           id, project_id, task_id, principal_kind, principal_id, actor_user_id,
           launch_source, operation, request_key, payload_digest, task_revision,
           input_revision, input_digest, settings_digest, input_snapshot,
           settings_snapshot, basis, due_at, execution_witness, agent_link_id
         ) VALUES ($1,$2,$3,'session_user',$4,$4,'web','launch',$5,$6,0,1,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,clock_timestamp(),$12::jsonb, $12::jsonb->>'attachmentId')`,
        [
          activeIntentId,
          projectId,
          backlogTaskId,
          userId,
          randomUUID(),
          "7".repeat(64),
          inputDigest,
          settingsDigest,
          JSON.stringify(agentInput),
          JSON.stringify(agentSettings),
          JSON.stringify({ kind: "manual", userId }),
          JSON.stringify(witness),
        ],
      );
      await seedClient.query(
        `UPDATE task_launch_intents
            SET state = 'preparing',
                state_version = 2,
                lease_token = $2,
                lease_expires_at = clock_timestamp() + interval '30 seconds',
                preparation_identity = $3::jsonb,
                preparation_phase = 'reserved'
          WHERE id = $1`,
        [
          activeIntentId,
          randomUUID(),
          JSON.stringify({
            version: 2,
            kind: "agent",
            workspace: "worktree",
            runId: activeRunId,
            taskAttemptNumber: 1,
            parentRepoPath: testDb.repoPath,
            worktreePath: "/tmp/wt-detach-1",
            runtimePath: "/tmp/rt-detach-1",
            branch: "maister/task-1-1",
            baseCommit: "a".repeat(40),
            resourceId: "4".repeat(64),
            incarnationId: randomUUID(),
            inputDigest,
            settingsDigest,
          }),
        ],
      );
      await seedClient.query(
        `INSERT INTO runs (
           id, project_id, task_id, run_kind, agent_kind, agent_id, source_agent_id,
           agent_workspace, activity_sort_at, activity_timestamp_provenance,
           agent_activity_snapshot, flow_version, status, execution_policy,
           task_launch_intent_id, task_admission_snapshot, execution_role,
           primary_attempt_number, execution_witness, result_contract, agent_link_id
         ) VALUES ($1,$2,$3,'agent','code_delivery',$4,$4,'worktree',clock_timestamp(),'verified_creation',$5::jsonb,'agent','Pending',$6::jsonb,$7,$8::jsonb,'primary',1,$9::jsonb,$10::jsonb, $9::jsonb->>'attachmentId')`,
        [
          activeRunId,
          projectId,
          backlogTaskId,
          dev.agentId,
          JSON.stringify({
            version: 1,
            agentId: dev.agentId,
            definitionSha256: defSha,
          }),
          JSON.stringify({ preset: "supervised" }),
          activeIntentId,
          JSON.stringify({
            version: 2,
            policyVersion: 2,
            mode: "manual",
            basis: "manual",
            intentId: activeIntentId,
            inputRevision: 1,
            qualificationId: null,
            qualificationRevision: null,
            parent: null,
            evidenceTarget: "main",
            evidenceSha: "a".repeat(40),
          }),
          JSON.stringify(witness),
          JSON.stringify(agentTaskContract),
        ],
      );
      await bindTaskIntent(seedClient, activeIntentId, activeRunId);
    });

    const impactWithActive = await readBindingImpact(db, {
      projectId,
      agentId: dev.agentId,
    });

    expect(impactWithActive.activeAssignedTaskIds).toEqual([backlogTaskId]);

    // Refused EVEN WITH clearAssignedTasks=true while an active owner exists.
    await expect(
      detachAgent(
        {
          projectId,
          agentId: dev.agentId,
          review: impactWithActive.guard,
          clearAssignedTasks: true,
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "agent_detach_active_owner" },
    });

    // Settle the active Run (canonical trigger settles the bound launch intent automatically).
    await testDb.pool.query(
      "UPDATE runs SET status = 'Failed', ended_at = clock_timestamp() WHERE id = $1",
      [activeRunId],
    );

    // Stale review captured while active is refused.
    await expect(
      detachAgent(
        {
          projectId,
          agentId: dev.agentId,
          review: impactWithActive.guard,
          clearAssignedTasks: true,
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "agent_binding_changed" },
    });

    // Fresh review + clearAssignedTasks=true atomically clears both tasks, preserves Done status,
    // bumps target_revision/revision, records execution_target_changed activity, and removes the link.
    const impactSettled = await readBindingImpact(db, {
      projectId,
      agentId: dev.agentId,
    });

    await detachAgent(
      {
        projectId,
        agentId: dev.agentId,
        review: impactSettled.guard,
        clearAssignedTasks: true,
      },
      db,
    );

    const { rows: clearedTasks } = await testDb.pool.query<{
      id: string;
      status: string;
      triage_status: string | null;
      assigned_agent_link_id: string | null;
      target_revision: number;
      target_source: string;
    }>(
      `SELECT id, status, triage_status, assigned_agent_link_id, target_revision, target_source
         FROM tasks
        WHERE id IN ($1, $2)
        ORDER BY number`,
      [backlogTaskId, doneTaskId],
    );

    expect(clearedTasks).toEqual([
      {
        id: backlogTaskId,
        status: "Backlog",
        triage_status: null,
        assigned_agent_link_id: null,
        target_revision: 2,
        target_source: "explicit",
      },
      {
        id: doneTaskId,
        status: "Done",
        triage_status: null,
        assigned_agent_link_id: null,
        target_revision: 3,
        target_source: "explicit",
      },
    ]);

    const { rows: activities } = await testDb.pool.query<{
      task_id: string;
      reason: string | null;
      witness: unknown;
    }>(
      `SELECT task_id, payload->>'reason' AS reason, agent_target_witness AS witness
         FROM task_activity
        WHERE task_id IN ($1, $2) AND event_kind = 'execution_target_changed'
        ORDER BY task_id, (payload->>'nextTargetRevision')::integer`,
      [backlogTaskId, doneTaskId],
    );

    const target = { agentId: dev.agentId, linkId: dev.linkId };

    for (const task of clearedTasks) {
      expect(activities.filter((row) => row.task_id === task.id)).toMatchObject([
        { witness: { next: target } },
        {
          reason: "agent_detached",
          witness: {
            previous: target,
            next: null,
            nextTargetRevision: task.target_revision,
          },
        },
      ]);
    }

    const afterDetach = await readBindingImpact(db, {
      projectId,
      agentId: dev.agentId,
    });

    expect(afterDetach.guard.linkId).toBeNull();

    const runnerId = devInitial?.runnerId;
    if (!runnerId) throw new Error("Missing effective developer runner");
    const preview = () =>
      db.transaction((tx) =>
        inspectBinding(
          tx,
          { projectId, agentId: dev.agentId },
          "review-token",
          {
            action: "attach",
            installRevision: afterDetach.guard.installRevision!,
            enabled: true,
            taskParticipation: "automatic",
          },
        ),
      );

    expect((await preview()).blockers).toEqual([]);
    await db
      .update(schema.platformAcpRunners)
      .set({ enabled: false })
      .where(eq(schema.platformAcpRunners.id, runnerId));
    expect((await preview()).blockers).toContain("runner_unavailable");
    await db
      .update(schema.platformAcpRunners)
      .set({ enabled: true })
      .where(eq(schema.platformAcpRunners.id, runnerId));

    // Re-attaching with taskParticipation='manual' works with fresh review, and
    //    enabling required unsupported isolation blocks eligibility immediately.
    const { attachAgent } = await import("@/lib/agents/project-links");
    const reattached = await attachAgent(
      {
        projectId,
        agentId: dev.agentId,
        review: afterDetach.guard,
        enabled: true,
        taskParticipation: "manual",
      },
      db,
    );

    expect(reattached.linkId).not.toBe(dev.linkId);

    const isoClient = await testDb.pool.connect();

    try {
      await isoClient.query("BEGIN");
      await isoClient.query("SET LOCAL maister.isolation_writer = 'v1'");
      await isoClient.query(
        `UPDATE platform_runtime_settings
            SET isolation_admission_state = 'active',
                isolation_revision = isolation_revision + 1
          WHERE id = 'singleton'`,
      );
      await isoClient.query(
        `UPDATE projects
            SET isolation_policy = '{"required":true}'::jsonb,
                isolation_revision = isolation_revision + 1
          WHERE id = $1`,
        [projectId],
      );
      await isoClient.query("COMMIT");
    } finally {
      isoClient.release();
    }

    const isolatedEval = await evaluateProjectAttachmentsTaskEligibility(
      projectId,
      db,
    );

    expect(isolatedEval.get(reattached.linkId)?.eligible).toBe(false);
    expect(isolatedEval.get(reattached.linkId)?.blockers).toContain(
      "isolation_unsupported",
    );
  });
});
