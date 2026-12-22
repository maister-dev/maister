import { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { writeFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DARWIN_PROCESS_INSPECTION_TIMEOUT_MS,
  InvocationOwnershipError,
  readDarwinProcessOutput,
  shouldRetryDarwinProcessInspectionFailure,
} from "@/test-support/process-invocation";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;

    await rm(dir, { recursive: true, force: true });
  }
});

async function createScript(
  buildBody: (counterPath: string) => string,
): Promise<{
  directory: string;
  scriptPath: string;
  counterPath: string;
}> {
  const directory = await mkdtemp(path.join(tmpdir(), "maister-proc-retry-"));

  tempDirs.push(directory);
  const counterPath = path.join(directory, "calls.txt");
  const scriptPath = path.join(directory, "inspector.sh");

  await writeFile(counterPath, "0\n", "utf8");
  await writeFile(scriptPath, `#!/bin/sh\n${buildBody(counterPath)}\n`, {
    mode: 0o700,
  });
  await chmod(scriptPath, 0o700);

  return { directory, scriptPath, counterPath };
}

describe("shouldRetryDarwinProcessInspectionFailure", () => {
  it("uses a 30-second default per-command deadline", () => {
    expect(DARWIN_PROCESS_INSPECTION_TIMEOUT_MS).toBe(30_000);
  });

  it("retries once on SIGPIPE or own execFile timeout, never on external SIGTERM or other failures", () => {
    expect(
      shouldRetryDarwinProcessInspectionFailure({
        attempt: 1,
        code: null,
        signal: "SIGPIPE",
        killed: false,
      }),
    ).toBe(true);
    expect(
      shouldRetryDarwinProcessInspectionFailure({
        attempt: 1,
        code: null,
        signal: "SIGPIPE",
        killed: true,
      }),
    ).toBe(true);
    expect(
      shouldRetryDarwinProcessInspectionFailure({
        attempt: 2,
        code: null,
        signal: "SIGPIPE",
        killed: false,
      }),
    ).toBe(false);

    // Own execFile timeout: killed === true, signal === "SIGTERM", code === null.
    expect(
      shouldRetryDarwinProcessInspectionFailure({
        attempt: 1,
        code: null,
        signal: "SIGTERM",
        killed: true,
      }),
    ).toBe(true);
    expect(
      shouldRetryDarwinProcessInspectionFailure({
        attempt: 2,
        code: null,
        signal: "SIGTERM",
        killed: true,
      }),
    ).toBe(false);

    // External SIGTERM (killed !== true) remains immediately fatal.
    expect(
      shouldRetryDarwinProcessInspectionFailure({
        attempt: 1,
        code: null,
        signal: "SIGTERM",
        killed: false,
      }),
    ).toBe(false);

    // maxBuffer overflow sets code !== null even when killed === true.
    expect(
      shouldRetryDarwinProcessInspectionFailure({
        attempt: 1,
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        signal: "SIGTERM",
        killed: true,
      }),
    ).toBe(false);

    // Exit codes and spawn errors remain immediately fatal.
    expect(
      shouldRetryDarwinProcessInspectionFailure({
        attempt: 1,
        code: 70,
        signal: null,
        killed: false,
      }),
    ).toBe(false);
    expect(
      shouldRetryDarwinProcessInspectionFailure({
        attempt: 1,
        code: "EACCES",
        signal: null,
        killed: false,
      }),
    ).toBe(false);
  });
});

describe("readDarwinProcessOutput timeout retry", () => {
  it("retries once after an execFile deadline timeout and returns the fresh read", async () => {
    const { directory, scriptPath, counterPath } = await createScript(
      (counter) => `
read -r phase < "${counter}"
if [ "$phase" != "retry" ]; then
  exec sleep 10
fi
printf 'fresh-read-ok\\n'
`,
    );
    const invocation = { id: "inv-timeout-recover", directory };
    const stderrLines: string[] = [];

    // A deadline can expire before the first shell instruction. Observe
    // the two actual processes and release the fresh read from the receipt.
    const children: ChildProcess[] = [];
    const launches = channel("child_process");
    const observe = (message: unknown): void => {
      if (
        typeof message === "object" &&
        message !== null &&
        "process" in message &&
        message.process instanceof ChildProcess
      )
        children.push(message.process);
    };

    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      const line = String(chunk);

      stderrLines.push(line);
      if (line.includes('"event":"process-inspection-command-failed"'))
        writeFileSync(counterPath, "retry\n");

      return true;
    });

    launches.subscribe(observe);
    try {
      const output = await readDarwinProcessOutput(
        invocation,
        scriptPath,
        [1234],
        1_000,
      );

      expect(output.stdout).toBe("fresh-read-ok\n");
    } finally {
      launches.unsubscribe(observe);
    }
    const inspections = children.filter(
      (child) => child.spawnfile === scriptPath,
    );

    expect(
      inspections.map(({ signalCode, exitCode }) => [signalCode, exitCode]),
    ).toEqual([
      ["SIGTERM", null],
      [null, 0],
    ]);

    const events = stderrLines
      .join("")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event: "process-inspection-command-failed",
      attempt: 1,
      attempts: 2,
      code: null,
      signal: "SIGTERM",
      killed: true,
      retrying: true,
      selectedPids: [1234],
    });
  });

  it("throws InvocationOwnershipError when both attempts exceed the deadline", async () => {
    const { directory, scriptPath } = await createScript(() => "exec sleep 10");
    const invocation = { id: "inv-timeout-exhausted", directory };
    const stderrLines: string[] = [];

    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrLines.push(String(chunk));

      return true;
    });

    await expect(
      readDarwinProcessOutput(invocation, scriptPath, [42], 1_000),
    ).rejects.toBeInstanceOf(InvocationOwnershipError);

    const events = stderrLines
      .join("")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      attempt: 1,
      attempts: 2,
      code: null,
      signal: "SIGTERM",
      killed: true,
      retrying: true,
    });
    expect(events[1]).toMatchObject({
      attempt: 2,
      attempts: 2,
      code: null,
      signal: "SIGTERM",
      killed: true,
      retrying: false,
    });
  });

  it("does not retry an external SIGTERM where killed is false", async () => {
    const { directory, scriptPath, counterPath } = await createScript(
      (counter) => `
read -r count < "${counter}"
count=$((count + 1))
printf '%s\\n' "$count" > "${counter}"
kill -TERM $$
`,
    );
    const invocation = { id: "inv-external-sigterm", directory };
    const stderrLines: string[] = [];

    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrLines.push(String(chunk));

      return true;
    });

    await expect(
      readDarwinProcessOutput(invocation, scriptPath, [99], 5_000),
    ).rejects.toBeInstanceOf(InvocationOwnershipError);

    expect((await readFile(counterPath, "utf8")).trim()).toBe("1");

    const events = stderrLines
      .join("")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      attempt: 1,
      attempts: 2,
      code: null,
      signal: "SIGTERM",
      killed: false,
      retrying: false,
    });
  });
});
