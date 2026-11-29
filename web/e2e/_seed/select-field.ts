import type { Locator, Page } from "@playwright/test";

import { expect } from "@playwright/test";

type Trigger = string | RegExp | Locator | { testId: string };
type Option = string | { value: string };

export async function chooseSelectOption(
  scope: Page | Locator,
  triggerNameOrLocator: Trigger,
  optionNameOrValue: Option,
): Promise<void> {
  const trigger =
    typeof triggerNameOrLocator === "string" ||
    triggerNameOrLocator instanceof RegExp
      ? scope.getByRole("button", { name: triggerNameOrLocator })
      : "testId" in triggerNameOrLocator
        ? scope.getByTestId(triggerNameOrLocator.testId).getByRole("button")
        : triggerNameOrLocator;

  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");

  const page = trigger.page();
  const listbox = page.getByRole("listbox");
  const option =
    typeof optionNameOrValue === "string"
      ? listbox.getByRole("option", { exact: true, name: optionNameOrValue })
      : listbox
          .getByRole("option")
          .and(
            page.locator(
              `[data-key=${JSON.stringify(optionNameOrValue.value === "" ? "__maister_select_empty__" : "v:" + optionNameOrValue.value)}]`,
            ),
          );

  await option.click();
}
