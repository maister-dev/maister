#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import {
  supervisorArchiveName,
  verifySupervisorArchive,
} from "../runtime/supervisor-release-verification.mjs";

const installation = "/opt/maister-supervisor";
const releases = join(installation, "releases");
const current = join(installation, "current");
const unitDir = "/etc/systemd/system";
const workloadService = "maister-supervisor-workload.service";
const workloadSocket = "maister-supervisor-workload.socket";
const serviceAccounts = ["maister-connector", "maister-workload"];
const connectorState = "/var/lib/maister-supervisor-connector";
const workloadState = "/var/lib/maister-supervisor-workload";
const stateDirectories = [connectorState, workloadState];

function run(program, args, options) {
  return execFileSync(program, args, { encoding: "utf8", ...options });
}

function systemctl(...args) {
  run("/usr/bin/systemctl", args, { stdio: "inherit" });
}

function requireLinuxAdministrator() {
  if (process.platform !== "linux" || process.getuid?.() !== 0) {
    throw new Error(
      "Linux service management requires a root operator on a systemd host",
    );
  }
}

async function existingStat(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function createAccounts() {
  for (const [index, account] of serviceAccounts.entries()) {
    const home = stateDirectories[index];
    const passwd = await readFile("/etc/passwd", "utf8");
    const known = passwd
      .split("\n")
      .find((entry) => entry.startsWith(account + ":"));
    if (!known) {
      run("/usr/sbin/useradd", [
        "--system",
        "--user-group",
        "--no-create-home",
        "--home-dir",
        home,
        "--shell",
        "/usr/sbin/nologin",
        account,
      ]);
    } else if (
      known.split(":")[5] !== home ||
      known.split(":")[6] !== "/usr/sbin/nologin"
    ) {
      throw new Error(
        `Existing account ${account} does not match the supervisor service account`,
      );
    }
  }
  const [connectorUid, workloadUid] = serviceAccounts.map((account) =>
    Number(run("/usr/bin/id", ["-u", account]).trim()),
  );
  if (connectorUid < 1 || workloadUid < 1 || connectorUid === workloadUid) {
    throw new Error(
      "Connector and workload require distinct unprivileged service UIDs",
    );
  }
}

async function installService(releaseDir, verificationKey) {
  requireLinuxAdministrator();
  process.umask(0o022);
  await mkdir(releases, { recursive: true });
  for (const dir of [installation, releases]) {
    const info = await lstat(dir);
    if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0) {
      throw new Error(
        `Supervisor release directory must be root-owned and immutable to service users: ${dir}`,
      );
    }
  }
  const archives = (await readdir(releaseDir)).filter((name) =>
    supervisorArchiveName.test(name),
  );
  if (archives.length !== 1)
    throw new Error("Provide one signed candidate build directory");
  const [archiveName] = archives;
  const stage = await mkdtemp(join(releases, ".install-"));
  try {
    const candidate = join(stage, archiveName);
    for (const extension of ["", ".sha256", ".sha256.sig"]) {
      await copyFile(
        join(releaseDir, archiveName + extension),
        candidate + extension,
        constants.COPYFILE_EXCL,
      );
    }
    const digest = await verifySupervisorArchive(candidate, verificationKey);
    const contents = join(stage, "contents");
    await mkdir(contents);
    run("/usr/bin/tar", [
      "--extract",
      "--gzip",
      "--file",
      candidate,
      "--directory",
      contents,
      "--no-same-owner",
      "--no-same-permissions",
    ]);
    const { buildId, release, target } = JSON.parse(
      run(
        process.execPath,
        [join(contents, "supervisor/dist/main.js"), "--release-info"],
        {
          cwd: contents,
          env: { PATH: "/usr/local/bin:/usr/bin:/bin", NODE_ENV: "production" },
          timeout: 10_000,
        },
      ),
    );
    if (
      target !== `${process.platform}-${process.arch}` ||
      !/^[a-f0-9-]{36}$/u.test(buildId) ||
      archiveName !==
        `maister-supervisor-${release}-${target}-${buildId}.tar.gz`
    ) {
      throw new Error(
        "Signed supervisor manifest does not identify this artifact and platform",
      );
    }

    const version = join(releases, buildId);
    const installed = await existingStat(current);
    if (
      installed &&
      (!installed.isSymbolicLink() || (await readlink(current)) !== version)
    ) {
      throw new Error(
        "A different supervisor build is installed. Use the drain and upgrade workflow.",
      );
    }
    await createAccounts();
    if (await existingStat(version)) {
      if (
        (await readFile(join(version, "archive.sha256"), "utf8")) !==
        digest + "\n"
      ) {
        throw new Error(
          "A different release is already installed with this build identifier",
        );
      }
    } else {
      await writeFile(join(contents, "archive.sha256"), digest + "\n", {
        flag: "wx",
      });
      await chmod(join(contents, "deploy/maister-supervisor.mjs"), 0o755);
      await rename(contents, version);
    }
    for (const unit of [workloadService, workloadSocket]) {
      await copyFile(join(version, "deploy", unit), join(unitDir, unit));
    }
    if (!installed) await symlink(version, current);

    const launcher = "/usr/local/bin/maister-supervisor";
    const installedLauncher = await existingStat(launcher);
    const launcherTarget = join(current, "deploy/maister-supervisor.mjs");
    if (installedLauncher) {
      if (
        !installedLauncher.isSymbolicLink() ||
        (await readlink(launcher)) !== launcherTarget
      ) {
        throw new Error(
          `The supervisor launcher path is already in use: ${launcher}`,
        );
      }
    } else {
      await symlink(launcherTarget, launcher);
    }
    systemctl("daemon-reload");
    process.stdout.write(
      JSON.stringify({ buildId, release, target, directory: version }) + "\n",
    );
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === "install-service") {
    const { values } = parseArgs({
      args,
      options: {
        "release-dir": { type: "string" },
        "verification-key": { type: "string" },
      },
    });
    if (!values["release-dir"] || !values["verification-key"]) {
      throw new Error(
        "install-service requires --release-dir and --verification-key",
      );
    }
    await installService(
      resolve(values["release-dir"]),
      resolve(values["verification-key"]),
    );
    return;
  }
  if (command === "service") {
    requireLinuxAdministrator();
    if (args.length === 1 && args[0] === "start") {
      systemctl("enable", "--now", workloadSocket);
      systemctl("start", workloadService);
      return;
    }
    if (args.length === 1 && args[0] === "stop") {
      systemctl("disable", "--now", workloadSocket);
      systemctl("stop", workloadService);
      return;
    }
    throw new Error("Usage: maister-supervisor service start|stop");
  }
  if (command === "status" && args.length === 0) {
    systemctl(
      "show",
      "--property=Id,ActiveState,SubState",
      workloadSocket,
      workloadService,
    );
    return;
  }
  throw new Error("Usage: maister-supervisor install-service|service|status");
}

main().catch((error) => {
  // Keep the top-level command failure actionable without printing a key.
  console.error(error.message);
  process.exitCode = 1;
});
