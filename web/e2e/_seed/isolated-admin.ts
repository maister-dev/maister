import { randomUUID } from "node:crypto";

import { test as base } from "@playwright/test";

import { withE2EDb } from "./db";
import { loadFixtures } from "./fixtures";

export const test = base.extend({
  page: async ({ page }, provide) => {
    const source = loadFixtures().users.admin;
    const id = randomUUID();
    const email = `isolated-admin-${id}@example.test`;

    await withE2EDb((pool) =>
      pool.query(
        `INSERT INTO users (id, email, name, password_hash, role, account_status, must_change_password)
         SELECT $1, $2, 'Isolated E2E Admin', password_hash, 'admin', 'active', false
         FROM users WHERE id = $3`,
        [id, email, source.id],
      ),
    );
    await page.context().clearCookies();
    await page.goto("/login");
    await page.locator('input[name="email"]').fill(email);
    await page.locator('input[name="password"]').fill(source.password);
    await page.locator('form button[type="submit"]').click();
    await page.waitForURL((url) => !url.pathname.startsWith("/login"));
    await provide(page);
  },
});
