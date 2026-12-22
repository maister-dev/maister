import type { Browser, Page, Response } from "@playwright/test";
import type { PoolClient } from "pg";

import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { git } from "../test-support/git-fixture";
import { withE2EDb } from "./_seed/db";
import { loadReview } from "./_seed/review-fixtures";
import { activeMemberForCase } from "./_seed/account";
import { loadBrowserBase, loadScratchProject, type E2EUserFixture } from "./_seed/fixtures";

// Inventory and approval share the host registry. Revoking the inventory
// fixture concurrently invalidates the approval page's eligibility ETag.
test.describe.configure({ mode: "default" });

const EMPTY_STORAGE = { cookies: [], origins: [] };

async function withStageDHostFixtureTransaction(
  write: (client: PoolClient) => Promise<void>,
): Promise<void> {
  await withE2EDb(async (pool) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('maister.stage_d_host_registry_writer', 'v1', true)",
      );
      await write(client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });
}

// Chromium has reported net::ERR_ABORTED when entering or leaving the rewritten
// denial page. Retry once and let the status assertion verify the refusal.
async function gotoAcrossRewrite(
  page: Page,
  path: string,
): Promise<Response | null> {
  try {
    return await page.goto(path);
  } catch (error) {
    if (!String(error).includes("ERR_ABORTED")) throw error;

    return await page.goto(path);
  }
}

async function loginAs(browser: Browser, user: E2EUserFixture): Promise<Page> {
  const context = await browser.newContext({ storageState: EMPTY_STORAGE });
  const page = await context.newPage();

  await page.goto("/login");
  await page.locator('input[name="email"]').fill(user.email);
  await page.locator('input[name="password"]').fill(user.password);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), {
    timeout: 60_000,
  });

  return page;
}

test("admin sees event-plane diagnostics, repair evidence, and both rail links", async ({
  page,
  context,
}) => {
  const runId = loadReview("m11a").runId;
  const eventId = randomUUID();
  const generation = randomUUID();
  const consumer = `e2e_projection_poison_${randomUUID()}`;
  // ADR-167 amendment 2026-09-25: a stream row of the spec's own (retired)
  // host, so the stream panel renders the subscriber pause/close cells.
  const streamHostId = randomUUID();
  const streamId = randomUUID();

  await withE2EDb(async (pool) => {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [runId]);
      await client.query(
        `INSERT INTO execution_events (
           id, source, source_key, run_id, event_type, payload_schema,
           occurred_at, received_at, run_sequence, ingest_disposition
         )
         SELECT $1, 'manager', $2, $3, 'session.update', 'maister.e2e.v1',
                clock_timestamp(), clock_timestamp(),
                COALESCE(MAX(run_sequence), -1) + 1, 'accepted'
         FROM execution_events
         WHERE run_id = $3`,
        [eventId, `admin-lag-${eventId}`, runId],
      );
      await client.query(
        `INSERT INTO execution_event_consumers (
           consumer_name, run_id, last_run_sequence, state, poison_event_id,
           last_error, last_served_at
         ) VALUES ($1, $2, NULL, 'poisoned', $3, $4::jsonb, clock_timestamp())`,
        [
          consumer,
          runId,
          eventId,
          JSON.stringify({
            eventId,
            errorGeneration: generation,
            reason: "e2e_projection_failure",
          }),
        ],
      );
      await client.query(
        `INSERT INTO execution_event_consumers(consumer_name, run_id, state)
         SELECT $1 || '-page-' || n, $2, 'poisoned' FROM generate_series(1, 21) n`,
        [consumer, runId],
      );
      await client.query(
        `INSERT INTO execution_hosts (id, host_key, kind, display_name, transport, retired_at)
         VALUES ($1, $2, 'local_direct', 'e2e stream host', '{"kind":"local_direct"}', clock_timestamp())`,
        [streamHostId, `eh_${streamHostId.replaceAll("-", "")}`],
      );
      await client.query(
        `INSERT INTO execution_event_streams (id, execution_host_id, stream_id, state)
         VALUES ($1, $2, $3, 'closed')`,
        [randomUUID(), streamHostId, streamId],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });

  try {
    await page.goto("/admin/execution-host");
    await expect(
      page.getByRole("heading", { name: "Execution host", level: 1 }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Event streams" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Projection consumers" }),
    ).toBeVisible();
    const poisonedConsumer = page
      .getByRole("article")
      .filter({ hasText: consumer });
    const stream = page.getByRole("row").filter({ hasText: streamId });

    await expect(
      poisonedConsumer.getByText("e2e_projection_failure", { exact: true }),
    ).toBeVisible();
    // The e2e supervisor reports no stream telemetry, so the cells read as
    // missing — never as a fabricated zero.
    await expect(stream.getByText("pauses: unavailable")).toBeVisible();
    await expect(stream.getByText("closes: unavailable")).toBeVisible();
    await expect(
      poisonedConsumer.getByText(
        `pnpm --filter maister-web execution:projection:rearm --consumer '${consumer}' --run '${runId}' --event '${eventId}' --cursor 'null' --error-generation '${generation}'`,
        { exact: true },
      ),
    ).toBeVisible();

    const pager = page.getByRole("navigation", { name: "Poisoned consumers" });

    await pager.getByRole("link", { name: "Next page" }).click();
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.has("poisonRun") &&
        url.searchParams.has("poisonConsumer"),
    );
    await pager.getByRole("link", { name: "Previous page" }).click();
    await expect(page).toHaveURL("/admin/execution-host");

    await expect(page.getByTestId("rail-nav-executionHost")).toHaveAttribute(
      "href",
      "/admin/execution-host",
    );
    await page.getByTestId("rail-collapse-toggle").click();
    await expect(
      page.getByTestId("rail-platform-status-collapsed"),
    ).toHaveAttribute("href", "/admin/execution-host");

    await context.addCookies([
      {
        name: "NEXT_LOCALE",
        value: "ru",
        url: page.url(),
      },
    ]);
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Хост выполнения", level: 1 }),
    ).toBeVisible();
    await expect(stream.getByText("паузы: недоступно")).toBeVisible();
    await expect(stream.getByText("закрытия: недоступно")).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId("mobile-rail-toggle").click();
    await expect(
      page
        .getByTestId("mobile-rail-drawer")
        .getByTestId("rail-nav-executionHost"),
    ).toHaveAttribute("href", "/admin/execution-host");
  } finally {
    await withE2EDb(async (pool) => {
      await pool.query(
        "DELETE FROM execution_event_consumers WHERE consumer_name LIKE $1 AND run_id = $2",
        [`${consumer}%`, runId],
      );
      await pool.query("DELETE FROM execution_events WHERE id = $1", [eventId]);
      await pool.query(
        "DELETE FROM execution_event_streams WHERE execution_host_id = $1",
        [streamHostId],
      );
      await pool.query("DELETE FROM execution_hosts WHERE id = $1", [
        streamHostId,
      ]);
    });
  }
});

test("authenticated member receives an HTTP 403 with no platform diagnostics", async ({
  browser,
}) => {
  test.slow();
  const member = await activeMemberForCase(test.info());
  const page = await loginAs(browser, member);

  try {
    // D6 negative FIRST: a member DOES get the coarse platform summary, and it
    // is never a link into the diagnostics page — in either rail state. Asserted
    // before the refusal so the test never navigates off the rewritten document.
    await page.goto("/");
    await expect(page.getByTestId("rail-nav-executionHost")).toHaveCount(0);
    await expect(
      page.getByTestId("rail-platform-status").first(),
    ).toBeVisible();
    await expect(page.getByTestId("rail-platform-status-link")).toHaveCount(0);

    await page.getByTestId("rail-collapse-toggle").click();
    const collapsed = page.getByTestId("rail-platform-status-collapsed");

    await expect(collapsed).toBeVisible();
    await expect(collapsed).not.toHaveAttribute("href", /.*/);

    const response = await gotoAcrossRewrite(page, "/admin/execution-host");

    expect(response?.status()).toBe(403);
    await expect(
      page.getByRole("heading", { name: "Admin access required" }),
    ).toBeVisible();
    await expect(page.getByRole("heading", { name: "Hosts" })).toHaveCount(0);
  } finally {
    await page.context().close();
  }
});

test("E2E-HIN-02 shows an offline supervisor's last build and fallback transport in English and Russian", async ({
  page,
  context,
}) => {
  const hostId = randomUUID();
  const hostKey = `eh_${hostId}`;
  const olderHosts = Array.from({ length: 22 }, () => randomUUID());
  const build = `e2e-${randomUUID()}`;
  const descriptor = {
    source: "enrolled",
    supervisor: { release: "2.1.0", buildId: build, revision: "a".repeat(40) },
    backend: { id: "host-process", version: "1" },
    supportedWireVersions: [1],
    negotiatedWireVersion: 1,
    daemonEnvironment: {
      os: "linux",
      version: "24.04",
      arch: "arm64",
      substrate: "OpenStack VM",
    },
    executionEnvironment: {
      os: "linux",
      version: "24.04",
      arch: "arm64",
      substrate: "OpenStack VM",
    },
    transportFallback: {
      reason: "upgrade_unavailable_observed",
      observedStatus: 403,
    },
  };

  await withStageDHostFixtureTransaction(async (client) => {
    for (const [index, id] of olderHosts.entries()) {
      await client.query(`INSERT INTO execution_hosts (id,host_key,display_name,kind,transport,registered_at)
        VALUES ($1,$2,$3,'outbound','{"kind":"outbound"}',now()-make_interval(days=>$4))`,
        [id, `eh_${id}`, `Inventory history ${id}`, index + 1]);
    }
    await client.query(
      `INSERT INTO execution_hosts (id,host_key,display_name,kind,transport)
        VALUES ($1,$2,'NAT supervisor','outbound','{"kind":"outbound"}')`,
      [hostId, hostKey],
    );
    await client.query(
      `INSERT INTO execution_host_enrollments (host_id,instance_id,store_id)
        VALUES ($1,'fixture-instance',$2)`,
      [hostId, randomUUID()],
    );
    await client.query(
      `INSERT INTO execution_host_credentials (id,host_id,generation,public_key,key_fingerprint,state)
        VALUES ($1,$2,1,'observed-key',$3,'active')`,
      [randomUUID(), hostId, hostId.replaceAll("-", "").repeat(2)],
    );
    await client.query(
      `INSERT INTO execution_host_observations (host_id,observation_id,observed_at,descriptor,owner_slots)
        VALUES ($1,$2,now()-interval '3 minutes',$3,2)`,
      [hostId, randomUUID(), descriptor],
    );
    await client.query(
      `INSERT INTO execution_host_delivery
        (host_id,generation,credential_generation,session_id,boot_id,gateway_id,mode,attempt_id,
          attempt_digest,successor_public_key,last_contact_at,expires_at,closed_at)
        VALUES ($1,1,1,$2,$3,'https-poll-fixture','httpsPoll',$4,$5,'key',
          now()-interval '2 minutes',now()-interval '1 minute',now()-interval '1 minute')`,
      [hostId, randomUUID(), randomUUID(), randomUUID(), "b".repeat(64)],
    );
  });

  try {
    await page.goto("/settings");
    await page.getByRole("link", { name: /^Execution hosts/ }).click();
    await expect(
      page.getByRole("heading", { name: "Enroll an instance supervisor" }),
    ).toBeVisible();
    const row = page.getByRole("row").filter({ hasText: build });
    await expect(row.getByText("Offline", { exact: true })).toBeVisible();
    await expect(row.getByText("Last used: HTTPS long polling")).toBeVisible();
    await expect(
      row.getByText("WebSocket upgrade returned HTTP 403."),
    ).toBeVisible();
    await expect(row.getByText("Slots: 0 / 2")).toBeVisible();
    await expect(
      row.getByText("host-process 1", { exact: true }),
    ).toBeVisible();
    await expect(
      row.getByText("linux · 24.04 · arm64 · OpenStack VM", { exact: true }),
    ).toHaveCount(2);
    await expect(row.getByText(/^Metadata observed /)).toBeVisible();

    await context.addCookies([
      { name: "NEXT_LOCALE", value: "ru", url: page.url() },
    ]);
    await page.reload();
    await expect(row.getByText("Не в сети", { exact: true })).toBeVisible();
    await expect(
      row.getByText("Последний транспорт: Длинные опросы HTTPS"),
    ).toBeVisible();
    await expect(row.getByText("Слоты: 0 / 2")).toBeVisible();
    await expect(row.getByText("Среда выполнения задач")).toBeVisible();
    const revoke = row.getByRole("button", { name: "Отозвать доступ" });
    await revoke.focus();
    await revoke.press("Enter");
    await expect(row.getByRole("status")).toContainText(hostKey);
    await expect(row.getByRole("button", { name: "Подтвердить отзыв" })).toBeFocused();
    await row.getByRole("button", { name: "Назад" }).press("Enter");
    await expect(revoke).toBeFocused();
    const upgradedBuild = `${build}-updated`;
    await withStageDHostFixtureTransaction(async (client) => {
      await client.query("UPDATE execution_host_observations SET descriptor=$2,observed_at=now() WHERE host_id=$1", [
        hostId, { ...descriptor, supervisor: { ...descriptor.supervisor, buildId: upgradedBuild } },
      ]);
    });
    const upgraded = page.getByRole("row").filter({ hasText: upgradedBuild });
    await expect(upgraded).toContainText(hostId);
    await page.getByRole("navigation", { name: "Хосты", exact: true })
      .getByRole("link", { name: "Следующая страница" }).click();
    await expect(page.getByText(`Inventory history ${olderHosts.at(-1)}`, { exact: true })).toBeVisible();
  } finally {
    await withStageDHostFixtureTransaction(async (client) => {
      for (const table of [
        "execution_host_delivery",
        "execution_host_observations",
        "execution_host_credentials",
        "execution_host_enrollments",
      ])
        await client.query(`DELETE FROM ${table} WHERE host_id=$1`, [hostId]);
      await client.query("DELETE FROM execution_hosts WHERE id=$1", [hostId]);
      await client.query("DELETE FROM execution_hosts WHERE id=ANY($1)", [olderHosts]);
    });
  }
});

test("a personal host owner offers and withdraws offline project access through Settings", async ({ page }) => {
  const fixtures = loadBrowserBase();
  const project = loadScratchProject();
  const hostId = randomUUID();
  const label = `Personal supervisor ${hostId}`;
  const source = "https://git.example.test/stage-d/personal-offer.git";
  const renamedSource = "https://git.example.test/stage-d/personal-offer-v2.git";
  const original = await withE2EDb(async (pool) => (await pool.query<{ name: string; repo_url: string | null; main_branch: string }>(
    "SELECT name,repo_url,main_branch FROM projects WHERE id=$1", [project.projectId],
  )).rows[0]);
  if (!original) throw new Error("Missing project fixture for personal execution host");
  const remoteNames = (await git(project.repoPath, "remote")).split("\n");
  const originalOrigin = remoteNames.includes("origin") ? await git(project.repoPath, "remote", "get-url", "origin") : null;
  if (originalOrigin) await git(project.repoPath, "remote", "set-url", "origin", source);
  else await git(project.repoPath, "remote", "add", "origin", source);
  await withStageDHostFixtureTransaction(async (client) => {
    await client.query(`INSERT INTO execution_hosts (id,host_key,display_name,kind,transport)
      VALUES ($1,$2,$3,'outbound','{"kind":"outbound"}')`, [hostId, `eh_${hostId}`, label]);
    await client.query(`INSERT INTO execution_host_enrollments (host_id,instance_id,store_id,owner_user_id)
      VALUES ($1,'fixture-instance',$2,$3)`, [hostId, randomUUID(), fixtures.users.admin.id]);
    await client.query("UPDATE projects SET repo_url=$1 WHERE id=$2", [source, project.projectId]);
  });
  const projectSettings = `/projects/${project.projectSlug}?tab=settings`;
  const ownerPage = await page.context().newPage();
  async function selectProject(): Promise<void> {
    const settings = ownerPage.getByRole("heading", { name: "Personal execution hosts" }).locator("..");
    await settings.getByRole("button", { name: /\bProject$/u }).click();
    await ownerPage.getByRole("option", { name: original.name, exact: true }).click();
  }
  try {
    await page.goto(projectSettings);
    const hostSettings = page.getByRole("region", { name: "Execution hosts", exact: true });
    await expect(page.getByRole("button", { name: "Default placement" })).toBeVisible();
    await expect(page.getByText(label, { exact: true })).toHaveCount(0);
    await ownerPage.goto("/settings");
    await selectProject();
    await ownerPage.getByRole("button", { name: "Offer to a project" }).click();
    await expect(ownerPage.getByRole("button", { name: "Withdraw offer" })).toBeVisible();

    const row = page.getByRole("listitem").filter({ hasText: label });
    await expect(hostSettings.getByText(source, { exact: true })).toBeVisible();
    const approval = row.getByRole("button", { name: "Approve repository access" });
    await approval.focus();
    await approval.press("Enter");
    await expect(row.getByText("Approved · waiting for the supervisor to apply the binding", { exact: true })).toBeVisible();
    await git(project.repoPath, "remote", "set-url", "origin", renamedSource);
    await withStageDHostFixtureTransaction(async (client) => {
      await client.query("UPDATE projects SET repo_url=$1, main_branch='supervisor-approved' WHERE id=$2", [renamedSource, project.projectId]);
    });
    await expect(row.getByText("The repository changed and needs a new approval")).toBeVisible();
    const activeGrants = await withE2EDb(async (pool) => pool.query(
      "SELECT revision FROM execution_host_project_grants WHERE host_id=$1 AND project_id=$2 AND revoked_at IS NULL",
      [hostId, project.projectId],
    ));
    expect(activeGrants.rows).toEqual([]);
    await expect(hostSettings.getByText(renamedSource, { exact: true })).toBeVisible();
    await expect(hostSettings.getByText("refs/heads/supervisor-approved", { exact: true })).toBeVisible();
    await page.context().addCookies([{ name: "NEXT_LOCALE", value: "ru", url: page.url() }]);
    await page.reload();
    const russianSettings = page.getByRole("region", { name: "Хосты выполнения", exact: true });
    await expect(russianSettings.getByText(renamedSource, { exact: true })).toBeVisible();
    await expect(russianSettings.getByText("refs/heads/supervisor-approved", { exact: true })).toBeVisible();
    const reapprove = row.getByRole("button", { name: "Одобрить текущую ревизию репозитория" });
    await reapprove.focus();
    await reapprove.press("Enter");
    await expect(row.getByText("Доступ разрешён · ожидается подтверждение супервизора", { exact: true })).toBeVisible();

    await ownerPage.getByRole("button", { name: "Withdraw offer" }).click();
    const confirmation = ownerPage.getByRole("dialog", { name: "Withdraw offer" });
    await expect(confirmation).toContainText(label);
    await confirmation.getByRole("button", { name: "Withdraw offer" }).click();
    await expect(ownerPage.getByText("The offer and its project access were withdrawn.")).toBeVisible();
    await expect(row).toHaveCount(0);
  } finally {
    await ownerPage.close();
    if (originalOrigin) await git(project.repoPath, "remote", "set-url", "origin", originalOrigin);
    else await git(project.repoPath, "remote", "remove", "origin");
    await withStageDHostFixtureTransaction(async (client) => {
      await client.query("UPDATE projects SET repo_url=$1, main_branch=$2 WHERE id=$3",
        [original.repo_url, original.main_branch, project.projectId]);
      await client.query("DELETE FROM execution_host_project_grants WHERE host_id=$1", [hostId]);
      await client.query("DELETE FROM execution_host_project_offers WHERE host_id=$1", [hostId]);
      await client.query("DELETE FROM execution_host_enrollments WHERE host_id=$1", [hostId]);
      await client.query("DELETE FROM execution_hosts WHERE id=$1", [hostId]);
    });
  }
});

test("E2E-RPW-12 a personal owner can refuse inspection, while only the creator sees registration status after reload", async ({ page, browser }) => {
  const hostId = randomUUID();
  const label = "Registration host " + hostId.slice(0, 8);
  const storeId = randomUUID();
  const owner = await activeMemberForCase(test.info());
  const locator = "git@example.test:team/private.git";
  await withStageDHostFixtureTransaction(async (client) => {
    await client.query(`INSERT INTO execution_hosts (id,host_key,display_name,kind,transport)
      VALUES ($1,$2,$3,'outbound','{"kind":"outbound"}')`, [hostId, `eh_${hostId}`, label]);
    await client.query(`INSERT INTO execution_host_enrollments (host_id,instance_id,store_id,owner_user_id)
      VALUES ($1,'fixture-instance',$2,$3)`, [hostId, storeId, owner.id]);
  });
  const ownerPage = await loginAs(browser, owner);
  try {
    await page.goto("/projects/new");
    await page.getByRole("radio", { name: "Remote host" }).click();
    await page.getByRole("button", { name: /Execution host\*$/u }).click();
    await page.getByRole("option", { name: new RegExp(label) }).click();
    await page.getByRole("textbox", { name: "Git address on the host" }).fill(locator);
    await expect(page.locator("input[name=token],input[name=target]")).toHaveCount(0);
    const request = page.waitForRequest(req => req.url().endsWith("/api/projects/registrations") && req.method() === "POST");
    const watch = page.waitForResponse(res => /\/registrations\/[^/]+\/stream\?/.test(res.url()));
    await page.getByRole("button", { name: "Inspect repository" }).press("Enter");
    expect((await watch).status()).toBe(200);
    expect((await request).postDataJSON()).toEqual({ hostId, locator, idempotencyKey: expect.any(String) });
    await expect(page).toHaveURL(/\/projects\/new\?registration=/);
    const id = new URL(page.url()).searchParams.get("registration");
    const path = "/projects/new/consent/" + id;
    await expect(page.getByRole("link", { name: path })).toHaveAttribute("href", path);
    expect((await page.request.get(`/api/projects/registrations/${id}/consent`)).status()).toBe(404);
    expect((await ownerPage.request.get(`/api/projects/registrations/${id}/stream`)).status()).toBe(403);
    await ownerPage.goto(path);
    const review = ownerPage.locator("section").filter({ hasText: locator });
    await expect(review).toContainText(loadBrowserBase().users.admin.email);
    await expect(review).toContainText(label);
    await expect(review).toContainText(storeId);
    await expect(review).not.toContainText(loadBrowserBase().users.admin.id);
    await expect(review.locator("time")).toHaveAttribute("datetime", /Z$/);
    await expect(review.locator("time")).not.toHaveText(/T\d\d:\d\d:.*Z/);
    await expect(ownerPage.getByRole("button", { name: "Revoke permission" })).toHaveCount(0);
    await expect(ownerPage.getByText(locator, { exact: true })).toBeVisible();
    await expect(ownerPage.getByRole("button", { name: "Allow inspection" })).toBeVisible();
    const decline = ownerPage.waitForRequest(req => req.method() === "POST" && req.url().endsWith(`/${id}/consent`));
    await ownerPage.getByRole("button", { name: "Decline" }).click();
    expect((await decline).postDataJSON()).toMatchObject({ intentId: id, decision: "revoke", previewRevision: 1 });
    await expect(ownerPage.getByText("Inspection declined.")).toBeVisible();
    await expect(ownerPage.getByText(locator, { exact: true })).toHaveCount(0);
    const cancelled = page.getByRole("status").filter({ hasText: "Registration cancelled." });
    await expect(cancelled).toBeVisible();
    await expect(cancelled).toBeFocused();
    await page.context().addCookies([{ name: "NEXT_LOCALE", value: "ru", url: page.url() }]);
    await page.reload();
    await expect(page.getByRole("status").filter({ hasText: "Регистрация отменена." })).toBeVisible();
  } finally {
    await ownerPage.context().close();
    await withStageDHostFixtureTransaction(async (client) => {
      await client.query("SELECT set_config('maister.remote_project_ops_writer','v1',true)");
      await client.query("DELETE FROM project_registration_intents WHERE execution_host_id=$1", [hostId]);
      await client.query("DELETE FROM execution_host_enrollments WHERE host_id=$1", [hostId]);
      await client.query("DELETE FROM execution_hosts WHERE id=$1", [hostId]);
    });
  }
});

test("a live-demoted admin session loses access before diagnostic reads", async ({
  browser,
}) => {
  test.slow();
  const fixture = loadBrowserBase().users.admin;
  const userId = randomUUID();
  const user = {
    id: userId,
    email: `execution-host-demotion-${userId}@example.test`,
    name: "Execution Host Demotion",
    password: fixture.password,
  };

  await withE2EDb(async (pool) => {
    await pool.query(
      `INSERT INTO users (
         id, name, email, password_hash, role, account_status,
         must_change_password
       )
       SELECT $1, $2, $3, password_hash, 'admin', 'active', false
       FROM users
       WHERE id = $4`,
      [user.id, user.name, user.email, fixture.id],
    );
  });
  const page = await loginAs(browser, user);

  try {
    const streamPath = "**/api/admin/execution-hosts/stream";
    // Let the failed stream's authorization probe finish before changing the role.
    const initialProbe = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/admin/execution-hosts" && response.status() === 200,
    );
    await page.route(streamPath, (route) => route.abort("failed"));
    const allowed = await page.goto("/admin/execution-host");

    expect(allowed?.status()).toBe(200);
    await expect(
      page.getByRole("heading", { name: "Execution host", level: 1 }),
    ).toBeVisible();
    await expect(page.getByText("Live updates are disconnected. The last observed host information is shown.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Hosts" })).toBeVisible();
    await initialProbe;

    await withE2EDb(async (pool) => {
      await pool.query("UPDATE users SET role = 'member' WHERE id = $1", [
        user.id,
      ]);
    });
    // Rejected EventSource connections can close without a Playwright request event.
    // Verify the browser's authorization decision and both authenticated endpoints.
    await page.unroute(streamPath);
    await page.getByRole("button", { name: "Reconnect inventory" }).click();
    await expect(
      page.getByRole("heading", { name: "Admin access required" }),
    ).toBeVisible();
    await expect(page.getByRole("heading", { name: "Hosts" })).toHaveCount(0);
    const stream = await page.request.get("/api/admin/execution-hosts/stream", {
      timeout: 5_000,
    });
    const inventory = await page.request.get("/api/admin/execution-hosts?limit=1");

    expect(stream.status()).toBe(403);
    expect(inventory.status()).toBe(403);
  } finally {
    try {
      await page.context().close();
    } finally {
      await withE2EDb(async (pool) => {
        await pool.query("DELETE FROM users WHERE id = $1", [user.id]);
      });
    }
  }
});
