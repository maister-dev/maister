// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import {
  AgentRetryHistoryCheckbox,
  AgentRetryHistorySelection,
} from "@/components/agents/agent-retry-history-selection";

vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("UT-UIB-15 selects a page and clears individual failed runs through the shared checkboxes", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);

  document.body.append(host);
  try {
    const selection = {
      agentId: "core:triager",
      canRetry: true,
      runIds: ["run-a", "run-b"],
      slug: "project",
      children: ["run-a", "run-b"].map((runId) =>
        createElement(AgentRetryHistoryCheckbox, { key: runId, runId }),
      ),
    };

    await act(async () => {
      root.render(createElement(AgentRetryHistorySelection, selection));
    });
    const checkboxes = [
      ...host.querySelectorAll<HTMLInputElement>(
        '[data-slot="checkbox"] input[type="checkbox"]',
      ),
    ];

    expect(checkboxes).toHaveLength(3);
    const [all, a, b] = checkboxes;

    await act(async () => all!.click());
    expect(checkboxes.every((checkbox) => checkbox.checked)).toBe(true);
    await act(async () => a!.click());
    expect(all?.checked).toBe(false);
    expect(a?.checked).toBe(false);
    expect(b?.checked).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
