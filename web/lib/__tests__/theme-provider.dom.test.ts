// @vitest-environment jsdom

// Behavioural contract for ThemeProvider: <html> class/colorScheme, the
// persisted cookie (Cookie Store API with a document.cookie fallback for
// plain-HTTP self-hosted origins), and live "system" tracking.

import type { Root } from "react-dom/client";

import { act, createElement, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ThemeProvider, useTheme } from "@/lib/theme";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type ThemeApi = ReturnType<typeof useTheme>;

const roots: Root[] = [];
const api: { current: ThemeApi | null } = { current: null };
let prefersDark = false;
const mediaListeners = new Set<() => void>();

function Probe() {
  const theme = useTheme();

  useLayoutEffect(() => {
    api.current = theme;
  }, [theme]);

  return null;
}

function mount(initialTheme: "light" | "dark"): void {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  roots.push(root);
  act(() =>
    root.render(
      createElement(ThemeProvider, { initialTheme }, createElement(Probe)),
    ),
  );
}

function clearThemeCookie(): void {
  document.cookie = "theme=; path=/; max-age=0";
}

beforeEach(() => {
  prefersDark = false;
  mediaListeners.clear();
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({
      get matches() {
        return prefersDark;
      },
      addEventListener: (_: string, listener: () => void) =>
        mediaListeners.add(listener),
      removeEventListener: (_: string, listener: () => void) =>
        mediaListeners.delete(listener),
    })),
  );
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  document.documentElement.className = "";
  document.documentElement.style.colorScheme = "";
  clearThemeCookie();
  delete (window as { cookieStore?: unknown }).cookieStore;
  vi.unstubAllGlobals();
});

describe("ThemeProvider", () => {
  it("applies the server-chosen theme to <html> on mount", () => {
    mount("dark");

    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.classList.contains("light")).toBe(false);
    expect(document.documentElement.style.colorScheme).toBe("dark");
    expect(api.current!.resolvedTheme).toBe("dark");
  });

  it("without the Cookie Store API, persists via document.cookie (plain-HTTP origins)", async () => {
    mount("dark");

    await act(async () => {
      await api.current!.setTheme("light");
    });

    expect(document.documentElement.classList.contains("light")).toBe(true);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.cookie).toContain("theme=light");
  });

  it("with the Cookie Store API, writes a site-wide, long-lived cookie through it", async () => {
    const set = vi.fn(async () => {});

    (window as { cookieStore?: unknown }).cookieStore = { set };
    mount("light");

    await act(async () => {
      await api.current!.setTheme("dark");
    });

    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "theme",
        path: "/",
        sameSite: "lax",
        value: "dark",
      }),
    );
    const [{ expires }] = set.mock.calls[0] as unknown as [{ expires: number }];

    expect(expires - Date.now()).toBeGreaterThan(300 * 24 * 60 * 60 * 1000);
    expect(document.cookie).not.toContain("theme=");
  });

  it("falls back to document.cookie when the Cookie Store rejects (insecure context)", async () => {
    (window as { cookieStore?: unknown }).cookieStore = {
      set: vi.fn(async () => {
        throw new TypeError("insecure");
      }),
    };
    mount("light");

    await act(async () => {
      await api.current!.setTheme("dark");
    });

    expect(document.cookie).toContain("theme=dark");
  });

  it("system follows the OS preference live and stores the choice, not the result", async () => {
    prefersDark = true;
    mount("light");

    await act(async () => {
      await api.current!.setTheme("system");
    });
    expect(api.current!.theme).toBe("system");
    expect(api.current!.resolvedTheme).toBe("dark");
    expect(document.cookie).toContain("theme=system");

    prefersDark = false;
    act(() => {
      for (const listener of mediaListeners) listener();
    });
    expect(api.current!.resolvedTheme).toBe("light");
    expect(document.documentElement.classList.contains("light")).toBe(true);
  });
});
