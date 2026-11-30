// @vitest-environment jsdom

import type { DiffViewLabels } from "@/components/workbench/diff-view";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => {
  const translate = (key: string): string => key;

  return { useTranslations: () => translate };
});

import {
  ChangeReviewDialog,
  type ChangeReviewDialogLabels,
} from "@/components/studio/change-review-dialog";

const LABELS: ChangeReviewDialogLabels = {
  title: "Review changes",
  changed: "$count changed",
  clean: "No uncommitted changes.",
  loadError: "Could not load the diff.",
  messageLabel: "Commit message",
  messagePlaceholder: "Commit message (optional)",
  commit: "Commit",
  committing: "Committing…",
  cancel: "Cancel",
  invalidTitle: "Cannot commit — fix these artifacts:",
};

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("ChangeReviewDialog", () => {
  it("renders the modal shell with the commit message + commit/cancel actions", async () => {
    const host = document.createElement("div");
    const opener = document.createElement("button");

    document.body.append(opener, host);
    const root = createRoot(host);
    const close = vi.fn(() => root.render(null));

    opener.focus();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          files: [],
          perFile: [],
          truncated: false,
          changedCount: 0,
        }),
      ),
    );
    try {
      await act(async () =>
        root.render(
          createElement(ChangeReviewDialog, {
            packageId: "p1",
            sessionId: "s1",
            labels: LABELS,
            // The empty diff keeps the rich diff renderer out of this interaction.
            diffViewLabels: {} as DiffViewLabels,
            onClose: close,
            onCommitted: () => {},
          }),
        ),
      );
      const html = document.body.innerHTML;

      expect(html).toContain('data-testid="change-review-dialog"');
      expect(html).toContain('role="dialog"');
      expect(html).toContain('data-testid="change-review-commit"');
      expect(html).toContain('data-testid="change-review-message"');
      expect(html).toContain('data-testid="change-review-cancel"');
      expect(html).toContain("Review changes");
      // An empty diff disables commit.
      expect(html).toContain('data-testid="change-review-commit"');
      expect(html).toContain("disabled");
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      const field = dialog.querySelector<HTMLInputElement>("input")!;

      act(() => field.focus());
      expect(document.activeElement).toBe(field);
      await act(async () =>
        field.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      expect(close).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(opener);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      opener.remove();
      vi.unstubAllGlobals();
    }
  });
});
