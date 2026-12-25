import type { Locator, Response, Route } from "@playwright/test";

import { expect } from "@playwright/test";

/** Prove that the same visible action becomes usable only after hydration. */
export async function expectActionAfterHydration(
  action: Locator,
  navigate: () => Promise<Response | null>,
): Promise<void> {
  const page = action.page();
  const scripts = "**/_next/static/**/*.js*";
  const ready = Promise.withResolvers<void>();
  const hold = async (route: Route): Promise<void> => {
    await ready.promise;
    await route.continue();
  };

  await page.route(scripts, hold);
  try {
    await navigate();
    await expect(action).toBeVisible();
    await expect(action).toBeDisabled();
  } finally {
    ready.resolve();
    // Removing the handler while scripts are paused also resumes those routes.
    try {
      await page.waitForLoadState("load");
    } finally {
      await page.unroute(scripts, hold);
    }
  }
  await expect(action).toBeEnabled();
}
