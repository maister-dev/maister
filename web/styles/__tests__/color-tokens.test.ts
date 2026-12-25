import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

interface ColorTokenViolation {
  file: string;
  line: number;
  match: string;
  rule:
    "status-red" | "hardcoded-hex" | "hardcoded-rgb-danger" | "hardcoded-hsl";
}

const SKIP_DIRS = new Set(["__tests__", "node_modules", ".next"]);
const CODE_EXTENSIONS = new Set([".ts", ".tsx"]);

const ALLOWED_FILE_RULES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["app/layout.tsx", new Set(["#f8f7f5", "#0c120d"])],
  [
    "components/flows/node-form/node-presentation-section.tsx",
    new Set(["#000000"]),
  ],
  ["components/scratch/scratch-launcher.tsx", new Set(["#f27f4c"])],
]);

// Exempt from literal-colour rules only (CodeMirror theme needs raw values);
// the undefined `--status-red` token is never acceptable anywhere.
const EXEMPT_FILES = new Set(["components/flows/code-editor-inner.tsx"]);

// Any Tailwind arbitrary value carrying a hex, including compound ones such as
// `shadow-[0_0_0_2px_#d9534f]` or `bg-[linear-gradient(#fff,#000)]`.
const TAILWIND_HEX_RE =
  /\[[^\]\s]*?(?<hex>#[0-9a-fA-F]{3,8})\b[^\]\s]*\](?:\/[0-9]+)?/gu;
// Style objects, CSS declarations and JSX/SVG attributes.
const PROPERTY_HEX_RE =
  /(?:color|Color|fill|stroke|background)\s*[:=]\s*\{?\s*["'`]?(?<hex>#[0-9a-fA-F]{3,8})\b/gu;
// The legacy danger red (#d9534f) and Tailwind red-500 (#ef4444) in every
// rgb()/rgba() spelling: commas, CSS Color 4 spaces, Tailwind underscores.
const CSS_RGBA_DANGER_RE = /rgba?\(\s*217[\s_,]+83[\s_,]+79\b[^)]*\)/gu;
const RAW_RGB_RED_RE = /rgba?\(\s*239[\s_,]+68[\s_,]+68\b[^)]*\)/gu;
const RAW_HSL_RE = /hsla?\(\s*-?\d[^)]*\)/gu;

const RGB_RULES: ReadonlyArray<[RegExp, ColorTokenViolation["rule"]]> = [
  [CSS_RGBA_DANGER_RE, "hardcoded-rgb-danger"],
  [RAW_RGB_RED_RE, "hardcoded-rgb-danger"],
  [RAW_HSL_RE, "hardcoded-hsl"],
];

export function scanColorTokenViolations(
  source: string,
  relPath: string,
): ColorTokenViolation[] {
  const literalRulesApply = !EXEMPT_FILES.has(relPath);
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

    if (!literalRulesApply) continue;

    const seenHexAt = new Set<number>();

    for (const pattern of [TAILWIND_HEX_RE, PROPERTY_HEX_RE]) {
      pattern.lastIndex = 0;

      for (const match of lineText.matchAll(pattern)) {
        const hex = match.groups?.hex?.toLowerCase();
        const hexAt = match.index + match[0].indexOf(match.groups?.hex ?? "");

        if (!hex || allowedHex?.has(hex) || seenHexAt.has(hexAt)) continue;
        seenHexAt.add(hexAt);

        violations.push({
          file: relPath,
          line: lineNumber,
          match: match[0],
          rule: "hardcoded-hex",
        });
      }
    }

    for (const [pattern, rule] of RGB_RULES) {
      pattern.lastIndex = 0;

      for (const match of lineText.matchAll(pattern)) {
        violations.push({
          file: relPath,
          line: lineNumber,
          match: match[0],
          rule,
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
      '3:hardcoded-hex:color: "#d9534f',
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

  it("flags compound arbitrary values, JSX/SVG colour attributes and backgroundColor", () => {
    const sample = [
      'const a = "shadow-[0_0_0_2px_#d9534f]";',
      '<circle fill="#ff0000" stroke="#00ff00" />',
      '<stop stopColor="#123456" />',
      "const s = { backgroundColor: '#abcdef' };",
      'const g = "bg-[linear-gradient(90deg,#fff,transparent)]";',
    ].join("\n");

    expect(
      scanColorTokenViolations(sample, "components/demo/bad.tsx").map(
        (v) => `${v.line}:${v.rule}`,
      ),
    ).toEqual([
      "1:hardcoded-hex",
      "2:hardcoded-hex",
      "2:hardcoded-hex",
      "3:hardcoded-hex",
      "4:hardcoded-hex",
      "5:hardcoded-hex",
    ]);
  });

  it("flags danger reds in CSS Color 4 / comma / rgba spellings and any numeric hsl()", () => {
    const sample = [
      'const a = "shadow-[0_0_0_2px_rgb(239_68_68/0.4)]";',
      "box-shadow: 0 0 0 2px rgb(239 68 68);",
      "color: rgba(239,68,68,0.5);",
      "color: rgb(217 83 79);",
      'const h = "text-[hsl(0_84%_60%)]";',
    ].join("\n");

    expect(
      scanColorTokenViolations(sample, "components/demo/bad.tsx").map(
        (v) => `${v.line}:${v.rule}`,
      ),
    ).toEqual([
      "1:hardcoded-rgb-danger",
      "2:hardcoded-rgb-danger",
      "3:hardcoded-rgb-danger",
      "4:hardcoded-rgb-danger",
      "5:hardcoded-hsl",
    ]);
  });

  it("neutral scrims and shadows stay allowed", () => {
    expect(
      scanColorTokenViolations(
        'const s = "bg-[rgba(22,20,15,0.45)] shadow-[0_12px_32px_-16px_rgba(0,0,0,0.12)]";',
        "components/demo/ok.tsx",
      ),
    ).toEqual([]);
  });

  it("literal-colour exemptions never excuse the undefined --status-red token", () => {
    const found = scanColorTokenViolations(
      'const theme = { a: "#ff0000", b: "var(--status-red)" };',
      "components/flows/code-editor-inner.tsx",
    );

    expect(found.map((v) => v.rule)).toEqual(["status-red"]);
  });
});

describe("UIA-01 repository color token guard", () => {
  it("UT-UIB-01 has zero --status-red or unapproved hardcoded colour violations across web/components, web/app, web/lib, and spine-graph CSS", async () => {
    const webRoot = process.cwd();
    const [componentFiles, appFiles, libFiles, globalsCss] = await Promise.all([
      collectSourceFiles(webRoot, join(webRoot, "components")),
      collectSourceFiles(webRoot, join(webRoot, "app")),
      collectSourceFiles(webRoot, join(webRoot, "lib")),
      readFile(join(webRoot, "styles/globals.css"), "utf8"),
    ]);

    const literalScanned = [...componentFiles, ...appFiles];
    const fileViolations = await Promise.all(
      literalScanned.map(async (relPath) =>
        scanColorTokenViolations(
          await readFile(join(webRoot, relPath), "utf8"),
          relPath,
        ),
      ),
    );
    const violations: ColorTokenViolation[] = fileViolations.flat();

    // `web/lib` legitimately carries data colours (charts, ANSI); only the
    // undefined token is banned there.
    for (const relPath of libFiles) {
      const source = await readFile(join(webRoot, relPath), "utf8");

      violations.push(
        ...scanColorTokenViolations(source, relPath).filter(
          (v) => v.rule === "status-red",
        ),
      );
    }

    // The whole stylesheet defines tokens with hex values, so literals are
    // only policed in the spine-graph section — but `--status-red` nowhere.
    violations.push(
      ...scanColorTokenViolations(globalsCss, "styles/globals.css").filter(
        (v) => v.rule === "status-red",
      ),
    );

    const spineStart = globalsCss.indexOf(".spine-graph-svg");
    const spineEnd = globalsCss.indexOf("@keyframes node-ping", spineStart);
    const spineSection =
      spineStart >= 0 && spineEnd > spineStart
        ? globalsCss.slice(spineStart, spineEnd)
        : "";

    // A renamed selector must fail loudly instead of scanning nothing.
    expect(spineSection.length).toBeGreaterThan(0);
    violations.push(
      ...scanColorTokenViolations(spineSection, "styles/globals.css"),
    );

    expect(violations).toEqual([]);
  }, 20_000);
});
