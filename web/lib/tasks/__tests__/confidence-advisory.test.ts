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
  "lib/agent-conversations/admission.ts",
  "lib/tasks/admission-selector.ts",
  "lib/tasks/execution-target.ts",
  "lib/tasks/execution-target-evaluate.ts",
  "lib/tasks/launch-agent-resolution.ts",
  "lib/tasks/launch-automatic.ts",
  "lib/tasks/launch-automatic-enqueue.ts",
  "lib/tasks/launch-capacity.ts",
  "lib/tasks/launch-continuation.ts",
  "lib/tasks/launch-dispatch.ts",
  "lib/tasks/launch-dispatch-claim.ts",
  "lib/tasks/launch-dispatch-disposition.ts",
  "lib/tasks/launch-handoff.ts",
  "lib/tasks/launch-handoff-replay.ts",
  "lib/tasks/launch-intent.ts",
  "lib/tasks/launch-intent-apply.ts",
  "lib/tasks/launch-intent-authority.ts",
  "lib/tasks/launch-intent-envelope.ts",
  "lib/tasks/launch-intent-locks.ts",
  "lib/tasks/launch-intent-prepare.ts",
  "lib/tasks/launch-intent-settings.ts",
  "lib/tasks/launch-intent-tx-guards.ts",
  "lib/tasks/launch-options-finalize.ts",
  "lib/tasks/launch-options-flows.ts",
  "lib/tasks/launch-options-read.ts",
  "lib/tasks/launch-target-assignment.ts",
  "lib/tasks/launch-v2.ts",
  "lib/tasks/primary-bind.ts",
  "lib/tasks/primary-execution.ts",
  "lib/tasks/qualification.ts",
  "lib/tasks/qualification-admission.ts",
  "lib/tasks/qualification-predicates.ts",
  "lib/tasks/qualifier-authority.ts",
  "lib/tasks/return-access.ts",
  "lib/tasks/return-branch-heads.ts",
  "lib/tasks/return-eligibility.ts",
  "lib/tasks/return-for-corrections.ts",
  "lib/tasks/return-preview.ts",
  "lib/tasks/return-prompt.ts",
  "lib/tasks/return-seed.ts",
  "lib/tasks/return-submit.ts",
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

      expect(
        existsSync(path),
        `ADMISSION_PATHS entry ${rel} does not exist — update the path instead of skipping`,
      ).toBe(true);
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
