import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import YAML from "yaml";

const ci = YAML.parse(
  readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
);
const workflow = YAML.parse(
  readFileSync(new URL("../.github/workflows/supervisor-native-install.yml", import.meta.url), "utf8"),
);
const standard = workflow.jobs["execution-supervisor-native-install"];
const macos = workflow.jobs["execution-supervisor-macos-native-install"];

test("native install keeps PRs on Linux and Windows and qualifies both Macs on master, release and manual runs", () => {
  assert.deepEqual(ci.jobs["native-install"], {
    uses: "./.github/workflows/supervisor-native-install.yml",
  });
  assert.deepEqual(workflow.on, {
    workflow_call: null,
    workflow_dispatch: null,
    push: { tags: ["supervisor-v*"] },
    release: { types: ["published"] },
  });
  assert.equal(standard.if, "github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref == 'refs/heads/master')");
  assert.equal(macos.if, "github.event_name != 'pull_request' && (github.event_name != 'release' || !startsWith(github.ref, 'refs/tags/supervisor-v'))");
  assert.deepEqual(standard.strategy.matrix.include.map(({ target }) => target), [
    "linux-x64", "linux-arm64", "win32-x64", "win32-arm64",
  ]);
  assert.deepEqual(macos.strategy.matrix.include.map(({ target, runner }) => [target, runner]), [
    ["darwin-arm64", "macos-15"],
    ["darwin-x64", "macos-15-intel"],
  ]);
  assert.deepEqual(macos.steps, standard.steps);
});

test("IT-ISO-05 only the GitHub-hosted Darwin ARM64 installer requests mandatory installed scope qualification", (t) => {
  for (const job of [standard, macos]) {
    assert.equal(job["runs-on"], "${{ matrix.runner }}");
  }
  const targets = [standard, macos].flatMap(job => job.strategy.matrix.include);
  assert.deepEqual(
    targets.filter(({ qualification_mode }) => qualification_mode !== undefined),
    [
      {
        target: "darwin-arm64",
        runner: "macos-15",
        qualification_mode: "--isolation",
      },
    ],
  );

  const step = macos.steps.find(({ run }) =>
    run?.includes("qualify:supervisor:native-install"),
  );
  assert.ok(step);
  assert.equal(step.if, undefined);
  assert.equal(step.shell, "bash");
  assert.equal(standard.env?.MAISTER_NATIVE_QUALIFICATION_MODE, undefined);
  assert.equal(
    macos.env.MAISTER_NATIVE_QUALIFICATION_MODE,
    "${{ matrix.qualification_mode }}",
  );

  const artifact = macos.steps.find(
    ({ with: options }) =>
      options?.name === "supervisor-native-install-${{ matrix.target }}",
  );
  assert.equal(artifact.with.path, "${{ runner.temp }}/native-install.jsonl");

  // Keep the observer, shell forwarding, pipefail and artifact path real.
  // The child shell uses exec, so a parent-shell function cannot intercept pnpm.
  const runner = mkdtempSync(join(tmpdir(), "maister native workflow-"));
  t.after(() => rmSync(runner, { recursive: true, force: true }));
  writeFileSync(join(runner, "pnpm"), '#!/bin/sh\nprintf "%s\\n" "$@"\nexit 17\n', { mode: 0o700 });
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  for (const { target, qualification_mode: mode } of targets) {
    const command = step.run.replaceAll("${{ matrix.target }}", target);
    const result = spawnSync("bash", ["-c", command], {
      encoding: "utf8",
      env: {
        PATH: runner + delimiter + process.env.PATH,
        GITHUB_JOB: target.startsWith("darwin-")
          ? "execution-supervisor-macos-native-install"
          : "execution-supervisor-native-install",
        GITHUB_RUN_ID: "1",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_SHA: revision,
        MAISTER_NATIVE_QUALIFICATION_MODE: mode ?? "",
        RUNNER_TEMP: runner,
      },
    });

    assert.ifError(result.error);
    assert.equal(result.status, 17, result.stderr);
    const observation = JSON.parse(readFileSync(join(runner, "maister-qualification", `native-${target}.json`), "utf8"));
    assert.equal(observation.complete, true);
    assert.equal(observation.exitCode, 17);
    assert.equal(readFileSync(join(runner, "native-install.jsonl"), "utf8"), result.stdout);
    assert.deepEqual(result.stdout.trim().split("\n"), [
      "qualify:supervisor:native-install",
      revision,
      target,
      ...(mode ? [mode] : []),
    ]);
  }
});

test("IT-ISO-05 installed scope qualification rejects local and self-hosted environments before setup", () => {
  for (const { env, expected } of [
    {
      env: { RUNNER_ENVIRONMENT: "github-hosted" },
      expected: /Use a disposable GitHub-hosted native runner/u,
    },
    {
      env: { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" },
      expected:
        /Installed isolation requires a disposable GitHub-hosted runner/u,
    },
  ]) {
    const target = `${process.platform}-${process.arch}`;
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(
          new URL("./qualify-supervisor-native-install.mjs", import.meta.url),
        ),
        "a".repeat(40),
        target,
        "--isolation",
      ],
      {
        // The package manager entry point is absent, so even a regressed guard cannot
        // package a build or start an installer in this test.
        env,
        encoding: "utf8",
        timeout: 5000,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(
      result.stderr,
      target !== "darwin-arm64" && env.GITHUB_ACTIONS
        ? /requires Darwin ARM64/u
        : expected,
    );
  }
});
