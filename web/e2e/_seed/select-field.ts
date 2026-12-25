import type { Locator, Page } from "@playwright/test";

import { expect } from "@playwright/test";

import { selectOptionKey } from "../../components/ui/select-field-key";

type Trigger = string | RegExp | Locator | { testId: string };
type Option = string | { value: string };

async function openListbox(
  scope: Page | Locator,
  triggerNameOrLocator: Trigger,
): Promise<{ trigger: Locator; listbox: Locator; controlled: Locator }> {
  const trigger =
    typeof triggerNameOrLocator === "string" ||
    triggerNameOrLocator instanceof RegExp
      ? scope.getByRole("button", { name: triggerNameOrLocator })
      : "testId" in triggerNameOrLocator
        ? scope.getByTestId(triggerNameOrLocator.testId).getByRole("button")
        : triggerNameOrLocator;

  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  const id = await trigger.getAttribute("aria-controls");

  if (!id) throw new Error("Expanded select does not identify its listbox");
  const page = trigger.page();
  const controlled = page.locator(`[id=${JSON.stringify(id)}]`);
  const listbox = page.getByRole("listbox").and(controlled);

  return { trigger, listbox, controlled };
}

function optionForValue(listbox: Locator, value: string): Locator {
  const key = selectOptionKey(value);

  return listbox
    .getByRole("option")
    .and(listbox.page().locator(`[data-key=${JSON.stringify(key)}]`));
}

export async function chooseSelectOption(
  scope: Page | Locator,
  triggerNameOrLocator: Trigger,
  optionNameOrValue: Option,
): Promise<void> {
  const { listbox, controlled } = await openListbox(
    scope,
    triggerNameOrLocator,
  );
  const option =
    typeof optionNameOrValue === "string"
      ? listbox.getByRole("option", { exact: true, name: optionNameOrValue })
      : optionForValue(listbox, optionNameOrValue.value);

  await option.click();
  // The exiting popover can remain a second dialog after selection. The
  // trigger may be replaced by navigation, so follow its original list ID.
  await controlled.waitFor({ state: "detached" });
}

export async function expectSelectedOption(
  scope: Page | Locator,
  triggerNameOrLocator: Trigger,
  value: string,
): Promise<void> {
  const { trigger, listbox, controlled } = await openListbox(
    scope,
    triggerNameOrLocator,
  );

  await expect(optionForValue(listbox, value)).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await optionForValue(listbox, value).press("Escape");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await controlled.waitFor({ state: "detached" });
}
