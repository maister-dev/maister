"use client";

import type { ReactElement, ReactNode } from "react";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";

type Theme = "light" | "dark";
type ThemeChoice = Theme | "system";
type ThemeCookieStore = {
  set: (input: {
    expires?: number;
    name: string;
    path?: string;
    sameSite: "lax" | "strict";
    value: string;
  }) => Promise<void>;
};
type ThemeWindow = Window &
  typeof globalThis & {
    cookieStore?: ThemeCookieStore;
  };

export type ThemeProviderProps = {
  children?: ReactNode;
  initialTheme: Theme;
};

type ThemeContextValue = {
  resolvedTheme: Theme;
  setTheme: (theme: ThemeChoice) => void;
  theme: ThemeChoice;
};

export const THEME_STORAGE_KEY = "theme";
const DEFAULT_THEME: Theme = "light";
const THEME_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;
const THEME_CLASS_NAMES = ["light", "dark"] as const;
const ThemeContext = createContext<ThemeContextValue | null>(null);

function systemTheme(): Theme {
  if (typeof window === "undefined") return DEFAULT_THEME;

  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

function applyTheme(theme: Theme): void {
  const root = document.documentElement;

  root.classList.remove(...THEME_CLASS_NAMES);
  root.classList.add(theme);

  root.style.colorScheme = theme;
}

async function persistThemeCookie(nextTheme: ThemeChoice): Promise<void> {
  const store = (window as ThemeWindow).cookieStore;

  if (store) {
    try {
      await store.set({
        expires: Date.now() + THEME_COOKIE_MAX_AGE_SECONDS * 1000,
        name: THEME_STORAGE_KEY,
        path: "/",
        sameSite: "lax",
        value: nextTheme,
      });

      return;
    } catch {
      // Fall through to document.cookie on non-secure origins or blocked store.
    }
  }

  if (typeof document !== "undefined") {
    document.cookie = `${THEME_STORAGE_KEY}=${encodeURIComponent(nextTheme)}; path=/; max-age=${THEME_COOKIE_MAX_AGE_SECONDS}; samesite=lax`;
  }
}

export function ThemeProvider({
  children,
  initialTheme,
}: ThemeProviderProps): ReactElement {
  const [theme, setThemeState] = useState<ThemeChoice>(() => initialTheme);
  const [resolvedTheme, setResolvedTheme] = useState<Theme>(() => initialTheme);

  useLayoutEffect(() => {
    applyTheme(resolvedTheme);
  }, []);

  useEffect(() => {
    if (theme !== "system") return;

    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (): void => {
      const resolved = systemTheme();

      setResolvedTheme(resolved);
      applyTheme(resolved);
    };

    media.addEventListener("change", onChange);

    return () => media.removeEventListener("change", onChange);
  }, [theme]);

  const setTheme = useCallback(async (nextTheme: ThemeChoice) => {
    const resolved = nextTheme === "system" ? systemTheme() : nextTheme;

    setThemeState(nextTheme);
    setResolvedTheme(resolved);
    applyTheme(resolved);
    await persistThemeCookie(nextTheme);
  }, []);

  const value = useMemo(
    () => ({ resolvedTheme, setTheme, theme }),
    [resolvedTheme, setTheme, theme],
  );

  return (
    <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  const value = useContext(ThemeContext);

  if (!value) {
    return {
      resolvedTheme: DEFAULT_THEME,
      setTheme: () => {},
      theme: DEFAULT_THEME,
    };
  }

  return value;
}
