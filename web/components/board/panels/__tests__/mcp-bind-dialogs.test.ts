// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations:
    () =>
    (key: string, vars?: Record<string, unknown>): string =>
      vars ? `${key}:${JSON.stringify(vars)}` : key,
}));

import {
  MatchDialog,
  OverlayDialog,
} from "@/components/board/panels/mcp-bind-dialogs";
import { type McpBindingView } from "@/components/board/panels/mcp-panel";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

function render(element: ReactElement): HTMLElement {
  const host = document.createElement("div");

  document.body.appendChild(host);
  const mounted = createRoot(host);

  root = mounted;
  act(() => mounted.render(element));

  return document.querySelector<HTMLElement>('[role="dialog"]')!;
}

describe("MatchDialog (W-D, T6.2)", () => {
  it("renders platform + project candidates, warns on untrusted, and offers a bind confirm", () => {
    const markup = render(
      createElement(MatchDialog, {
        slug: "proj",
        refId: "github",
        candidates: [
          {
            targetKind: "platform",
            targetId: "github",
            transport: "stdio",
            trust: "untrusted",
          },
          { targetKind: "project", targetId: "row-1", transport: "stdio" },
        ],
        onClose: vi.fn(),
        onDone: vi.fn(),
      }),
    );

    expect(
      markup.querySelector('[data-testid="mcp-match-candidate-platform"]'),
    ).not.toBeNull();
    expect(
      markup.querySelector('[data-testid="mcp-match-candidate-project"]'),
    ).not.toBeNull();
    expect(
      markup.querySelector('[data-testid="mcp-match-confirm"]'),
    ).not.toBeNull();
    // An untrusted platform candidate is offered but flagged (trusted-or-warned).
    expect(markup.textContent).toContain("matchUntrustedWarn");
  });

  it("shows the no-candidates message when nothing matches", () => {
    const markup = render(
      createElement(MatchDialog, {
        slug: "proj",
        refId: "github",
        candidates: [],
        onClose: vi.fn(),
        onDone: vi.fn(),
      }),
    );

    expect(markup.textContent).toContain("matchNoCandidates");
  });
});

describe("OverlayDialog (W-C, T6.2)", () => {
  it("seeds the env-remap editor from the binding overlay (NAMES only)", () => {
    const binding: McpBindingView = {
      refId: "github",
      targetKind: "platform",
      targetId: "github",
      enabled: true,
      configOverlay: { envRemap: { GITHUB_TOKEN: "env:PROJ_A_TOKEN" } },
      recommendedHint: null,
    };
    const markup = render(
      createElement(OverlayDialog, {
        slug: "proj",
        binding,
        slots: { env: ["GITHUB_TOKEN"], header: [] },
        onClose: vi.fn(),
        onDone: vi.fn(),
      }),
    );

    expect(markup.textContent).toContain("overlayEnvRemap");
    const values = [...markup.querySelectorAll("input")].map(
      (input) => input.value,
    );

    expect(values).toContain("GITHUB_TOKEN");
    expect(values).toContain("env:PROJ_A_TOKEN");
    expect(
      markup.querySelector('[data-testid="mcp-overlay-save"]'),
    ).not.toBeNull();
  });
});
