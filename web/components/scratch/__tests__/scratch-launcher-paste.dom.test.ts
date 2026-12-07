// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ScratchLauncher } from "@/components/scratch/scratch-launcher";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

describe("UT-CLIP-04 ScratchLauncher clipboard image paste and additive file selection", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    let n = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(
      () => `blob:scratch-launch-${++n}`,
    );
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/api/scratch-runs/launch-options")) {
          return new Response(
            JSON.stringify({
              machine: { id: "local", label: "Local", readOnly: true },
              projects: [
                { id: "p1", slug: "demo", name: "Demo", mainBranch: "main" },
              ],
              selectedProjectId: "p1",
              defaultBaseBranch: "main",
              branches: ["main"],
              runners: [
                {
                  id: "r1",
                  displayLabel: "Claude",
                  adapter: "claude",
                  capabilityAgent: "claude",
                  model: null,
                  providerKind: "anthropic",
                  permissionPolicy: "default",
                  enabled: true,
                  ready: true,
                },
              ],
              defaultRunnerId: "r1",
              workModes: [
                { id: "auto", label: "Auto", selectedByDefault: true },
              ],
              reasoningEfforts: [
                { id: "high", label: "High", selectedByDefault: true },
              ],
              capabilities: {
                mcps: [],
                skills: [],
                rules: [],
                agentDefinitions: [],
                restrictions: [],
                defaultSelectedMcpIds: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        return new Response(JSON.stringify({ capabilities: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("appends pasted screenshots with unique names, prevents double-drop duplication, and removes individual items", async () => {
    await act(async () => {
      root.render(createElement(ScratchLauncher));
    });

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="capability-composer-input"]'),
      ).not.toBeNull();
    });
    const input = container.querySelector<HTMLElement>(
      '[data-testid="capability-composer-input"]',
    )!;

    const pastePng = async () => {
      const file = new File([new Uint8Array(64)], "image.png", {
        type: "image/png",
      });
      const event = new Event("paste", {
        bubbles: true,
        cancelable: true,
      }) as ClipboardEvent;
      Object.defineProperty(event, "clipboardData", {
        value: {
          items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
          files: [],
          types: ["Files"],
          getData: () => "",
        },
      });
      await act(async () => {
        input.dispatchEvent(event);
        await Promise.resolve();
      });
    };

    await pastePng();
    await pastePng();

    expect(
      container.querySelectorAll('[data-testid="pasted-image-item"]'),
    ).toHaveLength(2);
    expect(container.textContent).toContain("pasted-image-1.png");
    expect(container.textContent).toContain("pasted-image-2.png");

    const removeButtons = container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="pasted-image-remove"]',
    );

    await act(async () => {
      removeButtons[0]?.click();
    });
    expect(
      container.querySelectorAll('[data-testid="pasted-image-item"]'),
    ).toHaveLength(1);

    // Dropping a file inside CapabilityComposer must NOT bubble and duplicate via the outer form onDrop
    const dropped = new File([new Uint8Array(64)], "dropped.png", {
      type: "image/png",
    });
    const dropEvent = new Event("drop", {
      bubbles: true,
      cancelable: true,
    }) as DragEvent;
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: { files: [dropped], types: ["Files"] },
    });
    await act(async () => {
      input.dispatchEvent(dropEvent);
      await Promise.resolve();
    });
    expect(
      container.querySelectorAll('[data-testid="pasted-image-item"]'),
    ).toHaveLength(2);
  });
});
