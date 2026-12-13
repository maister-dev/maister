// @vitest-environment jsdom

import { NextIntlClientProvider } from "next-intl";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import messages from "../../../messages/en.json";

import { ProjectExecutionHostSettings } from "@/components/board/panels/project-execution-host-settings";

it("IT-ONB-08 scopes consent and feedback to one host and the displayed runner revision", async () => {
  const container = document.createElement("div");

  document.body.append(container);
  const root = createRoot(container);
  const revision = "a".repeat(64);
  const writes: unknown[] = [];

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let refresh: () => void = () => {
    throw new Error("Missing settings stream");
  };

  vi.stubGlobal(
    "EventSource",
    class {
      onmessage?: (event: MessageEvent<string>) => void;
      constructor() {
        refresh = () =>
          this.onmessage?.(
            new MessageEvent("message", {
              data: JSON.stringify({
                type: "projectHostSettingsChanged",
                viewRevision: "updated",
              }),
            }),
          );
      }
      close(): void {}
    },
  );
  let runnerRevision = revision;
  let status = 200;
  let result = "ready";
  let observation = "runner_smoke_required";
  let inProgress = false;
  let cooldown: string | null = null;

  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      writes.push(JSON.parse(String(init.body)));

      return Response.json({ readiness: result }, { status });
    }

    return Response.json(
      {
        placement: { kind: "inherit" },
        directHosts: [],
        defaultRunnerId: "code",
        runnerChoices: [{ id: "code", label: "Code" }],
        viewRevision: "initial",
        bindings: ["north", "south"].map((hostId) => ({
          hostId,
          displayName: hostId,
          state: "applied",
          connectionState: "connected",
          selectedRunnerReadiness: {
            runnerId: "code",
            runnerRevision,
            readiness: observation,
            checkedAt: observation === "ready" ? "2031-01-01T12:00:00Z" : null,
            checkCapable: true,
            checkInProgress: hostId === "south" && inProgress,
            cooldownUntil: hostId === "south" ? cooldown : null,
          },
        })),
      },
      { headers: { etag: '"project-1"' } },
    );
  });
  try {
    const provider = {
      locale: "en",
      messages,
      timeZone: "UTC",
      children: createElement(ProjectExecutionHostSettings, { slug: "course" }),
    };

    await act(async () =>
      root.render(createElement(NextIntlClientProvider, provider)),
    );
    const [north, south] = container.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    const checkButton = (box: HTMLInputElement) =>
      box.closest("li")!.querySelector("button")!;

    await act(async () => north.click());
    expect(checkButton(north).disabled).toBe(false);
    expect(checkButton(south).disabled).toBe(true);
    runnerRevision = "b".repeat(64);
    await act(async () => refresh());
    expect(north.checked).toBe(false);
    expect(checkButton(north).disabled).toBe(true);
    await act(async () => south.click());
    await act(async () => checkButton(south).click());
    expect(writes).toEqual([
      {
        hostId: "south",
        runnerId: "code",
        runnerRevision,
        acknowledgeProviderCheck: true,
      },
    ]);
    expect(south.closest("li")?.textContent).toContain(
      messages.board.executionHostSettings.checkSubmitted,
    );
    expect(north.closest("li")?.textContent).not.toContain(
      messages.board.executionHostSettings.checkSubmitted,
    );
    const copy = messages.board.executionHostSettings;
    const feedback = () => south.closest("li")!.textContent;
    await act(async () => south.click());
    status = 202;
    inProgress = true;
    await act(async () => checkButton(south).click());
    expect(feedback()).toContain(copy.checkPending);
    inProgress = false;
    await act(async () => refresh());
    expect(feedback()).not.toContain(copy.checkPending);
    await act(async () => south.click());
    status = 429;
    cooldown = "2031-01-01T12:00:00Z";
    await act(async () => checkButton(south).click());
    expect(feedback()).toContain("You can check again");
    cooldown = null;
    await act(async () => refresh());
    expect(feedback()).not.toContain("You can check again");
    expect(south.disabled).toBe(false);
    status = 200;
    result = "runner_configuration_unavailable";
    await act(async () => south.click());
    await act(async () => checkButton(south).click());
    expect(feedback()).toContain(copy.checkNeedsSetup);
    // Another administrator succeeds without changing the settings ETag.
    observation = "ready";
    await act(async () => refresh());
    expect(feedback()).toContain(copy.readiness.ready);
    expect(feedback()).not.toContain(copy.checkNeedsSetup);
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
