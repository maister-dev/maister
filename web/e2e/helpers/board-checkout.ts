import type { Locator } from "@playwright/test";

import { expect } from "@playwright/test";

/** Open the board and let the real checkout status arrive during a pointer press. */
export async function pressBoardActionDuringCheckout(
  action: Locator,
  slug: string,
): Promise<void> {
  const page = action.page();
  const status = page.getByRole("main").getByTestId("config-persist-status");
  const checkout = Promise.withResolvers<void>();

  await page.route(
    `**/api/projects/${slug}/persist-config?view=workflow`,
    async (route) => {
      await checkout.promise;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await page.goto(`/projects/${slug}`);
    await expect(action).toBeVisible();
    await expect(action).toBeEnabled();
    await action.hover();
    await page.mouse.down();
    try {
      await expect(status).toBeHidden();
      checkout.resolve();
      await expect(status).toBeVisible();
    } finally {
      await page.mouse.up();
    }
  } finally {
    checkout.resolve();
  }
}
