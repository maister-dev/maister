// @vitest-environment jsdom

import type { ReactElement } from "react";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import {
  AttentionChrome,
  AttentionRouteContent,
  useRefreshAttentionChrome,
} from "@/components/attention/attention-chrome";

const route = vi.hoisted(() => ({ pathname: "/work" }));

vi.mock("next/navigation", () => ({
  usePathname: () => route.pathname,
  useSearchParams: () => null,
}));

function RefreshButton(): ReactElement {
  const refresh = useRefreshAttentionChrome();

  return createElement("button", { onClick: refresh ?? undefined }, "Refresh");
}

function shell(label: string): ReactElement {
  return createElement(
    "div",
    null,
    createElement("header", null, label),
    createElement(AttentionRouteContent),
    createElement(RefreshButton),
  );
}

it("preserves the route and discards chrome reads superseded by navigation or a full render", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  let pending = Promise.withResolvers<ReactElement>();
  const refreshAction = () => pending.promise;
  const render = (initialShell: ReactElement) =>
    act(() =>
      root.render(
        createElement(
          AttentionChrome,
          { initialShell, refreshAction },
          createElement("input"),
        ),
      ),
    );
  const startRead = () => {
    pending = Promise.withResolvers<ReactElement>();
    act(() => host.querySelector("button")!.click());
  };
  const finishRead = async (label: string) =>
    act(async () => pending.resolve(shell(label)));

  try {
    const original = shell("Initial");

    render(original);
    const field = host.querySelector("input")!;

    field.value = "in-progress draft";
    startRead();
    await finishRead("Updated badges");
    expect(host.querySelector("header")?.textContent).toBe("Updated badges");
    expect(host.querySelector("input")).toBe(field);
    expect(field.value).toBe("in-progress draft");

    startRead();
    route.pathname = "/projects";
    render(original);
    await finishRead("Old route");
    expect(host.querySelector("header")?.textContent).toBe("Updated badges");

    startRead();
    render(shell("Fresh server render"));
    await finishRead("Older server action");
    expect(host.querySelector("header")?.textContent).toBe(
      "Fresh server render",
    );
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
