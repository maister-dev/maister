import assert from "node:assert/strict";

import { expect, type Page } from "@playwright/test";

import {
  taskLaunchV2ReceiptSchema,
  type TaskLaunchV2Receipt,
} from "@/lib/tasks/launch-v2-receipt";

export async function submitInstalledRun(
  page: Page,
  projectId: string,
  title: string,
  pinnedHostLabel?: string,
): Promise<TaskLaunchV2Receipt> {
  await page.goto(`/projects/${projectId}`, { waitUntil: "domcontentloaded" });
  const launchOptionsStatuses: string[] = [];
  const onLaunchOptionsResponse = (result: {
    request(): { method(): string };
    url(): string;
    status(): number;
  }): void => {
    if (new URL(result.url()).pathname === "/api/runs/launch-options")
      launchOptionsStatuses.push(
        `${result.request().method()} ${result.status()}`,
      );
  };
  page.on("response", onLaunchOptionsResponse);
  try {
    const launchButton = page
      .getByRole("region", { name: "Task board", exact: true })
      .getByText(title, { exact: true })
      .locator("xpath=ancestor::article")
      .getByRole("button", { name: "Launch", exact: true });
    const dialog = page.getByTestId("task-launch-dialog");
    // The board enables Launch after hydration. Keyboard activation stays on
    // the selected card even when the configuration banner shifts its position.
    await expect(launchButton).toBeEnabled({ timeout: 15_000 });
    await launchButton.press("Enter");
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    if (pinnedHostLabel) {
      const selector = dialog.getByRole("button", { name: /\bSupervisor$/u });
      await expect(selector).toBeVisible({ timeout: 15_000 });
      await selector.click();
      await page
        .getByRole("option", { name: pinnedHostLabel, exact: true })
        .click();
    }
    const submitButton = dialog.getByRole("button", {
      name: "Launch",
      exact: true,
    });
    try {
      await expect(submitButton).toBeEnabled({ timeout: 45_000 });
    } catch (error) {
      const dialogText = await dialog.innerText().catch(() => "<unreadable>");
      throw new Error(
        `Launch button did not become enabled for "${title}" (launch-options: ${launchOptionsStatuses.join(", ") || "none"}; dialog: ${dialogText.replace(/\s+/gu, " ").trim()})`,
        { cause: error },
      );
    }
    const response = page.waitForResponse(
      (result) =>
        result.request().method() === "POST" &&
        new URL(result.url()).pathname === "/api/task-launch-intents",
      { timeout: 45_000 },
    );
    void response.catch(() => undefined);
    await submitButton.click();
    const submitted = await response;
    assert.equal(submitted.status(), 202, await submitted.text());
    return taskLaunchV2ReceiptSchema.parse(await submitted.json());
  } finally {
    page.off("response", onLaunchOptionsResponse);
  }
}
