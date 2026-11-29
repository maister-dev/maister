// @vitest-environment jsdom

import type { ConfirmDialogFrameProps } from "@/components/feedback/confirm-dialog-frame";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfirmDialogFrame } from "@/components/feedback/confirm-dialog-frame";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  document.body.style.overflow = "";
  vi.restoreAllMocks();
});

function render(
  busy: boolean,
  onClose: () => void = () => {},
): (nextBusy: boolean) => void {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  roots.push(root);
  const draw = (isBusy: boolean) => {
    const props: ConfirmDialogFrameProps = {
      body: "Discard local changes?",
      busy: isBusy,
      cancelLabel: "Cancel",
      testId: "discard-confirm",
      title: "Discard changes",
      titleId: "discard-confirm-title",
      onClose,
    };

    act(() =>
      root.render(
        createElement(
          ConfirmDialogFrame,
          props,
          createElement(
            "button",
            { disabled: isBusy, type: "button" },
            "Discard",
          ),
        ),
      ),
    );
  };

  draw(busy);

  return draw;
}

describe("ConfirmDialogFrame", () => {
  it("renders an accessible labelled dialog with XMarkIcon close trigger and cancellation backdrop", () => {
    render(false);

    const dialog = document.querySelector<HTMLElement>(
      '[data-testid="discard-confirm"]',
    );

    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute("role")).toBe("dialog");
    expect(dialog!.getAttribute("aria-modal")).toBe("true");
    expect(dialog!.getAttribute("aria-labelledby")).toBe(
      "discard-confirm-title",
    );
    expect(dialog!.textContent).toContain("Discard local changes?");
    expect(dialog!.textContent).not.toContain("✕");

    const closeBtn = dialog!.querySelector<HTMLButtonElement>(
      'button[aria-label="Cancel"]',
    );

    expect(closeBtn).not.toBeNull();
    expect(closeBtn!.disabled).toBe(false);
    expect(closeBtn!.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  });

  it("locks dismissal and confirmation controls while the request is busy", () => {
    const onClose = vi.fn();

    render(true, onClose);

    const dialog = document.querySelector<HTMLElement>(
      '[data-testid="discard-confirm"]',
    )!;
    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>("button")];

    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button.disabled).toBe(true);
    }

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      buttons[0]!.click();
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("becomes dismissible again once the request settles (busy -> idle)", () => {
    const onClose = vi.fn();
    const redraw = render(true, onClose);

    redraw(false);
    const close = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Cancel"]',
    )!;

    expect(close.disabled).toBe(false);
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
