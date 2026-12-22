import type { Browser, Page } from "@playwright/test";

import { test as base } from "@playwright/test";

import { createScenarioMember, signInMember } from "./scenario-member";
import { scenarioNamespace } from "./scenario-namespace";

async function withNotificationMember(
  browser: Browser,
  namespace: string,
  provide: (page: Page) => Promise<void>,
): Promise<void> {
  await using member = await createScenarioMember("notifications-" + namespace);
  await using resources = new AsyncDisposableStack();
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

  await signInMember(page, member);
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
