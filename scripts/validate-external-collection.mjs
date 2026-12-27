import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { COVERAGE_GROUPS, matrixRows, testIdPattern } from "./validate-requirement-coverage.mjs";

const inventory = JSON.parse(readFileSync(new URL("./external-case-inventory.json", import.meta.url), "utf8"));
const group = COVERAGE_GROUPS["external-api-mcp"];
const lanes = {
  integration: /^IT-/,
  browser: /^E2E-/,
  wire: /^CT-/,
  mcp: /^UT-(?:EDGE-)?EXTM-/,
  unit: /^UT-(?!(?:EDGE-)?EXTM-)/,
  qualification: /^QL-/,
};

function requiredIds(lane) {
  assert(Object.hasOwn(lanes, lane), "Unknown external test lane");
  const source = readFileSync(new URL("../" + group.matrixPath, import.meta.url), "utf8");
  const rows = [...matrixRows(source, group.prefixes).values()];

  return rows.filter((row) => row.status === "Implemented" && lanes[lane].test(row.primaryTest))
    .map((row) => row.primaryTest);
}

function laneOf(file) {
  if (file.endsWith(".spec.ts")) return "browser";
  if (file.endsWith(".qualification.test.ts")) return "qualification";
  const integration = file.endsWith(".integration.test.ts");

  if (file.startsWith("mcp/")) return integration ? "wire" : "mcp";
  return integration ? "integration" : "unit";
}

export function externalIntegrationFiles(cases = inventory) {
  return Object.keys(cases)
    .filter(file => file.startsWith("web/") && laneOf(file) === "integration")
    .map(file => {
      assert(/^web\/(app|lib|scripts|test-support|e2e)\/[a-zA-Z0-9_./[\]()-]+\.integration\.test\.ts$/.test(file)
        && !file.split("/").some(segment => ["", ".", ".."].includes(segment)),
      "Invalid External integration owner: " + file);
      return file.slice(4);
    })
    .sort();
}

function* browserCases(suites) {
  for (const suite of suites) {
    yield* browserCases(suite.suites ?? []);
    for (const spec of suite.specs ?? []) {
      for (const run of spec.tests) {
        yield {
          file: "web/e2e/" + spec.file,
          title: spec.title,
          status: run.projectName !== "authed" ? "wrong project"
            : run.status === "expected" && run.results.length === 1
              ? run.results[0].status : run.status,
        };
      }
    }
  }
}

function assertPackagedJourneys(results, groupName, count) {
  const [stdio, http] = ["stdio", "http"].map(transport => {
    const name = groupName(transport);
    const cases = results.filter(item => item.ancestorTitles.includes(name));
    const titles = cases.map(item => item.title).sort();

    assert.equal(titles.length, count, `Incomplete ${name} journeys`);
    assert.equal(new Set(titles).size, count, `Duplicate ${name} journeys`);
    assert(cases.every(item => item.status === "passed"), `Skipped ${name} journeys`);
    return titles;
  });

  assert.deepEqual(http, stdio, "Transport journeys differ");
}

export function assertExternalCollection(lane, report, required = requiredIds(lane), expectedCases = inventory) {
  assert(required.length, "Empty external test gate");
  const passed = new Set();
  const pattern = new RegExp(`\\b${testIdPattern(group.prefixes).source}\\b`, "g");
  // Separate every file and parameterized case, even where an ID is shared
  // across a domain service, a route and the two packaged clients.
  const counts = new Map();
  const files = Object.keys(expectedCases).filter((path) => laneOf(path) === lane);
  const record = ({ file, title, status }) => {
    const path = files.find((name) => file === name || file.endsWith("/" + name));
    for (const id of new Set(title.match(pattern) ?? [])) {
      if (path && Object.hasOwn(expectedCases[path], id)) {
        assert.equal(status, "passed", `${path} ${id} was ${status}`);
        const key = `${path} ${id}`;
        const titles = counts.get(key) ?? new Set();

        assert(!titles.has(title), `Duplicate ${key} ${title}`);
        titles.add(title);
        counts.set(key, titles);
      }
      if (!required.includes(id)) continue;
      assert.equal(status, "passed", `${id} was ${status}`);
      passed.add(id);
    }
  };

  if (lane === "browser") {
    for (const item of browserCases(report.suites)) record(item);
  } else {
    assert.equal(report.success, true, "Failed Vitest report");
    for (const suite of report.testResults) {
      for (const item of suite.assertionResults) {
        record({
          file: suite.name.replaceAll("\\", "/"),
          title: [...item.ancestorTitles, item.title].join(" "),
          status: item.status,
        });
      }
    }
    if (lane === "integration") {
      const packaged = report.testResults.find((suite) =>
        suite.name.replaceAll("\\", "/").endsWith("/app/api/v1/ext/__tests__/mcp-packaged.integration.test.ts"));

      assert(packaged, "Missing packaged MCP suite");
      assertPackagedJourneys(packaged.assertionResults, transport => `packaged ${transport}`, 15);
      assertPackagedJourneys(packaged.assertionResults,
        transport => `IT-EDGE-ISO-21 isolation boundaries (${transport})`, 3);
    }
  }
  for (const path of files) {
    for (const [id, count] of Object.entries(expectedCases[path])) {
      const key = `${path} ${id}`;

      assert.equal(counts.get(key)?.size ?? 0, count, `Unexpected collection for ${key}`);
    }
  }
  const missing = required.filter((id) => !passed.has(id));

  assert.equal(missing.length, 0, `Unexecuted ${lane} cases: ${missing.join(", ")}`);
  return passed.size;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , lane, path] = process.argv;
  const count = assertExternalCollection(lane, JSON.parse(readFileSync(path, "utf8")));

  console.log(JSON.stringify({ lane, count, status: "passed" }));
}
