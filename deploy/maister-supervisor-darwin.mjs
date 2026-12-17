import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { chmod, chown, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { parseEnv } from "node:util";

import { publishSystemFile } from "./supervisor-install-lock.mjs";

const launchctl = "/bin/launchctl";
const dscl = "/usr/bin/dscl";
const connectorUser = "_maisterconnector";
const workloadUser = "_maisterworkload";
const workload = "dev.imaister.supervisor.workload";
const connector = "dev.imaister.supervisor.connector";
const jobs = [connector, workload];
const launchDaemonsDirectory = "/Library/LaunchDaemons";
const plistPath = (job, directory = launchDaemonsDirectory) => join(directory, `${job}.plist`);
const logDirectory = "/var/log/maister-supervisor";
const connectorTLSPath = (current) => join(dirname(current), "connector-tls.env");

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

export function lookupServiceIdentity(name, directory = directoryService, exec = run) {
  const uid = Number(exec("/usr/bin/id", ["-u", name]).trim());
  const gid = Number(exec("/usr/bin/id", ["-g", name]).trim());
  if (
    !Number.isInteger(uid) || uid < 300 || uid > 499 ||
    !Number.isInteger(gid) || gid < 300 || gid > 499 ||
    uid !== gid
  )
    throw new Error(`The service ${name} requires its dedicated service identity`);
  const users = listIds(directory, "/Users", "UniqueID");
  const groups = listIds(directory, "/Groups", "PrimaryGroupID");
  if (
    users.get(name) !== uid ||
    groups.get(name) !== gid ||
    [...users, ...groups].some(([account, value]) => account !== name && value === uid)
  )
    throw new Error(`The service ${name} requires its dedicated service identity`);
  return { uid, gid };
}

export async function writeLaunchdDefinition(job, definition, options = {}) {
  const {
    launchDaemonsDir = launchDaemonsDirectory,
    getService = service,
    publish = publishSystemFile,
    verify = (staged) => run("/usr/bin/plutil", ["-lint", staged]),
    expectedUid = 0,
  } = options;
  const directory = await lstat(launchDaemonsDir);
  if (!directory.isDirectory() || directory.uid !== expectedUid || (directory.mode & 0o022))
    throw new Error("LaunchDaemons require a protected root-owned directory");
  const path = plistPath(job, launchDaemonsDir);
  let installed;
  try {
    installed = await lstat(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (installed) {
    if (!installed.isFile() || installed.uid !== expectedUid || (installed.mode & 0o022))
      throw new Error("Existing LaunchDaemon definition is not protected");
    if (await readFile(path, "utf8") === definition) return false;
    if (getService(job) !== null)
      throw new Error("Stop the installed LaunchDaemon before updating its definition");
  }
  await publish(path, definition, verify);
  return true;
}

export async function macStartWorkload(current, node, workloadSettings = {}, options = {}) {
  if (typeof current !== "string" || !current || typeof node !== "string" || !node)
    throw new Error("Starting the macOS workload requires the installed release and Node paths");
  const {
    lookupIdentity = lookupServiceIdentity,
    writeDefinition = writeLaunchdDefinition,
    enableJob = enable,
  } = options;
  const workloadIdentity = lookupIdentity(workloadUser);
  const connectorIdentity = lookupIdentity(connectorUser);
  const definition = darwinLaunchdDefinitions(
    current, node, workloadIdentity, connectorIdentity, workloadSettings,
  )[workload];
  await writeDefinition(workload, definition);
  enableJob(workload);
}

export async function macStartConnector(current, settings) {
  const { gid } = lookupServiceIdentity(connectorUser);
  await installConnectorTLS(current, gid, settings);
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

function directoryService(...args) {
  return run(dscl, [".", ...args]);
}

function listIds(directory, record, attr) {
  return new Map(directory("-list", record, attr).trim().split("\n")
    .filter(Boolean).map((line) => {
      const [name, id] = line.trim().split(/\s+/u);
      return [name, Number(id)];
    }));
}

function accountFields(directory, path) {
  return new Map(directory("-read", path).split("\n").flatMap((line) => {
    const field = /^(?:dsAttrTypeNative:)?(\w+): (.*)$/u.exec(line);
    return field ? [[field[1], field[2]]] : [];
  }));
}

// Only a root-owned reservation and matching directory UUIDs authorize completing missing fields.
export async function ensureDarwinIdentity(name, home, root, scratch, directory = directoryService) {
  const users = listIds(directory, "/Users", "UniqueID");
  const groups = listIds(directory, "/Groups", "PrimaryGroupID");
  const exists = (kind) => directory("-list", kind).split("\n").some((line) => line.trim() === name);
  const hasUser = exists("/Users");
  const hasGroup = exists("/Groups");
  const journal = join(root, name + ".pending");
  let pending;
  try {
    const info = await lstat(journal);
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600)
      throw new Error("Unexpected service identity reservation permissions");
    pending = JSON.parse(await readFile(journal, "utf8"));
    if (pending.name !== name || pending.home !== home ||
        ![pending.user, pending.group].every((id) => /^[A-F0-9-]{36}$/u.test(id)))
      throw new Error("Invalid service identity reservation");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (hasUser !== hasGroup) throw new Error("Unrecognized incomplete service identity " + name);
    if (!hasUser) {
      const used = new Set([...users.values(), ...groups.values()]);
      const id = Array.from({ length: 200 }, (_, index) => index + 300).find((id) => !used.has(id));
      if (id === undefined) throw new Error("No unused system service account ID is available");
      pending = { name, home, id, user: randomUUID().toUpperCase(), group: randomUUID().toUpperCase() };
      const staging = join(scratch, name + ".reservation");
      await writeFile(staging, JSON.stringify(pending), { flag: "wx", mode: 0o600, flush: true });
      await rename(staging, journal);
    }
  }
  const id = pending?.id ?? users.get(name);
  if (!Number.isInteger(id) || id < 300 || id > 499)
    throw new Error("Unexpected system account ID for " + name);
  if ([...users, ...groups].some(([account, value]) => account !== name && value === id))
    throw new Error("Service identity " + name + " shares an ID");

  const changes = [];
  function check(path, present, uuid, properties) {
    const fields = present ? accountFields(directory, path) : new Map();
    if (present && pending && fields.get("GeneratedUID") !== uuid)
      throw new Error("Unexpected service record UUID for " + name);
    if (!present) changes.push([path, "GeneratedUID", uuid]);
    for (const [key, value] of Object.entries(properties)) {
      if (pending && !fields.has(key)) changes.push([path, key, value]);
      else if (fields.get(key) !== value)
        throw new Error("Service identity " + name + " has an unexpected " + key);
    }
  }
  check("/Groups/" + name, hasGroup, pending?.group, { PrimaryGroupID: String(id) });
  check("/Users/" + name, hasUser, pending?.user, {
    UniqueID: String(id), PrimaryGroupID: String(id), NFSHomeDirectory: home,
    UserShell: "/usr/bin/false", Password: "*", IsHidden: "1",
  });
  for (const change of changes) directory("-create", ...change);
  if (pending) {
    for (const [path, key, value] of changes) {
      if (directory("-read", path, key).trim().replace(/^dsAttrTypeNative:/u, "") !== key + ": " + value)
        throw new Error("Directory service did not persist " + key + " for " + name);
    }
    await unlink(journal);
  }
  return id;
}

async function provisionAccount(name, home, current, scratch) {
  const uid = await ensureDarwinIdentity(name, home, dirname(current), scratch);
  const gid = uid;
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

export function darwinLaunchdDefinitions(
  current,
  node,
  workloadIdentity,
  connectorIdentity,
  workloadSettings = {},
) {
  const { connectorState, workloadState, socket } = darwinPaths;
  const entry = current + "/supervisor/dist/main.js";
  const rawStructuredAskRunners =
    workloadSettings && typeof workloadSettings === "object" &&
    Object.hasOwn(workloadSettings, "MAISTER_STRUCTURED_ASK_FILE_RUNNERS") &&
    typeof workloadSettings.MAISTER_STRUCTURED_ASK_FILE_RUNNERS === "string"
      ? workloadSettings.MAISTER_STRUCTURED_ASK_FILE_RUNNERS
      : "";
  if (
    /[\u0000-\u001F\u007F-\u009F\uFFFE\uFFFF]/u.test(rawStructuredAskRunners) ||
    !rawStructuredAskRunners.isWellFormed()
  ) {
    throw new Error("Invalid control character in MAISTER_STRUCTURED_ASK_FILE_RUNNERS");
  }
  const structuredAskRunners = rawStructuredAskRunners.trim();
  const workloadEnv = {
    NODE_ENV: "production", HOME: workloadState, MAISTER_RUNTIME_ROOT: workloadState,
    MAISTER_WORKLOAD_CREDENTIAL_ROOT: workloadState,
    ...(structuredAskRunners
      ? { MAISTER_STRUCTURED_ASK_FILE_RUNNERS: structuredAskRunners }
      : {}),
    PATH: `${dirname(node)}:${current}/supervisor/node_modules/.bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin`,
  };
  const connectorEnv = {
    NODE_ENV: "production", HOME: connectorState, MAISTER_CONNECTOR_STATE_DIRECTORY: connectorState,
    MAISTER_WORKLOAD_SOCKET: socket, PATH: "/usr/local/bin:/usr/bin:/bin",
  };
  return Object.fromEntries([
    [workload, {
      Label: workload, RunAtLoad: true, KeepAlive: { Crashed: true }, Umask: 0o077,
      WorkingDirectory: workloadState, EnvironmentVariables: workloadEnv,
      ProgramArguments: [current + "/deploy/maister-supervisor-workload-darwin.sh",
        current + "/runtime/maister-workload-bootstrap", socket, String(connectorIdentity.uid),
        String(workloadIdentity.uid), String(workloadIdentity.gid), node, entry],
      ThrottleInterval: 10, ExitTimeOut: 35, StandardErrorPath: `${logDirectory}/workload.log`,
      StandardOutPath: `${logDirectory}/workload.log`,
    }],
    [connector, {
      Label: connector, UserName: connectorUser, RunAtLoad: true, KeepAlive: { Crashed: true }, Umask: 0o077,
      WorkingDirectory: connectorState, EnvironmentVariables: connectorEnv,
      ProgramArguments: [node, "--env-file=" + connectorTLSPath(current), "--use-system-ca", "--use-env-proxy", entry, "--connector"],
      ThrottleInterval: 10, ExitTimeOut: 30, StandardErrorPath: `${logDirectory}/connector.log`,
      StandardOutPath: `${logDirectory}/connector.log`,
    }],
  ].map(([job, definition]) => [job, '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    `<plist version="1.0">${plistValue(definition)}</plist>\n`]));
}

// Keep allowlisted proxy values out of the public launchd plist and command line.
async function installConnectorTLS(current, gid, settings) {
  const destination = connectorTLSPath(current);
  const data = Object.entries(settings).map(([key, value]) => {
    const line = key + "='" + value + "'\n";
    if (/[\r\n']/u.test(value) || parseEnv(line)[key] !== value)
      throw new Error("Encode special characters in the connector TLS setting " + key);
    return line;
  }).join("");
  const staged = destination + "." + randomUUID();
  await writeFile(staged, data, { mode: 0o600, flag: "wx", flush: true });
  try {
    await chown(staged, 0, gid);
    await chmod(staged, 0o640);
    await rename(staged, destination);
  } catch (error) {
    await unlink(staged);
    throw error;
  }
}

export async function installDarwinLaunchers(current, node, scratchPath, settings, workloadSettings = {}) {
  const jobs = await lstat(launchDaemonsDirectory);
  if (!jobs.isDirectory() || jobs.uid !== 0 || (jobs.mode & 0o022))
    throw new Error("LaunchDaemons require a protected root-owned directory");
  await mkdir(logDirectory, { recursive: true, mode: 0o750 });
  const logs = await lstat(logDirectory);
  if (!logs.isDirectory() || logs.uid !== 0 || (logs.mode & 0o022))
    throw new Error("LaunchDaemon logs require a protected root-owned directory");
  const connectorIdentity = await provisionAccount(connectorUser, darwinPaths.connectorState, current, scratchPath);
  const workloadIdentity = await provisionAccount(workloadUser, darwinPaths.workloadState, current, scratchPath);
  await installConnectorTLS(current, connectorIdentity.gid, settings);
  for (const [job, definition] of Object.entries(darwinLaunchdDefinitions(current, node, workloadIdentity, connectorIdentity, workloadSettings))) {
    await writeLaunchdDefinition(job, definition);
  }
}
