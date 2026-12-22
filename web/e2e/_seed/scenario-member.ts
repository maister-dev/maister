import type { Page } from "@playwright/test";
import type { E2EUserFixture } from "./fixtures";

import { withE2EDb } from "./db";
import { loadBrowserBase } from "./fixtures";
import { insertUser } from "./users";

export async function createScenarioMember(
  namespace: string,
): Promise<E2EUserFixture & AsyncDisposable> {
  const member = await withE2EDb((pool) =>
    insertUser(pool, {
      name: "Scenario member " + namespace,
      email: namespace + "@example.test",
      password: loadBrowserBase().adminPassword,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    }),
  );

  return {
    ...member,
    async [Symbol.asyncDispose](): Promise<void> {
      await withE2EDb(async (pool) => {
        const result = await pool.query(
          "DELETE FROM users WHERE id = $1 AND email = $2",
          [member.id, member.email],
        );

        if (result.rowCount !== 1)
          throw new Error(
            "Missing scenario member during cleanup: " + member.id,
          );
      });
    },
  };
}

export async function signInMember(
  page: Page,
  member: E2EUserFixture,
): Promise<void> {
  await page.goto("/login");
  await page.locator('input[name="email"]').fill(member.email);
  await page.locator('input[name="password"]').fill(member.password);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), {
    timeout: 60_000,
  });
}
