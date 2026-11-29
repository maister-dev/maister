// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ModalSurface } from "@/components/ui/modal";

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

function mount(element: React.ReactElement): {
  host: HTMLElement;
  rerender: (next: React.ReactElement) => void;
} {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  roots.push(root);
  act(() => root.render(element));

  return {
    host,
    rerender: (next) => act(() => root.render(next)),
  };
}

describe("UIA-13 web/components/ui/modal.tsx (ModalSurface)", () => {
  it("renders role='dialog', aria-modal='true', aria-labelledby, data-testid, and XMarkIcon close trigger without console errors", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onClose = vi.fn();

    mount(
      createElement(
        ModalSurface,
        {
          closeLabel: "Close dialog",
          isOpen: true,
          testId: "sample-modal",
          title: "Confirm action",
          titleId: "sample-modal-title",
          onClose,
        },
        createElement("p", null, "Body content"),
      ),
    );

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');

    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute("aria-modal")).toBe("true");
    expect(dialog!.getAttribute("aria-labelledby")).toBe("sample-modal-title");
    expect(dialog!.getAttribute("data-testid")).toBe("sample-modal");
    expect(document.getElementById("sample-modal-title")?.textContent).toBe(
      "Confirm action",
    );

    const closeBtn = dialog!.querySelector<HTMLButtonElement>(
      'button[aria-label="Close dialog"]',
    );

    expect(closeBtn).not.toBeNull();
    expect(closeBtn!.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("closes on non-bubbling document Escape and close trigger when not busy, and locks all dismissals when busy", () => {
    const onClose = vi.fn();
    const { rerender } = mount(
      createElement(
        ModalSurface,
        {
          busy: true,
          closeLabel: "Cancel",
          isOpen: true,
          testId: "busy-modal",
          title: "Working",
          titleId: "busy-title",
          onClose,
        },
        createElement("button", { type: "button" }, "Action"),
      ),
    );

    const closeBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Cancel"]',
    )!;

    expect(closeBtn.disabled).toBe(true);

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      window.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }),
      );
      closeBtn.click();
    });
    expect(onClose).not.toHaveBeenCalled();

    rerender(
      createElement(
        ModalSurface,
        {
          busy: false,
          closeLabel: "Cancel",
          isOpen: true,
          testId: "busy-modal",
          title: "Working",
          titleId: "busy-title",
          onClose,
        },
        createElement("button", { type: "button" }, "Action"),
      ),
    );

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => {
      document
        .querySelector<HTMLButtonElement>('button[aria-label="Cancel"]')!
        .click();
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("applies animate-none and !will-change-auto on modal container when disableTransform is true", () => {
    mount(
      createElement(
        ModalSurface,
        {
          closeLabel: "Close",
          disableTransform: true,
          isOpen: true,
          placement: "top",
          testId: "scratch-modal",
          title: "Launch",
          titleId: "scratch-title",
          onClose: vi.fn(),
        },
        createElement("div", null, "Launcher"),
      ),
    );

    const container = document.querySelector<HTMLElement>(
      '[data-slot="modal-container"]',
    );

    expect(container).not.toBeNull();
    expect(container!.className).toContain("animate-none");
    expect(container!.className).toContain("!will-change-auto");
  });

  it("restores focus to the triggering element and unlocks body scroll on conditional unmount", () => {
    function Harness() {
      const [open, setOpen] = useState(false);

      return createElement(
        "div",
        null,
        createElement(
          "button",
          {
            "data-testid": "opener",
            type: "button",
            onClick: () => setOpen(true),
          },
          "Open",
        ),
        open
          ? createElement(
              ModalSurface,
              {
                closeLabel: "Close",
                isOpen: true,
                testId: "conditional-modal",
                title: "Confirm",
                titleId: "cond-title",
                onClose: () => setOpen(false),
              },
              createElement("button", { type: "button" }, "Confirm"),
            )
          : null,
      );
    }

    const { host } = mount(createElement(Harness));
    const opener = host.querySelector<HTMLButtonElement>(
      '[data-testid="opener"]',
    )!;

    act(() => {
      opener.focus();
      opener.click();
    });

    expect(
      document.querySelector('[data-testid="conditional-modal"]'),
    ).not.toBeNull();

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });

    expect(
      document.querySelector('[data-testid="conditional-modal"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(document.body.style.overflow).not.toBe("hidden");
  });
});
