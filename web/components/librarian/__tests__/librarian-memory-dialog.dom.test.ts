// @vitest-environment jsdom

import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { LibrarianMemoryDialog } from "@/components/librarian/librarian-memory-dialog";

const translate = vi.hoisted(() => (key: string) => key);

vi.mock("next-intl", () => ({ useTranslations: () => translate }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Harness() {
  const [open, setOpen] = useState(false);

  return createElement(
    "section",
    null,
    createElement("button", { onClick: () => setOpen(true) }, "Open memory"),
    createElement(LibrarianMemoryDialog, {
      open,
      onClose: () => setOpen(false),
    }),
  );
}

it("UT-UIB-18 escapes from the focused memory editor and returns focus to its opener", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const request = vi.fn(async () =>
    Response.json({ memoryEnabledNextSegment: true, items: [] }),
  );

  document.body.append(host);
  vi.stubGlobal("fetch", request);
  try {
    act(() => root.render(createElement(Harness)));
    const opener = host.querySelector("button")!;

    opener.focus();
    await act(async () => opener.click());

    const dialog = document.querySelector<HTMLElement>(
      '[data-slot="modal-dialog"][data-testid="librarian-memory-dialog"]',
    );

    expect(dialog).not.toBeNull();
    const editor = dialog!.querySelector("textarea")!;

    act(() => editor.focus());
    expect(document.activeElement).toBe(editor);
    await act(async () =>
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(
      document.querySelector('[data-testid="librarian-memory-dialog"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(opener);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
