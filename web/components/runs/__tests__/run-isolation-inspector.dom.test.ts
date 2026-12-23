// @vitest-environment jsdom

import type { RunIsolationProjection } from "@/lib/execution-isolation/run-projection-contract";
import type { ComponentType, ReactElement, ReactNode } from "react";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { RunIsolationInspector } from "@/components/runs/run-isolation-inspector";
import {
  InspectorVisibilityContext,
  RunStreamValueProvider,
} from "@/components/runs/run-stream-provider";
import { RunWorkbenchStreamProvider } from "@/components/runs/run-workbench-stream-provider";
import messages from "@/messages/en.json";
import messagesRu from "@/messages/ru.json";

function withChildren<P extends { children?: ReactNode }>(
  Component: ComponentType<P>,
  props: Omit<P, "children">,
  children: ReactNode,
): ReactElement {
  return createElement(
    Component as ComponentType<Omit<P, "children">>,
    props,
    children,
  );
}

class Stream {
  static active: Stream | undefined;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();

  constructor(readonly url: string) {
    Stream.active = this;
  }

  emit(payload: Record<string, unknown>): void {
    this.onmessage?.(
      new MessageEvent("message", { data: JSON.stringify(payload) }),
    );
  }
}

let root: Root | undefined;
let div: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  div?.remove();
  Stream.active = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("refreshes mixed isolation history on the shared stream and clears evidence across denial and reconnect", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Stream);
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  const requests: Array<ReturnType<typeof Promise.withResolvers<Response>>> =
    [];

  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      const request = Promise.withResolvers<Response>();

      requests.push(request);

      return request.promise;
    }),
  );

  const initial: RunIsolationProjection = {
    version: 1,
    slots: [
      {
        slotKey: "slot-legacy",
        class: "legacy",
        status: "unverified",
        os: null,
        workspace: null,
        retirement: "unknown",
        limitingLayer: null,
        action: null,
      },
      {
        slotKey: "slot-isolated",
        class: "isolated",
        status: "requested",
        os: null,
        workspace: "worktree",
        retirement: "not_started",
        limitingLayer: null,
        action: null,
      },
    ],
  };
  const verified: RunIsolationProjection = {
    version: 1,
    slots: initial.slots.map((slot) =>
      slot.class === "isolated"
        ? { ...slot, status: "verified", os: "darwin", retirement: "active" }
        : slot,
    ),
  };

  div = document.createElement("div");
  document.body.append(div);
  root = createRoot(div);
  const providerProps = {
    anchorRunId: "run-1",
    selectedRunId: null,
    isolation: true,
    children: createElement(RunIsolationInspector, {
      runId: "run-1",
      initial,
      labels: messages.run.isolation,
    }),
  };

  act(() =>
    root?.render(createElement(RunWorkbenchStreamProvider, providerProps)),
  );
  expect(div.textContent).toContain("Legacy execution");
  expect(div.textContent).toContain("Requested");
  expect(div.innerHTML).not.toContain("slot-isolated");
  expect(div.textContent).not.toContain("macOS");
  expect(Stream.active?.url).toContain("isolation=1");
  const ready = {
    type: "peek.ready",
    anchorRunId: "run-1",
    selectedRunId: null,
    selectionState: "none",
  };

  act(() => Stream.active?.emit(ready));
  expect(div.textContent).toContain("Legacy execution");
  expect(div.textContent).not.toContain("Checking isolation evidence");
  act(() =>
    Stream.active?.emit({
      type: "inspector.changed",
      runId: "run-1",
      kind: "isolation",
    }),
  );
  expect(requests).toHaveLength(2);
  await act(async () =>
    requests[1].resolve(Response.json({ isolation: verified })),
  );
  expect(div.textContent).toContain("macOS");
  await act(async () =>
    requests[0].resolve(Response.json({ isolation: initial })),
  );
  expect(div.textContent).toContain("macOS");

  act(() => Stream.active?.onerror?.());
  expect(div.textContent).not.toContain("macOS");
  act(() => vi.advanceTimersByTime(500));
  act(() => Stream.active?.emit(ready));
  await act(async () =>
    requests[2].resolve(new Response(null, { status: 404 })),
  );
  expect(div.textContent).toContain("Isolation evidence unavailable");
  expect(div.textContent).not.toContain("Legacy execution");
  act(() => vi.advanceTimersByTime(1000));
  expect(requests).toHaveLength(3);

  act(() => Stream.active?.onerror?.());
  act(() => vi.advanceTimersByTime(500));
  act(() => Stream.active?.emit(ready));
  const held: RunIsolationProjection = {
    version: 1,
    slots: [
      {
        ...initial.slots[1],
        status: "unavailable",
        retirement: "held",
        limitingLayer: "host",
        action: "choose_host",
      },
    ],
  };

  await act(async () =>
    requests[3].resolve(Response.json({ isolation: held })),
  );
  expect(div.textContent).toContain("Protection unavailable");
  expect(div.textContent).toContain("Scope held pending proof");
  expect(div.textContent).toContain("Limited by the assigned execution host");
  expect(div.textContent).toContain(
    "Choose a host that supports the requested protection.",
  );
  expect(div.textContent).not.toContain("macOS");
});

function expectNoLeakedHostPathsOrPolicy(
  container: HTMLElement,
  slotKey: string,
): void {
  const html = container.innerHTML;
  const text = container.textContent ?? "";

  expect(html).not.toContain(slotKey);
  for (const forbidden of [
    "/Users/",
    "/private/",
    "/tmp/",
    "/var/",
    "/home/",
    "/etc/",
    "darwin_seatbelt",
    "linux_bwrap",
    "seatbelt",
    "bwrap",
    "hardLimits",
    "isolationIntent",
    "egress",
    "network",
  ]) {
    expect(html).not.toContain(forbidden);
    expect(text).not.toContain(forbidden);
  }
}

function renderInspectorOnce(
  runId: string,
  initial: RunIsolationProjection,
  labels: typeof messages.run.isolation,
  check: (container: HTMLElement) => void,
): void {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Stream);
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });

  const container = document.createElement("div");

  document.body.append(container);
  const localRoot = createRoot(container);

  const providerProps = {
    anchorRunId: runId,
    selectedRunId: null,
    isolation: true,
    children: createElement(RunIsolationInspector, {
      runId,
      initial,
      labels,
    }),
  };

  try {
    act(() =>
      localRoot.render(
        createElement(RunWorkbenchStreamProvider, providerProps),
      ),
    );
    check(container);
  } finally {
    act(() => localRoot.unmount());
    container.remove();
  }
}

it("renders company specialist Run projection distinctly as legacy/unverified in EN and RU without leaking paths or raw policy", () => {
  const slotKey =
    "slot-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  // RunIsolationSlot omits "not_applicable" in the projection contract; legacy slots carry
  // retirement: "unknown" and RunIsolationInspector suppresses the retirement line for class: "legacy".
  const specialistProjection: RunIsolationProjection = {
    version: 1,
    slots: [
      {
        slotKey,
        class: "legacy",
        status: "unverified",
        os: null,
        workspace: "none",
        retirement: "unknown",
        limitingLayer: null,
        action: null,
      },
    ],
  };

  renderInspectorOnce(
    "run-company-specialist",
    specialistProjection,
    messages.run.isolation,
    (container) => {
      const text = container.textContent ?? "";

      expect(text).toContain("Execution isolation");
      expect(text).toContain("Legacy execution · Unverified");
      expect(text).toContain("No repository access");
      expect(text).not.toContain("Protected execution");
      expect(text).not.toContain("Applied and verified");
      expect(text).not.toContain("Scope ");
      expectNoLeakedHostPathsOrPolicy(container, slotKey);
    },
  );

  renderInspectorOnce(
    "run-company-specialist",
    specialistProjection,
    messagesRu.run.isolation,
    (container) => {
      const text = container.textContent ?? "";

      expect(text).toContain("Изоляция выполнения");
      expect(text).toContain("Выполнение в прежнем режиме · Не подтверждено");
      expect(text).toContain("Без доступа к репозиторию");
      expect(text).not.toContain("Защищённое выполнение");
      expect(text).not.toContain("Применено и подтверждено");
      expect(text).not.toContain("Изолированная среда");
      expect(text).not.toContain("Завершение изолированной среды");
      expectNoLeakedHostPathsOrPolicy(container, slotKey);
    },
  );
});

it("renders company Flow Run projection as verified isolation in EN and RU without disclosing host paths", () => {
  const slotKey =
    "slot-fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
  const flowProjection: RunIsolationProjection = {
    version: 1,
    slots: [
      {
        slotKey,
        class: "isolated",
        os: "darwin",
        workspace: "worktree",
        status: "verified",
        retirement: "verified",
        limitingLayer: null,
        action: null,
      },
    ],
  };

  renderInspectorOnce(
    "run-company-flow",
    flowProjection,
    messages.run.isolation,
    (container) => {
      const text = container.textContent ?? "";

      expect(text).toContain("Execution isolation");
      expect(text).toContain("Protected execution · Applied and verified");
      expect(text).toContain("macOS");
      expect(text).toContain("Writable worktree");
      expect(text).toContain("Scope retirement verified");
      expect(text).not.toContain("Legacy execution");
      expect(text).not.toContain("Unverified");
      expectNoLeakedHostPathsOrPolicy(container, slotKey);
    },
  );

  renderInspectorOnce(
    "run-company-flow",
    flowProjection,
    messagesRu.run.isolation,
    (container) => {
      const text = container.textContent ?? "";

      expect(text).toContain("Изоляция выполнения");
      expect(text).toContain(
        "Защищённое выполнение · Применено и подтверждено",
      );
      expect(text).toContain("macOS");
      expect(text).toContain("Рабочее дерево с правом записи");
      expect(text).toContain("Завершение изолированной среды подтверждено");
      expect(text).not.toContain("Выполнение в прежнем режиме");
      expect(text).not.toContain("Не подтверждено");
      expectNoLeakedHostPathsOrPolicy(container, slotKey);
    },
  );
});

it("keeps initial snapshot visible on terminal closed stream and skips refresh when inspector is hidden", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetchMock = vi.fn();

  vi.stubGlobal("fetch", fetchMock);

  const initial: RunIsolationProjection = {
    version: 1,
    slots: [
      {
        slotKey: "slot-terminal",
        class: "isolated",
        status: "verified",
        os: "darwin",
        workspace: "worktree",
        retirement: "verified",
        limitingLayer: null,
        action: null,
      },
    ],
  };

  div = document.createElement("div");
  document.body.append(div);
  root = createRoot(div);

  await act(async () =>
    root?.render(
      withChildren(
        RunStreamValueProvider,
        {
          runId: "run-terminal",
          stream: {
            events: [],
            eventCount: 0,
            workspaceTick: 0,
            usageTick: 0,
            isolationTick: 0,
            status: "closed",
            liveness: "closed",
            lastEventId: null,
            error: null,
            reconnect: vi.fn(),
          },
        },
        createElement(RunIsolationInspector, {
          runId: "run-terminal",
          initial,
          labels: messages.run.isolation,
        }),
      ),
    ),
  );

  expect(div.textContent).toContain(
    "Protected execution · Applied and verified",
  );
  expect(div.textContent).toContain("macOS");
  expect(div.textContent).toContain("Scope retirement verified");
  expect(fetchMock).not.toHaveBeenCalled();

  await act(async () =>
    root?.render(
      withChildren(
        InspectorVisibilityContext.Provider,
        { value: false },
        withChildren(
          RunStreamValueProvider,
          {
            runId: "run-terminal",
            stream: {
              events: [],
              eventCount: 1,
              workspaceTick: 0,
              usageTick: 0,
              isolationTick: 2,
              status: "open",
              liveness: "live",
              lastEventId: null,
              error: null,
              reconnect: vi.fn(),
            },
          },
          createElement(RunIsolationInspector, {
            runId: "run-terminal",
            initial,
            labels: messages.run.isolation,
          }),
        ),
      ),
    ),
  );

  expect(fetchMock).not.toHaveBeenCalled();
});

it("handles interactive Retry verification with duplicate-submit guard, projection update, focus restore, and error handling", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const pendingRequest = Promise.withResolvers<Response>();
  const fetchMock = vi
    .fn()
    .mockImplementationOnce(() => pendingRequest.promise)
    .mockResolvedValueOnce(new Response(null, { status: 503 }));

  vi.stubGlobal("fetch", fetchMock);

  const held: RunIsolationProjection = {
    version: 1,
    slots: [
      {
        slotKey: "slot-held",
        class: "isolated",
        status: "verified",
        os: "darwin",
        workspace: "worktree",
        retirement: "held",
        limitingLayer: "host",
        action: "retry_verification",
      },
    ],
  };
  const retired: RunIsolationProjection = {
    version: 1,
    slots: [
      {
        slotKey: "slot-held",
        class: "isolated",
        status: "verified",
        os: "darwin",
        workspace: "worktree",
        retirement: "verified",
        limitingLayer: null,
        action: null,
      },
    ],
  };

  div = document.createElement("div");
  document.body.append(div);
  root = createRoot(div);

  await act(async () =>
    root?.render(
      withChildren(
        RunStreamValueProvider,
        {
          runId: "run-held",
          stream: {
            events: [],
            eventCount: 0,
            workspaceTick: 0,
            usageTick: 0,
            isolationTick: 0,
            status: "closed",
            liveness: "closed",
            lastEventId: null,
            error: null,
            reconnect: vi.fn(),
          },
        },
        createElement(RunIsolationInspector, {
          runId: "run-held",
          initial: held,
          labels: messages.run.isolation,
        }),
      ),
    ),
  );

  const button = div.querySelector("button");

  expect(button?.textContent).toBe("Retry verification");

  act(() => {
    button?.click();
    button?.click();
  });

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]?.[0]).toBe(
    "/api/runs/run-held/isolation/retry-verification",
  );
  expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "POST" });
  expect(div.querySelector("button")?.disabled).toBe(true);
  expect(div.querySelector("button")?.textContent).toBe(
    "Retrying verification…",
  );

  await act(async () =>
    pendingRequest.resolve(Response.json({ isolation: retired })),
  );

  expect(div.textContent).toContain("Scope retirement verified");
  expect(div.textContent).toContain("Isolation verification completed.");
  expect(div.querySelector("button")).toBeNull();
  expect(document.activeElement).toBe(
    div.querySelector('[data-testid="run-isolation-inspector"]'),
  );

  // Also test failure path preserves evidence, restores focus to button, and surfaces localized error.
  await act(async () =>
    root?.render(
      withChildren(
        RunStreamValueProvider,
        {
          runId: "run-held-2",
          stream: {
            events: [],
            eventCount: 0,
            workspaceTick: 0,
            usageTick: 0,
            isolationTick: 0,
            status: "closed",
            liveness: "closed",
            lastEventId: null,
            error: null,
            reconnect: vi.fn(),
          },
        },
        createElement(RunIsolationInspector, {
          runId: "run-held-2",
          initial: held,
          labels: messages.run.isolation,
        }),
      ),
    ),
  );

  const retryBtn2 = div.querySelector("button")!;

  retryBtn2.focus();
  await act(async () => retryBtn2.click());

  expect(div.textContent).toContain("Scope held pending proof");
  expect(div.querySelector('[role="alert"]')?.textContent).toBe(
    "Could not verify isolation on the assigned host. Try again.",
  );
  expect(document.activeElement).toBe(retryBtn2);
});
