import type { BindingReview } from "@/lib/agents/binding-review";
import type { AgentRetryBatchResult } from "@/lib/agents/retry-batch-types";

import { rm, mkdir, writeFile, cp } from "node:fs/promises";
import { randomUUID } from "node:crypto";

import {
  expect,
  test,
  type Locator,
  type Page,
  type Response,
} from "@playwright/test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";

import { insertAssignedTaskInTransaction } from "../test-support/assigned-task";

import { seedRetainedAgentReport } from "./_seed/agent-report";
import { holdRunnerCatalog } from "./_seed/runner-catalog";
import { PLATFORM_DEFAULT_RUNNER_ID } from "./_seed/run-session";
import { chooseSelectOption, expectSelectedOption } from "./_seed/select-field";
import { STUB_SESSIONS_DIR } from "./_seed/stub-supervisor";
import { readStubSessionRecords } from "./_seed/session-records";
import { withE2EDb } from "./_seed/db";
import { E2E_PREWORK_FAILURE_RUNNER, loadBrowserBase } from "./_seed/fixtures";

import { git, initRepo } from "@/test-support/git-fixture";

// Projection scenarios cover retained history; the retry journey drives the real
// API and controlled supervisor. PG/Git suites own adversarial lifecycle checks.
const projectId = randomUUID();
const viewerEmail = `activity-${projectId}@example.test`;
const slug = `agent-activity-${projectId.slice(0, 8)}`;
const agentId = `fixture:triager-${projectId.slice(0, 8)}`;
const activeStatuses = [
  "Pending",
  "Running",
  "NeedsInput",
  "NeedsInputIdle",
  "HumanWorking",
  "WaitingOnChildren",
] as const;
const activeIds = activeStatuses.map(() => randomUUID());
const failedIds = Array.from({ length: 20 }, () => randomUUID());

async function confirmRetry(button: Locator, path: string): Promise<Response> {
  const [response] = await Promise.all([
    button
      .page()
      .waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          new URL(res.url()).pathname === path,
      ),
    button.click(),
  ]);

  return response;
}

async function seedDetachedHistory(page: Page): Promise<{
  base: string;
  path: string;
  runId: string;
  query: string;
  taskKey: string;
}> {
  const id = randomUUID();
  const key = `AW${id.slice(0, 7).toUpperCase()}`;
  const projectSlug = `work-history-${id.slice(0, 8)}`;
  const base = `/projects/${projectSlug}`;

  await withE2EDb((pool) =>
    pool.query(
      "INSERT INTO projects(id,slug,name,repo_path,task_key) VALUES ($1,$2,'Work history',$3,$4)",
      [id, projectSlug, `/tmp/${projectSlug}`, key],
    ),
  );
  const report = await seedRetainedAgentReport({
    projectId: id,
    runnerId: PLATFORM_DEFAULT_RUNNER_ID,
  });

  await page.goto(`${base}/tasks/${report.number}`);
  const main = page.getByRole("main").filter({ visible: true });

  await main
    .getByTestId("task-non-code-report-card")
    .getByRole("button", { name: "Accept result" })
    .click();
  await expect(main.getByTestId("task-result-card")).toContainText("Accepted");
  // Detach shares one event timestamp. Higher task IDs place the report below
  // the fold on the second page despite equal-time assignment events.
  await withE2EDb((pool) =>
    drizzle(pool).transaction(async (tx) => {
      for (let n = 1; n <= 36; n++) {
        await insertAssignedTaskInTransaction(tx, {
          id: `work-${id}-${n.toString().padStart(2, "0")}`,
          projectId: id,
          number: report.number + n,
          title:
            n === 36
              ? "Out of scope"
              : `${report.title} / supporting item ${n}`,
          prompt: "Awaiting an attempt",
          assignedAgentLinkId: report.linkId,
          targetRevision: 1,
          targetSource: "explicit",
        });
      }
      await tx.execute(
        sql`UPDATE projects SET next_task_number = next_task_number + 36 WHERE id = ${id}`,
      );
    }),
  );

  const bindings = await page.request.get(`/api${base}/agents`);

  expect(bindings.status()).toBe(200);
  const {
    attached,
  }: { attached: { agent: { id: string }; review: BindingReview }[] } =
    await bindings.json();
  const binding = attached.find(({ agent }) => agent.id === report.agentId);

  if (!binding?.review)
    throw new Error("Missing retained report binding review");
  const path = `${base}/agents/${encodeURIComponent(report.agentId)}`;
  const detached = await page.request.delete(`/api${path}`, {
    headers: { Origin: new URL(bindings.url()).origin },
    data: { review: binding.review, clearAssignedTasks: true },
  });

  expect(detached.status()).toBe(204);

  return {
    base,
    path,
    runId: report.runId,
    query: report.title,
    taskKey: `${key}-${report.number}`,
  };
}

test.describe("Agent execution visibility and retained history", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeAll(async () => {
    await initRepo(`/tmp/${slug}`);
    await writeFile(
      `/tmp/${slug}/README.md`,
      "# Fixture source\nCurrent behavior and acceptance evidence for request qualification.\n",
    );
    await git(`/tmp/${slug}`, "add", "README.md");
    await git(`/tmp/${slug}`, "commit", "-m", "Seed qualification evidence");
  });
  test.beforeAll(async () =>
    withE2EDb(async (pool) => {
      await pool.query(
        "INSERT INTO projects(id,slug,name,repo_path,task_key) VALUES ($1,$2,'Agent Activity UI',$3,$4)",
        [
          projectId,
          slug,
          `/tmp/${slug}`,
          `AA${projectId.replaceAll("-", "").slice(0, 7).toUpperCase()}`,
        ],
      );
      const viewerId = randomUUID();

      await pool.query(
        `INSERT INTO users(id,email,password_hash,role,account_status,must_change_password)
         SELECT $1,$2,password_hash,'member','active',false FROM users WHERE email=$3`,
        [viewerId, viewerEmail, loadBrowserBase().adminEmail],
      );
      await pool.query(
        "INSERT INTO project_members(id,project_id,user_id,role) VALUES ($1,$2,$3,'viewer')",
        [randomUUID(), projectId, viewerId],
      );
      await pool.query(
        "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path) VALUES ($1,'fixture','v1','git','Intake triager','Activity fixture','none','session','[\"manual\"]','read_only','/unused/triager.md')",
        [agentId],
      );
      await pool.query(
        "INSERT INTO agent_project_links(id,project_id,agent_id) VALUES ($1,$2,$3)",
        [randomUUID(), projectId, agentId],
      );
      // Insert the waiting parent, then the active writer, before its queued
      // sibling. The scheduler must keep that second shared writer Pending.
      const rows = Array.from([...activeIds, ...failedIds].entries()).reverse();

      for (const [index, id] of rows) {
        const state =
          index < activeIds.length ? activeStatuses[index] : "Failed";
        const sharedRoot =
          state === "Running" || state === "Pending" ? activeIds[5] : null;
        const snapshot = {
          version: 1,
          agentId,
          displayName: "Intake triager",
          definitionSha256: "a".repeat(64),
          packageInstallId: "fixture",
          packageName: "fixture",
          packageVersion: "v1",
          packageRevision: "a".repeat(40),
        };

        await pool.query(
          "INSERT INTO runs(id,project_id,run_kind,agent_id,agent_workspace,status,flow_version,source_agent_id,agent_activity_snapshot,launched_at,activity_sort_at,activity_timestamp_provenance,ended_at,parent_run_id,root_run_id,workspace_mode) VALUES ($1,$2,'agent',$3,CASE WHEN $7::text IS NULL THEN 'none' ELSE 'worktree' END,$4,'agent',$3,$5,now()-($6::int*interval '1 second'),now()-($6::int*interval '1 second'),'launch',CASE WHEN $4='Failed' THEN now() ELSE NULL END,$7,$7,CASE WHEN $7::text IS NOT NULL THEN 'shared' END)",
          [
            id,
            projectId,
            agentId,
            state,
            JSON.stringify(snapshot),
            index,
            sharedRoot,
          ],
        );
      }
    }),
  );
  test.beforeAll(async () =>
    withE2EDb(async (pool) => {
      for (let index = 0; index < 13; index++) {
        const episodeId = randomUUID();

        await pool.query(
          "INSERT INTO agent_incident_episodes(id,project_id,source_agent_id,scope_key,scope_kind,fingerprint,reason_code) VALUES($1,$2,$3,'unknown','unknown',$4,'runner_unavailable')",
          [episodeId, projectId, agentId, String(index).padStart(64, "0")],
        );
        await pool.query(
          "INSERT INTO agent_incident_occurrences(episode_id,source_fact_key,fingerprint,original_run_id,run_id,channel,observed_at) SELECT $1,'ui:'||$1||':'||id,$2,id,id,'execution_failure',now() FROM runs WHERE id=ANY($3::text[])",
          [episodeId, String(index).padStart(64, "0"), failedIds],
        );
      }
    }),
  );
  test.afterAll(async () =>
    withE2EDb(async (pool) => {
      // The harness owns and removes this disposable database, including protected execution evidence.
      await pool.query(
        "UPDATE agent_project_links SET enabled=false WHERE project_id=$1",
        [projectId],
      );
      await pool.query(
        "UPDATE runs SET status='Abandoned',ended_at=now() WHERE id=ANY($1::text[]) AND status IN ('Pending','Running','NeedsInput','NeedsInputIdle','HumanWorking','WaitingOnChildren')",
        [activeIds],
      );
      // A failed test retains its still-registered checkout for the outer harness.
      if (
        (await git(`/tmp/${slug}`, "worktree", "list", "--porcelain")).split(
          "worktree ",
        ).length === 2
      )
        await rm(`/tmp/${slug}`, { recursive: true, force: true });
    }),
  );
  for (const locale of ["en", "ru"] as const) {
    test(`E2E-UX-01 all six active states, collapsed/mobile parity and SSE removal (${locale})`, async ({
      page,
      context,
      baseURL,
    }) => {
      await context.clearCookies();
      await page.goto("/login");
      await page.locator('input[name="email"]').fill(viewerEmail);
      await page
        .locator('input[name="password"]')
        .fill(loadBrowserBase().adminPassword);
      await page.locator('form button[type="submit"]').click();
      await page.waitForURL((url) => !url.pathname.startsWith("/login"));
      await context.addCookies([
        { name: "NEXT_LOCALE", value: locale, url: baseURL! },
      ]);
      await withE2EDb((pool) =>
        pool.query(
          "UPDATE runs SET status='NeedsInputIdle',ended_at=NULL WHERE id=$1",
          [activeIds[3]],
        ),
      );
      await page.goto(`/projects/${slug}`);
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      const rail = page.getByTestId("left-rail");
      const ownedActiveRows = activeIds
        .map((id) => `[data-agent-run-id="${id}"]`)
        .join(",");

      await expect(rail.locator(ownedActiveRows)).toHaveCount(6);
      for (const id of activeIds)
        await expect(rail.locator(`[data-agent-run-id="${id}"]`)).toBeVisible();
      for (const id of failedIds)
        await expect(rail.locator(`a[href="/runs/${id}"]`)).toHaveCount(0);
      await page.getByTestId("rail-collapse-toggle").click();
      const collapsedTrigger = rail
        .getByRole("button")
        .filter({ has: page.getByTestId("rail-flyout-icon-agents") });

      await collapsedTrigger.click();
      const collapsedFlyout = page.getByRole("dialog").filter({
        has: page.locator(ownedActiveRows).first(),
      });

      await expect(collapsedFlyout.locator(ownedActiveRows)).toHaveCount(6);
      await page.keyboard.press("Escape");
      await expect(collapsedFlyout).toBeHidden();
      await expect(collapsedTrigger).toBeFocused();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByTestId("mobile-rail-toggle").click();
      const drawer = page.getByTestId("mobile-rail-drawer");

      await expect(drawer.locator(ownedActiveRows)).toHaveCount(6);
      await page.keyboard.press("Escape");
      await expect(drawer).toHaveCount(0);
      await expect(page.getByTestId("mobile-rail-toggle")).toBeFocused();
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.getByTestId("rail-collapse-toggle").click();
      await withE2EDb((pool) =>
        pool.query(
          "UPDATE runs SET status='Abandoned',ended_at=now() WHERE id=$1",
          [activeIds[3]],
        ),
      );
      await expect(
        rail.locator(`[data-agent-run-id="${activeIds[3]}"]`),
      ).toHaveCount(0, { timeout: 20_000 });
      await expect(rail.locator(ownedActiveRows)).toHaveCount(5);
    });
    for (const device of ["desktop", "mobile"] as const) {
      test(`E2E-AWH-04 opens Work tasks and restores the selected primary on Back (${locale}, ${device})`, async ({
        page,
        context,
        baseURL,
      }) => {
        await page.goto(
          `/projects/${slug}/agents/${encodeURIComponent(agentId)}`,
        );
        const main = page.getByRole("main").filter({ visible: true });

        await expect(main.getByTestId("agent-work")).toBeVisible();
        const { base, path, taskKey, query, runId } =
          await seedDetachedHistory(page);
        const en = locale === "en";

        await context.addCookies([
          { name: "NEXT_LOCALE", value: locale, url: baseURL! },
        ]);
        await page.setViewportSize(
          device === "desktop"
            ? { width: 1440, height: 900 }
            : { width: 390, height: 844 },
        );
        await page.goto(`${base}?tab=agents`);
        const link = main.getByTestId("detached-agent-link");

        await expect(link).toHaveAttribute("href", path);
        await link.click();
        const work = main.getByTestId("agent-work");
        const rows = work.getByTestId("agent-work-row");
        const tabs = main.getByRole("navigation", {
          name: en ? "Work" : "Работа",
          exact: true,
        });
        const tasks = tabs.getByRole("link", { name: en ? "Tasks" : "Задачи" });

        await expect(tasks).toHaveAttribute("aria-current", "page");
        await tabs.getByRole("link", { name: en ? "Runs" : "Запуски" }).click();
        await expect(page).toHaveURL((url) => url.search === "?tab=history");
        await expect(main.getByTestId("agent-history-row")).toHaveCount(1);
        await tabs
          .getByRole("link", {
            name: en ? "Trigger attempts" : "Попытки запуска по триггеру",
          })
          .click();
        await expect(page).toHaveURL((url) => url.search === "?tab=attempts");
        await expect(main.getByTestId("agent-history-row")).toHaveCount(0);
        await tasks.click();
        await expect(rows).toHaveCount(25);
        await expect(
          work.getByText("Out of scope", { exact: true }),
        ).toBeVisible();
        const leakedRequests: string[] = [];

        page.on("request", (request) => {
          const url = new URL(request.url());
          const fields = [url.href, request.headers().referer];
          if (url.pathname !== `/api${path}/work/search`)
            fields.push(request.postData() ?? "");
          if (
            fields.some((field) =>
              field
                ?.replaceAll("+", " ")
                .replaceAll("%20", " ")
                .includes(query),
            )
          )
            leakedRequests.push(url.pathname);
        });
        const search = work.getByRole("searchbox", {
          name: en ? "Task key or title" : "Ключ или название задачи",
        });
        const responsibility = en ? "Responsibility" : "Ответственность";
        const former = en ? "Previously assigned" : "Назначался ранее";

        await search.fill(query);
        await chooseSelectOption(work, responsibility, former);
        await work
          .getByRole("button", {
            name: en ? "Apply filters" : "Применить фильтры",
          })
          .click();
        await expect(page).toHaveURL(
          (url) => url.searchParams.get("role") === "previously_assigned",
        );
        await expect(
          work.getByText("Out of scope", { exact: true }),
        ).toHaveCount(0);
        await expect(rows).toHaveCount(25);
        await work
          .getByRole("button", {
            name: en ? "Older records" : "Более ранние записи",
          })
          .click();
        await expect(page).toHaveURL(
          (url) => !!url.searchParams.get("workCursor"),
        );
        await expect(rows).toHaveCount(11);
        await page.reload();
        await expect(search).toHaveValue(query);
        await expect(rows).toHaveCount(11);
        const report = rows.filter({ hasText: new RegExp(`\\b${taskKey}\\b`) });
        await report.getByTestId("agent-work-expand").click();
        const primary = report.getByRole("link", {
          name: en ? "Primary attempt #1" : "Основная попытка №1",
          exact: true,
        });
        await expect(primary).toHaveAttribute("href", `/runs/${runId}`);
        await primary.focus();
        await expect(primary).toBeInViewport();
        const origin = page.url();
        const position = () =>
          primary.evaluate((node) => node.getBoundingClientRect().top);
        const before = await position();

        await primary.press("Enter");
        await expect(page).toHaveURL(
          (url) => url.pathname === `/runs/${runId}`,
        );
        await expect(main.getByTestId("run-header")).toBeVisible();
        await page.goBack();
        await expect(page).toHaveURL(origin);
        await expect(search).toHaveValue(query);
        await expect(rows).toHaveCount(11);
        await expect(primary).toBeFocused();
        await expect(primary).toBeInViewport();
        await expect
          .poll(async () => Math.abs((await position()) - before))
          .toBeLessThan(4);
        await expectSelectedOption(work, responsibility, "previously_assigned");
        expect(leakedRequests).toEqual([]);
      });
    }
    test(`E2E-UX-02 agent history pagination, URL state and detached read-only view (${locale})`, async ({
      page,
      context,
      baseURL,
    }) => {
      await context.addCookies([
        { name: "NEXT_LOCALE", value: locale, url: baseURL! },
      ]);
      const path = `/projects/${slug}/agents/${encodeURIComponent(agentId)}`;

      await page.goto(`${path}?tab=history`);
      await expect(
        page.getByTestId("project-agent-page").filter({ visible: true }),
      ).toBeVisible();
      await expect(
        page.getByTestId("agent-history-row").filter({ visible: true }),
      ).toHaveCount(25);
      await page
        .getByRole("link", {
          name: locale === "en" ? "Older records" : "Более ранние записи",
          exact: true,
        })
        .click();
      await expect(page).toHaveURL(/cursor=/);
      await expect(
        page.getByTestId("agent-history-row").filter({ visible: true }),
      ).toHaveCount(1);
      await page.reload();
      await expect(
        page.getByTestId("agent-history-row").filter({ visible: true }),
      ).toHaveCount(1);
      const origin = page.url();

      await page
        .getByTestId("agent-history-row")
        .filter({ visible: true })
        .first()
        .locator('a[href^="/runs/"]')
        .first()
        .click();
      const historyLink = page.getByTestId("run-header").getByRole("link", {
        name: locale === "en" ? /^All .+ runs$/ : /^Все запуски/,
      });

      await expect(historyLink).toHaveAttribute("href", `${path}?tab=history`);
      await page.goBack();
      await expect(page).toHaveURL(origin);

      if (locale === "en") {
        const extraRunId = randomUUID();

        await withE2EDb((pool) =>
          pool.query(
            "INSERT INTO runs(id,project_id,run_kind,agent_id,agent_workspace,status,flow_version,source_agent_id,agent_activity_snapshot,launched_at,activity_sort_at,activity_timestamp_provenance,ended_at) SELECT $1,project_id,run_kind,agent_id,agent_workspace,'Done',flow_version,source_agent_id,agent_activity_snapshot,now(),now(),'launch',now() FROM runs WHERE id=$2",
            [extraRunId, failedIds[0]],
          ),
        );
        try {
          await expect(
            page
              .getByRole("status")
              .filter({ hasText: "New runs are available." }),
          ).toBeVisible({ timeout: 20000 });
          await expect(
            page.getByTestId("agent-history-row").filter({ visible: true }),
          ).toHaveCount(1);
        } finally {
          await withE2EDb((pool) =>
            pool.query("DELETE FROM runs WHERE id=$1", [extraRunId]),
          );
        }
      }
      await page.goBack();
      await expect(
        page.getByTestId("agent-history-row").filter({ visible: true }),
      ).toHaveCount(25);
      await page.goto(`${path}?tab=history&status=Done&cursor=one&cursor=two`);
      const first = page.getByRole("link", {
        name: locale === "en" ? "First page" : "Первая страница",
        exact: true,
      });

      await first.click();
      await expect(page).toHaveURL(
        (url) =>
          url.searchParams.get("status") === "Done" &&
          !url.searchParams.has("cursor"),
      );
      await page
        .getByRole("button", {
          name: locale === "en" ? "Clear filters" : "Сбросить фильтры",
          exact: true,
        })
        .click();
      await expect(page).toHaveURL((url) => url.search === "?tab=history");
      await page.goto(`${path}?tab=attempts&cursor=${"a".repeat(2049)}`);
      await first.click();
      await expect(page).toHaveURL((url) => url.search === "?tab=attempts");
      await page.goto(`${path}?tab=definition`);
      await expect(
        page
          .getByText(
            locale === "en"
              ? "The pinned definition is unavailable. Execution history remains accessible."
              : "Закреплённое определение недоступно. Историю запусков можно просмотреть.",
            { exact: true },
          )
          .filter({ visible: true }),
      ).toBeVisible();
      await withE2EDb((pool) =>
        pool.query(
          "DELETE FROM agent_project_links WHERE project_id=$1 AND agent_id=$2",
          [projectId, agentId],
        ),
      );
      try {
        await page.goto(`${path}?tab=history`);
        await expect(
          page
            .getByText(
              locale === "en"
                ? "This agent is detached or deleted. Retained history is available in read-only mode."
                : "Агент отключён или удалён. Сохранённая история доступна только для чтения.",
              { exact: true },
            )
            .filter({ visible: true }),
        ).toBeVisible();
        await expect(
          page.getByTestId("agent-history-row").filter({ visible: true }),
        ).toHaveCount(25);
        await expect(
          page.getByRole("button", {
            name: locale === "en" ? "Run again…" : "Запустить повторно…",
            exact: true,
          }),
        ).toHaveCount(0);
      } finally {
        await withE2EDb((pool) =>
          pool.query(
            "INSERT INTO agent_project_links(id,project_id,agent_id) VALUES ($1,$2,$3)",
            [randomUUID(), projectId, agentId],
          ),
        );
      }
    });
  }
  test("E2E-UX-01 grouped Inbox bounds repeated failures and acknowledges one cause", async ({
    page,
    context,
    baseURL,
  }) => {
    await context.addCookies([
      { name: "NEXT_LOCALE", value: "en", url: baseURL! },
    ]);
    await page.goto("/inbox");
    const card = page
      .getByTestId("agent-incident-card")
      .filter({ visible: true })
      .filter({
        has: page.locator(
          `a[href="/projects/${slug}/agents/${encodeURIComponent(agentId)}"]`,
        ),
      });

    await expect(card).toHaveCount(1);
    await card.locator("summary").click();
    await expect(card.getByTestId("agent-incident-cause")).toHaveCount(10);
    await card
      .getByRole("button", { name: "Next causes", exact: true })
      .click();
    await expect(card.getByTestId("agent-incident-cause")).toHaveCount(3);
    await card
      .getByRole("button", { name: "Acknowledge this cause", exact: true })
      .first()
      .click();
    await expect(card.getByTestId("agent-incident-cause")).toHaveCount(2);
    await page.reload();
    await expect(card).toHaveCount(1);
    await expect(
      card.getByText("12 causes need attention", { exact: true }),
    ).toBeVisible();
  });
  test("E2E-UX-03 failed runner stays in history and one Inbox group; one-off runner retry creates one Done successor", async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(90_000);
    await context.addCookies([
      { name: "NEXT_LOCALE", value: "en", url: baseURL! },
    ]);
    const packageId = randomUUID();
    const operationId = `fixture-retry-${projectId.slice(0, 8)}:operation`;
    const bad = E2E_PREWORK_FAILURE_RUNNER;
    const good = PLATFORM_DEFAULT_RUNNER_ID;

    await using scope = new AsyncDisposableStack();

    await holdRunnerCatalog(scope);
    const pkg = `fixture-retry-${projectId.slice(0, 8)}`;
    const root = `/tmp/${slug}/package`;

    await mkdir(`${root}/maister-agents`, { recursive: true });
    await writeFile(
      `${root}/maister-agents/operation.md`,
      "---\nname: Retry operation\ndescription: Controlled retry operation\nkind: operational\ncompletion: {contract: operational_v1}\nmode: session\nworkspace: none\nplatform_mcp: false\nrisk_tier: read_only\ntriggers: [manual]\n---\nComplete the controlled operation without source changes.",
    );
    await withE2EDb(async (pool) => {
      await pool.query(
        "UPDATE runs SET status='Abandoned',ended_at=now() WHERE id=ANY($1::text[])",
        [activeIds],
      );
      await pool.query(
        "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,$2,$3,'v1',$4,$5,'fixture',$6,'Installed','trusted')",
        [
          packageId,
          root,
          pkg,
          "a".repeat(40),
          JSON.stringify({
            spec: {
              schemaVersion: 1,
              name: pkg,
              flows: [],
              compat: { engine_min: "3.10.0" },
            },
            inventory: {
              skills: [],
              agents: [],
              platformAgents: ["operation"],
            },
          }),
          root,
        ],
      );
      await pool.query(
        "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,$4)",
        [randomUUID(), projectId, packageId, pkg],
      );
      await pool.query(
        "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,kind,completion_contract) VALUES($1,$2,'v1','git','Retry operation','Controlled retry','none','session','[\"manual\"]','read_only',$3,'operational','{\"contract\":\"operational_v1\"}')",
        [operationId, pkg, `${root}/maister-agents/operation.md`],
      );
      await pool.query(
        "INSERT INTO agent_project_links(id,project_id,agent_id,runner_override_id) VALUES($1,$2,$3,$4)",
        [randomUUID(), projectId, operationId, bad],
      );
    });
    try {
      const launch = await page.request.post(
        `/api/projects/${slug}/agents/${encodeURIComponent(operationId)}/launch`,
        { headers: { Origin: new URL(baseURL!).origin }, data: {} },
      );

      expect(launch.status()).toBe(202);
      const source = (await launch.json()) as { runId: string };

      let lastPreworkFacts = "{}";

      try {
        await expect
          .poll(
            async () => {
              const facts = await withE2EDb(
                async (pool) =>
                  (
                    await pool.query(
                      "SELECT r.status,r.execution_assignment_id,r.agent_config,r.operational_terminal,(SELECT jsonb_agg(jsonb_build_object('id',a.id,'epoch',a.epoch,'state',a.state,'placementReason',a.placement_reason)) FROM execution_assignments a WHERE a.run_id=r.id) AS assignments,(SELECT jsonb_agg(jsonb_build_object('phase',p.phase,'failure',p.failure,'leaseExpiresAt',p.lease_expires_at,'assignmentId',p.assignment_id,'assignmentEpoch',p.assignment_epoch)) FROM agent_preparation_operations p WHERE p.run_id=r.id) AS preparations,(SELECT jsonb_agg(jsonb_build_object('kind',c.kind,'state',c.state,'attempts',c.attempts,'errorCode',c.last_error->>'code','reason',coalesce(c.last_error->>'reason',c.last_error->'details'->>'reason'),'receiptPhase',c.receipt_evidence->>'phase','receiptInflight',c.receipt_evidence->'inflight','receiptHttpStatus',c.receipt_evidence->'httpStatus')) FROM execution_commands c WHERE c.run_id=r.id) AS commands,(SELECT jsonb_agg(jsonb_build_object('variant',t.variant,'state',t.state)) FROM agent_turns t WHERE t.run_id=r.id) AS turns,(SELECT jsonb_agg(jsonb_build_object('state',i.state,'assignmentEpoch',i.assignment_epoch)) FROM run_session_incarnations i WHERE i.run_id=r.id) AS incarnations FROM runs r WHERE r.id=$1",
                      [source.runId],
                    )
                  ).rows[0],
              );

              lastPreworkFacts = JSON.stringify(facts);

              return facts;
            },
            { timeout: 30000 },
          )
          .toMatchObject({ status: "Failed" });
      } finally {
        await test.info().attach("source-prework-facts", {
          body: lastPreworkFacts,
          contentType: "application/json",
        });
      }
      await page.goto(
        `/projects/${slug}/agents/${encodeURIComponent(operationId)}?tab=history`,
      );
      await expect(
        page
          .getByRole("region", { name: "History", exact: true })
          .getByTestId("agent-retry-history-toolbar"),
      ).toBeVisible();
      await page.goto(`/runs/${source.runId}`);
      const actions = page.getByTestId("agent-run-actions");

      await expect(
        page
          .getByTestId("run-header")
          .getByRole("link", { name: /^All .+ runs$/ }),
      ).toBeVisible();
      await expect(
        actions.getByRole("link", { name: "History", exact: true }),
      ).toHaveCount(0);
      await page
        .getByRole("button", { name: "Run again…", exact: true })
        .filter({ visible: true })
        .click();
      const dialog = page.getByTestId("agent-retry-dialog");

      await expect(dialog).toContainText("Before operational work (verified)");
      const runner = dialog.getByRole("button", {
        name: /Runner for this attempt/u,
      });

      await expectSelectedOption(dialog, runner, bad);
      await chooseSelectOption(dialog, runner, { value: good });
      const accept = dialog.getByRole("button", {
        name: "Accept new attempt",
        exact: true,
      });
      const retryPath = `/api/runs/${source.runId}/retry`;
      let accepted = await confirmRetry(accept, retryPath);

      for (
        let refresh = 0;
        accepted.status() === 409 && refresh < 2;
        refresh++
      ) {
        expect(await accepted.json()).toMatchObject({
          reason: "retry_preview_stale",
        });
        await dialog
          .getByRole("button", { name: "Refresh current data", exact: true })
          .click();
        await expectSelectedOption(dialog, runner, good);
        accepted = await confirmRetry(accept, retryPath);
      }
      expect(accepted.status()).toBe(202);
      await expect(dialog.getByTestId("agent-retry-receipt")).toBeVisible();
      await expect
        .poll(
          () =>
            withE2EDb(async (pool) =>
              JSON.stringify({
                runs: (
                  await pool.query(
                    "SELECT id,status,operational_terminal FROM runs WHERE retry_of_run_id=$1",
                    [source.runId],
                  )
                ).rows,
                intents: (
                  await pool.query(
                    "SELECT state,refusal_reason FROM agent_retry_intents WHERE source_run_id=$1",
                    [source.runId],
                  )
                ).rows,
              }),
            ),
          { timeout: 30000 },
        )
        .toMatch(/"status":"Done"/);
      await dialog
        .getByRole("button", { name: "Refresh current data", exact: true })
        .click();
      await dialog
        .getByRole("link", { name: "Open new attempt", exact: true })
        .click();
      await expect(
        page.getByTestId("operational-outcome").filter({ visible: true }),
      ).toHaveText("Done");
      const state = await withE2EDb(async (pool) => ({
        successors: (
          await pool.query(
            "SELECT count(*)::int amount FROM runs WHERE retry_of_run_id=$1",
            [source.runId],
          )
        ).rows[0].amount,
        runner: (
          await pool.query(
            "SELECT runner_override_id FROM agent_project_links WHERE project_id=$1 AND agent_id=$2",
            [projectId, operationId],
          )
        ).rows[0].runner_override_id,
      }));

      expect(state).toEqual({ successors: 1, runner: bad });

      const pendingSources: string[] = [];

      for (let index = 0; index < 2; index++) {
        const failedLaunch = await page.request.post(
          `/api/projects/${slug}/agents/${encodeURIComponent(operationId)}/launch`,
          { headers: { Origin: new URL(baseURL!).origin }, data: {} },
        );

        expect(failedLaunch.status()).toBe(202);
        pendingSources.push(
          ((await failedLaunch.json()) as { runId: string }).runId,
        );
      }
      await expect
        .poll(
          () =>
            withE2EDb(
              async (pool) =>
                (
                  await pool.query(
                    "SELECT count(*)::integer AS amount FROM runs WHERE id=ANY($1::text[]) AND status='Failed'",
                    [pendingSources],
                  )
                ).rows[0].amount,
            ),
          { timeout: 30000 },
        )
        .toBe(2);
      await page.goto(
        `/projects/${slug}/agents/${encodeURIComponent(operationId)}?tab=settings`,
      );
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      const settingsDialog = page.getByRole("dialog");

      await expect(settingsDialog).toBeVisible();
      await chooseSelectOption(settingsDialog, /Runner override/u, {
        value: good,
      });
      await settingsDialog
        .getByRole("button", { name: "Save", exact: true })
        .click();
      const batch = page.getByTestId("agent-retry-batch-dialog");

      await expect(batch).toBeVisible();
      await expectSelectedOption(batch, /Runner for this batch/u, good);
      await expect(batch.locator('input[type="checkbox"]:checked')).toHaveCount(
        2,
      );
      expect(
        await withE2EDb(
          async (pool) =>
            (
              await pool.query(
                "SELECT count(*)::integer AS amount FROM runs WHERE retry_of_run_id=ANY($1::text[])",
                [pendingSources],
              )
            ).rows[0].amount,
        ),
      ).toBe(0);
      const acceptedIntents = new Map<string, string>();
      let pendingIds = [...pendingSources];
      let lastAcceptedCount = 0;

      // A preview can expire at a time bucket boundary. Only that explicit
      // stale-preview refusal allows a new confirmation, never a failed intent.
      for (let attempt = 0; attempt < 3; attempt++) {
        const response = await confirmRetry(
          batch.getByRole("button", {
            name: `Start eligible work (${pendingIds.length})`,
            exact: true,
          }),
          `/api/projects/${slug}/agents/${encodeURIComponent(operationId)}/retry`,
        );
        const { items } = (await response.json()) as AgentRetryBatchResult;

        expect(response.status()).toBe(
          items.some((item) => item.state === "accepted") ? 202 : 200,
        );
        expect(items.map((item) => item.runId).sort()).toEqual(
          [...pendingIds].sort(),
        );
        const stale = items.filter(
          (item) => item.reason === "retry_preview_stale",
        );

        for (const item of items) {
          if (stale.includes(item)) expect(item.state).toBe("refused");
          else {
            expect(item.state, JSON.stringify(item)).toBe("accepted");
            if (!item.receipt || item.receipt.sourceRunId !== item.runId)
              throw new Error(`Missing batch retry receipt for ${item.runId}`);
            acceptedIntents.set(item.runId, item.receipt.retryIntentId);
          }
        }
        lastAcceptedCount = items.length - stale.length;
        pendingIds = stale.map((item) => item.runId);
        if (pendingIds.length === 0) break;
        await batch
          .getByRole("button", { name: "Refresh this batch preview" })
          .click();
      }
      expect(pendingIds).toEqual([]);
      expect([...acceptedIntents.keys()].sort()).toEqual(
        [...pendingSources].sort(),
      );
      await expect
        .poll(
          async () => {
            const results = await withE2EDb(async (pool) => {
              const result = await pool.query<{
                id: string;
                source: string;
                state: string;
                reason: string | null;
                status: string | null;
                successors: number;
              }>(
                `SELECT i.id, i.source_run_id AS source, i.state, i.refusal_reason AS reason, r.status,
                    (SELECT count(*)::integer FROM runs child WHERE child.retry_of_run_id=i.source_run_id) AS successors
             FROM agent_retry_intents i
             LEFT JOIN runs r ON r.id=i.created_run_id AND r.retry_of_run_id=i.source_run_id
             WHERE i.id=ANY($1::text[]) ORDER BY i.source_run_id`,
                [[...acceptedIntents.values()]],
              );

              return result.rows;
            });

            for (const row of results) {
              if (
                row.state === "refused" ||
                row.status === "Failed" ||
                row.status === "Crashed"
              )
                throw new Error(
                  `Batch retry terminated: ${JSON.stringify(results)}`,
                );
            }

            return results;
          },
          { timeout: 30000 },
        )
        .toEqual(
          [...pendingSources].sort().map((source) => ({
            id: acceptedIntents.get(source),
            source,
            state: "launched",
            reason: null,
            status: "Done",
            successors: 1,
          })),
        );
      await batch
        .getByRole("button", { name: "Refresh current data", exact: true })
        .click();
      await expect(
        batch.getByText("New attempt status: Done", { exact: true }),
      ).toHaveCount(lastAcceptedCount);
      expect(
        await withE2EDb(
          async (pool) =>
            (
              await pool.query(
                "SELECT runner_override_id FROM agent_project_links WHERE project_id=$1 AND agent_id=$2",
                [projectId, operationId],
              )
            ).rows[0].runner_override_id,
        ),
      ).toBe(good);
    } finally {
      await withE2EDb(async (pool) => {
        await pool.query(
          "UPDATE agent_project_links SET enabled=false WHERE project_id=$1 AND agent_id=$2",
          [projectId, operationId],
        );
        await pool.query("UPDATE agents SET enabled=false WHERE id=$1", [
          operationId,
        ]);
      });
    }
  });

  test("E2E-UIB-15 E2E-UX-04 optional selector assessment preserves history and successful Triager automatically queues the selected Flow", async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(90_000);
    await context.addCookies([
      { name: "NEXT_LOCALE", value: "en", url: baseURL! },
    ]);
    await tickAutomaticLaunchScheduler(page);
    await withE2EDb((pool) =>
      pool.query(
        "UPDATE projects SET task_qualification_override='required' WHERE id=$1",
        [projectId],
      ),
    );
    const created = await page.request.post(`/api/projects/${slug}/tasks`, {
      headers: { Origin: new URL(baseURL!).origin },
      data: {
        title: "Capture only current requests",
        prompt:
          "Original issue body: implement an explicit current behavior. Acceptance: preserve source and return a verified receipt.",
      },
    });

    expect(created.status()).toBe(201);
    const task = (await created.json()) as { taskId: string; number: number };

    // An unconfigured incoming request has no manual execution settings yet.
    await page.goto(`/projects/${slug}`);
    await expect(
      page
        .getByText("Capture only current requests", { exact: true })
        .filter({ visible: true }),
    ).toHaveCount(0);
    await page.goto(`/projects/${slug}?tab=incoming`);
    await expect(
      page.getByTestId("incoming-request").filter({ visible: true }),
    ).toHaveCount(1);
    await page
      .getByTestId("incoming-request")
      .filter({ visible: true })
      .getByRole("link")
      .click();
    const panel = page
      .getByTestId("task-qualification")
      .filter({ visible: true });

    await expect(panel).toContainText("Not assessed");
    await panel.getByText("Record a human assessment", { exact: true }).click();
    const assessment = page.getByTestId("task-qualification-dialog");

    await assessment
      .getByRole("button", { name: "Save reviewed assessment", exact: true })
      .click();
    await expect(assessment).toContainText(
      "This assessment is optional. Manual Launch is a separate action and does not require this form.",
    );
    await expect(assessment.getByRole("alert")).toContainText(
      "Complete the highlighted field and explain your assessment.",
    );
    await expect(
      assessment.getByLabel("Evidence IDs, separated by commas", {
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(assessment.getByLabel(/Reason codes|commit SHA/i)).toHaveCount(
      0,
    );
    await chooseSelectOption(assessment, /Assessment decision/u, {
      value: "ready",
    });
    await chooseSelectOption(assessment, /Task evidence/u, {
      value: task.taskId,
    });
    await assessment
      .getByRole("button", { name: "Add task evidence", exact: true })
      .click();
    await assessment
      .getByRole("button", { name: "Browse repository files", exact: true })
      .click();
    await assessment
      .getByRole("button", { name: "+ README.md", exact: true })
      .click();
    // Target each dimension fieldset; the outer disabled fieldset is excluded by legend.
    const dimensions = [
      "Goal and scope",
      "Acceptance criteria",
      "Internal consistency",
      "Constraints and dependencies",
      "Strong duplicates",
      "Current relevance",
      "Bug evidence",
    ];

    for (const dimension of dimensions) {
      const check = assessment.getByRole("group", {
        name: dimension,
        exact: true,
      });

      await chooseSelectOption(check, /Check result/u, {
        value: dimension === "Bug evidence" ? "not_applicable" : "pass",
      });
      await check
        .getByLabel("Rationale", { exact: true })
        .fill(
          dimension === "Bug evidence"
            ? "Feature request; bug reproduction is not applicable."
            : "Reviewed the precise request against README.md at the checked repository target.",
        );
      if (dimension !== "Bug evidence") {
        for (const name of ["README.md", /Capture only current requests/u]) {
          const checkbox = check.getByRole("checkbox", { name, exact: true });

          await checkbox.press("Space");
          await expect(checkbox).toBeChecked();
        }
      }
    }
    await assessment
      .getByRole("button", { name: "Save reviewed assessment", exact: true })
      .click();
    const settledSummary = page
      .getByTestId("task-qualification-section")
      .locator("> summary")
      .filter({ hasText: "Ready for accepted backlog", visible: true });

    await settledSummary.click();
    await expect(
      panel.getByText("Assessment saved.", { exact: true }),
    ).toBeVisible();
    await expect(panel).toContainText("Ready for accepted backlog");
    await panel
      .getByText("Complete structured assessment", { exact: true })
      .click();
    await expect(panel.locator("pre")).toContainText('"id": "evidence-1"');
    await expect(panel.locator("pre")).toContainText('"id": "evidence-2"');
    await expect(panel.locator("pre")).toContainText("README.md");
    const manualAssessment = await withE2EDb(async (pool) => ({
      assessments: (
        await pool.query(
          "SELECT author_kind,publication_state FROM task_qualifications WHERE task_id=$1",
          [task.taskId],
        )
      ).rows,
      runs: (
        await pool.query("SELECT id FROM runs WHERE task_id=$1", [task.taskId])
      ).rows,
      intents: (
        await pool.query(
          "SELECT id FROM task_launch_intents WHERE task_id=$1",
          [task.taskId],
        )
      ).rows,
    }));

    expect(manualAssessment).toEqual({
      assessments: [{ author_kind: "user", publication_state: "accepted" }],
      runs: [],
      intents: [],
    });
    await page.goto(`/projects/${slug}?tab=incoming`);
    await expect(
      page.getByTestId("incoming-request").filter({ visible: true }),
    ).toHaveCount(0);
    await page.goto(`/projects/${slug}`);
    await expect(
      page
        .getByText("Capture only current requests", { exact: true })
        .filter({ visible: true }),
    ).toBeVisible();
    const options = await page.request.get(
      `/api/runs/launch-options?taskId=${task.taskId}`,
    );

    expect(options.status()).toBe(200);
    const currentInput = (await options.json()) as {
      task: { revision: number };
    };
    const edited = await page.request.patch(
      `/api/projects/${slug}/tasks/${task.number}`,
      {
        headers: { Origin: new URL(baseURL!).origin },
        data: {
          expectedRevision: currentInput.task.revision,
          prompt:
            "Original issue body: implement an explicit current behavior. Acceptance: preserve source and return a verified receipt. New constraint requiring reassessment.",
        },
      },
    );

    expect(edited.status()).toBe(200);
    await page.goto(`/projects/${slug}?tab=incoming`);
    await expect(
      page.getByTestId("incoming-request").filter({ visible: true }),
    ).toHaveCount(1);
    await page
      .getByTestId("incoming-request")
      .filter({ visible: true })
      .getByRole("link")
      .click();
    await expect(
      page.getByTestId("task-qualification").filter({ visible: true }),
    ).toContainText("Assessment is stale");
    const stalePanel = page
      .getByTestId("task-qualification")
      .filter({ visible: true });

    await stalePanel
      .getByRole("button", { name: "View assessment evidence", exact: true })
      .click();
    await expect(stalePanel).toContainText("Accepted assessment");
    await stalePanel
      .getByText("Complete structured assessment", { exact: true })
      .click();
    await expect(stalePanel.locator("pre")).toContainText('"id": "evidence-2"');
    await withE2EDb((pool) =>
      pool.query(
        "UPDATE runs SET status='Abandoned',ended_at=now() WHERE id=ANY($1::text[])",
        [activeIds],
      ),
    );
    const qualifierPackage = randomUUID();
    const qualifierId = `fixture-qualifier-${projectId.slice(0, 8)}:triager`;
    const qualifierName = qualifierId.split(":")[0];
    const root = `/tmp/${slug}/qualifier`;
    const deliveryFlowId = randomUUID();
    const deliveryRevisionId = randomUUID();
    const deliveryRoot = `/tmp/${slug}/delivery`;
    const deliveryManifest = {
      schemaVersion: 1,
      name: "Selected delivery fixture",
      nodes: [
        {
          id: "check",
          type: "cli",
          action: { command: "true" },
          transitions: { success: "done" },
        },
      ],
    };

    await mkdir(deliveryRoot, { recursive: true });
    await cp("test-support/fixtures/operational-core", root, {
      recursive: true,
    });
    const runner = PLATFORM_DEFAULT_RUNNER_ID;

    await withE2EDb(async (pool) => {
      // Seed only new fixture catalog entries; task settings and automation are
      // selected below through their authenticated HTTP control-plane APIs.
      await pool.query(
        "INSERT INTO flow_revisions(id,flow_ref_id,source,version_label,resolved_revision,manifest_digest,manifest,schema_version,installed_path,setup_status,package_status,exec_trust) VALUES($1,$2,'fixture','v1',$3,$4,$5,1,$6,'not_required','Installed','trusted')",
        [
          deliveryRevisionId,
          deliveryFlowId,
          "c".repeat(40),
          "c".repeat(64),
          JSON.stringify(deliveryManifest),
          deliveryRoot,
        ],
      );
      await pool.query(
        "INSERT INTO flows(id,project_id,flow_ref_id,source,version,installed_path,manifest,schema_version,enabled_revision_id,enablement_state,trust_status) VALUES($1,$2,$1,'fixture','v1',$3,$4,1,$5,'Enabled','trusted')",
        [
          deliveryFlowId,
          projectId,
          deliveryRoot,
          JSON.stringify(deliveryManifest),
          deliveryRevisionId,
        ],
      );
      await pool.query(
        "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,$2,$3,'v1',$4,$5,'fixture',$2,'Installed','trusted')",
        [
          qualifierPackage,
          root,
          qualifierName,
          "b".repeat(40),
          JSON.stringify({
            spec: {
              schemaVersion: 1,
              name: qualifierName,
              flows: [],
              capabilities: [{ id: "core-bundle", path: "capability" }],
              compat: { engine_min: "3.10.0" },
            },
            inventory: {
              skills: ["task-qualification", "github-issue-intake"],
              agents: [],
              platformAgents: ["triager"],
            },
          }),
        ],
      );
      await pool.query(
        "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,$4)",
        [randomUUID(), projectId, qualifierPackage, qualifierName],
      );
      await pool.query(
        "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,workspace_ref,mode,triggers,risk_tier,source_path,kind,completion_contract,task_qualification) VALUES($1,$2,'v1','git','Qualifier','Controlled core qualifier','repo_read','task_target','session','[\"manual\"]','read_only',$3,'operational','{\"contract\":\"operational_v1\"}','{\"contract\":\"v1\",\"role\":\"qualifier\"}')",
        [qualifierId, qualifierName, `${root}/maister-agents/triager.md`],
      );
      await pool.query(
        "INSERT INTO agent_project_links(id,project_id,agent_id,runner_override_id) VALUES($1,$2,$3,$4)",
        [randomUUID(), projectId, qualifierId, runner],
      );
    });
    const configured = await page.request.patch(
      `/api/projects/${slug}/tasks/${task.number}`,
      {
        headers: { Origin: new URL(baseURL!).origin },
        data: { flowId: deliveryFlowId, runnerId: runner },
      },
    );

    expect(configured.status()).toBe(200);
    const bindings = await page.request.get(`/api/projects/${slug}/agents`);

    expect(bindings.status()).toBe(200);
    const {
      attached,
    }: {
      attached: { agent: { id: string }; review: BindingReview }[];
    } = await bindings.json();
    const binding = attached.find(({ agent }) => agent.id === qualifierId);

    if (!binding?.review) throw new Error("Missing qualifier binding review");
    const automation = await page.request.patch(
      `/api/projects/${slug}/agents/${encodeURIComponent(qualifierId)}`,
      {
        headers: { Origin: new URL(baseURL!).origin },
        data: {
          review: binding.review,
          configValues: { auto_enqueue: "always" },
        },
      },
    );

    expect(automation.status()).toBe(200);
    await page.goto(`/projects/${slug}`);
    // Configured manual work stays visible even while its assessment is stale.
    await expect(
      page
        .getByText("Capture only current requests", { exact: true })
        .filter({ visible: true }),
    ).toBeVisible();
    await page.goto(`/projects/${slug}/tasks/${task.number}`);
    await expect(
      page.getByTestId("task-qualification").filter({ visible: true }),
    ).toContainText("Assessment is stale");
    expect(
      await withE2EDb(
        async (pool) =>
          (
            await pool.query(
              "SELECT id FROM task_launch_intents WHERE task_id=$1",
              [task.taskId],
            )
          ).rows,
      ),
    ).toEqual([]);
    const launch = await page.request.post(
      `/api/projects/${slug}/agents/${encodeURIComponent(qualifierId)}/launch`,
      {
        headers: { Origin: new URL(baseURL!).origin },
        data: { taskId: task.taskId },
      },
    );

    expect(launch.status()).toBe(202);
    const qualifier = (await launch.json()) as { runId: string };

    await expect
      .poll(
        () =>
          withE2EDb(async (pool) => {
            const state = (
              await pool.query(
                "SELECT r.status,r.operational_terminal,(SELECT jsonb_agg(jsonb_build_object('kind',kind,'payload',payload)) FROM domain_events WHERE run_id=r.id) AS evidence,(SELECT count(*)::int FROM task_qualifications q WHERE q.author_run_id=r.id AND q.publication_state='candidate') AS candidates FROM runs r WHERE r.id=$1",
                [qualifier.runId],
              )
            ).rows[0];

            if (state.status === "Failed")
              throw new Error(
                `Controlled qualifier failed: ${JSON.stringify(state)}`,
              );

            return state;
          }),
        { timeout: 15000 },
      )
      .toMatchObject({ status: "Running", candidates: 1 });
    const sessionRecords = readStubSessionRecords(STUB_SESSIONS_DIR);
    const qualifierSession = sessionRecords.find(
      (record) => record.request.runId === qualifier.runId,
    );

    expect(qualifierSession?.request).toMatchObject({
      agentKind: "operational",
      readOnlySession: true,
    });
    expect(qualifierSession?.request.autoApprovePermissions).not.toBe(true);
    const held = await withE2EDb(
      async (pool) =>
        (
          await pool.query(
            "SELECT current_qualification_id,launch_mode FROM tasks WHERE id=$1",
            [task.taskId],
          )
        ).rows[0],
    );

    expect(held).toMatchObject({ current_qualification_id: null });
    expect(held.launch_mode).not.toBe("auto");
    expect(
      await withE2EDb(
        async (pool) =>
          (
            await pool.query(
              "SELECT id FROM task_launch_intents WHERE task_id=$1",
              [task.taskId],
            )
          ).rows,
      ),
    ).toEqual([]);
    await page.reload();
    await expect(
      page.getByTestId("task-qualification").filter({ visible: true }),
    ).toContainText("Agent assessment pending validated run completion");
    await writeFile(
      `${STUB_SESSIONS_DIR}/${qualifier.runId}.qualification-release`,
      "release",
    );
    await expect
      .poll(
        () =>
          withE2EDb(
            async (pool) =>
              (
                await pool.query(
                  "SELECT status,operational_terminal FROM runs WHERE id=$1",
                  [qualifier.runId],
                )
              ).rows[0],
          ),
        { timeout: 15000 },
      )
      .toMatchObject({
        status: "Done",
        operational_terminal: {
          successful: true,
          validation: "valid",
          integrity: "clean",
        },
      });
    const published = await withE2EDb(
      async (pool) =>
        (
          await pool.query(
            "SELECT q.publication_state,q.value->>'decision' AS decision,q.evidence_sha,r.task_qualification_snapshot->>'sha' AS pinned_sha FROM task_qualifications q JOIN runs r ON r.id=q.author_run_id WHERE q.author_run_id=$1",
            [qualifier.runId],
          )
        ).rows,
    );

    expect(published).toEqual([
      {
        publication_state: "accepted",
        decision: "ready",
        evidence_sha: expect.any(String),
        pinned_sha: expect.any(String),
      },
    ]);
    expect(published[0].evidence_sha).toBe(published[0].pinned_sha);
    const automaticIntent = () =>
      withE2EDb(
        async (pool) =>
          (
            await pool.query<{
              basis: string;
              flow_id: string;
              flow_revision_id: string;
            }>(
              "SELECT basis->>'kind' AS basis,settings_snapshot->>'flowId' AS flow_id,settings_snapshot->>'flowRevisionId' AS flow_revision_id FROM task_launch_intents WHERE task_id=$1",
              [task.taskId],
            )
          ).rows,
      );
    const selectedAutomaticIntent = [
      {
        basis: "automatic",
        flow_id: deliveryFlowId,
        flow_revision_id: deliveryRevisionId,
      },
    ];

    // Timers are disabled: clean publication must wake automatic admission.
    await expect
      .poll(automaticIntent, { timeout: 15000 })
      .toEqual(selectedAutomaticIntent);
    // Timers are disabled in this harness. Drive the real token-authorized
    // scheduler twice; rearming through the admin API never edits run evidence.
    for (let attempt = 0; attempt < 2; attempt++) {
      const due = await page.request.patch(
        "/api/admin/scheduler-jobs/auto_launch_triaged.default",
        {
          data: { nextRunAt: new Date(0).toISOString(), enabled: true },
        },
      );

      expect(due.status(), await due.text()).toBe(200);
      await tickAutomaticLaunchScheduler(page);
    }
    await expect
      .poll(automaticIntent, { timeout: 15000 })
      .toEqual(selectedAutomaticIntent);
    await page.goto(`/projects/${slug}?tab=incoming`);
    await expect(
      page.getByTestId("incoming-request").filter({ visible: true }),
    ).toHaveCount(0);
    await context.addCookies([
      { name: "NEXT_LOCALE", value: "ru", url: baseURL! },
    ]);
    await page.goto(`/projects/${slug}/tasks/${task.number}`);
    await expect(
      page
        .getByTestId("task-qualification-section")
        .filter({ visible: true })
        .locator("summary"),
    ).toHaveText("Квалификация · Допущено в бэклог");
    await withE2EDb((pool) =>
      pool.query(
        "INSERT INTO tasks(id,project_id,number,title,prompt,status,qualification_mode) SELECT gen_random_uuid()::text,$1,1000+n,'Held pagination request '||n,'Specific request awaiting its seven checks','Backlog','required' FROM generate_series(1,26) n",
        [projectId],
      ),
    );
    await page.goto(`/projects/${slug}?tab=incoming&incoming_state=unassessed`);
    await expect(
      page.getByTestId("incoming-request").filter({ visible: true }),
    ).toHaveCount(25);
    const nextPage = page.getByRole("link", {
      name: "Страница 2",
      exact: true,
    });

    await expect(nextPage).toHaveAttribute("href", /incoming_state=unassessed/);
    await nextPage.click();
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get("incoming_state") === "unassessed" &&
        url.searchParams.get("page") === "2",
    );
    await expect(
      page.getByTestId("incoming-request").filter({ visible: true }),
    ).toHaveCount(1);
    await expect(nextPage).toHaveAttribute("aria-current", "page");
    await page
      .getByTestId("incoming-requests")
      .getByRole("button", { name: "Сбросить фильтры" })
      .click();
    await expect(page).toHaveURL((url) => url.search === "?tab=incoming");

    await withE2EDb(async (pool) => {
      await pool.query(
        "UPDATE agent_project_links SET enabled=false WHERE project_id=$1 AND agent_id=$2",
        [projectId, qualifierId],
      );
    });
  });
});

async function tickAutomaticLaunchScheduler(page: Page): Promise<void> {
  const tick = await page.request.post(
    "/api/cron/tick?jobKind=auto_launch_triaged",
    {
      headers: {
        Authorization: `Bearer ${process.env.MAISTER_CRON_TOKEN ?? "e2e-cron-token-change-me"}`,
      },
    },
  );

  expect(tick.ok(), await tick.text()).toBe(true);
}
