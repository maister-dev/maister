import assert from "node:assert/strict";
import test from "node:test";

import { caseInventory, assertCaseInventory } from "./vitest-case-inventory.mjs";
import { assertExternalCollection } from "./validate-external-collection.mjs";

const required = ["IT-EDGE-EXTM-04"];
const suite = {
  name: "/web/app/api/v1/ext/__tests__/mcp-packaged.integration.test.ts",
  assertionResults: ["stdio", "http"].flatMap((transport) => [
    ...Array.from({ length: 3 }, (_, index) => ({
      title: `IT-EDGE-ISO-21 example ${index}`,
      ancestorTitles: [`IT-EDGE-ISO-21 isolation boundaries (${transport})`],
      status: "passed",
    })),
    ...Array.from({ length: 15 }, (_, index) => ({
      title: `IT-EDGE-EXTM-04 example ${index}`,
      ancestorTitles: [`packaged ${transport}`],
      status: "passed",
    })),
  ]),
};
const report = { success: true, testResults: [suite] };

test("external release rejects an omitted transport case, pending case and silent title filter", () => {
  assertExternalCollection("integration", report, required, {});
  const filtered = structuredClone(report);
  filtered.testResults[0].assertionResults.pop();
  assert.throws(() => assertExternalCollection("integration", filtered, required, {}), /packaged http/);
  const skipped = structuredClone(report);
  skipped.testResults[0].assertionResults.at(-1).status = "pending";
  assert.throws(() => assertExternalCollection("integration", skipped, required, {}), /pending/);
  assert.throws(() => assertExternalCollection("integration", report, [...required, "IT-EXPW-12"], {}), /IT-EXPW-12/);
});

test("packaged isolation requires three distinct, passing journeys shared by both transports", () => {
  for (const [change, reason] of [
    [cases => cases.shift(), /Incomplete .*isolation boundaries/],
    [cases => { cases[0].status = "pending"; }, /Skipped .*isolation boundaries/],
    [cases => { cases[0].title = cases[1].title; }, /Duplicate .*isolation boundaries/],
    [cases => { cases[0].title += " changed"; }, /Transport journeys differ/],
  ]) {
    const altered = structuredClone(report);
    change(altered.testResults[0].assertionResults);
    assert.throws(() => assertExternalCollection("integration", altered, required, {}), reason);
  }
});

test("browser acceptance rejects skipped and flaky primary cases", () => {
  const item = { projectName: "authed", status: "expected", results: [{ status: "passed" }] };
  const browser = { suites: [{ specs: [{ title: "E2E-EXTH-05 decision", tests: [item] }] }] };
  const check = () => assertExternalCollection("browser", browser, ["E2E-EXTH-05"], {});

  check();
  item.projectName = "chromium";
  assert.throws(check, /wrong project/);
  item.projectName = "authed";
  item.status = "skipped";
  assert.throws(check, /skipped/);
  item.status = "flaky";
  assert.throws(check, /flaky/);
});

test("a repeated ID in one suite cannot cover a missing sibling or filtered parameter", () => {
  const title = "UT-EDGE-EXTI-07 grant";
  const passed = { title, status: "passed", ancestorTitles: [] };
  const web = (name) => ({ name: "/web/" + name, assertionResults: [passed] });
  const expected = {
    "web/account.test.ts": { "UT-EDGE-EXTI-07": 1 },
    "web/board.test.ts": { "UT-EDGE-EXTI-07": 2 },
  };
  const filtered = { success: true, testResults: [web("account.test.ts")] };
  const check = () => assertExternalCollection("unit", filtered, ["UT-EDGE-EXTI-07"], expected);

  assert.throws(check, /board.test.ts/);
  filtered.testResults[0].assertionResults = [{ ...passed, title: "UT-EDGE-EXTI-070 padded" }];
  assert.throws(check, /account.test.ts/);
  filtered.testResults[0] = web("account.test.ts");
  filtered.testResults.push(web("board.test.ts"));
  assert.throws(check, /board.test.ts/);
  filtered.testResults[1].assertionResults.push({ ...passed, title: title + " second" });
  check();
});

test("reviewed execution inventory includes unnumbered and parameterized siblings", () => {
  const file = "app/api/[slug]/route.integration.test.ts";
  const result = {
    success: true,
    testResults: [{
      name: "/web/" + file,
      assertionResults: ["case 1", "case 2", "unnumbered"].map(title => ({
        title, status: "passed", ancestorTitles: ["owner"],
      })),
    }],
  };
  const expected = caseInventory(result, "/web", "integration");
  const check = report => assertCaseInventory(expected, report, "/web", "integration");
  check(result);
  for (const change of [
    suite => suite.assertionResults.pop(),
    suite => suite.assertionResults.splice(1, 1),
    suite => suite.assertionResults.push(suite.assertionResults[0]),
    suite => { suite.assertionResults[0].title = "renamed"; },
    suite => { suite.assertionResults[0].ancestorTitles = ["different"]; },
    suite => { suite.assertionResults[0].status = "pending"; },
    suite => { suite.name = "/other/web/" + file; },
  ]) {
    const altered = structuredClone(result);
    change(altered.testResults[0]);
    assert.throws(() => check(altered));
  }
  assert.throws(() => check({ ...result, testResults: [] }));
  assert.throws(() => check({ ...result, testResults: [...result.testResults, ...result.testResults] }));
  assert.throws(() => check({ ...result, success: false }));
  assert.throws(() => assertCaseInventory(expected, result, "/web", "qualification"));
});
