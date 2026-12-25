import { expect } from "@playwright/test";

import { browserBaseURL } from "./_seed/browser-address";
import { test } from "./_seed/consensus";

function payloadPath(runId: string, artifactId: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}/payload`;
}

test.describe("P0-5 consensus inbox evidence", () => {
  test("English inbox renders slots, causes, technical failures and downloads", async ({
    consensus,
    baseURL,
    context,
    page,
  }) => {
    await context.addCookies([
      {
        name: "NEXT_LOCALE",
        value: "en",
        url: browserBaseURL(baseURL),
      },
    ]);
    await page.goto("/inbox");
    const card = page
      .getByRole("main")
      .getByRole("region", { name: consensus.projectName, exact: true })
      .getByTestId("hitl-card")
      .filter({
        hasText: "P0-5 consensus evidence",
      });

    await card.getByRole("button", { name: /P0-5 consensus evidence/ }).click();
    await expect(card.getByTestId("consensus-hitl-card")).toBeVisible();
    await expect(card.getByTestId("consensus-escalation")).toContainText(
      "Verifiers could not judge the drafts",
    );
    await expect(card).toContainText("Partial · output size limit reached");
    await expect(card).toContainText("Excerpt — 40 KB omitted");
    await expect(card).not.toContainText("[consensus text truncated");
    await expect(card.getByTestId("consensus-pick-draft-2")).toBeDisabled();
    await expect(card.getByTestId("consensus-unavailable-draft-2")).toHaveText(
      "Unavailable",
    );
    await expect(card.getByTestId("consensus-pick-draft-3")).toBeEnabled();
    await expect(card).toContainText("Verifier reviewer-b · Draft 3");
    await expect(card).toContainText("returned malformed JSON");
    await expect(card).not.toContainText("No material disagreements");
    await expect(
      card.getByRole("link", { name: "Download full draft 1" }),
    ).toHaveAttribute(
      "href",
      payloadPath(consensus.partialChildId, consensus.partialArtifact),
    );
    await expect(
      card.getByRole("link", { name: "Download full debate" }),
    ).toHaveAttribute(
      "href",
      payloadPath(consensus.runId, consensus.debateArtifact),
    );

    const draft = await page.request.get(
      payloadPath(consensus.partialChildId, consensus.partialArtifact),
    );

    expect(draft.ok()).toBe(true);
    expect(await draft.text()).toContain("CONSENSUS-E2E-LAST-LINE");
    const debate = await page.request.get(
      payloadPath(consensus.runId, consensus.debateArtifact),
    );

    expect(debate.ok()).toBe(true);
    const wrongRun = await page.request.get(
      payloadPath(consensus.runId, consensus.partialArtifact),
    );

    expect(wrongRun.status()).toBe(404);
  });

  test("Russian inbox labels the same evidence", async ({
    consensus,
    baseURL,
    context,
    page,
  }) => {
    await context.addCookies([
      {
        name: "NEXT_LOCALE",
        value: "ru",
        url: browserBaseURL(baseURL),
      },
    ]);
    await page.goto("/inbox");
    const card = page
      .getByRole("main")
      .getByRole("region", { name: consensus.projectName, exact: true })
      .getByTestId("hitl-card")
      .filter({
        hasText: "P0-5 consensus evidence",
      });

    await card.getByRole("button", { name: /P0-5 consensus evidence/ }).click();
    await expect(card.getByTestId("consensus-hitl-card")).toBeVisible();
    await expect(card).toContainText(
      "Неполный · достигнут лимит объёма вывода",
    );
    await expect(card.getByTestId("consensus-unavailable-draft-2")).toHaveText(
      "Недоступен",
    );
    await expect(card.getByTestId("consensus-pick-draft-2")).toBeDisabled();
    await expect(card).toContainText("Проверяющий reviewer-b · черновик 3");
    await expect(card).toContainText("Технические ошибки проверки");
    await expect(
      card.getByRole("link", { name: "Скачать полный черновик 1" }),
    ).toBeVisible();
    await expect(
      card.getByRole("link", { name: "Скачать полный журнал обсуждения" }),
    ).toBeVisible();
  });
});
