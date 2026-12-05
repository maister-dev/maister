#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import {
  chmod,
  chown,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs, parseEnv } from "node:util";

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
const connectorService = "maister-supervisor-connector.service";
const managedUnits = [workloadService, workloadSocket, connectorService];
const serviceAccounts = ["maister-connector", "maister-workload"];
const connectorState = "/var/lib/maister-supervisor-connector";
const workloadState = "/var/lib/maister-supervisor-workload";
const stateDirectories = [connectorState, workloadState];
const connectorEnvironmentFile = "/etc/maister-supervisor/connector.env";
const connectorTlsSettings = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
];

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
  const connectorGid = Number(
    run("/usr/bin/id", ["-g", "maister-connector"]).trim(),
  );
  if (connectorGid < 1)
    throw new Error("Connector requires an unprivileged service group");
  if (!(await existingStat(connectorState)))
    await mkdir(connectorState, { mode: 0o700 });
  const state = await lstat(connectorState);
  if (
    !state.isDirectory() ||
    (state.mode & 0o077) !== 0 ||
    (state.uid !== connectorUid && state.uid !== 0)
  ) {
    throw new Error("The connector state directory is not private");
  }
  if (state.uid === 0) {
    if ((await readdir(connectorState)).length !== 0)
      throw new Error("The connector state directory has unexpected ownership");
    await chown(connectorState, connectorUid, connectorGid);
  }
}

async function connectorTlsEnvironment() {
  const info = await existingStat(connectorEnvironmentFile);
  if (!info) return {};
  const file = await open(
    connectorEnvironmentFile,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const config = await file.stat();
    if (
      !config.isFile() ||
      config.uid !== 0 ||
      (config.mode & 0o022) !== 0 ||
      config.size > 65_536
    ) {
      throw new Error(
        "The connector environment must be a bounded, root-owned configuration file",
      );
    }
    const values = parseEnv(await file.readFile("utf8"));
    return Object.fromEntries(
      connectorTlsSettings.flatMap((key) =>
        Object.hasOwn(values, key) ? [[key, values[key]]] : [],
      ),
    );
  } finally {
    await file.close();
  }
}

async function connectorCommand(args) {
  requireLinuxAdministrator();
  run(
    "/usr/sbin/runuser",
    [
      "--preserve-environment",
      "-u",
      "maister-connector",
      "--",
      process.execPath,
      "--use-system-ca",
      "--use-env-proxy",
      join(current, "supervisor/dist/main.js"),
      "--connector-cli",
      ...args,
    ],
    {
      cwd: connectorState,
      stdio: "inherit",
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        NODE_ENV: "production",
        HOME: connectorState,
        MAISTER_CONNECTOR_STATE_DIRECTORY: connectorState,
        MAISTER_WORKLOAD_SOCKET: "/run/maister-supervisor/workload.sock",
        ...(await connectorTlsEnvironment()),
      },
    },
  );
}

function requireStoppedSupervisor() {
  const states = run("/usr/bin/systemctl", [
    "show",
    "--property=ActiveState",
    "--value",
    ...managedUnits,
  ])
    .split("\n")
    .map((state) => state.trim())
    .filter(Boolean);
  if (
    states.length !== managedUnits.length ||
    states.some((state) => state !== "inactive")
  ) {
    throw new Error(
      "Pause new work, confirm workload quiescence and stop the supervisor before upgrading",
    );
  }
}

async function assertProtectedReleaseDirectory(directory) {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0) {
    throw new Error(
      `Supervisor release directory must be root-owned and immutable to service users: ${directory} (uid=${info.uid}, mode=${(info.mode & 0o7777).toString(8)})`,
    );
  }
}

async function installService(releaseDir, verificationKey, upgrade, expectedBuild) {
  requireLinuxAdministrator();
  process.umask(0o022);
  await assertProtectedReleaseDirectory(dirname(installation));
  for (const directory of [installation, releases]) {
    // Explicit modes also cap access inherited from a Linux default ACL.
    await mkdir(directory, { recursive: true, mode: 0o755 });
    await assertProtectedReleaseDirectory(directory);
  }
  const archives = (await readdir(releaseDir)).filter((name) =>
    supervisorArchiveName.test(name),
  );
  if (archives.length !== 1)
    throw new Error("Provide one signed candidate build directory");
  const [archiveName] = archives;
  if (expectedBuild && !archiveName.endsWith(`-${expectedBuild}.tar.gz`))
    throw new Error("The signed candidate does not match the requested build ID");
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
    await mkdir(contents, { mode: 0o755 });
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
    if (installed && !installed.isSymbolicLink()) {
      throw new Error(
        "The active supervisor release path must be a symbolic link",
      );
    }
    const previousVersion = installed ? await readlink(current) : null;
    if (
      previousVersion &&
      (dirname(previousVersion) !== releases ||
        !/^[a-f0-9-]{36}$/u.test(basename(previousVersion)))
    ) {
      throw new Error(
        "The active supervisor link must identify an installed release",
      );
    }
    const replacing = previousVersion !== null && previousVersion !== version;
    if (replacing && !upgrade) {
      throw new Error(
        "A different supervisor build is installed. Stop the supervisor and use install-service --upgrade",
      );
    }
    if (replacing) requireStoppedSupervisor();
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
        mode: 0o644,
      });
      await chmod(join(contents, "deploy/maister-supervisor.mjs"), 0o755);
      await rename(contents, version);
    }
    for (const unit of managedUnits) {
      await copyFile(join(version, "deploy", unit), join(unitDir, unit));
    }
    if (!installed) await symlink(version, current);
    if (replacing) {
      requireStoppedSupervisor();
      if ((await readlink(current)) !== previousVersion) {
        throw new Error(
          "The active release changed during installation. Check status before retrying",
        );
      }
      const candidateLink = join(stage, "current");
      await symlink(version, candidateLink);
      await rename(candidateLink, current);
    }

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
      JSON.stringify({
        buildId,
        release,
        target,
        directory: version,
        ...(replacing ? { previousBuildId: basename(previousVersion) } : {}),
      }) + "\n",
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
        "build-id": { type: "string" },
        upgrade: { type: "boolean", default: false },
      },
    });
    if (!values["release-dir"] || !values["verification-key"]) {
      throw new Error(
        "install-service requires --release-dir and --verification-key",
      );
    }
    const expectedBuild = values["build-id"];
    if (expectedBuild !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(expectedBuild))
      throw new Error("Provide the build UUID from the signed supervisor release");
    await installService(
      resolve(values["release-dir"]),
      resolve(values["verification-key"]),
      values.upgrade,
      expectedBuild,
    );
    return;
  }
  if (command === "service") {
    requireLinuxAdministrator();
    if (args.length === 1 && args[0] === "start") {
      systemctl("enable", "--now", workloadSocket);
      systemctl("enable", "--now", connectorService);
      return;
    }
    if (args.length === 1 && args[0] === "stop") {
      systemctl("disable", "--now", connectorService);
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
      connectorService,
    );
    await connectorCommand(["status"]);
    return;
  }
  if (command === "enroll" || command === "prepare-conversion") {
    requireLinuxAdministrator();
    systemctl("start", workloadSocket, workloadService);
    await connectorCommand([command, ...args]);
    return;
  }
  if (
    command === "rotate" ||
    command === "unpair" ||
    command === "set-slots" ||
    command === "pause" ||
    command === "resume"
  ) {
    await connectorCommand([command, ...args]);
    return;
  }
  throw new Error(
    "Usage: maister-supervisor install-service|enroll|prepare-conversion|rotate|unpair|service|status|pause|resume|set-slots",
  );
}

main().catch((error) => {
  // Keep the top-level command failure actionable without printing a key.
  console.error(error.message);
  process.exitCode = 1;
});
