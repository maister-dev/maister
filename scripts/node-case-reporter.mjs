import assert from "node:assert/strict";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

// Run alongside TAP. The native events provide the entry file and ancestry
// that successful TAP items omit. Never include captured output or errors.
export default async function* nodeCaseReporter(events) {
  const results = new Map();
  let summary;
  for await (const { type, data } of events) {
    if (type === "test:summary" && !data.file) summary = data;
    if (type !== "test:pass" && type !== "test:fail") continue;
    const file = relative(root, data.entryFile ?? data.file).replaceAll("\\", "/");
    assert(!file.startsWith("../") && Number.isInteger(data.testId), "Unknown Node test owner");
    const key = JSON.stringify([file, data.testId]);
    assert(!results.has(key), "Duplicate Node result");
    results.set(key, {
      file, name: data.name, parent: data.parentId, suite: data.details.type === "suite",
      durationMs: data.details.duration_ms,
      status: type === "test:fail" ? "failed" : data.skip ? "skipped" : data.todo ? "todo" : "passed",
    });
  }
  assert(summary, "Incomplete Node test stream");
  const cases = [];
  for (const item of results.values()) {
    if (item.suite) continue;
    const { file, status, durationMs } = item;
    const title = [item.name];
    let parent = item.parent;
    while (parent) {
      const ancestor = results.get(JSON.stringify([file, parent]));
      assert(ancestor && title.length < results.size, "Missing or cyclic Node parent");
      title.unshift(ancestor.name);
      parent = ancestor.parent;
    }
    cases.push({ file, status, durationMs, title });
  }
  assert.equal(cases.length, summary.counts.tests, "Partial Node inventory");
  yield JSON.stringify({ nodeTests: cases, counts: summary.counts, success: summary.success }) + "\n";
}
