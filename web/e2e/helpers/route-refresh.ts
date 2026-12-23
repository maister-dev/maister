import type { Page } from "@playwright/test";

import { expect } from "@playwright/test";

/** Observe response headers. Streamed routes can render before the body closes. */
export async function waitForRouteRefresh(
  page: Page,
  matches: (url: URL) => boolean,
): Promise<void> {
  const refresh = await page.waitForResponse((response) => {
    const headers = response.request().headers();

    return (
      response.request().method() === "GET" &&
      headers.rsc === "1" &&
      headers["next-router-prefetch"] !== "1" &&
      matches(new URL(response.url()))
    );
  });

  expect(refresh.status()).toBe(200);
}
