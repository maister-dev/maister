// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const translations = vi.hoisted(() => {
  const createFlow = Object.assign(
    vi.fn((key: string) => key),
    {
      raw: vi.fn((key: string) => key),
    },
  );
  const local = vi.fn((key: string) => key);

  return { createFlow, local };
});

vi.mock("next-intl", () => ({
  useTranslations: (namespace: string) =>
    namespace === "studio.local.createFlow"
      ? translations.createFlow
      : translations.local,
}));

import {
  CreateFlowDialog,
  createFlowValidationErrorKey,
} from "@/components/studio/create-flow-dialog";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("CreateFlowDialog", () => {
  beforeEach(() => {
    translations.createFlow.mockClear();
    translations.createFlow.raw.mockClear();
    translations.local.mockClear();
  });

  it("uses the one Flow-specific wizard for package creation and exposes every required metadata field", async () => {
    const host = document.createElement("div");
    const opener = document.createElement("button");

    document.body.append(opener, host);
    const root = createRoot(host);
    const close = vi.fn(() => root.render(null));

    opener.focus();
    try {
      await act(async () =>
        root.render(
          createElement(CreateFlowDialog, {
            mode: "new-package",
            busy: false,
            requestError: null,
            onClose: close,
            onSubmit: async () => {},
          }),
        ),
      );
      const html = document.body.innerHTML;

      expect(html).toContain('data-testid="create-flow-dialog"');
      expect(html).toContain('data-testid="create-flow-package-name"');
      expect(html).toContain('data-testid="create-flow-id"');
      expect(html).toContain('data-testid="create-flow-title"');
      expect(html).toContain('data-testid="create-flow-summary"');
      expect(html).toContain('data-testid="create-flow-route-when"');
      expect(html).toContain('data-testid="create-flow-submit"');
      expect(html).not.toMatch(/frontmatter/i);
      expect(translations.local).toHaveBeenCalledWith("cancel");
      expect(translations.createFlow).not.toHaveBeenCalledWith("cancel");
      expect(translations.createFlow.raw).toHaveBeenCalledWith("linksHint");
      expect(translations.createFlow.raw).toHaveBeenCalledWith("sourcesHint");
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
    }
  });

  it("maps each required Flow field to a localized actionable validation key", () => {
    expect(createFlowValidationErrorKey(["id"])).toBe("invalidFlowId");
    expect(createFlowValidationErrorKey(["metadata", "title"])).toBe(
      "invalidDisplayTitle",
    );
    expect(createFlowValidationErrorKey(["metadata", "summary"])).toBe(
      "invalidSummary",
    );
    expect(createFlowValidationErrorKey(["metadata", "route_when"])).toBe(
      "invalidRouteWhen",
    );
  });
});
