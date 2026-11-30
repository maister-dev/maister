// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function change(element: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;

  act(() => {
    setter.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function closeWithEscape(control: HTMLElement): Promise<void> {
  act(() => control.focus());
  expect(document.activeElement).toBe(control);
  await act(async () => {
    control.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

import { StudyList } from "@/components/evaluations/study-list";

it("UT-UIB-16 restores the study opener and submits the selected task", async () => {
  const request = vi.fn(async (_url: string, _options?: RequestInit) =>
    Response.json({ study: { id: "saved" } }, { status: 201 }),
  );
  const host = document.createElement("div");
  const root = createRoot(host);

  document.body.append(host);
  vi.stubGlobal("fetch", request);
  try {
    act(() =>
      root.render(
        createElement(StudyList, {
          slug: "project",
          studies: [],
          tasks: [
            { id: "first", number: 1, title: "First task" },
            { id: "second", number: 2, title: "Second task" },
          ],
          canManage: true,
        }),
      ),
    );
    const opener = host.querySelector("button")!;
    const dialog = () =>
      document.querySelector<HTMLElement>('[data-slot="modal-dialog"]');

    opener.focus();
    await act(async () => opener.click());
    expect(dialog()).not.toBeNull();
    await closeWithEscape(dialog()!.querySelector("input")!);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener);
    await act(async () => opener.click());
    change(dialog()!.querySelector("input")!, "  Compare runs  ");
    const task = dialog()!.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    )!;

    await act(async () => task.click());
    const option = document.querySelector<HTMLElement>(
      '[role="option"][data-key="v:second"]',
    )!;

    await act(async () => option.click());
    const save = [...dialog()!.querySelectorAll("button")].find(
      (button) => button.textContent === "create",
    )!;

    await act(async () => save.click());
    expect(request).toHaveBeenCalledOnce();
    const [url, options] = request.mock.calls[0]!;

    expect(url).toBe("/api/projects/project/evaluations/studies");
    expect(JSON.parse(String(options?.body))).toEqual({
      taskId: "second",
      title: "Compare runs",
      purpose: null,
    });
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
