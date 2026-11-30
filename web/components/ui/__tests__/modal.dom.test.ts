// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement, Fragment, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useModalA11y } from "@/components/use-modal-a11y";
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
  it.each([
    ["sm", 440],
    ["md", 560],
    ["lg", 680],
    ["xl", 820],
  ] as const)(
    "uses %s width and scrolls the body independently of the heading and footer",
    (size, width) => {
      mount(
        createElement(
          ModalSurface,
          {
            footer: "Save",
            isOpen: true,
            onClose: vi.fn(),
            size,
            title: "Edit",
          },
          "Tall form",
        ),
      );

      const dialog = document.querySelector('[role="dialog"]')!;
      const body = dialog.querySelector('[data-slot="modal-body"]')!;

      expect(dialog.classList.contains(`max-w-[${width}px]`)).toBe(true);
      expect(dialog.classList.contains("max-h-[85vh]")).toBe(true);
      expect(body.classList.contains("overflow-y-auto")).toBe(true);
      expect(body.parentElement).toBe(dialog);
      expect(body.previousElementSibling?.textContent).toBe("Edit");
      expect(body.nextElementSibling?.textContent).toBe("Save");
    },
  );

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

  it("restores focus to the opener even after focus moved inside the dialog", () => {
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
                isOpen: true,
                testId: "inner-focus-modal",
                title: "Confirm",
                onClose: () => setOpen(false),
              },
              createElement(
                "button",
                { "data-testid": "inner", type: "button" },
                "Inner",
              ),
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
    act(() => {
      document
        .querySelector<HTMLButtonElement>('[data-testid="inner"]')!
        .focus();
    });
    expect(document.activeElement).not.toBe(opener);

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });

    expect(
      document.querySelector('[data-testid="inner-focus-modal"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("document Escape targets only the topmost modal and honours its busy lock", () => {
    const onParentClose = vi.fn();
    const onChildClose = vi.fn();

    function Stack({ childBusy }: { childBusy: boolean }) {
      return createElement(
        ModalSurface,
        { isOpen: true, title: "Parent", onClose: onParentClose },
        createElement(ModalSurface, {
          busy: childBusy,
          isOpen: true,
          title: "Child",
          onClose: onChildClose,
        }),
      );
    }

    const { rerender } = mount(createElement(Stack, { childBusy: true }));

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onChildClose).not.toHaveBeenCalled();
    expect(onParentClose).not.toHaveBeenCalled();

    rerender(createElement(Stack, { childBusy: false }));
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onChildClose).toHaveBeenCalledTimes(1);
    expect(onParentClose).not.toHaveBeenCalled();
  });

  it("UT-UIB-03 keeps the responsive drawer open when Escape bubbles from a busy modal", () => {
    const closeDrawer = vi.fn();
    const closeModal = vi.fn();

    function DrawerAndModal() {
      const drawer = useRef<HTMLDivElement>(null);

      useModalA11y(drawer, closeDrawer);

      return createElement(
        Fragment,
        null,
        createElement(
          "div",
          { ref: drawer, role: "dialog" },
          createElement("button", null, "Drawer opener"),
        ),
        createElement(
          ModalSurface,
          {
            busy: true,
            isOpen: true,
            testId: "busy-over-drawer",
            title: "Memory",
            onClose: closeModal,
          },
          createElement("button", null, "Memory action"),
        ),
      );
    }

    mount(createElement(DrawerAndModal));
    const target = document.querySelector(
      '[data-testid="busy-over-drawer"] [data-slot="modal-body"] button',
    )!;
    const escape = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
    });

    act(() => target.dispatchEvent(escape));
    expect(escape.defaultPrevented).toBe(true);
    expect(closeModal).not.toHaveBeenCalled();
    expect(closeDrawer).not.toHaveBeenCalled();
  });

  it("dismisses a recovered dialog when focus falls back to the dialog or document", () => {
    const onClose = vi.fn();
    const props = {
      isOpen: true,
      testId: "recovering-dialog",
      title: "Save source",
      onClose,
    };

    const { rerender } = mount(
      createElement(ModalSurface, { ...props, busy: true }),
    );
    const dialog = document.querySelector('[data-testid="recovering-dialog"]')!;

    function pressEscape(target: Element): void {
      act(() => {
        target.dispatchEvent(
          new KeyboardEvent("keydown", {
            bubbles: true,
            cancelable: true,
            key: "Escape",
          }),
        );
      });
    }

    pressEscape(document.body);
    expect(onClose).not.toHaveBeenCalled();

    rerender(createElement(ModalSurface, props));
    pressEscape(document.body);
    pressEscape(dialog);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("labels the dialog by its title when no titleId is supplied", () => {
    mount(
      createElement(ModalSurface, {
        isOpen: true,
        testId: "auto-label",
        title: "Rename run",
        onClose: vi.fn(),
      }),
    );

    const dialog = document.querySelector<HTMLElement>(
      '[data-testid="auto-label"]',
    )!;
    const labelledBy = dialog.getAttribute("aria-labelledby");

    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy!)?.textContent).toBe(
      "Rename run",
    );
    expect(dialog.querySelector('button[aria-label="Close"]')).not.toBeNull();
  });

  it("controlled isOpen true -> false removes the dialog", () => {
    const props = { onClose: vi.fn(), testId: "controlled", title: "Edit" };
    const { rerender } = mount(
      createElement(ModalSurface, { ...props, isOpen: true }),
    );

    expect(document.querySelector('[data-testid="controlled"]')).not.toBeNull();
    rerender(createElement(ModalSurface, { ...props, isOpen: false }));
    expect(document.querySelector('[data-testid="controlled"]')).toBeNull();
  });

  it("stacks above app overlays and neutralises HeroUI dialog padding and absolute close", () => {
    mount(
      createElement(ModalSurface, {
        backdropTestId: "layer",
        isOpen: true,
        testId: "layered",
        title: "Layered",
        onClose: vi.fn(),
      }),
    );

    const backdrop = document.querySelector<HTMLElement>(
      '[data-testid="layer"]',
    )!;
    const dialog = document.querySelector<HTMLElement>(
      '[data-testid="layered"]',
    )!;
    const close = dialog.querySelector<HTMLElement>(
      'button[aria-label="Close"]',
    )!;

    // Librarian panel is z-[60] and its memory dialog z-[71].
    expect(backdrop.className).toContain("z-[200]");
    expect(dialog.className.split(" ")).toContain("p-0");
    expect(close.className.split(" ")).toContain("static");
  });
});
