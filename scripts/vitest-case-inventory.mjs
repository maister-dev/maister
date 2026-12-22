import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Review changes to the complete title multiset separately from requirement IDs.
// Store a digest rather than arbitrary titles, test payloads or absolute paths.
export function caseInventory(report, root, project) {
  assert.equal(report.success, true, "Cannot approve a failed run");
  assert(report.testResults.length, "Empty Vitest inventory");
  const rows = new Map();
  for (const suite of report.testResults) {
    assert(isAbsolute(suite.name), "Expected an absolute Vitest suite path");
    const file = relative(root, suite.name).replaceAll("\\", "/");
    const matches = project === "unit"
      ? file.endsWith(".test.ts") && !/\.(integration|qualification)\.test\.ts$/.test(file)
      : file.endsWith("." + project + ".test.ts");
    assert(!file.startsWith("../") && matches,
      "Unexpected Vitest project or root: " + file);
    assert(!rows.has(file), "Duplicate suite: " + file);
    assert(suite.assertionResults.length, "Empty suite: " + file);
    const titles = suite.assertionResults.map(item => {
      assert.equal(item.status, "passed", "Incomplete case in " + file);
      assert(Array.isArray(item.ancestorTitles) && typeof item.title === "string" && item.title.length);
      return JSON.stringify([...item.ancestorTitles, item.title]);
    }).sort();
    rows.set(file, {
      count: titles.length,
      sha256: createHash("sha256").update(JSON.stringify(titles)).digest("hex"),
    });
  }
  return Object.fromEntries([...rows].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

export function assertCaseInventory(expected, report, root, project) {
  const observed = caseInventory(report, root, project);
  assert.deepEqual(Object.keys(observed), Object.keys(expected).sort(), "Vitest suite inventory drift");
  for (const [file, row] of Object.entries(observed))
    assert.deepEqual(row, expected[file], "Vitest title or multiplicity drift: " + file);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , report] = process.argv;
  assert(report, "Usage: node scripts/vitest-case-inventory.mjs <web-integration-report>");
  const inventory = caseInventory(JSON.parse(readFileSync(report, "utf8")), resolve("web"), "integration");
  console.log(JSON.stringify(inventory, null, 2));
}
