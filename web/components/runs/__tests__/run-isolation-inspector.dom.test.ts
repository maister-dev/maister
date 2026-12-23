// @vitest-environment jsdom

import type { RunIsolationProjection } from "@/lib/execution-isolation/run-projection-contract";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { RunIsolationInspector } from "@/components/runs/run-isolation-inspector";
import { RunWorkbenchStreamProvider } from "@/components/runs/run-workbench-stream-provider";
import messages from "@/messages/en.json";
import messagesRu from "@/messages/ru.json";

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
      expect(text).toContain("Выполнение в прежнем режиме · Не подтверждена");
      expect(text).toContain("Без доступа к репозиторию");
      expect(text).not.toContain("Защищённое выполнение");
      expect(text).not.toContain("Применена и подтверждена");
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
        "Защищённое выполнение · Применена и подтверждена",
      );
      expect(text).toContain("macOS");
      expect(text).toContain("Рабочее дерево с правом записи");
      expect(text).toContain("Завершение изолированной среды подтверждено");
      expect(text).not.toContain("Выполнение в прежнем режиме");
      expect(text).not.toContain("Не подтверждена");
      expectNoLeakedHostPathsOrPolicy(container, slotKey);
    },
  );
});
