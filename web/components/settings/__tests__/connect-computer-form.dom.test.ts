// @vitest-environment jsdom

import { NextIntlClientProvider } from "next-intl";
import { StrictMode, act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { ConnectComputerForm } from "@/components/settings/connect-computer-form";
import messages from "@/messages/en.json";

const refresh = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

const flow = "a".repeat(43);
const code = "ABCD-EFGH-JKLM";
const review = {
  owner: "fixture@example.test",
  state: "reviewing",
  reviewId: "00000000-0000-4000-8000-000000000001",
  reviewRevision: 2,
  decisionNonce: "b".repeat(43),
  displayDigest: "c".repeat(64),
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  display: {
    label: "Fixture computer",
    platform: "darwin",
    arch: "arm64",
    keyFingerprint: "e".repeat(64),
    userCode: code,
  },
};

class TestEventSource extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static instances: TestEventSource[] = [];

  readyState = TestEventSource.CONNECTING;
  onopen?: () => void;
  onerror?: () => void;
  close = vi.fn(() => {
    this.readyState = TestEventSource.CLOSED;
  });

  constructor() {
    super();
    TestEventSource.instances.push(this);
  }

  event(type: string, data: object): void {
    this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
  }
}

const body = (state: string, revision = "2") => ({
  type: "hostAuthorizationState",
  state,
  revision,
  occurredAt: new Date().toISOString(),
});
const cleanup: (() => void)[] = [];

async function render(fetcher: typeof fetch) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("EventSource", TestEventSource);

  const container = document.createElement("div");

  document.body.append(container);
  const root = createRoot(container);

  cleanup.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  const providerProps = {
    locale: "en",
    messages,
    timeZone: "UTC",
    children: createElement(ConnectComputerForm, {
      flow,
      sessionTag: "s".repeat(43),
      signOutAction: vi.fn(),
    }),
  };

  await act(async () =>
    root.render(
      createElement(
        StrictMode,
        null,
        createElement(NextIntlClientProvider, providerProps),
      ),
    ),
  );

  return container;
}

afterEach(() => {
  for (const clean of cleanup.splice(0)) clean();
  TestEventSource.instances.length = 0;
  history.replaceState(null, "", "/connect-computer");
  vi.useRealTimers();
  refresh.mockClear();
  vi.unstubAllGlobals();
});

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const element = [...container.querySelectorAll("button")].find(
    (entry) => entry.textContent === label,
  );

  if (!element) throw new Error("Expected desktop authorization action");

  return element;
}

it("CT-HBA-10 keeps a bound review and its focus across stream renewal, then clears it on BFCache restore", async () => {
  const fetcher = vi.fn(async () => Response.json(review));
  const container = await render(fetcher);
  const [source] = TestEventSource.instances;

  expect(fetcher).toHaveBeenCalledExactlyOnceWith(
    "/api/me/host-authorization/review",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ mode: "bound", flowToken: flow }),
    }),
  );
  const heading = document.activeElement;

  expect(heading?.textContent).toBe(review.display.label);
  expect(container.textContent).toContain(code);
  expect(container.querySelector("time")?.getAttribute("datetime")).toBe(
    review.expiresAt,
  );

  const connect = button(container, messages.connectComputer.title);
  const reject = button(container, messages.connectComputer.cancel);

  await act(async () =>
    source.event("hostAuthorizationState", body("reviewing")),
  );
  expect(connect.disabled).toBe(false);
  await act(async () => source.onerror?.());
  expect(connect.disabled).toBe(true);
  expect(reject.disabled).toBe(true);
  expect(container.textContent).toContain(code);
  expect(document.activeElement).toBe(heading);
  expect(container.textContent).toContain(
    messages.connectComputer.reconnecting,
  );

  await act(async () => {
    const reconnect = button(container, messages.connectComputer.reconnect);

    reconnect.focus();
    reconnect.click();
  });
  expect(source.close).toHaveBeenCalled();
  expect(TestEventSource.instances).toHaveLength(2);
  const restarted = TestEventSource.instances[1];

  await act(async () => restarted.onopen?.());
  expect(connect.disabled).toBe(true);
  await act(async () =>
    restarted.event("hostAuthorizationState", body("reviewing", "1")),
  );
  expect(connect.disabled).toBe(true);

  await act(async () =>
    restarted.event("hostAuthorizationState", body("reviewing")),
  );
  expect(connect.disabled).toBe(false);
  expect(document.activeElement).toBe(heading);
  await act(async () =>
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    ),
  );
  expect(restarted.close).toHaveBeenCalled();
  expect(container.textContent).not.toContain(code);
  expect(container.textContent).toContain(messages.connectComputer.unavailable);
  expect(refresh).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenCalledOnce();
});

it("CT-HBA-10 sends only one decision in a frame and ignores a decision response after the page is hidden", async () => {
  const decision = Promise.withResolvers<Response>();
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(review))
    .mockReturnValueOnce(decision.promise);
  const container = await render(fetcher);

  await act(async () =>
    TestEventSource.instances[0].event(
      "hostAuthorizationState",
      body("reviewing"),
    ),
  );
  const accept = button(container, messages.connectComputer.title);
  const reject = button(container, messages.connectComputer.cancel);

  await act(async () => {
    accept.click();
    reject.click();
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
  const [, init] = fetcher.mock.calls[1];

  expect(JSON.parse(String(init?.body))).toMatchObject({ decision: "connect" });
  expect(container.textContent).toContain(code);

  await act(async () =>
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: true }),
    ),
  );
  expect(init?.signal?.aborted).toBe(true);
  await act(async () => decision.resolve(Response.json({ state: "approved" })));
  expect(container.textContent).not.toContain(
    messages.connectComputer.approved,
  );
  expect(container.textContent).not.toContain(code);
  expect(container.querySelector('input[name="userCode"]')).not.toBeNull();
});

it("CT-HBA-10 clears a terminal review, and keeps a settled host link when its observation expires", async () => {
  const fetcher = vi.fn(async () => Response.json(review));
  const container = await render(fetcher);
  const [source] = TestEventSource.instances;

  await act(async () =>
    source.event("hostAuthorizationState", body("rejected", "3")),
  );
  expect(source.close).toHaveBeenCalled();
  expect(container.textContent).not.toContain(code);
  const input = container.querySelector<HTMLInputElement>(
    'input[name="userCode"]',
  )!;
  const mistyped = "ABCD-9999-JKLM";

  fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(input, mistyped);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () =>
    button(container, messages.connectComputer.continue).click(),
  );
  expect(input.value).toBe(mistyped);
  expect(container.textContent).toContain(messages.connectComputer.unavailable);

  for (const clean of cleanup.splice(0)) clean();
  TestEventSource.instances.length = 0;
  const connected = await render(fetcher);
  const [watch] = TestEventSource.instances;

  await act(async () =>
    watch.event("hostAuthorizationState", {
      ...body("connected", "4"),
      hostId: "test-host",
      connected: true,
    }),
  );
  expect(connected.textContent).not.toContain(code);
  await act(async () =>
    watch.event("hostAuthorizationAccessEnded", { reason: "outcome_expired" }),
  );
  expect(watch.close).toHaveBeenCalled();
  expect(
    connected.querySelector('a[href*="host=test-host"]')?.textContent,
  ).toBe(messages.connectComputer.offer);
  expect(connected.textContent).toContain(messages.connectComputer.connected);
});

it("CT-HBA-10 expires a disconnected review locally without waiting for an SSE frame", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const container = await render(async () => Response.json(review));
  const [source] = TestEventSource.instances;

  await act(async () => source.onerror?.());
  await act(async () => vi.advanceTimersByTimeAsync(600_001));
  expect(container.textContent).toContain(messages.connectComputer.expired);
  expect(container.textContent).not.toContain(code);
  expect(source.close).toHaveBeenCalled();
});
