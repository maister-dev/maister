// @vitest-environment jsdom

import type { TaskEditableTarget } from "@/components/board/task-card-editing";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { TaskCardEditModal } from "@/components/board/task-card-editing";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: (namespace: string) => (key: string) =>
    `${namespace}.${key}`,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const task: TaskEditableTarget = {
  taskId: "task-1",
  number: 7,
  keyRef: "MAI-7",
  title: "Review the rollout",
  prompt: "Review the rollout checklist",
  flowId: null,
  runnerId: null,
  baseBranch: null,
  targetBranch: null,
  promotionMode: null,
  executionPolicy: null,
  priority: "normal",
  relations: [],
};

it("UT-UIB-14 opens without a transformed containing block and restores the opener after Escape", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 503 })),
  );
  const host = document.createElement("div");
  const root = createRoot(host);

  document.body.append(host);
  try {
    act(() =>
      root.render(
        createElement(TaskCardEditModal, {
          card: task,
          slug: "maister",
          canEdit: true,
          relationCandidates: [],
        }),
      ),
    );
    const opener = host.querySelector<HTMLButtonElement>(
      '[data-testid="task-card-edit-trigger"]',
    )!;

    opener.focus();
    await act(async () => opener.click());

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const container = dialog.closest<HTMLElement>(
      '[data-slot="modal-container"]',
    );

    expect(container?.classList.contains("animate-none")).toBe(true);
    expect(container?.classList.contains("!will-change-auto")).toBe(true);

    const title = dialog.querySelector<HTMLInputElement>(
      'input[value="Review the rollout"]',
    )!;

    act(() => title.focus());
    expect(document.activeElement).toBe(title);
    await act(async () => {
      title.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
