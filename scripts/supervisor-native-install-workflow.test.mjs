import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import YAML from "yaml";

const workflow = YAML.parse(
  readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
);
const qualification = workflow.jobs["execution-supervisor-native-install"];

test("IT-ISO-05 only the GitHub-hosted Darwin ARM64 installer requests mandatory installed scope qualification", () => {
  assert.equal(qualification["runs-on"], "${{ matrix.runner }}");
  assert.deepEqual(
    qualification.strategy.matrix.include.filter(
      ({ qualification_mode }) => qualification_mode !== undefined,
    ),
    [
      {
        target: "darwin-arm64",
        runner: "macos-15",
        qualification_mode: "--isolation",
      },
    ],
  );

  const step = qualification.steps.find(({ run }) =>
    run?.includes("qualify:supervisor:native-install"),
  );
  assert.ok(step);
  assert.equal(step.if, undefined);
  assert.equal(step.shell, "bash");
  assert.equal(
    step.env.MAISTER_NATIVE_QUALIFICATION_MODE,
    "${{ matrix.qualification_mode }}",
  );

  const artifact = qualification.steps.find(
    ({ with: options }) =>
      options?.name === "supervisor-native-install-${{ matrix.target }}",
  );
  assert.equal(artifact.with.path, "${{ runner.temp }}/native-install.jsonl");

  for (const { target, qualification_mode: mode } of qualification.strategy
    .matrix.include) {
    const revision = "a".repeat(40);
    const command = step.run.replaceAll("${{ matrix.target }}", target);
    const isolatedCommand = `
      pnpm() { printf '%s\\n' "$@"; return 17; }
      tee() { [[ "$1" == "$RUNNER_TEMP/native-install.jsonl" ]] || return 18; cat; }
      ${command}
    `;
    const result = spawnSync("bash", ["-c", isolatedCommand], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GITHUB_SHA: revision,
        MAISTER_NATIVE_QUALIFICATION_MODE: mode ?? "",
        RUNNER_TEMP: "/fixture/runner temp",
      },
    });

    assert.equal(result.status, 17, result.stderr);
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
