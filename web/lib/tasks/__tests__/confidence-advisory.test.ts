import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

// ADR-121 INV-5: `triage_confidence` is advisory — it MUST NEVER be read by any
// admission / launch / scheduler / routing path. This static guard fails the
// moment a future edit threads confidence into the gate (a behavioral no-effect
// test lives with the admission-selector suite).
const ADMISSION_PATHS = [
  "lib/scheduler.ts",
  "lib/scheduler/handlers/auto-launch-triaged.ts",
  "lib/tasks/admission-selector.ts",
  "lib/tasks/execution-target.ts",
  "lib/tasks/launch-automatic.ts",
  "lib/tasks/launch-automatic-enqueue.ts",
  "lib/tasks/launch-target-assignment.ts",
  "lib/tasks/primary-execution.ts",
  "lib/tasks/qualification-predicates.ts",
  "lib/tasks/launch-continuation.ts",
  "lib/tasks/return-for-corrections.ts",
  "lib/tasks/return-preview.ts",
  "lib/tasks/return-submit.ts",
  "lib/tasks/return-seed.ts",
  "lib/tasks/return-prompt.ts",
  "lib/tasks/launch-handoff.ts",
  "lib/tasks/launch-handoff-replay.ts",
  "lib/tasks/return-eligibility.ts",
  "lib/runs/launchability.ts",
  "lib/runs/resume.ts",
  "lib/services/hitl.ts",
];

function collectTsFiles(relDir: string): string[] {
  const dirPath = resolve(process.cwd(), relDir);

  if (!existsSync(dirPath)) return [];
  const results: string[] = [];

  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const relEntry = `${relDir}/${entry.name}`;

    if (entry.isDirectory()) {
      results.push(...collectTsFiles(relEntry));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(relEntry);
    }
  }

  return results.sort();
}

describe("INV-5: triage_confidence is advisory (never read by admission/launch)", () => {
  it("no admission/launch/scheduler module references triage_confidence", () => {
    const scanned: string[] = [];
    const hitlFiles = collectTsFiles("lib/services/hitl");
    const schedulerFiles = collectTsFiles("lib/scheduler").filter(
      (rel) => !rel.includes("/__tests__/") && !rel.endsWith(".test.ts"),
    );

    expect(hitlFiles.length).toBeGreaterThan(0);
    expect(schedulerFiles.length).toBeGreaterThan(0);

    const uniquePaths = Array.from(
      new Set([...ADMISSION_PATHS, ...hitlFiles, ...schedulerFiles]),
    );

    for (const rel of uniquePaths) {
      const path = resolve(process.cwd(), rel);

      if (!existsSync(path)) continue;
      scanned.push(rel);

      const src = readFileSync(path, "utf8");

      expect(
        /triage_confidence|triageConfidence/.test(src),
        `${rel} must not reference triage_confidence (INV-5)`,
      ).toBe(false);
    }

    // Guard against the list silently going empty (e.g. a path rename).
    expect(scanned.length).toBeGreaterThan(0);
  });
});
