import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const launchctl = "/bin/launchctl";
const commandOptions = { timeout: 3000, env: { LC_ALL: "C" } };

export type DarwinFixtureJob = Readonly<{
  label: string;
  arguments: readonly string[];
  workingDirectory: string;
  environment: Readonly<Record<string, string>>;
}>;

export type DarwinFixtureState = Readonly<{
  pid: number | null;
  exitCode: number | null;
  signal?: "SIGKILL" | null;
}>;

export type InstalledDarwinLaunchControl = Readonly<{
  bootstrap: (job: DarwinFixtureJob) => Promise<void>;
  inspect: (label: string) => Promise<DarwinFixtureState>;
  bootout: (label: string) => Promise<void>;
}>;

export type LaunchctlPrintSummary = Readonly<{
  pid: number | null;
  exitCode: number | null;
  terminatingSignal: string | null;
  path: string | null;
  runs: number | null;
  coalitionId: string | null;
}>;

export function parseLaunchctlPrint(
  stdout: string,
  target: string,
): LaunchctlPrintSummary {
  const lines = stdout.split("\n");

  if (lines[0] !== `${target} = {`)
    throw new Error("Unexpected launchd fixture identity");

  let depth = 1;
  let currentBlock: string | null = null;
  let ignoredBlockDepth = 0;
  let pid: number | null = null;
  let exitCode: number | null = null;
  let terminatingSignal: string | null = null;
  let path: string | null = null;
  let runs: number | null = null;
  let coalitionId: string | null = null;
  let hasCoalition = false;

  for (let index = 1; index < lines.length; index++) {
    const line = lines[index]!;

    if (depth === 0) {
      if (line === "") continue;
      throw new Error("Unexpected trailing content in launchctl print output");
    }

    if (ignoredBlockDepth > 0) {
      if (line === "\t}") {
        depth = 1;
        ignoredBlockDepth = 0;
        currentBlock = null;
      }
      continue;
    }

    if (line === "}") {
      depth--;
      currentBlock = null;
      continue;
    }

    const closeMatch = /^(\t+)\}$/u.exec(line);

    if (closeMatch && closeMatch[1]!.length === depth - 1) {
      depth--;
      if (depth === 1) currentBlock = null;
      continue;
    }

    if (depth === 1 && /^\s*resource coalition\b/u.test(line)) {
      if (hasCoalition || line !== "\tresource coalition = {")
        throw new Error("Invalid launchd resource coalition block");
      hasCoalition = true;
    }
    const openMatch = /^(\t+)([^=\t][^=]*) = \{$/u.exec(line);

    if (openMatch && openMatch[1]!.length === depth) {
      const blockName = openMatch[2]!;

      depth++;
      if (depth === 2) {
        currentBlock = blockName;
        if (blockName === "arguments" || blockName === "environment")
          ignoredBlockDepth = depth;
      }
      continue;
    }

    if (depth === 1) {
      const field = /^\t([^=\t][^=]*) = (.*)$/u.exec(line);

      if (!field) continue;
      const [, key, value] = field;

      if (key === "pid" && /^[0-9]+$/u.test(value!)) pid = Number(value);
      else if (key === "last exit code" && /^-?[0-9]+$/u.test(value!))
        exitCode = Number(value);
      else if (key === "last terminating signal") terminatingSignal = value!;
      else if (key === "path") path = value!;
      else if (key === "runs" && /^[0-9]+$/u.test(value!))
        runs = Number(value);
      continue;
    }

    if (depth === 2 && currentBlock === "resource coalition" && /^\s*ID\b/u.test(line)) {
      const field = /^\t\tID = ([1-9][0-9]*)$/u.exec(line);

      if (!field || coalitionId !== null)
        throw new Error("Invalid launchd resource coalition ID");
      coalitionId = field[1]!;
    }
  }

  if (depth !== 0) throw new Error("Truncated launchctl print output");
  if (hasCoalition && coalitionId === null)
    throw new Error("Missing launchd resource coalition ID");

  return { pid, exitCode, terminatingSignal, path, runs, coalitionId };
}

function xml(value: string): string {
  if (/[\u0000-\u001f\u007f]/u.test(value))
    throw new Error(
      "Fixture launch argument contains an invalid XML character",
    );

  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function encodePlist(job: DarwinFixtureJob, stderrPath: string): string {
  const strings = job.arguments
    .map((arg) => `<string>${xml(arg)}</string>`)
    .join("");
  const environment = Object.entries(job.environment)
    .map(
      ([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`,
    )
    .join("");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xml(job.label)}</string>
<key>ProgramArguments</key><array>${strings}</array>
<key>WorkingDirectory</key><string>${xml(job.workingDirectory)}</string>
<key>EnvironmentVariables</key><dict>${environment}</dict>
<key>RunAtLoad</key><true/>
<key>StandardErrorPath</key><string>${xml(stderrPath)}</string>
</dict></plist>
`;
}

export function createDeveloperDarwinLaunchControl(
  uid: number,
  channelRoot: string,
): InstalledDarwinLaunchControl {
  const domain = `gui/${uid}`;

  return {
    async bootstrap(job) {
      const path = join(channelRoot, "fixture.plist");

      await writeFile(path, encodePlist(job, join(channelRoot, "launch.err")), {
        flag: "wx",
        mode: 0o600,
      });
      await execute(launchctl, ["bootstrap", domain, path], commandOptions);
    },
    async inspect(label) {
      const target = `${domain}/${label}`;
      const { stdout } = await execute(
        launchctl,
        ["print", target],
        commandOptions,
      );
      const parsed = parseLaunchctlPrint(stdout, target);

      return {
        pid: parsed.pid,
        exitCode: parsed.exitCode,
        signal: parsed.terminatingSignal === "Killed: 9" ? "SIGKILL" : null,
      };
    },
    async bootout(label) {
      await execute(
        launchctl,
        ["bootout", `${domain}/${label}`],
        commandOptions,
      );
    },
  };
}
