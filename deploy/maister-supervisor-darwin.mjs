import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { chmod, chown, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";

const launchctl = "/bin/launchctl";
const dscl = "/usr/bin/dscl";
const connectorUser = "_maisterconnector";
const workloadUser = "_maisterworkload";
const workload = "dev.imaister.supervisor.workload";
const connector = "dev.imaister.supervisor.connector";
const jobs = [connector, workload];
const plistPath = (job) => `/Library/LaunchDaemons/${job}.plist`;
const logDirectory = "/var/log/maister-supervisor";

export const darwinPaths = {
  connectorUser, workloadUser,
  socket: "/private/var/run/maister-supervisor/workload.sock",
  connectorState: "/var/db/maister-supervisor-connector",
  workloadState: "/var/db/maister-supervisor-workload",
};

const run = (program, args, options) => execFileSync(program, args, {
  encoding: "utf8", timeout: 30_000, ...options,
});

function sys(...args) {
  return run(launchctl, args);
}

function service(job) {
  try {
    return sys("print", "system/" + job);
  } catch (error) {
    if (error.status === 113) return null;
    throw error;
  }
}

function enable(job) {
  sys("enable", "system/" + job);
  if (service(job) === null) sys("bootstrap", "system", plistPath(job));
  if (!/\bstate = running\b/u.test(service(job) ?? ""))
    sys("kickstart", "system/" + job);
}

export function macWorkloadRunning() {
  return /\bstate = running\b/u.test(service(workload) ?? "");
}

export function macStartWorkload() {
  enable(workload);
}

export function macStartConnector() {
  enable(connector);
}

export function macStopServices() {
  for (const job of jobs) {
    sys("disable", "system/" + job);
    if (service(job) !== null) sys("bootout", "system/" + job);
  }
}

export function macServiceStatus() {
  for (const job of jobs) {
    const output = service(job);
    const state = output?.match(/^\s*state = (.+)$/mu)?.[1] ?? "unloaded";
    process.stdout.write(`${job}: ${state}\n`);
  }
}

export function assertMacServicesStopped() {
  if (jobs.some((job) => service(job) !== null))
    throw new Error("Stop the installed LaunchDaemons before replacing the supervisor release");
}

function listIds(record, attr) {
  return new Map(run(dscl, [".", "-list", record, attr]).trim().split("\n")
    .filter(Boolean).map((line) => {
      const [name, id] = line.trim().split(/\s+/u);
      return [name, Number(id)];
    }));
}

async function provisionAccount(name, home) {
  const users = listIds("/Users", "UniqueID");
  const groups = listIds("/Groups", "PrimaryGroupID");
  const user = `/Users/${name}`;
  const group = `/Groups/${name}`;
  let uid = users.get(name);
  let gid = groups.get(name);
  if (uid === undefined || gid === undefined) {
    if (uid !== undefined)
      throw new Error(`The system account ${name} exists without its dedicated group`);
    const used = new Set([...users.values(), ...groups.values()]);
    if (gid === undefined) {
      gid = Array.from({ length: 200 }, (_, index) => index + 300).find((id) => !used.has(id));
      if (gid === undefined) throw new Error("No unused system service account ID is available");
      run(dscl, [".", "-create", group, "PrimaryGroupID", String(gid)]);
    }
    if (used.has(gid) && [...users.values()].includes(gid))
      throw new Error(`Service account ID ${gid} is already in use`);
    uid = gid;
    run(dscl, [".", "-create", user, "UniqueID", String(uid)]);
  }
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid < 300 || uid > 499 || gid !== uid)
    throw new Error(`The existing service identity ${name} does not match its dedicated system account`);
  if ([...users].some(([account, id]) => account !== name && id === uid) ||
      [...groups].some(([account, id]) => account !== name && id === gid))
    throw new Error(`The existing service identity ${name} shares an ID`);
  const properties = {
    PrimaryGroupID: String(gid), NFSHomeDirectory: home,
    UserShell: "/usr/bin/false", Password: "*", IsHidden: "1",
  };
  for (const [key, value] of Object.entries(properties)) {
    if (users.has(name)) {
      const read = run(dscl, [".", "-read", user, key]).trim();
      if (read !== `${key}: ${value}`)
        throw new Error(`The existing service account ${name} has an unexpected ${key}`);
    } else run(dscl, [".", "-create", user, key, value]);
  }
  await mkdir(home, { mode: 0o700, recursive: true });
  const info = await lstat(home);
  if (!info.isDirectory() || (info.uid !== 0 && info.uid !== uid) || (info.mode & 0o077))
    throw new Error("The service home must be a private directory with the expected owner");
  if (info.uid === 0) await chown(home, uid, gid);
  return { uid, gid };
}

const escape = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function plistValue(value) {
  if (typeof value === "string") return `<string>${escape(value)}</string>`;
  if (typeof value === "boolean") return value ? "<true/>" : "<false/>";
  if (typeof value === "number") return `<integer>${value}</integer>`;
  if (Array.isArray(value)) return `<array>${value.map(plistValue).join("")}</array>`;
  return `<dict>${Object.entries(value).map(([key, item]) =>
    `<key>${escape(key)}</key>${plistValue(item)}`).join("")}</dict>`;
}

export function darwinLaunchdDefinitions(current, node, workloadIdentity, connectorIdentity) {
  const { connectorState, workloadState, socket } = darwinPaths;
  const entry = current + "/supervisor/dist/main.js";
  const workloadEnv = {
    NODE_ENV: "production", HOME: workloadState, MAISTER_RUNTIME_ROOT: workloadState,
    MAISTER_WORKLOAD_CREDENTIAL_ROOT: workloadState,
    PATH: `${dirname(node)}:${current}/supervisor/node_modules/.bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin`,
  };
  const connectorEnv = {
    NODE_ENV: "production", HOME: connectorState, MAISTER_CONNECTOR_STATE_DIRECTORY: connectorState,
    MAISTER_WORKLOAD_SOCKET: socket, PATH: "/usr/local/bin:/usr/bin:/bin",
  };
  return Object.fromEntries([
    [workload, {
      Label: workload, RunAtLoad: true, KeepAlive: { Crashed: true },
      WorkingDirectory: workloadState, EnvironmentVariables: workloadEnv,
      ProgramArguments: [current + "/deploy/maister-supervisor-workload-darwin.sh",
        current + "/runtime/maister-workload-bootstrap", socket, String(connectorIdentity.uid),
        String(workloadIdentity.uid), String(workloadIdentity.gid), node, entry],
      ThrottleInterval: 10, ExitTimeOut: 35, StandardErrorPath: `${logDirectory}/workload.log`,
      StandardOutPath: `${logDirectory}/workload.log`,
    }],
    [connector, {
      Label: connector, UserName: connectorUser, RunAtLoad: true, KeepAlive: { Crashed: true },
      WorkingDirectory: connectorState, EnvironmentVariables: connectorEnv,
      ProgramArguments: [node, "--use-system-ca", "--use-env-proxy", entry, "--connector"],
      ThrottleInterval: 10, ExitTimeOut: 30, StandardErrorPath: `${logDirectory}/connector.log`,
      StandardOutPath: `${logDirectory}/connector.log`,
    }],
  ].map(([job, definition]) => [job, '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    `<plist version="1.0">${plistValue(definition)}</plist>\n`]));
}

export async function installDarwinLaunchers(current, node, scratchPath) {
  const jobs = await lstat("/Library/LaunchDaemons");
  if (!jobs.isDirectory() || jobs.uid !== 0 || (jobs.mode & 0o022))
    throw new Error("LaunchDaemons require a protected root-owned directory");
  await mkdir(logDirectory, { recursive: true, mode: 0o750 });
  const logs = await lstat(logDirectory);
  if (!logs.isDirectory() || logs.uid !== 0 || (logs.mode & 0o022))
    throw new Error("LaunchDaemon logs require a protected root-owned directory");
  const connectorIdentity = await provisionAccount(connectorUser, darwinPaths.connectorState);
  const workloadIdentity = await provisionAccount(workloadUser, darwinPaths.workloadState);
  for (const [job, definition] of Object.entries(darwinLaunchdDefinitions(current, node, workloadIdentity, connectorIdentity))) {
    const path = plistPath(job);
    let installed;
    try {
      installed = await lstat(path);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (installed) {
      if (!installed.isFile() || installed.uid !== 0 || (installed.mode & 0o022))
        throw new Error("Existing LaunchDaemon definition is not protected");
      if (await readFile(path, "utf8") === definition) continue;
      if (service(job) !== null)
        throw new Error("Stop the installed LaunchDaemon before updating its definition");
    }
    const staging = `${scratchPath}/${job}.plist`;
    await writeFile(staging, definition, { mode: 0o644, flag: "wx" });
    run("/usr/bin/plutil", ["-lint", staging]);
    await chmod(staging, 0o644);
    await rename(staging, path);
  }
}
