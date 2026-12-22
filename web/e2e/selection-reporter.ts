import type {
  FullConfig,
  Reporter,
  Suite,
  TestCase,
  TestResult,
} from "@playwright/test/reporter";

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";

import { browserStatePath } from "./_seed/state";

// Playwright uses the same reporter interface for discovery and execution.
// Never copy test payloads, credentials or traces into selection receipts.
export default class SelectionReporter implements Reporter {
  onBegin(config: FullConfig, suite: Suite): void {
    const tests = suite.allTests();
    const owners = new Set<string>();
    const cases = tests
      .map((test) => {
        const project = test.parent.project()?.name;
        const file = path
          .relative(config.rootDir, test.location.file)
          .split(path.sep)
          .join("/");
        const owner = `${project}/${file}`;

        owners.add(owner);

        return JSON.stringify([owner, test.id, test.repeatEachIndex]);
      })
      .sort();
    const digest = createHash("sha256")
      .update(JSON.stringify(cases))
      .digest("hex");

    writeFileSync(
      browserStatePath(
        process.env.MAISTER_E2E_SELECTION_PHASE === "discovery"
          ? "planned.json"
          : "selected.json",
      ),
      JSON.stringify({
        owners: [...owners].sort(),
        count: cases.length,
        digest,
      }),
      { flag: "wx", mode: 0o600 },
    );
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    if (
      test.parent.project()?.name === "setup" &&
      path.basename(test.location.file) === "auth.setup.ts" &&
      result.status === "passed"
    )
      process.stderr.write(
        JSON.stringify({
          event: "browser-authenticated",
          invocationId: process.env.MAISTER_TEST_WORKTREE_INVOCATION_ID,
          worker: result.workerIndex,
        }) + "\n",
      );
  }

  printsToStdio(): boolean {
    // Suppress Playwright's implicit listing reporter during preflight.
    return process.env.MAISTER_E2E_SELECTION_PHASE === "discovery";
  }
}
