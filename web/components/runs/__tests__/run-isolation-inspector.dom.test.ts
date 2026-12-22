// @vitest-environment jsdom

import type { RunIsolationProjection } from "@/lib/execution-isolation/run-projection-contract";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { RunIsolationInspector } from "@/components/runs/run-isolation-inspector";
import { RunWorkbenchStreamProvider } from "@/components/runs/run-workbench-stream-provider";
import messages from "@/messages/en.json";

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
