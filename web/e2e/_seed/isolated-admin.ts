import type { Page } from "@playwright/test";

import { randomUUID } from "node:crypto";

import { test as base } from "@playwright/test";

import { withE2EDb } from "./db";
import { loadBrowserBase } from "./fixtures";

export async function signInIsolatedAdmin(page: Page): Promise<string> {
  const source = loadBrowserBase().users.admin;
  const id = randomUUID();
  const email = `isolated-admin-${id}@example.test`;

  const created = await withE2EDb((pool) =>
    pool.query(
      `INSERT INTO users (id, email, name, password_hash, role, account_status, must_change_password)
         SELECT $1, $2, 'Isolated E2E Admin', password_hash, 'admin', 'active', false
         FROM users WHERE id = $3`,
      [id, email, source.id],
    ),
  );

  if (created.rowCount !== 1)
    throw new Error("Missing bootstrap admin for isolated sign-in");
  await page.context().clearCookies();
  await page.goto("/login");
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(source.password);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));

  return id;
}

export const test = base.extend({
  page: async ({ page }, provide) => {
    await signInIsolatedAdmin(page);
    await provide(page);
  },
});
