import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  buttonRecipe,
  chipRecipe,
  fieldRecipe,
  modalRecipe,
  pageHeaderRecipe,
} from "@/components/ui/primitives";

const HEX_LITERAL_RE = /#[0-9a-fA-F]{3,8}\b/u;
const LIGHT_ONLY_TAILWIND_RE =
  /\b(?:bg|border|text)-(?:emerald|red|amber|blue|green|slate|gray)-[12]00\b/u;

describe("UIA-03 web/components/ui/primitives.ts", () => {
  it("declares tailwind-variants in runtime dependencies (not devDependencies) and stays RSC-safe", async () => {
    const webRoot = process.cwd();
    const [pkgRaw, source] = await Promise.all([
      readFile(join(webRoot, "package.json"), "utf8"),
      readFile(join(webRoot, "components/ui/primitives.ts"), "utf8"),
    ]);
    const pkg = JSON.parse(pkgRaw) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };

    expect(pkg.dependencies?.["tailwind-variants"]).toBe("3.3.1");
    expect(pkg.devDependencies?.["tailwind-variants"]).toBeUndefined();
    expect(source).not.toMatch(/^\s*["']use client["']/mu);
  });

  it("enforces canonical heights, radii, square icon-only sizing, and forest tokens in buttonRecipe", () => {
    const variants = [
      "primary",
      "secondary",
      "ghost",
      "danger",
      "danger-soft",
    ] as const;
    const expectedBySize = {
      sm: { height: "h-7", radius: "rounded-md", square: "w-7" },
      md: { height: "h-9", radius: "rounded-lg", square: "w-9" },
      lg: { height: "h-10", radius: "rounded-lg", square: "w-10" },
    } as const;

    for (const variant of variants) {
      for (const [size, expected] of Object.entries(expectedBySize) as Array<
        [keyof typeof expectedBySize, (typeof expectedBySize)["sm"]]
      >) {
        const classes = buttonRecipe({ variant, size });

        expect(classes).toContain(expected.height);
        expect(classes).toContain(expected.radius);
        expect(classes).not.toContain("rounded-3xl");
        expect(classes).not.toMatch(HEX_LITERAL_RE);

        const iconClasses = buttonRecipe({ variant, size, isIconOnly: true });

        expect(iconClasses).toContain(expected.height);
        expect(iconClasses).toContain(expected.square);
        expect(iconClasses).toContain("px-0");
      }
    }

    expect(buttonRecipe({ fullWidth: true })).toContain("w-full");
  });

  it("enforces heights, radii, paper/ivory surfaces, multiline, and invalid tone in fieldRecipe", () => {
    const sm = fieldRecipe({ size: "sm" });
    const md = fieldRecipe({ size: "md" });
    const ivory = fieldRecipe({ size: "md", surface: "ivory" });
    const sans = fieldRecipe({ font: "sans" });
    const invalid = fieldRecipe({ tone: "invalid" });
    const multiline = fieldRecipe({ multiline: true });

    expect(sm).toContain("h-8");
    expect(sm).toContain("rounded-md");
    expect(sm).toContain("bg-paper");
    expect(sm).toContain("font-mono");

    expect(md).toContain("h-9");
    expect(md).toContain("rounded-lg");
    expect(md).toContain("bg-paper");

    expect(ivory).toContain("bg-ivory");
    expect(sans).toContain("font-sans");
    expect(invalid).toContain("border-danger");
    expect(multiline).toContain("h-auto");
    expect(multiline).toContain("min-h-[72px]");

    for (const sample of [sm, md, ivory, sans, invalid, multiline]) {
      expect(sample).not.toContain("rounded-3xl");
      expect(sample).not.toMatch(HEX_LITERAL_RE);
    }
  });

  it("enforces dark-mode-safe forest tones and shapes in chipRecipe", () => {
    const tones = [
      "neutral",
      "muted",
      "good",
      "attention",
      "danger",
      "info",
    ] as const;

    for (const tone of tones) {
      const pill = chipRecipe({ tone, shape: "pill" });
      const tag = chipRecipe({ tone, shape: "tag" });

      expect(pill).toContain("rounded-full");
      expect(tag).toContain("rounded-md");
      expect(pill).not.toMatch(HEX_LITERAL_RE);
      expect(pill).not.toMatch(LIGHT_ONLY_TAILWIND_RE);
      expect(tag).not.toMatch(LIGHT_ONLY_TAILWIND_RE);
    }
  });

  it("enforces amber-dash eyebrow and 30px/24px title scale in pageHeaderRecipe", () => {
    const md = pageHeaderRecipe({ size: "md" });
    const compact = pageHeaderRecipe({ size: "compact" });

    expect(md.eyebrow()).toContain("before:w-[18px]");
    expect(md.eyebrow()).toContain("before:bg-amber");
    expect(md.title()).toContain("text-[30px]");
    expect(compact.title()).toContain("text-[24px]");
    expect(md.actions()).not.toContain("shrink-0");
    expect(md.actions()).toContain("min-w-0");
  });

  it("enforces placement slots and disableTransform in modalRecipe", () => {
    const center = modalRecipe({ placement: "center" });
    const top = modalRecipe({ placement: "top", disableTransform: true });
    const drawer = modalRecipe({ placement: "left-drawer" });

    expect(center.dialog()).toContain("bg-paper");
    expect(center.dialog()).toContain("border-line");
    expect(top.container()).toContain("animate-none");
    expect(top.container()).toContain("!will-change-auto");
    expect(drawer.container()).toContain("justify-start");
  });
});

describe("UIA-15 Heroicons & LogoMark hygiene", () => {
  it("exports reusable LogoMark from logo.tsx and removes raw inline SVGs and Unicode UI glyphs from A14 targets", async () => {
    const webRoot = process.cwd();
    const logoSource = await readFile(
      join(webRoot, "components/logo.tsx"),
      "utf8",
    );

    expect(logoSource).toMatch(/export function LogoMark\b/u);

    const targets = [
      "components/auth/auth-card.tsx",
      "components/portfolio/empty-state.tsx",
      "components/portfolio/density-toggle.tsx",
      "components/portfolio/project-card.tsx",
      "components/chrome/user-menu.tsx",
      "components/feedback/confirm-dialog-frame.tsx",
      "components/chrome/scratch-launch-popover.tsx",
    ];
    const sources = await Promise.all(
      targets.map(async (relPath) => ({
        relPath,
        source: await readFile(join(webRoot, relPath), "utf8"),
      })),
    );
    const forbiddenGlyphs = /[✕▾✔⚡★→]/u;

    for (const { relPath, source } of sources) {
      expect(source, `${relPath} must not contain raw <svg>`).not.toMatch(
        /<svg\b/u,
      );
      expect(
        source,
        `${relPath} must not contain raw Unicode UI glyphs (✕ ▾ ✔ ⚡ ★ →)`,
      ).not.toMatch(forbiddenGlyphs);
    }
  });
});
