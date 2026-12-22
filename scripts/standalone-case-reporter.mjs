import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

function digest(rows) {
  return createHash("sha256").update(JSON.stringify(rows.sort())).digest("hex");
}

function identity(test) {
  const title = [test.name];
  for (let parent = test.parent; parent.type === "suite"; parent = parent.parent)
    title.unshift(parent.name);
  return JSON.stringify([test.project.name, test.module.relativeModuleId, title]);
}

// Snapshot after Vitest's own name, line and project filtering. A runtime
// skip, a lost parameter or an empty filter must never become a green receipt.
export default class StandaloneCaseReporter {
  #files = [];
  #expected = [];

  onTestRunStart(specs) {
    this.#files = specs.map(spec => spec.moduleId).sort();
  }

  onTestModuleCollected(module) {
    for (const test of module.children.allTests("pending"))
      this.#expected.push(identity(test));
  }

  async onTestRunEnd(modules, errors, reason) {
    if (reason !== "passed" || errors.length) return;
    const passed = [];
    let filtered = 0;
    let retries = 0;
    for (const module of modules) {
      for (const test of module.children.allTests()) {
        const status = test.result().state;
        if (status === "skipped") {
          filtered++;
          continue;
        }
        retries += test.diagnostic()?.retryCount ?? 0;
        if (status === "passed") passed.push(identity(test));
      }
    }
    const receipt = {
      invocationId: process.env.MAISTER_TEST_WORKTREE_INVOCATION_ID,
      requested: this.#files,
      files: modules.map(module => module.moduleId).sort(),
      projects: [...new Set(modules.map(module => module.project.name))],
      selected: this.#expected.length, passed: passed.length, filtered, retries,
      digest: digest(this.#expected), executed: digest(passed), fullLane: false,
    };
    await writeFile(join(process.env.MAISTER_TEST_PROCESS_LEDGER, "standalone.json"),
      JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
  }
}
