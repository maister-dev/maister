// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import {
  ScratchLauncher,
  type ScratchLauncherProps,
} from "@/components/scratch/scratch-launcher";

const translate = vi.hoisted(() => (key: string) => key);

vi.mock("next-intl", () => ({ useTranslations: () => translate }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("sends the chosen runner and effort with a native file attachment", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.startsWith("/api/scratch-runs/launch-options"))
      return Response.json({
        machine: { id: "local", label: "Local", readOnly: true },
        projects: [
          {
            id: "project",
            slug: "fixture",
            name: "Fixture",
            mainBranch: "main",
          },
        ],
        selectedProjectId: "project",
        defaultRunnerId: "first",
        branches: ["main"],
        runners: ["first", "second"].map((id) => ({
          id,
          displayLabel: id,
          adapter: "claude",
          capabilityAgent: "claude",
          model: null,
          providerKind: "anthropic",
          permissionPolicy: "default",
          enabled: true,
          ready: true,
        })),
        workModes: [{ id: "auto", label: "Auto", selectedByDefault: true }],
        reasoningEfforts: [
          { id: "high", label: "High", selectedByDefault: true },
          { id: "low", label: "Low", selectedByDefault: false },
        ],
        capabilities: {
          mcps: [],
          skills: [],
          rules: [],
          agentDefinitions: [],
          restrictions: [],
          defaultSelectedMcpIds: [],
        },
      });
    if (url === "/api/scratch-runs")
      return Response.json(
        { error: "fixture refused after receipt" },
        { status: 422 },
      );

    return Response.json([]);
  });

  document.body.append(host);
  vi.stubGlobal("fetch", fetcher);
  try {
    await act(async () => {
      root.render(
        createElement<ScratchLauncherProps>(ScratchLauncher, {
          initialProjectId: "project",
          initialPrompt: "Review the checklist",
        }),
      );
    });
    for (const [label, value] of [
      ["runner", "second"],
      ["reasoningEffort", "low"],
    ] as const) {
      const trigger = host.querySelector<HTMLButtonElement>(
        `button[aria-haspopup="listbox"][aria-label=${JSON.stringify(label)}]`,
      )!;

      await act(async () => trigger.click());
      const option = document.querySelector<HTMLElement>(
        `[role="option"][data-key=${JSON.stringify(`v:${value}`)}]`,
      )!;

      await act(async () => option.click());
    }
    const picker = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["evidence"], "proof.txt", { type: "text/plain" });

    Object.defineProperty(picker, "files", { value: [file] });
    await act(async () =>
      picker.dispatchEvent(new Event("change", { bubbles: true })),
    );
    const submit = host.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;

    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    const body = fetcher.mock.calls.find(
      ([url]) => url === "/api/scratch-runs",
    )?.[1]?.body;

    expect(body).toBeInstanceOf(FormData);
    const data = body as FormData;

    expect(JSON.parse(String(data.get("payload")))).toMatchObject({
      projectId: "project",
      runnerId: "second",
      reasoningEffort: "low",
      prompt: "Review the checklist",
    });
    expect(data.getAll("files")).toEqual([file]);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
