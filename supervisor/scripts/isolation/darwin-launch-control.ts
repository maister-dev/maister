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

function xml(value: string): string {
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value))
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

      if (!stdout.startsWith(`${target} = {`))
        throw new Error("Unexpected launchd fixture identity");
      const pid = /^\s*pid = ([0-9]+)$/mu.exec(stdout);
      const exit = /^\s*last exit code = ([0-9]+)$/mu.exec(stdout);
      const killed = /^\s*last terminating signal = Killed: 9$/mu.test(stdout);

      return {
        pid: pid ? Number(pid[1]) : null,
        exitCode: exit ? Number(exit[1]) : null,
        signal: killed ? "SIGKILL" : null,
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
