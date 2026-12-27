import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

import { observeCommandTerminal } from "../../scripts/isolation/darwin-launch-channels";
import {
  createDeveloperDarwinLaunchControl,
  parseLaunchctlPrint,
} from "../../scripts/isolation/darwin-launch-control";

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));

  onTestFinished(() => rm(dir, { recursive: true, force: true }));

  return dir;
}

describe("parseLaunchctlPrint brace-depth parser & plist control-char rejection", () => {
  it("ignores spoofed depth-1 keys inside arguments and environment blocks", () => {
    const target = "gui/501/com.maister.fixture.test";
    const stdout = [
      `${target} = {`,
      `\tactive count = 1`,
      `\tpath = /tmp/fixture.plist`,
      `\truns = 3`,
      `\tpid = 4321`,
      `\targuments = {`,
      `\t\t/bin/node`,
      `\t\t-e`,
      `\t\tpid = 99999`,
      `\t\tlast exit code = 0`,
      `\t\tlast terminating signal = Killed: 9`,
      `\t\tresource coalition = {`,
      `\t\t\tID = 999999`,
      `\t\t}`,
      `\t}`,
      `\tenvironment = {`,
      `\t\tSPOOF => pid = 88888`,
      `\t\tlast exit code = 77`,
      `\t}`,
      `\tresource coalition = {`,
      `\t\tID = 123456`,
      `\t}`,
      `\tlast exit code = 137`,
      `\tlast terminating signal = Killed: 9`,
      `}`,
      ``,
    ].join("\n");

    expect(parseLaunchctlPrint(stdout, target)).toEqual({
      pid: 4321,
      exitCode: 137,
      terminatingSignal: "Killed: 9",
      path: "/tmp/fixture.plist",
      runs: 3,
      coalitionId: "123456",
    });
  });

  it("rejects newline and control characters in ProgramArguments during plist encoding", async () => {
    const dir = await createTempDir("plist-xml-");
    const control = createDeveloperDarwinLaunchControl(501, dir);

    await expect(
      control.bootstrap({
        label: "com.maister.test",
        arguments: ["/usr/bin/node", "-e", "console.log(1)\nconsole.log(2)"],
        workingDirectory: dir,
        environment: {},
      }),
    ).rejects.toThrow(/invalid XML character/);
  });
});

describe("observeCommandTerminal (F14 signal vs exit 128+N distinction)", () => {
  it("preserves workerSignal on CS15 and workerExitCode on CE143 while rejecting mismatches", async () => {
    const dir = await createTempDir("maister-f14-");
    const uid = process.geteuid?.() ?? 0;

    const sigPath = join(dir, "sig-term");
    const exitPath = join(dir, "exit-143");
    const badPath = join(dir, "bad-sig");

    await writeFile(sigPath, "CS15\n", { mode: 0o600 });
    await writeFile(exitPath, "CE143\n", { mode: 0o600 });
    await writeFile(badPath, "CS99\n", { mode: 0o600 });

    const signalled = await observeCommandTerminal(sigPath, uid, {
      pid: null,
      exitCode: 143,
      signal: null,
    });

    expect(signalled.workerSignal).toBe("SIGTERM");
    expect(signalled.workerExitCode).toBeUndefined();

    const exited = await observeCommandTerminal(exitPath, uid, {
      pid: null,
      exitCode: 143,
      signal: null,
    });

    expect(exited.workerExitCode).toBe(143);
    expect(exited.workerSignal).toBeUndefined();

    await expect(
      observeCommandTerminal(sigPath, uid, {
        pid: null,
        exitCode: 0,
        signal: null,
      }),
    ).rejects.toThrow("Darwin workspace command lacks a matching worker exit witness");

    await expect(
      observeCommandTerminal(badPath, uid, {
        pid: null,
        exitCode: 227,
        signal: null,
      }),
    ).rejects.toThrow("Darwin workspace command lacks a matching worker exit witness");
  });
});
