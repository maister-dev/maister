// @vitest-environment jsdom

import { NextIntlClientProvider } from "next-intl";
import { StrictMode, act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { ConnectComputerForm } from "@/components/settings/connect-computer-form";
import messages from "@/messages/en.json";

it("CT-HBA-10 opens a bound review once and clears its display on stream loss and BFCache restore", async () => {
  const flow = "a".repeat(43);
  const code = "ABCD-EFGH-JKLM";
  const fetcher = vi.fn(async () => Response.json({
    reviewId: "00000000-0000-4000-8000-000000000001", reviewRevision: 2,
    decisionNonce: "b".repeat(43), displayDigest: "c".repeat(64), expiresAt: "2026-12-31T00:00:00Z",
    display: { label: "Fixture computer", platform: "darwin", arch: "arm64", keyFingerprint: "e".repeat(64), userCode: code },
  }));
  let stream: TestEventSource | undefined;
  class TestEventSource extends EventTarget {
    onerror?: () => void;
    close = vi.fn();
    constructor() { super(); stream = this; }
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("EventSource", TestEventSource);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const providerProps = {
    locale: "en", messages, timeZone: "UTC",
    children: createElement(ConnectComputerForm, { flow, signOutAction: vi.fn() }),
  };
  try {
    await act(async () => root.render(createElement(StrictMode, null, createElement(NextIntlClientProvider, providerProps))));
    expect(fetcher).toHaveBeenCalledExactlyOnceWith("/api/me/host-authorization/review", expect.objectContaining({
      method: "POST", body: JSON.stringify({ mode: "bound", flowToken: flow }),
    }));
    expect(document.activeElement?.textContent).toBe("Fixture computer");
    expect(container.textContent).toContain(code);
    expect(container.querySelector("time")?.getAttribute("datetime")).toBe("2026-12-31T00:00:00.000Z");
    await act(async () => stream?.onerror?.());
    expect(container.textContent).toContain(messages.connectComputer.disconnected);
    expect(container.textContent).not.toContain(code);
    await act(async () => stream?.dispatchEvent(new MessageEvent("hostAuthorizationState", { data: '{"state":"reviewing"}' })));
    expect(container.textContent).toContain(code);
    await act(async () => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    expect(stream?.close).toHaveBeenCalled();
    expect(container.textContent).not.toContain(code);
    expect(container.textContent).toContain(messages.connectComputer.unavailable);
    expect(fetcher).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
