import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { chooseSelectOption, expectSelectedOption } from "./_seed/select-field";
import { withE2EDb } from "./_seed/db";

test.describe.configure({ timeout: 120_000 });

test("E2E-UIB-04 W09/W10 exposes the server's wait controls in a localized run detail", async ({
  page,
  context,
  baseURL,
}) => {
  const projectId = randomUUID();
  const runId = randomUUID();
  const taskId = randomUUID();
  const flowId = randomUUID();
  const slug = `wait-${projectId}`;
  const attemptId = randomUUID();
  const waitId = randomUUID().replaceAll("-", "").repeat(2);
  const condition = {
    schemaVersion: 1,
    kind: "signal",
    outcomes: ["success", "timeout", "cancelled"],
    parameters: { name: "build", timeoutSeconds: 3600 },
  };
  const manifest = {
    schemaVersion: 1,
    name: "Bound signal",
    compat: { engine_min: "3.14.0" },
    nodes: [
      {
        id: "verify",
        type: "wait",
        timeout: 3600,
        on: { kind: "signal", name: "build", outcomes: ["success"] },
        transitions: { success: "done", timeout: "done", cancelled: "done" },
      },
    ],
  };

  try {
    await withE2EDb(async (db) => {
      await db.query(
        `INSERT INTO projects (id,slug,name,repo_path,maister_yaml_path,task_key)
        VALUES ($1,$2,'Flow wait fixture',$3,$3,$4)`,
        [
          projectId,
          slug,
          `/tmp/wait-${projectId}`,
          `W${projectId.slice(0, 6).toUpperCase()}`,
        ],
      );
      await db.query(
        "INSERT INTO tasks (id,project_id,number,title,prompt) VALUES ($1,$2,1,'Build waits for a signal','fixture')",
        [taskId, projectId],
      );
      await db.query(
        `INSERT INTO flows (id,project_id,flow_ref_id,source,version,installed_path,manifest,schema_version)
        VALUES ($1,$2,'bound-signal','fixture','1.0.0',$3,$4,1)`,
        [flowId, projectId, `/tmp/wait-${projectId}`, manifest],
      );
      await db.query(
        `INSERT INTO runs (id,project_id,task_id,flow_id,run_kind,status,flow_version,flow_revision,current_step_id)
        VALUES ($1,$2,$3,$4,'flow','Waiting','1.0.0','fixture','verify')`,
        [runId, projectId, taskId, flowId],
      );
      await db.query(
        `INSERT INTO workspaces (id,run_id,project_id,branch,worktree_path,parent_repo_path)
        VALUES (gen_random_uuid()::text,$1,$2,'wait-browser',$3,$4)`,
        [runId, projectId, `/tmp/wait-${runId}`, `/tmp/wait-${projectId}`],
      );
      await db.query(
        `INSERT INTO node_attempts (id,run_id,node_id,node_type,status)
        VALUES ($1,$2,'verify','wait','Running')`,
        [attemptId, runId],
      );
      await db.query(
        `INSERT INTO run_waits (id,project_id,run_id,owner_kind,occurrence_key,node_attempt_id,flow_revision,condition_kind,
        condition,source_target_id,state,opened_at,next_due_at,deadline_at,absolute_cap_at)
        SELECT $1,$2,$3,'flow',$4,$4,'fixture','signal',$5,$3,'open',t,t+interval '1 hour',t+interval '1 hour',t+interval '2 hours'
        FROM (SELECT statement_timestamp() t) opened`,
        [waitId, projectId, runId, attemptId, condition],
      );
    });

    await page.goto(`/projects/${slug}`);
    await expect(
      page
        .getByRole("region", { name: "Task board", exact: true })
        .getByTestId("flight-card-waiting"),
    ).toHaveText("Waiting for a Flow condition");
    await page.goto("/?stage=Executing");
    const row = page
      .getByTestId("desk-work")
      .getByTestId("work-row")
      .filter({ hasText: "Build waits for a signal", visible: true });

    await expect(row).toHaveAttribute("data-stage", "Executing");
    await row.click();
    await expect(
      page
        .getByTestId("desk-work")
        .getByText("Waiting for build", { exact: true }),
    ).toBeVisible();
    await page.goto(`/runs/${runId}`);
    await expect(
      page.getByRole("img", { name: "Waiting for build", exact: true }),
    ).toBeVisible();
    const graph = page.getByTestId("flow-run-graph-view");

    await expect(
      graph.getByText("Waiting for build", { exact: true }),
    ).toBeVisible();
    await expect(graph.getByText(/seconds remaining/)).toBeVisible();
    await page.getByRole("button", { name: "Open inspector" }).click();
    let card = page.getByRole("region", { name: "Flow wait" });

    await expect(card.getByRole("heading")).toHaveText("Waiting for build");
    await expect(
      card.getByRole("button", { name: /Wait action/u }),
    ).toBeVisible();

    await context.addCookies([
      { name: "NEXT_LOCALE", value: "ru", url: baseURL! },
    ]);
    await page.reload();
    await expect(
      page.getByRole("img", { name: "Ожидание: build", exact: true }),
    ).toBeVisible();
    const openInspector = page.getByRole("button", {
      name: "Открыть инспектор",
    });

    if (await openInspector.isVisible()) await openInspector.click();
    card = page.getByRole("region", { name: "Ожидание Flow" });
    await expect(card.getByRole("heading")).toHaveText("Ожидание: build");
    await chooseSelectOption(card, /Действие с ожиданием/u, {
      value: "deliver_signal",
    });
    await expectSelectedOption(card, /Исход/u, "success");
    await chooseSelectOption(card, /Действие с ожиданием/u, {
      value: "cancel",
    });
    await card
      .getByRole("textbox", { name: "Причина" })
      .fill("Проверка отменена оператором");
    const submitAction = card.getByRole("button", {
      name: "Применить действие",
    });
    const actionRequests: string[] = [];

    page.on("request", (request) => {
      if (
        request.url().endsWith(`/waits/${waitId}/actions`) &&
        request.method() === "POST"
      )
        actionRequests.push(request.postData() ?? "");
    });

    await submitAction.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Отменить ожидание?" });

    await expect(dialog).toBeVisible();
    await dialog.getByText("Продолжить ожидание", { exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(actionRequests).toEqual([]);

    await withE2EDb((db) =>
      db.query("UPDATE run_waits SET version=version+1 WHERE id=$1", [waitId]),
    );
    await submitAction.press("Enter");
    const refused = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/waits/${waitId}/actions`) &&
        response.request().method() === "POST",
    );
    const refreshed = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/waits/${waitId}`) &&
        response.request().method() === "GET",
    );

    await dialog.getByRole("button", { name: "Отменить ожидание" }).click();
    expect((await refused).status()).toBe(409);
    await expect(card.getByRole("alert")).toHaveText(
      "Ожидание изменилось. Проверьте данные и повторите действие.",
    );
    const latest = await (await refreshed).json();
    await expect(submitAction).toBeEnabled();

    const submitted = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/waits/${waitId}/actions`) &&
        response.request().method() === "POST",
    );

    await submitAction.press("Enter");
    await dialog.getByRole("button", { name: "Отменить ожидание" }).click();
    expect((await submitted).status()).toBe(200);
    expect(actionRequests).toHaveLength(2);
    expect(JSON.parse(actionRequests[1]).expectedVersion).toBe(latest.version);
    await expect(card.getByText("Исход: cancelled")).toBeVisible();
    await expect(
      graph.getByText("Ожидание: build", { exact: true }),
    ).toHaveCount(0);
    await expect(
      card.getByRole("button", { name: /Действие с ожиданием/u }),
    ).toHaveCount(0);
  } finally {
    await withE2EDb((db) =>
      db.query("DELETE FROM projects WHERE id=$1", [projectId]),
    );
  }
});

test("C05 exposes engine decisions and verifies a reported reversal in the run inspector", async ({
  page,
  context,
  baseURL,
}) => {
  const projectId = randomUUID();
  const runId = randomUUID();
  const taskId = randomUUID();

  try {
    await withE2EDb(async (db) => {
      await db.query(
        `INSERT INTO projects (id,slug,name,repo_path,maister_yaml_path,task_key)
        VALUES ($1,$2,'Completion fixture',$3,$3,$4)`,
        [
          projectId,
          `completion-${projectId}`,
          `/tmp/completion-${projectId}`,
          `C${projectId.slice(0, 6).toUpperCase()}`,
        ],
      );
      await db.query(
        "INSERT INTO tasks (id,project_id,number,title,prompt) VALUES ($1,$2,1,'Completion requires review','fixture')",
        [taskId, projectId],
      );
      await db.query(
        `INSERT INTO runs (id,project_id,task_id,run_kind,status,flow_version,flow_revision,review_entered_at,execution_policy,autonomous_completion_grant)
         VALUES ($1,$2,$3,'flow','Review','1.0.0','fixture',statement_timestamp(),$4,$5)`,
        [
          runId,
          projectId,
          taskId,
          {
            preset: "supervised",
            overrides: { autonomousCompletion: "evidence_gated" },
          },
          {
            flowRevisionId: "fixture",
            projectRevision: 1,
            platformRevision: 1,
            bounds: {
              enabled: true,
              riskMax: "low",
              confidenceMin: 0.9,
              changedFilesMax: 10,
              changedLinesMax: 300,
              approvedCiSources: ["github-actions"],
            },
            declaration: {
              ci: "remote",
              gates: [{ node: "check", gate: "test" }],
              review: { node: "review", gate: "risk" },
            },
          },
        ],
      );
      await db.query(
        `INSERT INTO workspaces (id,run_id,project_id,branch,worktree_path,parent_repo_path)
        VALUES (gen_random_uuid()::text,$1,$2,'completion-browser',$3,$4)`,
        [
          runId,
          projectId,
          `/tmp/completion-${runId}`,
          `/tmp/completion-${projectId}`,
        ],
      );
      await db.query(
        `INSERT INTO run_autonomous_decisions (id,run_id,project_id,action,phase,reason,project_revision,platform_revision,witness)
        VALUES ($1,$2,$3,'promote','refused','run_held',1,1,'{}')`,
        [projectId.replaceAll("-", "").repeat(2), runId, projectId],
      );
    });
    await page.goto(`/projects/completion-${projectId}?tab=settings`);
    const completionEnabled = page.getByRole("checkbox", {
      name: "Allow evidence-gated completion",
    });

    await expect(completionEnabled).not.toBeChecked();
    await completionEnabled.press("Space");
    await expect(completionEnabled).toBeChecked();
    await page
      .getByRole("spinbutton", { name: "Minimum confidence" })
      .fill("0.93");
    await page
      .getByRole("textbox", { name: /Approved CI sources/ })
      .fill("github-actions");
    await page
      .getByRole("button", { name: "Save completion settings" })
      .click();
    await expect(
      page.getByText("Settings saved.", { exact: true }),
    ).toBeVisible();
    await page.goto("/?stage=Review");
    const reviewRow = page
      .getByTestId("desk-work")
      .getByTestId("work-row")
      .filter({ hasText: "Completion requires review", visible: true });

    await expect(reviewRow).toHaveAttribute("data-stage", "Review");
    await reviewRow.click();
    await expect(
      page.getByTestId("desk-work").getByText("A run hold is active."),
    ).toBeVisible();
    const streamRoute = "**/peek/stream*";

    await page.route(streamRoute, (route) => route.abort());
    await page.goto(`/runs/${runId}`);
    await page.getByRole("button", { name: "Open inspector" }).click();
    const decisions = page.getByRole("region", { name: "Engine decisions" });

    await expect(
      decisions.getByText("Promotion · Requires attention"),
    ).toBeVisible();
    await expect(decisions.getByText("A run hold is active.")).toBeVisible();
    const hold = page.getByRole("button", { name: "Hold", exact: true });
    const release = page.getByRole("button", { name: "Release", exact: true });

    await hold.click({ timeout: 5_000 });
    await expect(release).toBeVisible();
    await release.click();
    await expect(hold).toBeVisible();
    const decisionId = randomUUID().replaceAll("-", "").repeat(2);
    const revertSha = "b".repeat(40);

    await withE2EDb(async (db) => {
      await db.query(
        "UPDATE projects SET repo_url='https://github.com/example/repo.git' WHERE id=$1",
        [projectId],
      );
      await db.query(
        "UPDATE runs SET status='Done',ended_at=clock_timestamp() WHERE id=$1",
        [runId],
      );
      await db.query(
        `INSERT INTO run_autonomous_decisions (id,run_id,project_id,action,phase,reason,project_revision,platform_revision,witness)
         VALUES ($1,$2,$3,'promote','observed','evidence_gated',1,1,$4)`,
        [decisionId, runId, projectId, { deliveredCommit: "a".repeat(40) }],
      );
    });
    const endpoint = `/api/runs/${runId}/autonomous-decisions/${decisionId}/reverts`;

    await page.route(`**${endpoint}`, async (route) => {
      expect(route.request().postDataJSON()).toEqual({ revertSha });
      await route.fulfill({
        status: 201,
        json: { receiptId: "test-reversal-receipt" },
      });
    });
    await expect(
      decisions.getByText("Report a reversal", { exact: true }),
    ).toHaveCount(0);
    const nextStream = page.waitForResponse(
      (response) =>
        response.request().resourceType() === "eventsource" &&
        response.url().includes("/peek/stream") &&
        response.ok(),
    );

    await page.unroute(streamRoute);
    const reconnect = page.getByRole("button", {
      name: "Reconnect",
      exact: true,
    });

    if (await reconnect.isVisible()) await reconnect.click();
    await nextStream;
    await decisions
      .getByText("Report a reversal", { exact: true })
      .click({ timeout: 5_000 });
    await decisions
      .getByRole("textbox", { name: "Revert commit SHA" })
      .fill(revertSha);
    await decisions.getByRole("button", { name: "Verify reversal" }).click();
    await expect(decisions.getByRole("status")).toHaveText(
      "Reversal verified.",
    );
    await page.goto("/");
    const deskDecisions = page.getByRole("region", {
      name: "Engine decisions",
    });
    const completed = deskDecisions.getByRole("listitem").filter({
      hasText: "Promotion · Completed",
    });

    await expect(completed.getByText("System", { exact: true })).toBeVisible();
    await expect(
      completed.getByRole("link", { name: "Completion requires review" }),
    ).toHaveAttribute("href", `/runs/${runId}`);
    await context.addCookies([
      { name: "NEXT_LOCALE", value: "ru", url: baseURL! },
    ]);
    await page.reload();
    await expect(
      page
        .getByRole("region", { name: "Решения движка" })
        .getByText("Продвижение · Выполнено"),
    ).toBeVisible();
    await page.goto(`/runs/${runId}?inspector=open`);
    const localizedDecisions = page.getByRole("region", {
      name: "Решения движка",
    });

    await localizedDecisions
      .getByText("Сообщить об откате", { exact: true })
      .click({ timeout: 5_000 });
    await expect(
      localizedDecisions.getByRole("textbox", { name: "SHA коммита отката" }),
    ).toBeVisible();
    await page.goto(`/projects/completion-${projectId}?tab=settings`);
    await expect(
      page.getByRole("spinbutton", { name: "Минимальная уверенность" }),
    ).toHaveValue("0.93");
  } finally {
    await withE2EDb((db) =>
      db.query("DELETE FROM projects WHERE id=$1", [projectId]),
    );
  }
});
