import type { Locator, Page } from "@playwright/test";

import { expect } from "@playwright/test";

const reviewLabels = {
  en: {
    link: "Reviews",
    preview: "View proposal",
    close: "Close proposal",
    group: "Knowledge & memory",
    reason: "Reason (required)",
  },
  ru: {
    link: "На рассмотрении",
    preview: "Открыть предложение",
    close: "Закрыть предложение",
    group: "Знания и память",
    reason: "Причина (обязательно)",
  },
} as const;

export async function prepareKnowledgeReview(
  page: Page,
  title: string,
  reason: string,
  locale: keyof typeof reviewLabels,
  expectedAssertion?: string,
): Promise<Locator> {
  const labels = reviewLabels[locale];

  const main = page.getByRole("main");

  await main.getByRole("link", { name: labels.link, exact: true }).click();
  await main
    .getByRole("listitem")
    .filter({ has: page.getByRole("checkbox", { name: title, exact: true }) })
    .getByRole("link", { name: labels.preview, exact: true })
    .click();
  const preview = page.getByRole("region", { name: title, exact: true });

  await expect(preview).toBeVisible();
  if (expectedAssertion !== undefined) {
    await expect(
      preview.getByText(expectedAssertion, { exact: true }),
    ).toBeVisible({ timeout: 20_000 });
  }
  await preview
    .getByRole("button", { name: labels.close, exact: true })
    .click();
  await expect(preview).toBeHidden();
  const reviews = page.getByRole("region", { name: labels.group, exact: true });

  const selected = reviews.getByRole("checkbox", { name: title, exact: true });

  if (!(await selected.isChecked())) await selected.press("Space");
  await expect(selected).toBeChecked();
  await reviews.getByLabel(labels.reason, { exact: true }).fill(reason);

  return reviews;
}
