#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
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
  realpath,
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

import { operatorCommands, promptInvitation, readInvitationStdin, showHostBrowserAuthorization, showHostBrowserProgress } from "../runtime/supervisor-console.mjs";
import { publishSystemFile, assertConnectorStateReader, withInstallationTransition, withStartCoordinator } from "./supervisor-install-lock.mjs";
import { createDesktopControl, desktopBrowserEnrollment, startFromPosixDesktop, trustedPosixBrowserPeerHelper } from "./supervisor-browser-parent.mjs";
import { startSupervisor, stopSupervisor, supervisorWebOrigin } from "../runtime/supervisor-start-controller.mjs";
import {
  assertMacServicesStopped, darwinPaths, installDarwinLaunchers, macServiceStatus,
  macStartConnector, macStartWorkload, macStopServices, macWorkloadRunning,
} from "./maister-supervisor-darwin.mjs";

const isMac = process.platform === "darwin";
const installation = "/opt/maister-supervisor";
const launcher = isMac ? join(installation, "bin/maister-supervisor") : "/usr/local/bin/maister-supervisor";
const macPathEntry = "/etc/paths.d/maister-supervisor";
const startHelp = "Usage: maister-supervisor start --web HTTPS_ORIGIN [--invitation | --invitation-stdin]";
const help = startHelp + "\n       maister-supervisor status|service start|service stop|install-service|" +
  operatorCommands.join("|") + (process.platform === "win32" ? "" : "|enroll|prepare-conversion|set-slots");
const releases = join(installation, "releases");
const current = join(installation, "current");
const unitDir = "/etc/systemd/system";
const workloadService = "maister-supervisor-workload.service";
const workloadSocket = "maister-supervisor-workload.socket";
const connectorService = "maister-supervisor-connector.service";
const managedUnits = [workloadService, workloadSocket, connectorService];
const serviceAccounts = ["maister-connector", "maister-workload"];
const connectorState = isMac ? darwinPaths.connectorState : "/var/lib/maister-supervisor-connector";
const workloadState = isMac ? darwinPaths.workloadState : "/var/lib/maister-supervisor-workload";
const workloadSocketPath = isMac ? darwinPaths.socket : "/run/maister-supervisor/workload.sock";
const stateDirectories = [connectorState, workloadState];
const connectorEnvironmentFile = "/etc/maister-supervisor/connector.env";
const workloadEnvironmentFile = "/etc/maister-supervisor/workload.env";
const workloadSettings = [
  "MAISTER_STRUCTURED_ASK_FILE_RUNNERS",
];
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

function requirePosixAdministrator() {
  if ((!isMac && process.platform !== "linux") || process.getuid?.() !== 0) {
    throw new Error(
      "Service management requires a macOS or systemd Linux administrator",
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

async function readProtectedEnvironmentFile(filePath, allowedKeys, label) {
  const info = await existingStat(filePath);
  if (!info) return {};
  const file = await open(
    filePath,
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
        `The ${label} environment must be a bounded, root-owned configuration file`,
      );
    }
    const values = parseEnv(await file.readFile("utf8"));
    return Object.fromEntries(
      allowedKeys.flatMap((key) =>
        Object.hasOwn(values, key) ? [[key, values[key]]] : [],
      ),
    );
  } finally {
    await file.close();
  }
}

async function connectorTlsEnvironment() {
  return readProtectedEnvironmentFile(connectorEnvironmentFile, connectorTlsSettings, "connector");
}

async function workloadEnvironment() {
  return readProtectedEnvironmentFile(workloadEnvironmentFile, workloadSettings, "workload");
}

async function connectorInvocation(args) {
  requirePosixAdministrator();
  const node = await installedNode();
  return {
    program: isMac ? "/usr/bin/sudo" : "/usr/sbin/runuser",
    args: [
      ...(isMac ? ["-n", "-E", "-u", darwinPaths.connectorUser, "--"] :
        ["--preserve-environment", "-u", "maister-connector", "--"]),
      node, "--use-system-ca", "--use-env-proxy",
      join(current, "supervisor/dist/main.js"), "--connector-cli", ...args,
    ],
    options: {
      cwd: connectorState,
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        NODE_ENV: "production",
        HOME: connectorState,
        MAISTER_CONNECTOR_STATE_DIRECTORY: connectorState,
        MAISTER_WORKLOAD_SOCKET: workloadSocketPath,
        ...(await connectorTlsEnvironment()),
      },
    },
  };
}

async function connectorCommand(args) {
  const invocation = await connectorInvocation(args);
  run(invocation.program, invocation.args, { ...invocation.options, stdio: "inherit" });
}

async function queryConnector(args, signal, input) {
  const invocation = await connectorInvocation(args);
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.program, invocation.args, {
      ...invocation.options, signal, stdio: ["pipe", "pipe", "inherit"],
    });
    const chunks = [];
    let length = 0;
    child.stdout.on("data", (chunk) => {
      length += chunk.length;
      if (length > 4096) {
        child.kill();
        reject(new Error("The installed connector returned an oversized local response"));
      } else chunks.push(chunk);
    });
    child.once("error", reject);
    child.stdin.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) {
        reject(new Error(`The installed connector ${args[0]} command failed (exit ${code ?? "signal"})`));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("The installed connector returned an invalid local response"));
      }
    });
    child.stdin.end(input);
  });
}

function workloadRunning() {
  return isMac ? macWorkloadRunning() :
    run("/usr/bin/systemctl", ["show", "--property=ActiveState", "--value", workloadService]).trim() === "active";
}

async function waitForWorkload(signal) {
  let previous;
  for (let attempt = 1; attempt <= 20; attempt++) {
    signal.throwIfAborted();
    const active = workloadRunning();
    const socket = await existingStat(workloadSocketPath);
    if (active && socket?.isSocket()) return;
    previous = active ? "active" : "inactive";
    await delay(250, undefined, { signal });
  }
  throw new Error(`The workload unit did not activate (${previous}). Check maister-supervisor status.`);
}

/** @returns {import("../runtime/supervisor-start-controller.mjs").ServiceManager} */
function posixManager(signal = new AbortController().signal) {
  return {
    transition: (operation, operationSignal = signal) => withInstallationTransition(join(installation, "installation-transition.lock"), operation, operationSignal),
    coordinateStart: (operation) => withStartCoordinator(join(installation,"browser-start.lock"),operation),
    async startWorkload() {
      if (isMac) await macStartWorkload(current, await installedNode(), await workloadEnvironment());
      else systemctl("start", workloadSocket, workloadService);
      await waitForWorkload(signal);
    },
    prepareEnrollment: (origin, signal) => queryConnector(["prepare-start", origin], signal),
    async startConnector() {
      await queryConnector(["finish-stop"], signal);
      if (isMac) await macStartConnector(current, await connectorTlsEnvironment());
      else {
        systemctl("enable", "--now", workloadSocket);
        systemctl("enable", "--now", connectorService);
      }
    },
    enroll: (origin, token, signal) => queryConnector(
      ["enroll", "--instance", origin, "--invitation-stdin", "--slots", "1"], signal, token + "\n",
    ),
    beginBrowser: (origin,revision,signal) => queryConnector(["browser-begin",origin,revision],signal),
    advanceBrowser: (origin,revision,signal) => queryConnector(["browser-step",origin,revision],signal),
    cancelBrowser: (origin,revision,signal) => queryConnector(["browser-cancel",origin,revision],signal),
    status: (signal) => queryConnector(["status"], signal),
    workloadRunning,
    pauseAdmission: (signal) => queryConnector(["pause-for-stop"], signal),
    stopEvidence: (signal) => queryConnector(["stop-evidence"], signal),
    async stopServices() {
      if (isMac) macStopServices();
      else {
        systemctl("disable", "--now", connectorService);
        systemctl("disable", "--now", workloadSocket);
        systemctl("stop", workloadService);
      }
      await queryConnector(["finish-stop"], signal);
    },
  };
}

function runWithNativeAuthorization(args) {
  if (process.getuid?.() === 0) return false;
  if (!isMac && process.platform !== "linux") requirePosixAdministrator();
  run("/usr/bin/sudo", ["--", launcher, ...args], { stdio: "inherit" });
  return true;
}

async function startInstalled(args) {
  const desktopControl=args.includes("--desktop-control");
  if (desktopControl && (!["darwin","linux"].includes(process.platform) || process.getuid?.()!==0 || process.stdin.isTTY || process.stdout.isTTY))
    throw new Error("The desktop control channel requires the installed administrator child.");
  const publicArgs=desktopControl ? args.filter((arg)=>arg!=="--desktop-control") : args;
  const { values } = parseArgs({
    args:publicArgs, options: { web: { type: "string" }, invitation: {type:"boolean"}, "invitation-stdin": { type: "boolean" } },
  });
  if (!values.web || (values.invitation && values["invitation-stdin"])) throw new Error(startHelp);
  const origin = supervisorWebOrigin(values.web);
  const explicitInvitation=Boolean(values.invitation || values["invitation-stdin"]);
  if (!desktopControl && !explicitInvitation) {
    const helper=await trustedPosixBrowserPeerHelper(installation);
    if (helper) return startFromPosixDesktop({launcher,args:publicArgs,origin,helper});
  }
  if (runWithNativeAuthorization(["start", ...args])) return;
  requirePosixAdministrator();
  await assertProtectedReleaseDirectory(installation);
  const controller = new AbortController();
  const abort = () => controller.abort(Object.assign(new Error("Supervisor operation interrupted"), { code: "ABORT_ERR" }));
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  const desktop = desktopControl ? createDesktopControl(process.stdin, process.stdout, abort) : null;
  try {
    const manager=posixManager(controller.signal);
    const browser = desktop && desktopBrowserEnrollment(desktop, manager, origin, controller.signal, {
      begin: (instance, revision, signal, attachment) => attachment
        ? queryConnector(["browser-begin", instance, revision, "desktop"], signal, JSON.stringify(attachment))
        : queryConnector(["browser-begin", instance, revision], signal),
      bind: (instance, revision, signal, candidate) =>
        queryConnector(["browser-bind", instance, revision], signal, JSON.stringify(candidate)),
    });
    if (browser) manager.beginBrowser = browser.beginBrowser;
    manager.onBrowserProgress = desktop ? desktop.progress : showHostBrowserProgress;
    const result = await startSupervisor(manager, {
      origin, signal: controller.signal,
      invitation: desktop ? async () => {
        throw new Error("An invitation enrollment is pending. Run start with --invitation to resume it.");
      } : values["invitation-stdin"] ? () => readInvitationStdin(process.stdin, controller.signal) : () => promptInvitation(controller.signal),
      invitationMode:explicitInvitation,
      ...(browser ? { presentBrowser: browser.presentBrowser } : process.stdin.isTTY && process.stderr.isTTY ? {
        presentBrowser:(presentation) => showHostBrowserAuthorization(presentation,origin),
      } : {}),
    });
    if (desktop) await desktop.complete(result);
    else process.stdout.write(JSON.stringify(result) + "\n");
  } catch (error) {
    // A disconnected parent may no longer accept a diagnostic frame.
    if (desktop) await desktop.fail(error).catch(() => undefined);
    throw error;
  } finally {
    desktop?.close();
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
}

function requireStoppedSupervisor() {
  if (isMac) return assertMacServicesStopped();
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

async function protectedNode(path) {
  const resolved = await realpath(path);
  if (!/^\/[A-Za-z0-9/_.-]+$/u.test(resolved))
    throw new Error("Install Node to a protected absolute system path");
  const info = await lstat(resolved);
  if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022) || (info.mode & 0o005) !== 0o005)
    throw new Error("Node must be root-owned and executable by the isolated workload and connector accounts");
  let directory = dirname(resolved);
  while (directory !== "/") {
    await assertProtectedReleaseDirectory(directory);
    directory = dirname(directory);
  }
  return resolved;
}

async function installedNode() {
  try {
    return await protectedNode((await readFile(join(current, "node.path"), "utf8")).trim());
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return protectedNode(process.execPath);
  }
}

async function bindInstalledNode(target, stage, node, activeVersion) {
  const wrapper = `#!/bin/sh\nexec /usr/bin/env -u NODE_OPTIONS -u NODE_PATH ${node} ${current}/deploy/maister-supervisor.mjs "$@"\n`;
  const bindings = [
    { path: "node.path", data: node + "\n", mode: 0o644 },
    { path: "deploy/maister-supervisor-cli", data: wrapper, mode: 0o755 },
  ];
  const updates = [];
  for (const { path, data, mode } of bindings) {
    const destination = join(target, path);
    const info = await existingStat(destination);
    if (info && (!info.isFile() || info.uid !== 0 || info.nlink !== 1 || (info.mode & 0o022)))
      throw new Error("Unexpected installed Node binding at " + destination);
    if (info && (info.mode & 0o7777) === mode && await readFile(destination, "utf8") === data) continue;
    const staged = join(stage, basename(path));
    await writeFile(staged, data, { mode, flag: "wx" });
    updates.push({ staged, destination });
  }
  // Recheck both files independently so an interrupted rebind is repairable on retry.
  if (updates.length && target === activeVersion) requireStoppedSupervisor();
  for (const { staged, destination } of updates) await rename(staged, destination);
}

async function installService(releaseDir, verificationKey, upgrade, expectedBuild) {
  requirePosixAdministrator();
  process.umask(0o022);
  const node = await protectedNode(process.execPath);
  await mkdir(dirname(installation), { mode: 0o755, recursive: true });
  await assertProtectedReleaseDirectory(dirname(installation));
  for (const directory of [installation, releases]) {
    // Explicit modes also cap access inherited from a Linux default ACL.
    await mkdir(directory, { recursive: true, mode: 0o755 });
    await assertProtectedReleaseDirectory(directory);
  }
  await withInstallationTransition(join(installation, "installation-transition.lock"),
    () => installVerifiedService(releaseDir, verificationKey, upgrade, expectedBuild, node));
}

async function installVerifiedService(releaseDir, verificationKey, upgrade, expectedBuild, node) {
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
    const manifest = JSON.parse(
      run(
        node,
        [join(contents, "supervisor/dist/main.js"), "--release-info"],
        {
          cwd: contents,
          env: { PATH: "/usr/local/bin:/usr/bin:/bin", NODE_ENV: "production" },
          timeout: 10_000,
        },
      ),
    );
    const { buildId, release, target } = manifest;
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
    if (replacing) {
      requireStoppedSupervisor();
      assertConnectorStateReader(manifest);
    }
    // Validate the entire privileged command path before accounts, units or activation.
    const commandDirectories = isMac ? [dirname(launcher)] : ["/usr", "/usr/local", dirname(launcher)];
    for (const directory of commandDirectories) {
      if (!await existingStat(directory)) await mkdir(directory, { mode: 0o755 });
      await assertProtectedReleaseDirectory(directory);
    }
    if (isMac) {
      await assertProtectedReleaseDirectory(dirname(macPathEntry));
      const entry = await existingStat(macPathEntry);
      if (entry && (!entry.isFile() || entry.uid !== 0 || (entry.mode & 0o022) ||
          await readFile(macPathEntry, "utf8") !== dirname(launcher) + "\n"))
        throw new Error("The MAIster system PATH entry is already in use");
    }
    const installedLauncher = await existingStat(launcher);
    const launcherTarget = join(current, "deploy/maister-supervisor-cli");
    const oldTarget = installedLauncher?.isSymbolicLink() ? await readlink(launcher) : null;
    if (installedLauncher && oldTarget !== launcherTarget &&
        oldTarget !== join(current, "deploy/maister-supervisor.mjs"))
      throw new Error(`The supervisor launcher path is already in use: ${launcher}`);
    if (!isMac) await createAccounts();
    const existingVersion = await existingStat(version);
    if (existingVersion) {
      await assertProtectedReleaseDirectory(version);
      await assertProtectedReleaseDirectory(join(version, "deploy"));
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
    }
    const peerDirectory = join(existingVersion ? version : contents, "runtime");
    await assertProtectedReleaseDirectory(peerDirectory);
    for (const [helperName, label] of [
      ["maister-browser-peer", "browser peer"],
      ["maister-confined-read", "confined read"],
    ]) {
      const helper = join(peerDirectory, helperName);
      const helperInfo = await existingStat(helper);
      if (helperInfo) {
        if (!helperInfo.isFile() || helperInfo.uid !== 0) throw new Error(`The ${label} helper must be a regular root-owned file`);
        await chmod(helper, 0o755);
      }
    }
    await bindInstalledNode(existingVersion ? version : contents, stage, node, previousVersion);
    if (!existingVersion) await rename(contents, version);
    if (isMac) await installDarwinLaunchers(current, node, stage, await connectorTlsEnvironment(), await workloadEnvironment());
    else {
      await assertProtectedReleaseDirectory(unitDir);
      for (const unit of managedUnits) {
        const template = await readFile(join(version, "deploy", unit), "utf8");
        const generated = template.replaceAll("@MAISTER_NODE@", node).replaceAll("@MAISTER_NODE_BIN@", dirname(node));
        const destination = join(unitDir, unit);
        const info = await existingStat(destination);
        if (info && (!info.isFile() || info.uid !== 0 || (info.mode & 0o022)))
          throw new Error("The existing supervisor unit is not protected: " + unit);
        if (info && await readFile(destination, "utf8") === generated) continue;
        if (info || installed) requireStoppedSupervisor();
        await publishSystemFile(destination, generated);
      }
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

    if (oldTarget !== launcherTarget) {
      const next = join(dirname(launcher), `.maister-supervisor-${buildId}`);
      // Only replace our own interrupted launcher publication.
      if (await existingStat(next)) {
        if (await readlink(next) !== launcherTarget) throw new Error("Unexpected staged supervisor link");
      } else await symlink(launcherTarget, next);
      await rename(next, launcher);
    }
    if (isMac && !await existingStat(macPathEntry)) {
      await publishSystemFile(macPathEntry, dirname(launcher) + "\n");
    }
    if (!isMac) systemctl("daemon-reload");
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
  if (command === "--help" || (command === "start" && args.length === 1 && args[0] === "--help")) {
    process.stdout.write((command === "start" ? startHelp : help) + "\n");
    return;
  }
  if (process.platform === "win32") {
    const { runWindowsLauncher } = await import("./maister-supervisor-win32.mjs");
    await runWindowsLauncher(command, args);
    return;
  }
  if (command === "start") {
    await startInstalled(args);
    return;
  }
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
    if (args.length === 1 && ["start", "stop"].includes(args[0]) &&
        runWithNativeAuthorization(["service", ...args])) return;
    requirePosixAdministrator();
    if (args.length === 1 && args[0] === "start") {
      const manager = posixManager();
      await manager.transition(async () => {
        await manager.startWorkload();
        await manager.startConnector();
      });
      return;
    }
    if (args.length === 1 && args[0] === "stop") {
      await assertProtectedReleaseDirectory(installation);
      await stopSupervisor(posixManager(), {});
      return;
    }
    throw new Error("Usage: maister-supervisor service start|stop");
  }
  if (command === "status" && args.length === 0) {
    if (runWithNativeAuthorization(["status"])) return;
    if (isMac) macServiceStatus();
    else systemctl(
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
    requirePosixAdministrator();
    const manager = posixManager();
    await manager.transition(async () => {
      await manager.startWorkload();
      await connectorCommand([command, ...args]);
    });
    return;
  }
  if ((args.length === 0 && operatorCommands.includes(command)) ||
      (command === "set-slots" && args.length === 1 && /^\d{1,4}$/u.test(args[0]))) {
    if (runWithNativeAuthorization([command, ...args])) return;
    await assertProtectedReleaseDirectory(installation);
    await posixManager().transition(() => connectorCommand([command, ...args]));
    return;
  }
  throw new Error(
    help,
  );
}

main().catch((error) => {
  // Keep the top-level command failure actionable without printing a key.
  console.error(error.message);
  process.exitCode = error.code === "ABORT_ERR" ? 130 : Number.isInteger(error.status) ? error.status : 1;
});
