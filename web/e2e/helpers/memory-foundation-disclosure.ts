import type { Locator, Page } from "@playwright/test";

import { expect, test } from "@playwright/test";

import en from "../../messages/en.json" with { type: "json" };
import ru from "../../messages/ru.json" with { type: "json" };
import {
  seedDisclosureHistory,
  type DisclosureSurface,
} from "../_seed/memory-disclosure";

type History = Awaited<ReturnType<typeof seedDisclosureHistory>>;
type Locale = "en" | "ru";
const translations = { en, ru };

async function openTranscript(parent: Locator): Promise<void> {
  const toggle = parent.locator(":scope > button[aria-expanded]");

  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute("aria-expanded")) === "false")
    await toggle.click();
}

async function verifyDisclosure(
  block: Locator,
  locale: Locale,
  theme: "light" | "dark",
  title: string,
): Promise<void> {
  const copy = translations[locale].knowledge.disclosure;
  const expand = block.getByRole("button", { expanded: false });
  const collapse = block.getByRole("button", { expanded: true });

  await expect(expand).toHaveAccessibleName(new RegExp(copy.scope.project));
  await expect(expand).toHaveAccessibleName(new RegExp(copy.modeLexical));

  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(block.getByRole("list")).toHaveCount(0);
  await expect(block).toHaveCSS(
    "background-color",
    theme === "light" ? "rgb(242, 246, 244)" : "rgb(17, 28, 23)",
  );
  await expand.click();
  await expect(block.getByText(title, { exact: true })).toBeVisible();
  await expect(block.locator('[data-masked="true"]')).toContainText(
    copy.maskedTitle,
  );
  await expect(
    block.locator('[data-masked="true"] button, [data-masked="true"] a'),
  ).toHaveCount(0);
  await collapse.press("Space");
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expand.press("Enter");
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
}

async function assertMaskedResponse(
  page: Page,
  url: string,
  { revoked }: History,
): Promise<void> {
  const result = await page.request.get(url);

  expect(result.status()).toBe(200);
  const payload = await result.text();

  expect(payload.includes('"masked":true'), `Masked item in ${url}`).toBe(true);
  const exposed = [revoked.id, revoked.title, revoked.excerpt].some((value) =>
    payload.includes(value),
  );

  expect(exposed, `Private record disclosed by ${url}`).toBe(false);
}

async function updateDisclosure(
  page: Page,
  block: Locator,
  locale: Locale,
  recordId: string,
): Promise<void> {
  const copy = translations[locale].knowledge.disclosure;
  const row = block
    .locator('[data-masked="false"]')
    .filter({ has: page.locator(`a[href="/knowledge/${recordId}"]`) });
  const actionTimeout = { timeout: 15_000 };
  const [freshness] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname ===
          `/api/knowledge/${recordId}/freshness`,
      actionTimeout,
    ),
    row
      .getByRole("button", { name: copy.markStale, exact: true })
      .press("Enter", actionTimeout),
  ]);

  expect(freshness.ok()).toBe(true);
  await expect(row.getByText(copy.badge.stale, { exact: true })).toBeVisible();
  const [feedback] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        /\/snapshots\/[^/]+\/feedback$/.test(new URL(response.url()).pathname),
      actionTimeout,
    ),
    row
      .getByRole("button", { name: copy.dismiss, exact: true })
      .click(actionTimeout),
  ]);

  expect(feedback.ok()).toBe(true);
  await expect(row).toHaveCount(0);
}

for (const locale of ["en", "ru"] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`discloses retained memory across Librarian, Space, Scratch, Flow, Agent and Inspector in ${locale} ${theme}`, async ({
      page: setupPage,
      context,
      baseURL,
    }, testInfo) => {
      test.setTimeout(240_000);
      const history = await seedDisclosureHistory(setupPage, testInfo);
      const { ids, facts } = history;

      if (!baseURL)
        throw new Error("The disclosure test requires a browser baseURL");
      await context.addCookies([
        { name: "NEXT_LOCALE", value: locale, url: baseURL },
        { name: "theme", value: theme, url: baseURL },
      ]);
      const destinations: ReadonlyArray<{
        surface: DisclosureSurface;
        url: string;
        api: string;
        containerId: string;
      }> = [
        {
          surface: "librarian",
          url: "/work",
          api: "/api/librarian/messages",
          containerId: "librarian-transcript",
        },
        {
          surface: "space_discussion",
          url: `/product/discussions/${ids.discussion}`,
          api: `/api/space-discussions/${ids.discussion}/messages`,
          containerId: "discussion-messages",
        },
        {
          surface: "scratch",
          url: `/scratch-runs/${ids.scratch}`,
          api: `/api/scratch-runs/${ids.scratch}`,
          containerId: "scratch-conversation",
        },
        {
          surface: "flow",
          url: `/runs/${ids.flow}?node=implement&inspector=open`,
          api: `/api/runs/${ids.flow}/transcript?node=implement&limit=20`,
          containerId: "node-transcript-panel",
        },
        {
          surface: "agent",
          url: `/runs/${ids.agent}?inspector=open`,
          api: `/api/runs/${ids.agent}/transcript?limit=20`,
          containerId: "agent-run-transcript",
        },
      ];

      for (const { surface, url, api, containerId } of destinations) {
        await test.step(surface, async () => {
          const fact = facts.get(surface);

          if (!fact) throw new Error(`Missing ${surface} disclosure fixture`);
          const page = await context.newPage();
          const main = page.getByRole("main");
          const container = (surface === "librarian" ? page : main).getByTestId(
            containerId,
          );

          await page.setViewportSize({ width: 1600, height: 1000 });
          await assertMaskedResponse(page, api, history);
          await page.goto(url);
          await expect(page.locator("html")).toHaveClass(
            new RegExp(`\\b${theme}\\b`),
          );
          if (surface === "librarian")
            await page.getByTestId("librarian-trigger").click();
          if (surface === "flow" || surface === "agent")
            await openTranscript(container.filter({ visible: true }));
          const block = container
            .filter({ visible: true })
            .getByTestId("injected-memory-disclosure");

          await verifyDisclosure(block, locale, theme, fact.title);
          if (surface === "librarian") {
            const personalRow = block
              .getByRole("listitem")
              .filter({ hasText: history.personalContent });
            const forget = personalRow.getByRole("button", {
              name: translations[locale].knowledge.disclosure.forget,
              exact: true,
            });
            const dialog = page.getByTestId("memory-disclosure-confirm-forget");

            await forget.click({ timeout: 10_000 });
            const cancel = dialog.locator('button[data-action="cancel"]');

            await expect(cancel).toHaveAccessibleName(
              translations[locale].knowledge.cancel,
            );
            await cancel.click({ timeout: 10_000 });
            await expect(dialog).toBeHidden();
            await expect(forget).toBeVisible();
            await forget.click({ timeout: 10_000 });
            const [receipt] = await Promise.all([
              page.waitForResponse(
                (response) =>
                  response.request().method() === "DELETE" &&
                  new URL(response.url()).pathname ===
                    `/api/librarian/memory/${history.personal.id}`,
                { timeout: 15_000 },
              ),
              dialog
                .getByRole("button", {
                  name: translations[locale].knowledge.disclosure.forget,
                  exact: true,
                })
                .click(),
            ]);

            expect(receipt.ok()).toBe(true);
            const personalMemory = await page.request.get(
              "/api/librarian/memory",
            );

            expect(personalMemory.ok()).toBe(true);
            expect(await personalMemory.text()).not.toContain(
              history.personal.id,
            );
            await expect(personalRow).toHaveCount(0);
          }
          if (surface === "flow" || surface === "agent") {
            const summary = main
              .getByTestId("run-memory-summary")
              .filter({ visible: true })
              .getByTestId("injected-memory-disclosure");

            await verifyDisclosure(summary, locale, theme, fact.title);
            await assertMaskedResponse(
              page,
              `/api/runs/${ids[surface]}/memory-context`,
              history,
            );
            await updateDisclosure(
              page,
              surface === "agent" ? summary : block,
              locale,
              fact.id,
            );
          } else {
            await updateDisclosure(page, block, locale, fact.id);
          }
          const persisted = await page.request.get(api);

          expect(persisted.status()).toBe(200);
          expect(
            (await persisted.text()).includes(fact.id),
            `Dismissed item in ${api}`,
          ).toBe(false);
          await page.close();
        });
      }
    });
  }
}
