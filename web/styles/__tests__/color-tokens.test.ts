import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

interface ColorTokenViolation {
  file: string;
  line: number;
  match: string;
  rule: "status-red" | "hardcoded-hex" | "hardcoded-rgb-danger";
}

const SKIP_DIRS = new Set(["__tests__", "node_modules", ".next"]);
const CODE_EXTENSIONS = new Set([".ts", ".tsx"]);

const ALLOWED_FILE_RULES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["app/layout.tsx", new Set(["#f8f7f5", "#0c120d"])],
  ["components/flows/node-form/node-side-form.tsx", new Set(["#000000"])],
  ["components/scratch/scratch-launcher.tsx", new Set(["#f27f4c"])],
]);

const EXEMPT_FILES = new Set(["components/flows/code-editor-inner.tsx"]);

const TAILWIND_HEX_RE = /\[(?<hex>#[0-9a-fA-F]{3,8})\](?:\/[0-9]+)?/gu;
const PROPERTY_HEX_RE =
  /(?:color|fill|stroke|background|borderColor)\s*:\s*["']?(?<hex>#[0-9a-fA-F]{3,8})["']?/gu;
const CSS_RGBA_DANGER_RE = /rgba\(\s*217\s*,\s*83\s*,\s*79\b[^)]*\)/gu;
const RAW_RGB_RED_RE = /rgb\(\s*239[_,]\s*68[_,]\s*68\s*\)/gu;

export function scanColorTokenViolations(
  source: string,
  relPath: string,
): ColorTokenViolation[] {
  if (EXEMPT_FILES.has(relPath)) return [];

  const allowedHex = ALLOWED_FILE_RULES.get(relPath);
  const violations: ColorTokenViolation[] = [];
  const lines = source.split("\n");

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i] ?? "";
    const lineNumber = i + 1;

    if (lineText.includes("--status-red")) {
      violations.push({
        file: relPath,
        line: lineNumber,
        match: "--status-red",
        rule: "status-red",
      });
    }

    for (const pattern of [TAILWIND_HEX_RE, PROPERTY_HEX_RE]) {
      pattern.lastIndex = 0;

      for (const match of lineText.matchAll(pattern)) {
        const hex = match.groups?.hex?.toLowerCase();

        if (!hex || allowedHex?.has(hex)) continue;

        violations.push({
          file: relPath,
          line: lineNumber,
          match: match[0],
          rule: "hardcoded-hex",
        });
      }
    }

    for (const pattern of [CSS_RGBA_DANGER_RE, RAW_RGB_RED_RE]) {
      pattern.lastIndex = 0;

      for (const match of lineText.matchAll(pattern)) {
        violations.push({
          file: relPath,
          line: lineNumber,
          match: match[0],
          rule: "hardcoded-rgb-danger",
        });
      }
    }
  }

  return violations;
}

async function collectSourceFiles(
  rootDir: string,
  currentDir: string,
): Promise<string[]> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;

    const fullPath = join(currentDir, entry.name);

    if (entry.isDirectory()) {
      files.push(...(await collectSourceFiles(rootDir, fullPath)));
      continue;
    }

    const ext = entry.name.slice(entry.name.lastIndexOf("."));

    if (!CODE_EXTENSIONS.has(ext)) continue;
    if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".spec.ts"))
      continue;

    files.push(relative(rootDir, fullPath).replaceAll("\\", "/"));
  }

  return files;
}

describe("UIA-01 color token scanner (mutation proofs)", () => {
  it("flags undefined --status-red, hardcoded hex, and raw red rgb literals", () => {
    const sample = [
      'const a = "text-[var(--status-red)]";',
      'const b = "border-[#b5332b] text-[#d9534f]";',
      'const c = { color: "#d9534f" };',
      'const d = "shadow-[0_0_0_2px_rgb(239_68_68)]";',
      "filter: drop-shadow(0 0 5px rgba(217, 83, 79, 0.7));",
    ].join("\n");

    const found = scanColorTokenViolations(sample, "components/demo/bad.tsx");

    expect(found.map((v) => `${v.line}:${v.rule}:${v.match}`)).toEqual([
      "1:status-red:--status-red",
      "2:hardcoded-hex:[#b5332b]",
      "2:hardcoded-hex:[#d9534f]",
      '3:hardcoded-hex:color: "#d9534f"',
      "4:hardcoded-rgb-danger:rgb(239_68_68)",
      "5:hardcoded-rgb-danger:rgba(217, 83, 79, 0.7)",
    ]);
  });

  it("allows only documented narrow exemptions and still flags other hex in the same file", () => {
    const launcherSample = [
      'const brand = "bg-[#f27f4c]/15 text-[#f27f4c]";',
      'const err = "text-[#d9534f]";',
    ].join("\n");

    const found = scanColorTokenViolations(
      launcherSample,
      "components/scratch/scratch-launcher.tsx",
    );

    expect(found).toEqual([
      {
        file: "components/scratch/scratch-launcher.tsx",
        line: 2,
        match: "[#d9534f]",
        rule: "hardcoded-hex",
      },
    ]);
  });
});

describe("UIA-01 repository color token guard", () => {
  it("has zero --status-red or unapproved hardcoded hex violations across web/components, web/app, and spine-graph CSS", async () => {
    const webRoot = process.cwd();
    const [componentFiles, appFiles, globalsCss] = await Promise.all([
      collectSourceFiles(webRoot, join(webRoot, "components")),
      collectSourceFiles(webRoot, join(webRoot, "app")),
      readFile(join(webRoot, "styles/globals.css"), "utf8"),
    ]);

    const allFiles = [...componentFiles, ...appFiles];
    const fileViolations = await Promise.all(
      allFiles.map(async (relPath) =>
        scanColorTokenViolations(
          await readFile(join(webRoot, relPath), "utf8"),
          relPath,
        ),
      ),
    );
    const violations: ColorTokenViolation[] = fileViolations.flat();

    const spineStart = globalsCss.indexOf(".spine-graph-svg");
    const spineEnd = globalsCss.indexOf("@keyframes node-ping", spineStart);
    const spineSection =
      spineStart >= 0 && spineEnd > spineStart
        ? globalsCss.slice(spineStart, spineEnd)
        : "";

    violations.push(
      ...scanColorTokenViolations(spineSection, "styles/globals.css"),
    );

    expect(violations).toEqual([]);
  }, 20_000);
});
