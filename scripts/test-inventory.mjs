import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isolationFiles, laneSuites, webRemainderFiles } from "./run-stage-ab-tests.mjs";
import { COVERAGE_GROUPS, testIdsInSource } from "./validate-requirement-coverage.mjs";
import { isolationPreflightFiles } from "./isolation-ci-evidence.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const prefixes = Object.values(COVERAGE_GROUPS).flatMap(group => group.prefixes ?? []);
const read = file => readFileSync(resolve(root, file), "utf8");
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16_777_216 });

function vitestFiles(pkg) {
  const output = execFileSync(process.execPath, [
    "node_modules/vitest/vitest.mjs", "list", "--filesOnly", "--json",
  ], { cwd: resolve(root, pkg), encoding: "utf8", maxBuffer: 16_777_216 });
  return JSON.parse(output).map(({ file, projectName }) => ({
    path: relative(root, file).replaceAll("\\", "/"), project: projectName,
  }));
}

const tracked = git("ls-files", "-z").split("\0").filter(file => /\.(?:test|spec)\.m?[jt]sx?$/.test(file));
const collected = ["web", "supervisor", "mcp"].flatMap(vitestFiles);
const linuxOnly = isolationFiles("linux").filter(file => !isolationFiles("darwin").includes(file));
const webFiles = tracked.filter(file => file.startsWith("web/") && file.endsWith(".integration.test.ts")).map(file => file.slice(4));
const sources = JSON.parse(read("package.json")).scripts;
const external = JSON.parse(read("scripts/external-case-inventory.json"));
const partitions = {
  ab: laneSuites.web, isolation: isolationFiles("linux"), preflight: isolationPreflightFiles,
  remainder: webRemainderFiles(webFiles),
};

function owners(path, project) {
  if (path.startsWith("web/") && project === "integration") {
    const primary = Object.keys(partitions).filter(key => partitions[key].includes(path.slice(4)));
    assert.equal(primary.length, 1, "Ambiguous Web ownership: " + path);
    if (external[path] && !primary.includes("external")) primary.push("external");
    return primary;
  }
  if (path.startsWith("supervisor/") && laneSuites.supervisor.includes(path.slice(11)))
    return ["supervisor:integration", "supervisor:ab"];
  if (path.startsWith("scripts/") || path.startsWith("runtime/"))
    return Object.keys(sources).filter(key => sources[key].split(/\s+/).includes(path));
  if (path.startsWith("stand-connector/")) return ["stand-connector:integration"];
  if (project === "browser") return ["playwright"];
  return [path.split("/")[0] + ":" + project];
}

const rows = tracked.map(path => {
  const source = read(path);
  const project = path.endsWith(".spec.ts") ? "browser"
    : path.endsWith(".integration.test.ts") ? "integration"
    : path.endsWith(".qualification.test.ts") ? "qualification" : "unit";
  const platform = linuxOnly.includes(path.slice(4)) && path.startsWith("web/") ? "linux" : "all";
  const selected = owners(path, project);
  assert.ok(selected.length, "No package script owns " + path);
  return {
    path, project, platform, owners: selected, ids: [...testIdsInSource(source, prefixes)].sort(),
    setup: [...new Set(source.match(/\b(?:start\w*PostgresTestDb\w*|startProductionFaultSuite|startRealSupervisor|startRealWeb|buildProductionWeb)(?=\s*\()/g) ?? [])],
    directRunInsert: /insert\s+into\s+"?runs"?\b/i.test(source),
  };
});
const expected = rows.filter(row => /^(?:web|supervisor|mcp)\//.test(row.path) &&
  row.project !== "browser" && (row.platform === "all" || row.platform === process.platform));
const keys = list => list.map(row => row.project + ":" + row.path).sort();
assert.deepEqual(keys(collected), keys(expected), "Vitest project discovery differs from tracked test files");
console.log(JSON.stringify({
  revision: git("rev-parse", "HEAD").trim(), platform: process.platform, node: process.version,
  files: rows.length, vitestFiles: collected.length, groups: Object.keys(COVERAGE_GROUPS), rows,
}));
