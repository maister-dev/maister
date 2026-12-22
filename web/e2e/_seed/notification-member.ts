import type { Browser, Page } from "@playwright/test";

import { test as base } from "@playwright/test";

import { withE2EDb } from "./db";
import { loadBrowserBase } from "./fixtures";
import { scenarioNamespace } from "./scenario-namespace";
import { insertUser } from "./users";

async function withNotificationMember(
  browser: Browser,
  namespace: string,
  provide: (page: Page) => Promise<void>,
): Promise<void> {
  await using resources = new AsyncDisposableStack();
  const password = loadBrowserBase().adminPassword;
  const member = await withE2EDb((pool) =>
    insertUser(pool, {
      name: "Notification member " + namespace,
      email: "notifications-" + namespace + "@example.test",
      password,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    }),
  );

  resources.defer(() =>
    withE2EDb(async (pool) => {
      const result = await pool.query(
        "DELETE FROM users WHERE id = $1 AND email = $2",
        [member.id, member.email],
      );

      if (result.rowCount !== 1)
        throw new Error(
          "Missing notification member during cleanup: " + member.id,
        );
    }),
  );
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    permissions: ["notifications"],
  });

  resources.defer(() => context.close());
  // Headless Chromium can report denied despite the context grant. Both
  // accounts must see the enabled panel for the ownership check to mean anything.
  await context.addInitScript(() => {
    Object.defineProperty(Notification, "permission", {
      configurable: true,
      get: () => "granted",
    });
  });
  const page = await context.newPage();

  await page.goto("/login");
  await page.locator('input[name="email"]').fill(member.email);
  await page.locator('input[name="password"]').fill(member.password);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), {
    timeout: 60_000,
  });
  await provide(page);
}

export const test = base.extend<{ memberPage: Page; otherMemberPage: Page }>({
  memberPage: async ({ browser }, provide, info) =>
    withNotificationMember(browser, scenarioNamespace(info), provide),
  otherMemberPage: async ({ browser }, provide, info) =>
    withNotificationMember(
      browser,
      "other-" + scenarioNamespace(info),
      provide,
    ),
});
