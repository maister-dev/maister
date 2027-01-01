import type { APIRequestContext, Locator, Page } from "@playwright/test";
import type { ManualTaskLaunchFixture } from "../_seed/manual-task-launch";

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { expect } from "@playwright/test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";

import { attachFixtureFlowMember } from "../../test-support/task-agent-flow-facade";
import { withE2EDb } from "../_seed/db";
import { loadBrowserBase } from "../_seed/fixtures";
import { chooseSelectOption } from "../_seed/select-field";
import { STUB_SESSIONS_DIR } from "../_seed/stub-supervisor";

import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { taskLaunchV2ReceiptSchema } from "@/lib/tasks/launch-v2-receipt";
import { git } from "@/test-support/git-fixture";
import { qualificationFixture } from "@/test-support/task-qualification";

export type Task = Readonly<{ taskId: string; number: number; title: string }>;

export async function cleanupManualTaskLaunchFixture(
  fixture: ManualTaskLaunchFixture,
  request: APIRequestContext,
  baseURL: string,
): Promise<void> {
  const intents = await withE2EDb(
    async (pool) =>
      (
        await pool.query<{ id: string; state_version: number }>(
          "SELECT id,state_version FROM task_launch_intents WHERE project_id=$1 AND state IN ('queued','preparing','held','run_bound') AND dispatch_committed_at IS NULL",
          [fixture.projectId],
        )
      ).rows,
  );

  for (const intent of intents) {
    const cancelled = await request.post(
      `/api/task-launch-intents/${intent.id}/cancel`,
      {
        headers: {
          Origin: new URL(baseURL).origin,
          "Idempotency-Key": randomUUID(),
        },
        data: { expectedStateVersion: intent.state_version },
      },
    );

    expect([200, 409], await cancelled.text()).toContain(cancelled.status());
  }
  const active = await withE2EDb(
    async (pool) =>
      (
        await pool.query<{ id: string }>(
          "SELECT id FROM runs WHERE project_id=$1 AND status IN ('Pending','Running','NeedsInput','NeedsInputIdle','HumanWorking','WaitingOnChildren')",
          [fixture.projectId],
        )
      ).rows,
  );

  for (const run of active) {
    const response = await request.post(`/api/runs/${run.id}/abandon`, {
      data: {},
    });

    expect([200, 409], await response.text()).toContain(response.status());
  }
}

export function createTaskLaunchGatingHelpers(
  getFixture: () => ManualTaskLaunchFixture,
) {
  function assignedSurfaces(
    page: Page,
    created: { taskId: string; number: number },
  ) {
    const fixture = getFixture();
    const boardCard = page
      .getByRole("region", { name: "Task board", exact: true })
      .getByText("DAR-09 direct agent status", { exact: true })
      .locator("xpath=ancestor::article");

    const taskHref = `/projects/${fixture.slug}/tasks/${created.number}`;

    const workRow = page
      .getByRole("main")
      .getByRole("row")
      .filter({ has: page.locator(`a[href="${taskHref}"]`) });

    const detailStatus = page
      .getByRole("main")
      .getByTestId("task-detail-launch-status")
      .filter({ visible: true });

    const dialog = page.getByTestId("task-launch-dialog");

    return { boardCard, workRow, taskHref, detailStatus, dialog };
  }

  async function seedProjectDeveloper(
    flow: string | null,
    workspace: "worktree" | "none" = "worktree",
    recommendedBase?: string,
  ) {
    const fixture = getFixture();
    const risk = workspace === "none" ? "read_only" : "standard";
    const devAgentId = `e2e-dar09-${fixture.slug.slice(-6)}:dev`;
    const devLinkId = randomUUID();
    const devPkgId = randomUUID();
    const devPkgName = `e2e-dar09-${fixture.slug.slice(-6)}`;
    const devPkgDir = path.join(fixture.root, "dar09-pkg");
    const devAgentsDir = path.join(devPkgDir, "maister-agents");
    const devAgentFile = path.join(devAgentsDir, "dev.md");
    const member = flow ? { id: flow, path: `flows/${flow}` } : null;

    await mkdir(devAgentsDir, { recursive: true });
    await writeFile(
      path.join(devPkgDir, "maister-package.yaml"),
      `schemaVersion: 1\nname: ${devPkgName}\ncompat:\n  engine_min: "3.19.0"\n`,
    );
    await writeFile(
      devAgentFile,
      [
        "---",
        "name: DAR09 Developer",
        "description: Direct task agent",
        `workspace: ${workspace}`,
        "mode: session",
        "triggers: [manual]",
        `risk_tier: ${risk}`,
        ...(workspace === "none" ? ["platform_mcp: false"] : []),
        "kind: code_delivery",
        ...(recommendedBase
          ? [`recommended: { branch_base: ${recommendedBase} }`]
          : []),
        ...(flow ? [`flow: ${flow}`] : []),
        "---",
        "Implement assigned task cleanly.",
      ].join("\n"),
    );

    await withE2EDb(async (pool) => {
      await pool.query(
        "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,$2,$3,'v1',$4,$5,'fixture',$2,'Installed','trusted')",
        [
          devPkgId,
          devPkgDir,
          devPkgName,
          member ? "a".repeat(40) : "c".repeat(40),
          JSON.stringify({
            spec: {
              schemaVersion: 1,
              name: devPkgName,
              flows: member ? [member] : [],
            },
            inventory: { skills: [], agents: [], platformAgents: ["dev"] },
          }),
        ],
      );
      await pool.query(
        "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,$4)",
        [randomUUID(), fixture.projectId, devPkgId, devPkgName],
      );
      await pool.query(
        "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,kind) VALUES($1,$2,'v1','git','DAR09 Developer','Direct task agent',$4,'session','[\"manual\"]',$5,$3,'code_delivery')",
        [devAgentId, devPkgName, devAgentFile, workspace, risk],
      );
      await pool.query(
        "INSERT INTO agent_project_links(id,project_id,agent_id,runner_override_id,task_participation,enabled) VALUES($1,$2,$3,$4,$5,true)",
        [
          devLinkId,
          fixture.projectId,
          devAgentId,
          fixture.runnerId,
          flow ? "off" : "manual",
        ],
      );
      if (member) {
        await attachFixtureFlowMember(drizzle(pool), {
          packageName: devPkgName,
          installedPath: devPkgDir,
          member,
          packageInstallId: devPkgId,
          revisionId: fixture.revisionId,
          flowId: fixture.flowId,
        });
      }
    });

    return { devLinkId, devAgentId };
  }

  async function seedAssignedTask(
    page: Page,
    baseURL: string,
    workspace: "worktree" | "none" = "worktree",
    recommendedBase?: string,
  ) {
    const fixture = getFixture();
    const { devLinkId, devAgentId } = await seedProjectDeveloper(
      null,
      workspace,
      recommendedBase,
    );
    const origin = new URL(baseURL).origin;
    const createdRes = await page.request.post(
      `/api/projects/${fixture.slug}/tasks`,
      {
        headers: { Origin: origin },
        data: {
          title: "DAR-09 direct agent status",
          prompt: "Verify actionable manual/automatic/paused/stale states",
          executionTarget: { kind: "agent", attachmentId: devLinkId },
        },
      },
    );

    expect(createdRes.status(), await createdRes.text()).toBe(201);
    const created = (await createdRes.json()) as {
      taskId: string;
      number: number;
    };

    return { origin, devLinkId, devAgentId, created };
  }

  type AssignedTask = Awaited<ReturnType<typeof seedAssignedTask>>;

  async function qualifyAssignment(
    page: Page,
    { origin, created }: AssignedTask,
  ): Promise<void> {
    const fixture = getFixture();
    const headSha = await git(fixture.repo, "rev-parse", "HEAD");
    const qual1 = await page.request.post(
      `/api/projects/${fixture.slug}/tasks/${created.taskId}/qualification`,
      {
        headers: { Origin: origin },
        data: {
          expectedInputRevision: 1,
          expectedQualificationRevision: null,
          requestKey: randomUUID(),
          qualification: {
            ...qualificationFixture(),
            evidenceRefs: [
              {
                id: "repo",
                kind: "repository",
                reference: `main@${headSha}:README.md`,
              },
            ],
          },
        },
      },
    );

    expect([200, 201], await qual1.text()).toContain(qual1.status());
  }

  async function configureAssignment(
    page: Page,
    { origin, devLinkId, devAgentId }: AssignedTask,
    settings:
      | { taskParticipation: "automatic" }
      | { maxConcurrentRuns: number },
  ) {
    const fixture = getFixture();
    const agentsListRes = await page.request.get(
      `/api/projects/${fixture.slug}/agents`,
    );

    expect(agentsListRes.status(), await agentsListRes.text()).toBe(200);
    const agentsList = (await agentsListRes.json()) as {
      attached: Array<{ linkId: string; review: unknown }>;
    };
    const devAttached = agentsList.attached.find(
      (entry) => entry.linkId === devLinkId,
    );

    expect(devAttached?.review).toBeTruthy();

    const linkRes = await page.request.patch(
      `/api/projects/${fixture.slug}/agents/${encodeURIComponent(devAgentId)}`,
      {
        headers: { Origin: origin },
        data: {
          review: devAttached!.review,
          ...settings,
        },
      },
    );

    expect(linkRes.status(), await linkRes.text()).toBe(200);
    const linkRow = await withE2EDb(
      async (pool) =>
        (
          await pool.query<{ link_revision: number }>(
            "SELECT link_revision FROM agent_project_links WHERE id=$1",
            [devLinkId],
          )
        ).rows[0],
    );

    return linkRow;
  }

  async function armAssignment(
    page: Page,
    assigned: AssignedTask,
    expectedInputRevision: number,
  ) {
    const fixture = getFixture();
    const { origin, devLinkId, created } = assigned;
    const settingsRes = await page.request.patch(
      `/api/projects/${fixture.slug}/settings`,
      {
        headers: { Origin: origin },
        data: {
          taskQueueSettings: {
            edgeDrain: false,
            allowAgentAutoLaunch: true,
            maxInFlightAuto: 2,
          },
        },
      },
    );

    expect(settingsRes.status(), await settingsRes.text()).toBe(200);

    const linkRow = await configureAssignment(page, assigned, {
      taskParticipation: "automatic",
    });
    const headSha = await git(fixture.repo, "rev-parse", "HEAD");

    const automaticQualification = {
      expectedInputRevision,
      expectedQualificationRevision: null,
      requestKey: randomUUID(),
      qualification: {
        ...qualificationFixture(),
        evidenceRefs: [
          {
            id: "repo",
            kind: "repository",
            reference: `main@${headSha}:README.md`,
          },
        ],
      },
      routing: {
        targetKind: "agent",
        attachmentId: devLinkId,
        expectedLinkRevision: Number(linkRow.link_revision),
        enqueue: true,
      },
    };
    const submitQualification = () =>
      page.request.post(
        `/api/projects/${fixture.slug}/tasks/${created.taskId}/qualification`,
        { headers: { Origin: origin }, data: automaticQualification },
      );
    const qual2 = await submitQualification();

    expect([200, 201], await qual2.text()).toContain(qual2.status());

    return { submitQualification, qual2 };
  }

  async function enableAutomaticPlacement(page: Page): Promise<void> {
    const fixture = getFixture();

    await page.goto(`/projects/${fixture.slug}?tab=settings`);
    const settingsPath = `/api/projects/${fixture.slug}/settings/execution-host/v2`;
    const savePlacement = async () => {
      await page.getByRole("button", { name: "Default placement" }).click();
      await page
        .getByRole("option", { name: "Any eligible supervisor" })
        .click();
      const committed = page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          new URL(response.url()).pathname === settingsPath,
      );

      await page.getByRole("button", { name: "Save placement" }).click();

      return committed;
    };
    let placement = await savePlacement();

    if (placement.status() === 409) {
      // The admin inventory suite can enroll an instance host between the GET and PATCH.
      expect(await placement.json()).toMatchObject({
        details: { reason: "settings_revision_mismatch" },
      });
      await page.reload();
      placement = await savePlacement();
    }
    expect(placement.status()).toBe(200);
  }

  async function seedPendingSupervisor(page: Page) {
    const fixture = getFixture();

    await enableAutomaticPlacement(page);
    // A pinned, approved but disconnected host keeps source verification
    // pending without depending on the global supervisor inventory.
    const hostId = randomUUID();
    const label = `Pending source ${fixture.taskKey}`;

    await withE2EDb((pool) =>
      drizzle(pool).transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx.execute(sql`
      INSERT INTO execution_hosts (id,host_key,display_name,kind,transport)
      VALUES (${hostId},${`eh_${hostId.replaceAll("-", "")}`},${label},'outbound','{"kind":"outbound"}')
    `);
        await tx.execute(sql`
      INSERT INTO execution_host_enrollments (host_id,instance_id,store_id)
      VALUES (${hostId},${randomUUID()},${randomUUID()})
    `);
        await tx.execute(sql`
      INSERT INTO execution_host_project_grants
        (host_id,project_id,revision,approved_by_user_id,repository_id,source_revision,binding_digest)
      SELECT ${hostId},id,1,${loadBrowserBase().users.admin.id},id,execution_host_source_revision::text,repeat('a',64)
      FROM projects WHERE id = ${fixture.projectId}
    `);
      }),
    );

    return { hostId, label };
  }

  async function awaitHeld(
    page: Page,
    requestId: string,
    reason: string,
  ): Promise<void> {
    await expect
      .poll(
        async () => {
          const response = await page.request.get(
            `/api/task-launch-intents/${requestId}`,
            {
              headers: {
                Accept: "application/vnd.maister.task-launch.lifecycle.v1+json",
              },
            },
          );

          expect(response.status(), await response.text()).toBe(200);

          return (await response.json()).receipt;
        },
        { timeout: 45_000 },
      )
      .toMatchObject({ requestId, kind: "held", stateVersion: 2, reason });
  }

  async function cancelObserved(
    page: Page,
    region: Locator,
    requestId: string,
    stateVersion: number,
  ): Promise<void> {
    const response = page.waitForResponse(
      (result) =>
        new URL(result.url()).pathname ===
        `/api/task-launch-intents/${requestId}/cancel`,
    );

    await region.getByRole("button", { name: "Cancel launch" }).click();
    const result = await response;

    expect(result.request().postDataJSON()).toEqual({
      expectedStateVersion: stateVersion,
    });
    expect(result.status(), await result.text()).toBe(200);
    await expect(
      region.getByText("Launch cancelled", { exact: true }),
    ).toBeVisible();
  }

  function helperRegion(page: Page): Locator {
    return page.getByRole("region", {
      name: "Launch this agent for the task",
      exact: true,
    });
  }

  async function submitHelper(page: Page) {
    const posted = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith("/launch"),
    );

    await helperRegion(page)
      .getByRole("button", { name: "Launch", exact: true })
      .click();

    return posted;
  }

  async function openHelper(page: Page, agentId: string) {
    await page
      .getByRole("main")
      .getByTestId("task-more-actions")
      .locator("> summary")
      .click();
    await chooseSelectOption(page, /Agent to run/u, { value: agentId });
    const response = page.waitForResponse((result) => {
      const url = new URL(result.url());

      return (
        url.pathname === "/api/task-launch-intents/options" &&
        url.searchParams.get("helper") === "1" &&
        url.searchParams.get("agentId") === agentId
      );
    });

    await page.getByRole("button", { name: "Run agent", exact: true }).click();

    return response;
  }

  async function pendingAssignedHelper(page: Page, baseURL: string) {
    const fixture = getFixture();
    const { created, devAgentId } = await seedAssignedTask(page, baseURL);
    const { hostId } = await seedPendingSupervisor(page);
    const taskPath = `/projects/${fixture.slug}/tasks/${created.number}`;

    await page.goto(taskPath);
    const response = await openHelper(page, devAgentId);

    expect(response.status(), await response.text()).toBe(200);
    const region = helperRegion(page);

    await chooseSelectOption(region, /Supervisor/u, { value: hostId });
    const accepted = page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        new URL(res.url()).pathname.endsWith("/launch"),
    );

    await region.getByRole("button", { name: "Launch", exact: true }).click();
    const result = await accepted;

    expect(result.status(), await result.text()).toBe(202);
    const receipt = taskLaunchV2ReceiptSchema.parse(await result.json());

    expect(receipt.kind).toBe("pendingSource");

    return { created, devAgentId, path: taskPath, receipt, region };
  }

  async function createTask(
    page: Page,
    baseURL: string,
    title: string,
    prompt: string,
  ): Promise<Task> {
    const fixture = getFixture();
    const response = await page.request.post(
      `/api/projects/${fixture.slug}/tasks`,
      {
        headers: { Origin: new URL(baseURL).origin },
        data: { title, prompt, flowId: fixture.flowId },
      },
    );

    expect(response.status()).toBe(201);
    const task = (await response.json()) as Omit<Task, "title">;
    const configured = await page.request.patch(
      `/api/projects/${fixture.slug}/tasks/${task.number}`,
      {
        headers: { Origin: new URL(baseURL).origin },
        data: { runnerId: fixture.runnerId, expectedRevision: 0 },
      },
    );

    expect(configured.status()).toBe(200);

    return { ...task, title };
  }

  async function pendingFlowTaskHelper(page: Page, baseURL: string) {
    const fixture = getFixture();
    const { devAgentId, devLinkId } = await seedProjectDeveloper(null);
    const created = await createTask(
      page,
      baseURL,
      "Helper on a Flow task",
      "Use a pinned helper",
    );
    const { hostId, label } = await seedPendingSupervisor(page);
    const taskPath = `/projects/${fixture.slug}/tasks/${created.number}`;

    await page.goto(taskPath);
    const preview = await openHelper(page, devAgentId);

    expect(preview.status(), await preview.text()).toBe(200);
    await chooseSelectOption(helperRegion(page), /Supervisor/u, {
      value: hostId,
    });
    const posted = await submitHelper(page);

    expect(posted.status(), await posted.text()).toBe(202);
    const receipt = taskLaunchV2ReceiptSchema.parse(await posted.json());
    const placement = { kind: "pinned", executionHostId: hostId } as const;

    expect(receipt).toMatchObject({
      kind: "pendingSource",
      placement,
      stateVersion: 1,
    });

    return {
      devAgentId,
      devLinkId,
      path: taskPath,
      title: created.title,
      previewUrl: preview.url(),
      placement,
      hostLabel: label,
      requestId: receipt.requestId,
      origin: new URL(baseURL).origin,
    };
  }

  type FlowTaskHelper = Awaited<ReturnType<typeof pendingFlowTaskHelper>>;

  async function holdLaunch(
    page: Page,
    helper: Pick<FlowTaskHelper, "path" | "origin" | "requestId">,
  ): Promise<void> {
    for (const queuePaused of [true, false]) {
      const patch = await page.request.patch(`/api${helper.path}`, {
        headers: { Origin: helper.origin },
        data: { queuePaused },
      });

      expect(patch.status(), await patch.text()).toBe(200);
      if (queuePaused) await awaitHeld(page, helper.requestId, "queue_paused");
    }
  }

  async function replaceHeldHelper(
    tab: Page,
    helper: FlowTaskHelper,
  ): Promise<void> {
    const region = helperRegion(tab);

    await region
      .getByRole("button", { name: "Replace launch", exact: true })
      .click();
    const replacement = await submitHelper(tab);

    expect(replacement.request().postDataJSON()).toMatchObject({
      replacement: { requestId: helper.requestId, expectedStateVersion: 2 },
      placement: helper.placement,
    });
    expect(replacement.status(), await replacement.text()).toBe(202);
    const receipt = taskLaunchV2ReceiptSchema.parse(await replacement.json());

    expect(receipt.requestId).not.toBe(helper.requestId);
    expect(receipt).toMatchObject({
      kind: "pendingSource",
      placement: helper.placement,
    });
    await cancelObserved(tab, region, receipt.requestId, 1);
  }

  function launchControl(page: Page, title: string): Locator {
    const card = page
      .getByRole("region", { name: "Task board", exact: true })
      .getByText(title, { exact: true })
      .locator("xpath=ancestor::article");

    return card
      .getByRole("button", {
        name: /^(Launch|Run again|Запустить|Запустить снова)$/,
      })
      .first();
  }

  async function openLaunch(page: Page, title: string): Promise<Locator> {
    await launchControl(page, title).click();
    const dialog = page.getByTestId("task-launch-dialog");

    await expect(dialog).toBeVisible();

    return dialog;
  }

  async function selectPullRequestStrategy(dialog: Locator): Promise<void> {
    await dialog
      .getByTestId("launch-advanced-options")
      .locator("> summary")
      .click();
    await chooseSelectOption(dialog, /Strategy|Стратегия/u, {
      value: "pull_request",
    });
    await dialog
      .getByRole("button", { name: /^(Advanced|Подробнее) ▾$/u })
      .click();
  }

  async function selectManualPrWithAutomaticPromotion(
    dialog: Locator,
  ): Promise<void> {
    await selectPullRequestStrategy(dialog);
    await chooseSelectOption(dialog, /Promotion|Промоушен/u, {
      value: "auto_on_ready",
    });
  }

  async function chooseLaunchOption(
    page: Page,
    dialog: Locator,
    label: RegExp,
    option: RegExp,
  ): Promise<void> {
    await dialog.getByRole("button", { name: label }).first().click();
    await page.getByRole("option", { name: option }).click();
  }

  async function editPrompt(
    page: Page,
    baseURL: string,
    task: Task,
    prompt: string,
  ): Promise<void> {
    const fixture = getFixture();
    const response = await page.request.get(
      `/api/runs/launch-options?taskId=${task.taskId}`,
    );

    expect(response.status()).toBe(200);
    const preview = (await response.json()) as { task: { revision: number } };
    const edited = await page.request.patch(
      `/api/projects/${fixture.slug}/tasks/${task.number}`,
      {
        headers: { Origin: new URL(baseURL).origin },
        data: { prompt, expectedRevision: preview.task.revision },
      },
    );

    expect(edited.status()).toBe(200);
  }

  async function startQualifier(
    page: Page,
    task: Task,
    baseURL: string,
    runnerId?: string,
  ): Promise<string> {
    const fixture = getFixture();
    const response = await page.request.post(
      `/api/projects/${fixture.slug}/agents/${encodeURIComponent(fixture.qualifierId)}/launch`,
      {
        // DB waits between launches can outlive an idle socket. Never replay a launch.
        headers: { Origin: new URL(baseURL).origin, Connection: "close" },
        data: { taskId: task.taskId, ...(runnerId ? { runnerId } : {}) },
      },
    );

    expect(response.status()).toBe(202);
    const { runId } = (await response.json()) as { runId: string };

    return runId;
  }

  async function completeQualifier(
    page: Page,
    task: Task,
    baseURL: string,
  ): Promise<void> {
    const runId = await startQualifier(page, task, baseURL);

    await expect
      .poll(
        () =>
          withE2EDb(
            async (pool) =>
              (
                await pool.query(
                  "SELECT count(*)::int n FROM task_qualifications WHERE author_run_id=$1 AND publication_state='candidate'",
                  [runId],
                )
              ).rows[0].n,
          ),
        { timeout: 20_000 },
      )
      .toBe(1);
    await writeFile(
      `${STUB_SESSIONS_DIR}/${runId}.qualification-release`,
      "release",
    );
    await expect
      .poll(
        () =>
          withE2EDb(
            async (pool) =>
              (await pool.query("SELECT status FROM runs WHERE id=$1", [runId]))
                .rows[0].status,
          ),
        { timeout: 20_000 },
      )
      .toBe("Done");
  }

  async function launchRows(taskId: string): Promise<
    Array<{
      id: string;
      basis: string;
      state: string;
      reason: string | null;
      run_id: string | null;
    }>
  > {
    return withE2EDb(
      async (pool) =>
        (
          await pool.query<{
            id: string;
            basis: string;
            state: string;
            reason: string | null;
            run_id: string | null;
          }>(
            "SELECT id,basis->>'kind' AS basis,state,reason,run_id FROM task_launch_intents WHERE task_id=$1 ORDER BY accepted_at",
            [taskId],
          )
        ).rows,
    );
  }

  async function tickScheduler(
    page: Page,
    kind: "auto_promote",
  ): Promise<void> {
    const tick = await page.request.post(`/api/cron/tick?jobKind=${kind}`, {
      headers: {
        Authorization: `Bearer ${process.env.MAISTER_CRON_TOKEN ?? "e2e-cron-token-change-me"}`,
      },
    });

    expect(tick.ok(), await tick.text()).toBe(true);
  }

  async function schedulerJob(
    page: Page,
    kind: "auto_promote",
  ): Promise<void> {
    const due = await page.request.patch(
      `/api/admin/scheduler-jobs/${kind}.default`,
      { data: { nextRunAt: new Date(0).toISOString(), enabled: true } },
    );

    expect(due.status(), await due.text()).toBe(200);
    await tickScheduler(page, kind);
  }

  return {
    assignedSurfaces,
    qualifyAssignment,
    configureAssignment,
    armAssignment,
    seedPendingSupervisor,
    awaitHeld,
    cancelObserved,
    helperRegion,
    submitHelper,
    pendingAssignedHelper,
    pendingFlowTaskHelper,
    holdLaunch,
    replaceHeldHelper,
    openHelper,
    enableAutomaticPlacement,
    seedProjectDeveloper,
    seedAssignedTask,
    launchControl,
    openLaunch,
    selectPullRequestStrategy,
    selectManualPrWithAutomaticPromotion,
    chooseLaunchOption,
    createTask,
    editPrompt,
    startQualifier,
    completeQualifier,
    launchRows,
    schedulerJob,
    tickScheduler,
  };
}
