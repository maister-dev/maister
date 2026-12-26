// @vitest-environment jsdom

import type {
  RunIsolationProjection,
  RunIsolationSlot,
  RunIsolationSnapshot,
} from "@/lib/execution-isolation/run-projection-contract";
import type { PeekFrame } from "@/lib/runs/peek-stream-contract";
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
import { AssignmentStreamProvider } from "@/components/specialist-assignments/assignment-stream-provider";
import { AssignmentLiveRefresh } from "@/components/specialist-assignments/assignment-live-refresh";
import messages from "@/messages/en.json";
import messagesRu from "@/messages/ru.json";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));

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
  static opened = 0;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();

  constructor(readonly url: string) {
    Stream.opened++;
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
  Stream.opened = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const companyHeld: RunIsolationProjection = {
  version: 1,
  slots: [
    {
      slotKey: "slot-company",
      class: "isolated",
      status: "verified",
      os: "darwin",
      workspace: "none",
      retirement: "held",
      limitingLayer: null,
      action: "retry_verification",
    },
  ],
};
const companyVerified: RunIsolationProjection = {
  version: 1,
  slots: [{ ...companyHeld.slots[0]!, retirement: "verified", action: null }],
};

function renderCompanyAssignment(
  liveRunId: string | null,
  retirementRunIds: string[],
): HTMLDivElement {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Stream);
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  div = document.createElement("div");
  document.body.append(div);
  root = createRoot(div);
  act(() =>
    root?.render(
      withChildren(
        AssignmentStreamProvider,
        { assignmentId: "assignment", liveRunId, retirementRunIds },
        [
          createElement(AssignmentLiveRefresh, {
            key: "refresh",
            assignmentId: "assignment",
            revision: 2,
            runId: liveRunId,
          }),
          ...retirementRunIds.map((runId) =>
            createElement(RunIsolationInspector, {
              key: runId,
              runId,
              initial: companyHeld,
              labels: messages.run.isolation,
              canRetryVerification: true,
            }),
          ),
        ],
      ),
    ),
  );

  return div;
}

function snapshotResponse(
  isolation: RunIsolationProjection,
  canRetryVerification: boolean,
): Response {
  return Response.json({
    isolation,
    canRetryVerification,
  } satisfies RunIsolationSnapshot);
}

function assignmentReady(anchorRunId: string): PeekFrame {
  return {
    type: "peek.ready",
    anchorRunId,
    selectedRunId: null,
    selectionState: "none",
  };
}

it.each([null, "company-active"])(
  "follows late retirement of a terminal company Run on one assignment stream alongside %s",
  async (liveRunId) => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(snapshotResponse(companyHeld, true))
      .mockResolvedValueOnce(snapshotResponse(companyVerified, true));

    vi.stubGlobal("fetch", read);
    const container = renderCompanyAssignment(liveRunId, ["company-run"]);
    const anchor = liveRunId ?? "company-run";
    const source = Stream.active!;

    expect(source.url).toContain(`/api/runs/${anchor}/peek/stream?`);
    expect(source.url).toContain("isolation=1");
    expect(source.url).toContain("isolationAssignment=assignment");
    await act(async () => source.emit(assignmentReady(anchor)));
    expect(container.textContent).toContain("Scope held pending proof");
    expect(source.close).not.toHaveBeenCalled();
    await act(async () =>
      source.emit({
        type: "inspector.changed",
        runId: anchor,
        kind: "isolation",
      }),
    );
    expect(container.textContent).toContain("Scope retirement verified");
    expect(container.textContent).not.toContain("Retry verification");
    expect(read.mock.calls.map(([url]) => url)).toEqual([
      "/api/runs/company-run/isolation",
      "/api/runs/company-run/isolation",
    ]);
    expect(Stream.opened).toBe(1);
    expect(source.close).toHaveBeenCalledTimes(liveRunId ? 0 : 1);
  },
);

it("reconciles the second terminal Run when retirement changes the assignment stream anchor", async () => {
  const first = Promise.withResolvers<Response>();
  const read = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(snapshotResponse(companyHeld, true))
    .mockResolvedValueOnce(snapshotResponse(companyVerified, true));

  vi.stubGlobal("fetch", read);
  const container = renderCompanyAssignment(null, ["run-a", "run-b"]);
  const sourceA = Stream.active!;

  expect(sourceA.url).toContain("/api/runs/run-a/peek/stream?");
  await act(async () => sourceA.emit(assignmentReady("run-a")));
  expect(read).toHaveBeenCalledTimes(2);
  await act(async () => first.resolve(snapshotResponse(companyVerified, true)));
  expect(sourceA.close).toHaveBeenCalledOnce();
  expect(container.textContent).toContain("Scope held pending proof");

  const sourceB = Stream.active!;

  expect(sourceB.url).toContain("/api/runs/run-b/peek/stream?");
  await act(async () => sourceB.emit(assignmentReady("run-b")));
  expect(read.mock.calls.map(([url]) => url)).toEqual([
    "/api/runs/run-a/isolation",
    "/api/runs/run-b/isolation",
    "/api/runs/run-b/isolation",
  ]);
  expect(container.textContent).not.toContain("Scope held pending proof");
  expect(container.textContent).not.toContain("Retry verification");
  expect(sourceB.close).toHaveBeenCalledOnce();
  expect(Stream.opened).toBe(2);
});

it("reconnects an exhausted terminal-only assignment stream and closes after proof", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(snapshotResponse(companyHeld, true))
    .mockResolvedValueOnce(snapshotResponse(companyVerified, true));

  vi.stubGlobal("fetch", read);
  const container = renderCompanyAssignment(null, ["company-run"]);
  const ready = assignmentReady("company-run");

  await act(async () => Stream.active!.emit(ready));
  expect(container.textContent).toContain("Scope held pending proof");
  for (const delay of [500, 1000, 2000]) {
    act(() => Stream.active!.onerror?.());
    act(() => vi.advanceTimersByTime(delay));
  }
  act(() => Stream.active!.onerror?.());
  expect(Stream.opened).toBe(4);
  expect(container.textContent).toContain("streamDisconnected");
  const reconnect = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "streamReconnect",
  );

  expect(reconnect).toBeDefined();
  act(() => reconnect!.click());
  expect(Stream.opened).toBe(5);
  await act(async () => Stream.active!.emit(ready));
  expect(read).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain("Scope retirement verified");
  expect(Stream.active!.close).toHaveBeenCalledOnce();
  expect(
    container.querySelector('[data-testid="run-stream-liveness"]'),
  ).toBeNull();
});

it("rechecks the recovery grant without losing readable proof after a denied action", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(snapshotResponse(companyHeld, true))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(snapshotResponse(companyHeld, false));

  vi.stubGlobal("fetch", read);
  const container = renderCompanyAssignment(null, ["company-run"]);

  await act(async () => Stream.active!.emit(assignmentReady("company-run")));
  const retry = container.querySelector<HTMLButtonElement>("section button")!;

  expect(retry.textContent).toBe("Retry verification");
  await act(async () => retry.click());
  expect(read.mock.calls.map(([url]) => url)).toEqual([
    "/api/runs/company-run/isolation",
    "/api/runs/company-run/isolation/retry-verification",
    "/api/runs/company-run/isolation",
  ]);
  expect(container.textContent).toContain("Scope held pending proof");
  expect(container.querySelector("section button")).toBeNull();
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector('[role="note"]')?.textContent).toBe(
    messages.run.isolation.retryVerificationReadOnly,
  );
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
      canRetryVerification: true,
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
    requests[1].resolve(snapshotResponse(verified, true)),
  );
  expect(div.textContent).toContain("macOS");
  await act(async () =>
    requests[0].resolve(snapshotResponse(initial, true)),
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
    requests[3].resolve(snapshotResponse(held, true)),
  );
  expect(div.textContent).toContain("Protection unavailable");
  expect(div.textContent).toContain("Scope held pending proof");
  expect(div.textContent).toContain("Limited by the assigned execution host");
  expect(div.textContent).toContain(
    "Choose a host that supports the requested protection.",
  );
  expect(div.textContent).not.toContain("macOS");

  const retryable: RunIsolationProjection = {
    version: 1,
    slots: [
      {
        ...verified.slots[1]!,
        retirement: "held",
        action: "retry_verification",
      },
    ],
  };
  act(() =>
    Stream.active?.emit({
      type: "inspector.changed",
      runId: "run-1",
      kind: "isolation",
    }),
  );
  await act(async () =>
    requests[4].resolve(snapshotResponse(retryable, true)),
  );
  expect(div.textContent).toContain("macOS");
  expect(div.querySelector("button")?.textContent).toBe("Retry verification");
  const beforeHide = Stream.active;
  const visibility = (value: DocumentVisibilityState): void => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value,
    });
    act(() => document.dispatchEvent(new Event("visibilitychange")));
  };

  visibility("hidden");
  expect(beforeHide?.close).toHaveBeenCalledOnce();
  visibility("visible");
  expect(Stream.active).not.toBe(beforeHide);
  expect(div.textContent).not.toContain("macOS");
  expect(div.querySelector("button")).toBeNull();
  act(() => Stream.active?.emit(ready));
  expect(div.textContent).toContain("Checking isolation evidence");
  expect(div.querySelector("button")).toBeNull();
  await act(async () =>
    requests[5].resolve(snapshotResponse(retryable, false)),
  );
  expect(div.textContent).toContain("Scope held pending proof");
  expect(div.querySelector("button")).toBeNull();
  expect(div.querySelector('[role="note"]')?.textContent).toBe(
    messages.run.isolation.retryVerificationReadOnly,
  );

  visibility("hidden");
  visibility("visible");
  act(() => Stream.active?.emit(ready));
  await act(async () =>
    requests[6].resolve(new Response(null, { status: 404 })),
  );
  expect(div.textContent).toContain("Isolation evidence unavailable");
  expect(div.textContent).not.toContain("macOS");
  expect(div.querySelector("button")).toBeNull();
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

it("renders company specialist Run projections (both legacy/unverified and isolated/verified workspace=none) in EN and RU without leaking paths or raw policy", () => {
  const legacySlotKey =
    "slot-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const isolatedSlotKey =
    "slot-111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0000";
  // Legacy company specialist slots have class: "legacy", os: null, workspace: null, retirement: "unknown".
  const legacySpecialistProjection: RunIsolationProjection = {
    version: 1,
    slots: [
      {
        slotKey: legacySlotKey,
        class: "legacy",
        status: "unverified",
        os: null,
        workspace: null,
        retirement: "unknown",
        limitingLayer: null,
        action: null,
      },
    ],
  };
  // Protected company specialist slots run repository-free (workspace: "none") under verified isolation.
  const isolatedSpecialistProjection: RunIsolationProjection = {
    version: 1,
    slots: [
      {
        slotKey: isolatedSlotKey,
        class: "isolated",
        status: "verified",
        os: "darwin",
        workspace: "none",
        retirement: "verified",
        limitingLayer: null,
        action: null,
      },
    ],
  };

  renderInspectorOnce(
    "run-company-specialist-legacy",
    legacySpecialistProjection,
    messages.run.isolation,
    (container) => {
      const text = container.textContent ?? "";

      expect(text).toContain("Execution isolation");
      expect(text).toContain("Legacy execution · Unverified");
      expect(text).not.toContain("Protected execution");
      expect(text).not.toContain("Applied and verified");
      expect(text).not.toContain("Scope ");
      expectNoLeakedHostPathsOrPolicy(container, legacySlotKey);
    },
  );

  renderInspectorOnce(
    "run-company-specialist-legacy",
    legacySpecialistProjection,
    messagesRu.run.isolation,
    (container) => {
      const text = container.textContent ?? "";

      expect(text).toContain("Изоляция выполнения");
      expect(text).toContain("Выполнение в прежнем режиме · Не подтверждено");
      expect(text).not.toContain("Защищённое выполнение");
      expect(text).not.toContain("Применено и подтверждено");
      expect(text).not.toContain("Изолированная среда");
      expect(text).not.toContain("Завершение изолированной среды");
      expectNoLeakedHostPathsOrPolicy(container, legacySlotKey);
    },
  );

  renderInspectorOnce(
    "run-company-specialist-isolated",
    isolatedSpecialistProjection,
    messages.run.isolation,
    (container) => {
      const text = container.textContent ?? "";

      expect(text).toContain("Execution isolation");
      expect(text).toContain("Protected execution · Applied and verified");
      expect(text).toContain("macOS");
      expect(text).toContain("No repository access");
      expect(text).toContain("Scope retirement verified");
      expect(text).not.toContain("Writable worktree");
      expectNoLeakedHostPathsOrPolicy(container, isolatedSlotKey);
    },
  );

  renderInspectorOnce(
    "run-company-specialist-isolated",
    isolatedSpecialistProjection,
    messagesRu.run.isolation,
    (container) => {
      const text = container.textContent ?? "";

      expect(text).toContain("Изоляция выполнения");
      expect(text).toContain(
        "Защищённое выполнение · Применено и подтверждено",
      );
      expect(text).toContain("macOS");
      expect(text).toContain("Без доступа к репозиторию");
      expect(text).toContain("Завершение изолированной среды подтверждено");
      expect(text).not.toContain("Рабочее дерево с правом записи");
      expectNoLeakedHostPathsOrPolicy(container, isolatedSlotKey);
    },
  );
});

it("renders company Flow Run optional/legacy projection (repository-free) in EN and RU without disclosing host paths", () => {
  const slotKey =
    "slot-fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
  // Company Flow runs capture optional isolation (required: false) and project as legacy/unverified.
  const flowProjection: RunIsolationProjection = {
    version: 1,
    slots: [
      {
        slotKey,
        class: "legacy",
        os: null,
        workspace: null,
        status: "unverified",
        retirement: "unknown",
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
      expect(text).toContain("Legacy execution · Unverified");
      expect(text).not.toContain("Protected execution");
      expect(text).not.toContain("Writable worktree");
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
      expect(text).toContain("Выполнение в прежнем режиме · Не подтверждено");
      expect(text).not.toContain("Защищённое выполнение");
      expect(text).not.toContain("Рабочее дерево с правом записи");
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
          canRetryVerification: true,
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
          canRetryVerification: true,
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

it.each(["verified", "pending"] as const)(
  "uses the last slot's %s retirement in a 202 response without a later SSE wake",
  async (retirement) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const held: RunIsolationSlot = {
      slotKey: "slot-a",
      class: "isolated",
      status: "verified",
      os: "darwin",
      workspace: "worktree",
      retirement: "held",
      limitingLayer: null,
      action: "retry_verification",
    };
    const other: RunIsolationSlot = {
      ...held,
      slotKey: "slot-b",
      retirement: "verified",
      action: null,
    };
    const isolation: RunIsolationProjection = {
      version: 1,
      slots: [other, { ...held, retirement, action: null }],
    };
    const post = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json({ isolation }, { status: 202 }),
    );

    vi.stubGlobal("fetch", post);
    div = document.createElement("div");
    document.body.append(div);
    root = createRoot(div);
    await act(async () =>
      root?.render(
        createElement(RunIsolationInspector, {
          runId: "run-accepted",
          initial: { version: 1, slots: [other, held] },
          labels: messages.run.isolation,
          canRetryVerification: true,
        }),
      ),
    );
    await act(async () => div?.querySelector("button")!.click());
    expect(post.mock.calls.map(([, init]) => init?.method)).toEqual(["POST"]);
    expect(div.querySelectorAll("li")[1]?.textContent).toContain(
      messages.run.isolation.retirement[retirement],
    );
    expect(div.querySelector("button")).toBeNull();
    expect(div.querySelector('[role="status"]')?.textContent).toBe(
      retirement === "pending"
        ? messages.run.isolation.retryVerificationPending
        : undefined,
    );
  },
);

it("UI-P2-1 prevents late GET or late POST responses from overwriting newer verification or refusal and hides cached proof across reconnect", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const requests: Array<{
    url: string;
    method: string;
    deferred: ReturnType<typeof Promise.withResolvers<Response>>;
  }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      const deferred = Promise.withResolvers<Response>();

      requests.push({
        url,
        method: init?.method ?? "GET",
        deferred,
      });

      return deferred.promise;
    }),
  );

  const held: RunIsolationProjection = {
    version: 1,
    slots: [
      {
        slotKey: "slot-race",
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
  const verified: RunIsolationProjection = {
    version: 1,
    slots: [
      {
        ...held.slots[0]!,
        retirement: "verified",
        limitingLayer: null,
        action: null,
      },
    ],
  };

  div = document.createElement("div");
  document.body.append(div);
  root = createRoot(div);

  const renderStream = (
    overrides: Partial<{
      isolationTick: number;
      status: "open" | "closed";
      liveness: "live" | "reconnecting" | "disconnected" | "closed";
      error: string | null;
    }> = {},
  ) =>
    act(async () =>
      root?.render(
        withChildren(
          RunStreamValueProvider,
          {
            runId: "run-race",
            stream: {
              events: [],
              eventCount: overrides.isolationTick ?? 0,
              workspaceTick: 0,
              usageTick: 0,
              isolationTick: overrides.isolationTick ?? 0,
              status: overrides.status ?? "open",
              liveness: overrides.liveness ?? "live",
              lastEventId: null,
              error: overrides.error ?? null,
              reconnect: vi.fn(),
            },
          },
          createElement(RunIsolationInspector, {
            runId: "run-race",
            initial: held,
            labels: messages.run.isolation,
            canRetryVerification: true,
          }),
        ),
      ),
    );

  // 1. Automatic GET starts (gen 1), then manual POST retry starts & finishes (gen 2).
  // Late GET (gen 1) resolving with stale held data MUST NOT replace gen 2 verified proof.
  await renderStream({ isolationTick: 1 });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.method).toBe("GET");

  const retryButton = div.querySelector("button")!;

  act(() => retryButton.click());
  expect(requests).toHaveLength(2);
  expect(requests[1]?.method).toBe("POST");

  await act(async () =>
    requests[1]!.deferred.resolve(Response.json({ isolation: verified })),
  );
  expect(div.textContent).toContain("Scope retirement verified");

  // Resolve stale gen 1 GET late: must be ignored!
  await act(async () =>
    requests[0]!.deferred.resolve(snapshotResponse(held, true)),
  );
  expect(div.textContent).toContain("Scope retirement verified");
  expect(div.textContent).not.toContain("Scope held pending proof");

  // 2. Reconnect after disconnect MUST NOT flash cached proof before fresh GET authorizes.
  await renderStream({
    isolationTick: 1,
    status: "closed",
    liveness: "reconnecting",
    error: "lost",
  });
  expect(div.textContent).not.toContain("Scope retirement verified");
  expect(div.textContent).toContain("Isolation evidence unavailable");

  // Reconnect with same isolationTick: shows checking state until fresh GET finishes.
  await renderStream({ isolationTick: 1, status: "open", liveness: "live" });
  expect(requests).toHaveLength(3);
  expect(requests[2]?.method).toBe("GET");
  expect(div.textContent).toContain("Checking isolation evidence");
  expect(div.textContent).not.toContain("Scope retirement verified");

  // Restore held state so we can test late POST vs newer 403 refusal.
  await act(async () =>
    requests[2]!.deferred.resolve(snapshotResponse(held, true)),
  );
  expect(div.textContent).toContain("Scope held pending proof");

  // A pending verification is relevant only until a newer projection settles it.
  act(() => div?.querySelector("button")?.click());
  await act(async () =>
    requests
      .at(-1)!
      .deferred.resolve(Response.json({ isolation: held }, { status: 202 })),
  );
  expect(div.textContent).toContain(
    messages.run.isolation.retryVerificationPending,
  );
  await renderStream({ isolationTick: 2 });
  await act(async () =>
    requests.at(-1)!.deferred.resolve(snapshotResponse(verified, true)),
  );
  expect(div.textContent).toContain("Scope retirement verified");
  expect(div.textContent).not.toContain(
    messages.run.isolation.retryVerificationPending,
  );
  await renderStream({ isolationTick: 3 });
  await act(async () =>
    requests.at(-1)!.deferred.resolve(snapshotResponse(held, true)),
  );
  expect(div.textContent).not.toContain(
    messages.run.isolation.retryVerificationPending,
  );

  // 3. Start manual POST retry (gen N), then newer GET arrives & returns 403 refusal (gen N+1).
  // Late POST resolving with 200 verified MUST NOT restore proof after authorization refusal!
  const container = div;

  if (!container) throw new Error("Expected rendered inspector container");
  act(() => container.querySelector("button")!.click());
  const latePost = requests.at(-1)!;

  expect(latePost.method).toBe("POST");
  await renderStream({ isolationTick: 4, status: "open", liveness: "live" });
  expect(requests.at(-1)?.method).toBe("GET");

  await act(async () =>
    requests.at(-1)!.deferred.resolve(new Response(null, { status: 403 })),
  );
  expect(div.textContent).toContain("Isolation evidence unavailable");
  expect(div.textContent).not.toContain("Scope held pending proof");

  await act(async () =>
    latePost.deferred.resolve(Response.json({ isolation: verified })),
  );
  expect(div.textContent).toContain("Isolation evidence unavailable");
  expect(div.textContent).not.toContain("Scope retirement verified");
});

it("UI-P3 renders one Run-wide Retry button for authorized operators and hides it for read-only viewers", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const twoHeldSlots: RunIsolationProjection = {
    version: 1,
    slots: [
      {
        slotKey: "slot-a",
        class: "isolated",
        status: "verified",
        os: "darwin",
        workspace: "worktree",
        retirement: "held",
        limitingLayer: "host",
        action: "retry_verification",
      },
      {
        slotKey: "slot-b",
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

  div = document.createElement("div");
  document.body.append(div);
  root = createRoot(div);

  const closedStream = {
    events: [],
    eventCount: 0,
    workspaceTick: 0,
    usageTick: 0,
    isolationTick: 0,
    status: "closed" as const,
    liveness: "closed" as const,
    lastEventId: null,
    error: null,
    reconnect: vi.fn(),
  };

  // Authorized operator sees exactly ONE Run-level Retry button across multiple held slots.
  await act(async () =>
    root?.render(
      withChildren(
        RunStreamValueProvider,
        { runId: "run-two-held", stream: closedStream },
        createElement(RunIsolationInspector, {
          runId: "run-two-held",
          initial: twoHeldSlots,
          labels: messages.run.isolation,
          canRetryVerification: true,
        }),
      ),
    ),
  );
  expect(div.querySelectorAll("button")).toHaveLength(1);
  expect(div.querySelector("button")?.textContent).toBe("Retry verification");

  // Read-only viewer (default/false) sees ZERO Retry buttons and a passive note in EN & RU.
  await act(async () =>
    root?.render(
      withChildren(
        RunStreamValueProvider,
        { runId: "run-two-held", stream: closedStream },
        createElement(RunIsolationInspector, {
          runId: "run-two-held",
          initial: twoHeldSlots,
          labels: messages.run.isolation,
          canRetryVerification: false,
        }),
      ),
    ),
  );
  expect(div.querySelectorAll("button")).toHaveLength(0);
  expect(div.textContent).toContain(
    messages.run.isolation.retryVerificationReadOnly,
  );

  await act(async () =>
    root?.render(
      withChildren(
        RunStreamValueProvider,
        { runId: "run-two-held", stream: closedStream },
        createElement(RunIsolationInspector, {
          runId: "run-two-held",
          initial: twoHeldSlots,
          labels: messagesRu.run.isolation,
        }),
      ),
    ),
  );
  expect(div.querySelectorAll("button")).toHaveLength(0);
  expect(div.textContent).toContain(
    messagesRu.run.isolation.retryVerificationReadOnly,
  );
});

it("R2-15 re-fetches on return from hidden visibility when an in-flight tick or reconnect GET was aborted", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const requests: Array<{
    signal: AbortSignal | null | undefined;
    deferred: ReturnType<typeof Promise.withResolvers<Response>>;
  }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init?: RequestInit) => {
      const deferred = Promise.withResolvers<Response>();

      requests.push({ signal: init?.signal, deferred });

      return deferred.promise;
    }),
  );

  const initial: RunIsolationProjection = {
    version: 1,
    slots: [
      {
        slotKey: "slot-abort",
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
    slots: [
      {
        slotKey: "slot-abort",
        class: "isolated",
        status: "verified",
        os: "darwin",
        workspace: "worktree",
        retirement: "active",
        limitingLayer: null,
        action: null,
      },
    ],
  };

  div = document.createElement("div");
  document.body.append(div);
  root = createRoot(div);

  const renderView = (params: {
    visible: boolean;
    isolationTick: number;
    status: "open" | "closed";
    liveness: "live" | "reconnecting" | "disconnected" | "closed";
    error?: string | null;
  }) =>
    act(async () =>
      root?.render(
        withChildren(
          InspectorVisibilityContext.Provider,
          { value: params.visible },
          withChildren(
            RunStreamValueProvider,
            {
              runId: "run-abort",
              stream: {
                events: [],
                eventCount: params.isolationTick,
                workspaceTick: 0,
                usageTick: 0,
                isolationTick: params.isolationTick,
                status: params.status,
                liveness: params.liveness,
                lastEventId: null,
                error: params.error ?? null,
                reconnect: vi.fn(),
              },
            },
            createElement(RunIsolationInspector, {
              runId: "run-abort",
              initial,
              labels: messages.run.isolation,
            }),
          ),
        ),
      ),
    );

  // 1. Tick 1 starts GET #0; entering fullscreen (visible=false) aborts GET #0 before completion.
  await renderView({
    visible: true,
    isolationTick: 1,
    status: "open",
    liveness: "live",
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.signal?.aborted).toBe(false);

  await renderView({
    visible: false,
    isolationTick: 1,
    status: "open",
    liveness: "live",
  });
  expect(requests[0]?.signal?.aborted).toBe(true);

  // Returning on the SAME tick=1 MUST issue replacement GET #1 instead of treating tick 1 as consumed.
  await renderView({
    visible: true,
    isolationTick: 1,
    status: "open",
    liveness: "live",
  });
  expect(requests).toHaveLength(2);
  await act(async () =>
    requests[1]!.deferred.resolve(snapshotResponse(verified, false)),
  );
  expect(div.textContent).toContain("Applied and verified");
  expect(div.textContent).toContain("macOS");

  // 2. Disconnect, reconnect (starts re-auth GET #2), enter fullscreen before GET #2 finishes, then return.
  await renderView({
    visible: true,
    isolationTick: 1,
    status: "closed",
    liveness: "reconnecting",
    error: "lost",
  });
  await renderView({
    visible: true,
    isolationTick: 1,
    status: "open",
    liveness: "live",
  });
  expect(requests).toHaveLength(3);
  expect(div.textContent).toContain("Checking isolation evidence");

  await renderView({
    visible: false,
    isolationTick: 1,
    status: "open",
    liveness: "live",
  });
  expect(requests[2]?.signal?.aborted).toBe(true);

  // Returning on the SAME tick=1 MUST retry reconnect authorization instead of sticking in "Checking...".
  await renderView({
    visible: true,
    isolationTick: 1,
    status: "open",
    liveness: "live",
  });
  expect(requests).toHaveLength(4);
  await act(async () =>
    requests[3]!.deferred.resolve(snapshotResponse(verified, false)),
  );
  expect(div.textContent).toContain("Applied and verified");
  expect(div.textContent).not.toContain("Checking isolation evidence");
});

it("R3-14 keeps manual retry-verification POST alive across fresh initial refs and isolationTick bumps, and refreshes on 409", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const requests: Array<{
    url: string;
    method: string;
    signal?: AbortSignal;
    deferred: ReturnType<typeof Promise.withResolvers<Response>>;
  }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn((input: string | URL, init?: RequestInit) => {
      const deferred = Promise.withResolvers<Response>();

      requests.push({
        url: String(input),
        method: init?.method ?? "GET",
        signal: init?.signal ?? undefined,
        deferred,
      });

      return deferred.promise;
    }),
  );

  const held: RunIsolationProjection = {
    version: 1,
    slots: [
      {
        slotKey: "slot-held",
        class: "isolated",
        status: "unavailable",
        os: null,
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

  const renderInspector = (tick: number, initialValue: RunIsolationProjection) =>
    act(async () =>
      root?.render(
        withChildren(
          InspectorVisibilityContext.Provider,
          { value: true },
          withChildren(
            RunStreamValueProvider,
            {
              runId: "run-r314",
              stream: {
                events: [],
                eventCount: tick,
                workspaceTick: 0,
                usageTick: 0,
                isolationTick: tick,
                status: "open",
                liveness: "live",
                lastEventId: null,
                error: null,
                reconnect: vi.fn(),
              },
            },
            createElement(RunIsolationInspector, {
              runId: "run-r314",
              initial: initialValue,
              labels: messages.run.isolation,
              canRetryVerification: true,
            }),
          ),
        ),
      ),
    );

  await renderInspector(0, held);
  const retryButton = div.querySelector("button");
  expect(retryButton?.textContent).toContain("Retry verification");

  // Trigger manual POST #0
  await act(async () => {
    retryButton?.click();
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.method).toBe("POST");
  expect(requests[0]?.signal?.aborted).toBe(false);

  // Simulate router.refresh() fresh initial object reference AND server-emitted
  // execution.isolation_changed tick bump while POST #0 is still in flight.
  // Tick bump may start a background GET #1, but MUST NOT abort manual POST #0.
  await renderInspector(1, { version: 1, slots: held.slots.map((s) => ({ ...s })) });
  expect(requests[0]?.signal?.aborted).toBe(false);

  // Resolve POST #0 with 409 isolation_verification_not_held -> inspector triggers fresh GET
  await act(async () => {
    requests[0]!.deferred.resolve(
      Response.json(
        {
          code: "CONFLICT",
          reason: "isolation_verification_not_held",
          message: "Run content is unavailable",
        },
        { status: 409 },
      ),
    );
  });
  const latestGet = requests.at(-1);
  expect(latestGet?.method).toBe("GET");
  await act(async () => {
    latestGet!.deferred.resolve(snapshotResponse(retired, true));
  });
  expect(div.textContent).toContain("Applied and verified");
  expect(div.querySelector("button")).toBeNull();
});

it("R4-13: newer server-rendered initial projection survives delayed GET and delayed retry POST responses", async () => {
  type Deferred = {
    resolve: (response: Response) => void;
    reject: (reason?: unknown) => void;
  };
  const requests: Array<{
    method: string;
    signal: AbortSignal | undefined;
    deferred: Deferred;
  }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      let resolve!: (response: Response) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<Response>((res, rej) => {
        resolve = res;
        reject = rej;
      });

      requests.push({
        method: init?.method ?? "GET",
        signal: init?.signal ?? undefined,
        deferred: { resolve, reject },
      });

      return promise;
    }),
  );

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
        limitingLayer: null,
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

  const renderInspector = (tick: number, initialValue: RunIsolationProjection) =>
    act(async () =>
      root?.render(
        withChildren(
          InspectorVisibilityContext.Provider,
          { value: true },
          withChildren(
            RunStreamValueProvider,
            {
              runId: "run-r413",
              stream: {
                events: [],
                eventCount: tick,
                workspaceTick: 0,
                usageTick: 0,
                isolationTick: tick,
                status: "open",
                liveness: "live",
                lastEventId: null,
                error: null,
                reconnect: vi.fn(),
              },
            },
            createElement(RunIsolationInspector, {
              runId: "run-r413",
              initial: initialValue,
              labels: messages.run.isolation,
              canRetryVerification: true,
            }),
          ),
        ),
      ),
    );

  // Part 1: Delayed background GET must not overwrite a newer server-rendered `initial`.
  await renderInspector(0, held);
  await renderInspector(1, held);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.method).toBe("GET");

  // Newer server-rendered projection arrives (retired) while GET #0 is still in flight.
  await renderInspector(1, retired);
  expect(div.textContent).toContain("Scope retirement verified");
  expect(div.querySelector("button")).toBeNull();

  // Delayed GET #0 resolves with stale `held` projection -> must be ignored.
  await act(async () => {
    requests[0]!.deferred.resolve(snapshotResponse(held, true));
  });
  expect(div.textContent).toContain("Scope retirement verified");
  expect(div.querySelector("button")).toBeNull();

  // Part 2: Delayed manual retry POST must not overwrite a newer server-rendered `initial`.
  await renderInspector(1, held);
  const retryButton = div.querySelector("button");
  expect(retryButton?.textContent).toContain("Retry verification");
  await act(async () => {
    retryButton?.click();
  });
  const postReq = requests.at(-1);
  expect(postReq?.method).toBe("POST");

  // Newer server-rendered `retired` arrives while POST is still in flight.
  await renderInspector(1, retired);
  expect(div.textContent).toContain("Scope retirement verified");
  expect(div.querySelector("button")).toBeNull();

  // Delayed POST resolves with stale `held` 202 payload -> must NOT overwrite `retired`.
  await act(async () => {
    postReq!.deferred.resolve(Response.json({ isolation: held }, { status: 202 }));
  });
  expect(div.textContent).toContain("Scope retirement verified");
  expect(div.querySelector("button")).toBeNull();
});
