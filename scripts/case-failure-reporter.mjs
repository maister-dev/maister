import { basename } from "node:path";

// An interrupted lane may never reach Vitest's final summary. Emit only
// coordinates in the collecting module, never arbitrary error or test data.
export default class CaseFailureReporter {
  onTestCaseResult(test) {
    const result = test.result();
    if (result.state !== "failed") return;
    const file = test.module.moduleId;
    const error = result.errors[0];
    const frame = error?.stacks?.find(entry => entry.file === file);
    const line = error?.stack?.split(file + ":")[1]?.match(/^\d+/)?.[0];
    process.stderr.write(JSON.stringify({
      event: "vitest-case-failed",
      invocationId: process.env.MAISTER_TEST_WORKTREE_INVOCATION_ID,
      project: test.project.name,
      file: basename(file),
      declaration: test.location?.line,
      failureLine: frame?.line ?? (line && Number(line)),
      durationMs: test.diagnostic()?.duration,
    }) + "\n");
  }
}
