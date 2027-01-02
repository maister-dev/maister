import { expect, type Page } from "@playwright/test";

/** Hydration can replace the editor under the first click. Type only after
 * the YAML editor owns focus, then verify the exact server-action input. */
export async function replaceYamlEditor(page: Page, text: string): Promise<void> {
  const main = page.getByRole("main");
  const content = main.getByTestId("flow-yaml-editor").locator(".cm-content");

  await expect(content).toBeVisible();
  await expect.poll(async () => {
    await content.click();

    return content.evaluate((element) => document.activeElement === element);
  }, { intervals: [100, 250, 500, 1000] }).toBe(true);
  await content.press("ControlOrMeta+a");
  await page.keyboard.insertText(text);
  await expect(main.locator('input[name="flowYaml"]')).toHaveValue(
    text.replaceAll("\r\n", "\n"),
  );
}
