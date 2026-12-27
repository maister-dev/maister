// @vitest-environment jsdom

import { NextIntlClientProvider } from "next-intl";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import messages from "../../../messages/en.json";
import messagesRu from "../../../messages/ru.json";

import { ProjectExecutionHostSettings } from "@/components/board/panels/project-execution-host-settings";

it("keeps the reapproval read through a matching SSE wake, catches up to newer evidence and honors access loss", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const copy = messagesRu.board.executionHostSettings;
  const snapshot = (
    viewRevision: string,
    state: "sourceChanged" | "pendingApply" | "applied",
  ) =>
    Response.json(
      {
        placement: { kind: "inherit" },
        directHosts: [],
        runnerChoices: [],
        source: {
          reason: null,
          sourceRevision: "2",
          branch: "refs/heads/approved",
        },
        bindings: [
          {
            hostId: "personal",
            displayName: "Personal supervisor",
            offerId: "offer",
            repositoryId: "repo",
            sourceRevision: "2",
            state,
            connectionState: "disconnected",
            grantRevision: state === "sourceChanged" ? null : "2",
          },
        ],
        viewRevision,
      },
      { headers: { etag: `"${viewRevision}"` } },
    );
  let notify: (viewRevision?: string) => void;
  const reads: Array<ReturnType<typeof Promise.withResolvers<Response>>> = [];

  document.body.append(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "EventSource",
    class {
      onmessage?: (event: MessageEvent<string>) => void;
      constructor() {
        notify = (viewRevision) =>
          this.onmessage?.(
            new MessageEvent("message", {
              data: JSON.stringify(
                viewRevision
                  ? { type: "projectHostSettingsChanged", viewRevision }
                  : { type: "projectHostSettingsAccessEnded" },
              ),
            }),
          );
      }
      close(): void {}
    },
  );
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "PATCH") return Response.json({ revision: "2" });
    const request = Promise.withResolvers<Response>();

    reads.push(request);
    return request.promise;
  });
  try {
    const provider = {
      locale: "ru",
      messages: messagesRu,
      timeZone: "UTC",
      children: createElement(ProjectExecutionHostSettings, { slug: "course" }),
    };

    await act(async () =>
      root.render(createElement(NextIntlClientProvider, provider)),
    );
    await act(async () => reads[0].resolve(snapshot("old", "sourceChanged")));
    const approve = container.querySelector<HTMLButtonElement>("li button")!;

    expect(approve.textContent).toBe(copy.approveNewSource);
    await act(async () => approve.click());
    expect(reads).toHaveLength(2);
    await act(async () => notify("approved"));
    await act(async () =>
      reads[1].resolve(snapshot("approved", "pendingApply")),
    );
    expect(container.textContent).toContain(copy.state.pendingApply);
    expect(reads).toHaveLength(2);

    await act(async () => notify("progress"));
    await act(async () => notify("applied"));
    expect(reads).toHaveLength(3);
    await act(async () =>
      reads[2].resolve(snapshot("progress", "pendingApply")),
    );
    expect(reads).toHaveLength(4);
    await act(async () => reads[3].resolve(snapshot("applied", "applied")));
    expect(container.textContent).toContain(copy.state.applied);

    await act(async () => notify("changed"));
    await act(async () => notify());
    await act(async () =>
      reads[4].resolve(snapshot("changed", "pendingApply")),
    );
    expect(container.textContent).not.toContain("Personal supervisor");
    expect(container.textContent).toContain(copy.requestFailed);
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("IT-ONB-08 scopes consent and feedback to one host and the displayed runner revision", async () => {
  const container = document.createElement("div");

  document.body.append(container);
  const root = createRoot(container);
  const revision = "a".repeat(64);
  const writes: unknown[] = [];

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let getCount = 0;
  let streamCount = 0;
  let disconnect: () => void = () => {
    throw new Error("Missing settings stream");
  };
  let refresh: () => void = () => {
    throw new Error("Missing settings stream");
  };

  vi.stubGlobal(
    "EventSource",
    class {
      static CLOSED = 2;
      readyState = 1;
      onerror?: () => void;
      onopen?: () => void;
      onmessage?: (event: MessageEvent<string>) => void;
      constructor() {
        streamCount++;
        disconnect = () => {
          this.readyState = 2;
          this.onerror?.();
        };
        queueMicrotask(() => {
          this.onopen?.();
          this.onmessage?.(
            new MessageEvent("message", {
              data: JSON.stringify({
                type: "projectHostSettingsChanged",
                viewRevision: "initial",
              }),
            }),
          );
        });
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
  let checkedAt: string | null = "2030-12-31T12:00:00Z";
  let status = 200;
  let result = "ready";
  let observation = "runner_smoke_required";
  let inProgress = false;
  let cooldown: string | null = null;

  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      writes.push(JSON.parse(String(init.body)));
      if (status === 200) checkedAt = null;

      return Response.json({ readiness: result }, { status });
    }

    getCount++;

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
            checkedAt,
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
    expect(getCount).toBe(1);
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
    checkedAt = "2031-01-01T11:00:00Z";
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
    checkedAt = "2031-01-01T12:00:00Z";
    await act(async () => refresh());
    expect(feedback()).toContain(copy.readiness.ready);
    expect(feedback()).not.toContain(copy.checkNeedsSetup);
    await act(async () => disconnect());
    expect(container.textContent).toContain(copy.liveUnavailable);
    expect(south.disabled).toBe(true);
    const reload = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === copy.reload,
    )!;

    await act(async () => reload.click());
    expect(streamCount).toBe(2);
    expect(container.textContent).not.toContain(copy.liveUnavailable);
    expect(south.disabled).toBe(false);
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("omits anyEligible and suppresses portable_source_required on single-host projects with zero hosts", async () => {
  const container = document.createElement("div");

  document.body.append(container);
  const root = createRoot(container);

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "EventSource",
    class {
      static CLOSED = 2;
      readyState = 1;
      close(): void {}
    },
  );
  vi.stubGlobal("fetch", async () =>
    Response.json(
      {
        placement: { kind: "inherit" },
        directHosts: [],
        bindings: [],
        defaultRunnerId: null,
        runnerChoices: [],
        viewRevision: "initial",
        source: {
          locator: null,
          branch: "main",
          sourceRevision: "1",
          reason: "portable_source_required",
        },
      },
      { headers: { etag: '"single-host-1"' } },
    ),
  );

  try {
    const provider = {
      locale: "en",
      messages,
      timeZone: "UTC",
      children: createElement(ProjectExecutionHostSettings, {
        slug: "local-only",
      }),
    };

    await act(async () =>
      root.render(createElement(NextIntlClientProvider, provider)),
    );

    expect(container.textContent).not.toContain(
      messages.board.executionHostSettings.source.portable_source_required,
    );

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    )!;

    await act(async () => trigger.click());
    const keys = [...document.querySelectorAll('[role="option"]')].map((el) =>
      el.getAttribute("data-key"),
    );

    expect(keys).toEqual(["v:inherit", "v:anyEligible"]);
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("preserves a previously saved anyEligible option when zero hosts remain eligible", async () => {
  const container = document.createElement("div");

  document.body.append(container);
  const root = createRoot(container);

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "EventSource",
    class {
      static CLOSED = 2;
      readyState = 1;
      close(): void {}
    },
  );
  vi.stubGlobal("fetch", async () =>
    Response.json(
      {
        placement: { kind: "anyEligible" },
        directHosts: [],
        bindings: [
          {
            hostId: "offered-1",
            displayName: "Offered Host",
            state: "offered",
            connectionState: "connected",
            grantRevision: null,
            repositoryId: "repo-1",
            sourceRevision: "1",
            selectedRunnerReadiness: null,
          },
        ],
        defaultRunnerId: null,
        runnerChoices: [],
        viewRevision: "initial",
        source: {
          locator: null,
          branch: "main",
          sourceRevision: "1",
          reason: "portable_source_required",
        },
      },
      { headers: { etag: '"saved-auto-1"' } },
    ),
  );

  try {
    const provider = {
      locale: "en",
      messages,
      timeZone: "UTC",
      children: createElement(ProjectExecutionHostSettings, {
        slug: "saved-auto",
      }),
    };

    await act(async () =>
      root.render(createElement(NextIntlClientProvider, provider)),
    );

    expect(container.textContent).toContain(
      messages.board.executionHostSettings.source.portable_source_required,
    );

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    )!;

    await act(async () => trigger.click());
    const keys = [...document.querySelectorAll('[role="option"]')].map((el) =>
      el.getAttribute("data-key"),
    );

    expect(keys).toEqual(["v:inherit", "v:anyEligible"]);
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
