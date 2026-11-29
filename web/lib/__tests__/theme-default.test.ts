import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { useTheme } from "@/lib/theme";

function ThemeProbe() {
  const { resolvedTheme, theme } = useTheme();

  return createElement(
    "span",
    { "data-resolved": resolvedTheme, "data-theme": theme },
    `${theme}:${resolvedTheme}`,
  );
}

describe("UIA-02 canonical light default theme", () => {
  it("falls back to light when useTheme is called outside ThemeProvider", () => {
    const html = renderToStaticMarkup(createElement(ThemeProbe));

    expect(html).toContain('data-theme="light"');
    expect(html).toContain('data-resolved="light"');
  });

  it("defaults unset theme cookie in RootLayout and SSR systemTheme fallback to light", async () => {
    const webRoot = process.cwd();
    const [layoutSource, themeSource] = await Promise.all([
      readFile(join(webRoot, "app/layout.tsx"), "utf8"),
      readFile(join(webRoot, "lib/theme.tsx"), "utf8"),
    ]);

    expect(layoutSource).toContain(
      'cookieStore.get("theme")?.value === "dark" ? "dark" : "light"',
    );
    expect(themeSource).toMatch(
      /if\s*\(\s*typeof window === "undefined"\s*\)\s*return\s*(?:"light"|DEFAULT_THEME)/u,
    );
  });
});
