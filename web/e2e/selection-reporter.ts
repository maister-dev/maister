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

import { invocationFromEnvironment } from "../test-support/process-invocation";

import {
  browserNetwork,
  browserServerErrors,
  browserSteps,
} from "./browser-failure";
import { browserStatePath } from "./_seed/state";

function owningFile(test: TestCase): string {
  // A shared helper may declare a case for a spec in another directory.
  for (let suite: Suite | undefined = test.parent; suite; suite = suite.parent)
    if (suite.type === "file" && suite.location) return suite.location.file;

  throw new Error("Selected Playwright case has no collecting file");
}

// Playwright uses the same reporter interface for discovery and execution.
// Never copy test payloads, credentials or traces into selection receipts.
export default class SelectionReporter implements Reporter {
  private failures = 0;

  onBegin(config: FullConfig, suite: Suite): void {
    const tests = suite.allTests();
    const owners = new Set<string>();
    const cases = tests
      .map((test) => {
        const project = test.parent.project()?.name;
        const file = path
          .relative(config.rootDir, owningFile(test))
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
    // A cancelled suite never prints Playwright's final error summary.
    // Keep source coordinates without assertion data, URLs or request bodies.
    if (result.status !== "passed" && result.status !== "skipped") {
      const failure = result.error?.location;
      const index = this.failures++;
      const invocation = index < 5 ? invocationFromEnvironment() : null;
      const server = invocation
        ? browserServerErrors(
            path.join(invocation.directory, "e2e-web.log"),
            result,
          )
        : undefined;
      const network = index < 5 ? browserNetwork(result) : undefined;
      const steps = index < 5 ? browserSteps(result) : undefined;

      process.stderr.write(
        JSON.stringify({
          event: "browser-case-failed",
          invocationId: process.env.MAISTER_TEST_WORKTREE_INVOCATION_ID,
          project: test.parent.project()?.name,
          file: path.basename(test.location.file),
          declaration: test.location.line,
          status: result.status,
          durationMs: result.duration,
          failureFile: failure && path.basename(failure.file),
          failureLine: failure?.line,
          steps,
          network,
          server,
        }) + "\n",
      );
      if (index === 0 && process.env.MAISTER_TEST_CI_RECEIPT === "1") {
        if (!invocation) throw new Error("Missing browser failure owner");
        writeFileSync(
          path.join(invocation.directory, "browser-failure.json"),
          JSON.stringify({
            invocation: invocation.id,
            declaration: test.location.line,
            durationMs: result.duration,
            status: result.status,
            steps,
            server,
            ...network,
          }),
          { flag: "wx", mode: 0o600 },
        );
      }
    }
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
