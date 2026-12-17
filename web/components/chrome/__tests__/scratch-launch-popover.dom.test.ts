// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const translators = new Map<string, (key: string) => string>();
const router = { push: vi.fn(), refresh: vi.fn() };
const launcherProps: Array<{
  embedded?: boolean;
  initialProjectId?: string | null;
  onBusyChange?: (busy: boolean) => void;
}> = [];

vi.mock("next-intl", () => ({
  useTranslations: (ns: string) => {
    let t = translators.get(ns);

    if (!t) {
      t = (key: string) => `${ns}.${key}`;
      translators.set(ns, t);
    }

    return t;
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
}));

vi.mock("@/components/scratch/scratch-launcher", () => ({
  ScratchLauncher: (props: {
    embedded?: boolean;
    initialProjectId?: string | null;
    onBusyChange?: (busy: boolean) => void;
    onLaunched: (response: { runId: string; dialogUrl?: string }) => void;
  }) => {
    launcherProps.push({
      embedded: props.embedded,
      initialProjectId: props.initialProjectId,
      onBusyChange: props.onBusyChange,
    });

    return createElement(
      "div",
      { "data-testid": "stub-launcher" },
      createElement(
        "button",
        {
          "data-testid": "stub-launch",
          type: "button",
          onClick: () => props.onLaunched({ runId: "run-42" }),
        },
        "Launch",
      ),
    );
  },
}));

import { ScratchLaunchPopover } from "@/components/chrome/scratch-launch-popover";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  document.body.style.overflow = "";
  router.push.mockReset();
  router.refresh.mockReset();
  launcherProps.length = 0;
});

function hotkey(target: EventTarget = window): void {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "k", metaKey: true }),
    );
  });
}

function dialogOpen(): boolean {
  return document.querySelector('[role="dialog"]') !== null;
}

function mount(element: React.ReactElement): HTMLElement {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  roots.push(root);
  act(() => root.render(element));

  return host;
}

describe("UIA-13 web/components/chrome/scratch-launch-popover.tsx", () => {
  it("opens via Cmd/Ctrl+K with non-transform ModalSurface, replaces raw +/✕ glyphs with Heroicons, and restores focus on Escape", () => {
    const host = mount(
      createElement(ScratchLaunchPopover, {
        hint: "Quick start",
        label: "New scratch",
        title: "Launch scratch session",
        variant: "primary",
      }),
    );

    const trigger = host.querySelector<HTMLButtonElement>("button")!;

    expect(trigger.textContent).not.toContain("+");
    expect(trigger.querySelector('svg[aria-hidden="true"]')).not.toBeNull();

    act(() => {
      trigger.focus();
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          key: "k",
          metaKey: true,
        }),
      );
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');

    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute("aria-modal")).toBe("true");
    expect(dialog!.textContent).not.toContain("✕");

    const container = document.querySelector<HTMLElement>(
      '[data-slot="modal-container"]',
    );

    expect(container).not.toBeNull();
    expect(container!.className).toContain("animate-none");
    expect(container!.className).toContain("!will-change-auto");

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("suppresses Cmd/Ctrl+K when focused in an input or when another aria-modal dialog is already open", () => {
    const host = mount(
      createElement(
        "div",
        null,
        createElement("input", { "data-testid": "text-input", type: "text" }),
        createElement("textarea", { "data-testid": "text-area" }),
        createElement("div", {
          contentEditable: true,
          "data-testid": "rich",
          suppressContentEditableWarning: true,
        }),
        createElement(ScratchLaunchPopover, {
          label: "New scratch",
          title: "Launch scratch session",
          variant: "primary",
        }),
      ),
    );

    for (const id of ["text-input", "text-area", "rich"]) {
      const field = host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;

      // jsdom does not implement isContentEditable; mirror the browser.
      if (id === "rich") {
        Object.defineProperty(field, "isContentEditable", { value: true });
      }
      act(() => field.focus());
      hotkey(field);
      expect(dialogOpen(), id).toBe(false);
    }

    const otherModal = document.createElement("div");

    otherModal.setAttribute("aria-modal", "true");
    document.body.append(otherModal);
    hotkey();
    expect(dialogOpen()).toBe(false);
  });

  it.each(["composer", "rail", "icon"] as const)(
    "%s variant never binds the global hotkey (only the primary rail entry does)",
    (variant) => {
      mount(
        createElement(ScratchLaunchPopover, {
          label: "New scratch",
          title: "Launch scratch session",
          variant,
        }),
      );

      hotkey();
      expect(dialogOpen()).toBe(false);
    },
  );

  it("disabled trigger neither opens on click nor on the hotkey", () => {
    const host = mount(
      createElement(ScratchLaunchPopover, {
        disabled: true,
        label: "New scratch",
        title: "Launch scratch session",
        variant: "primary",
      }),
    );
    const trigger = host.querySelector<HTMLButtonElement>("button")!;

    act(() => trigger.click());
    hotkey();

    expect(trigger.disabled).toBe(true);
    expect(dialogOpen()).toBe(false);
  });

  it("a launch from the embedded launcher closes the dialog and navigates without a duplicate router.refresh", () => {
    const host = mount(
      createElement(ScratchLaunchPopover, {
        label: "New scratch",
        projectId: "proj-1",
        title: "Launch scratch session",
        variant: "icon",
      }),
    );

    act(() => host.querySelector<HTMLButtonElement>("button")!.click());
    expect(launcherProps.at(-1)).toMatchObject({
      embedded: true,
      initialProjectId: "proj-1",
      onBusyChange: expect.any(Function),
    });

    act(() =>
      document
        .querySelector<HTMLButtonElement>('[data-testid="stub-launch"]')!
        .click(),
    );

    expect(dialogOpen()).toBe(false);
    expect(router.push).toHaveBeenCalledWith("/scratch-runs/run-42");
    expect(router.push).toHaveBeenCalledTimes(1);
    // ScratchLauncher.openRun already calls router.refresh(); the popover must not double-refresh.
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("blocks Escape dismissal while onBusyChange(true) is active and restores dismissal once idle", () => {
    const host = mount(
      createElement(ScratchLaunchPopover, {
        label: "New scratch",
        title: "Launch scratch session",
        variant: "icon",
      }),
    );

    act(() => host.querySelector<HTMLButtonElement>("button")!.click());
    expect(dialogOpen()).toBe(true);

    act(() => launcherProps.at(-1)?.onBusyChange?.(true));
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(dialogOpen()).toBe(true);

    act(() => launcherProps.at(-1)?.onBusyChange?.(false));
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(dialogOpen()).toBe(false);
  });
});
