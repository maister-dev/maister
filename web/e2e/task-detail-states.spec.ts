// D10 task page (P-3, P-4, T-5 popover, S2 source chip). The state → action
// matrix is owned by lib/tasks/__tests__/task-next-action.test.ts; this spec
// samples one state per region and proves the on-demand/keyboard behavior.
import { randomUUID } from "node:crypto";

import { test, expect } from "@playwright/test";

import { seedDefaultRunSession, withE2EDb } from "./_seed/db";
import { loadReviewBoard } from "./_seed/fixtures";
import { chooseSelectOption } from "./_seed/select-field";

type Seeded = { number: number; runId: string; completedAt: string | null };

test("C3 applies Run filters and aligns rows with an out-of-range page", async ({
  page,
}) => {
  await page.goto("/runs?page=999");
  const main = page.getByRole("main");
  const table = main.getByRole("table");

  await expect(table.locator("tbody a").first()).toBeVisible();
  await expect(main.getByRole("button", { name: "Clear filters" })).toHaveCount(
    0,
  );
  await chooseSelectOption(main, "State", "Done");
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.get("status") === "Done" &&
      !url.searchParams.has("page"),
  );
  await expect(table.getByText("Done", { exact: true }).first()).toBeVisible();
  await main.locator('input[name="from"]').fill("2099-01-01");
  await expect(
    table.getByText("No runs match the current filters."),
  ).toBeVisible();
  await main.getByRole("button", { name: "Clear filters" }).click();
  await expect(page).toHaveURL(
    (url) => url.pathname === "/runs" && url.search === "",
  );
});

async function seedTask(status: "Backlog" | "Done"): Promise<Seeded> {
  const fx = loadReviewBoard();
  const suffix = randomUUID().slice(0, 8);
  const taskId = `task-d10-${suffix}`;
  const runId = `run-d10-${suffix}`;

  return withE2EDb(async (pool) => {
    const inserted = await pool.query<{ number: number }>(
      `WITH alloc AS (
         UPDATE projects SET next_task_number = next_task_number + 1
         WHERE id = $2 RETURNING next_task_number - 1 AS n
       )
       INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage, attempt_number)
       SELECT $1, $2, alloc.n, $3, $4, $5, $6, 'Backlog', 1 FROM alloc
       RETURNING number`,
      [
        taskId,
        fx.projectId,
        `D10 ${status} ${suffix}`,
        Array.from({ length: 12 }, (_, i) => `Statement line ${i + 1}`).join(
          "\n",
        ),
        fx.flowId,
        status,
      ],
    );
    const task = inserted.rows[0];

    if (!task) throw new Error("No task allocated for the review board");
    const { number } = task;

    if (status === "Backlog") return { number, runId, completedAt: null };

    await pool.query(
      `INSERT INTO runs (id, run_kind, task_id, project_id, flow_id, status, flow_version, flow_revision,
         started_at, ended_at, delivery_policy_snapshot)
       VALUES ($1, 'flow', $2, $3, $4, 'Done', 'v1', 'rev-1', now() - interval '40 minutes', now() - interval '4 minutes',
         '{"strategy":"pull_request","push":"on_success","trigger":"manual","targetBranch":"main"}'::jsonb)`,
      [runId, taskId, fx.projectId, fx.flowId],
    );
    await seedDefaultRunSession(pool, {
      runId,
      runnerId: fx.runnerId,
      runnerResolutionTier: "project",
      capabilityAgent: "claude",
      runnerSnapshot: { model: "claude-sonnet-4-6" },
    });
    await pool.query(
      `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path,
         promotion_mode, promotion_state, pr_number, pr_url, pr_state)
       VALUES ($1, $2, $3, $4, $5, '/tmp/d10', 'pull_request', 'done', 7, 'https://github.com/acme/app/pull/7', 'merged')`,
      [
        `ws-${runId}`,
        runId,
        fx.projectId,
        `maister/d10-${suffix}`,
        `/tmp/d10-${suffix}`,
      ],
    );
    await pool.query(
      `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at, ended_at)
       VALUES ($1, $2, 'code', 'ai_coding', 1, 'succeeded', now() - interval '35 minutes', now() - interval '5 minutes')`,
      [`na-${runId}`, runId],
    );
    for (let i = 0; i < 3; i += 1) {
      await pool.query(
        `INSERT INTO task_activity (id, task_id, project_id, actor_type, event_kind, payload, created_at)
         VALUES ($1, $2, $3, 'system', 'run_launched', $4::jsonb, now() - interval '50 minutes' + ($5 || ' seconds')::interval)`,
        [
          `act-${runId}-${i}`,
          taskId,
          fx.projectId,
          JSON.stringify({ attemptNumber: i + 1 }),
          String(i),
        ],
      );
    }
    const completion = await pool.query<{ created_at: Date }>(
      `INSERT INTO task_activity (id, task_id, project_id, actor_type, event_kind, payload)
       VALUES ($1, $2, $3, 'system', 'task_completed', $4::jsonb)
       RETURNING created_at`,
      [
        `act-${runId}-done`,
        taskId,
        fx.projectId,
        JSON.stringify({ runId, cause: "pr_merged", prNumber: 7 }),
      ],
    );

    await pool.query(
      `INSERT INTO task_external_sources (id, project_id, task_id, source_kind, source_instance, scope_key,
         external_id, external_key, origin, created_by_actor_type)
       VALUES ($1, $2, $3, 'github', 'github.com', 'acme/app', $4, '#7', 'import', 'system')`,
      [`src-${runId}`, fx.projectId, taskId, `I_${suffix}`],
    );

    return {
      number,
      runId,
      completedAt: completion.rows[0].created_at.toISOString(),
    };
  });
}

test.describe("task detail around state and result (D10)", () => {
  test("P-3: a Done task leads with its result, keeps a relaunch under More and loads graph and diff on demand", async ({
    page,
  }) => {
    const fx = loadReviewBoard();
    const seeded = await seedTask("Done");

    await page.goto(`/projects/${fx.projectSlug}/tasks/${seeded.number}`);

    const main = page.getByRole("main");

    const result = main.getByTestId("task-result-card");

    await expect(result).toContainText("Resolving run");
    await expect(result.getByRole("link", { name: "#7" })).toHaveAttribute(
      "href",
      "https://github.com/acme/app/pull/7",
    );
    await expect(main.getByTestId("task-primary-action")).toContainText(
      "View result",
    );
    // S2: a binding without a URL renders as text, never a link.
    await expect(main.getByTestId("task-source-chip")).toHaveText("GitHub #7");
    await expect(main.locator('a[data-testid="task-source-chip"]')).toHaveCount(
      0,
    );
    // One relaunch entry, behind More.
    await main.getByTestId("task-more-actions").locator("> summary").click();
    await expect(
      main.getByRole("button", { name: /Start a new attempt/i }),
    ).toHaveCount(1);
    // A Done statement opens collapsed.
    await expect(main.getByTestId("task-statement")).not.toHaveAttribute(
      "open",
      "",
    );
    // The diff mounts only once opened.
    await expect(main.getByTestId("task-run-diff")).toHaveCount(0);
    await main.getByTestId("task-run-diff-toggle").click();
    await expect(main.getByTestId("task-run-diff")).toBeVisible();
  });

  test("P-3: a launchable Backlog task offers Launch first and triage under More", async ({
    page,
  }) => {
    const fx = loadReviewBoard();
    const seeded = await seedTask("Backlog");

    await page.goto(`/projects/${fx.projectSlug}/tasks/${seeded.number}`);

    const main = page.getByRole("main");

    await expect(
      main
        .getByTestId("task-primary-action")
        .getByRole("button", { name: /Launch/ }),
    ).toBeVisible();
    await main.getByTestId("task-more-actions").locator("> summary").click();
    await expect(
      main.getByRole("button", { name: "Send to triage" }),
    ).toBeVisible();
  });

  test("P-4: repetitive system events collapse into one row that keeps every entry", async ({
    page,
  }) => {
    const fx = loadReviewBoard();
    const seeded = await seedTask("Done");

    await page.goto(`/projects/${fx.projectSlug}/tasks/${seeded.number}`);

    const main = page.getByRole("main");

    const group = main.locator('[data-timeline-group="run_launched"]');

    await expect(group).toHaveCount(1);
    await expect(group).toContainText("×3");
    await group.locator("summary").click();
    for (const attempt of [1, 2, 3]) {
      await expect(group).toContainText(`launched run attempt ${attempt}`);
    }
  });

  test("T-5: the execution breakdown opens from the keyboard and closes on Escape", async ({
    page,
  }) => {
    const fx = loadReviewBoard();
    const seeded = await seedTask("Done");

    await page.goto(`/projects/${fx.projectSlug}/tasks/${seeded.number}`);

    const main = page.getByRole("main");

    const opener = main.getByTestId(
      `task-run-timing-${seeded.runId}-breakdown-open`,
    );

    const breakdown = page.getByTestId(
      `task-run-timing-${seeded.runId}-breakdown`,
    );

    // Exercise the hydrated control before sending a keyboard event.
    await opener.click();
    await expect(breakdown).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(breakdown).toBeHidden();
    await expect(opener).toBeFocused();

    await opener.press("Enter");
    await expect(breakdown).toContainText("Execution");
    await page.keyboard.press("Escape");
    await expect(breakdown).toHaveCount(0);
    await expect(opener).toBeFocused();
    // Tap (pointer) opens it as well.
    await opener.click();
    await expect(breakdown).toBeVisible();
  });
});

test.describe("T14 viewport, locale and theme (P-5)", () => {
  const timezoneId = "America/Los_Angeles";

  test.use({ hasTouch: true, timezoneId });

  const sizes = [
    { width: 1366, height: 768 },
    { width: 1440, height: 1000 },
    { width: 390, height: 844 },
  ];
  const resultLabel = { en: "View result", ru: "Посмотреть результат" };

  for (const viewport of sizes) {
    for (const locale of ["en", "ru"] as const) {
      for (const theme of ["light", "dark"] as const) {
        test(`${viewport.width}×${viewport.height}, ${locale}, ${theme}`, async ({
          page,
          baseURL,
        }) => {
          if (!baseURL) throw new Error("T14 requires the Playwright base URL");
          const fx = loadReviewBoard();
          const seeded = await seedTask("Done");

          await page.setViewportSize(viewport);
          await page.context().addCookies([
            { name: "NEXT_LOCALE", value: locale, url: baseURL },
            { name: "theme", value: theme, url: baseURL },
          ]);

          const main = page.getByRole("main");
          const root = page.locator("html");
          const instant = main.locator(
            `time[datetime="${seeded.completedAt}"]`,
          );
          const taskHref = `/projects/${fx.projectSlug}/tasks/${seeded.number}`;
          const runsHref = `/runs?project=${fx.projectSlug}`;

          await page.goto(taskHref);
          await expect(root).toHaveAttribute("lang", locale);
          await expect(root).toContainClass(theme);
          await expect(main.getByTestId("task-primary-action")).toContainText(
            resultLabel[locale],
          );
          await expect(instant).toHaveAttribute(
            "title",
            /\(America\/Los_Angeles\)$/,
          );
          const title = await instant.getAttribute("title");
          const taskTiming = main.getByTestId(
            `task-run-timing-${seeded.runId}`,
          );
          const duration = await taskTiming
            .locator("xpath=../preceding-sibling::td[1]")
            .innerText();
          const execution = await taskTiming
            .getByTestId(`task-run-timing-${seeded.runId}-execution`)
            .innerText();
          const tokenCell = taskTiming.locator(
            "xpath=../following-sibling::td[1]",
          );

          await expect(tokenCell).toHaveText("—");
          await expect(tokenCell).toHaveCSS("text-align", "right");
          await expect(tokenCell).toHaveCSS(
            "font-variant-numeric",
            "tabular-nums",
          );
          const opener = taskTiming.getByRole("button");

          if (viewport.width === 390) await opener.tap();
          else await opener.press("Enter");
          const breakdown = page.getByTestId(
            `task-run-timing-${seeded.runId}-breakdown`,
          );

          await expect(breakdown).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(breakdown).toBeHidden();

          // Parallel tasks can finish in the same millisecond.
          const runsTiming = main.getByTestId(`runs-timing-${seeded.runId}`);
          const runInstant = main
            .getByRole("row")
            .filter({
              has: page.getByTestId(`runs-timing-${seeded.runId}`),
            })
            .locator(`time[datetime="${seeded.completedAt}"]`);

          for (const route of [taskHref, "/", "/activity", runsHref]) {
            await page.goto(route);
            const timestamp =
              route === "/" || route === "/activity"
                ? main
                    .getByTestId("activity-row")
                    .filter({ has: page.locator(`a[href="${taskHref}"]`) })
                    .locator(`time[datetime="${seeded.completedAt}"]`)
                : route === runsHref
                  ? runInstant
                  : instant;

            await expect(timestamp, route).toHaveAttribute("title", title!);
            await expect
              .poll(
                () =>
                  page.evaluate(
                    () =>
                      document.documentElement.scrollWidth -
                      document.documentElement.clientWidth,
                  ),
                { message: route + " document overflow" },
              )
              .toBeLessThanOrEqual(1);
          }

          await expect(
            runsTiming.locator("xpath=../preceding-sibling::td[1]"),
          ).toHaveText(duration);
          await expect(
            runsTiming.getByTestId(`runs-timing-${seeded.runId}-execution`),
          ).toHaveText(execution);

          if (viewport.width === 1366 && locale === "en" && theme === "light") {
            await page
              .getByRole("button", { name: "Switch language to RU" })
              .click();
            // Changing locale renders the entire authenticated layout again.
            await expect(root).toHaveAttribute("lang", "ru", {
              timeout: 15_000,
            });
            await expect(runInstant).toHaveAttribute("title", /[а-я]/iu);
          }
        });
      }
    }
  }
});

test.describe("ADR-255 P7 contextual non-code report review & acceptance (E2E-DAD-10)", () => {
  test("E2E-DAD-10: renders retained non-code report after workspace cleanup, requires exact acceptance, and closes task via Accept result", async ({
    page,
  }) => {
    const fx = loadReviewBoard();
    const suffix = randomUUID().slice(0, 8);
    const taskId = `task-dad10-${suffix}`;
    const runId = `run-dad10-${suffix}`;
    const intentId = `intent-dad10-${suffix}`;
    const agentId = `team-dad10-${suffix}:designer`;
    const linkId = `link-dad10-${suffix}`;
    const artifactId = `artifact-dad10-${suffix}`;
    const reportSummary = `Architecture specification ready (${suffix})`;
    const reportWork = `Documented API contracts and rollout checklist (${suffix})`;

    const { AGENT_TASK_CONTRACT_SHA256, buildAgentTaskContract } = await import(
      "../lib/run-results/agent-task-schema"
    );
    const contract = buildAgentTaskContract();
    const baseCommit = "a".repeat(40);
    const defSha = "b".repeat(64);
    const { createHash } = await import("node:crypto");
    const digest = createHash("sha256").update(runId).digest("hex");

    const seeded = await withE2EDb(async (pool) => {
      const userRes = await pool.query<{ id: string }>(
        `SELECT id FROM users ORDER BY created_at ASC LIMIT 1`,
      );
      const userId = userRes.rows[0]?.id;

      if (!userId) throw new Error("No seeded user found for E2E-DAD-10");

      await pool.query(
        `INSERT INTO agents (id, package_name, version_label, origin, name, description, workspace, kind, mode, triggers, risk_tier, source_path, enabled)
         VALUES ($1, $2, 'v1.0.0', 'git', 'Spec Designer', 'Produces specifications', 'repo_read', 'code_delivery', 'session', '["manual"]'::jsonb, 'read_only', '/tmp/designer.md', true)`,
        [agentId, `team-dad10-${suffix}`],
      );
      await pool.query(
        `INSERT INTO agent_project_links (id, project_id, agent_id, enabled, task_participation, link_revision)
         VALUES ($1, $2, $3, true, 'manual', 1)`,
        [linkId, fx.projectId, agentId],
      );

      const inserted = await pool.query<{ number: number }>(
        `WITH alloc AS (
           UPDATE projects SET next_task_number = next_task_number + 1
           WHERE id = $2 RETURNING next_task_number - 1 AS n
         )
         INSERT INTO tasks (id, project_id, number, title, prompt, status, stage, attempt_number, revision, assigned_agent_link_id, target_revision, target_source, qualification_input_revision)
         SELECT $1, $2, alloc.n, $3, 'Write a bounded specification report', 'InFlight', 'InFlight', 1, 2, $4, 3, 'explicit', 1 FROM alloc
         RETURNING number`,
        [taskId, fx.projectId, `DAD10 Non-code spec ${suffix}`, linkId],
      );
      const number = inserted.rows[0]?.number;

      if (!number) throw new Error("Failed to allocate E2E-DAD-10 task");

      const witness = {
        version: 1,
        role: "primary",
        targetKind: "agent",
        flowId: null,
        attachmentId: linkId,
        targetRevision: 3,
        inputRevision: 1,
        attachmentDigest: digest,
        resultContractSha256: AGENT_TASK_CONTRACT_SHA256,
        predecessorRunId: null,
      };
      const deliverySnapshot = {
        strategy: "merge",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
        deliveryObligation: "non_code_report",
      };
      const inputSnapshot = {
        version: 2,
        projectId: fx.projectId,
        taskId,
        number,
        title: `DAD10 Non-code spec ${suffix}`,
        prompt: "Write a bounded specification report",
        statementRevision: null,
        sourceVersion: null,
        target: "main",
        deliveryTarget: "main",
        clarifications: [],
      };
      const settingsSnapshot = {
        version: 2,
        kind: "agent",
        flowId: null,
        flowRefId: null,
        flowRevisionId: null,
        packageInstallId: "pkg-1",
        agentId,
        definitionSha256: defSha,
        workspace: "repo_read",
        baseBranch: "main",
        baseCommit,
        targetBranch: "main",
        promotionMode: "local_merge",
        capabilityResolutionDigest: digest,
        resolvedCapabilitySet: null,
        taskSettingsDigest: digest,
        resolutionToken: digest,
        sessions: [
          {
            sessionName: "default",
            runnerId: fx.runnerId,
            runnerSnapshot: {
              id: fx.runnerId,
              adapter: "claude",
              capabilityAgent: "claude",
              model: "sonnet",
            },
            runnerConfigDigest: digest,
          },
        ],
        autoPromote: false,
        executionPolicy: { preset: "supervised" },
        deliveryPolicy: deliverySnapshot,
      };
      const prepIdentity = {
        version: 2,
        kind: "agent",
        runId,
        taskAttemptNumber: 1,
        workspace: "repo_read",
        branch: null,
        parentRepoPath: `/tmp/dad10-${suffix}`,
        worktreePath: `/tmp/dad10-${suffix}/${runId}`,
        runtimePath: `/tmp/dad10-${suffix}/rt-${runId}`,
        resourceId: digest,
        incarnationId: randomUUID(),
        baseCommit,
        inputDigest: digest,
        settingsDigest: digest,
      };

      await pool.query("BEGIN");
      try {
        await pool.query(
          `SELECT set_config('maister.task_launch_writer', 'v3', true)`,
        );
        await pool.query(
          `SELECT set_config('maister.direct_task_assignment_writer', 'v1', true)`,
        );
        await pool.query(
          `INSERT INTO task_launch_intents (
             id, schema_version, project_id, task_id, task_revision, input_revision,
             principal_kind, principal_id, actor_user_id, launch_source, operation,
             request_key, payload_digest, input_digest, settings_digest,
             input_snapshot, settings_snapshot, basis, execution_witness,
             reservation_lane, state, due_at
           ) VALUES (
             $1, 1, $2, $3, 2, 1,
             'session_user', $4, $4, 'web', 'launch',
             $5, $6, $6, $6,
             $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb,
             'ordinary', 'queued', clock_timestamp()
           )`,
          [
            intentId,
            fx.projectId,
            taskId,
            userId,
            `rk-${runId}`,
            digest,
            JSON.stringify(inputSnapshot),
            JSON.stringify(settingsSnapshot),
            JSON.stringify({ kind: "manual", userId }),
            JSON.stringify(witness),
          ],
        );
        await pool.query(
          `UPDATE task_launch_intents
             SET state = 'preparing',
                 state_version = 2,
                 lease_token = 'lease-1',
                 lease_expires_at = clock_timestamp() + interval '50 seconds',
                 preparation_identity = $2::jsonb,
                 preparation_phase = 'reserved'
           WHERE id = $1`,
          [intentId, JSON.stringify(prepIdentity)],
        );
        await pool.query(
          `INSERT INTO runs (
             id, run_kind, agent_kind, project_id, task_id, agent_id, source_agent_id,
             status, flow_version, flow_revision, agent_workspace,
             task_launch_intent_id, task_admission_snapshot,
             execution_role, primary_attempt_number, execution_witness,
             execution_policy, delivery_policy_snapshot, result_contract,
             launched_at, activity_sort_at, activity_timestamp_provenance,
             agent_activity_snapshot, started_at, ended_at
           ) VALUES (
             $1, 'agent', 'code_delivery', $2, $3, $4, $4,
             'Pending', 'agent', 'manual', 'repo_read',
             $5, $6::jsonb,
             'primary', 1, $7::jsonb,
             '{"preset":"supervised"}'::jsonb, $8::jsonb, $9::jsonb,
             now(), now(), 'launch',
             $10::jsonb, now() - interval '5 minutes', now() - interval '1 minute'
           )`,
          [
            runId,
            fx.projectId,
            taskId,
            agentId,
            intentId,
            JSON.stringify({
              version: 2,
              policyVersion: 2,
              mode: "manual",
              basis: "manual",
              intentId,
              inputRevision: 1,
              qualificationId: null,
              qualificationRevision: null,
              evidenceTarget: "main",
              evidenceSha: baseCommit,
              parent: null,
            }),
            JSON.stringify(witness),
            JSON.stringify(deliverySnapshot),
            JSON.stringify(contract),
            JSON.stringify({
              version: 1,
              agentId,
              definitionSha256: defSha,
              packageInstallId: "pkg-1",
              packageName: `team-dad10-${suffix}`,
              versionLabel: "v1.0.0",
            }),
          ],
        );
        await pool.query(
          `UPDATE task_launch_intents
             SET state = 'run_bound',
                 state_version = 3,
                 run_id = $2,
                 original_run_id = $2,
                 lease_token = NULL,
                 lease_expires_at = NULL,
                 preparation_phase = 'run_bound'
           WHERE id = $1`,
          [intentId, runId],
        );
        await pool.query(`UPDATE runs SET status = 'Done' WHERE id = $1`, [
          runId,
        ]);
        await pool.query("COMMIT");
      } catch (err) {
        await pool.query("ROLLBACK");
        throw err;
      }

      // Intentionally ZERO rows in workspaces — proves retained report works
      // without a workspace and after workspace cleanup!
      const reportValue = {
        schemaVersion: 1,
        outcome: "complete",
        summary: reportSummary,
        work: { summary: reportWork, changedPaths: [] },
        verification: { reportedChecks: [] },
        limitations: [],
      };

      await pool.query(
        `INSERT INTO run_results (
           id, run_id, revision, validity, schema_ref, schema_sha256,
           schema_version, producer_kind, producer_ref, value, value_bytes,
           engine_version
         ) VALUES (
           $1, $2, 1, 'valid', $3, $4, 1, 'agent_session', $5, $6::jsonb, $7, '3.19.0'
         )`,
        [
          randomUUID(),
          runId,
          contract.schemaRef,
          AGENT_TASK_CONTRACT_SHA256,
          agentId,
          JSON.stringify(reportValue),
          Buffer.byteLength(JSON.stringify(reportValue), "utf8"),
        ],
      );
      await pool.query(
        `INSERT INTO artifact_instances (
           id, run_id, artifact_def_id, kind, producer, locator, required_for, validity
         ) VALUES (
           $1, $2, 'spec-report', 'report', 'agent', '{"kind":"inline","text":"# Spec"}'::jsonb, '{}', 'current'
         )`,
        [artifactId, runId],
      );

      return { number };
    });

    await page.goto(`/projects/${fx.projectSlug}/tasks/${seeded.number}`);
    const main = page.getByRole("main");

    // 1. Retained report review card is visible even with zero workspace rows.
    const reviewCard = main.getByTestId("task-non-code-report-card");

    await expect(reviewCard).toBeVisible();
    await expect(reviewCard).toContainText(reportSummary);
    await expect(reviewCard).toContainText(reportWork);
    await expect(reviewCard).toContainText("Revision 1");

    // 2. Completing without nonCodeAcceptance via API is refused cleanly.
    const rawAttempt = await page.request.post(
      `/api/projects/${fx.projectSlug}/tasks/${seeded.number}/complete`,
      { data: { expectedRevision: 2 } },
    );

    expect(rawAttempt.status()).toBe(409);
    const rawBody = await rawAttempt.json();

    expect(rawBody.details?.reason).toBe("non_code_acceptance_required");

    // 3. Clicking contextual Accept result closes the task and keeps retained report visible.
    const acceptButton = reviewCard.getByRole("button", {
      name: "Accept result",
    });

    await expect(acceptButton).toBeVisible();
    await acceptButton.click();

    const resultCard = main.getByTestId("task-result-card");

    await expect(resultCard).toBeVisible({ timeout: 15_000 });
    await expect(resultCard).toContainText(reportSummary);
    await expect(resultCard).toContainText("Accepted");
    await expect(
      resultCard.locator(`a[href="/runs/${runId}?tab=changes"]`),
    ).toHaveCount(0);

    // 4. Verify atomic audit row in task_activity.
    const audit = await withE2EDb(async (pool) => {
      const res = await pool.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM task_activity WHERE task_id = $1 AND event_kind = 'task_completed'`,
        [taskId],
      );

      return res.rows;
    });

    expect(audit).toHaveLength(1);
    expect(audit[0]?.payload).toMatchObject({
      runId,
      cause: "non_code_acceptance",
      decision: "accepted",
      targetRevision: 3,
      resultRevision: 1,
      artifactVersion: artifactId,
    });
  });
});

test.describe("ADR-255 P8 return for corrections & linked attempt history (E2E-DAC-10)", () => {
  test("E2E-DAC-10: previews and submits Return for corrections from Task Result, reopens task, projects linked history/REST lineage, and blocks helper triggers", async ({
    page,
    request,
  }) => {
    const fx = loadReviewBoard();
    const suffix = randomUUID().slice(0, 8);
    const taskId = randomUUID();
    const predRunId = randomUUID();
    const predIntentId = randomUUID();
    const linkedRunId = randomUUID();
    const pkgInstallId = randomUUID();
    const pkgName = `team-dac10-${suffix}`;
    const agentId = `${pkgName}:designer`;
    const linkId = randomUUID();
    const commentId = randomUUID();
    const commentBody = `Clarify retry backoff window in section 2 (${suffix})`;

    const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const { createHash } = await import("node:crypto");
    const { AGENT_TASK_CONTRACT_SHA256, buildAgentTaskContract } = await import(
      "../lib/run-results/agent-task-schema"
    );
    const contract = buildAgentTaskContract();

    const pkgDir = await mkdtemp(path.join(tmpdir(), `dac10-pkg-${suffix}-`));

    try {
      const agentDir = path.join(pkgDir, "maister-agents");

      await mkdir(agentDir, { recursive: true });
      const agentSourcePath = path.join(agentDir, "designer.md");
      const agentMarkdown = [
        "---",
        "name: Spec Designer",
        "description: Produces bounded specifications",
        "workspace: none",
        "kind: code_delivery",
        "mode: session",
        "triggers: [manual]",
        "risk_tier: read_only",
        "---",
        "Write clear specifications.",
        "",
      ].join("\n");

      await writeFile(agentSourcePath, agentMarkdown, "utf8");
      const defSha = createHash("sha256").update(agentMarkdown).digest("hex");
      const digest = createHash("sha256").update(predRunId).digest("hex");
      const { generateToken } = await import("../lib/tokens/secret");
      const mintedToken = generateToken();
      const rawToken = mintedToken.secret;
      const tokenHash = mintedToken.hash;
      const tokenPrefix = mintedToken.prefix;

      const seeded = await withE2EDb(async (pool) => {
        const userRes = await pool.query<{ id: string }>(
          `SELECT id FROM users WHERE role = 'admin' AND account_status = 'active' AND must_change_password = false ORDER BY created_at ASC LIMIT 1`,
        );
        const userId = userRes.rows[0]?.id;

        if (!userId) throw new Error("No seeded user found for E2E-DAC-10");

        const runnerId = fx.runnerId;

        await pool.query(
          `INSERT INTO package_installs (id, source_url, name, version_label, resolved_revision, manifest, manifest_digest, installed_path, package_status, trust_status)
           VALUES ($1, $2, $3, 'v1.0.0', $4, $5::jsonb, $6, $7, 'Installed', 'trusted')`,
          [
            pkgInstallId,
            `file://${pkgDir}`,
            pkgName,
            "c".repeat(40),
            JSON.stringify({ schemaVersion: 1, name: pkgName }),
            "d".repeat(64),
            pkgDir,
          ],
        );
        await pool.query(
          `INSERT INTO project_package_attachments (id, project_id, package_install_id, package_name)
           VALUES ($1, $2, $3, $4)`,
          [randomUUID(), fx.projectId, pkgInstallId, pkgName],
        );
        await pool.query(
          `INSERT INTO agents (id, package_name, version_label, origin, name, description, workspace, kind, mode, triggers, risk_tier, source_path, enabled)
           VALUES ($1, $2, 'v1.0.0', 'git', 'Spec Designer', 'Produces bounded specifications', 'none', 'code_delivery', 'session', '["manual"]'::jsonb, 'read_only', $3, true)`,
          [agentId, pkgName, agentSourcePath],
        );
        await pool.query(
          `INSERT INTO agent_project_links (id, project_id, agent_id, enabled, task_participation, link_revision, runner_override_id)
           VALUES ($1, $2, $3, true, 'manual', 1, $4)`,
          [linkId, fx.projectId, agentId, runnerId],
        );

        const inserted = await pool.query<{ number: number }>(
          `WITH alloc AS (
             UPDATE projects SET next_task_number = next_task_number + 1
             WHERE id = $2 RETURNING next_task_number - 1 AS n
           )
           INSERT INTO tasks (id, project_id, number, title, prompt, status, stage, attempt_number, revision, assigned_agent_link_id, target_revision, target_source, qualification_input_revision)
           SELECT $1, $2, alloc.n, $3, 'Draft the service specification', 'Done', 'Done', 1, 4, $4, 2, 'explicit', 1 FROM alloc
           RETURNING number`,
          [taskId, fx.projectId, `DAC10 Returnable spec ${suffix}`, linkId],
        );
        const number = inserted.rows[0]?.number;

        if (!number) throw new Error("Failed to allocate E2E-DAC-10 task");

        const witness = {
          version: 1,
          role: "primary",
          targetKind: "agent",
          flowId: null,
          attachmentId: linkId,
          targetRevision: 2,
          inputRevision: 1,
          attachmentDigest: digest,
          resultContractSha256: AGENT_TASK_CONTRACT_SHA256,
          predecessorRunId: null,
        };
        const deliverySnapshot = {
          strategy: "merge",
          push: "never",
          trigger: "manual",
          targetBranch: "main",
          deliveryObligation: "non_code_report",
        };
        const inputSnapshot = {
          version: 2,
          projectId: fx.projectId,
          taskId,
          number,
          title: `DAC10 Returnable spec ${suffix}`,
          prompt: "Draft the service specification",
          statementRevision: null,
          sourceVersion: null,
          target: "main",
          deliveryTarget: "main",
          clarifications: [],
        };
        const settingsSnapshot = {
          version: 2,
          kind: "agent",
          flowId: null,
          flowRefId: null,
          flowRevisionId: null,
          packageInstallId: pkgInstallId,
          agentId,
          definitionSha256: defSha,
          workspace: "none",
          baseBranch: "main",
          baseCommit: null,
          targetBranch: "main",
          promotionMode: "local_merge",
          capabilityResolutionDigest: digest,
          resolvedCapabilitySet: null,
          taskSettingsDigest: digest,
          resolutionToken: digest,
          sessions: [
            {
              sessionName: "default",
              runnerId,
              runnerSnapshot: {
                id: runnerId,
                adapter: "claude",
                capabilityAgent: "claude",
                model: "sonnet",
              },
              runnerConfigDigest: digest,
            },
          ],
          autoPromote: false,
          executionPolicy: { preset: "supervised" },
          deliveryPolicy: deliverySnapshot,
        };
        const prepIdentity = {
          version: 2,
          kind: "agent",
          runId: predRunId,
          taskAttemptNumber: 1,
          workspace: "none",
          branch: null,
          parentRepoPath: null,
          worktreePath: `/tmp/wt-dac10-${suffix}`,
          runtimePath: `/tmp/rt-dac10-${suffix}`,
          resourceId: digest,
          incarnationId: randomUUID(),
          baseCommit: null,
          inputDigest: digest,
          settingsDigest: digest,
        };

        await pool.query("BEGIN");
        try {
          await pool.query(
            `SELECT set_config('maister.task_launch_writer', 'v3', true)`,
          );
          await pool.query(
            `SELECT set_config('maister.direct_task_assignment_writer', 'v1', true)`,
          );
          await pool.query(
            `INSERT INTO task_launch_intents (
               id, schema_version, project_id, task_id, task_revision, input_revision,
               principal_kind, principal_id, actor_user_id, launch_source, operation,
               request_key, payload_digest, input_digest, settings_digest,
               input_snapshot, settings_snapshot, basis, execution_witness,
               agent_link_id, reservation_lane, state, due_at
             ) VALUES (
               $1, 1, $2, $3, 4, 1,
               'session_user', $4, $4, 'web', 'launch',
               $5, $6, $6, $6,
               $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb,
               $11, 'ordinary', 'queued', clock_timestamp()
             )`,
            [
              predIntentId,
              fx.projectId,
              taskId,
              userId,
              `req-${predRunId}`,
              digest,
              JSON.stringify(inputSnapshot),
              JSON.stringify(settingsSnapshot),
              JSON.stringify({ kind: "manual", userId }),
              JSON.stringify(witness),
              linkId,
            ],
          );
          await pool.query(
            `UPDATE task_launch_intents
               SET state = 'preparing',
                   state_version = 2,
                   lease_token = 'lease-1',
                   lease_expires_at = clock_timestamp() + interval '50 seconds',
                   preparation_identity = $2::jsonb,
                   preparation_phase = 'reserved'
             WHERE id = $1`,
            [predIntentId, JSON.stringify(prepIdentity)],
          );
          await pool.query(
            `INSERT INTO runs (
               id, run_kind, agent_kind, project_id, task_id, agent_id, source_agent_id,
               agent_link_id, status, flow_version, flow_revision, agent_workspace,
               task_launch_intent_id, task_admission_snapshot,
               execution_role, primary_attempt_number, execution_witness,
               execution_policy, delivery_policy_snapshot, result_contract,
               launched_at, activity_sort_at, activity_timestamp_provenance,
               agent_activity_snapshot, started_at, ended_at
             ) VALUES (
               $1, 'agent', 'code_delivery', $2, $3, $4, $4,
               $11, 'Pending', 'agent', 'manual', 'none',
               $5, $6::jsonb,
               'primary', 1, $7::jsonb,
               '{"preset":"supervised"}'::jsonb, $8::jsonb, $9::jsonb,
               now() - interval '2 minutes', now() - interval '2 minutes', 'launch',
               $10::jsonb, now() - interval '2 minutes', now() - interval '1 minute'
             )`,
            [
              predRunId,
              fx.projectId,
              taskId,
              agentId,
              predIntentId,
              JSON.stringify({
                version: 2,
                policyVersion: 2,
                mode: "manual",
                basis: "manual",
                intentId: predIntentId,
                inputRevision: 1,
                qualificationId: null,
                qualificationRevision: null,
                evidenceTarget: "main",
                evidenceSha: null,
                parent: null,
              }),
              JSON.stringify(witness),
              JSON.stringify(deliverySnapshot),
              JSON.stringify(contract),
              JSON.stringify({
                version: 1,
                agentId,
                definitionSha256: defSha,
                packageInstallId: pkgInstallId,
                packageName: pkgName,
                versionLabel: "v1.0.0",
              }),
              linkId,
            ],
          );
          await pool.query(
            `UPDATE task_launch_intents
               SET state = 'run_bound',
                   state_version = 3,
                   run_id = $2,
                   original_run_id = $2,
                   lease_token = NULL,
                   lease_expires_at = NULL,
                   preparation_phase = 'run_bound'
             WHERE id = $1`,
            [predIntentId, predRunId],
          );
          await pool.query(`UPDATE runs SET status = 'Done' WHERE id = $1`, [
            predRunId,
          ]);
          await pool.query("COMMIT");
        } catch (err) {
          await pool.query("ROLLBACK");
          throw err;
        }

        const reportValue = {
          schemaVersion: 1,
          outcome: "complete",
          summary: `Initial specification complete (${suffix})`,
          work: { summary: "Drafted v1 spec", changedPaths: [] },
          verification: { reportedChecks: [] },
          limitations: [],
        };

        await pool.query(
          `INSERT INTO run_results (
             id, run_id, revision, validity, schema_ref, schema_sha256, schema_version,
             producer_kind, producer_ref, value, value_bytes, engine_version
           ) VALUES (
             $1, $2, 1, 'valid', $3, $4, 1, 'agent_session', $5, $6::jsonb, $7, '3.19.0'
           )`,
          [
            randomUUID(),
            predRunId,
            contract.schemaRef,
            AGENT_TASK_CONTRACT_SHA256,
            agentId,
            JSON.stringify(reportValue),
            Buffer.byteLength(JSON.stringify(reportValue), "utf8"),
          ],
        );
        await pool.query(
          `INSERT INTO task_activity (id, project_id, task_id, event_kind, actor_type, actor_id, payload)
           VALUES ($1, $2, $3, 'task_completed', 'user', $4, $5::jsonb)`,
          [
            randomUUID(),
            fx.projectId,
            taskId,
            userId,
            JSON.stringify({ runId: predRunId, cause: "non_code_acceptance" }),
          ],
        );
        await pool.query(
          `INSERT INTO task_comments (id, project_id, task_id, actor_type, actor_id, body)
           VALUES ($1, $2, $3, 'user', $4, $5)`,
          [commentId, fx.projectId, taskId, userId, commentBody],
        );

        // Seed a scoped external helper project token to verify (a) comments cannot trigger return and (b) GET /api/v1/ext/runs/{id} projects returnLineage.
        await pool.query(
          `INSERT INTO project_tokens (id, project_id, name, prefix, token_hash, scopes, token_kind, owner_user_id, created_by)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'project', NULL, $7)`,
          [
            randomUUID(),
            fx.projectId,
            `dac10-token-${suffix}`,
            tokenPrefix,
            tokenHash,
            JSON.stringify(["runs:read", "comments:create"]),
            userId,
          ],
        );

        return { number, userId, runnerId, rawToken, digest, defSha, deliverySnapshot, inputSnapshot, settingsSnapshot };
      });

      // 1. Open Done task -> TaskResultCard displays Return for corrections.
      await page.goto(`/projects/${fx.projectSlug}/tasks/${seeded.number}`);
      const main = page.getByRole("main");
      const resultCard = main.getByTestId("task-result-card");

      await expect(resultCard).toBeVisible();
      const returnBtn = resultCard.getByTestId("task-return-action");

      await expect(returnBtn).toBeVisible();
      await returnBtn.click();

      // 2. Preview modal loads authorized feedback, agent, seed, and reopen guard.
      const dialog = main.getByTestId("task-return-dialog");

      await expect(dialog).toBeVisible();
      await expect(dialog.getByTestId("task-return-agent")).toContainText(
        "Spec Designer",
      );
      await expect(dialog.getByTestId("task-return-seed")).toContainText(
        "Retained report result",
      );
      const commentCheckbox = dialog.getByTestId(
        `task-return-comment-${commentId}`,
      );

      await expect(commentCheckbox).toBeVisible();
      const confirmBtn = dialog.getByTestId("task-return-confirm");

      await expect(confirmBtn).toBeDisabled();

      // Select comment, enter instructions, confirm reopen, wait for refreshed preview, submit.
      await commentCheckbox.check();
      await dialog
        .getByTestId("task-return-instructions")
        .fill("Expand retry backoff guidance with exact limits.");
      await dialog.getByTestId("task-return-reopen-confirm").check();
      await expect(confirmBtn).toBeEnabled({ timeout: 10_000 });
      await confirmBtn.click();

      // 3. After submission & refresh: task reopened to InFlight, original Done Run immutable, linked successor intent persisted.
      await expect(main.getByTestId("task-result-card")).toHaveCount(0, {
        timeout: 15_000,
      });

      const dbState = await withE2EDb(async (pool) => {
        const taskRow = (
          await pool.query<{ status: string }>(
            `SELECT status FROM tasks WHERE id = $1`,
            [taskId],
          )
        ).rows[0];
        const predRow = (
          await pool.query<{ status: string }>(
            `SELECT status FROM runs WHERE id = $1`,
            [predRunId],
          )
        ).rows[0];
        const succIntents = (
          await pool.query<{
            id: string;
            source_run_id: string | null;
            execution_witness: Record<string, unknown>;
          }>(
            `SELECT id, source_run_id, execution_witness
             FROM task_launch_intents
             WHERE task_id = $1 AND id <> $2`,
            [taskId, predIntentId],
          )
        ).rows;

        return { taskRow, predRow, succIntents };
      });

      expect(dbState.taskRow?.status).toBe("InFlight");
      expect(dbState.predRow?.status).toBe("Done");
      expect(dbState.succIntents).toHaveLength(1);
      expect(dbState.succIntents[0]?.source_run_id).toBe(predRunId);
      expect(
        (
          dbState.succIntents[0]?.execution_witness?.predecessorHandoff as Record<
            string,
            unknown
          >
        )?.kind,
      ).toBe("return_for_corrections");

      // 4. Helper/external comment POST cannot trigger a return; bearer-only POST /api/runs/{runId}/return is refused (401).
      const extCommentRes = await request.post(
        `/api/v1/ext/projects/${fx.projectSlug}/tasks/${taskId}/comments`,
        {
          headers: {
            Authorization: `Bearer ${seeded.rawToken}`,
            "Idempotency-Key": `ext-comment-${suffix}`,
          },
          data: { body: "Helper observation comment should never trigger return" },
        },
      );

      expect(extCommentRes.status()).toBe(201);

      const origin = new URL(page.url()).origin;
      const unauthReturnRes = await fetch(
        `${origin}/api/runs/${predRunId}/return`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${seeded.rawToken}`,
            "Idempotency-Key": `unauth-return-${suffix}`,
          },
          body: JSON.stringify({
            expectedPreviewDigest: "0".repeat(64),
            expectedTaskRevision: 4,
            expectedTargetRevision: 2,
          }),
        },
      );

      expect(unauthReturnRes.status).toBe(401);

      const intentCountAfterHelper = await withE2EDb(async (pool) => {
        const res = await pool.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM task_launch_intents WHERE task_id = $1`,
          [taskId],
        );

        return Number(res.rows[0]?.count ?? 0);
      });

      expect(intentCountAfterHelper).toBe(2);

      // 5. Verify linked successor Run lineage in BOTH Runs History UI and authorized external REST GET /api/v1/ext/runs/{runId}.
      // If the wake bound a Run already, inspect it; otherwise bind linkedRunId to the exact browser-submitted successor intent!
      const succIntentId = dbState.succIntents[0]!.id;
      const actualLinkedRunId = await withE2EDb(async (pool) => {
        const existingRun = (
          await pool.query<{ id: string }>(
            `SELECT id FROM runs WHERE task_launch_intent_id = $1 LIMIT 1`,
            [succIntentId],
          )
        ).rows[0];

        if (existingRun) return existingRun.id;

        const intentRow = (
          await pool.query<{
            state_version: number;
            input_revision: number;
            agent_link_id: string | null;
            execution_witness: Record<string, unknown>;
            settings_snapshot: Record<string, unknown>;
          }>(
            `SELECT state_version, input_revision, agent_link_id, execution_witness, settings_snapshot
             FROM task_launch_intents WHERE id = $1`,
            [succIntentId],
          )
        ).rows[0]!;
        const snap = intentRow.settings_snapshot;
        const linkedPrep = {
          version: 2,
          kind: "agent",
          runId: linkedRunId,
          taskAttemptNumber: 2,
          workspace: "none",
          branch: null,
          parentRepoPath: null,
          worktreePath: `/tmp/wt-dac10-2-${suffix}`,
          runtimePath: `/tmp/rt-dac10-2-${suffix}`,
          resourceId: seeded.digest,
          incarnationId: randomUUID(),
          baseCommit: null,
          inputDigest: seeded.digest,
          settingsDigest: seeded.digest,
        };

        await pool.query("BEGIN");
        try {
          await pool.query(
            `SELECT set_config('maister.task_launch_writer', 'v3', true)`,
          );
          await pool.query(
            `SELECT set_config('maister.direct_task_assignment_writer', 'v1', true)`,
          );
          await pool.query(
            `UPDATE task_launch_intents
               SET state = 'preparing',
                   state_version = $2,
                   lease_token = 'lease-2',
                   lease_expires_at = clock_timestamp() + interval '50 seconds',
                   preparation_identity = $3::jsonb,
                   preparation_phase = 'reserved'
             WHERE id = $1`,
            [succIntentId, intentRow.state_version + 1, JSON.stringify(linkedPrep)],
          );
          await pool.query(
            `INSERT INTO runs (
               id, run_kind, agent_kind, project_id, task_id, agent_id, source_agent_id,
               agent_link_id, status, flow_version, flow_revision, agent_workspace,
               task_launch_intent_id, task_admission_snapshot,
               execution_role, primary_attempt_number, execution_witness,
               execution_policy, resolved_capability_set, delivery_policy_snapshot, result_contract,
               launched_at, activity_sort_at, activity_timestamp_provenance,
               agent_activity_snapshot, started_at
             ) VALUES (
               $1, 'agent', 'code_delivery', $2, $3, $4, $4,
               $11, 'Pending', 'agent', 'manual', 'none',
               $5, $6::jsonb,
               'primary', 2, $7::jsonb,
               $12::jsonb, $13::jsonb, $8::jsonb, $9::jsonb,
               now(), now(), 'launch',
               $10::jsonb, now()
             )`,
            [
              linkedRunId,
              fx.projectId,
              taskId,
              agentId,
              succIntentId,
              JSON.stringify({
                version: 2,
                policyVersion: 2,
                mode: "manual",
                basis: "manual",
                intentId: succIntentId,
                inputRevision: intentRow.input_revision,
                qualificationId: null,
                qualificationRevision: null,
                evidenceTarget: snap.baseBranch ?? "main",
                evidenceSha: snap.baseCommit ?? null,
                parent: null,
              }),
              JSON.stringify(intentRow.execution_witness),
              JSON.stringify(snap.deliveryPolicy ?? seeded.deliverySnapshot),
              JSON.stringify(contract),
              JSON.stringify({
                version: 1,
                agentId,
                definitionSha256: snap.definitionSha256 ?? seeded.defSha,
                packageInstallId: pkgInstallId,
                packageName: pkgName,
                versionLabel: "v1.0.0",
              }),
              intentRow.agent_link_id ?? linkId,
              JSON.stringify(snap.executionPolicy ?? { preset: "supervised" }),
              snap.resolvedCapabilitySet ? JSON.stringify(snap.resolvedCapabilitySet) : null,
            ],
          );
          await pool.query(
            `UPDATE task_launch_intents
               SET state = 'run_bound',
                   state_version = $2,
                   run_id = $3,
                   original_run_id = $3,
                   lease_token = NULL,
                   lease_expires_at = NULL,
                   preparation_phase = 'run_bound'
             WHERE id = $1`,
            [succIntentId, intentRow.state_version + 2, linkedRunId],
          );
          await pool.query("COMMIT");
        } catch (err) {
          await pool.query("ROLLBACK");
          throw err;
        }

        return linkedRunId;
      });

      const extRunRes = await request.get(
        `/api/v1/ext/runs/${actualLinkedRunId}`,
        {
          headers: { Authorization: `Bearer ${seeded.rawToken}` },
        },
      );

      expect(extRunRes.status()).toBe(200);
      const extRunBody = await extRunRes.json();

      expect(extRunBody.returnLineage).toEqual({
        predecessorRunId: predRunId,
        handoffKind: "return_for_corrections",
        feedbackCount: 1,
        reopenedCompletedTask: true,
      });

      await page.goto(`/projects/${fx.projectSlug}/tasks/${seeded.number}`);
      const predecessorLink = page
        .getByRole("main")
        .getByTestId("task-run-predecessor-link");

      await expect(predecessorLink).toBeVisible();
      await expect(predecessorLink).toHaveAttribute("href", `/runs/${predRunId}`);
    } finally {
      await rm(pkgDir, { recursive: true, force: true });
    }
  });
});
