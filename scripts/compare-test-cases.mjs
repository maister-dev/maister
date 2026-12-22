import assert from "node:assert/strict";

function identities(cases) {
  assert(cases.length, "Empty case inventory");
  return cases.map(({ file, project, title }) => {
    assert(file && project && title.length && title.every(value => typeof value === "string"), "Incomplete case identity");
    return JSON.stringify([file, project, title]);
  }).sort();
}

// Vitest list flattens the hierarchy. Keep execution-to-execution comparisons
// structured and reject collisions where a rendered name loses information.
export function compareVitestList(discovery, actual) {
  const names = new Map();
  const rendered = actual.map(item => {
    const name = item.title.join(" > ");
    const key = JSON.stringify([item.file, item.project, name]);
    const hierarchy = JSON.stringify(item.title);
    assert(!names.has(key) || names.get(key) === hierarchy, "Ambiguous Vitest title in " + item.file);
    names.set(key, hierarchy);
    return { ...item, title: [name] };
  });
  const declared = discovery.map(({ file, project, name }) => ({ file, project, title: [name] }));
  return compareTestCases(declared, rendered);
}

// A reference may be discovery output. Only a real successful execution can
// satisfy it. Repeated titles are intentionally counted, never deduplicated.
export function compareTestCases(expected, actual) {
  const reference = identities(expected);
  const executed = identities(actual);
  const mismatch = reference.findIndex((key, i) => key !== executed[i]);
  assert.equal(executed.length, reference.length, "Changed case count");
  assert.equal(mismatch, -1, "Changed suite, project or title at sorted index " + mismatch);
  for (const item of actual) {
    const passed = item.attempts
      ? item.status === "expected" && item.expectedStatus === "passed" &&
        item.attempts.length === 1 && item.attempts[0] === "passed"
      : item.status === "passed";
    assert(passed, "Required case did not pass on its first execution in " + item.file);
  }
  return { declared: reference.length, collected: executed.length, passed: actual.length };
}
